import assert from "node:assert/strict";
import test from "node:test";
import { createUnreadDeterministicClock, createUnreadReconciliationWorkload } from "../benchmarks/chat-room-unread-reconciliation-workload";

test("the original 150ms/100ms hard-reset reproduction conceals fenced work and recovers only when authority is stable", async t => {
  const time = createUnreadDeterministicClock(), workload = createUnreadReconciliationWorkload({ clock: time.clock, now: time.now, responseMs: 150 });
  workload.start(); await time.advance(350);
  assert.deepEqual(workload.snapshot().totals, ["0", "0"]);
  for (let index = 0; index < 100; index++) { workload.activity(index, true); await time.advance(100); }
  const during = workload.snapshot();
  assert.equal(during.requiredUpdatesDuringInput, 0, "A raw security reset must never publish a response from the withdrawn generation.");
  assert.deepEqual(during.totals, [null, null]);
  t.diagnostic(JSON.stringify({ kind: "raw-security-reset-baseline", ...during }));
  await time.advance(550); workload.assertFinal();
  const cleanup = await workload.stop(); assert.equal(cleanup.activeRequests, 0); assert.equal(time.resources(), 0);
});

for (const intervalMs of [25, 50, 100, 250, 500]) for (const responseMs of [25, 100, 150, 300, 500]) {
  test(`continuous authorised reconciliation: input ${intervalMs}ms / response ${responseMs}ms for ten seconds`, async t => {
    const time = createUnreadDeterministicClock(), workload = createUnreadReconciliationWorkload({ clock: time.clock, now: time.now, responseMs });
    workload.start(); await time.advance(200 + responseMs);
    const startedAt = time.now(), duration = 10_000;
    for (let index = 0; time.now() - startedAt < duration; index++) { workload.activity(index); await time.advance(intervalMs); }
    const cutoff = time.now(), boundMs = responseMs === 150 && intervalMs === 100 ? 1_000 : 400 + 2 * responseMs;
    const report = workload.assertProgress(cutoff, boundMs, Math.max(intervalMs, boundMs));
    assert.equal(report.cancelled, 0, "Ordinary required changes must preserve safe running work.");
    assert.equal(report.maximumUnavailableMs, 200 + responseMs, "Established safe state remains available while an ordinary refresh runs.");
    await time.advance(boundMs); workload.assertFinal();
    const cleanup = await workload.stop(); assert.equal(cleanup.activeRequests, 0); assert.equal(time.resources(), 0);
    for (const controller of cleanup.controllers) assert.deepEqual(controller, { timer: false, deadline: false, request: false, interests: 0, dirty: false, running: false });
    t.diagnostic(JSON.stringify({ kind: "authorised-reconciliation-matrix", intervalMs, responseMs, durationMs: cutoff - startedAt, assertedDelayBoundMs: boundMs, ...report, cleanup }));
  });
}

test("genuine withdrawal during mixed continuous input fences work, listener recovery and final in-flight hints converge across tabs and rooms", async () => {
  const time = createUnreadDeterministicClock(), workload = createUnreadReconciliationWorkload({ clock: time.clock, now: time.now, responseMs: 150, tabs: 3 });
  workload.start(); await time.advance(350);
  for (let index = 0; index < 25; index++) { workload.activity(index); await time.advance(100); }
  workload.assertProgress(time.now(), 1_000);
  workload.withdraw(); assert.deepEqual(workload.snapshot().totals, [null, null, null]);
  // Repeated genuinely unknown authority remains concealed. Recovery is a
  // trusted current HTTP check, never permission supplied by a browser event.
  for (let index = 0; index < 10; index++) { workload.withdraw(); await time.advance(100); assert.deepEqual(workload.snapshot().totals, [null, null, null]); }
  workload.recover(); await time.advance(550); workload.assertFinal();
  for (let index = 25; index < 50; index++) { workload.activity(index); await time.advance(100); }
  workload.activity(50);
  for (let elapsed = 0; !workload.controllers.every(controller => controller.diagnostics().request) && elapsed < 700; elapsed++) await time.advance(1);
  assert(workload.controllers.every(controller => controller.diagnostics().request));
  workload.activity(51); // While the final response is in flight.
  await time.advance(700); workload.assertFinal();
  assert.equal(workload.metrics.maximumConcurrentPerController, 1);
  const cleanup = await workload.stop(); assert.equal(cleanup.activeRequests, 0); assert.equal(time.resources(), 0);
});
