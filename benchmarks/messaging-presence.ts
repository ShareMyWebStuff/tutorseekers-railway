import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Client } from "pg";
import { createPresenceManager, type PresenceClock, type PresencePayloads } from "../realtime/src/presence/presence-manager.js";
import { createMessagingNotificationStore, type PresencePermissionState } from "../realtime/src/notifications/messaging-store.js";
import { presenceTiming, isPresenceChanged, isPresencePreference, isPresenceRemoved, isPresenceSnapshot } from "../shared/realtime/index.js";
import { createAccountPrivacyRepository } from "../src/lib/account-privacy/repository.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../tests/messaging-test-helpers.js";
import { withBrowserCleanup } from "../tests/browser/browser-test-cleanup.js";

// Exercise the production manager with its production timing values. Controlled
// monotonic time separates expiry/renewal behaviour from measured wall time.
class Clock implements PresenceClock {
  time = 0; maximumTimers = 0;
  private next = 0;
  private timers = new Map<number, { due: number; callback(): void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => {
    const id = ++this.next; this.timers.set(id, { due: this.time + delay, callback });
    this.maximumTimers = Math.max(this.maximumTimers, this.timers.size); return id;
  };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); };
  async advance(milliseconds: number) {
    const target = this.time + milliseconds;
    for (let visits = 0; ; visits++) {
      assert(visits < 200_000, "The presence expiry scheduler did not settle.");
      const first = [...this.timers].filter(([, timer]) => timer.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
      if (!first) break;
      this.time = first[1].due; this.timers.delete(first[0]); first[1].callback();
      for (let step = 0; step < 30; step++) await Promise.resolve();
    }
    this.time = target;
    for (let step = 0; step < 30; step++) await Promise.resolve();
  }
}
type Manager = ReturnType<typeof createPresenceManager>;
type Mode = "smooth" | "overload" | "devices" | "shared-session" | "rapid" | "replace" | "invalidate" | "expiry" | "malformed" | "subscription-cap" | "edge-cap";
const memory = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
async function settle(manager: Manager) {
  const deadline = performance.now() + 30_000;
  while (manager.getDiagnostics().pending || manager.getDiagnostics().activeLookups) {
    assert(performance.now() < deadline, "The presence permission queue did not settle."); await setImmediate();
  }
}
const valid = (event: keyof PresencePayloads, payload: PresencePayloads[keyof PresencePayloads]) =>
  event === "presence:snapshot" ? isPresenceSnapshot(payload) : event === "presence:changed" ? isPresenceChanged(payload)
    : event === "presence:removed" ? isPresenceRemoved(payload) : isPresencePreference(payload);

async function measure(mode: Mode, count: number) {
  const clock = new Clock(), wallOrigin = Date.now(), beforeHeap = memory();
  let concurrent = 0, maximumConcurrent = 0, queries = 0, incoming = 0, outgoing = 0, outgoingJsonBytes = 0, acceptedActivities = 0;
  const outgoingByEvent: Record<string, number> = {};
  const sharedConversation = randomUUID();
  const sources = Array.from({ length: count }, (_, index) => ({ socketId: `synthetic-presence-${index}`,
    userId: mode === "devices" || mode === "shared-session" ? "synthetic-owner" : `synthetic-owner-${index}`,
    sessionId: mode === "shared-session" ? "synthetic-session" : `synthetic-session-${index}`,
    ids: Array.from({ length: mode === "subscription-cap" || mode === "edge-cap" ? 50 : 1 }, () => mode === "devices" || mode === "shared-session" ? sharedConversation : randomUUID()),
  }));
  const peers = new Map(sources.map((source, index) => [source.userId, sources[(index + 1) % count].userId === source.userId ? `${source.userId}-authorised-peer` : sources[(index + 1) % count].userId]));
  const manager = createPresenceManager({ clock, wallNow: () => wallOrigin + clock.now(), isHealthy: () => true,
    async lookup(ids, userId): Promise<PresencePermissionState> {
      queries++; maximumConcurrent = Math.max(maximumConcurrent, ++concurrent);
      try { await Promise.resolve(); return { role: "student", sessionExpiresAt: wallOrigin + 3_600_000, eligible: true, shareOnlinePresence: true, preferenceVersion: "1",
        relationshipUserIds: mode === "edge-cap" && ids.length ? Array.from({ length: 100 }, (_, index) => `synthetic-peer-${index}`) : ids.length ? [peers.get(userId)!] : [],
        participants: ids.flatMap((conversationId, index) => (mode === "edge-cap" ? [`synthetic-peer-${index * 2}`, `synthetic-peer-${index * 2 + 1}`] : [peers.get(userId)!])
          .map((peer) => ({ conversationId, userId: peer, preferenceVersion: "1" }))) }; }
      finally { concurrent--; }
    }, emit(_socketId, event, payload) {
      assert(valid(event, payload), "The manager produced a malformed presence packet.");
      outgoing++; outgoingJsonBytes += Buffer.byteLength(JSON.stringify([event, payload])); outgoingByEvent[event] = (outgoingByEvent[event] ?? 0) + 1;
    },
  });
  const disposers: (() => void)[] = [];
  const wave = async (operation: (source: (typeof sources)[number]) => void, simultaneous = false) => {
    for (let offset = 0; offset < count; offset += simultaneous ? count : 128) {
      for (const source of sources.slice(offset, offset + (simultaneous ? count : 128))) operation(source);
      await settle(manager);
    }
  };
  const started = performance.now();
  await wave((source) => disposers.push(manager.register({ ...source, role: "student", isCurrent: () => true })), mode === "overload");
  await wave((source) => {
    incoming++; manager.subscribe(source.socketId, { version: 1, subscriptionId: randomUUID(), conversationIds: source.ids });
    incoming++; manager.visibility(source.socketId, { version: 1, visible: true });
  }, mode === "overload");
  const queriesBeforeActivity = queries;
  for (const source of sources) for (let repeat = 0; repeat < (mode === "rapid" || mode === "malformed" ? 100 : 1); repeat++) {
    incoming++; if (manager.activity(source.socketId, mode === "malformed" ? { version: 1, key: "forbidden synthetic property" } : { version: 1 })) acceptedActivities++;
  }
  assert.equal(queries, queriesBeforeActivity, "Ordinary interaction must not trigger an authorisation query.");
  if (mode === "malformed") assert.equal(acceptedActivities, 0);
  else if (mode !== "overload") assert.equal(acceptedActivities, count);
  if (mode === "replace") for (let repeat = 0; repeat < 3; repeat++) await wave((source) => {
    incoming++; manager.subscribe(source.socketId, { version: 1, subscriptionId: randomUUID(), conversationIds: repeat % 2 ? [] : source.ids });
  });
  if (mode === "invalidate") { manager.invalidateAll(); await settle(manager); }
  if (mode === "expiry") {
    await clock.advance(presenceTiming.inactivityMs);
    await settle(manager);
    assert(manager.getDiagnostics().queries > queriesBeforeActivity, "The expiry workload must exercise real periodic permission renewal.");
  }
  const workloadMs = performance.now() - started, beforeCleanup = manager.getDiagnostics();
  const workloadOutgoing = outgoing, workloadJsonBytes = outgoingJsonBytes, retainedHeapBytes = memory() - beforeHeap;
  assert(maximumConcurrent <= 8); assert(beforeCleanup.maximumPending <= 256);
  assert(beforeCleanup.sources <= 20_000 && beforeCleanup.accounts <= 40_000);
  assert(beforeCleanup.subscriptions <= 100_000 && beforeCleanup.participants <= 100_000);
  assert(beforeCleanup.relationships <= 200_000);
  if (mode === "subscription-cap") assert.equal(beforeCleanup.subscriptions, 100_000);
  if (mode === "edge-cap") { assert.equal(beforeCleanup.participants, 100_000); assert.equal(beforeCleanup.relationships, 200_000); }
  const cleanupStarted = performance.now();
  for (const dispose of disposers) dispose();
  disposers.length = 0; sources.length = 0; peers.clear();
  await clock.advance(presenceTiming.permissionLeaseMs); await settle(manager);
  const afterOwnershipCleanup = manager.getDiagnostics();
  assert.equal(afterOwnershipCleanup.sources, 0); assert.equal(afterOwnershipCleanup.accounts, 0);
  assert.equal(afterOwnershipCleanup.subscriptions, 0); assert.equal(afterOwnershipCleanup.participants, 0);
  assert.equal(afterOwnershipCleanup.relationships, 0);
  assert.equal(afterOwnershipCleanup.graceSessions, 0);
  assert.equal(afterOwnershipCleanup.expiryEntries, 0); assert.equal(afterOwnershipCleanup.timerActive, false);
  manager.stop();
  const afterShutdown = manager.getDiagnostics(), cleanupMs = performance.now() - cleanupStarted;
  assert.equal(afterShutdown.activeLookups, 0); assert.equal(afterShutdown.pending, 0); assert.equal(clock.maximumTimers, 1);
  return { mode, connectedSources: count, incoming, acceptedActivities, outgoing, workloadOutgoing, workloadJsonBytes, outgoingByEvent,
    queries, ordinaryActivityQueries: 0, maximumConcurrent, maximumTimers: clock.maximumTimers,
    workloadMs, incomingPerWallSecond: incoming * 1000 / workloadMs, outgoingPerWallSecond: workloadOutgoing * 1000 / workloadMs,
    retainedHeapBytes, afterCleanupHeapBytes: memory() - beforeHeap, cleanupMs, beforeCleanup, afterOwnershipCleanup, afterShutdown,
    databaseWrites: 0, note: "Actual production manager with synthetic permission results; in-process timings exclude real database/network latency." };
}

async function heldPhysicalSlots() {
  const clock = new Clock(), releases: (() => void)[] = [];
  let running = 0, maximum = 0, queries = 0;
  const manager = createPresenceManager({ clock, wallNow: () => 0, isHealthy: () => true, emit() {}, lookup: async () => {
    queries++; maximum = Math.max(maximum, ++running);
    await new Promise<void>((done) => releases.push(done)); running--; return null;
  } });
  const disposers = Array.from({ length: 1_000 }, (_, index) => manager.register({ socketId: `held-${index}`, userId: `held-user-${index}`, sessionId: `held-session-${index}`, role: "student", isCurrent: () => true }));
  for (let step = 0; step < 30; step++) await Promise.resolve();
  const atAdmission = manager.getDiagnostics(); assert.equal(atAdmission.activeLookups, 8); assert.equal(atAdmission.pending, 256);
  await clock.advance(2_200);
  const afterDeadline = manager.getDiagnostics(); assert.equal(afterDeadline.activeLookups, 8); assert.equal(queries, 8);
  manager.stop(); for (const release of releases) release(); await settle(manager); for (const dispose of disposers) dispose();
  const afterShutdown = manager.getDiagnostics(); assert.equal(afterShutdown.expiryEntries, 0); assert.equal(afterShutdown.activeLookups, 0);
  assert.equal(afterShutdown.pending, 0); assert.equal(afterShutdown.timerActive, false); assert.equal(maximum, 8);
  return { mode: "held-query-physical-slots", connectedSources: 1_000, queries, maximumConcurrent: maximum, atAdmission, afterDeadline, afterShutdown };
}

async function measurePostgres() {
  const fixture = await messagingFixture(undefined, { maxConnections: 4 }), listener = new Client({ connectionString: fixture.connectionString });
  return withBrowserCleanup(async () => {
    const postgresVersion = (await fixture.pool.query<{ version: string }>("SELECT current_setting('server_version') AS version")).rows[0].version;
    const student = await seedMessagingMember(fixture.pool), tutor = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
    const repository = createMessagingRepository(fixture.pool), privacy = createAccountPrivacyRepository(fixture.pool), conversations: string[] = [];
    for (let index = 0; index < 100; index++) conversations.push((await repository.createConversation(actor, {
      tutorUserId: tutor.userId, subject: "Synthetic presence query", initialMessage: "Fictional benchmark history", clientMessageId: randomUUID(),
    })).conversation.id);
    let notifications = 0; const barriers = new Set<string>();
    await listener.connect(); listener.on("notification", (notice) => {
      if (notice.channel === "presence_benchmark_barrier") barriers.add(notice.payload!); else notifications++;
    });
    await listener.query("LISTEN tutorseekers_realtime"); await listener.query("LISTEN presence_benchmark_barrier");
    const barrier = async () => {
      const id = randomUUID(); await fixture.pool.query("SELECT pg_notify('presence_benchmark_barrier',$1)", [id]);
      await waitForMessagingCondition(() => barriers.has(id), "The benchmark notification barrier did not arrive.");
    };
    const preferenceStarted = performance.now();
    await privacy.update(actor, { shareOnlinePresence: true, version: "0" }); await privacy.update(tutorActor, { shareOnlinePresence: true, version: "0" });
    await barrier(); const preferenceSetupMs = performance.now() - preferenceStarted, preferenceNotifications = notifications;
    assert.equal(preferenceNotifications, 2);
    for (const table of ["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "guardian_student", "user_block", "account_presence_preference"]) await fixture.pool.query(`ANALYZE "${table}"`);
    const fingerprint = async () => {
      const result: Record<string, string> = {};
      for (const table of ["user", "session", "messaging_identity", "messaging_profile", "guardian_student", "user_block", "message", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change", "account_presence_preference"]) {
        result[table] = (await fixture.pool.query<{ value: string }>(`SELECT md5(COALESCE(string_agg(row_value,'|' ORDER BY row_value),'')) AS value FROM (SELECT to_jsonb(t)::text AS row_value FROM "${table}" t) rows`)).rows[0].value;
      }
      return result;
    };
    let queryCount = 0; const captured = new Map<number, { sql: string; values: unknown[] }>();
    const measuredPool = new Proxy(fixture.pool, { get(target, key) {
      if (key === "query") return new Proxy(target.query, { apply(operation, _receiver, args) {
        queryCount++;
        if (typeof args[0] === "string" && Array.isArray(args[1]) && Array.isArray(args[1][2])) captured.set(args[1][2].length, { sql: args[0], values: args[1] });
        return Reflect.apply(operation, target, args);
      } });
      return Reflect.get(target, key);
    } });
    const store = createMessagingNotificationStore(measuredPool), before = await fingerprint(), serial: { conversations: number; lookups: number; elapsedMs: number; perLookupMs: number }[] = [];
    for (const count of [0, 1, 50]) {
      const started = performance.now();
      for (let index = 0; index < 100; index++) {
        const state = await store.presenceState(conversations.slice(0, count), student.userId, student.sessionId);
        assert(state); assert.equal(state.participants.length, count); assert.equal(state.shareOnlinePresence, true);
      }
      const elapsedMs = performance.now() - started; serial.push({ conversations: count, lookups: 100, elapsedMs, perLookupMs: elapsedMs / 100 });
    }
    const concurrentStarted = performance.now();
    for (let offset = 0; offset < 100; offset += 8) await Promise.all(Array.from({ length: Math.min(8, 100 - offset) }, async () => {
      assert.equal((await store.presenceState(conversations.slice(0, 50), student.userId, student.sessionId))?.participants.length, 50);
    }));
    const concurrent100BatchesMs = performance.now() - concurrentStarted; assert.equal(queryCount, 400);
    const clock = new Clock();
    const manager = createPresenceManager({ clock, wallNow: Date.now, isHealthy: () => true, lookup: store.presenceState, emit() {} });
    try {
      const dispose = manager.register({ socketId: "actual-postgres-source", userId: student.userId, sessionId: student.sessionId, role: "student", isCurrent: () => true });
      await settle(manager); manager.subscribe("actual-postgres-source", { version: 1, subscriptionId: randomUUID(), conversationIds: conversations.slice(0, 50) }); await settle(manager);
      manager.visibility("actual-postgres-source", { version: 1, visible: true });
      const beforeActivityQueries = queryCount;
      for (let index = 0; index < 1_000; index++) manager.activity("actual-postgres-source", { version: 1 });
      assert.equal(queryCount, beforeActivityQueries); dispose(); manager.stop(); await settle(manager);
    } finally { manager.stop(); }
    assert.equal(queryCount, 402); await barrier(); assert.equal(notifications, preferenceNotifications);
    assert.deepEqual(await fingerprint(), before, "Presence reads/activity changed durable business or preference state.");
    const plans = [];
    for (const count of [0, 1, 50]) {
      const query = captured.get(count); assert(query);
      const result: unknown = (await fixture.pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query.sql}`, query.values)).rows[0]["QUERY PLAN"];
      assert(Array.isArray(result)); const plan = result[0] as { "Planning Time": number; "Execution Time": number; Plan: unknown };
      const relations = new Set<string>(), indexes = new Set<string>();
      const walk = (value: unknown) => {
        if (!value || typeof value !== "object") return; const node = value as Record<string, unknown>;
        if (typeof node["Relation Name"] === "string") relations.add(node["Relation Name"]);
        if (typeof node["Index Name"] === "string") indexes.add(node["Index Name"]);
        if (Array.isArray(node.Plans)) for (const child of node.Plans) walk(child);
      };
      walk(plan.Plan); assert(!relations.has("message")); assert(!relations.has("messaging_sync_change"));
      plans.push({ conversationCount: count, planningMs: plan["Planning Time"], executionMs: plan["Execution Time"], relations: [...relations].sort(), indexes: [...indexes].sort() });
    }
    return { postgresVersion, fixture: { conversations: 100, adultAccounts: 2, poolConnections: 4 }, serial, concurrent100FiftyConversationBatchesMs: concurrent100BatchesMs,
      sampledLookupCount: 400, realManagerMetadataLookups: 2, totalMeasuredMetadataSelects: queryCount, realManagerOrdinaryActivityEvents: 1_000,
      ordinaryActivityQueries: 0, ordinaryActivityWrites: 0, ordinaryActivityNotifications: 0, durableFingerprintsUnchanged: true,
      profileSetupWrites: 2, explicitPreferenceSetupWrites: 2, explicitPreferenceSetupNotifications: preferenceNotifications, preferenceSetupMs, plans,
      note: "Metadata SELECTs only. Seed/profile/preference writes and notification barriers are separate setup/instrumentation. No message history/body or recovery-journal scan. All twelve durable fingerprints include complete row contents." };
  }, [{ name: "presence-benchmark-listener", run: () => listener.end() }, { name: "presence-benchmark-fixture", run: fixture.close }]);
}

async function main() {
  const started = performance.now(), results = [];
  for (const count of [100, 1_000, 10_000]) { console.log(JSON.stringify({ stage: "manager", mode: "smooth", connectedSources: count })); results.push(await measure("smooth", count)); }
  for (const [mode, count] of [["overload", 10_000], ["devices", 3], ["shared-session", 3], ["rapid", 1_000], ["replace", 1_000], ["invalidate", 1_000], ["expiry", 1_000], ["malformed", 1_000], ["subscription-cap", 2_100], ["edge-cap", 2_100]] as const) {
    console.log(JSON.stringify({ stage: "manager", mode, connectedSources: count })); results.push(await measure(mode, count));
  }
  console.log(JSON.stringify({ stage: "held-physical-slots" })); const physicalSlots = await heldPhysicalSlots();
  console.log(JSON.stringify({ stage: "isolated-postgres" })); const postgres = await measurePostgres();
  const payloadPeer = randomUUID();
  const payloads = { activity: Buffer.byteLength(JSON.stringify(["presence:activity", { version: 1 }])), visibility: Buffer.byteLength(JSON.stringify(["presence:visibility", { version: 1, visible: true }])),
    singleParticipantSnapshot: Buffer.byteLength(JSON.stringify(["presence:snapshot", { version: 1, subscriptionId: randomUUID(), sequence: "1", conversations: [{ conversationId: randomUUID(), participantIds: [payloadPeer] }], participants: [{ participantId: payloadPeer, status: "online" }] }])),
    preference: Buffer.byteLength(JSON.stringify(["presence:preference", { version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" }])) };
  const output = { recordedAt: new Date().toISOString(), elapsedMs: performance.now() - started, node: process.version, platform: `${platform()} ${release()}`, cpu: cpus()[0]?.model,
    gcExposed: typeof global.gc === "function", timing: presenceTiming, method: "Actual production manager with synthetic permission responses and controlled monotonic time; separate actual isolated PostgreSQL SELECTs. Neither stage is an end-to-end capacity test.",
    results, physicalSlots, postgres, payloadJsonBytes: payloads,
    monthlyEstimates: [100, 1_000, 10_000].map((concurrent) => ({ concurrentAccounts: concurrent, registeredAccounts: 100_000,
      ordinaryActivitySignalsPerSecond: concurrent / 60, permissionRenewalQueriesPerSecondRange: [concurrent / 75, concurrent / 60],
      thirtyDayActivitySignals: concurrent * 43_200, thirtyDaySnapshotPacketsRange: [concurrent * 34_560, concurrent * 43_200],
      thirtyDayJsonBytesRange: [concurrent * (43_200 * payloads.activity + 34_560 * (payloads.singleParticipantSnapshot + payloads.preference)), concurrent * (43_200 * payloads.activity + 43_200 * (payloads.singleParticipantSnapshot + payloads.preference))],
      note: "Arithmetic only: continuously active one socket/account, one authorised peer, a 30-day month, 60-second activity and 60–75-second renewal. Includes one snapshot and private preference packet per renewal. Excludes TLS/Socket.IO/TCP framing, starts/stops, status changes, integrity/auth traffic, extra subscriptions and devices. Registered accounts alone generate no presence traffic." })),
  };
  const directory = resolve(__dirname, "../dist/messaging-presence-benchmark"); await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "results.json"), `${JSON.stringify(output, null, 2)}\n`); console.log(JSON.stringify(output, null, 2));
}
void main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Presence benchmark failed."); process.exitCode = 1; });
