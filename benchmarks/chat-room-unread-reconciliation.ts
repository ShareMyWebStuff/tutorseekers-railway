import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Client } from "pg";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../tests/chat-test-helpers";
import { withBrowserCleanup } from "../tests/browser/browser-test-cleanup";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository";
import { createRoomUnreadRepository } from "../src/lib/chat-rooms/unread-repository";
import { createUnreadSummaryController } from "../src/lib/chat-rooms/client/unread-summary";
import { createRoomUnreadController } from "../src/components/chat-messages/room-unread-controller";
import { createRoomNotificationStore } from "../realtime/src/notifications/room-store";
import { createRoomUnreadInvalidator } from "../realtime/src/notifications/room-unread";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";

const secret = "chat012a-reconciliation-disposable-secret-32";
const percentile = (values: readonly number[], fraction: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)];

/** Actual PostgreSQL membership triggers, strict parser, production targeting,
 * global and room controllers, room admissions and Node timers. This does not
 * substitute a synthetic reset classification for the real event chain. */
export async function runUnreadReconciliationNative(options: { onDiagnostic?(report: Record<string, unknown>): void } = {}) {
  const queryDurations: number[] = [], database = { statements: 0, active: 0, maximumActive: 0, maximumMs: 0, totalMs: 0, failures: 0 };
  const observe = <Target extends object>(target: Target): Target => new Proxy(target, { get(owned, property) {
    const method: unknown = Reflect.get(owned, property);
    if (property === "query" && typeof method === "function") return (...args: unknown[]) => {
      const at = performance.now(); database.statements++; database.maximumActive = Math.max(database.maximumActive, ++database.active);
      return Promise.resolve(Reflect.apply(method, owned, args)).catch((error: unknown) => { database.failures++; throw error; }).finally(() => {
        const elapsed = performance.now() - at; database.active--; database.maximumMs = Math.max(database.maximumMs, elapsed); database.totalMs += elapsed;
        if (queryDurations.length < 16_384) queryDurations.push(elapsed);
      });
    };
    if (property === "connect" && typeof method === "function") return async () => observe(await Reflect.apply(method, owned, []) as object);
    return typeof method === "function" ? method.bind(owned) : method;
  } });
  const fixture = await chatFixture(undefined), f = { ...fixture, pool: observe(fixture.pool) };
  const core = createChatRoomRepository(f.pool), unread = createRoomUnreadRepository(f.pool, { secret });
  const history = createRoomMessageRepository(f.pool, { secret }), store = createRoomNotificationStore(f.pool);
  const cpu = process.cpuUsage(), eventLoop = monitorEventLoopDelay({ resolution: 10 }); eventLoop.enable();
  const metrics = { requestsStarted: 0, requestsCompleted: 0, requestsCancelled: 0, activeRequests: 0, maximumConcurrentPerController: 0, maximumPendingPerController: 0,
    maximumTimersPerController: 0, successfulAuthoritativeUpdates: 0, membershipChanges: 0, memberEvents: 0, unexpectedOtherMemberHints: 0, ownResetFrames: 0, activeOccupancyLookups: 0,
    maximumRequiredUpdateDelayMs: 0, maximumConsecutiveUnavailableMs: 0, roomUpdatesDuringInput: 0, unchangedViewerAccessFrames: 0, listenerRecoveries: 0 };
  const resources: Record<string, unknown> = {};
  let listener: Client | undefined, manager: ReturnType<typeof createRoomSubscriptionManager> | undefined;
  let invalidator: ReturnType<typeof createRoomUnreadInvalidator> | undefined;
  const summaries: ReturnType<typeof createUnreadSummaryController>[] = [], roomControllers: ReturnType<typeof createRoomUnreadController>[] = [], unsubscribers: (() => void)[] = [];
  let collecting = false, expectedMembershipSubject: string | undefined, roomReady = true, inputFinishedAt = Infinity;
  const required: { at: number; target: number; delivered: (number | undefined)[] }[] = [], progress: number[][] = [[], []], unavailable = [undefined, undefined] as (number | undefined)[];
  const membershipCommitTimes: number[] = [];
  const active = [0, 0, 0, 0];
  const delayed = async <T>(index: number, signal: AbortSignal, operation: () => Promise<T>) => {
    metrics.requestsStarted++; metrics.activeRequests++; metrics.maximumConcurrentPerController = Math.max(metrics.maximumConcurrentPerController, ++active[index]);
    try {
      const result = await operation();
      await new Promise<void>((resolveDelay, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolveDelay(); }, 150);
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new DOMException("Aborted", "AbortError")); };
        signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
      }); metrics.requestsCompleted++; return result;
    } catch (error) { if (signal.aborted) metrics.requestsCancelled++; throw error; }
    finally { metrics.activeRequests--; active[index]--; }
  };
  return withBrowserCleanup(async () => {
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), viewer = await seedChatMember(f.pool, { role: "parent_guardian" }), peer = await seedChatMember(f.pool);
    const secondSession = randomUUID();
    await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [secondSession, randomUUID(), viewer.userId]);
    const ownerActor = await chatActorFor(owner), actors = [await chatActorFor(viewer), await chatActorFor({ ...viewer, sessionId: secondSession })], peerActor = await chatActorFor(peer);
    const rooms = [];
    for (let index = 0; index < 3; index++) {
      const room = await core.createTutorRoom(ownerActor, { name: `R22 disposable native ${index}`, status: "active", visibility: "public" });
      await core.joinRoom(actors[0], { roomId: room.id }); await core.joinRoom(peerActor, { roomId: room.id }); rooms.push(room);
    }
    const roomIds = rooms.map(room => room.id), contexts = await Promise.all(actors.map(actor => history.openShell(actor, { roomId: roomIds[0] })));
    for (let index = 0; index < actors.length; index++) {
      const controller = createUnreadSummaryController({ load: (_interests, signal) => delayed(index, signal, () => unread.summary(actors[index], { roomIds })) });
      summaries.push(controller); roomIds.forEach(roomId => controller.watch(roomId));
      unsubscribers.push(controller.subscribe(() => {
        const state = controller.getSnapshot(), now = performance.now();
        if (state.total === null) { unavailable[index] ??= now; return; }
        if (unavailable[index] !== undefined) { metrics.maximumConsecutiveUnavailableMs = Math.max(metrics.maximumConsecutiveUnavailableMs, now - unavailable[index]!); unavailable[index] = undefined; }
        if (!collecting || state.status !== "ready") return;
        if (now <= inputFinishedAt) { metrics.successfulAuthoritativeUpdates++; progress[index].push(now); }
        for (const entry of required) if (BigInt(state.total) >= BigInt(entry.target) && entry.delivered[index] === undefined) {
          entry.delivered[index] = now; metrics.maximumRequiredUpdateDelayMs = Math.max(metrics.maximumRequiredUpdateDelayMs, now - entry.at);
        }
      }));
      const roomController = createRoomUnreadController({ read: signal => delayed(index + 2, signal, () => unread.get(actors[index], { roomId: roomIds[0], context: contexts[index].context })), advance: async () => { throw new Error("This workload never marks messages read."); } });
      roomControllers.push(roomController);
      unsubscribers.push(roomController.subscribe(() => { if (collecting && performance.now() <= inputFinishedAt && roomController.getSnapshot().unread !== null && !roomController.getSnapshot().busy) metrics.roomUpdatesDuringInput++; }));
    }
    let occupancyLookupsCompleted = 0, occupancyRenewalsDuringInput = 0;
    const occupancyDeadlines = new Map<string, number>();
    manager = createRoomSubscriptionManager({ lookup: store.lookup, isHealthy: () => true,
      occupancyLookup: async (roomId, candidates) => {
        metrics.activeOccupancyLookups++;
        try { const snapshot = await store.lookupOccupancy(roomId, candidates); await new Promise(resolveDelay => setTimeout(resolveDelay, 150)); occupancyLookupsCompleted++; return snapshot; }
        finally { metrics.activeOccupancyLookups--; }
      },
      emit(socketId, event, payload) {
        if (event === "chat:room:access-changed") { if (collecting) metrics.unchangedViewerAccessFrames++; roomControllers.forEach(controller => controller.clear()); }
        if (event === "chat:room:occupancy" && "validUntil" in payload) {
          const prior = occupancyDeadlines.get(socketId);
          if (collecting && performance.now() <= inputFinishedAt && prior !== undefined && payload.validUntil > prior) occupancyRenewalsDuringInput++;
          occupancyDeadlines.set(socketId, payload.validUntil);
        }
      },
      async join() {}, async leave() {} });
    for (let index = 0; index < actors.length; index++) {
      manager.register({ socketId: `tab-${index}`, userId: viewer.userId, sessionId: index === 0 ? viewer.sessionId : secondSession, role: "parent_guardian", isCurrent: () => true });
      const subscriptionId = randomUUID();
      const response = await new Promise<RoomSubscriptionAcknowledgement>(resolveAck => manager!.subscribe(`tab-${index}`, { roomId: roomIds[0], subscriptionId }, resolveAck)); assert.equal(response.ok, true);
      manager.visibility(`tab-${index}`, { roomId: roomIds[0], subscriptionId, visible: true });
    }
    invalidator = createRoomUnreadInvalidator({ connectedUsers: () => [viewer.userId], recipients: store.unreadRecipients,
      emit(userId, reset) {
        if (expectedMembershipSubject === peer.userId && userId === viewer.userId && reset) metrics.unexpectedOtherMemberHints++;
        if (userId !== viewer.userId) return;
        if (reset) { metrics.ownResetFrames++; roomControllers.forEach(controller => { controller.clear(); if (roomReady) void controller.load(); }); }
        else roomControllers.forEach(controller => controller.signal());
        summaries.forEach(controller => controller.invalidate(reset));
      }, onError() { assert.fail("The native unread targeting query failed."); } });
    listener = new Client({ connectionString: f.connectionString }); await listener.connect();
    listener.on("notification", notification => {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload); if (!parsed.ok) return;
      const event = parsed.event;
      if (event.type === "chat.room.membership_changed" && event.userId === viewer.userId && event.roomId === roomIds[0]) roomReady = false;
      expectedMembershipSubject = event.type === "chat.room.membership_changed" ? event.userId : undefined;
      invalidator!.receive(event); expectedMembershipSubject = undefined;
      if (event.type === "chat.room.membership_changed") { metrics.memberEvents++; manager!.invalidateMembership(event.roomId, event.userId); }
      else if (event.type === "chat.room.access_changed") manager!.invalidateRoom(event.roomId);
      else if (event.type === "chat.room.message_created") manager!.changed(event.roomId);
    }); await listener.query("LISTEN tutorseekers_realtime");
    summaries.forEach(controller => controller.start()); await Promise.all(roomControllers.map(controller => controller.load()));
    await waitForChatCondition(() => summaries.every(controller => controller.getSnapshot().status === "ready"), "Initial native summaries did not complete.");
    await waitForChatCondition(() => occupancyDeadlines.size === 2 && manager!.getOccupancyDiagnostics().active === 0 && manager!.getOccupancyDiagnostics().pending === 0, "Initial visible occupancy authority did not complete.");
    const occupancyLookupsAtStart = occupancyLookupsCompleted;
    collecting = true; const began = performance.now(); let index = 0, recovered = false;
    while (performance.now() - began < 30_000) {
      const memberRoom = roomIds[index % roomIds.length];
      await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [memberRoom, peer.identityId, Math.floor(index / roomIds.length) % 2 === 0 ? "left" : "active"]);
      membershipCommitTimes.push(performance.now()); metrics.membershipChanges++;
      required.push({ at: performance.now(), target: index + 1, delivered: [undefined, undefined] });
      await core.persistMessage(ownerActor, { roomId: memberRoom, expectedGeneration: "0", body: "A fictional authorised native benchmark contribution." });
      if (!recovered && performance.now() - began >= 10_000) {
        // Real UNLISTEN/LISTEN recovery and a conservative reset: permission
        // has to be independently established again, without input going quiet.
        expectedMembershipSubject = undefined; await listener.query("UNLISTEN *"); invalidator.recover(); await listener.query("LISTEN tutorseekers_realtime");
        roomControllers.forEach(controller => { void controller.load(); }); metrics.listenerRecoveries++; recovered = true;
      }
      for (const controller of summaries) { const diagnostics = controller.diagnostics(); metrics.maximumPendingPerController = Math.max(metrics.maximumPendingPerController, Number(diagnostics.dirty)); metrics.maximumTimersPerController = Math.max(metrics.maximumTimersPerController, Number(diagnostics.timer)); }
      index++; const remaining = began + index * 100 - performance.now(); if (remaining > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, remaining));
    }
    const cutoff = performance.now(), durationMs = cutoff - began, during = required.flatMap(entry => entry.delivered.filter(at => at !== undefined && at <= cutoff)).length;
    inputFinishedAt = cutoff;
    assert(durationMs >= 30_000); assert(progress.every(times => times.length > 10));
    assert(progress.every(times => times[0] - began <= 1_000)); assert.equal(metrics.unchangedViewerAccessFrames, 0);
    assert.equal(metrics.unexpectedOtherMemberHints, 0); assert.equal(metrics.maximumConcurrentPerController, 1); assert(metrics.maximumRequiredUpdateDelayMs <= 1_000);
    assert(metrics.roomUpdatesDuringInput > 10); assert(metrics.memberEvents >= 250);
    expectedMembershipSubject = undefined;
    await waitForChatCondition(() => required.every(entry => entry.delivered.every(at => at !== undefined)), "The last required native update was lost.");
    assert(metrics.maximumRequiredUpdateDelayMs <= 1_000); assert(occupancyLookupsCompleted > occupancyLookupsAtStart && occupancyRenewalsDuringInput >= 2, "Both visible viewers must renew fixed-boundary occupancy authority during continuous membership input.");
    const finalReconciliationMs = performance.now() - cutoff, latencies = required.flatMap(entry => entry.delivered.map(at => at! - entry.at));
    // Invalidation while a final request is physically active must leave a
    // single follow-up, rather than dropping the final changed state.
    summaries.forEach(controller => controller.invalidate());
    await waitForChatCondition(() => summaries.every(controller => controller.diagnostics().request), "Final request did not start.");
    await core.persistMessage(ownerActor, { roomId: roomIds[1], expectedGeneration: "0", body: "The final in-flight invalidation contribution." });
    const finalExpected = (await unread.summary(actors[0])).total;
    await waitForChatCondition(() => summaries.every(controller => controller.getSnapshot().total === finalExpected), "Final in-flight invalidation did not reconcile.");
    collecting = false;
    // A real own-membership withdrawal during continued other-member input
    // immediately clears old room/global work. Fresh summaries may include
    // other rooms, but may never restore the withdrawn room's old admission.
    await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [roomIds[0], viewer.identityId]);
    await waitForChatCondition(() => roomControllers.every(controller => controller.getSnapshot().unread === null), "Own authority loss failed to clear protected room state.");
    for (let step = 0; step < 10; step++) {
      await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [roomIds[1], peer.identityId, step % 2 === 0 ? "left" : "active"]);
      await core.persistMessage(ownerActor, { roomId: roomIds[1], expectedGeneration: "0", body: "A permitted other-room contribution during authority withdrawal." });
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
      assert(roomControllers.every(controller => controller.getSnapshot().unread === null));
      assert(summaries.every(controller => !controller.getSnapshot().rooms.some(room => room.roomId === roomIds[0])));
    }
    await waitForChatCondition(() => summaries.every(controller => controller.getSnapshot().status === "ready"), "Unaffected rooms did not reconcile during withdrawal.");
    const beforeRejoin = metrics.memberEvents;
    await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2', [roomIds[0], viewer.identityId]);
    await waitForChatCondition(() => metrics.memberEvents > beforeRejoin, "The replacement admission did not invalidate its old generation.");
    for (let tab = 0; tab < actors.length; tab++) contexts[tab] = await history.openShell(actors[tab], { roomId: roomIds[0] });
    roomReady = true; summaries.forEach(controller => controller.recover()); await Promise.all(roomControllers.map(controller => controller.load()));
    await core.persistMessage(ownerActor, { roomId: roomIds[0], expectedGeneration: "0", body: "A contribution visible only in the renewed admission." });
    await waitForChatCondition(() => roomControllers.every(controller => controller.getSnapshot().unread?.count === "1"), "Current-authority room recovery failed.");
    await waitForChatCondition(() => summaries.every(controller => controller.getSnapshot().rooms.some(room => room.roomId === roomIds[0] && room.count === "1")), "Current-authority summary recovery failed.");
    const membershipIntervals = membershipCommitTimes.slice(1).map((at, position) => at - membershipCommitTimes[position]);
    const result = { kind: "actual-postgresql-native-unread-reconciliation", durationMs, inputIntervalMs: 100, responseDelayMs: 150, rooms: roomIds.length, authenticatedTabs: actors.length,
      membershipInputCadence: { acceptedChanges: membershipCommitTimes.length, acceptedPerSecond: membershipCommitTimes.length * 1_000 / durationMs,
        intervals: { samples: membershipIntervals.length, minimumMs: Math.min(...membershipIntervals), medianMs: percentile(membershipIntervals, .5), p95Ms: percentile(membershipIntervals, .95), maximumMs: Math.max(...membershipIntervals) },
        provenance: "Monotonic Node timestamps immediately after each actual PostgreSQL autocommit UPDATE completed; excludes post-workload security/recovery changes." },
      requiredUpdatesDuringInput: during, requiredUpdatesTotal: required.length * 2, distinctEligibleTabsMakingProgress: progress.filter(times => times.length > 0).length, starvedEligibleTabs: progress.filter(times => times.length === 0).length,
      firstFreshUpdateMs: progress.map(times => times[0] - began), finalReconciliationMs, delivery: { medianMs: percentile(latencies, .5), p95Ms: percentile(latencies, .95), p99Ms: percentile(latencies, .99), maximumMs: Math.max(...latencies) },
      ...metrics, occupancyLookupsCompleted, occupancyRenewalsDuringInput, ownMembershipWithdrawalConcealedDuringInput: true, newMembershipGenerationRecovered: true, finalInFlightInvalidationReconciled: true, resources,
      cpuMicroseconds: process.cpuUsage(cpu), memory: process.memoryUsage() };
    return result;
  }, [
    { name: "native-unread-controllers", run() { collecting = false; unsubscribers.forEach(off => off()); summaries.forEach(controller => controller.stop()); roomControllers.forEach(controller => controller.stop()); manager?.stop(); } },
    { name: "native-unread-invalidator", run: () => invalidator?.stop() },
    { name: "native-unread-listener", async run() {
      if (!listener) return;
      try { await listener.query("UNLISTEN *"); } finally { listener.removeAllListeners("notification"); await listener.end(); }
    } },
    { name: "native-unread-pending", run: () => waitForChatCondition(() => metrics.activeRequests === 0 && metrics.activeOccupancyLookups === 0 && (!manager || manager.getDiagnostics().active === 0), "Native scheduler work remained after shutdown.") },
    { name: "native-unread-diagnostics", run() {
      resources.activeRequests = metrics.activeRequests; resources.controllers = summaries.map(controller => controller.diagnostics()); resources.invalidator = invalidator?.diagnostics(); resources.roomManager = manager?.getDiagnostics(); resources.occupancy = manager?.getOccupancyDiagnostics(); resources.typing = manager?.getTypingDiagnostics();
      eventLoop.disable(); resources.eventLoopDelayMs = { p95: eventLoop.percentile(95) / 1e6, maximum: eventLoop.max / 1e6 };
    } },
    { name: "native-unread-schema", async run() { await f.close(); resources.ownedSchemaAndPoolsCleaned = true; } },
    { name: "native-unread-evidence", run() {
      options.onDiagnostic?.({ ...metrics, database: { ...database, retainedSamples: queryDurations.length, p95Ms: queryDurations.length ? percentile(queryDurations, .95) : null },
        resources, cpuMicroseconds: process.cpuUsage(cpu), memory: process.memoryUsage(), requiredContributions: required.length * 2,
        completedContributions: required.flatMap(entry => entry.delivered.filter(at => at !== undefined)).length });
      assert.equal(metrics.activeRequests, 0); assert(summaries.every(controller => !controller.diagnostics().timer && !controller.diagnostics().deadline && !controller.diagnostics().request));
    } },
  ]);
}

async function main() {
  const args = process.argv.slice(2); assert(args.length === 2 && args[0] === "--output", "Use --output <new ignored JSON file>.");
  const output = chatBenchmarkOutputPath(args[1]); await ensureChatBenchmarkOutput(output);
  const report = await runUnreadReconciliationNative(); await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report));
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(error => { console.error(error); process.exitCode = 1; });
