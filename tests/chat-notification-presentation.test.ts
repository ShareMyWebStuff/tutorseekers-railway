import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoomNotificationEvent } from "../shared/realtime/room-notification-events";
import { createGroupNotificationPresentation, notificationPresentationLimits, type NotificationPresentationClock } from "../src/lib/chat-rooms/client/notification-presentation";

function fixture() {
  let now = 1000000, serial = 0, sounds = 0;
  const timers = new Map<number, { at: number; callback(): void }>();
  const clock: NotificationPresentationClock = { now: () => now, setTimeout(callback, delay) { const id = ++serial; timers.set(id, { at: now + delay, callback }); return id; }, clearTimeout(id) { timers.delete(id as number); } };
  const view = createGroupNotificationPresentation({ clock, sound: () => { sounds++; } });
  const event = (index: number, room = 1, changes: Partial<RoomNotificationEvent> = {}): RoomNotificationEvent => ({ version: 1, roomId: `11111111-1111-4111-8111-${String(room).padStart(12, "0")}`, messageId: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`, sequence: String(index), roomName: "Study room", sound: false, issuedAt: now, expiresAt: now + 6000, authorityExpiresAt: now + 30000, ...changes });
  const tick = (ms: number) => { const end = now + ms; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].callback(); } now = end; };
  const stagger = (index: number, ms: number) => { now += ms; const admitted = [...timers].filter(([, timer]) => timer.at <= now); view.receive(event(index)); for (const [id, timer] of admitted) if (timers.delete(id)) timer.callback(); };
  return { view, event, tick, stagger, timers, allocated: () => serial, sounds: () => sounds, now: () => now };
}
test("first notification is immediate and contains no sender/message body", () => {
  const f = fixture(); assert(f.view.receive(f.event(1))); const card = f.view.getSnapshot()[0];
  assert.equal(card.announcement, "New messages in Study room."); assert.equal(card.count, 1);
  assert.deepEqual(Object.keys(card).sort(), ["announcement", "count", "id", "roomId", "roomName"]); f.view.dispose();
});
test("generic privacy mode never renders an inferred title or count", () => {
  const f = fixture(); f.view.receive(f.event(1, 1, { roomName: null })); assert.equal(f.view.getSnapshot()[0].announcement, "You have new messages in a chat room."); assert.equal(f.view.getSnapshot()[0].roomName, null); f.view.dispose();
});
test("repeated event is ignored and out-of-order unique events count exactly once", () => {
  const f = fixture(); const third = f.event(3); f.view.receive(third); f.view.receive(f.event(1)); f.view.receive(f.event(2)); assert(!f.view.receive(third)); assert.equal(f.view.getSnapshot()[0].count, 3); assert.equal(f.view.diagnostics().duplicate, 1); f.view.dispose();
});
test("continuous activity cannot postpone the fixed six-second dismissal", () => {
  const f = fixture(); f.view.receive(f.event(1)); const id = f.view.getSnapshot()[0].id;
  for (let i = 2; i <= 600; i++) { f.tick(10); f.view.receive(f.event(i)); assert.equal(f.view.getSnapshot()[0]?.id, id); }
  assert.equal(f.view.getSnapshot()[0].count, 600); f.tick(10); assert.equal(f.view.getSnapshot().length, 0); assert.equal(f.view.diagnostics().presented, 1); f.view.dispose();
});
test("pointer/keyboard pause keeps remaining time without resetting on aggregation", () => {
  const f = fixture(); f.view.receive(f.event(1)); const id = f.view.getSnapshot()[0].id; f.tick(2000); f.view.pause(id); f.tick(7000); f.view.receive(f.event(2)); assert.equal(f.view.getSnapshot()[0].id, id); f.view.resume(id); f.tick(3999); assert.equal(f.view.getSnapshot().length, 1); f.tick(1); assert.equal(f.view.getSnapshot().length, 0); f.view.dispose();
});
test("ordinary arrivals before every timer continuation cannot starve dismissal", () => {
  const f = fixture(); f.view.receive(f.event(1)); const timer = [...f.timers.keys()][0];
  for (let i = 2; i <= 2000; i++) { f.stagger(i, 3); assert(f.timers.has(timer)); }
  f.stagger(2001, 3); assert.equal(f.view.getSnapshot().length, 0);
  for (let i = 2002; i <= 3000; i++) f.stagger(i, 3);
  assert.equal(f.view.diagnostics().accepted, 3000); assert.equal(f.view.diagnostics().presented, 1); assert(f.allocated() <= 2); assert.equal(f.view.getSnapshot().length, 0); f.view.dispose();
});
test("paused notifications cannot exceed the current server authority deadline", () => {
  const f = fixture(); f.view.receive(f.event(1, 1, { authorityExpiresAt: f.now() + 4000 })); f.view.pause(f.view.getSnapshot()[0].id); f.tick(4000); assert.equal(f.view.getSnapshot().length, 0); f.view.dispose();
});
test("expiry is anchored to authoritative relative time despite a wrong client clock", () => {
  const f = fixture(); const serverNow = 8000000000; f.view.receive(f.event(1, 1, { issuedAt: serverNow, expiresAt: serverNow + 6000, authorityExpiresAt: serverNow + 1000 }), serverNow); f.view.pause(f.view.getSnapshot()[0].id); f.tick(1000); assert.equal(f.view.getSnapshot().length, 0); f.view.dispose();
});
test("late and authority-expired events never enter presentation", () => {
  const f = fixture(); assert(!f.view.receive(f.event(1, 1, { expiresAt: f.now() }))); assert(!f.view.receive(f.event(2, 1, { authorityExpiresAt: f.now() }))); assert.equal(f.view.diagnostics().presented, 0); f.view.dispose();
});
test("multiple rooms remain fair while a busy room aggregates", () => {
  const f = fixture(); for (let room = 1; room <= 10; room++) f.view.receive(f.event(room, room));
  for (let i = 11; i < 500; i++) f.view.receive(f.event(i, 1));
  assert.equal(f.view.getSnapshot().length, 3); f.tick(6000); assert.deepEqual(f.view.getSnapshot().map(card => card.roomId?.slice(-2)), ["04", "05", "06"]); f.tick(6000); assert.deepEqual(f.view.getSnapshot().map(card => card.roomId?.slice(-2)), ["07", "08", "09"]); f.tick(6000); assert.equal(f.view.getSnapshot()[0].roomId, f.event(1, 10).roomId); f.view.dispose();
});
test("queue overflow and dedupe retention stay bounded and stop claiming exact counts", () => {
  const f = fixture(); for (let i = 1; i <= 10000; i++) f.view.receive(f.event(i, i % 500 + 1)); const d = f.view.diagnostics();
  assert.equal(d.visible, 3); assert.equal(d.pending, notificationPresentationLimits.pending); assert.equal(d.retained, notificationPresentationLimits.retained); assert.equal(d.rooms, notificationPresentationLimits.rooms); assert.equal(d.timer, 1); assert(f.view.getSnapshot().every(card => card.count === null)); f.view.dispose();
});
test("one room cannot restart its notification continuously and sound is limited to ten seconds", () => {
  const f = fixture(); f.view.receive(f.event(1, 1, { sound: true })); f.view.receive(f.event(2, 2, { sound: true })); assert.equal(f.sounds(), 1); f.tick(6000); f.view.receive(f.event(3, 1, { sound: true })); assert.equal(f.view.getSnapshot().length, 0); f.tick(4000); assert.equal(f.view.getSnapshot().length, 1); assert.equal(f.sounds(), 2); f.view.dispose();
});
test("security reset removes affected visible and queued activity without replay", () => {
  const f = fixture(); const first = f.event(1); f.view.receive(first); for (let room = 2; room <= 50; room++) f.view.receive(f.event(room, room)); f.view.clear(first.roomId);
  assert(!f.view.getSnapshot().some(card => card.roomId === first.roomId)); assert(!f.view.receive(first)); f.view.clear(null); assert.equal(f.view.diagnostics().pending, 0); assert.equal(f.view.getSnapshot().length, 0); assert.equal(f.timers.size, 0); f.view.dispose();
});
test("cleanup releases every queue, timer, subscriber and deduplication resource", () => {
  const f = fixture(); f.view.subscribe(() => undefined); f.view.receive(f.event(1)); f.view.dispose(); f.tick(100000); const d = f.view.diagnostics(); for (const name of ["visible", "pending", "retained", "rooms", "timer", "listeners"] as const) assert.equal(d[name], 0, name); assert.equal(f.timers.size, 0); assert(!f.view.receive(f.event(2))); f.view.dispose();
});
test("StrictMode-style reset can restart cleanly without retaining previous authority", () => {
  const f = fixture(); f.view.receive(f.event(1)); f.view.reset(); assert.equal(f.timers.size, 0); assert.equal(f.view.diagnostics().retained, 0); assert(f.view.receive(f.event(2))); assert.equal(f.view.getSnapshot().length, 1); f.view.dispose();
});
test("uncertain observed totals immediately withdraw exact counts from visible, queued and future cards", () => {
  const f = fixture(); for (let room = 1; room <= 4; room++) f.view.receive(f.event(room, room));
  assert(f.view.getSnapshot().every(card => card.count === 1)); f.view.invalidateExactCounts(); assert(f.view.getSnapshot().every(card => card.count === null));
  f.tick(6000); assert.equal(f.view.getSnapshot()[0].roomId, f.event(1, 4).roomId); assert.equal(f.view.getSnapshot()[0].count, null);
  f.view.receive(f.event(5, 5)); assert(f.view.getSnapshot().every(card => card.count === null)); f.view.dispose();
});
