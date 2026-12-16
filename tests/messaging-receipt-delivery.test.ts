import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeliveryReceipts } from "../src/lib/messaging/client/delivery-receipts.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { deferred, flushWork, ManualClock } from "./realtime-client-helpers.js";

const proof = (value: string) => ({ proof: value, fromSequence: "1", toSequence: "1" });

test("delivery starts only for explicitly applied content and coalesces duplicate proofs at350ms", async () => {
  const clock = new ManualClock(); const calls: string[][] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async (_id, proofs) => { calls.push(proofs.map((proof) => proof.proof)); } });
  controller.start(); controller.select("conversation-a"); await clock.advance(10_000); assert.equal(calls.length, 0);
  controller.applied(["body-proof-a", "body-proof-a"].map(proof)); await clock.advance(200); controller.applied(["body-proof-b"].map(proof));
  await clock.advance(149); assert.equal(calls.length, 0); await clock.advance(1);
  assert.deepEqual(calls, [["body-proof-a", "body-proof-b"]]);
  controller.applied(["body-proof-a"].map(proof)); await clock.advance(10_000); assert.equal(calls.length, 1); assert.equal(clock.timerCount, 0);
  controller.stop();
});

test("one active acknowledgement retains newly applied content for a trailing bounded batch", async () => {
  const clock = new ManualClock(), held = deferred<void>(); const calls: string[][] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async (_id, proofs) => { calls.push(proofs.map((proof) => proof.proof)); if (calls.length === 1) await held.promise; } });
  controller.start(); controller.select("conversation-a"); controller.applied(["a"].map(proof)); await clock.advance(350);
  controller.applied(["b"].map(proof)); await clock.advance(5_000); assert.deepEqual(calls, [["a"]]);
  held.resolve(); await flushWork(); await clock.advance(1); assert.deepEqual(calls, [["a"], ["b"]]); controller.stop();
});

test("temporary delivery failure stops after four attempts without polling and new content can recover", async () => {
  const clock = new ManualClock(); let calls = 0; let failing = true;
  const controller = createDeliveryReceipts({ clock, acknowledge: async () => { calls++; if (failing) throw new MessagingClientError(503); } });
  controller.start(); controller.select("conversation-a"); controller.applied(["a"].map(proof));
  await clock.advance(20_000); assert.equal(calls, 4); assert.equal(clock.timerCount, 0);
  await clock.advance(600_000); assert.equal(calls, 4);
  failing = false; controller.applied(["b"].map(proof)); await clock.advance(350); assert.equal(calls, 5); assert.equal(clock.timerCount, 0); controller.stop();
});

test("delivery Retry-After survives newly applied content and does not reset its finite retry budget", async () => {
  const clock = new ManualClock(); const times: number[] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async () => { times.push(clock.now()); if (times.length === 1) throw new MessagingClientError(429, 600_000); } });
  controller.start(); controller.select("conversation-a"); controller.applied(["a"].map(proof)); await clock.advance(350);
  controller.applied(["b"].map(proof)); await clock.advance(599_999); assert.equal(times.length, 1);
  await clock.advance(1); assert.equal(times.length, 2); assert.equal(times[1] - times[0], 600_000); controller.stop();
});

test("switching conversation cancels old delivery work and ignores an adapter's late completion", async () => {
  const clock = new ManualClock(), old = deferred<void>(); const calls: { id: string; proofs: readonly string[]; signal: AbortSignal }[] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async (id, proofs, signal) => { calls.push({ id, proofs: proofs.map((proof) => proof.proof), signal }); if (id === "a") await old.promise; } });
  controller.start(); controller.select("a"); controller.applied(["a-proof"].map(proof)); await clock.advance(350);
  controller.select("b"); assert.equal(calls[0].signal.aborted, true); controller.applied(["b-proof"].map(proof)); await clock.advance(350);
  assert.deepEqual(calls.map((item) => item.id), ["a", "b"]);
  old.resolve(); await flushWork(); await clock.advance(10_000); assert.equal(calls.length, 2); controller.stop();
});

test("delivery proof memory and request batches are bounded and stop clears all pending work", async () => {
  const clock = new ManualClock(); const batches: string[][] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async (_id, proofs) => { batches.push(proofs.map((proof) => proof.proof)); } });
  controller.start(); controller.select("a"); controller.applied(Array.from({ length: 1_000 }, (_, index) => proof(`proof-${index}`)));
  await clock.advance(5_000); assert.deepEqual(batches.map((batch) => batch.length), [8, 8, 8, 8]);
  assert.equal(new Set(batches.flat()).size, 32); assert.equal(clock.timerCount, 0);
  controller.applied(["pending"].map(proof)); controller.stop(); await clock.advance(10_000); assert.equal(batches.length, 4);
  controller.applied(["obsolete"].map(proof)); await clock.advance(10_000); assert.equal(batches.length, 4);
});

test("a current permanent delivery denial stops this optional work without a retry loop", async () => {
  const clock = new ManualClock(); let calls = 0; const failures: unknown[] = [];
  const controller = createDeliveryReceipts({ clock, acknowledge: async () => { calls++; throw new MessagingClientError(403); }, onError: (error) => failures.push(error) });
  controller.start(); controller.select("a"); controller.applied(["a-proof"].map(proof)); await clock.advance(20_000);
  assert.equal(calls, 1); assert.equal(failures.length, 1); assert.equal(clock.timerCount, 0); controller.stop();
});
