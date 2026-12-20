import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import { createEventDispatcher } from "../realtime/src/notifications/dispatcher";
import { createRoomUnreadInvalidator } from "../realtime/src/notifications/room-unread";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events";
import { isRoomTypingChanged, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime/room-events";

const roomId = "10000000-0000-4000-8000-000000000001";
const otherRoomId = "10000000-0000-4000-8000-000000000002";
const flush = async () => { for (let index = 0; index < 100; index++) await Promise.resolve(); };
const state = (overrides: Partial<RoomPermissionState> = {}): RoomPermissionState => ({ role: "student", fence: "same-admission",
  sessionExpiresAt: Date.now() + 600_000, expiresAt: null, visibilityKey: "unchanged", visibleSequence: "0", canSend: true,
  postingMute: { muted: false, expiresAt: null, serverNow: new Date(Date.now()).toISOString() }, relatedUserIds: [], ...overrides });

function harness(t: TestContext, options: { lookup?: (room: string, user: string) => Promise<RoomPermissionState | null> } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const states = new Map<string, RoomPermissionState>(), events: { socket: string; name: string; payload: unknown }[] = [];
  const leaves: string[] = [], peers = new Map<string, { roomId: string; subscriptionId: string; userId: string; sessionId: string }>();
  const manager = createRoomSubscriptionManager({ isHealthy: () => true,
    lookup: options.lookup ?? (async (_room, user) => states.get(user) ?? state()),
    async occupancyLookup(_room, candidates) { return {
      members: [...new Set(candidates.map(value => value.userId))].map(userId => ({ userId, shareRoomPresence: true, shareRoomTyping: true, displayName: userId === "target" ? "Target" : "Peer", roomRole: "member" as const })),
      grants: candidates.map(candidate => ({ ...candidate, sessionExpiresAt: Date.now() + 600_000, canSend: states.get(candidate.userId)?.canSend ?? true })),
      blockedPairs: [], expiresAt: null,
    }; },
    async join() {}, async leave(socket) { leaves.push(socket); },
    emit(socket, name, payload) { events.push({ socket, name, payload }); },
  });
  t.after(() => manager.stop());
  const advance = async (duration: number) => { t.mock.timers.tick(duration); await flush(); };
  const add = async (socket: string, userId = socket, room = roomId) => {
    const request = { roomId: room, subscriptionId: randomUUID(), userId, sessionId: socket };
    peers.set(socket, request);
    manager.register({ socketId: socket, userId, sessionId: socket, role: "student", isCurrent: () => true });
    let ack: RoomSubscriptionAcknowledgement | undefined;
    manager.subscribe(socket, { roomId: room, subscriptionId: request.subscriptionId }, (value: RoomSubscriptionAcknowledgement) => { ack = value; });
    await advance(40); assert(ack?.ok);
    manager.visibility(socket, { roomId: room, subscriptionId: request.subscriptionId, visible: true });
    await advance(40);
    return request;
  };
  const start = (socket: string) => {
    const peer = peers.get(socket)!; let ack: RoomTypingAcknowledgement | undefined;
    manager.typingStart(socket, { version: 1, roomId: peer.roomId, subscriptionId: peer.subscriptionId }, (value: RoomTypingAcknowledgement) => { ack = value; });
    return ack;
  };
  const lastTyping = (socket: string) => events.filter(event => event.socket === socket && event.name === "chat:room:typing-changed").at(-1)?.payload as RoomTypingChanged | undefined;
  return { manager, states, events, leaves, advance, add, start, lastTyping };
}

test("posting invalidation is a strict minimal internal event, independent of unread authority", async () => {
  const event = createDatabaseRealtimeEvent({ type: "chat.room.posting_changed", roomId, userId: "affected" });
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(event)), { ok: true, event });
  for (const bad of [{ ...event, roomId: "invalid" }, { ...event, userId: "" }, { ...event, userId: null }, { ...event, expiresAt: null },
    { ...event, authority: "platform_admin" }, { ...event, reason: "protected" }, { ...event, identityId: randomUUID() }, { ...event, version: 2 }]) {
    assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(bad)).ok, false);
  }
  let queries = 0; const emitted: unknown[] = [];
  const unread = createRoomUnreadInvalidator({ connectedUsers: () => ["affected", "peer"], recipients: async () => { queries++; return []; },
    emit(userId, reset) { emitted.push({ userId, reset }); }, onError() { assert.fail("Unexpected query"); } });
  unread.receive(event); await flush();
  assert.equal(queries, 0); assert.deepEqual(emitted, []); assert.equal(unread.diagnostics().pending, 0);
  await unread.stop();
});

test("posting event coalescing keeps distinct rooms and targets separate in the bounded dispatcher", async () => {
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const handled: string[] = [];
  const dispatcher = createEventDispatcher({ concurrency: 1, queueMax: 4, logger: { debug() {}, info() {}, warn() {}, error() {} }, reconcile: async () => {},
    handlers: { "session.revoked": async () => {}, "user.access_changed": async () => {},
      "chat.room.posting_changed": async event => { handled.push(`${event.roomId}:${event.userId}`); if (handled.length === 1) await held; } } });
  try {
    const send = (room: string, userId: string) => dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "chat.room.posting_changed", roomId: room, userId }));
    assert(send(roomId, "target")); await flush();
    for (let index = 0; index < 100; index++) assert(send(roomId, "target"));
    assert(send(roomId, "peer")); assert(send(otherRoomId, "target"));
    assert.equal(dispatcher.getDiagnostics().pending, 3);
    release(); await flush();
    assert.deepEqual(handled, [`${roomId}:target`, `${roomId}:target`, `${roomId}:peer`, `${otherRoomId}:target`]);
    assert.equal(dispatcher.getDiagnostics().pending, 0); assert.equal(dispatcher.getDiagnostics().handlerFailures, 0);
  } finally { release(); await dispatcher.stop(); }
});

test("committed posting withdrawal reaches every target tab while preserving occupancy, reading and peer typing", async t => {
  const h = harness(t);
  await h.add("target-tab-a", "target"); await h.add("target-tab-b", "target"); await h.add("peer"); await h.add("other-room", "target", otherRoomId);
  assert(h.start("target-tab-a")?.ok); assert(h.start("peer")?.ok); await h.advance(80);
  assert(h.lastTyping("peer")?.displayNames.includes("Target"));
  h.events.length = 0;
  h.states.set("target", state({ canSend: false, postingMute: { muted: true, expiresAt: null, serverNow: new Date(Date.now()).toISOString() } }));
  h.manager.invalidatePosting(roomId, "target");
  assert.deepEqual(h.events.filter(event => event.name === "chat:room:access-changed").map(event => event.socket), ["target-tab-a", "target-tab-b"]);
  assert.equal(h.start("target-tab-a")?.ok, false); assert.equal(h.start("target-tab-b")?.ok, false);
  await h.advance(40); await h.advance(80);
  assert.equal(h.manager.getDiagnostics().subscriptions, 4); assert.deepEqual(h.leaves, []);
  assert(!h.events.some(event => event.name === "chat:room:occupancy-unavailable" || event.name === "chat:room:unavailable"));
  assert(!h.events.some(event => event.socket === "other-room" && event.name === "chat:room:access-changed"));
  const own = h.lastTyping("target-tab-a")!; assert(isRoomTypingChanged(own)); assert.equal(own.canPublish, false); assert(own.displayNames.includes("Peer"));
  assert(!h.lastTyping("peer")?.displayNames.includes("Target"));
  const queries = h.manager.getDiagnostics().queries;
  for (let index = 0; index < 100; index++) assert.equal(h.start("target-tab-a")?.ok, false);
  assert.equal(h.manager.getDiagnostics().queries, queries, "Typing transitions must not perform a policy/database lookup.");
  assert.equal(h.manager.getTypingDiagnostics().databaseOperations, 0);
});

test("a delayed pre-mute policy response cannot restore a withdrawn positive send fact", async t => {
  let held = false, release: ((value: RoomPermissionState) => void) | undefined, muted = false;
  const h = harness(t, { lookup: async () => {
    if (held) { held = false; return new Promise<RoomPermissionState>(resolve => { release = resolve; }); }
    return state({ canSend: !muted, postingMute: { muted, expiresAt: null, serverNow: new Date(Date.now()).toISOString() } });
  } });
  await h.add("target"); await h.add("peer");
  held = true; h.manager.changed(roomId); await h.advance(40); assert(release);
  muted = true; h.manager.invalidatePosting(roomId, "target");
  release(state()); await flush(); await h.advance(40); await h.advance(80);
  assert.equal(h.start("target")?.ok, false); assert.equal(h.manager.getDiagnostics().subscriptions, 2); assert.deepEqual(h.leaves, []);
  assert.equal(h.lastTyping("target")?.canPublish, false);
});

test("database-derived expiry uses the existing heap and rechecks authority instead of trusting the local wall clock", async t => {
  let muted = true, calls = 0;
  const h = harness(t, { lookup: async () => {
    calls++;
    return state({ canSend: !muted, postingMute: { muted, expiresAt: muted ? "2000-01-01T00:00:00.400Z" : null, serverNow: "2000-01-01T00:00:00.000Z" } });
  } });
  await h.add("target"); const before = calls;
  assert.equal(h.start("target")?.ok, false);
  await h.advance(350); await h.advance(40); await h.advance(40);
  assert(calls > before, "The 400ms database duration schedules a check despite a completely different local epoch.");
  assert.equal(h.start("target")?.ok, false, "Passing the displayed expiry never grants posting without current server authority.");
  muted = false; h.manager.changed(roomId); await h.advance(40); await h.advance(40);
  assert.equal(h.start("target")?.ok, true);
  assert(h.manager.getDiagnostics().timerCount <= 2); assert.equal(h.manager.getDiagnostics().expiryEntries, 1);
});

test("an old expiry cannot undo a replacement mute, and expiry cannot override another posting restriction", async t => {
  let remaining = 250, locked = false;
  const h = harness(t, { lookup: async () => state({ canSend: remaining === 0 && !locked,
    postingMute: { muted: remaining > 0, expiresAt: remaining ? new Date(Date.now() + remaining).toISOString() : null, serverNow: new Date(Date.now()).toISOString() } }) });
  await h.add("target");
  remaining = 2_000; h.manager.invalidatePosting(roomId, "target"); await h.advance(40); await h.advance(40);
  const before = h.manager.getDiagnostics().queries;
  await h.advance(300);
  assert.equal(h.manager.getDiagnostics().queries, before); assert.equal(h.start("target")?.ok, false);
  remaining = 0; locked = true; await h.advance(2_000); await h.advance(40); await h.advance(40);
  assert.equal(h.start("target")?.ok, false, "A current room posting restriction survives mute expiry.");
  assert.equal(h.manager.getDiagnostics().subscriptions, 1); assert.deepEqual(h.leaves, []);
});

test("posting refresh, expiry and shutdown retain no timers, queues, typing resources or subscriptions", async t => {
  const h = harness(t);
  await h.add("target"); await h.add("peer");
  h.manager.invalidatePosting(roomId, "target"); h.manager.invalidatePosting(roomId, "target"); await h.advance(40);
  await h.manager.stop(); await flush();
  for (const key of ["sources", "subscriptions", "pending", "pendingSources", "timerCount", "expiryEntries"] as const) assert.equal(h.manager.getDiagnostics()[key], 0);
  for (const key of ["sources", "rooms", "expiryEntries", "pending", "active", "timerCount", "immediateCount", "accountViews", "accounts", "accountIndexes", "roomWorkIndexes"] as const) assert.equal(h.manager.getTypingDiagnostics()[key], 0);
  for (const key of ["rooms", "pending", "active", "graces", "subscriptions", "timerCount", "expiryEntries"] as const) assert.equal(h.manager.getOccupancyDiagnostics()[key], 0);
});
