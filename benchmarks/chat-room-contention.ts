import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { arch, cpus, freemem, platform, totalmem } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";
import type { TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL, seedChatMember, type ChatMemberFixture } from "../tests/chat-test-helpers.js";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms.js";

const workspace = resolve(__dirname, "..");
const cohortSizes = [10, 50, 100, 250, 500] as const;
const workerCount = 8;
const cursorTargets = ["5", "10", "20"] as const;
const operationCounts = { sends: 30, historyReads: 30, joinLeaveCycles: 5, moderationCycles: 5 } as const;

type MemberState = Readonly<{ membershipGeneration: string; version: string; membershipStatus: string }>;
type Message = Readonly<{ senderIdentityId: string; messageSequence: string; body: string }>;
type Actor = TrustedMessagingActor;
type Fixture = Awaited<ReturnType<typeof chatFixture>>;

/** Only the shared baseline/corrected methods are required. The copied baseline
 * must also inject its actor resolver because opaque actor handles use a
 * module-local WeakMap. This does not accept fabricated actor/account claims. */
export type ContentionRepository = Readonly<{
  createPlatformRoom(actor: Actor, input: { name: string; status: "active"; visibility: "public"; maxMembers: number }): Promise<{ id: string }>;
  joinRoom(actor: Actor, input: { roomId: string; expectedGeneration?: string }): Promise<MemberState>;
  leaveRoom(actor: Actor, input: { roomId: string; expectedGeneration: string; expectedVersion: string }): Promise<MemberState>;
  changeMembership(actor: Actor, input: { roomId: string; userId: string; expectedGeneration: string; expectedVersion: string; membershipStatus: "restricted" | "active" }): Promise<MemberState>;
  persistMessage(actor: Actor, input: { roomId: string; expectedGeneration: string; body: string; clientMessageId: string }): Promise<unknown>;
  advanceRead(actor: Actor, input: { roomId: string; expectedGeneration: string; sequence: string }): Promise<unknown>;
  listMessages(actor: Actor, input: { roomId: string; expectedGeneration: string; limit: number; afterSequence?: string }): Promise<{ items: readonly Message[]; nextCursor: string | null }>;
}>;

export type ChatContentionOptions = Readonly<{
  label: string;
  output: string;
  createRepository?: (pool: Pool) => ContentionRepository;
  createActor?: (member: ChatMemberFixture) => Promise<Actor>;
  createFixture?: () => Promise<Fixture>;
  blockedHistoryExpectation?: "filtered" | "baseline_denial";
  sourceFiles?: readonly string[];
  sourceCommit?: string;
  /** These are operator-supplied observed limits, not a Docker telemetry claim. */
  databaseLimits?: Readonly<{ cpuCores: number; memoryBytes: number }>;
  signal?: AbortSignal;
  onProgress?: (phase: string) => void;
}>;

type OperationName = "advanceRead" | "persistMessage" | "listMessages" | "joinRoom" | "leaveRoom" | "restrictMember" | "restoreMember";
type OperationSamples = { durations: number[]; successes: number; failures: number; errors: Record<string, number> };
type PgSamples = {
  acquisitionMs: number[]; queuedAcquisitions: number; acquisitionFailures: number;
  errors: Record<string, number>; maximumPoolTotal: number; maximumPoolWaiting: number;
  maximumPoolIdle: number;
};

function increment(counts: Record<string, number>, name: string) {
  counts[name] = (counts[name] ?? 0) + 1;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    if (/^[A-Z0-9]{5}$/.test(error.code)) return error.code;
    if (["AUTHENTICATION_REQUIRED", "NOT_AUTHORIZED", "INVALID_INPUT", "UNAVAILABLE", "CONFLICT", "CAPACITY_EXCEEDED", "IDEMPOTENCY_CONFLICT"].includes(error.code)) {
      const reason = "reason" in error && typeof error.reason === "string" && /^[A-Z_]{1,64}$/.test(error.reason) ? error.reason : null;
      return reason ? `${error.code}:${reason}` : error.code;
    }
  }
  return "BENCHMARK_FAILED";
}

function round(value: number) {
  return Math.round(value * 1_000) / 1_000;
}

function latency(values: readonly number[]) {
  const ordered = [...values].sort((left, right) => left - right);
  const percentile = (fraction: number) => ordered.length ? round(ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)]) : null;
  return { count: ordered.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) };
}

function pgSamples(): PgSamples {
  return { acquisitionMs: [], queuedAcquisitions: 0, acquisitionFailures: 0, errors: {}, maximumPoolTotal: 0, maximumPoolWaiting: 0, maximumPoolIdle: 0 };
}

function observePool(pool: Pool, samples: PgSamples) {
  samples.maximumPoolTotal = Math.max(samples.maximumPoolTotal, pool.totalCount);
  samples.maximumPoolWaiting = Math.max(samples.maximumPoolWaiting, pool.waitingCount);
  samples.maximumPoolIdle = Math.max(samples.maximumPoolIdle, pool.idleCount);
}

/** Observe the promise-only repository interface without logging SQL, values,
 * bodies or identifiers. Retryable PG errors remain visible even if the
 * canonical transaction subsequently recovers and returns successfully. */
function observedPool(pool: Pool, current: () => PgSamples | null): Pool {
  const wrapClient = (client: PoolClient): PoolClient => new Proxy(client, {
    get(target, property) {
      const method: unknown = Reflect.get(target, property);
      if (property === "query" && typeof method === "function") return (...args: unknown[]) => {
        const samples = current();
        const result: unknown = Reflect.apply(method, target, args);
        assert(result && typeof result === "object" && "then" in result, "Repository SQL observation requires promise queries.");
        return Promise.resolve(result).catch(error => {
          const code = errorCode(error);
          if (samples && /^[A-Z0-9]{5}$/.test(code)) increment(samples.errors, code);
          throw error;
        });
      };
      return typeof method === "function" ? method.bind(target) : method;
    },
  });
  return new Proxy(pool, {
    get(target, property) {
      const method: unknown = Reflect.get(target, property);
      if (property === "connect") return async () => {
        const samples = current(), started = performance.now();
        if (samples) {
          observePool(pool, samples);
          if (pool.idleCount === 0 && pool.totalCount >= workerCount) samples.queuedAcquisitions++;
        }
        try {
          return wrapClient(await pool.connect());
        } catch (error) {
          if (samples) samples.acquisitionFailures++;
          throw error;
        } finally {
          if (samples) {
            samples.acquisitionMs.push(performance.now() - started);
            observePool(pool, samples);
          }
        }
      };
      return typeof method === "function" ? method.bind(target) : method;
    },
  });
}

async function workers(jobs: readonly (() => Promise<void>)[], check: () => void, failed?: () => void) {
  let next = 0;
  const results = await Promise.allSettled(Array.from({ length: Math.min(workerCount, jobs.length) }, async () => {
    for (;;) {
      check();
      const index = next++;
      if (index >= jobs.length) return;
      try { await jobs[index](); }
      catch (error) {
        if (!failed) throw error;
        failed();
      }
    }
  }));
  const failure = results.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

function lockMonitor(monitor: Pool, pool: Pool, applications: readonly string[], samples: PgSamples, check: () => void) {
  const stop = new AbortController();
  const result = { requestedIntervalMs: 20, samples: 0, samplesWithLockWaits: 0, waitingBackendObservations: 0,
    maximumWaitingBackends: 0, maximumOwnedBackendCount: 0, maximumActiveOwnedBackends: 0,
    maximumObservedSampleGapMs: 0, waitEvents: {} as Record<string, number>, errors: {} as Record<string, number> };
  let previousSample: number | null = null;
  const running = (async () => {
    while (!stop.signal.aborted) {
      check(); observePool(pool, samples);
      try {
        const row = (await monitor.query<{ backends: number; active: number; waiting: number; events: string[] | null }>(`SELECT
          count(*)::int AS backends,count(*) FILTER (WHERE state='active')::int AS active,
          count(*) FILTER (WHERE wait_event_type='Lock')::int AS waiting,
          array_agg(DISTINCT wait_event) FILTER (WHERE wait_event_type='Lock') AS events
          FROM pg_stat_activity WHERE datname=current_database() AND application_name=ANY($1::text[])`, [applications])).rows[0];
        const now = performance.now();
        if (previousSample !== null) result.maximumObservedSampleGapMs = Math.max(result.maximumObservedSampleGapMs, now - previousSample);
        previousSample = now;
        result.samples++;
        if (row.waiting > 0) result.samplesWithLockWaits++;
        result.waitingBackendObservations += row.waiting;
        result.maximumWaitingBackends = Math.max(result.maximumWaitingBackends, row.waiting);
        result.maximumOwnedBackendCount = Math.max(result.maximumOwnedBackendCount, row.backends);
        result.maximumActiveOwnedBackends = Math.max(result.maximumActiveOwnedBackends, row.active);
        for (const event of row.events ?? []) if (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(event)) increment(result.waitEvents, event);
      } catch (error) {
        increment(result.errors, errorCode(error));
      }
      await delay(20, undefined, { signal: stop.signal }).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
    }
  })().catch(error => { increment(result.errors, errorCode(error)); });
  return async () => {
    stop.abort();
    await running;
    return { ...result, maximumObservedSampleGapMs: round(result.maximumObservedSampleGapMs),
      scope: "Sampled pg_stat_activity, including the monitor and fixture owner connection; short waits can be missed." };
  };
}

async function sourceManifest(paths: readonly string[]) {
  assert(paths.length > 0 && paths.length <= 16);
  return Promise.all(paths.map(async path => {
    const absolute = resolve(workspace, path), local = relative(workspace, absolute);
    assert(local && !local.startsWith("..") && !isAbsolute(local) && /\.(ts|sql)$/.test(local));
    const content = await readFile(absolute);
    return { path: local.replaceAll("\\", "/"), bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  }));
}

function increasing(messages: readonly Message[]) {
  return messages.every((message, index) => index === 0 || BigInt(messages[index - 1].messageSequence) < BigInt(message.messageSequence));
}

type PrivateActivity = Readonly<{
  conversations: number; messages: number; participants: number; push: number; email: number;
  syncRows: number; syncByKind: Readonly<Record<string, number>>;
}>;

async function privateActivity(pool: Pool): Promise<PrivateActivity> {
  const [counts, journal] = await Promise.all([
    pool.query<Omit<PrivateActivity, "syncByKind">>(`SELECT
      (SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages,
      (SELECT count(*)::int FROM conversation_participant) AS participants,
      (SELECT count(*)::int FROM push_notification_job) AS push,(SELECT count(*)::int FROM email_notification_intent) AS email,
      (SELECT count(*)::int FROM messaging_sync_change) AS "syncRows"`),
    pool.query<{ kind: string; count: number }>('SELECT kind,count(*)::int AS count FROM messaging_sync_change GROUP BY kind ORDER BY kind'),
  ]);
  for (const row of journal.rows) assert(["conversation", "workspace", "receipts"].includes(row.kind));
  return { ...counts.rows[0], syncByKind: Object.fromEntries(journal.rows.map(row => [row.kind, row.count])) };
}

function assertNoPrivateFanout(activity: PrivateActivity) {
  assert.deepEqual({ conversations: activity.conversations, messages: activity.messages, participants: activity.participants,
    push: activity.push, email: activity.email }, { conversations: 0, messages: 0, participants: 0, push: 0, email: 0 });
  assert.equal(activity.syncByKind.conversation ?? 0, 0);
  assert.equal(activity.syncByKind.receipts ?? 0, 0);
  assert.equal(activity.syncRows, activity.syncByKind.workspace ?? 0);
}

async function blockedHistory(pool: Pool, repository: ContentionRepository, privateRepository: ReturnType<typeof createMessagingRepository>,
  roomId: string, viewer: ChatMemberFixture, sender: ChatMemberFixture, viewerActor: Actor, senderActor: Actor,
  expectation: "filtered" | "baseline_denial", check: () => void) {
  const beforeTail = await privateActivity(pool);
  // Append before blocking: the historical baseline also denies the blocked
  // sender. This produces identical persisted corpora without bypassing policy.
  for (let index = 0; index < 25; index++) {
    check();
    await repository.persistMessage(senderActor, { roomId, expectedGeneration: "0", body: "Synthetic hidden-author benchmark tail.", clientMessageId: randomUUID() });
  }
  const beforeBlock = await privateActivity(pool);
  assert.deepEqual(beforeBlock, beforeTail, "Group tail messages must not fan out into private messaging or its journal.");
  const privateActor = await chatActorFor(viewer);
  await privateRepository.blockUser(privateActor, sender.userId);
  const results = [];
  try {
    for (const direction of ["recent", "forward"] as const) {
      check(); const started = performance.now();
      try {
        const page = await repository.listMessages(viewerActor, { roomId, expectedGeneration: "0", limit: 10,
          ...(direction === "forward" ? { afterSequence: "0" } : {}) });
        assert.equal(expectation, "filtered", "The copied baseline no longer reproduces its block denial.");
        const hiddenRows = page.items.filter(message => message.senderIdentityId === sender.identityId).length;
        assert.equal(page.items.length, 10);
        assert.equal(hiddenRows, 0);
        assert(increasing(page.items));
        results.push({ direction, status: "PASS", latencyMs: round(performance.now() - started), visibleRows: page.items.length,
          hiddenAuthorRows: hiddenRows, numericAscending: true, contiguousHiddenTailRows: 55 });
      } catch (error) {
        const code = errorCode(error);
        if (expectation !== "baseline_denial" || code !== "UNAVAILABLE:BLOCK_CONFLICT") throw error;
        results.push({ direction, status: "EXPECTED_BASELINE_DENIAL", latencyMs: round(performance.now() - started), errorCode: code,
          contiguousHiddenTailRows: 55 });
      }
    }
  } finally {
    await privateRepository.unblockUser(privateActor, sender.userId);
  }
  const afterBlockCycle = await privateActivity(pool);
  assertNoPrivateFanout(afterBlockCycle);
  return { outsideThroughputMeasurement: true, expectation, requests: results,
    journal: { beforeGroupTail: beforeTail.syncByKind, afterGroupTail: beforeBlock.syncByKind,
      afterCanonicalBlockCycle: afterBlockCycle.syncByKind,
      canonicalBlockWorkspaceRowDelta: afterBlockCycle.syncRows - beforeBlock.syncRows,
      note: "Canonical block/unblock legitimately invalidates the two affected accounts' workspaces." } };
}

/** SQL/repository contention only. The caller controls whether to instantiate
 * the exact017 snapshot or the current018 fixture; both use this same workload.
 * Every returned/failed run writes a new private report and closes its fixture. */
export async function runChatRoomContentionBenchmark(options: ChatContentionOptions): Promise<Readonly<Record<string, unknown>>> {
  assert(/^[a-z][a-z0-9-]{0,47}$/.test(options.label));
  if (options.sourceCommit !== undefined) assert(/^[a-f0-9]{40}$/.test(options.sourceCommit));
  if (options.databaseLimits) {
    assert(Number.isFinite(options.databaseLimits.cpuCores) && options.databaseLimits.cpuCores > 0 && options.databaseLimits.cpuCores <= 64);
    assert(Number.isSafeInteger(options.databaseLimits.memoryBytes) && options.databaseLimits.memoryBytes >= 128 * 1024 * 1024);
  }
  const output = chatBenchmarkOutputPath(options.output);
  chatTestDatabaseURL();
  await ensureChatBenchmarkOutput(output);
  const started = performance.now(), cpuStarted = process.cpuUsage();
  let fixture: Fixture | undefined, monitor: Pool | undefined, currentPg: PgSamples | null = null;
  let successful = false, phase = "source-manifest", maximumRssBytes = 0, minimumHostFreeBytes = freemem();
  const cohorts: Record<string, unknown>[] = [];
  const report: Record<string, unknown> = {
    version: 1, kind: "bounded-chat-room-sql-contention", label: options.label, measuredAt: new Date().toISOString(),
    sourceCommit: options.sourceCommit ?? null,
    workload: { cohortSizes, workers: workerCount, primaryPoolMaximum: workerCount, monitorPoolMaximum: 1,
      fixtureOwnerPoolMaximum: 1, maximumOwnedDatabaseConnections: 10, storedSyntheticAccounts: 505,
      cursorTargets, ...operationCounts, initialMessagesPerRoom: 20, roomCapacity: 600 },
    environment: { node: process.version, platform: platform(), architecture: arch(), logicalCpus: cpus().length,
      cpuModels: [...new Set(cpus().map(cpu => cpu.model))].slice(0, 4), hostMemoryBytes: totalmem(),
      operatorObservedDatabaseLimits: options.databaseLimits ?? null },
    cohorts, noExternalProviderCalls: true, sqlOnly: true, noHttpRealtimeOrProductionCapacityClaim: true,
    noRawIdentifiersBodiesCredentialsOrSqlValues: true,
  };
  const check = () => {
    options.signal?.throwIfAborted();
    assert(performance.now() - started < 15 * 60_000, "The benchmark reached its fifteen-minute ceiling.");
    maximumRssBytes = Math.max(maximumRssBytes, process.memoryUsage().rss);
    minimumHostFreeBytes = Math.min(minimumHostFreeBytes, freemem());
    assert(maximumRssBytes < 512 * 1024 * 1024, "The benchmark controller reached its memory ceiling.");
    assert(minimumHostFreeBytes >= 512 * 1024 * 1024, "The host reached the benchmark free-memory floor.");
  };
  const progress = (value: string) => { phase = value; options.onProgress?.(value); check(); };
  try {
    report.sources = await sourceManifest(options.sourceFiles ?? [
      "benchmarks/chat-room-contention.ts", "src/lib/chat-rooms/repository.ts", "src/lib/chat-rooms/transactions.ts",
      "src/lib/chat-rooms/permissions.ts", "db/migrations/017_chat_room_foundations.sql", "db/migrations/018_chat_room_permission_corrections.sql",
    ]);
    progress("fixture");
    fixture = await (options.createFixture?.() ?? chatFixture(undefined, { maxConnections: workerCount, statementTimeoutMs: 10_000 }));
    const pool = fixture.pool;
    assert.equal(pool.options.max, workerCount, "The fixture must use the same eight-connection pool in both runs.");
    assert.match(fixture.schema, /^chat_test_[a-f0-9]{32}$/);
    const primaryApplication = (await pool.query<{ application: string }>("SELECT current_setting('application_name') AS application")).rows[0].application;
    assert.match(primaryApplication, /^chat_fixture_[a-f0-9-]{36}$/);
    const monitorApplication = `chat_contention_monitor_${randomUUID()}`;
    monitor = new Pool({ connectionString: fixture.connectionString, max: 1, application_name: monitorApplication,
      connectionTimeoutMillis: 2_000, statement_timeout: 2_000, query_timeout: 3_000 });
    const applications = [primaryApplication, primaryApplication.replace("chat_fixture_", "chat_fixture_admin_"), monitorApplication];
    const repository = (options.createRepository ?? createChatRoomRepository)(observedPool(pool, () => currentPg));
    const privateRepository = createMessagingRepository(pool);
    const createActor = options.createActor ?? chatActorFor;
    report.database = (await pool.query(`SELECT current_setting('server_version_num')::int AS "serverVersion",
      current_setting('max_connections')::int AS "maxConnections",pg_size_bytes(current_setting('shared_buffers'))::float8 AS "sharedBuffersBytes",
      pg_size_bytes(current_setting('work_mem'))::float8 AS "workMemBytes",current_setting('session_replication_role') AS "replicationRole"`)).rows[0];
    const integrity = (await pool.query(`SELECT
      (SELECT count(*)::int FROM pg_trigger trigger_row JOIN pg_class relation ON relation.oid=trigger_row.tgrelid JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace
        WHERE namespace.nspname=current_schema() AND trigger_row.tgenabled NOT IN ('O','A')) AS "disabledTriggers",
      (SELECT count(*)::int FROM pg_constraint constraint_row JOIN pg_namespace namespace ON namespace.oid=constraint_row.connamespace
        WHERE namespace.nspname=current_schema() AND NOT constraint_row.convalidated) AS "unvalidatedConstraints"`)).rows[0];
    assert.deepEqual(integrity, { disabledTriggers: 0, unvalidatedConstraints: 0 });
    assert.equal((report.database as { replicationRole: string }).replicationRole, "origin");
    report.integrityPreflight = integrity;

    progress("seed-accounts");
    const seedStarted = performance.now();
    const admin = await seedChatMember(pool, { role: "admin", noProfile: true });
    const readers: ChatMemberFixture[] = Array(500);
    await workers(Array.from({ length: 500 }, (_, index) => async () => { readers[index] = await seedChatMember(pool); }), check);
    const sender = await seedChatMember(pool), historyReader = await seedChatMember(pool);
    const modTarget = await seedChatMember(pool), joiner = await seedChatMember(pool);
    const adminActor = await createActor(admin), senderActor = await createActor(sender), historyActor = await createActor(historyReader);
    const modActor = await createActor(modTarget), joinerActor = await createActor(joiner);
    const readerActors = await Promise.all(readers.map(createActor));
    const rooms: { id: string; size: number; modState: MemberState }[] = [];
    for (const size of cohortSizes) {
      progress(`seed-room-${size}`);
      const room = await repository.createPlatformRoom(adminActor, { name: `Synthetic contention cohort ${size}`, status: "active", visibility: "public", maxMembers: 600 });
      await workers(readerActors.slice(0, size).map(actor => async () => { await repository.joinRoom(actor, { roomId: room.id }); }), check);
      await repository.joinRoom(senderActor, { roomId: room.id });
      await repository.joinRoom(historyActor, { roomId: room.id });
      const modState = await repository.joinRoom(modActor, { roomId: room.id });
      for (let index = 0; index < 20; index++) await repository.persistMessage(historyActor, {
        roomId: room.id, expectedGeneration: "0", body: "Synthetic visible contention history.", clientMessageId: randomUUID(),
      });
      rooms.push({ ...room, size, modState });
    }
    report.seed = { elapsedMs: round(performance.now() - seedStarted), accounts: 505, rooms: rooms.length,
      membershipsBeforeLoad: cohortSizes.reduce((sum, size) => sum + size + 3, 0),
      authenticationFixtureRows: 505, simultaneousDatabaseWorkers: workerCount, initialMessages: 100,
      note: "Stored synthetic auth/session rows do not reserve PostgreSQL connections." };
    const seededPrivateActivity = await privateActivity(pool);
    report.seededPrivateActivity = seededPrivateActivity;
    assertNoPrivateFanout(seededPrivateActivity);

    for (const room of rooms) {
      progress(`load-${room.size}`);
      const privateActivityBeforeLoad = await privateActivity(pool);
      const operationSamples = new Map<OperationName, OperationSamples>();
      const samples = pgSamples(); currentPg = samples;
      const stopMonitor = lockMonitor(monitor, pool, applications, samples, check);
      let failedJobs = 0, joinState: MemberState | null = null, modState = room.modState;
      const measured = async <Result>(name: OperationName, operation: () => Promise<Result>): Promise<Result> => {
        check();
        const sample = operationSamples.get(name) ?? { durations: [], successes: 0, failures: 0, errors: {} };
        operationSamples.set(name, sample);
        const began = performance.now();
        try { const value = await operation(); sample.successes++; return value; }
        catch (error) { sample.failures++; increment(sample.errors, errorCode(error)); throw error; }
        finally { sample.durations.push(performance.now() - began); }
      };
      const jobs: (() => Promise<void>)[] = [
        async () => {
          for (let cycle = 0; cycle < operationCounts.joinLeaveCycles; cycle++) {
            joinState = await measured("joinRoom", () => repository.joinRoom(joinerActor, {
              roomId: room.id, ...(joinState ? { expectedGeneration: joinState.membershipGeneration } : {}),
            }));
            joinState = await measured("leaveRoom", () => repository.leaveRoom(joinerActor, {
              roomId: room.id, expectedGeneration: joinState!.membershipGeneration, expectedVersion: joinState!.version,
            }));
          }
        },
        async () => {
          for (let cycle = 0; cycle < operationCounts.moderationCycles; cycle++) {
            for (const membershipStatus of ["restricted", "active"] as const) {
              modState = await measured(membershipStatus === "restricted" ? "restrictMember" : "restoreMember", () => repository.changeMembership(adminActor, {
                roomId: room.id, userId: modTarget.userId, expectedGeneration: modState.membershipGeneration,
                expectedVersion: modState.version, membershipStatus,
              }));
            }
          }
        },
      ];
      // Interleave fixed background operations with reader jobs. Each reader's
      // three targets stay ordered while eight workers bound DB concurrency.
      for (let index = 0; index < Math.max(room.size, operationCounts.sends, operationCounts.historyReads); index++) {
        if (index < operationCounts.sends) jobs.push(async () => {
          await measured("persistMessage", () => repository.persistMessage(senderActor, { roomId: room.id, expectedGeneration: "0",
            body: "Synthetic concurrent contention message.", clientMessageId: randomUUID() }));
        });
        if (index < operationCounts.historyReads) jobs.push(async () => {
          await measured("listMessages", async () => {
            const page = await repository.listMessages(historyActor, { roomId: room.id, expectedGeneration: "0", limit: 10 });
            assert.equal(page.items.length, 10); assert(increasing(page.items));
          });
        });
        if (index < room.size) jobs.push(async () => {
          for (const sequence of cursorTargets) await measured("advanceRead", () => repository.advanceRead(readerActors[index], {
            roomId: room.id, expectedGeneration: "0", sequence,
          }));
        });
      }
      const phaseStarted = performance.now();
      let lockSamples, phaseError: unknown, phaseFailed = false, elapsedMs = 0;
      try { await workers(jobs, check, () => { failedJobs++; }); }
      catch (error) { phaseFailed = true; phaseError = error; }
      finally {
        elapsedMs = performance.now() - phaseStarted;
        currentPg = null;
        lockSamples = await stopMonitor();
      }
      const metrics = Object.fromEntries([...operationSamples].map(([name, value]) => [name, {
        count: value.durations.length, successful: value.successes, failed: value.failures,
        successfulOperationsPerSecond: round(value.successes / (elapsedMs / 1_000)), latencyMs: latency(value.durations), errors: value.errors,
      }]));
      const successfulOperations = [...operationSamples.values()].reduce((sum, sample) => sum + sample.successes, 0);
      const cohort: Record<string, unknown> = { members: room.size, measuredDurationMs: round(elapsedMs), failedJobs,
        successfulOperations, successfulOperationsPerSecond: round(successfulOperations / (elapsedMs / 1_000)), operations: metrics,
        pool: { acquisitionLatencyMs: latency(samples.acquisitionMs), queuedAcquisitions: samples.queuedAcquisitions,
          acquisitionFailures: samples.acquisitionFailures, maximumTotalConnections: samples.maximumPoolTotal,
          maximumWaitingCount: samples.maximumPoolWaiting, maximumIdleConnections: samples.maximumPoolIdle },
        postgres: { errorCodes: samples.errors, deadlocks: samples.errors["40P01"] ?? 0,
          statementTimeoutsOrCancellations: samples.errors["57014"] ?? 0, lockTimeouts: samples.errors["55P03"] ?? 0,
          lockSamples },
      };
      cohorts.push(cohort);
      if (phaseFailed) throw phaseError;
      progress(`verify-${room.size}`);
      const privateActivityAfterLoad = await privateActivity(pool);
      cohort.privateActivity = { beforeLoad: privateActivityBeforeLoad, afterLoad: privateActivityAfterLoad };
      assert.deepEqual(privateActivityAfterLoad, privateActivityBeforeLoad, "Group operations must not generate private conversations, messages, provider jobs or journal changes.");
      assertNoPrivateFanout(privateActivityAfterLoad);
      const cursors = (await pool.query<{ members: number; correct: number }>(`SELECT count(*)::int AS members,
        count(*) FILTER (WHERE "lastReadSequence"=20 AND "membershipStatus"='active' AND "membershipGeneration"=0)::int AS correct
        FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=ANY($2::uuid[])`, [room.id, readers.slice(0, room.size).map(member => member.identityId)])).rows[0];
      const ordering = (await pool.query<{ messages: number; distinct: number; first: string; last: string }>(`SELECT count(*)::int AS messages,
        count(DISTINCT "messageSequence")::int AS distinct,min("messageSequence")::text AS first,max("messageSequence")::text AS last
        FROM chat_room_message WHERE "roomId"=$1`, [room.id])).rows[0];
      cohort.correctness = { cursors, ordering, moderationTargetActive: modState.membershipStatus === "active",
        joiningMemberLeft: joinState !== null && (joinState as MemberState).membershipStatus === "left" };
      assert.equal(failedJobs, 0);
      assert.deepEqual(cursors, { members: room.size, correct: room.size });
      assert.deepEqual(ordering, { messages: 50, distinct: 50, first: "1", last: "50" });
      assert.equal(modState.membershipStatus, "active");
      assert(joinState !== null && (joinState as MemberState).membershipStatus === "left");
      assert(lockSamples.samples > 0 && Object.keys(lockSamples.errors).length === 0);
      assert(lockSamples.maximumOwnedBackendCount <= 10);
      assert(samples.maximumPoolTotal <= workerCount);
      progress(`blocked-history-${room.size}`);
      cohort.blockedHistory = await blockedHistory(pool, repository, privateRepository, room.id, readers[0], sender,
        readerActors[0], senderActor, options.blockedHistoryExpectation ?? "filtered", check);
    }
    progress("final-isolation");
    const isolated = (await pool.query(`SELECT
      (SELECT count(*)::int FROM "user") AS accounts,(SELECT count(*)::int FROM chat_room) AS rooms,
      (SELECT count(*)::int FROM chat_room_message) AS messages,(SELECT count(*)::int FROM user_block) AS blocks`)).rows[0];
    const finalPrivateActivity = await privateActivity(pool);
    report.finalCountsAndIsolation = { ...isolated, privateActivity: finalPrivateActivity };
    assert.deepEqual(isolated, { accounts: 505, rooms: 5, messages: 375, blocks: 0 });
    assertNoPrivateFanout(finalPrivateActivity);
    successful = true;
  } catch (error) {
    report.failurePhase = phase; report.errorCode = errorCode(error);
  } finally {
    currentPg = null;
    try { await monitor?.end(); report.monitorPoolClosed = true; }
    catch { successful = false; report.monitorPoolClosed = false; }
    try { await fixture?.close(); report.ownedFixtureCleaned = fixture ? true : null; }
    catch { successful = false; report.ownedFixtureCleaned = false; }
    report.status = successful ? "PASS" : "FAIL";
    report.elapsedMs = round(performance.now() - started);
    report.controllerResources = { maximumRssBytes, minimumHostFreeBytes, cpuMicroseconds: process.cpuUsage(cpuStarted),
      finalRssBytes: process.memoryUsage().rss, scope: "Process/host observations at operation boundaries and requested20ms monitor polls." };
    await ensureChatBenchmarkOutput(output);
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 2 && args[0] === "--output"), "Use only --output below ignored dist.");
  const abort = new AbortController(), cancel = () => abort.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
    const report = await runChatRoomContentionBenchmark({ label: "corrected", output: args[1] ?? "dist/chat-room-contention/result.json",
      signal: abort.signal, onProgress: phase => console.log(JSON.stringify({ phase: `chat-contention.${phase}` })) });
    console.log(JSON.stringify({ status: report.status, elapsedMs: report.elapsedMs, ownedFixtureCleaned: report.ownedFixtureCleaned }));
    if (report.status !== "PASS") process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel); process.off("SIGTERM", cancel);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(() => {
  console.error("Chat contention benchmark rejected unsafe configuration or could not retain its report.");
  process.exitCode = 1;
});
