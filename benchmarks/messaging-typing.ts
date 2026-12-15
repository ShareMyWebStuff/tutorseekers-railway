import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createTypingManager } from "../realtime/src/messaging/typing-manager.js";
import { createMessagingNotificationStore } from "../realtime/src/notifications/messaging-store.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { messagingActorFor, messagingFixture, seedMessagingMember } from "../tests/messaging-test-helpers.js";
import { withBrowserCleanup } from "../tests/browser/browser-test-cleanup.js";

// This measures the actual ephemeral production manager, not Socket.IO capacity.
// Controlled time makes expiry and three-second refresh workloads reproducible.
class Clock {
  time = 0;
  private next = 0;
  private timers = new Map<number, { due: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => {
    const id = ++this.next;
    this.timers.set(id, { due: this.time + delay, callback });
    return id;
  };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); };
  advance(milliseconds: number) {
    const target = this.time + milliseconds;
    for (let visits = 0; ; visits++) {
      assert(visits < 100_000, "The expiry scheduler did not settle.");
      const first = [...this.timers].filter(([, timer]) => timer.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
      if (!first) break;
      this.time = first[1].due;
      this.timers.delete(first[0]);
      first[1].callback();
    }
    this.time = target;
  }
}

type Manager = ReturnType<typeof createTypingManager>;
const collectMemory = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
async function settle(manager: Manager) {
  const deadline = performance.now() + 30_000;
  while (manager.getDiagnostics().pending || manager.getDiagnostics().activeLookups) {
    assert(performance.now() < deadline, "The bounded benchmark permission queue did not settle.");
    await setImmediate();
  }
}

async function measure(name: string, count: number, options: { sharedParticipant?: boolean; sharedSession?: boolean; overload?: boolean; malformed?: boolean; rapid?: boolean; repeated?: boolean; expire?: boolean } = {}) {
  const clock = new Clock();
  const wallOrigin = Date.now();
  let concurrent = 0, maximumConcurrent = 0, queries = 0, outgoing = 0;
  const memoryBefore = collectMemory();
  const manager = createTypingManager({
    clock, wallNow: () => wallOrigin + clock.now(), isHealthy: () => true,
    async lookup(_conversationId, userId) {
      queries++; maximumConcurrent = Math.max(maximumConcurrent, ++concurrent);
      try {
        await Promise.resolve();
        return { participantUserIds: [userId, "synthetic-recipient"], role: "student", sessionExpiresAt: wallOrigin + 3_600_000 };
      } finally { concurrent--; }
    },
    emit() { outgoing++; },
  });
  const sharedConversation = randomUUID();
  const sources = Array.from({ length: count }, (_, index) => ({
    socketId: `synthetic-socket-${index}`,
    conversationId: options.sharedParticipant ? sharedConversation : randomUUID(),
    userId: options.sharedParticipant ? "synthetic-sender" : `synthetic-sender-${index}`,
  }));
  const disposers = sources.map((source) => manager.register({ ...source, sessionId: options.sharedSession ? "synthetic-shared-session" : `synthetic-session-${source.socketId}`, role: "student", isCurrent: () => true }));
  let maximumRetained = manager.getDiagnostics().activeSources;
  let maximumQueued = manager.getDiagnostics().pending;
  let received = 0;
  const send = (source: (typeof sources)[number], malformed = false) => {
    received++;
    manager.start(source.socketId, malformed ? { version: 1, conversationId: source.conversationId, body: "Forbidden synthetic property" } : { version: 1, conversationId: source.conversationId });
    const state = manager.getDiagnostics();
    maximumRetained = Math.max(maximumRetained, state.activeSources);
    maximumQueued = Math.max(maximumQueued, state.pending);
  };
  const start = performance.now();
  if (options.overload || options.malformed || options.rapid) {
    for (const source of sources) for (let index = 0; index < (options.rapid || options.malformed ? 100 : 1); index++) send(source, options.malformed);
    await settle(manager);
  } else {
    // Wave admission deliberately stays within the real bounded queue. The
    // overload case separately records suppression when all starts arrive at once.
    for (let offset = 0; offset < sources.length; offset += 128) {
      for (const source of sources.slice(offset, offset + 128)) send(source);
      await settle(manager);
    }
    if (options.repeated) {
      for (let repeat = 0; repeat < 5; repeat++) {
        for (const source of sources) { received++; manager.stopSocket(source.socketId, source.conversationId); }
        clock.advance(3_000);
        for (let offset = 0; offset < sources.length; offset += 128) {
          for (const source of sources.slice(offset, offset + 128)) send(source);
          await settle(manager);
        }
      }
    } else {
      clock.advance(3_000);
      for (let offset = 0; offset < sources.length; offset += 128) {
        for (const source of sources.slice(offset, offset + 128)) send(source);
        await settle(manager);
      }
    }
  }
  maximumRetained = Math.max(maximumRetained, manager.getDiagnostics().activeSources);
  const workloadMs = performance.now() - start;
  const active = manager.getDiagnostics();
  const workloadOutgoing = outgoing;
  const retainedHeapBytes = collectMemory() - memoryBefore;
  const cleanupStart = performance.now();
  if (options.expire) clock.advance(10_000);
  else for (const dispose of disposers) dispose();
  await settle(manager);
  const cleanupMs = performance.now() - cleanupStart;
  const afterActivity = manager.getDiagnostics();
  assert.equal(afterActivity.activeSources, 0);
  assert.equal(afterActivity.participants, 0);
  for (const dispose of disposers) dispose();
  // Release harness-owned cleanup closures too: retaining them would retain
  // removed Source objects and misrepresent the production manager's cleanup.
  disposers.length = 0;
  sources.length = 0;
  manager.stop();
  const final = manager.getDiagnostics();
  assert.equal(final.activeSources, 0);
  assert.equal(final.pending, 0);
  assert.equal(final.activeLookups, 0);
  assert.equal(final.expiryEntries, 0);
  assert.equal(final.timerActive, false);
  assert(maximumConcurrent <= 8);
  assert(maximumQueued <= 256);
  assert(maximumRetained <= count);
  const afterCleanupHeapBytes = collectMemory() - memoryBefore;
  return {
    name, connectedSources: count, received, outgoing, workloadOutgoing, permissionQueries: queries,
    maximumConcurrentPermissionLookups: maximumConcurrent, maximumQueued, maximumRetained,
    workloadMs, incomingEventsPerWallSecond: received * 1000 / workloadMs,
    outgoingEventsPerWallSecond: workloadOutgoing * 1000 / workloadMs,
    retainedHeapBytes, afterCleanupHeapBytes, cleanupMs,
    beforeCleanup: active, afterActivityCleanup: afterActivity, afterShutdown: final,
    databaseWrites: 0, durableRecoveryRecords: 0,
    databaseEvidence: "Synthetic lookup: measured real PostgreSQL isolation separately in integration/browser suites.",
  };
}

async function measurePostgres() {
  const fixture = await messagingFixture(undefined, { maxConnections: 4 });
  return withBrowserCleanup(async () => {
    const student = await seedMessagingMember(fixture.pool);
    const tutor = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const repository = createMessagingRepository(fixture.pool);
    const conversations: string[] = [];
    for (let index = 0; index < 100; index++) {
      const result = await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Synthetic typing query", initialMessage: "Fictional benchmark history", clientMessageId: randomUUID() });
      conversations.push(result.conversation.id);
    }
    for (const table of ["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "guardian_student", "user_block"]) await fixture.pool.query(`ANALYZE "${table}"`);
    let queryCount = 0;
    let captured: { sql: string; values: unknown[] } | undefined;
    const measuredPool = new Proxy(fixture.pool, { get(target, key) {
      if (key === "query") return new Proxy(target.query, { apply(operation, _receiver, args) {
        queryCount++;
        if (!captured && typeof args[0] === "string" && Array.isArray(args[1])) captured = { sql: args[0], values: args[1] };
        return Reflect.apply(operation, target, args);
      } });
      return Reflect.get(target, key);
    } });
    const store = createMessagingNotificationStore(measuredPool);
    const fingerprint = async () => {
      const result: Record<string, string> = {};
      for (const table of ["message", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change"]) {
        const row = (await fixture.pool.query<{ value: string }>(`SELECT md5(COALESCE(string_agg(row_value,'|' ORDER BY row_value),'')) AS value FROM (SELECT to_jsonb(t)::text AS row_value FROM "${table}" t) rows`)).rows[0];
        result[table] = row.value;
      }
      return result;
    };
    const before = await fingerprint();
    const serialSamplesMs: number[] = [];
    for (let sample = 0; sample < 3; sample++) {
      const started = performance.now();
      for (const conversationId of conversations) {
        const state = await store.typingState(conversationId, student.userId, student.sessionId);
        assert(state?.participantUserIds.includes(tutor.userId));
      }
      serialSamplesMs.push(performance.now() - started);
    }
    const concurrentStarted = performance.now();
    for (let index = 0; index < conversations.length; index += 8) {
      await Promise.all(conversations.slice(index, index + 8).map(async (conversationId) => {
        assert(await store.typingState(conversationId, student.userId, student.sessionId));
      }));
    }
    const concurrent100Ms = performance.now() - concurrentStarted;
    const after = await fingerprint();
    assert.deepEqual(after, before, "Typing authorisation changed durable messaging state.");
    assert.equal(queryCount, 400, "One current metadata query is required per admitted lookup.");
    assert(captured);
    const explain: unknown = (await fixture.pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${captured.sql}`, captured.values)).rows[0]["QUERY PLAN"];
    assert(Array.isArray(explain));
    const plan = explain[0] as { "Planning Time": number; "Execution Time": number; Plan: unknown };
    const relations = new Set<string>(), indexes = new Set<string>();
    const walk = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const node = value as Record<string, unknown>;
      if (typeof node["Relation Name"] === "string") relations.add(node["Relation Name"]);
      if (typeof node["Index Name"] === "string") indexes.add(node["Index Name"]);
      if (Array.isArray(node.Plans)) for (const child of node.Plans) walk(child);
    };
    walk(plan.Plan);
    assert(!relations.has("message"));
    return {
      fixture: { conversations: 100, participants: 2, poolConnections: 4 },
      lookupCount: queryCount, serial100LookupSamplesMs: serialSamplesMs,
      serialPerLookupSamplesMs: serialSamplesMs.map((value) => value / 100),
      concurrent100LookupsEightAtATimeMs: concurrent100Ms,
      explainPlanningMs: plan["Planning Time"], explainExecutionMs: plan["Execution Time"],
      relations: [...relations].sort(), indexes: [...indexes].sort(),
      durableMessagingFingerprintsUnchanged: true, databaseWritesAttributableToTyping: 0,
      durableRecoveryRecordsAttributableToTyping: 0,
      note: "Actual isolated PostgreSQL metadata SELECTs. Fixture seeding and ANALYZE are setup writes, excluded from the measured typing workload. Fingerprints include timestamps, sequences, reads, archives, access generations and journal/head contents.",
    };
  }, [{ name: "typing-benchmark-database", run: fixture.close }]);
}

async function main() {
  const results = [];
  for (const count of [1, 100, 1_000, 10_000]) {
    results.push(await measure("one-start-and-three-second-refresh", count));
    results.push(await measure("server-expiry", count, { expire: true }));
  }
  results.push(await measure("three-independent-sessions-one-participant", 3, { sharedParticipant: true }));
  results.push(await measure("three-tabs-one-session-coalesce", 3, { sharedParticipant: true, sharedSession: true }));
  results.push(await measure("rapid-hundred-input-signals", 1, { rapid: true }));
  results.push(await measure("repeated-start-stop", 100, { repeated: true }));
  results.push(await measure("simultaneous-start-overload", 10_000, { overload: true }));
  results.push(await measure("malformed-before-permission-lookup", 1_000, { malformed: true }));
  const output = {
    recordedAt: new Date().toISOString(), node: process.version, platform: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model, gcExposed: typeof global.gc === "function",
    method: "Actual production manager; simulated permission metadata, deterministic process clock, 8 lookups/256 queued/one contribution per connected source. Wall throughput is an in-process CPU observation, not network or PostgreSQL capacity.",
    results,
    postgres: await measurePostgres(),
    estimates: [100, 1_000, 10_000].map((typists) => ({
      simultaneousTypists: typists, steadyIncomingRefreshesPerSecond: typists / 3,
      maximumSteadyPermissionQueriesPerSecond: typists / 3,
      directOutgoingUserRoomRefreshesPerSecond: typists / 3,
      supervisedOutgoingUserRoomRefreshesPerSecond: typists * 2 / 3,
      note: "Estimates assume continuous fresh input, one socket/typist, healthy service, no suppression and evenly spread refreshes; initial starts/stops, actual recipient sockets and other application work are additional.",
    })),
  };
  const directory = resolve(__dirname, "../dist/messaging-typing-benchmark");
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "results.json"), `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify(output, null, 2));
}

void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Typing benchmark failed."); process.exitCode = 1; });
