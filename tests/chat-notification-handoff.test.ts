import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoomNotificationEvent } from "../shared/realtime/room-notification-events";
import { createNotificationHandoff } from "../src/lib/chat-rooms/client/notification-handoff";
import { createGroupNotificationPresentation } from "../src/lib/chat-rooms/client/notification-presentation";

function fixture(onOverflow?: () => void) {
  let now = 0, serial = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  const handoff = createNotificationHandoff({ now: () => now, setTimeout(run, delay) { const id = ++serial; timers.set(id, { at: now + delay, run }); return id; }, clearTimeout(id) { timers.delete(id as number); } }, onOverflow);
  const event = (index: number, room = 1): RoomNotificationEvent => ({ version: 1, roomId: `11111111-1111-4111-8111-${String(room).padStart(12, "0")}`, messageId: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`, sequence: String(index), roomName: null, sound: false, issuedAt: 1, expiresAt: 6001, authorityExpiresAt: 30001 });
  return { handoff, event, timers, allocations: () => serial, advance: (value: number) => { now += value; }, runDue: () => { for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); } } };
}
test("handoff state has a hard 32-event bound, dedupes and drains once", () => {
  const f = fixture(); for (let index = 1; index <= 1000; index++) f.handoff.push(f.event(index)); f.handoff.push(f.event(1)); assert.equal(f.handoff.diagnostics().pending, 32); assert.equal(f.timers.size, 1); assert.equal(f.handoff.drain().length, 32); assert.equal(f.handoff.drain().length, 0); assert.equal(f.timers.size, 0);
});
test("ordinary updates preserve the original one-second timer and never renew older pending activity", () => {
  const f = fixture(); f.handoff.push(f.event(1)); const timer = [...f.timers.keys()][0];
  for (let index = 2; index <= 100; index++) { f.advance(10); f.handoff.push(f.event(index)); assert.equal([...f.timers.keys()][0], timer); }
  assert.equal(f.allocations(), 1); f.advance(10); f.runDue(); assert.equal(f.handoff.diagnostics().pending, 0); assert.equal(f.timers.size, 0);
});
test("a grant at or after the fixed handoff deadline cannot replay buffered activity", () => {
  const f = fixture(); f.handoff.push(f.event(1)); f.advance(1000); assert.equal(f.handoff.drain().length, 0); assert.equal(f.timers.size, 0);
});
test("targeted withdrawal removes only the affected room and final cleanup removes all retained state", () => {
  const f = fixture(); f.handoff.push(f.event(1, 1)); f.handoff.push(f.event(2, 2)); f.handoff.clear(f.event(1, 1).roomId); const values = f.handoff.drain(); assert.equal(values.length, 1); assert.equal(values[0].roomId, f.event(2, 2).roomId); f.handoff.push(f.event(3)); f.handoff.clear(); assert.equal(f.handoff.diagnostics().pending, 0); assert.equal(f.timers.size, 0);
});
test("only an actual 33rd unique handoff event withdraws exact count wording after bounded drain", () => {
  const normal = createGroupNotificationPresentation(), overflow = createGroupNotificationPresentation(); let drops = 0;
  try {
    const a = fixture(normal.invalidateExactCounts);
    for (let index = 1; index <= 32; index++) a.handoff.push(a.event(index));
    a.handoff.push(a.event(1));
    for (const event of a.handoff.drain()) normal.receive(event, 1);
    assert.equal(normal.getSnapshot()[0].count, 32);
    const b = fixture(() => { drops++; overflow.invalidateExactCounts(); });
    for (let index = 1; index <= 33; index++) b.handoff.push(b.event(index));
    assert.equal(b.handoff.diagnostics().pending, 32); assert.equal(drops, 1);
    b.handoff.push(b.event(1)); assert.equal(drops, 1);
    for (const event of b.handoff.drain()) overflow.receive(event, 1);
    assert.equal(overflow.getSnapshot()[0].count, null); assert.equal(b.timers.size, 0);
  } finally { normal.dispose(); overflow.dispose(); }
});
