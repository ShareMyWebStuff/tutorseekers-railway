import assert from "node:assert/strict";
import test from "node:test";
import { createRoomUnreadInvalidator, type RoomUnreadBatch } from "../realtime/src/notifications/room-unread";

test("all message IDs survive batch coalescing, with one query and one generic hint per eligible account", async () => {
  const batches: RoomUnreadBatch[] = [], emitted: unknown[] = [];
  let delivered!: () => void;
  const complete = new Promise<void>(done => { delivered = done; });
  const manager = createRoomUnreadInvalidator({ delayMs: 0, connectedUsers: () => ["reader", "blocked", "own-author"],
    recipients: async batch => { batches.push(batch); return [{ userId: "reader", reset: false }]; },
    emit: (userId, reset) => { emitted.push({ userId, reset }); delivered(); }, onError: () => assert.fail("unexpected batch failure") });
  manager.message("visible-message"); manager.message("hidden-last-message"); manager.message("visible-message");
  await complete; await manager.stop();
  assert.deepEqual(batches.map(batch => batch.messages), [["visible-message", "hidden-last-message"]]);
  assert.deepEqual(emitted, [{ userId: "reader", reset: false }]);
  assert.equal(manager.diagnostics().pending, 0); assert.equal(manager.diagnostics().active, false); assert.equal(manager.diagnostics().timer, false);
});
test("signals arriving while a batch query runs produce a bounded follow-up and no overlapping query", async () => {
  const emitted: string[] = [], batches: RoomUnreadBatch[] = []; let release!: () => void, began!: () => void, done!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; }), finished = new Promise<void>(resolve => { done = resolve; });
  let active = 0, maxActive = 0;
  const manager = createRoomUnreadInvalidator({ delayMs: 0, connectedUsers: () => ["reader"], recipients: async batch => {
    maxActive = Math.max(maxActive, ++active); batches.push(batch);
    if (batches.length === 1) { began(); await new Promise<void>(resolve => { release = resolve; }); }
    active--; return [{ userId: "reader", reset: false }];
  }, emit: user => { emitted.push(user); if (emitted.length === 2) done(); }, onError: () => assert.fail("unexpected batch failure") });
  manager.message("initial"); await started;
  for (let i = 0; i < 100; i++) manager.message(`next-${i}`);
  release(); await finished; await manager.stop();
  assert.equal(maxActive, 1); assert.equal(batches.length, 2); assert.equal(batches[1].messages.length, 100);
});
test("queue overflow reduces to one recovery flag and shutdown releases every pending key/timer", async () => {
  const manager = createRoomUnreadInvalidator({ capacity: 8, connectedUsers: () => [], recipients: async () => [], emit() {}, onError() {} });
  for (let i = 0; i < 1000; i++) manager.message(String(i));
  assert.equal(manager.diagnostics().recovery, true); assert.equal(manager.diagnostics().pending, 0);
  assert(manager.diagnostics().maximumPending <= 8); await manager.stop();
  assert.deepEqual({ pending: manager.diagnostics().pending, timer: manager.diagnostics().timer, active: manager.diagnostics().active, recovery: manager.diagnostics().recovery }, { pending: 0, timer: false, active: false, recovery: false });
});
test("a failed recipient lookup cannot lose the last permission withdrawal", async () => {
  const emitted: unknown[] = []; let queries = 0, errors = 0, done!: () => void;
  const complete = new Promise<void>(resolve => { done = resolve; });
  const manager = createRoomUnreadInvalidator({ delayMs: 0, connectedUsers: () => ["former-member"],
    recipients: async () => { queries++; throw new Error("temporary database outage"); },
    emit: (userId, reset) => { emitted.push({ userId, reset }); done(); }, onError: () => { errors++; } });
  manager.room("withdrawn-room"); await complete; await manager.stop();
  assert.equal(queries, 1); assert.equal(errors, 1); assert.deepEqual(emitted, [{ userId: "former-member", reset: true }]);
  assert.equal(manager.diagnostics().pending, 0); assert.equal(manager.diagnostics().active, false); assert.equal(manager.diagnostics().timer, false);
});
