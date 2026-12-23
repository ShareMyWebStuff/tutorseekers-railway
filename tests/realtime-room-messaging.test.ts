import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomSubscriptionManager, roomSocketName } from "../realtime/src/messaging/room-manager";
import { createRoomModerationDeliveryTracker } from "../realtime/src/notifications/room-moderation-delivery";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";
import { isRoomChangedEvent, isRoomSubscriptionInput, isRoomSubscriptionAcknowledgement, isRoomUnavailableEvent } from "../shared/realtime";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events";
import { TestAuthenticationStore, connect, createClient, startHarness } from "./realtime-helpers";

const roomId = randomUUID(), otherRoom = randomUUID();
const input = (room = roomId) => ({ roomId: room, subscriptionId: randomUUID() });
const state = (overrides: Partial<RoomPermissionState> = {}): RoomPermissionState => ({ role: "tutor", fence: "1:1:1", sessionExpiresAt: Date.now() + 60_000, expiresAt: null, visibilityKey: "current-blocks", visibleSequence: "0", canSend: true, relatedUserIds: ["owner"], ...overrides });
async function until(check: () => boolean, message = "Room work did not settle.") { const deadline = Date.now() + 2_000; while (!check()) { assert(Date.now() < deadline, message); await delay(5); } }
function harness(t: TestContext, options: { lookupMany?: Parameters<typeof createRoomSubscriptionManager>[0]["lookupMany"]; lookup?: (roomId: string, userId: string, sessionId: string) => Promise<RoomPermissionState | null>; lease?: number } = {}) {
  let healthy = true;
  const states = new Map<string, RoomPermissionState | null>();
  const events: { socketId: string; name: string; payload: unknown }[] = [], joins: string[] = [], leaves: string[] = [];
  const manager = createRoomSubscriptionManager({ lookupMany: options.lookupMany, lookup: options.lookup ?? (async (_room, userId) => states.get(userId) ?? null), isHealthy: () => healthy,
    emit(socketId, name, payload) { events.push({ socketId, name, payload }); }, async join(socketId, room) { joins.push(`${socketId}:${room}`); }, async leave(socketId, room) { leaves.push(`${socketId}:${room}`); }, permissionLeaseMs: options.lease });
  t.after(() => manager.stop());
  const register = (socketId: string, userId = socketId, sessionId = userId) => { states.set(userId, state()); return manager.register({ socketId, userId, sessionId, role: "tutor", isCurrent: () => true }); };
  const subscribe = (socketId: string, value = input()) => new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(socketId, value, resolve));
  return { manager, states, events, joins, leaves, register, subscribe, healthy(value: boolean) { healthy = value; } };
}

test("ordinary batches stay bounded and a revoked session cannot publish a stale hint", async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const groups: string[][] = [];
  const h = harness(t, { lookupMany: async (room, inputs) => {
    assert.equal(room, roomId);
    assert(inputs.length <= 16);
    groups.push(inputs.map(i => i.userId));
    await held;
    return inputs.map(() => state({ visibleSequence: "1" }));
  } });
  for (let i=0;i<42;i++) {
    const id = String(i);
    h.register(id);
    assert((await h.subscribe(id)).ok);
    h.states.set(id, state({visibleSequence:"1"}));
  }
  h.events.length=0;
  h.manager.changed(roomId);
  await until(()=>groups.length>0);
  const revoked=groups[0][0];
  h.states.set(revoked,null);
  h.manager.invalidateUser(revoked);
  release();
  await until(()=>h.manager.getDiagnostics().active===0 && h.manager.getDiagnostics().pending===0);
  assert(groups.some(group=>group.length===16));
  const hints=h.events.filter(e=>e.name==="chat:room:changed").map(e=>e.socketId);
  assert(!hints.includes(revoked));
  assert.equal(hints.length,41);
  assert.equal(new Set(hints).size,41);
  h.manager.stop();
  assert.equal(h.manager.getDiagnostics().subscriptions,0);
  assert.equal(h.manager.getDiagnostics().timerCount,0);
});

test("room contracts reject identity, role, channel, context, oversized, inherited and unknown fields", () => {
  const request = input(); assert(isRoomSubscriptionInput(request));
  for (const value of [null, [], {}, { ...request, role: "admin" }, { ...request, userId: "other" }, { ...request, context: "x" }, { ...request, channel: "free-room" }, { ...request, roomId: "x".repeat(100_000) }, Object.create(request), { ...request, [Symbol("x")]: 1 }]) assert(!isRoomSubscriptionInput(value));
  assert(isRoomSubscriptionAcknowledgement({ ok: true, ...request }));
  assert(!isRoomSubscriptionAcknowledgement({ ok: true, ...request, generation: "1" }));
  assert(isRoomSubscriptionAcknowledgement({ ok: false, code: "NOT_AVAILABLE" }));
  const changed = { version: 1, ...request }; assert(isRoomChangedEvent(changed)); assert(!isRoomChangedEvent({ ...changed, body: "secret" }));
  assert(isRoomUnavailableEvent({ ...changed, reason: "access" })); assert(!isRoomUnavailableEvent({ ...changed, reason: "restricted", userId: "secret" }));
  for (const event of [{ type: "chat.room.message_created" as const, roomId, messageId: randomUUID() }, { type: "chat.room.access_changed" as const, roomId }, { type: "chat.room.account_changed" as const, userId: "account" }]) {
    const valid = createDatabaseRealtimeEvent(event);
    assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(valid)), { ok: true, event: valid });
    assert(!parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify({ ...valid, body: "secret" })).ok);
  }
});

test("only currently authenticated canonical read grants become server-selected subscriptions", async t => {
  const h = harness(t); h.register("member"); h.register("former"); h.states.set("former", null);
  assert.equal((await h.subscribe("member")).ok, true);
  assert.deepEqual(await h.subscribe("former"), { ok: false, code: "NOT_AVAILABLE" });
  assert.deepEqual(await h.subscribe("unauthenticated"), { ok: false, code: "NOT_AVAILABLE" });
  assert.equal(h.manager.getDiagnostics().subscriptions, 1); assert.equal(h.joins.length, 1);
  assert(roomSocketName(roomId).startsWith("chat-room:")); assert(!roomSocketName(roomId).includes(roomId));
  for (const event of h.events) assert(isRoomChangedEvent(event.payload) || isRoomUnavailableEvent(event.payload));
});

test("capacity is temporary and the same authenticated socket recovers lazily without retaining rejected sources", async t => {
  let lookups = 0;
  const manager = createRoomSubscriptionManager({ maxSources: 1, lookup: async () => { lookups++; return state(); }, isHealthy: () => true,
    emit() {}, async join() {}, async leave() {} });
  t.after(() => manager.stop());
  const identity = (socketId: string) => ({ socketId, userId: socketId, sessionId: socketId, role: "tutor" as const, isCurrent: () => true });
  const first = identity("first"), second = identity("second");
  const releaseFirst = manager.register(first), releaseSecond = manager.register(second);
  const request = input();
  const subscribe = (value = second) => new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(value.socketId, request, resolve, value));
  assert.deepEqual(await subscribe(), { ok: false, code: "UNAVAILABLE" });
  for (let index = 0; index < 50; index++) {
    const rejected = identity(`rejected-${index}`), release = manager.register(rejected);
    assert.deepEqual(await subscribe(rejected), { ok: false, code: "UNAVAILABLE" }); release();
  }
  assert.equal(lookups, 0);
  assert.equal(manager.getDiagnostics().sources, 1); assert.equal(manager.getDiagnostics().subscriptions, 0);
  assert.equal(manager.getDiagnostics().pending, 0); assert.equal(manager.getDiagnostics().timerCount, 0);
  releaseFirst();
  assert.deepEqual(await subscribe(), { ok: true, ...request });
  assert.equal(lookups, 1); assert.equal(manager.getDiagnostics().sources, 1);
  releaseSecond();
  assert.equal(manager.getDiagnostics().sources, 0); assert.equal(manager.getDiagnostics().subscriptions, 0);
  assert.equal(manager.getDiagnostics().expiryEntries, 0); assert.equal(manager.getDiagnostics().pendingSources, 0); assert.equal(manager.getDiagnostics().timerCount, 0);
});

test("a rejected capacity socket whose authentication expires cannot use lazy registration", async t => {
  let current = true, lookups = 0;
  const manager = createRoomSubscriptionManager({ maxSources: 1, lookup: async () => { lookups++; return state(); }, isHealthy: () => true,
    emit() {}, async join() {}, async leave() {} });
  t.after(() => manager.stop());
  const release = manager.register({ socketId: "first", userId: "first", sessionId: "first", role: "tutor", isCurrent: () => true });
  const second = { socketId: "second", userId: "second", sessionId: "second", role: "tutor" as const, isCurrent: () => current };
  manager.register(second); current = false; release();
  assert.deepEqual(await new Promise(resolve => manager.subscribe("second", input(), resolve, second)), { ok: false, code: "NOT_AVAILABLE" });
  assert.equal(lookups, 0); assert.equal(manager.getDiagnostics().sources, 0);
});

test("a successful initial view emits a catch-up hint even when its late acknowledgement is discarded", async t => {
  let release: ((value: RoomPermissionState) => void) | undefined;
  const h = harness(t, { lookup: () => new Promise<RoomPermissionState>(resolve => { release = resolve; }) });
  h.register("member"); const request = input();
  // The browser has retrieved100 and no longer accepts this late ACK. The
  // server's first snapshot already includes101, so no later watermark change
  // or new message may be required to trigger its independent catch-up hint.
  h.manager.subscribe("member", request, () => undefined); await until(() => !!release);
  release!(state({ visibleSequence: "101" }));
  await until(() => h.events.some(event => event.name === "chat:room:changed"));
  assert.deepEqual(h.events, [{ socketId: "member", name: "chat:room:changed", payload: { version: 1, ...request } }]);
});

test("an owner invalidation during the first lookup cannot grant its stale repeatable-read snapshot", async t => {
  let calls = 0, release: ((value: RoomPermissionState) => void) | undefined;
  const h = harness(t, { lookup: async () => ++calls === 1 ? new Promise<RoomPermissionState>(resolve => { release = resolve; }) : null });
  h.register("student"); const request = input(), answers: RoomSubscriptionAcknowledgement[] = [];
  h.manager.subscribe("student", request, (value: RoomSubscriptionAcknowledgement) => answers.push(value)); await until(() => !!release);
  // The initial snapshot has not yet disclosed its owner to the local index.
  h.manager.invalidateUser("owner"); release!(state({ relatedUserIds: ["owner"] }));
  await until(() => answers.length > 0);
  assert.deepEqual(answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.equal(calls, 2);
  assert.equal(h.joins.length, 0); assert(!h.events.some(event => event.name === "chat:room:changed"));
  assert.equal(h.manager.getDiagnostics().subscriptions, 0); assert.equal(h.manager.getDiagnostics().pendingSources, 0);
});

test("an owner invalidation during initial adapter join also rechecks before acknowledging or emitting", async t => {
  let calls = 0, release: (() => void) | undefined;
  const answers: RoomSubscriptionAcknowledgement[] = [], events: string[] = [];
  const manager = createRoomSubscriptionManager({ lookup: async () => ++calls === 1 ? state() : null, isHealthy: () => true,
    emit(_socket, event) { events.push(event); }, join: () => new Promise<void>(resolve => { release = resolve; }), async leave() {} });
  t.after(() => manager.stop()); manager.register({ socketId: "student", userId: "student", sessionId: "session", role: "tutor", isCurrent: () => true });
  manager.subscribe("student", input(), (value: RoomSubscriptionAcknowledgement) => answers.push(value)); await until(() => !!release);
  manager.invalidateUser("owner"); release!(); await until(() => answers.length > 0);
  assert.deepEqual(answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.equal(calls, 2);
  assert(!events.includes("chat:room:changed")); assert.equal(manager.getDiagnostics().subscriptions, 0);
});

test("socket churn removes obsolete pending sources while another authority lookup is held", async t => {
  let release: ((value: RoomPermissionState) => void) | undefined;
  const h = harness(t, { lookup: async (_room, userId) => userId === "held" ? new Promise<RoomPermissionState>(resolve => { release = resolve; }) : state() });
  h.register("held"); h.manager.subscribe("held", input(), () => undefined); await until(() => !!release);
  for (let index = 0; index < 200; index++) {
    const socketId = `ephemeral-${index}`, dispose = h.register(socketId, "same-account", "same-session");
    h.manager.subscribe(socketId, input(), () => undefined); dispose();
    assert.equal(h.manager.getDiagnostics().pendingSources, 0);
  }
  assert.equal(h.manager.getDiagnostics().sources, 1); assert.equal(h.manager.getDiagnostics().pending, 0);
  release!(state()); await until(() => h.manager.getDiagnostics().active === 0);
  assert.equal(h.manager.getDiagnostics().queries, 1); assert.equal(h.joins.length, 1);
});

test("three members and same-session tabs share bounded lookups and coalesce notification bursts", async t => {
  const h = harness(t); h.register("one"); h.register("two"); h.register("three"); h.register("same-account-tab", "one", "one");
  await Promise.all(["one", "two", "three", "same-account-tab"].map(socket => h.subscribe(socket)));
  h.events.length = 0;
  const before = h.manager.getDiagnostics().queries;
  for (const user of ["one", "two", "three"]) h.states.set(user, state({ visibleSequence: "9223372036854775806" }));
  for (let index = 0; index < 100; index++) h.manager.changed(roomId);
  await until(() => h.events.filter(event => event.name === "chat:room:changed").length === 4);
  assert.equal(h.manager.getDiagnostics().queries - before, 3, "same-account same-session tabs reuse their current authority lookup");
  assert.equal(h.manager.getDiagnostics().maximumActive <= 4, true);
  h.manager.changed(otherRoom); await delay(60); assert.equal(h.events.length, 4);
});

test("blocked-only activity produces no change hint while unrelated permitted recipients update", async t => {
  const h = harness(t); h.register("blocked"); h.register("unrelated"); await Promise.all([h.subscribe("blocked"), h.subscribe("unrelated")]);
  h.events.length = 0;
  h.states.set("unrelated", state({ visibleSequence: "2" }));
  h.manager.changed(roomId); await until(() => h.events.length === 1);
  assert.equal(h.events[0].socketId, "unrelated");
  h.states.set("blocked", state({ visibilityKey: "blocked-now", visibleSequence: "0" })); h.manager.invalidateUser("blocked");
  await until(() => h.events.some(event => event.socketId === "blocked" && event.name === "chat:room:access-changed"));
  await until(() => h.events.some(event => event.socketId === "blocked" && event.name === "chat:room:changed"));
  const hidden = h.events.filter(event => event.socketId === "blocked" && event.name === "chat:room:changed").length;
  h.states.set("unrelated", state({ visibleSequence: "3" })); h.manager.changed(roomId);
  await until(() => h.events.filter(event => event.socketId === "unrelated" && event.name === "chat:room:changed").length === 2);
  assert.equal(h.events.filter(event => event.socketId === "blocked" && event.name === "chat:room:changed").length, hidden);
});

test("membership epochs, owner eligibility and confirmed revocation terminate active views", async t => {
  const h = harness(t); h.register("epoch"); h.register("owner-dependent");
  await Promise.all([h.subscribe("epoch"), h.subscribe("owner-dependent")]);
  h.states.set("epoch", state({ fence: "2:50:1" })); h.manager.invalidateRoom(roomId);
  await until(() => h.events.some(event => event.socketId === "epoch" && isRoomUnavailableEvent(event.payload) && event.payload.reason === "access"));
  assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  h.states.set("owner-dependent", null); h.manager.invalidateUser("owner"); await until(() => h.manager.getDiagnostics().subscriptions === 0);
  const count = h.events.length; h.manager.changed(roomId); await delay(60); assert.equal(h.events.length, count);
});

test("room locking and moderator demotion preserve authorized read-only membership", async t => {
  const h = harness(t); h.register("member"); await h.subscribe("member");
  h.events.length = 0;
  h.states.set("member", state({ canSend: false })); h.manager.invalidateRoom(roomId);
  await until(() => h.events.some(event => event.name === "chat:room:changed"));
  assert.equal(h.manager.getDiagnostics().subscriptions, 1); assert(!h.events.some(event => event.name === "chat:room:unavailable"));
  h.states.set("member", state({ canSend: true })); h.manager.invalidateRoom(roomId);
  await until(() => h.events.filter(event => event.name === "chat:room:changed").length === 2);
});

test("listener recovery catches missed committed activity without requiring another message", async t => {
  const h = harness(t); h.register("member"); await h.subscribe("member");
  h.events.length = 0;
  h.healthy(false); h.manager.unavailable(); assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  h.states.set("member", state({ visibleSequence: "12" })); h.manager.changed(roomId); await delay(60);
  assert(!h.events.some(event => event.name === "chat:room:changed"));
  h.healthy(true); await h.manager.reconcile();
  await until(() => h.events.some(event => event.name === "chat:room:changed"));
  assert(h.events.some(event => isRoomUnavailableEvent(event.payload) && event.payload.reason === "temporary"));
});

test("one shared expiry schedule removes time-expired room authority without a new message", async t => {
  const expiry = Date.now() + 130;
  const h = harness(t, { lookup: async () => Date.now() < expiry ? state({ expiresAt: expiry }) : null, lease: 30 });
  h.register("member"); assert.equal((await h.subscribe("member")).ok, true);
  await until(() => h.manager.getDiagnostics().subscriptions === 0);
  assert.equal(h.manager.getDiagnostics().expiryEntries, 0);
  assert(h.events.some(event => isRoomUnavailableEvent(event.payload) && event.payload.reason === "access"));
});

test("expiry during an asynchronous adapter join cannot produce a success acknowledgement or activity hint", async t => {
  let release: (() => void) | undefined;
  const events: string[] = [], acknowledgements: RoomSubscriptionAcknowledgement[] = [];
  const expiry = Date.now() + 90;
  const manager = createRoomSubscriptionManager({ lookup: async () => state({ expiresAt: expiry }), isHealthy: () => true,
    emit(_socket, event) { events.push(event); }, join: () => new Promise<void>(resolve => { release = resolve; }), async leave() {} });
  t.after(() => manager.stop()); manager.register({ socketId: "member", userId: "member", sessionId: "session", role: "tutor", isCurrent: () => true });
  manager.subscribe("member", input(), (value: RoomSubscriptionAcknowledgement) => acknowledgements.push(value)); await until(() => !!release);
  await delay(Math.max(0, expiry - Date.now()) + 5); release!(); await until(() => acknowledgements.length > 0);
  assert.deepEqual(acknowledgements, [{ ok: false, code: "NOT_AVAILABLE" }]); assert(!events.includes("chat:room:changed")); assert.equal(manager.getDiagnostics().subscriptions, 0);
});

test("room switching fences a delayed subscription and stale unsubscribe cannot remove a newer view", async t => {
  let release: ((value: RoomPermissionState) => void) | undefined;
  const h = harness(t, { lookup: async room => room === roomId ? new Promise<RoomPermissionState>(resolve => { release = resolve; }) : state() });
  const dispose = h.register("member"), first = input(), second = input(otherRoom), acknowledgements: RoomSubscriptionAcknowledgement[] = [];
  h.manager.subscribe("member", first, (value: RoomSubscriptionAcknowledgement) => acknowledgements.push(value)); await until(() => !!release);
  assert.equal((await h.subscribe("member", second)).ok, true); release!(state()); await delay(60);
  assert(!acknowledgements.some(value => value.ok)); h.manager.unsubscribe("member", first);
  assert.equal(h.manager.getDiagnostics().subscriptions, 1); assert.deepEqual(h.joins, [`member:${otherRoom}`]);
  dispose(); assert.equal(h.manager.getDiagnostics().subscriptions, 0); assert.equal(h.manager.getDiagnostics().sources, 0); assert.equal(h.manager.getDiagnostics().expiryEntries, 0);
});

test("a burst arriving during an in-flight check retains the final pending lookup", async t => {
  let calls = 0, release: ((value: RoomPermissionState) => void) | undefined;
  const h = harness(t, { lookup: async () => { calls++; return calls === 2 ? new Promise<RoomPermissionState>(resolve => { release = resolve; }) : state({ visibleSequence: calls === 1 ? "0" : "2" }); } });
  h.register("member"); await h.subscribe("member"); h.events.length = 0; h.manager.changed(roomId); await until(() => !!release);
  for (let index = 0; index < 50; index++) h.manager.changed(roomId);
  release!(state({ visibleSequence: "1" }));
  await until(() => h.manager.getDiagnostics().active === 0 && h.manager.getDiagnostics().pending === 0);
  assert.equal(calls, 3); assert.equal(h.events.filter(event => event.name === "chat:room:changed").length, 2);
});

test("subscription floods are independently bounded without removing a valid original view", async t => {
  const h = harness(t); h.register("member"); const request = input(); assert.equal((await h.subscribe("member", request)).ok, true);
  const answers: RoomSubscriptionAcknowledgement[] = [];
  for (let index = 0; index < 50; index++) h.manager.subscribe("member", request, (value: RoomSubscriptionAcknowledgement) => answers.push(value));
  assert(answers.some(value => !value.ok && value.code === "RATE_LIMITED"));
  assert.equal(h.manager.getDiagnostics().subscriptions, 1);
});

test("real authenticated Socket.IO packets use server-controlled room names and current session cleanup", async t => {
  class Store extends TestAuthenticationStore { rooms = { lookup: async () => state() }; }
  const store = new Store(), { service, url } = await startHarness(t, { store });
  const client = createClient(t, url); await connect(client);
  const request = input();
  const ack = await client.timeout(2_000).emitWithAck("chat:room:subscribe", request); assert.deepEqual(ack, { ok: true, ...request });
  const socket = [...service.io.sockets.sockets.values()][0]; assert(socket.rooms.has(roomSocketName(roomId)));
  const invalid = await client.timeout(2_000).emitWithAck("chat:room:subscribe", { ...request, role: "admin" } as typeof request); assert.deepEqual(invalid, { ok: false, code: "INVALID_INPUT" });
  client.emit("chat:room:unsubscribe", request); await until(() => service.rooms.getDiagnostics().subscriptions === 0);
  assert(!socket.rooms.has(roomSocketName(roomId)));
  await client.timeout(2_000).emitWithAck("chat:room:subscribe", input()); store.sessions.delete("trusted-session");
  await service.connections.revalidateSession("trusted-session"); await until(() => !client.connected);
  assert.equal(service.rooms.getDiagnostics().sources, 0); assert.equal(service.rooms.getDiagnostics().subscriptions, 0);
});

test("content recovery yields, preserves admission work and fences a disconnected later viewer", async t => {
  const h = harness(t), releases = Array.from({ length: 120 }, (_, i) => h.register(`viewer-${i}`));
  await Promise.all(releases.map((_, i) => h.subscribe(`viewer-${i}`)));
  h.events.length = 0;
  const before = h.manager.getDiagnostics(), typing = h.manager.getTypingDiagnostics();
  const recovery = h.manager.contentRecovery();
  assert.equal(h.events.length, 50, "Recovery must yield before the later viewers.");
  releases[119]();
  for (let i = 0; i < 100; i++) h.manager.contentRecovery();
  await recovery;
  assert(h.events.some(event => event.socketId === "viewer-0"));
  assert(h.events.some(event => event.socketId === "viewer-60"));
  assert(h.events.some(event => event.socketId === "viewer-118"));
  assert(!h.events.some(event => event.socketId === "viewer-119"));
  assert(h.events.every(event => event.name === "chat:room:access-changed"));
  assert(h.events.length <= 239, "Repeated requests must coalesce into one follow-up pass.");
  assert.equal(h.manager.getDiagnostics().queries, before.queries);
  assert.equal(h.manager.getDiagnostics().subscriptions, 119);
  assert.equal(h.manager.getTypingDiagnostics().abandonedPublicationPasses, typing.abandonedPublicationPasses);
});

test("shutdown awaits yielded content recovery and emits no remaining targets", async t => {
  const h = harness(t); for (let i = 0; i < 120; i++) h.register(`viewer-${i}`);
  await Promise.all(Array.from({ length: 120 }, (_, i) => h.subscribe(`viewer-${i}`)));
  h.events.length = 0;
  const recovery = h.manager.contentRecovery(); assert.equal(h.events.length, 50);
  await h.manager.stop(); await recovery;
  assert.equal(h.events.length, 50);
  const after = h.manager.getDiagnostics();
  assert.equal(after.sources, 0); assert.equal(after.subscriptions, 0); assert.equal(after.pending, 0); assert.equal(after.timerCount, 0); assert.equal(after.expiryEntries, 0);
});

test("moderation routes exact sessions without scanning an owner's unrelated dependent viewers", async t => {
  let identityReads = 0;
  const events: { socketId: string; name: string; payload: unknown }[] = [];
  const manager = createRoomSubscriptionManager({ lookup: async () => state(), isHealthy: () => true,
    emit(socketId, name, payload) { events.push({ socketId, name, payload }); }, async join() {}, async leave() {} });
  t.after(() => manager.stop());
  const requests = Array.from({ length: 251 }, () => input());
  for (let n = 0; n < requests.length; n++) {
    const id = n === 0 ? "owner" : `viewer-${n}`;
    manager.register({ socketId: id, get userId() { identityReads++; return id; }, sessionId: id, role: "tutor", isCurrent: () => true });
  }
  await Promise.all(requests.map((request, n) => new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(n === 0 ? "owner" : `viewer-${n}`, request, resolve))));
  events.length = 0; identityReads = 0;
  const target = { userId: "owner", role: "tutor" as const, sessionIds: ["owner", "owner"], roomId, messageId: randomUUID(), revision: "1", removed: true, own: true, fence: "1:1:1", expiresAt: Date.now() + 30000, ownerUserId: "owner" };
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  t.after(() => tracker.clear()); const delivery = tracker.createJob()!.context("1");
  manager.moderated(target, delivery);
  assert.deepEqual(events, [{ socketId: "owner", name: "chat:room-message-moderated", payload: { version: 1, ...requests[0], messageId: target.messageId, revision: "1", removed: true } }]);
  assert(identityReads < 10, "Targeted content delivery scanned unrelated owner dependencies.");
  manager.moderated({ ...target, fence: "old-admission" }, delivery);
  manager.moderated({ ...target, sessionIds: ["viewer-1"] }, delivery);
  assert.equal(events.length, 1);
});

test("an expired device cannot receive moderation or suppress another valid session for its account", async t => {
  let now = 1000;
  const events: string[] = [];
  const manager = createRoomSubscriptionManager({ now: () => now, lookup: async (_room, _user, session) => state({ sessionExpiresAt: session === "short" ? 1100 : 10000 }),
    isHealthy: () => true, emit(socketId, name) { if (name === "chat:room-message-moderated") events.push(socketId); }, async join() {}, async leave() {} });
  t.after(() => manager.stop());
  for (const session of ["short", "long"]) manager.register({ socketId: session, userId: "account", sessionId: session, role: "tutor", isCurrent: () => true });
  await Promise.all(["short", "long"].map(session => new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(session, input(), resolve))));
  now = 1200;
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  t.after(() => tracker.clear());
  manager.moderated({ userId: "account", role: "tutor", sessionIds: ["short", "long"], roomId, messageId: randomUUID(), revision: "1", removed: true, own: false, fence: "1:1:1", expiresAt: 5000, ownerUserId: null }, tracker.createJob()!.context("1"));
  assert.deepEqual(events, ["long"]);
});
