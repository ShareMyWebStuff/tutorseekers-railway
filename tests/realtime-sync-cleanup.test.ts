import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthenticationStore } from "../realtime/src/auth/store.js";
import { createMessagingSyncCleanup } from "../realtime/src/auth/messaging-sync-cleanup.js";
import type { Logger } from "../realtime/src/logger.js";

const base: AuthenticationStore = { async consumeTicket() { return null; }, async validateSessions() { return new Map(); }, async cleanupExpiredTickets() {}, async readiness() { return true; }, async close() {} };
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("journal maintenance enforces its batch budget, yields and never overlaps", { timeout: 2000 }, async (t) => {
  let calls = 0, active = 0, peak = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let begin: () => void = () => {};
  const started = new Promise<void>((resolve) => { begin = resolve; });
  const cleanup = createMessagingSyncCleanup({ ...base, async cleanupMessagingSyncChanges(batch) { assert.equal(batch, 10); calls++; peak = Math.max(peak, ++active); begin(); if (calls === 1) await gate; active--; return 10; } }, { logger: quiet, intervalMs: 5, batchSize: 10, maximumBatches: 2 });
  t.after(async () => { release(); await cleanup.stop(); });
  cleanup.start(); cleanup.start();
  await started; await wait(20);
  assert.equal(calls, 1); assert.equal(peak, 1);
  const stopping = cleanup.stop(); release(); await stopping;
  await wait(15); assert.equal(calls, 1);
});

test("journal maintenance stops a pass at its finite budget and logs only totals", { timeout: 2000 }, async (t) => {
  const logs: unknown[] = [];
  let complete: () => void = () => {};
  const finished = new Promise<void>((resolve) => { complete = resolve; });
  let calls = 0;
  const cleanup = createMessagingSyncCleanup({ ...base, async cleanupMessagingSyncChanges() { calls++; return 10; } }, { logger: { ...quiet, info(event, fields) { logs.push({ event, fields }); complete(); } }, intervalMs: 5, batchSize: 10, maximumBatches: 2 });
  t.after(() => cleanup.stop()); cleanup.start(); await finished; await cleanup.stop();
  assert.equal(calls, 2);
  assert.deepEqual(Object.keys((logs[0] as { fields: object }).fields).sort(), ["batches", "budgetExhausted", "deleted", "durationMs"]);
  assert.match(JSON.stringify(logs), /"deleted":20/);
});

test("journal maintenance retries a failed pass later and handles stores without the optional method", { timeout: 2000 }, async (t) => {
  let calls = 0, warnings = 0;
  let complete: () => void = () => {};
  const recovered = new Promise<void>((resolve) => { complete = resolve; });
  const cleanup = createMessagingSyncCleanup({ ...base, async cleanupMessagingSyncChanges() { if (++calls === 1) throw new Error("private body and cursor"); complete(); return 0; } }, { logger: { ...quiet, warn(event, fields) { assert.equal(event, "messaging_sync_cleanup_failed"); assert.deepEqual(fields, { deleted: 0, batches: 0 }); warnings++; } }, intervalMs: 5 });
  t.after(() => cleanup.stop()); cleanup.start(); await recovered; await cleanup.stop(); assert.equal(calls, 2); assert.equal(warnings, 1);
  const optional = createMessagingSyncCleanup(base, { logger: quiet, intervalMs: 1 }); optional.start(); await optional.stop();
  for (const options of [{ batchSize: 0 }, { batchSize: 1001 }, { maximumBatches: 9 }, { intervalMs: 0 }]) assert.throws(() => createMessagingSyncCleanup(base, { logger: quiet, ...options }));
});

test("short sparse-user batches continue within the pass until zero or its fixed budget", { timeout: 2000 }, async (t) => {
  let calls = 0;
  let complete: () => void = () => {};
  const finished = new Promise<void>((resolve) => { complete = resolve; });
  const cleanup = createMessagingSyncCleanup({ ...base, async cleanupMessagingSyncChanges() { return [3, 2, 0][calls++] ?? 0; } }, { logger: { ...quiet, info(_event, fields) { assert.equal(fields?.deleted, 5); assert.equal(fields?.batches, 3); assert.equal(fields?.budgetExhausted, false); complete(); } }, intervalMs: 5, batchSize: 10 });
  t.after(() => cleanup.stop()); cleanup.start(); await finished; await cleanup.stop(); assert.equal(calls, 3);
});
