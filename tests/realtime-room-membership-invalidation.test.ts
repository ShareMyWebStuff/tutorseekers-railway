import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRoomUnreadInvalidator } from "../realtime/src/notifications/room-unread";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";

const roomId = randomUUID();
const state = (): RoomPermissionState => ({ role: "parent_guardian", fence: "original-admission", sessionExpiresAt: Date.now() + 60_000,
  expiresAt: null, visibilityKey: "unblocked", visibleSequence: "0", canSend: true, relatedUserIds: ["owner"] });
const turn = async () => { for (let index = 0; index < 15; index++) await Promise.resolve(); };

test("membership invalidation is an exact internal contract and cannot expose fields in the browser event", async () => {
  const event = createDatabaseRealtimeEvent({ type: "chat.room.membership_changed", roomId, userId: "affected" });
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(event)), { ok: true, event });
  for (const bad of [{ ...event, roomId: "invalid" }, { ...event, userId: null }, { ...event, userId: "" }, { ...event, count: "4" }, { ...event, membershipGeneration: "2" }, { ...event, identityId: randomUUID() }]) {
    assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(bad)).ok, false);
  }
  const emitted: unknown[] = []; let queries = 0;
  const manager = createRoomUnreadInvalidator({ connectedUsers: () => ["affected", "unchanged", "owner"], recipients: async () => { queries++; return []; },
    emit(userId, reset) { emitted.push({ userId, reset }); }, onError() { assert.fail("Unexpected lookup"); } });
  manager.receive(event);
  assert.deepEqual(emitted, [{ userId: "affected", reset: true }], "The exact subject is fenced synchronously, without a targeting query or broad owner-dependent reset.");
  assert.equal(queries, 0); assert.equal(manager.diagnostics().pending, 0);
  await manager.stop(); manager.receive(event); assert.equal(emitted.length, 1);
});

test("an unchanged active viewer retains room admission and read evidence while another membership is fenced", async t => {
  const events: { socketId: string; name: string }[] = [], lookups: string[] = [];
  let affectedAllowed = true;
  const manager = createRoomSubscriptionManager({ lookup: async (_roomId, userId) => { lookups.push(userId); return userId === "affected" && !affectedAllowed ? null : state(); }, isHealthy: () => true,
    emit(socketId, name) { events.push({ socketId, name }); }, async join() {}, async leave() {} });
  t.after(() => manager.stop());
  for (const userId of ["affected", "unchanged"]) manager.register({ userId, socketId: userId, sessionId: userId, role: "parent_guardian", isCurrent: () => true });
  const subscribe = (socketId: string) => new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(socketId, { roomId, subscriptionId: randomUUID() }, resolve));
  const first = subscribe("affected");
  assert.deepEqual(manager.getRoomCounts(), { roomSubscriptions: 1, joinedRoomSubscriptions: 0 });
  assert.equal((await first).ok, true); assert.equal((await subscribe("unchanged")).ok, true);
  assert.deepEqual(manager.getRoomCounts(), { roomSubscriptions: 2, joinedRoomSubscriptions: 2 });
  events.length = 0; lookups.length = 0; affectedAllowed = false;
  manager.invalidateMembership(roomId, "affected");
  assert.deepEqual(events, [{ socketId: "affected", name: "chat:room:access-changed" }]);
  await turn();
  assert(events.some(event => event.socketId === "affected" && event.name === "chat:room:unavailable"));
  assert(!events.some(event => event.socketId === "unchanged"));
  assert.deepEqual(lookups, ["affected"]); assert.equal(manager.getDiagnostics().subscriptions, 1);
  assert.deepEqual(manager.getRoomCounts(), { roomSubscriptions: 1, joinedRoomSubscriptions: 1 });
  await manager.stop();
  assert.deepEqual(manager.getRoomCounts(), { roomSubscriptions: 0, joinedRoomSubscriptions: 0 });
});

test("other-member churn cannot retire a safe initial admission already being calculated", async t => {
  let release!: (value: RoomPermissionState) => void, started!: () => void, queries = 0;
  const began = new Promise<void>(resolve => { started = resolve; });
  const manager = createRoomSubscriptionManager({ lookup: async () => { queries++; started(); return new Promise<RoomPermissionState>(resolve => { release = resolve; }); },
    isHealthy: () => true, emit() {}, async join() {}, async leave() {} }); t.after(() => manager.stop());
  manager.register({ userId: "viewer", socketId: "viewer", sessionId: "session", role: "parent_guardian", isCurrent: () => true });
  const subscribed = new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe("viewer", { roomId, subscriptionId: randomUUID() }, resolve));
  await began;
  for (let index = 0; index < 100; index++) manager.invalidateMembership(roomId, "other-member");
  release(state()); assert.equal((await subscribed).ok, true); assert.equal(queries, 1);
});
