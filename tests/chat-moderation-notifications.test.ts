import assert from "node:assert/strict";
import { test } from "node:test";
import { createGroupNotificationPresentation, type NotificationPresentationClock } from "../src/lib/chat-rooms/client/notification-presentation";
import { createNotificationHandoff } from "../src/lib/chat-rooms/client/notification-handoff";
import type { RoomNotificationEvent } from "../shared/realtime/room-notification-events";

function fixture() {
  let now = 100000, serial = 0, sound = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  const clock: NotificationPresentationClock = { now: () => now, setTimeout(run, delay) { const id = ++serial; timers.set(id, { at: now + delay, run }); return id; }, clearTimeout(id) { timers.delete(id as number); } };
  const view = createGroupNotificationPresentation({ clock, sound: () => { sound++; } });
  const event = (number: number, room = 1): RoomNotificationEvent => ({ version: 1, roomId: `11111111-1111-4111-8111-${String(room).padStart(12, "0")}`, messageId: `22222222-2222-4222-8222-${String(number).padStart(12, "0")}`, sequence: String(number), roomName: "Fictional study", sound: true, issuedAt: now, expiresAt: now + 6000, authorityExpiresAt: now + 30000 });
  const tick = (ms: number) => { const end = now + ms; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].run(); } now = end; };
  return { view, clock, event, tick, timers, sounds: () => sound };
}

test("targeted removal subtracts one same-room contribution without restarting presentation or sound", () => {
  const f = fixture(), first = f.event(1), second = f.event(2), other = f.event(3, 2);
  f.view.receive(first); f.view.receive(second); f.view.receive(other); const id = f.view.getSnapshot()[0].id;
  f.tick(2500); f.view.withdraw(first.roomId, first.messageId);
  assert.equal(f.view.getSnapshot().find(card => card.id === id)?.count, 1);
  assert.equal(f.view.getSnapshot().find(card => card.roomId === other.roomId)?.count, 1);
  assert.equal(f.sounds(), 1); assert(!f.view.receive(first));
  f.tick(3500); assert.equal(f.view.getSnapshot().length, 0); assert.equal(f.timers.size, 0); f.view.dispose();
});

test("removal of a final contributor withdraws only its card and preserves an independent pending room", () => {
  const f = fixture(); const values = [1, 2, 3, 4, 5].map(n => f.event(n, n)); for (const value of values) f.view.receive(value);
  assert.equal(f.view.diagnostics().pending, 2); f.view.withdraw(values[3].roomId, values[3].messageId);
  assert.equal(f.view.diagnostics().pending, 1); f.view.withdraw(values[0].roomId, values[0].messageId);
  assert.equal(f.view.getSnapshot().length, 3); assert(f.view.getSnapshot().some(card => card.roomId === values[4].roomId));
  assert(!f.view.getSnapshot().some(card => card.roomId === values[0].roomId || card.roomId === values[3].roomId)); f.view.dispose();
});

test("withdrawal before receipt fences a delayed original and never presents restoration as a new message", () => {
  const f = fixture(), removed = f.event(1), legitimate = f.event(2);
  f.view.withdraw(removed.roomId, removed.messageId); assert(!f.view.receive(removed));
  assert(f.view.receive(legitimate)); assert.equal(f.view.getSnapshot()[0].count, 1);
  f.view.withdraw(legitimate.roomId, legitimate.messageId); assert.equal(f.view.getSnapshot().length, 0);
  assert(!f.view.receive(legitimate)); f.view.dispose(); assert.equal(f.view.diagnostics().withdrawals, 0); assert.equal(f.view.diagnostics().contributions, 0);
});

test("bounded dedupe cohorts subtract later contributions and make duplicate withdrawals idempotent", () => {
  const f = fixture(); for (let n = 1; n <= 150; n++) f.view.receive(f.event(n)); const other = f.event(151, 2); f.view.receive(other);
  assert.equal(f.view.getSnapshot().find(card => card.roomId === f.event(1).roomId)?.count, 150);
  f.view.withdraw(f.event(150).roomId, f.event(150).messageId);
  assert.equal(f.view.getSnapshot().find(card => card.roomId === f.event(1).roomId)?.count, 149);
  f.view.withdraw(f.event(150).roomId, f.event(150).messageId);
  assert.equal(f.view.getSnapshot().find(card => card.roomId === f.event(1).roomId)?.count, 149);
  assert.equal(f.view.getSnapshot().find(card => card.roomId === other.roomId)?.count, 1);
  assert(f.view.diagnostics().contributions <= 128 * 35); f.view.dispose(); assert.equal(f.timers.size, 0);
});

test("evicted contribution uncertainty removes only the affected aggregate", () => {
  const f = fixture(); for (let n = 1; n <= 1100; n++) f.view.receive(f.event(n)); const other = f.event(1101, 2); f.view.receive(other);
  f.view.withdraw(f.event(150).roomId, f.event(150).messageId);
  // 150 remains in the global dedupe window, so its known contribution is safe.
  assert.equal(f.view.getSnapshot().length, 2);
  f.view.withdraw(f.event(1).roomId, f.event(1).messageId);
  // The bounded first-contribution set still proves this earlier target too.
  assert.equal(f.view.getSnapshot().length, 2);
  f.view.withdraw(f.event(130).roomId, f.event(130).messageId);
  // 130 also remains deduplicated: neither representation has lost it yet.
  assert.equal(f.view.getSnapshot().length, 2);
  for (let n = 1102; n <= 2200; n++) f.view.receive(f.event(n));
  f.view.withdraw(f.event(500).roomId, f.event(500).messageId);
  assert.deepEqual(f.view.getSnapshot().map(card => card.roomId), [other.roomId]);
  assert(f.view.diagnostics().contributions <= 128 * 35); f.view.dispose(); assert.equal(f.timers.size, 0);
});

test("withdrawal tombstone overflow remains bounded and cannot admit a forgotten live removed frame", () => {
  const f = fixture(), first = f.event(1);
  for (let n = 1; n <= 2000; n++) f.view.withdraw(f.event(n).roomId, f.event(n).messageId);
  assert(f.view.diagnostics().withdrawals <= 1024); assert(!f.view.receive(first)); assert.equal(f.view.getSnapshot().length, 0);
  f.tick(6001); assert(f.view.receive(f.event(3000, 2))); f.view.dispose(); assert.equal(f.view.diagnostics().withdrawals, 0);
});

test("removing every known contributor never leaves an empty generic aggregate after dedupe overflow", () => {
  const f = fixture(); for (let n = 1; n <= 1100; n++) f.view.receive(f.event(n));
  for (let n = 1100; n >= 1; n--) f.view.withdraw(f.event(n).roomId, f.event(n).messageId);
  assert.equal(f.view.getSnapshot().length, 0); f.view.dispose(); assert.equal(f.timers.size, 0);
});

test("withdrawing an older expired card contribution preserves the newer card in that same room", () => {
  const f = fixture(), earlier = f.event(1); f.view.receive(earlier); f.tick(10001);
  const current = f.event(2); f.view.receive(current); const card = f.view.getSnapshot()[0];
  f.view.withdraw(earlier.roomId, earlier.messageId);
  assert.deepEqual(f.view.getSnapshot(), [card]); assert.equal(card.count, 1); f.view.dispose();
});

test("foreground handoff withdrawal preserves other queued events and its original finite deadline", () => {
  const f = fixture(), handoff = createNotificationHandoff(f.clock), first = f.event(1), second = f.event(2);
  handoff.push(first); handoff.push(second); const deadline = handoff.diagnostics().deadline;
  f.tick(600); handoff.withdraw(first.roomId, first.messageId);
  assert.equal(handoff.diagnostics().deadline, deadline); assert.deepEqual(handoff.drain().map(item => item.messageId), [second.messageId]);
  assert.equal(handoff.diagnostics().pending, 0); assert.equal(handoff.diagnostics().timer, 0); f.view.dispose();
});
