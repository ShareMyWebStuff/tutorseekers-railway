import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { createRoomGroupNotificationStore } from "../realtime/src/notifications/room-group-store";
import { createRoomNotificationPublisher } from "../realtime/src/notifications/room-notifications";
import { createGroupNotificationPresentation } from "../src/lib/chat-rooms/client/notification-presentation";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events";
import { isRoomNotificationEvent } from "../shared/realtime/room-notification-events";
import { chatActorFor, chatFixture, chatTestDatabaseURL, waitForChatCondition } from "../tests/chat-test-helpers";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";

const cardinalities = [10, 50, 100, 250, 500, 1_000];
const percentile = (values: readonly number[], q: number) => {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered.length ? ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * q) - 1)] : null;
};
const distribution = (values: readonly number[]) => ({ samples: values.length, medianMs: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maximumMs: values.length ? Math.max(...values) : null });
type Account = { n: number; userId: string; identityId: string; sessionId: string };
type Room = { n: number; id: string };
type Required = { at: number; roomId: string; expected: Set<string>; delivered: Set<string> };

/** Real PostgreSQL, real triggers, production batch publisher and presentation
 * queue. Recipients are simulated clients, never 1,000 rendering browsers. */
export async function runChatNotificationBenchmark(output: string) {
  chatTestDatabaseURL(); await ensureChatBenchmarkOutput(output);
  const loop = monitorEventLoopDelay({ resolution: 10 }), cpu = process.cpuUsage(), started = performance.now(); loop.enable();
  const f = await chatFixture(undefined, { maxConnections: 8, statementTimeoutMs: 60_000 });
  let listener: PoolClient | undefined, successful = false, stopped = false;
  let publisher: ReturnType<typeof createRoomNotificationPublisher> | undefined;
  const clients = new Map<string, ReturnType<typeof createGroupNotificationPresentation>>();
  const report: Record<string, unknown> = { version: 1, kind: "native-postgresql-group-notifications", startedAt: new Date().toISOString(), noProductionData: true,
    environment: { node: process.version, platform: process.platform, cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem() },
    scope: "Actual PostgreSQL eligibility and LISTEN, production publisher and presentation queues; simulated single-owner browser clients. Native multi-tab rendering is qualified by chat:test:notifications." };
  const required = new Map<string, Required>(), deliveredKeys = new Set<string>(), measured: number[] = [], eligibleTimes: number[] = [], firstPresentationMs: number[] = [];
  let connected: string[] = [], accepted = 0, suppressed = 0, duplicateDelivery = 0, incorrect = 0, databaseQueries = 0, resets = 0, eligibilityFailures = 0, maxSyncPresentationMs = 0, maximumRssBytes = 0, maximumHeapBytes = 0;
  let accountByUser = new Map<string, Account>();
  const removed = new Set<string>(), globalDisabled = new Set<string>(), additionallyMuted = new Set<string>();
  const stableRequired = new Map<string, number>(), received = new Map<string, number>();
  const sampleMemory = () => { const memory = process.memoryUsage(); maximumRssBytes = Math.max(maximumRssBytes, memory.rss); maximumHeapBytes = Math.max(maximumHeapBytes, memory.heapUsed); assert(memory.rss < 1024 * 1024 * 1024, "Native benchmark exceeded its explicit 1GiB process bound."); };
  const eligible = (userId: string, roomId: string) => {
    const account = accountByUser.get(userId)!;
    return account.n !== 1 && account.n % 7 !== 0 && account.n % 11 !== 0 && account.n % 5 !== 0
      && !globalDisabled.has(userId) && !removed.has(`${roomId}:${userId}`) && !additionallyMuted.has(`${roomId}:${userId}`);
  };
  try {
    const pool = f.pool;
    report.database = (await pool.query("SELECT version() AS version,current_setting('session_replication_role') AS replication")).rows[0];
    assert.equal((report.database as { replication: string }).replication, "origin");
    await pool.query('CREATE TABLE group_notification_benchmark_account(n integer PRIMARY KEY,"userId" text UNIQUE NOT NULL,"identityId" uuid UNIQUE NOT NULL,"sessionId" text UNIQUE NOT NULL)');
    await pool.query('INSERT INTO group_notification_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid(),gen_random_uuid()::text FROM generate_series(0,1000) n');
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role) SELECT "userId",'Fictional group notification benchmark account',"userId"||'@example.test',true,CASE WHEN n=0 THEN 'admin' ELSE 'student' END FROM group_notification_benchmark_account ORDER BY n`);
    await pool.query('INSERT INTO messaging_identity(id,"userId") SELECT "identityId","userId" FROM group_notification_benchmark_account ORDER BY n');
    await pool.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT "userId",'adult','unverified','enabled' FROM group_notification_benchmark_account WHERE n<>0 ORDER BY n`);
    await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","updatedAt") SELECT "sessionId","userId",gen_random_uuid()::text,clock_timestamp()+interval '4 hours',clock_timestamp() FROM group_notification_benchmark_account ORDER BY n`);
    await pool.query('CREATE TABLE group_notification_benchmark_room(n integer PRIMARY KEY,id uuid UNIQUE NOT NULL)');
    await pool.query('INSERT INTO group_notification_benchmark_room SELECT n,gen_random_uuid() FROM generate_series(1,3) n');
    await pool.query(`INSERT INTO chat_room(id,"ownershipType","createdByIdentityId",name,visibility,audience,status,"maxMembers") SELECT r.id,'platform',a."identityId",'Fictional group notification room '||r.n,'public','adults','active',2000 FROM group_notification_benchmark_room r CROSS JOIN group_notification_benchmark_account a WHERE a.n=0 ORDER BY r.n`);
    await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT r.id,a."identityId" FROM group_notification_benchmark_room r CROSS JOIN group_notification_benchmark_account a WHERE a.n<>0 ORDER BY r.n,a.n`);
    await pool.query(`INSERT INTO account_group_notification_preference("userId",enabled,sound,content) SELECT "userId",n%7<>0,n%13=0,CASE WHEN n%3=0 THEN 'room_name' ELSE 'generic' END FROM group_notification_benchmark_account WHERE n<>0 ORDER BY n`);
    await pool.query(`INSERT INTO chat_room_notification_preference("roomId","identityId","admissionAt",mode) SELECT m."roomId",m."identityId",m."joinedAt",'muted' FROM chat_room_member m JOIN group_notification_benchmark_account a ON a."identityId"=m."identityId" WHERE a.n%5=0 ORDER BY m."roomId",a.n`);
    await pool.query(`INSERT INTO user_block("blockerIdentityId","blockedIdentityId") SELECT a."identityId",sender."identityId" FROM group_notification_benchmark_account a CROSS JOIN group_notification_benchmark_account sender WHERE sender.n=1 AND a.n<>0 AND a.n%11=0`);
    const accounts = (await pool.query<Account>('SELECT n,"userId","identityId","sessionId" FROM group_notification_benchmark_account WHERE n<>0 ORDER BY n')).rows;
    const rooms = (await pool.query<Room>('SELECT n,id FROM group_notification_benchmark_room ORDER BY n')).rows;
    const administrator = (await pool.query<Account>('SELECT n,"userId","identityId","sessionId" FROM group_notification_benchmark_account WHERE n=0')).rows[0];
    const adminActor = await chatActorFor(administrator), repository = createChatRoomRepository(pool);
    const remove = async (roomId: string, account: Account) => {
      const member = (await pool.query<{ generation: string; version: string }>('SELECT "membershipGeneration"::text AS generation,version::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [roomId, account.identityId])).rows[0];
      await repository.changeMembership(adminActor, { roomId, userId: account.userId, expectedGeneration: member.generation, expectedVersion: member.version, membershipStatus: "removed" });
    };
    accountByUser = new Map(accounts.map(a => [a.userId, a]));
    const instrumented: Pick<Pool, "connect"> = { connect: async () => {
      const client = await pool.connect();
      return new Proxy(client, { get(target, name) {
        if (name === "query") return (...args: unknown[]) => { databaseQueries++; return Reflect.apply(target.query, target, args); };
        const value = Reflect.get(target, name); return typeof value === "function" ? value.bind(target) : value;
      } });
    } } as Pick<Pool, "connect">;
    const store = createRoomGroupNotificationStore(instrumented);
    for (const account of accounts) clients.set(account.userId, createGroupNotificationPresentation());
    publisher = createRoomNotificationPublisher({ connectedUsers: () => connected,
      async recipients(ids, users) {
        const began = performance.now();
        try { return await store.recipients(ids, users, users.map(user => accountByUser.get(user)!.sessionId)); }
        finally { eligibleTimes.push(performance.now() - began); }
      },
      emit(userId, payload) {
        assert(isRoomNotificationEvent(payload));
        if (!eligible(userId, payload.roomId)) incorrect++;
        const entry = required.get(payload.messageId), id = `${userId}:${payload.messageId}`;
        if (deliveredKeys.has(id)) duplicateDelivery++; deliveredKeys.add(id);
        if (entry?.expected.has(userId)) { entry.delivered.add(userId); measured.push(performance.now() - entry.at); received.set(userId, (received.get(userId) ?? 0) + 1); }
        const began = performance.now(), client = clients.get(userId)!, priorPresentations = client.diagnostics().presented;
        if (client.receive(payload)) accepted++; else suppressed++;
        if (client.diagnostics().presented > priorPresentations && entry) firstPresentationMs.push(performance.now() - entry.at);
        maxSyncPresentationMs = Math.max(maxSyncPresentationMs, performance.now() - began);
      },
      reset(userId, roomId) { resets++; clients.get(userId)?.clear(roomId); },
      onError() { eligibilityFailures++; },
    });
    listener = await pool.connect();
    const ownedRooms = new Set(rooms.map(value => value.id)), eventKinds = new Map<string, number>();
    listener.on("notification", notification => {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (!parsed.ok) return;
      const event = parsed.event;
      // PostgreSQL LISTEN channels span schemas. Other independently owned test
      // schemas must not become this fixture's permission-withdrawal workload.
      const owned = "roomId" in event && typeof event.roomId === "string" ? ownedRooms.has(event.roomId)
        : "userId" in event && typeof event.userId === "string" && (accountByUser.has(event.userId) || event.userId === administrator.userId);
      if (!owned) return;
      eventKinds.set(event.type, (eventKinds.get(event.type) ?? 0) + 1); publisher!.receive(event);
    });
    await listener.query("LISTEN tutorseekers_realtime");
    const append = async (room: Room) => {
      const id = randomUUID(), at = performance.now(), expected = new Set(connected.filter(userId => eligible(userId, room.id)));
      required.set(id, { at, roomId: room.id, expected, delivered: new Set() });
      for (const user of expected) stableRequired.set(user, (stableRequired.get(user) ?? 0) + 1);
      await pool.query('INSERT INTO chat_room_message(id,"roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") VALUES ($1,$2,$3,0,$4,$5)', [id, room.id, accounts[0].identityId, "A fictional group notification benchmark explanation.", randomUUID()]);
      return id;
    };
    const settle = async () => { await waitForChatCondition(() => [...required.values()].every(entry => entry.expected.size === entry.delivered.size) && !publisher!.diagnostics().active && !publisher!.diagnostics().pending, "Native notification delivery failed to settle.", 15_000); };
    const stages: Record<string, unknown>[] = [];
    for (const count of cardinalities) {
      connected = accounts.slice(0, count).map(a => a.userId); required.clear(); measured.length = 0;
      const beforeQueries = databaseQueries, beforeAccepted = accepted, before = performance.now();
      for (let burst = 0; burst < 8; burst++) await append(rooms[burst % (count < 100 ? 1 : rooms.length)]);
      await settle(); sampleMemory();
      const expected = [...required.values()].reduce((sum, entry) => sum + entry.expected.size, 0);
      const stage = { participants: count, rooms: count < 100 ? 1 : rooms.length, messages: required.size, expectedEligibleDeliveries: expected,
        delivered: [...required.values()].reduce((sum, entry) => sum + entry.delivered.size, 0), databaseQueries: databaseQueries - beforeQueries,
        acceptedByPresentation: accepted - beforeAccepted, elapsedMs: performance.now() - before, delivery: distribution(measured) };
      stages.push(stage); console.log(JSON.stringify({ phase: "cardinality", ...stage }));
      assert(databaseQueries - beforeQueries < Math.max(8, expected / 2), "Eligibility regressed to per-recipient queries.");
      // Each cardinality is a new simulated browser cohort, rather than
      // inheriting a previous workload's intentional ten-second room cooldown.
      for (const [user, client] of clients) { client.dispose(); clients.set(user, createGroupNotificationPresentation()); }
    }
    report.cardinalities = stages;
    connected = accounts.map(a => a.userId); required.clear(); measured.length = 0; stableRequired.clear(); received.clear();
    const start = performance.now(), beforeQueries = databaseQueries, beforeAccepted = accepted, beforeResets = resets;
    let sequence = 0, changedMute = false, changedGlobal = false, changedMembership = false, withdrawnRequiredUpdates = 0;
    const withdrawPending = (userId: string, roomId?: string) => {
      for (const entry of required.values()) if ((!roomId || entry.roomId === roomId) && !entry.delivered.has(userId) && entry.expected.delete(userId)) withdrawnRequiredUpdates++;
    };
    const activityChanges: { kind: string; elapsedMs: number }[] = [];
    while (performance.now() - start < 30_000) {
      const room = rooms[sequence % rooms.length]; await append(room); sequence++;
      const elapsed = performance.now() - start;
      if (!changedMute && elapsed >= 9_000) {
        const account = accounts[2];
        await pool.query(`INSERT INTO chat_room_notification_preference("roomId","identityId","admissionAt",mode) SELECT "roomId","identityId","joinedAt",'muted' FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [rooms[0].id, account.identityId]);
        additionallyMuted.add(`${rooms[0].id}:${account.userId}`); withdrawPending(account.userId, rooms[0].id); changedMute = true; activityChanges.push({ kind: "committed-room-mute", elapsedMs: performance.now() - start });
      }
      if (!changedGlobal && elapsed >= 15_000) {
        const account = accounts[1];
        await pool.query('UPDATE account_group_notification_preference SET enabled=false WHERE "userId"=$1', [account.userId]);
        globalDisabled.add(account.userId); withdrawPending(account.userId); changedGlobal = true; activityChanges.push({ kind: "committed-global-disable", elapsedMs: performance.now() - start });
      }
      if (!changedMembership && elapsed >= 21_000) {
        const account = accounts[3]; await remove(rooms[1].id, account);
        removed.add(`${rooms[1].id}:${account.userId}`); withdrawPending(account.userId, rooms[1].id); changedMembership = true; activityChanges.push({ kind: "canonical-membership-removal", elapsedMs: performance.now() - start });
      }
      sampleMemory();
      // Workload cadence, not a readiness sleep: keep input active across five
      // six-second toast lifetimes and native scheduler continuations.
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.max(0, start + sequence * 150 - performance.now())));
    }
    const cutoff = performance.now(), during = [...required.values()].reduce((sum, entry) => sum + entry.delivered.size, 0);
    const starved = [...stableRequired.keys()].filter(user => !(received.get(user) ?? 0));
    assert.equal(starved.length, 0, "Continuously eligible simulated clients starved during continuous input.");
    const settling = performance.now(); await settle();
    report.continuous = { participants: 1000, rooms: 3, durationMs: cutoff - start, messages: sequence, requiredEligibleDeliveries: [...required.values()].reduce((sum, entry) => sum + entry.expected.size, 0),
      deliveredDuringInput: during, deliveredAfterSeparateSettling: [...required.values()].reduce((sum, entry) => sum + entry.delivered.size, 0) - during,
      settlingMs: performance.now() - settling, starvedEligibleViewers: starved.length, eligibleViewers: stableRequired.size,
      databaseQueries: databaseQueries - beforeQueries, acceptedByPresentation: accepted - beforeAccepted, securityResets: resets - beforeResets, activityChanges, withdrawnRequiredUpdates,
      delivery: distribution(measured) };
    // Confirm committed mute, global disable and exact membership removal with
    // real trigger notifications, then test subsequent committed activity.
    const changed = accounts.find(a => a.n === 6)!, targetRoom = rooms[0];
    required.clear(); additionallyMuted.add(`${targetRoom.id}:${changed.userId}`);
    let previousResets = resets;
    await pool.query(`INSERT INTO chat_room_notification_preference("roomId","identityId","admissionAt",mode) SELECT "roomId","identityId","joinedAt",'muted' FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [targetRoom.id, changed.identityId]);
    await waitForChatCondition(() => resets > previousResets, "Committed mute did not invalidate presentation."); await append(targetRoom); await settle();
    previousResets = resets; globalDisabled.add(changed.userId);
    await pool.query('UPDATE account_group_notification_preference SET enabled=false,revision=revision+1 WHERE "userId"=$1', [changed.userId]);
    await waitForChatCondition(() => resets > previousResets, "Committed global disable did not invalidate presentation."); await append(rooms[1]); await settle();
    previousResets = resets; removed.add(`${rooms[2].id}:${changed.userId}`);
    await remove(rooms[2].id, changed);
    await waitForChatCondition(() => resets > previousResets, "Membership removal did not invalidate presentation."); await append(rooms[2]); await settle();
    const retainedBeforeRecovery = [...clients.values()].reduce((n, c) => n + c.getSnapshot().length, 0); publisher.recover();
    assert([...clients.values()].every(c => c.getSnapshot().length === 0));
    const acceptedBeforeRecovery = accepted; await listener.query("UNLISTEN *");
    // Committed offline activity is recovered through durable unread state,
    // never replayed into this transient notification publisher.
    await pool.query('INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [rooms[0].id, accounts[0].identityId, "A fictional offline message kept in durable room history."]);
    await listener.query("LISTEN tutorseekers_realtime"); publisher.recover();
    assert.equal(accepted, acceptedBeforeRecovery);
    required.clear(); await append(rooms[0]); await settle();
    report.recovery = { committedMuteSuppressed: true, committedGlobalDisableSuppressed: true, membershipRemovalSuppressed: true, retainedBeforeRecovery, visibleAfterRecovery: 0, replayedHistoricalNotifications: 0, subsequentMessagesOperational: true };
    const presentation = [...clients.values()].map(c => c.diagnostics());
    report.publisher = publisher.diagnostics(); report.receivedEventKinds = Object.fromEntries(eventKinds);
    report.processing = { eligibility: distribution(eligibleTimes), maximumSynchronousPresentationMs: maxSyncPresentationMs,
      databaseEligibilityQueryCount: databaseQueries, eligibilityFailures, acceptedEligibleEvents: accepted, suppressedRepeatedEvents: suppressed, duplicateDelivery, incorrectlyDelivered: incorrect, firstPresentation: distribution(firstPresentationMs),
      aggregatedEvents: presentation.reduce((sum, v) => sum + v.aggregated, 0), visiblePresentations: presentation.reduce((sum, v) => sum + v.presented, 0), maximumPendingPerClient: Math.max(...presentation.map(v => v.maximumPending)) };
    assert.equal(incorrect, 0); assert.equal(duplicateDelivery, 0); assert.equal(eligibilityFailures, 0);
    assert(firstPresentationMs.length > 0 && Math.max(...firstPresentationMs) < 1000, "Controlled immediate first presentation exceeded one second.");
    assert((report.continuous as { delivery: { p95Ms: number } }).delivery.p95Ms < 1000, "Normal controlled notification p95 exceeded one second.");
    successful = true;
  } finally {
    if (listener) { await listener.query("UNLISTEN *"); listener.release(); listener = undefined; }
    await publisher?.stop(); stopped = true;
    for (const client of clients.values()) client.dispose();
    report.remainingRequiredUpdates = [...required.values()].reduce((n, entry) => n + entry.expected.size - entry.delivered.size, 0);
    report.cleanup = { publisher: publisher?.diagnostics(), clientResources: [...clients.values()].reduce((n, c) => { const d = c.diagnostics(); return n + d.visible + d.pending + d.retained + d.rooms + d.timer + d.listeners; }, 0), ownedPoolsAndSchemaRemoved: false };
    await f.close(); (report.cleanup as { ownedPoolsAndSchemaRemoved: boolean }).ownedPoolsAndSchemaRemoved = true;
    loop.disable(); const usage = process.cpuUsage(cpu);
    report.resources = { elapsedMs: performance.now() - started, maximumRssBytes, maximumHeapBytes, cpuUserMicros: usage.user, cpuSystemMicros: usage.system,
      eventLoopDelay: { meanMs: loop.mean / 1e6, p95Ms: loop.percentile(95) / 1e6, p99Ms: loop.percentile(99) / 1e6, maximumMs: loop.max / 1e6 } };
    report.state = successful && stopped ? "PASS" : "FAIL";
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2); assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Only --output <new ignored JSON file> is supported.");
  const report = await runChatNotificationBenchmark(chatBenchmarkOutputPath(args[1] ?? "dist/chat-room-notifications-benchmark/result.json"));
  console.log(JSON.stringify(report));
}
if (require.main === module) void main().catch(error => { console.error(error instanceof Error ? error.message : "Notification benchmark failed."); process.exitCode = 1; });
