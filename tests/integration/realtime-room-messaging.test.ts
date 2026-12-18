import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../../realtime/src/server";
import { loadRealtimeConfig } from "../../realtime/src/config";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket";
import type { ClientToServerEvents, ServerToClientEvents, RoomChangedEvent, RoomUnavailableEvent } from "../../shared/realtime";
import { isRoomChangedEvent, isRoomUnavailableEvent } from "../../shared/realtime";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers";
import { cleanupBrowserFixture } from "../browser/browser-test-cleanup";

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;
const origin = "http://localhost:3000", secret = "chat009-real-socket-postgres-test-secret-32";

test("real PostgreSQL and authenticated Socket.IO enforce active room views, current policies and listener recovery", { timeout: 120_000 }, async t => {
  const fixture = await chatFixture(undefined, { maxConnections: 6 }), sockets = new Set<Client>();
  let service: ReturnType<typeof createRealtimeServer> | undefined;
  t.after(() => cleanupBrowserFixture([
    { name: "room-sockets", run: async () => { for (const socket of sockets) { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); } } },
    { name: "room-realtime-service", run: async () => { await service?.close(); service = undefined; } },
    { name: "room-postgres-fixture", run: fixture.close },
  ]));
  const { pool } = fixture, core = createChatRoomRepository(pool), messages = createRoomMessageRepository(pool, { secret });
  const owner = await seedChatMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(pool), guardian = await seedChatMember(pool, { role: "parent_guardian" }), outsider = await seedChatMember(pool);
  const o = await chatActorFor(owner), s = await chatActorFor(student), g = await chatActorFor(guardian), x = await chatActorFor(outsider);
  const shared = await core.createTutorRoom(o, { name: "Fictional real socket room", status: "active", visibility: "public" });
  const isolated = await core.createTutorRoom(o, { name: "Fictional isolated socket room", status: "active", visibility: "public" });
  await core.joinRoom(s, { roomId: shared.id }); await core.joinRoom(g, { roomId: shared.id }); await core.joinRoom(x, { roomId: isolated.id });
  service = createRealtimeServer({ ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: fixture.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_LOG_LEVEL: "error", REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false" }), port: 0 });
  await service.listen(); const runtime = service;
  await waitForChatCondition(() => runtime.notifications.listener.isListening(), "Owned PostgreSQL listener did not subscribe.");
  const address = runtime.httpServer.address(); assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const connect = async (member: typeof owner) => {
    const ticket = createRealtimeTicket(); await pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Client = io(url, { autoConnect: false, reconnection: false, timeout: 2_000, transports: ["websocket"], auth: { ticket: ticket.ticket }, extraHeaders: { Origin: origin } }); sockets.add(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Owned authenticated socket connection timed out.")), 3_000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish(), failed = (error: Error) => finish(error);
      socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    return socket;
  };
  const record = (socket: Client) => {
    const changed: RoomChangedEvent[] = [], access: RoomChangedEvent[] = [], unavailable: RoomUnavailableEvent[] = [];
    socket.on("chat:room:changed", value => { assert(isRoomChangedEvent(value)); changed.push(value); });
    socket.on("chat:room:access-changed", value => { assert(isRoomChangedEvent(value)); access.push(value); });
    socket.on("chat:room:unavailable", value => { assert(isRoomUnavailableEvent(value)); unavailable.push(value); });
    return { socket, changed, access, unavailable };
  };
  const ownerView = record(await connect(owner)), studentView = record(await connect(student)), studentTab = record(await connect(student)), guardianView = record(await connect(guardian)), isolatedView = record(await connect(outsider));
  const subscribe = async (view: ReturnType<typeof record>, roomId = shared.id) => {
    const request = { roomId, subscriptionId: randomUUID() };
    const ack = await view.socket.timeout(3_000).emitWithAck("chat:room:subscribe", request);
    assert.deepEqual(ack, { ok: true, ...request });
    await waitForChatCondition(() => view.changed.some(event => event.roomId === request.roomId && event.subscriptionId === request.subscriptionId), "Successful subscription did not independently signal initial catch-up.");
    return request;
  };
  await Promise.all([ownerView, studentView, studentTab, guardianView].map(view => subscribe(view))); await subscribe(isolatedView, isolated.id);
  const settled = () => waitForChatCondition(() => runtime.rooms.getDiagnostics().pending === 0 && runtime.rooms.getDiagnostics().active === 0, "Current room permission work did not settle.");
  await settled();
  const member = async (roomId: string, identityId: string) => (await pool.query<{ membershipGeneration: string; version: string }>('SELECT "membershipGeneration"::text,version::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [roomId, identityId])).rows[0];
  const send = async (actor: typeof o, roomId: string, body: string, key = randomUUID()) => { const opened = await messages.openShell(actor, { roomId }); return messages.send(actor, { roomId, context: opened.context, body, clientMessageId: key }); };

  await t.test("real commits reach three members and same-account tabs, with room isolation and idempotent retry", async () => {
    const views = [ownerView, studentView, studentTab, guardianView], before = views.map(view => view.changed.length), outside = isolatedView.changed.length;
    const opened = await messages.openShell(s, { roomId: shared.id }), key = randomUUID();
    const saved = await messages.send(s, { roomId: shared.id, context: opened.context, body: "Fictional committed room message", clientMessageId: key }); assert(!saved.idempotent);
    await waitForChatCondition(() => views.every((view, index) => view.changed.length > before[index]), "A committed message did not reach every current local view."); await settled();
    assert.equal(isolatedView.changed.length, outside);
    const counts = views.map(view => view.changed.length);
    const retry = await messages.send(s, { roomId: shared.id, context: opened.context, body: "Fictional committed room message", clientMessageId: key }); assert(retry.idempotent); assert.equal(retry.message.id, saved.message.id);
    await delay(90); await settled(); assert.deepEqual(views.map(view => view.changed.length), counts);
    for (const view of views) for (const event of view.changed) assert.deepEqual(Object.keys(event).sort(), ["roomId", "subscriptionId", "version"]);
    const rejected = await isolatedView.socket.timeout(3_000).emitWithAck("chat:room:subscribe", { roomId: shared.id, subscriptionId: randomUUID() }); assert.deepEqual(rejected, { ok: false, code: "NOT_AVAILABLE" }); await subscribe(isolatedView, isolated.id);
  });

  await t.test("blocked-only author activity is suppressed while unrelated members receive the committed signal", async () => {
    const affected = [studentView, studentTab, guardianView], beforeBlock = affected.map(view => view.changed.length);
    const privateMessaging = createMessagingRepository(pool); await privateMessaging.blockUser(s, guardian.userId);
    await waitForChatCondition(() => studentView.access.length > 0 && guardianView.access.length > 0, "A room-only block did not invalidate both affected active accounts."); await settled();
    // Server queue completion means emitted, not received. Establish the
    // required forced post-block catch-up barrier before testing a later send.
    await waitForChatCondition(() => affected.every((view, index) => view.changed.length > beforeBlock[index]), "Post-block catch-up hints did not reach every affected room view.");
    const hidden = [studentView.changed.length, studentTab.changed.length], permitted = ownerView.changed.length;
    await send(g, shared.id, "Fictional blocked author activity");
    await waitForChatCondition(() => ownerView.changed.length > permitted, "Unrelated permitted member did not receive an update."); await settled();
    assert.deepEqual([studentView.changed.length, studentTab.changed.length], hidden);
    await privateMessaging.unblockUser(s, guardian.userId); await settled();
  });

  await t.test("locking and moderator demotion keep live read authority while current sending becomes read only", async () => {
    const moderation = await core.createTutorRoom(o, { name: "Continuous admission moderation room", status: "active", visibility: "public", postingMode: "moderators_only" });
    await core.joinRoom(s, { roomId: moderation.id }); const current = await member(moderation.id, student.identityId);
    await core.changeMembership(o, { roomId: moderation.id, userId: student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" });
    const view = record(await connect(student)); await subscribe(view, moderation.id); const shell = await messages.openShell(s, { roomId: moderation.id });
    const promoted = await member(moderation.id, student.identityId); await core.changeMembership(o, { roomId: moderation.id, userId: student.userId, expectedGeneration: promoted.membershipGeneration, expectedVersion: promoted.version, membershipRole: "member" });
    await waitForChatCondition(() => view.access.length > 0, "Demotion did not revalidate the active room policy."); await settled();
    assert.equal(view.unavailable.filter(event => event.reason === "access").length, 0);
    assert.equal((await messages.read(s, { roomId: moderation.id, context: shell.context })).room.canSend, false);
    const version = (await pool.query<{ version: string }>('SELECT version::text FROM chat_room WHERE id=$1', [shared.id])).rows[0].version;
    const locked = await core.changeRoomStatus(o, { roomId: shared.id, expectedVersion: version, status: "locked" }); await settled();
    assert.equal(studentView.unavailable.filter(event => event.reason === "access").length, 0);
    assert.equal((await messages.open(s, { roomId: shared.id })).room.canSend, false);
    await core.changeRoomStatus(o, { roomId: shared.id, expectedVersion: locked.version, status: "active" }); await settled();
    view.socket.close(); await waitForChatCondition(() => !view.socket.connected, "Closed view did not disconnect.");
  });

  await t.test("the existing PostgreSQL listener catches up a missed commit after recovery without a new message", async () => {
    await runtime.notifications.listener.stop(); await settled();
    await studentView.socket.timeout(2_000).emitWithAck("system:ping");
    const before = studentView.changed.length;
    await send(o, shared.id, "Fictional message committed during listener interruption"); await delay(80); assert.equal(studentView.changed.length, before);
    runtime.notifications.listener.start(); await waitForChatCondition(() => runtime.notifications.listener.isListening(), "Existing listener did not restore LISTEN.");
    await waitForChatCondition(() => studentView.changed.length > before, "Listener recovery did not resynchronize the active view.");
    assert(studentView.socket.connected); await settled();
  });

  await t.test("voluntary departure revokes both tabs and a fresh rejoin cannot reuse the original history context", async () => {
    const original = await messages.openShell(s, { roomId: shared.id }), current = await member(shared.id, student.identityId);
    const left = await core.leaveRoom(s, { roomId: shared.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version });
    await waitForChatCondition(() => [studentView, studentTab].every(view => view.unavailable.some(event => event.reason === "access")), "Departure did not revoke every active tab."); await settled();
    const before = studentView.changed.length; await send(o, shared.id, "Fictional message after departure"); await settled(); assert.equal(studentView.changed.length, before);
    await core.joinRoom(s, { roomId: shared.id, expectedGeneration: left.membershipGeneration }); await assert.rejects(messages.read(s, { roomId: shared.id, context: original.context }));
    const fresh = await messages.open(s, { roomId: shared.id }); assert.equal(fresh.page.items.length, 0); await subscribe(studentView); await subscribe(studentTab);
  });

  await t.test("room expiry revokes a quiet view without any subsequent message", async () => {
    const expiring = await core.createTutorRoom(o, { name: "Fictional quiet expiring room", status: "active", visibility: "public", expiresAt: new Date(Date.now() + 1_500).toISOString() });
    await core.joinRoom(s, { roomId: expiring.id }); const view = record(await connect(student)); await subscribe(view, expiring.id);
    await waitForChatCondition(() => view.unavailable.some(event => event.reason === "access"), "Quiet room expiry did not revoke the active view.");
    view.socket.close(); await settled();
  });

  await t.test("a revoked real session removes its view while other authenticated tabs remain operational", async () => {
    await pool.query('DELETE FROM "session" WHERE id=$1', [guardian.sessionId]); await waitForChatCondition(() => !guardianView.socket.connected, "Revoked session retained its socket.");
    assert(studentView.socket.connected && ownerView.socket.connected);
    assert.equal((await ownerView.socket.timeout(2_000).emitWithAck("system:ping")).success, true);
  });

  await t.test("owner verification revocation reaches every relevant local room without disclosing body metadata", async () => {
    const views = [ownerView, studentView, studentTab, isolatedView], before = views.map(view => view.unavailable.length);
    await pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [owner.userId]);
    await waitForChatCondition(() => views.every((view, index) => view.unavailable.slice(before[index]).some(event => event.reason === "access")), "Owner eligibility loss did not revoke all relevant room views.");
    await settled(); assert.equal(runtime.rooms.getDiagnostics().subscriptions, 0);
  });
});
