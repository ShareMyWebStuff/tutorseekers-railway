import assert from "node:assert/strict";
import { test } from "node:test";
import { createSelectedDraftAccessGate } from "../src/lib/messaging/client/selected-draft-access-gate.js";

test("selected draft gates notify subscribers and expose only the exact account and conversation snapshot", () => {
  const gate = createSelectedDraftAccessGate(); const account = {}; const other = {}; const observed: boolean[] = [];
  const unsubscribe = gate.subscribe(() => observed.push(gate.isPending(account, "a")));
  assert.equal(gate.isPending(account, "a"), false); assert.equal(gate.isPending(account, null), false);
  gate.mark(account, "a", 1); assert.equal(gate.isPending(account, "a"), true); assert.equal(gate.isPending(account, "b"), false); assert.equal(gate.isPending(other, "a"), false);
  gate.release(other, "a", 1); gate.release(account, "b", 1); gate.release(account, "a", 0); assert.deepEqual(observed, [true]);
  gate.release(account, "a", 1); assert.deepEqual(observed, [true, false]); unsubscribe(); gate.mark(account, "a", 2); assert.deepEqual(observed, [true, false]);
});

test("a stale release or mark cannot clear or downgrade a newer selected permission requirement", () => {
  const gate = createSelectedDraftAccessGate(); const account = {}; let notices = 0; gate.subscribe(() => notices++);
  gate.mark(account, "a", 1); gate.mark(account, "a", 2); gate.mark(account, "a", 2); gate.mark(account, "a", 1);
  gate.release(account, "a", 1); assert.equal(gate.isPending(account, "a"), true); assert.equal(notices, 2);
  gate.release(account, "a", 2); assert.equal(gate.isPending(account, "a"), false); assert.equal(notices, 3);
});

test("selection reset prevents an A-to-B-to-A response from releasing a fresh A gate", () => {
  const gate = createSelectedDraftAccessGate(); const account = {};
  gate.mark(account, "a", 1); gate.reset(); gate.mark(account, "b", 2); gate.release(account, "a", 1);
  assert.equal(gate.isPending(account, "a"), false); assert.equal(gate.isPending(account, "b"), true);
  gate.reset(); gate.mark(account, "a", 3); gate.release(account, "a", 1); gate.release(account, "b", 2);
  assert.equal(gate.isPending(account, "a"), true); gate.release(account, "a", 3); assert.equal(gate.isPending(account, "a"), false);
});

test("account reset erases previous ownership and an old account cannot release a new account gate", () => {
  const gate = createSelectedDraftAccessGate(); const first = {}; const next = {};
  gate.mark(first, "a", 10); gate.reset(); gate.mark(next, "a", 1); gate.release(first, "a", 10);
  assert.equal(gate.isPending(first, "a"), false); assert.equal(gate.isPending(next, "a"), true);
  gate.release({ ...next }, "a", 1); assert.equal(gate.isPending(next, "a"), true); gate.release(next, "a", 1); assert.equal(gate.isPending(next, "a"), false);
});

test("reset releases mounted snapshots and repeated empty resets create no spurious updates", () => {
  const gate = createSelectedDraftAccessGate(); const account = {}; let notices = 0; gate.subscribe(() => notices++);
  gate.reset(); assert.equal(notices, 0); gate.mark(account, "a", 1); gate.reset(); gate.reset(); assert.equal(notices, 2); assert.equal(gate.isPending(account, "a"), false);
});

test("gate methods stay stable and unsubscribe isolates listeners without keeping extra pending records", () => {
  const gate = createSelectedDraftAccessGate(); const account = {}; const read = gate.isPending; const subscribe = gate.subscribe; let first = 0; let second = 0;
  const unsubscribe = gate.subscribe(() => first++); gate.subscribe(() => second++);
  gate.mark(account, "a", 1); unsubscribe(); gate.mark(account, "b", 2);
  assert.equal(first, 1); assert.equal(second, 2); assert.equal(gate.isPending(account, "a"), false); assert.equal(gate.isPending(account, "b"), true); assert.equal(gate.isPending, read); assert.equal(gate.subscribe, subscribe);
});
