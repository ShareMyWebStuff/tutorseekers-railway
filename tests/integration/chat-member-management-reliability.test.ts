import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createServer as createPortReservation } from "node:net";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../../realtime/src/server";
import { createAuthenticationStore } from "../../realtime/src/database";
import { loadRealtimeConfig } from "../../realtime/src/config";
import { createNotificationListener, createPostgresNotificationClient } from "../../realtime/src/notifications/listener";
import type { Logger } from "../../realtime/src/logger";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { ChatRoomError } from "../../src/lib/chat-rooms/types";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket";
import type { ManagedMemberActionInput } from "../../shared/chat-room-member-management";
import type { ManagedPostingMuteInput, PostingMuteAction, PostingMuteDuration } from "../../shared/chat-room-posting-mutes";
import { isRoomChangedEvent, isRoomOccupancySummary, isRoomTypingChanged, isRoomUnavailableEvent, type ClientToServerEvents, type ServerToClientEvents,
  type RoomChangedEvent, type RoomOccupancySummary, type RoomSubscriptionInput, type RoomTypingChanged, type RoomUnavailableEvent } from "../../shared/realtime";
import { cleanupBrowserFixture } from "../browser/browser-test-cleanup";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition, type ChatMemberFixture } from "../chat-test-helpers";

const origin = "http://localhost:3000", secret = "isolated-member-management-restart-secret";
type SocketClient = Socket<ServerToClientEvents, ClientToServerEvents>;
const denied = (error: unknown) => error instanceof ChatRoomError && (error.code === "NOT_AUTHORIZED" || error.code === "AUTHENTICATION_REQUIRED"
  || error.code === "UNAVAILABLE" && error.reason !== undefined);

test("TS-CHAT-015D actual realtime service restart and PostgreSQL listener reconnect preserve active moderation", { timeout: 90_000 }, async t => {
  const f = await chatFixture(undefined, { maxConnections: 8 }), sockets = new Set<SocketClient>();
  const services: ReturnType<typeof createRealtimeServer<ServerToClientEvents>>[] = [], closedDiagnostics: unknown[] = [];
  const reserved = createPortReservation();
  t.after(() => cleanupBrowserFixture([
    { name: "reliability-socket-peers", run: () => { for (const socket of sockets) { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); } } },
    { name: "reliability-owned-services", run: async () => { const results = await Promise.allSettled(services.map(service => service.close())); assert(results.every(value => value.status === "fulfilled")); } },
    { name: "reliability-port-reservation", run: async () => { if (reserved?.listening) await new Promise<void>((resolve, reject) => reserved!.close(error => error ? reject(error) : resolve())); } },
    { name: "reliability-fixture", run: f.close },
  ]));
  const core = createChatRoomRepository(f.pool), management = createMemberManagementRepository(f.pool, { cursorSecret: secret, postingMutesEnabled: true });
  const messages = createRoomMessageRepository(f.pool, { secret }), privacy = createAccountPrivacyRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), muted = await seedChatMember(f.pool), banned = await seedChatMember(f.pool, { role: "parent_guardian" });
  const actors = { owner: await chatActorFor(owner), muted: await chatActorFor(muted), banned: await chatActorFor(banned) };
  for (const [person, name] of [[owner, "Reliability Tutor"], [muted, "Reliability Muted"], [banned, "Reliability Banned"]] as const) {
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [person.userId, name]);
    const actor = await chatActorFor(person), state = await privacy.getV4(actor); await privacy.updateV4(actor, { shareRoomPresence: true, shareRoomTyping: true, version: state.version });
  }
  const room = await core.createTutorRoom(actors.owner, { name: "Persisted actual service restart", status: "active", visibility: "public", maxMembers: 8 });
  await core.joinRoom(actors.muted, { roomId: room.id }); await core.joinRoom(actors.banned, { roomId: room.id });
  const ownerMember = ownChatMembership(await core.getMembership(actors.owner, { roomId: room.id }));
  const retained = await core.persistMessage(actors.owner, { roomId: room.id, expectedGeneration: ownerMember.membershipGeneration, body: "A retained message survives real service restart." });
  const memberRef = async (name: string) => {
    const rows = (await management.listManagedMembers(actors.owner, { roomId: room.id, search: name })).items; assert.equal(rows.length, 1); return rows[0].memberRef;
  };
  const posting = async (action: PostingMuteAction, duration?: PostingMuteDuration) => {
    const review = await management.reviewManagedPostingMute(actors.owner, { roomId: room.id, memberRef: await memberRef("Reliability Muted") });
    const capability = review.actions.find(value => value.action === action && value.authority === "room_owner"); assert(capability);
    return management.actManagedPostingMute(actors.owner, { roomId: room.id, memberRef: review.detail.memberRef,
      input: { token: capability.token, clientActionId: randomUUID(), confirmed: true, reasonCode: "administrative_correction", notes: "Fictional protected restart evidence.", ...(duration ? { duration } : {}) } as ManagedPostingMuteInput });
  };
  const membership = async (action: "ban" | "reinstate") => {
    const review = await management.reviewManagedMember(actors.owner, { roomId: room.id, memberRef: await memberRef("Reliability Banned") });
    const capability = review.actions.find(value => value.action === action); assert(capability);
    return management.actManagedMember(actors.owner, { roomId: room.id, memberRef: review.detail.memberRef,
      input: { token: capability.token, clientActionId: randomUUID(), confirmed: true, reasonCode: "administrative_correction", notes: "Fictional protected ban restart evidence." } as ManagedMemberActionInput });
  };
  await posting("mute", "5_minutes"); await membership("ban");
  const evidence = async () => (await f.pool.query('SELECT id,action,"actorIdentityId",authority,"auditIds","createdAt" FROM chat_room_member_moderation_operation WHERE "roomId"=$1 ORDER BY "createdAt",id', [room.id])).rows;
  const originalEvidence = await evidence(); assert.equal(originalEvidence.length, 2);

  async function start() {
    const shutdownEvents: string[] = [], listenerPids: number[] = []; let allowListener = true;
    const logger: Logger = { debug() {}, info(event) { if (event.startsWith("shutdown_")) shutdownEvents.push(event); }, warn() {}, error(event) { shutdownEvents.push(event); } };
    const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: f.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_LOG_LEVEL: "error",
      REALTIME_DB_POOL_MAX: "4", REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LISTENER_RETRY_MAX_MS: "1000", WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false" }), port: 0 };
    const store = createAuthenticationStore(config, logger), service = createRealtimeServer(config, logger, { store,
      notificationListenerFactory: options => createNotificationListener({ ...options, random: () => 0, createClient(settings) {
        const client = createPostgresNotificationClient(settings);
        return { ...client, async connect() {
          if (!allowListener) throw new Error("Controlled isolated reconnect gate.");
          await client.connect(); const result = await client.query('SELECT pg_backend_pid() AS pid') as { rows: { pid: number }[] }; listenerPids.push(result.rows[0].pid);
        } };
      } }),
    });
    services.push(service); await service.listen(); await waitForChatCondition(() => service.notifications.listener.isListening(), "Actual owned PostgreSQL listener did not subscribe.");
    const address = service.httpServer.address(); assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`; assert.equal((await fetch(`${url}/ready`)).status, 200);
    return { service, store, port: address.port, url, listenerPids, shutdownEvents, allowListener(value: boolean) { allowListener = value; } };
  }
  type Runtime = Awaited<ReturnType<typeof start>>;
  async function close(runtime: Runtime) {
    await runtime.service.close();
    assert.equal(runtime.service.httpServer.listening, false); assert.equal(runtime.service.io.sockets.sockets.size, 0); assert.equal(runtime.service.io.engine.clientsCount, 0);
    assert(runtime.store.getPoolDiagnostics, "The actual authentication store must expose its pool cleanup diagnostics.");
    const pool = runtime.store.getPoolDiagnostics(); assert.equal(pool.total, 0); assert.equal(pool.idle, 0); assert.equal(pool.waiting, 0);
    const listener = runtime.service.notifications.listener.getDiagnostics(); assert.equal(listener.state, "stopped"); assert.equal(listener.connectionCount, 0); assert(!listener.retryTimerActive && !listener.probeTimerActive);
    const dispatcher = runtime.service.notifications.dispatcher.getDiagnostics(); assert.equal(dispatcher.pending, 0); assert.equal(dispatcher.active, 0); assert(!dispatcher.reconciling && !dispatcher.reconciliationNeeded);
    const roomState = runtime.service.rooms.getDiagnostics(); for (const key of ["sources", "subscriptions", "pending", "pendingSources", "active", "timerCount", "expiryEntries"] as const) assert.equal(roomState[key], 0);
    const typing = runtime.service.rooms.getTypingDiagnostics(); for (const key of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes"] as const) assert.equal(typing[key], 0);
    const occupancy = runtime.service.rooms.getOccupancyDiagnostics(); for (const key of ["rooms", "pending", "active", "graces", "subscriptions", "timerCount", "expiryEntries"] as const) assert.equal(occupancy[key], 0);
    const unread = runtime.service.notifications.unread.diagnostics(); assert.equal(unread.pending, 0); assert(!unread.timer && !unread.active && !unread.recovery);
    const alerts = runtime.service.notifications.group.diagnostics(); assert.equal(alerts.pending, 0); assert.equal(alerts.retained, 0); assert.equal(alerts.authorities, 0); assert(!alerts.timer && !alerts.dedupeTimer && !alerts.authorityTimer && !alerts.active);
    const observation = runtime.service.observability.getDiagnostics(); assert(observation.stopped && !observation.scheduled);
    assert(runtime.shutdownEvents.includes("shutdown_completed")); assert(!runtime.shutdownEvents.includes("shutdown_timeout") && !runtime.shutdownEvents.includes("forced_cleanup_failed"));
    assert.equal((await f.pool.query('SELECT 1 FROM pg_stat_activity WHERE pid=ANY($1::int[])', [runtime.listenerPids])).rowCount, 0);
    closedDiagnostics.push({ pool, listener, room: roomState, typing, occupancy, unread, alerts, observation });
  }
  async function connect(runtime: Runtime, person: ChatMemberFixture) {
    const ticket = createRealtimeTicket(); await f.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, person.sessionId]);
    const socket: SocketClient = io(runtime.url, { autoConnect: false, reconnection: false, timeout: 2_000, transports: ["websocket"], auth: { ticket: ticket.ticket }, extraHeaders: { Origin: origin } }); sockets.add(socket);
    const changed: RoomChangedEvent[] = [], access: RoomChangedEvent[] = [], unavailable: RoomUnavailableEvent[] = [], typing: RoomTypingChanged[] = [], occupancy: RoomOccupancySummary[] = [];
    socket.on("chat:room:changed", event => { assert(isRoomChangedEvent(event)); changed.push(event); });
    socket.on("chat:room:access-changed", event => { assert(isRoomChangedEvent(event)); access.push(event); });
    socket.on("chat:room:unavailable", event => { assert(isRoomUnavailableEvent(event)); unavailable.push(event); });
    socket.on("chat:room:typing-changed", event => { assert(isRoomTypingChanged(event)); typing.push(event); });
    socket.on("chat:room:occupancy", event => { assert(isRoomOccupancySummary(event)); occupancy.push(event); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Actual authenticated reliability peer did not connect.")), 3_000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish(), failed = (error: Error) => finish(error); socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    return { socket, changed, access, unavailable, typing, occupancy };
  }
  type Peer = Awaited<ReturnType<typeof connect>>;
  async function subscribe(peer: Peer, allowed: boolean): Promise<RoomSubscriptionInput> {
    const request = { roomId: room.id, subscriptionId: randomUUID() }, ack = await peer.socket.timeout(3_000).emitWithAck("chat:room:subscribe", request);
    if (!allowed) { assert.deepEqual(ack, { ok: false, code: "NOT_AVAILABLE" }); return request; }
    assert.deepEqual(ack, { ok: true, ...request });
    assert.deepEqual(await peer.socket.timeout(3_000).emitWithAck("chat:room:occupancy-visibility", { ...request, visible: true }), { ok: true, ...request, visible: true });
    await waitForChatCondition(() => peer.changed.some(event => event.subscriptionId === request.subscriptionId) && peer.typing.some(event => event.subscriptionId === request.subscriptionId), "Successful restart subscription did not publish current catch-up and typing authority.");
    return request;
  }
  async function peers(runtime: Runtime) {
    const ownerPeer = await connect(runtime, owner), mutedPeer = await connect(runtime, muted), otherTab = await connect(runtime, muted), bannedPeer = await connect(runtime, banned);
    const scopes = { owner: await subscribe(ownerPeer, true), muted: await subscribe(mutedPeer, true), other: await subscribe(otherTab, true), banned: await subscribe(bannedPeer, false) };
    assert.equal(mutedPeer.typing.at(-1)!.canPublish, false); assert.equal(otherTab.typing.at(-1)!.canPublish, false);
    await waitForChatCondition(() => ownerPeer.occupancy.at(-1)?.onlineCount === 2 && mutedPeer.occupancy.at(-1)?.onlineCount === 2,
      "Posting-muted devices must retain occupancy, deduplicated by account, while the banned account stays excluded.");
    return { owner: ownerPeer, muted: mutedPeer, other: otherTab, banned: bannedPeer, scopes };
  }

  const first = await start(), firstPeers = await peers(first), firstRead = await messages.open(actors.muted, { roomId: room.id });
  assert.equal(firstRead.room.canSend, false); assert(firstRead.page.items.some(message => message.id === retained.message.id));
  assert.deepEqual(await firstPeers.muted.socket.timeout(2_000).emitWithAck("chat:room:typing-start", { version: 1, ...firstPeers.scopes.muted }), { ok: false, code: "NOT_AVAILABLE" });
  await assert.rejects(() => messages.open(actors.banned, { roomId: room.id }), denied); await close(first);
  await waitForChatCondition(() => [firstPeers.owner, firstPeers.muted, firstPeers.other, firstPeers.banned].every(peer => !peer.socket.connected), "The first actual service did not close all authenticated peers.");
  await new Promise<void>((resolve, reject) => { reserved.once("error", reject); reserved.listen(first.port, "127.0.0.1", () => resolve()); });
  const second = await start(); assert.notEqual(second.port, first.port); await new Promise<void>((resolve, reject) => reserved!.close(error => error ? reject(error) : resolve()));
  const current = await peers(second); assert.deepEqual(await evidence(), originalEvidence);
  const read = await messages.open(actors.muted, { roomId: room.id }); assert.equal(read.room.canSend, false); assert(read.page.items.some(message => message.id === retained.message.id));
  const beforeDeadline = [current.muted.access.length, current.other.access.length];
  const oldExpiry = (await f.pool.query<{ deadline: string }>('UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval \'5 seconds\' WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "expiresAt"::text AS deadline', [room.id, muted.identityId])).rows[0].deadline;
  await waitForChatCondition(() => current.muted.access.length > beforeDeadline[0] && current.other.access.length > beforeDeadline[1], "Both actual devices did not observe the controlled finite deadline before its replacement.");
  const beforeRecovery = { access: [current.muted.access.length, current.other.access.length], typing: [current.muted.typing.length, current.other.typing.length] };
  const listenerPid = second.listenerPids.at(-1)!;
  assert.equal((await f.pool.query<{ owned: boolean }>("SELECT datname=current_database() AND usename=current_user AND application_name='tutorseekers-realtime-listener' AS owned FROM pg_stat_activity WHERE pid=$1", [listenerPid])).rows[0].owned, true);
  second.allowListener(false); assert.equal((await f.pool.query<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated', [listenerPid])).rows[0].terminated, true);
  await waitForChatCondition(() => !second.service.notifications.listener.isListening(), "The terminated actual listener did not withdraw readiness.");
  assert.equal((await fetch(`${second.url}/ready`)).status, 503); assert(current.muted.socket.connected && current.other.socket.connected && current.owner.socket.connected);
  await posting("extend", "indefinite"); second.allowListener(true);
  await waitForChatCondition(() => second.listenerPids.length >= 2 && second.service.notifications.listener.isListening(), "Actual PostgreSQL listener did not reconnect on a new backend.", 10_000);
  await waitForChatCondition(() => current.muted.access.length > beforeRecovery.access[0] && current.other.access.length > beforeRecovery.access[1]
    && current.muted.typing.length > beforeRecovery.typing[0] && current.other.typing.length > beforeRecovery.typing[1]
    && current.muted.typing.at(-1)?.canPublish === false && current.other.typing.at(-1)?.canPublish === false,
  "Reconnected service did not freshly revalidate current effective posting denial on both devices.");
  await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=$1::timestamptz AS expired', [oldExpiry])).rows[0].expired, "The old actual database expiry deadline did not pass.");
  assert.equal((await messages.open(actors.muted, { roomId: room.id })).room.postingMute?.expiresAt, null);
  assert(current.muted.typing.every(event => !event.canPublish) && current.other.typing.every(event => !event.canPublish), "An old callback or stale permission response restored publication under the replacement indefinite mute.");
  await assert.rejects(() => messages.send(actors.muted, { roomId: room.id, context: read.context, body: "A replacement mute remains authoritative.", clientMessageId: randomUUID() }), denied);
  await assert.rejects(() => messages.open(actors.banned, { roomId: room.id }), denied);
  assert.equal((await fetch(`${second.url}/ready`)).status, 200);
  await posting("revoke"); await waitForChatCondition(() => current.muted.typing.at(-1)?.canPublish === true && current.other.typing.at(-1)?.canPublish === true, "Authorised unmute did not revalidate both devices.");
  assert(!current.owner.typing.at(-1)!.displayNames.includes("Reliability Muted"), "Unmute must not synthesize fresh typing activity.");
  await posting("mute", "5_minutes"); await waitForChatCondition(() => current.muted.typing.at(-1)?.canPublish === false && current.other.typing.at(-1)?.canPublish === false, "A fresh finite mute did not reach both devices.");
  const deadline = (await f.pool.query<{ deadline: string }>('UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval \'1 second\' WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "expiresAt"::text AS deadline', [room.id, muted.identityId])).rows[0].deadline;
  await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=$1::timestamptz AS expired', [deadline])).rows[0].expired, "The real finite posting deadline did not expire.");
  await waitForChatCondition(() => current.muted.typing.at(-1)?.canPublish === true && current.other.typing.at(-1)?.canPublish === true, "Real expiry did not revalidate current posting authority on both devices.");
  assert.equal((await messages.open(actors.muted, { roomId: room.id })).room.canSend, true); assert(!current.owner.typing.at(-1)!.displayNames.includes("Reliability Muted"));
  await assert.rejects(() => messages.open(actors.banned, { roomId: room.id }), denied);
  const before = current.owner.changed.length; await messages.send(actors.muted, { roomId: room.id, context: read.context, body: "A genuine authorised contribution after real expiry.", clientMessageId: randomUUID() });
  await waitForChatCondition(() => current.owner.changed.length > before, "Incoming delivery did not survive the real listener reconnect.");
  assert.deepEqual(await current.muted.socket.timeout(2_000).emitWithAck("chat:room:typing-start", { version: 1, ...current.scopes.muted }), { ok: true });
  await waitForChatCondition(() => current.owner.typing.at(-1)?.displayNames.includes("Reliability Muted") === true, "Genuine new typing did not resume after authoritative expiry.");
  current.muted.socket.emit("chat:room:typing-stop", { version: 1, ...current.scopes.muted });
  await membership("reinstate"); await subscribe(current.banned, true); assert.equal((await messages.open(actors.banned, { roomId: room.id })).room.canSend, true);
  assert.equal((await evidence()).length, 6); assert(!JSON.stringify([...current.muted.typing, ...current.muted.changed, ...current.muted.access, ...current.muted.occupancy]).includes("Fictional protected"));
  await close(second); await waitForChatCondition(() => [current.owner, current.muted, current.other, current.banned].every(peer => !peer.socket.connected), "The restarted actual service did not release all authenticated peers.");
  console.log(JSON.stringify({ qualification: "TS-CHAT-015D actual realtime restart", serviceInstances: services.length, listenerReconnections: second.listenerPids.length - 1, successfulShutdowns: closedDiagnostics.length, shutdown: closedDiagnostics }));
});
