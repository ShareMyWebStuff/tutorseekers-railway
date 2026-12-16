import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingMessage, MessagingPage } from "../shared/messaging.js";
import type { PerformanceContext } from "../benchmarks/performance/context.js";
import { runLargeHistory } from "../benchmarks/performance/runner.js";
import { PerformanceMetrics } from "../benchmarks/performance/metrics.js";

function fixture(options: Readonly<{ textOrderedSnapshot?: boolean; failPage?: number; rejectConcurrent?: boolean; corrupt?: "missing" | "duplicate" | "order" | "latest" }> = {}) {
  const conversationId = "00000000-0000-4000-8000-000000000001", controller = new AbortController(), waits: number[] = [];
  const message = (sequence: number): MessagingMessage => ({ id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, conversationId, sequence: String(sequence), body: "Synthetic pure history fixture.", createdAt: "2026-12-16T12:00:00Z", sender: { userId: "sender", name: "Synthetic sender", role: "student", isCurrentUser: false } });
  const stored = Array.from({ length: 10025 }, (_, index) => message(index + 1)); let calls = 0, sent = false;
  const pool = { async query(sql: string) {
    assert.match(sql, /ORDER BY m\.sequence DESC/, "Snapshot must sort the qualified bigint source instead of its text output label.");
    const rows = stored.map(({ id, sequence }) => ({ id, sequence }));
    return { rows: options.textOrderedSnapshot ? rows.sort((left, right) => left.sequence < right.sequence ? 1 : -1) : rows.reverse() };
  } };
  const reader = { async history(_id: string, beforeSequence?: string): Promise<MessagingPage<MessagingMessage>> {
    calls++; if (calls === options.failPage) throw new Error("Controlled paging request failure.");
    const candidates = stored.filter(item => beforeSequence === undefined || BigInt(item.sequence) < BigInt(beforeSequence)).slice().reverse();
    const chosen = candidates.slice(0, 50), nextCursor = candidates.length > 50 ? chosen.at(-1)!.sequence : null;
    const items = chosen.reverse();
    if (calls === 1 && options.corrupt === "missing") items.splice(1, 1);
    if (calls === 1 && options.corrupt === "duplicate") items[1] = items[0];
    if (calls === 1 && options.corrupt === "order") [items[0], items[1]] = [items[1], items[0]];
    return { items: options.corrupt === "latest" && calls > 1 && beforeSequence === undefined ? items.filter(item => item.sequence !== "10026") : items, nextCursor };
  } };
  const sender = { async send() { sent = true; if (options.rejectConcurrent) throw new Error("Controlled concurrent submission failure."); const arrival = message(10026); stored.push(arrival); return { message: arrival, idempotent: false }; } };
  const context = { handle: { dataset: { hotConversation: { id: conversationId, messageCount: 10025, senderUserId: "sender", recipientUserId: "reader" } } }, pool, signal: controller.signal } as unknown as PerformanceContext;
  const cohort = { clients: new Map<string, unknown>([["reader", reader], ["sender", sender]]), metrics: new PerformanceMetrics() } as unknown as Parameters<typeof runLargeHistory>[1];
  return { context, cohort, waits, get sent() { return sent; }, async run() { return runLargeHistory(context, cohort, { async waitForAdmission(milliseconds, signal) { signal.throwIfAborted(); waits.push(milliseconds); } }); } };
}

test("numeric source snapshot paginates more than150 ascending API pages with a concurrent newer arrival", async () => {
  const f = fixture(), result = await f.run();
  assert.equal(result.successful, true); assert.equal(result.correctnessVerification, "VERIFIED");
  assert.equal(result.snapshotBoundary, "10025"); assert.equal(result.initialMessages, 10025); assert.equal(result.paginatedMessages, 10025);
  assert(result.pages > 150); assert.deepEqual(f.waits, [60000]);
  assert.equal(result.missing + result.duplicateIds + result.orderErrors, 0);
  assert.equal(result.concurrentSendSuccess, true); assert.equal(result.concurrentArrivalVisible, true);
  assert.equal(result.admissionPauseMode, "injected-pure-test-control");
});

test("former text-ordered9999 boundary reproduces a failed complete traversal with exact missing counts", async () => {
  const result = await fixture({ textOrderedSnapshot: true }).run();
  assert.equal(result.successful, false); assert.equal(result.snapshotBoundary, "9999");
  assert.equal(result.initialMessages, 10025); assert.equal(result.observedMessageIds, 9999); assert.equal(result.missing, 26);
  assert.equal(result.duplicateIds, 0); assert.equal(result.orderErrors, 0); assert.equal(result.traversalComplete, true);
  assert.equal(result.failure?.check, "snapshot-missing-duplicate-or-order"); assert.equal(result.failure?.category, "correctness-assertion-failed");
  assert.equal(result.concurrentSendSuccess, true); assert.equal(result.concurrentArrivalVisible, null);
});

test("real missing, duplicate and out-of-order page contents retain their failed assertions and counters", async () => {
  for (const corrupt of ["missing", "duplicate", "order"] as const) {
    const result = await fixture({ corrupt }).run();
    assert.equal(result.successful, false, corrupt); assert.equal(result.failure?.check, "snapshot-missing-duplicate-or-order");
    assert(result.missing + result.duplicateIds + result.orderErrors > 0, corrupt);
    if (corrupt === "missing") assert.equal(result.missing, 1);
    if (corrupt === "duplicate") assert.equal(result.duplicateIds, 1);
    if (corrupt === "order") assert.equal(result.orderErrors, 1);
    assert.equal(result.concurrentSendSuccess, true); assert.equal(result.correctnessVerification, "NOT VERIFIED");
  }
});

test("paging and concurrent-submission failures remain structured and all admitted work settles", async () => {
  const f = fixture({ failPage: 151 }), partial = await f.run();
  assert.equal(partial.successful, false); assert.equal(partial.partial, true); assert.equal(partial.pages, 150);
  assert.equal(partial.traversalComplete, false); assert(partial.missing > 0); assert.equal(partial.missingCountScope, "remaining-in-incomplete-traversal");
  assert.equal(partial.concurrentSendSuccess, true); assert.equal(partial.failure?.phase, "history-pagination"); assert.deepEqual(f.waits, [60000]);
  const rejected = await fixture({ rejectConcurrent: true }).run();
  assert.equal(rejected.successful, false); assert.equal(rejected.concurrentSendSuccess, false); assert.equal(rejected.failure?.check, "concurrent-send-success");
  const hidden = await fixture({ corrupt: "latest" }).run();
  assert.equal(hidden.successful, false); assert.equal(hidden.missing, 0); assert.equal(hidden.concurrentArrivalVisible, false); assert.equal(hidden.failure?.check, "concurrent-arrival-in-latest-page");
});
