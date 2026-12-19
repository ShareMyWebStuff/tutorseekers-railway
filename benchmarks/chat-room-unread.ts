import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Client, type Pool } from "pg";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository.js";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository.js";
import { createRoomUnreadRepository } from "../src/lib/chat-rooms/unread-repository.js";
import { createUnreadSummaryController } from "../src/lib/chat-rooms/client/unread-summary.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL } from "../tests/chat-test-helpers.js";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms.js";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans.js";

const roomCounts = [1, 10, 25, 50, 100] as const;
const participantCounts = [10, 50, 100, 250, 500, 1_000] as const;
const primarySamples = 100;
type Fixture = Awaited<ReturnType<typeof chatFixture>>;
type Account = { userId: string; sessionId: string; identityId: string };
type Room = { n: number; id: string };
const percentile = (values: readonly number[], fraction: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
};
const timings = (values: readonly number[]) => ({ samples: values.length, medianMs: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maximumMs: Math.max(...values) });
export function parseUnreadBenchmarkOptions(args: readonly string[]) {
  assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Only --output <new ignored JSON file> is supported.");
  return { output: chatBenchmarkOutputPath(args[1] ?? "dist/chat-room-unread-benchmark/result.json") };
}

/** All ordinary constraints, allocation and notification triggers remain on.
 * Only this fixture's disposable schema is populated. No recipient message
 * rows or altered sequence-allocation rules are used to make seeding faster. */
async function seed(fixture: Fixture, check: () => void) {
  const { pool } = fixture;
  await pool.query('CREATE TABLE unread_benchmark_account(n integer PRIMARY KEY,"userId" text UNIQUE NOT NULL,"identityId" uuid UNIQUE NOT NULL,"sessionId" text UNIQUE NOT NULL)');
  await pool.query('CREATE TABLE unread_benchmark_room(n integer PRIMARY KEY,id uuid UNIQUE NOT NULL)');
  await pool.query('INSERT INTO unread_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid(),gen_random_uuid()::text FROM generate_series(0,1005) n');
  await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role)
    SELECT "userId",'Fictional unread benchmark account',"userId"||'@example.test',true,CASE WHEN n=0 THEN 'admin' ELSE 'student' END FROM unread_benchmark_account ORDER BY n`);
  await pool.query('INSERT INTO messaging_identity(id,"userId") SELECT "identityId","userId" FROM unread_benchmark_account ORDER BY n');
  await pool.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT "userId",'adult','unverified','enabled' FROM unread_benchmark_account WHERE n<>0 ORDER BY n`);
  await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","updatedAt") SELECT "sessionId","userId",gen_random_uuid()::text,clock_timestamp()+interval '4 hours',clock_timestamp() FROM unread_benchmark_account WHERE n BETWEEN 1 AND 8 ORDER BY n`);
  await pool.query('INSERT INTO unread_benchmark_room SELECT n,gen_random_uuid() FROM generate_series(1,106) n');
  await pool.query(`INSERT INTO chat_room(id,"ownershipType","createdByIdentityId",name,visibility,audience,status,"maxMembers")
    SELECT r.id,'platform',a."identityId",'Fictional unread benchmark room '||r.n,'public','adults','active',2000 FROM unread_benchmark_room r CROSS JOIN unread_benchmark_account a WHERE a.n=0 ORDER BY r.n`);
  await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT r.id,a."identityId" FROM unread_benchmark_room r CROSS JOIN unread_benchmark_account a WHERE a.n IN (1,2) ORDER BY r.n,a.n`);
  for (let index = 0; index < roomCounts.length; index++) {
    check(); await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT r.id,a."identityId" FROM unread_benchmark_room r CROSS JOIN unread_benchmark_account a WHERE a.n=$1 AND r.n<=$2 ORDER BY r.n`, [index + 3, roomCounts[index]]);
  }
  for (let index = 0; index < participantCounts.length; index++) {
    check(); await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT r.id,a."identityId" FROM unread_benchmark_room r CROSS JOIN unread_benchmark_account a WHERE r.n=$1 AND a.n BETWEEN 8 AND $2 ORDER BY a.n`, [101 + index, participantCounts[index] + 5]);
  }
  const accounts = (await pool.query<Account & { n: number }>('SELECT n,"userId","identityId","sessionId" FROM unread_benchmark_account WHERE n BETWEEN 1 AND 8 ORDER BY n')).rows;
  const rooms = (await pool.query<Room>('SELECT n,id FROM unread_benchmark_room ORDER BY n')).rows;
  return { accounts, rooms };
}
async function append(pool: Pool, room: Room, first: number, last: number, check: () => void) {
  for (let begin = first; begin <= last; begin += 500) {
    check(); const end = Math.min(last, begin + 499);
    await pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId")
      SELECT $1,a."identityId",0,'A fictional unread benchmark explanation.',gen_random_uuid()
      FROM generate_series($2::int,$3::int) s(n) JOIN unread_benchmark_account a ON a.n=1+(s.n%2) ORDER BY s.n`, [room.id, begin, end]);
  }
}
async function analyze(pool: Pool) {
  for (const name of ["user", "session", "messaging_identity", "messaging_profile", "chat_room", "chat_room_member", "chat_room_message", "user_block"]) await pool.query(`ANALYZE "${name}"`);
}
async function explain(fixture: Fixture, capture: ReturnType<typeof createPerformanceQueryCapture>, label: string) {
  const results = [];
  for (const query of capture.privateQueries()) {
    if (query.writes || query.label !== label) continue;
    const client = await fixture.pool.connect();
    try {
      await client.query("BEGIN");
      assert.equal((await client.query('SELECT current_schema() AS schema')).rows[0].schema, fixture.schema);
      await client.query("SET LOCAL statement_timeout='30000ms'");
      const result = await client.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${query.text}`, [...query.values]);
      results.push({ label: query.label, sqlSha256: createHash("sha256").update(query.text).digest("hex"), ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"]) });
    } finally { await client.query("ROLLBACK"); client.release(); }
  }
  return results;
}

async function main() {
  const options = parseUnreadBenchmarkOptions(process.argv.slice(2)); chatTestDatabaseURL();
  await ensureChatBenchmarkOutput(options.output);
  const begun = performance.now(), cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
  const cancellation = new AbortController(), abort = () => cancellation.abort();
  process.once("SIGINT", abort); process.once("SIGTERM", abort);
  let fixture: Fixture | undefined, phase = "fixture", successful = false, maximumRssBytes = 0, minimumFreeBytes = Infinity, ownedApplicationName: string | undefined;
  const report: Record<string, unknown> = { version: 1, kind: "isolated-authoritative-group-unread", startedAt: new Date().toISOString(),
    environment: { node: process.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, hostMemoryBytes: totalmem(), platform: process.platform },
    noProductionData: true, triggersEnabled: true, primarySamples, warmupSamples: 5,
    scope: "Canonical PostgreSQL repository costs, database concurrency and bounded simulated clients; browser/service recovery timing is measured separately by chat:test:unread." };
  const check = () => {
    cancellation.signal.throwIfAborted(); const rss = process.memoryUsage().rss, free = freemem(); maximumRssBytes = Math.max(maximumRssBytes, rss); minimumFreeBytes = Math.min(minimumFreeBytes, free);
    assert(rss < 768 * 1024 * 1024, "Benchmark controller reached its 768MiB bound."); assert(free > 256 * 1024 * 1024, "Host free memory fell below 256MiB.");
  };
  try {
    fixture = await chatFixture(undefined, { maxConnections: 6, statementTimeoutMs: 120_000 });
    const pool = fixture.pool, secret = randomUUID() + randomUUID();
    ownedApplicationName = (await pool.query("SELECT current_setting('application_name') AS name")).rows[0].name;
    report.database = (await pool.query(`SELECT version() AS version,current_setting('shared_buffers') AS "sharedBuffers",current_setting('work_mem') AS "workMem",current_setting('max_connections') AS "maxConnections",current_setting('jit') AS jit,current_setting('session_replication_role') AS "replicationRole"`)).rows[0];
    assert.equal((report.database as { replicationRole: string }).replicationRole, "origin");
    phase = "seed-memberships"; const dataset = await seed(fixture, check), { accounts, rooms } = dataset;
    const actors = await Promise.all(accounts.map(chatActorFor));
    const capture = createPerformanceQueryCapture(pool, { maxQueries: 512 });
    const unread = createRoomUnreadRepository(capture.pool, { secret }), messages = createRoomMessageRepository(pool, { secret }), domain = createChatRoomRepository(pool);
    const samples: Record<string, unknown>[] = [], plans: Record<string, unknown>[] = [];
    const measuredSummary = async (index: number, description: string, samplesCount: number, expectedTotal: string, sizes: readonly number[]) => {
      const actor = actors[index + 2], count = roomCounts[index], requested = rooms.slice(0, count).map(room => room.id), times: number[] = [];
      const label = `summary-${count}-${description}`;
      const prior = capture.metrics().find(metric => metric.label === label)?.statements ?? 0;
      for (let sample = -5; sample < samplesCount; sample++) {
        check(); const started = performance.now();
        const result = await capture.run(label, () => unread.summary(actor, { roomIds: requested }));
        assert.equal(result.total, expectedTotal, "Authoritative summary did not match the independent seeded message count.");
        assert.equal(result.unreadRooms, expectedTotal === "0" ? "0" : String(count));
        assert.equal(result.rooms.length, count);
        assert.equal(result.rooms.reduce((total, room) => total + BigInt(room.count), 0n).toString(), expectedTotal);
        if (sample >= 0) times.push(performance.now() - started);
      }
      const statements = (capture.metrics().find(metric => metric.label === label)?.statements ?? 0) - prior;
      const timing = timings(times);
      samples.push({ scenario: description, joinedRooms: count, roomMessageCounts: sizes, expectedTotal, ...timing, queryStatementsIncludingWarmup: statements, statementsPerRequest: statements / (samplesCount + 5), targetP95Ms: count === 50 && sizes.every(value => value === 10_000) ? 200 : null });
      if (count === 50 && sizes.every(value => value === 10_000) || description === "100105-message-room" || description === "zero-unread-indexed-tail") plans.push(...await explain(fixture!, capture, label));
      console.log(JSON.stringify({ phase: "summary", scenario: description, rooms: count, p95Ms: timing.p95Ms }));
    };
    phase = "seed-100";
    for (const room of rooms) await append(pool, room, 1, 100, check);
    await analyze(pool);
    for (let index = 0; index < roomCounts.length; index++) await measuredSummary(index, "100-messages-per-room", index === 3 ? 100 : 20, String(roomCounts[index] * 100), Array(roomCounts[index]).fill(100));
    for (const depth of [1_000, 10_000]) {
      phase = `seed-${depth}`; const previous = depth === 1_000 ? 100 : 1_000;
      for (const room of rooms.slice(0, 50)) {
        await append(pool, room, previous + 1, depth, check);
        if (room.n % 10 === 0) console.log(JSON.stringify({ phase, completedRooms: room.n, totalRooms: 50 }));
      }
      await analyze(pool); phase = `samples-${depth}`;
      for (let index = 0; index < roomCounts.length; index++) {
        const count = roomCounts[index], sizes = Array.from({ length: count }, (_, position) => position < 50 ? depth : 100);
        await measuredSummary(index, depth === 10_000 && count === 100 ? "50-deep-plus-50-small-rooms" : `${depth}-messages-primary-rooms`, index === 3 ? primarySamples : 20, String(sizes.reduce((sum, value) => sum + value, 0)), sizes);
      }
    }
    phase = "blocked-author-heavy";
    await pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [accounts[5].identityId, accounts[1].identityId]);
    await analyze(pool);
    await measuredSummary(3, "half-authors-bilaterally-blocked", primarySamples, "250000", Array(50).fill(10_000));
    await pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [accounts[5].identityId, accounts[1].identityId]);
    assert.equal((await unread.summary(actors[5], {})).total, "500000");
    phase = "participant-grid";
    const participantSamples = [];
    for (let index = 0; index < participantCounts.length; index++) {
      const roomId = rooms[100 + index].id, actor = actors[7], shell = await messages.openShell(actor, { roomId }), values: number[] = [];
      for (let sample = -5; sample < 20; sample++) {
        check(); const started = performance.now(); const state = await unread.get(actor, { roomId, context: shell.context }); assert.equal(state.count, "100");
        if (sample >= 0) values.push(performance.now() - started);
      }
      participantSamples.push({ participants: participantCounts[index], ...timings(values) });
    }
    report.participantSamples = participantSamples;
    phase = "read-advancement";
    const readingRoom = rooms[1].id, readingActor = actors[3], shell = await messages.openShell(readingActor, { roomId: readingRoom });
    const ids = (await pool.query<{ id: string }>('SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence" LIMIT 105', [readingRoom])).rows;
    const advanceTimes = [];
    for (let index = 0; index < ids.length; index++) {
      check(); const started = performance.now(); await capture.run("unread-advance", () => unread.advance(readingActor, { roomId: readingRoom, context: shell.context, ids: [ids[index].id] }));
      if (index >= 5) advanceTimes.push(performance.now() - started);
    }
    report.readAdvancement = { ...timings(advanceTimes), targetP95Ms: 100, operations: 105, committedMonotonePosition: "105" };
    assert.equal((await pool.query('SELECT "lastReadSequence"::text AS value FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [readingRoom, accounts[3].identityId])).rows[0].value, "105");
    phase = "concurrent-snapshot-sends";
    let invalidations = 0;
    const listener = await pool.connect();
    const observed = () => { invalidations++; };
    listener.on("notification", observed);
    try {
      await listener.query("LISTEN tutorseekers_realtime");
      const values = [];
      for (let cycle = 0; cycle < 25; cycle++) {
        check(); const before = await unread.get(readingActor, { roomId: readingRoom, context: shell.context }); assert(before.readToken);
        const started = performance.now();
        await Promise.all([
          unread.advance(readingActor, { roomId: readingRoom, context: shell.context, markAll: before.readToken }),
          domain.persistMessage(actors[0], { roomId: readingRoom, expectedGeneration: "0", body: "A concurrent fictional benchmark message.", clientMessageId: randomUUID() }),
        ]);
        const after = await unread.get(readingActor, { roomId: readingRoom, context: shell.context }); assert.equal(after.count, "1", "Snapshot marking consumed a concurrently arriving message."); values.push(performance.now() - started);
      }
      report.concurrentSnapshots = { cycles: values.length, ...timings(values), incorrectCounts: 0 };
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", observed); listener.release(); }
    report.realtimeInvalidationsObserved = invalidations;
    phase = "sustained-production-reconciliation";
    const liveActor = actors[5], liveRoomId = rooms[0].id;
    let online = true, activeRequests = 0, maximumActiveRequests = 0, maximumQueuedFollowups = 0, maximumTimers = 0, clientRequests = 0, liveNotifications = 0;
    const required: { at: number; target: bigint; delivered?: number }[] = [], deliveryDelays: number[] = [];
    const load = async (roomIds: readonly string[], signal: AbortSignal) => {
      signal.throwIfAborted(); activeRequests++; clientRequests++; maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      try { const result = await unread.summary(liveActor, { roomIds: [...roomIds] }); signal.throwIfAborted(); return result; }
      finally { activeRequests--; }
    };
    const controller = createUnreadSummaryController({ load, isOnline: () => online });
    const sampleController = () => {
      const diagnostics = controller.diagnostics();
      maximumQueuedFollowups = Math.max(maximumQueuedFollowups, diagnostics.dirty ? 1 : 0);
      maximumTimers = Math.max(maximumTimers, Number(diagnostics.timer) + Number(diagnostics.deadline));
    };
    const unwatch = controller.watch(liveRoomId);
    const observedSnapshots: { at: number; total: string }[] = [];
    const unsubscribe = controller.subscribe(() => {
      sampleController();
      const state = controller.getSnapshot(); if (state.status !== "ready" || state.total === null) return;
      const now = performance.now(); observedSnapshots.push({ at: now, total: state.total });
      for (const entry of required) if (entry.delivered === undefined && BigInt(state.total) >= entry.target) { entry.delivered = now; deliveryDelays.push(now - entry.at); }
    });
    const nativeListener = await pool.connect();
    const onLiveNotification = () => { liveNotifications++; controller.invalidate(); sampleController(); };
    const until = async (condition: () => boolean, message: string, timeout = 10_000) => {
      const limit = performance.now() + timeout;
      while (!condition()) { check(); assert(performance.now() < limit, message); await new Promise<void>(resume => setTimeout(resume, 10)); }
    };
    nativeListener.on("notification", onLiveNotification);
    try {
      await nativeListener.query("LISTEN tutorseekers_realtime"); controller.start();
      await until(() => controller.getSnapshot().status === "ready", "Initial native reconciliation did not complete.");
      const initialTotal = BigInt(controller.getSnapshot().total!), workloadStarted = performance.now();
      for (let index = 1; index <= 100; index++) {
        const due = workloadStarted + index * 25, delay = due - performance.now();
        if (delay > 0) await new Promise<void>(resume => setTimeout(resume, delay));
        const at = performance.now(); required.push({ at, target: initialTotal + BigInt(index) });
        await domain.persistMessage(actors[0], { roomId: liveRoomId, expectedGeneration: "0", body: "A sustained fictional benchmark message.", clientMessageId: randomUUID() });
      }
      const cutoff = performance.now(), during = required.filter(entry => entry.delivered !== undefined && entry.delivered <= cutoff).length;
      assert(during > 0, "Continuous inputs starved all production reconciliations until settling.");
      await until(() => controller.getSnapshot().total === (initialTotal + 100n).toString(), "Final sustained invalidation was lost.");
      assert(required.every(entry => entry.delivered !== undefined));
      const beforeBurst = clientRequests;
      for (let count = 0; count < 1_000; count++) controller.recover();
      await until(() => controller.getSnapshot().status === "ready" && !controller.diagnostics().dirty && !controller.diagnostics().request, "Reconnect burst did not settle.");
      const burstRequests = clientRequests - beforeBurst; assert(burstRequests <= 2);
      online = false;
      for (let index = 0; index < 5; index++) await domain.persistMessage(actors[0], { roomId: liveRoomId, expectedGeneration: "0", body: "A fictional disconnected benchmark message.", clientMessageId: randomUUID() });
      online = true; const reconnectAt = performance.now(); controller.recover();
      await until(() => controller.getSnapshot().total === (initialTotal + 105n).toString(), "Restored transport did not reconcile authoritative offline state.");
      report.sustainedReconciliation = { inputMessages: 100, nativeDurationMs: cutoff - workloadStarted, requiredUpdatesDuringInput: during, requiredUpdatesAfterInput: 100 - during,
        joinedRooms: 50, roomMessageCountsAtStart: Array(50).fill(10_000),
        latency: timings(deliveryDelays), finalRequiredUpdateDelayMs: required.at(-1)!.delivered! - required.at(-1)!.at, incorrectCounts: 0, lostFinalUpdates: 0,
        clientRequests, maximumActiveRequests, maximumQueuedFollowups, maximumTimers, liveNotifications, reconnectBurstSignals: 1_000, reconnectBurstRequests: burstRequests,
        offlineMessages: 5, reconnectMs: performance.now() - reconnectAt, snapshots: observedSnapshots.length,
        synchronousObserverScope: "Constant-size timestamps only; authoritative totals always come from the actual repository." };
      assert.equal(maximumActiveRequests, 1);
    } finally {
      controller.stop(); unwatch(); unsubscribe();
      await nativeListener.query("UNLISTEN *"); nativeListener.off("notification", onLiveNotification); nativeListener.release();
      await until(() => activeRequests === 0, "An unread request remained active after cleanup.");
      const resources = controller.diagnostics(); assert.equal(resources.timer, false); assert.equal(resources.deadline, false); assert.equal(resources.request, false); assert.equal(resources.interests, 0); assert.equal(resources.running, false);
      report.reconciliationCleanup = resources;
    }
    phase = "deep-room"; await append(pool, rooms[0], 10_001, 100_000, check); await analyze(pool);
    await measuredSummary(0, "100105-message-room", primarySamples, "100105", [100_105]);
    const readMember = await domain.getMembership(actors[2], { roomId: rooms[0].id }); assert(readMember);
    await domain.advanceRead(actors[2], { roomId: rooms[0].id, expectedGeneration: readMember.membershipGeneration, sequence: "100105" });
    await measuredSummary(0, "zero-unread-indexed-tail", primarySamples, "0", [100_105]);
    report.summarySamples = samples;
    phase = "query-plans"; report.queryPlans = plans; assert(!capture.truncated); report.queryMetrics = capture.metrics();
    report.actualCounts = (await pool.query(`SELECT (SELECT count(*)::int FROM "user") AS accounts,(SELECT count(*)::int FROM chat_room) AS rooms,(SELECT count(*)::int FROM chat_room_member) AS memberships,(SELECT count(*)::int FROM chat_room_message) AS messages`)).rows[0];
    report.databaseWrites = { seedMessageRows: 595_600, concurrentMessageRows: 25, sustainedMessageRows: 100, offlineMessageRows: 5, readAdvancementWrites: 105, snapshotReadWrites: 25, zeroStateSetupReadWrites: 1,
      recipientMessageRows: 0, note: "Existing triggers may update allocator/member/audit/invalidation metadata; no per-message per-recipient unread records exist." };
    const primary = samples.find(sample => sample.scenario === "10000-messages-primary-rooms" && sample.joinedRooms === 50)!;
    report.targets = { primarySummaryP95Below200ms: (primary.p95Ms as number) < 200, readAdvancementP95Below100ms: (report.readAdvancement as { p95Ms: number }).p95Ms < 100,
      primarySummaryP95Ms: primary.p95Ms, readAdvancementP95Ms: (report.readAdvancement as { p95Ms: number }).p95Ms, zeroIncorrectCounts: true,
      networkAndReconnectTiming: "See three real browser executions; this database-only benchmark does not claim network capacity." };
    successful = true;
  } catch (error) {
    report.failurePhase = phase; report.errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : "UNREAD_BENCHMARK_FAILED";
    report.failureName = error instanceof Error ? error.name : "Unknown";
    report.failureLocations = error instanceof Error ? error.stack?.split("\n").slice(1, 4).map(line => line.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[fixture-id]")) : [];
  } finally {
    loop.disable(); process.off("SIGINT", abort); process.off("SIGTERM", abort);
    if (fixture) { try {
      await fixture.close();
      const verifier = new Client({ connectionString: chatTestDatabaseURL(), application_name: "unread-benchmark-cleanup-check", connectionTimeoutMillis: 2_000 });
      try {
        await verifier.connect();
        const remaining = (await verifier.query(`SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname=$1) AS schemas,
          (SELECT count(*)::int FROM pg_stat_activity WHERE application_name=$2) AS connections`, [fixture.schema, ownedApplicationName])).rows[0];
        assert.deepEqual(remaining, { schemas: 0, connections: 0 }); report.cleanupVerification = remaining;
      } finally { await verifier.end(); }
      report.ownedSchemaAndPoolsCleaned = true;
    } catch { successful = false; report.ownedSchemaAndPoolsCleaned = false; } }
    else report.ownedSchemaAndPoolsCleaned = null;
    report.status = successful ? "PASS" : "FAIL"; report.elapsedMs = performance.now() - begun;
    report.resources = { maximumRssBytes, minimumFreeBytes, finalMemory: process.memoryUsage(), cpuMicroseconds: process.cpuUsage(cpu), eventLoopDelayMs: { mean: loop.mean / 1e6, p95: loop.percentile(95) / 1e6, maximum: loop.max / 1e6 }, cleanupScope: "Owned schema absence and actual named pool connections independently checked after close; production controller listeners/interests/timers checked separately." };
    await ensureChatBenchmarkOutput(options.output);
    await writeFile(options.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify({ status: report.status, elapsedMs: report.elapsedMs, targets: report.targets, failurePhase: report.failurePhase, ownedSchemaAndPoolsCleaned: report.ownedSchemaAndPoolsCleaned }));
  if (!successful) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(() => { console.error("Unread benchmark rejected its configuration or could not preserve evidence."); process.exitCode = 1; });
