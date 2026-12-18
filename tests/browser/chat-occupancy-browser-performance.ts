import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { Page, Request as BrowserRequest } from "playwright-core";
import type { Socket } from "socket.io-client";
import type { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { isRoomOccupancySummary, isRoomParticipantsAcknowledgement, type RoomOccupancySummary } from "../../shared/realtime/room-occupancy-events.js";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import type { RoomSubscriptionInput } from "../../shared/realtime/room-events.js";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../../shared/realtime/database-events.js";
import { chatActorFor, seedChatMember } from "../chat-test-helpers.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";
import { withBrowserCleanup } from "./browser-test-cleanup.js";
import type { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";

type PeerSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type Peer = { socket: PeerSocket; source: RoomSubscriptionInput | null; summary: RoomOccupancySummary | null };
type Context = {
  fixture: Awaited<ReturnType<typeof liveRoomBrowserFixture>>;
  pages: Page[];
  open(page: Page, roomId?: string): Promise<void>;
  count(page: Page, count: number): Promise<void>;
  statistics: Map<Page, { requests: number; active: Set<BrowserRequest>; maximum: number }>;
  assertWire(value: unknown): void;
  privacy: ReturnType<typeof createAccountPrivacyRepository>;
};

/** Controlled single-replica observations: three rendering browsers plus up to
 * forty-seven authenticated Socket.IO clients, not fifty rendering browsers or
 * a production capacity benchmark. All durable fixture setup precedes entry. */
export async function verifyOccupancyWorkloads({ fixture: f, pages, open, count, statistics, assertWire, privacy }: Context) {
  assert.equal(pages.length, 3);
  const room = await f.repository.createTutorRoom(f.members.tutor.actor, { name: "Fictional occupancy workload room", status: "active", visibility: "private", audience: "adults", maxMembers: 50 });
  f.observeRoom(room.id);
  for (const account of ["student", "guardian"] as const) await f.repository.addMember(f.members.tutor.actor, { roomId: room.id, userId: f.members[account].userId });
  const extra: Awaited<ReturnType<typeof seedChatMember>>[] = [];
  for (let index = 1; index <= 47; index++) {
    const member = await seedChatMember(f.pool);
    await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', [`Fictional Occupant ${String(index).padStart(3, "0")}`, member.userId]);
    const actor = await chatActorFor(member), saved = await privacy.getV3(actor);
    await privacy.updateV3(actor, { version: saved.version, shareRoomPresence: true });
    await f.repository.addMember(f.members.tutor.actor, { roomId: room.id, userId: member.userId });
    extra.push(member);
  }
  const userIds = [...["tutor", "student", "guardian"].map(account => f.members[account as "tutor" | "student" | "guardian"].userId), ...extra.map(member => member.userId)];
  const userSet = new Set(userIds), sessionSet = new Set([...extra.map(member => member.sessionId), ...[f.members.tutor, f.members.student, f.members.guardian].map(member => getMessagingActorIdentity(member.actor).sessionId)]);
  assert.equal(userSet.size, 50);
  const membershipCount = async () => (await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count;
  assert.equal(await membershipCount(), 50);
  for (const account of ["tutor", "student", "guardian"] as const) assert.equal((await privacy.getV3(f.members[account].actor)).shareRoomPresence, true);
  const persistentFingerprint = async () => (await f.pool.query<{ digest: string }>(`SELECT md5(jsonb_build_object(
    'room',(SELECT to_jsonb(r)||jsonb_build_object('rowVersion',r.xmin::text) FROM chat_room r WHERE r.id=$1),
    'members',(SELECT jsonb_agg(to_jsonb(m)||jsonb_build_object('rowVersion',m.xmin::text) ORDER BY m."identityId") FROM chat_room_member m WHERE m."roomId"=$1),
    'preferences',(SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('rowVersion',p.xmin::text) ORDER BY p."userId") FROM account_presence_preference p WHERE p."userId"=ANY($2::text[])),
    'profiles',(SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('rowVersion',p.xmin::text) ORDER BY p."userId") FROM messaging_profile p WHERE p."userId"=ANY($2::text[])),
    'messages',(SELECT jsonb_agg(to_jsonb(m)||jsonb_build_object('rowVersion',m.xmin::text) ORDER BY m."messageSequence") FROM chat_room_message m WHERE m."roomId"=$1),
    'audits',(SELECT jsonb_agg(to_jsonb(a)||jsonb_build_object('rowVersion',a.xmin::text) ORDER BY a.id) FROM chat_room_audit_event a WHERE a."roomId"=$1)
  )::text) AS digest`, [room.id, userIds])).rows[0].digest;
  const privateBefore = await f.privateState(), persistentBefore = await persistentFingerprint();
  const peers: Peer[] = [], workloads: Record<string, unknown>[] = [];
  const observer = await f.pool.connect();
  let notifications = 0;
  const notification = (value: { channel: string; payload?: string }) => {
    const parsed = parseDatabaseRealtimeNotification(value.channel, value.payload ?? "");
    if (!parsed.ok) return;
    const event = parsed.event;
    if ("roomId" in event && event.roomId === room.id || "userId" in event && userSet.has(event.userId) || "sessionId" in event && sessionSet.has(event.sessionId)) notifications++;
  };
  observer.on("notification", notification);
  const totalReads = () => pages.reduce((sum, page) => sum + statistics.get(page)!.requests, 0);
  const settle = () => untilTutor(() => {
    const occupancy = f.service().rooms.getOccupancyDiagnostics(), rooms = f.service().rooms.getDiagnostics(), dispatch = f.service().notifications.dispatcher.getDiagnostics();
    return occupancy.active === 0 && occupancy.pending === 0 && rooms.active === 0 && rooms.pending === 0 && dispatch.active === 0 && dispatch.pending === 0
      && pages.every(page => statistics.get(page)!.active.size === 0);
  }, "The controlled occupancy cohort did not finish its bounded work.");
  const showList = async (page: Page, size: number) => {
    await count(page, size);
    const list = page.getByRole("list", { name: "People currently sharing room presence", exact: true });
    const trigger = page.getByRole("button", { name: `${size} online`, exact: true });
    // The expanded pane can temporarily have no list while its revised page
    // is loading. Its trigger owns the open state; list visibility does not.
    if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
    await untilTutor(async () => await trigger.getAttribute("aria-expanded") === "true" && await list.isVisible() && await list.locator("li").count() === size, "A browser's authorised count and bounded roster disagree.");
    const values = (await list.locator("li").allTextContents()).map(value => value.trim());
    assert.equal(new Set(values).size, size, "The controlled browser roster contains duplicate display rows.");
    assert(values[0].includes("Rowan Chat Tutor") && values[0].includes("Owner"));
  };
  return withBrowserCleanup(async () => {
    await observer.query(`LISTEN ${realtimeNotificationChannel}`);
    for (const page of pages) await open(page, room.id);
    for (const page of pages) await count(page, 3);
    await settle();
    const baseSockets = f.service().io.sockets.sockets.size;
    for (const size of [3, 10, 25, 50]) {
      const before = f.service().rooms.getOccupancyDiagnostics(), beforeRoom = f.service().rooms.getDiagnostics(), reads = totalReads(), notice = notifications;
      const protocolBefore = f.occupancyProtocolMetrics(), visibilityBefore = f.service().rooms.getVisibilityDiagnostics();
      const started = performance.now(), memory = process.memoryUsage(), added = size - 3 - peers.length;
      const connecting = await Promise.allSettled(extra.slice(peers.length, size - 3).map(member => f.connectPeer(member)));
      const newPeers: Peer[] = [];
      for (const result of connecting) if (result.status === "fulfilled") {
        const peer: Peer = { socket: result.value, source: null, summary: null }; peers.push(peer); newPeers.push(peer);
        peer.socket.on("chat:room:occupancy", value => { if (peer.source && isRoomOccupancySummary(value) && value.roomId === peer.source.roomId && value.subscriptionId === peer.source.subscriptionId) peer.summary = value; });
      }
      assert(connecting.every(result => result.status === "fulfilled"), "An owned authenticated cohort connection failed.");
      const subscribed = await Promise.allSettled(newPeers.map(async peer => { peer.source = await f.subscribe(peer.socket, room.id); peer.socket.emit("chat:room:occupancy-visibility", { ...peer.source, visible: true }); }));
      assert(subscribed.every(result => result.status === "fulfilled"), "An owned cohort room subscription failed.");
      for (const page of pages) await count(page, size);
      await untilTutor(() => peers.every(peer => peer.summary?.onlineCount === size), "A controlled authenticated socket has a stale or incorrect distinct-account count.");
      await settle();
      for (const page of pages) await showList(page, size);
      for (const peer of peers) {
        assert(peer.source && peer.summary); assertWire(peer.summary);
        const result: unknown = await peer.socket.timeout(5_000).emitWithAck("chat:room:participants", { ...peer.source, revision: peer.summary.revision, limit: 50 });
        assert(isRoomParticipantsAcknowledgement(result) && result.ok, "A controlled authorised roster request failed.");
        assertWire(result); assert.equal(result.onlineCount, size); assert.equal(result.participants.length, size); assert.equal(result.nextCursor, null);
        assert.equal(new Set(result.participants.map(person => person.participantId)).size, size);
        assert.equal(result.participants.filter(person => person.isSelf).length, 1);
        assert.equal(result.participants[0].roomRole, "owner");
      }
      await settle();
      const after = f.service().rooms.getOccupancyDiagnostics(), afterRoom = f.service().rooms.getDiagnostics(), usage = await f.connectionUsage(), endMemory = process.memoryUsage();
      const protocolAfter = f.occupancyProtocolMetrics(), visibilityAfter = f.service().rooms.getVisibilityDiagnostics();
      const failures = (after: Record<string, number>, before: Record<string, number>) => Object.fromEntries(Object.entries(after).map(([code, count]) => [code, count - (before[code] ?? 0)]).filter(([, count]) => count !== 0));
      const participantFailures = failures(protocolAfter.participants.failures, protocolBefore.participants.failures);
      assert.equal(after.subscriptions, size); assert.equal(peers.length + 3, size); assert.equal(f.service().io.sockets.sockets.size, baseSockets + peers.length);
      assert.equal(totalReads() - reads, 0, "An occupancy-only cohort change caused browser message-history requests.");
      assert.equal(notifications - notice, 0, "Ephemeral occupancy caused an unexpected PostgreSQL invalidation notification.");
      assert.equal(await persistentFingerprint(), persistentBefore, "Occupancy changed durable room, membership, message, consent or profile rows.");
      assert.deepEqual(await f.privateState(), privateBefore); assert.equal(await membershipCount(), 50);
      assert(usage.connections <= 5); assert.equal(usage.pool?.max, 4); assert.equal(usage.listener.connectionCount, 1);
      assert(after.maximumActive <= 4); assert(after.queries - before.queries <= added + 3, "Occupancy snapshot work grew beyond the bounded cohort changes.");
      assert.deepEqual(participantFailures, {}, "A healthy cohort participant-page request failed admission or authority validation.");
      workloads.push({ scope: "controlled-local-single-replica-not-production-capacity", connectedRoomSources: size, distinctAccounts: size, renderingBrowsers: 3,
        additionalAuthenticatedSockets: peers.length, persistentMembers: 50, addedConnections: added, elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        visibleCountsPerBrowser: pages.map(() => size), duplicateParticipants: 0, maximumParticipantPage: size, unexpectedMessageHistoryRequests: totalReads() - reads,
        postgresOccupancyNotifications: notifications - notice, durablePresenceRowChanges: 0, occupancySnapshotLookups: after.queries - before.queries,
        roomAuthorityBatchLookups: afterRoom.queries - beforeRoom.queries, occupancyEvents: after.outgoing - before.outgoing,
        maximumActiveOccupancyOperations: after.maximumActive, maximumPendingOccupancyRooms: after.maximumPending, occupancyRooms: after.rooms,
        pendingOccupancyOperations: after.pending, activeOccupancyOperations: after.active, occupancyGraceEntries: after.graces, occupancyTimers: after.timerCount,
        participantPageRequests: protocolAfter.participants.requests - protocolBefore.participants.requests, participantPageFailures: participantFailures,
        visibilityRequests: visibilityAfter.received - visibilityBefore.received,
        visibilityPositiveRequests: protocolAfter.visibility.positive - protocolBefore.visibility.positive, visibilityRateLimited: visibilityAfter.rateLimited - visibilityBefore.rateLimited,
        visibilityRejected: visibilityAfter.rejected - visibilityBefore.rejected,
        visibilityAcknowledgementFailures: failures(protocolAfter.visibility.failures, protocolBefore.visibility.failures),
        visibilityRecoveryAttempts: protocolAfter.visibility.recoveryAttempts - protocolBefore.visibility.recoveryAttempts,
        visibilityRecovered: protocolAfter.visibility.recovered - protocolBefore.visibility.recovered,
        realtimeDatabaseConnections: usage.connections, realtimePoolLimit: usage.pool.max, listenerConnections: usage.listener.connectionCount,
        runnerHeapBytesChange: endMemory.heapUsed - memory.heapUsed, runnerRssBytesChange: endMemory.rss - memory.rss,
        memoryScope: "test runner including embedded realtime service; excludes Next.js and browser processes; GC may change signed deltas" });
    }
    return workloads;
  }, [
    { name: "occupancy-workload-peers", run: async () => {
      const results = await Promise.allSettled(peers.map(async peer => {
        try {
          if (peer.socket.connected && peer.source) {
            peer.socket.emit("chat:room:occupancy-visibility", { ...peer.source, visible: false }); peer.socket.emit("chat:room:unsubscribe", peer.source);
            await peer.socket.timeout(3_000).emitWithAck("system:ping");
          }
        } finally { peer.socket.disconnect(); }
      }));
      assert(results.every(result => result.status === "fulfilled"), "An owned occupancy peer did not finish explicit departure cleanup.");
      for (const page of pages) if (!page.isClosed()) await count(page, 3);
    } },
    { name: "occupancy-workload-browser-departure", run: async () => {
      const results = await Promise.allSettled(pages.filter(page => !page.isClosed()).map(page => page.goto(`${f.web.origin}/dashboard`)));
      assert(results.every(result => result.status === "fulfilled"), "An owned workload browser did not navigate away.");
      await untilTutor(() => { const value = f.service().rooms.getOccupancyDiagnostics(); return value.subscriptions === 0 && value.rooms === 0 && value.pending === 0 && value.active === 0 && value.graces === 0 && value.timerCount === 0; }, "Controlled occupancy cleanup retained sources, rooms, grace entries or timers.");
      assert.equal(await membershipCount(), 50); assert.equal(await persistentFingerprint(), persistentBefore); assert.deepEqual(await f.privateState(), privateBefore);
    } },
    { name: "occupancy-workload-notification-observer", run: async () => { try { await observer.query(`UNLISTEN ${realtimeNotificationChannel}`); } finally { observer.removeListener("notification", notification); observer.release(); } } },
  ]);
}
