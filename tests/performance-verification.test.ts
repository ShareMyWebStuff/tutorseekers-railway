import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import type { MessagingMessage } from "../shared/messaging.js";
import type { PerformanceContext } from "../benchmarks/performance/context.js";
import { verifyPerformanceCommitBatches, type PerformanceCommitAttempt } from "../benchmarks/performance/reliability.js";
import { createPerformanceNotificationWorkers, createPerformanceEmailProvider, type NotificationQueueSnapshot } from "../benchmarks/performance/notification-load.js";
import { runMixedPerformance } from "../benchmarks/performance/runner.js";
import { parsePerformanceConfig } from "../benchmarks/performance/config.js";
import { PerformanceMetrics } from "../benchmarks/performance/metrics.js";

const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const conversationId = uuid(999999), senderUserId = uuid(999998), recipientUserId = uuid(999997);
const queue: NotificationQueueSnapshot = { pushPending: 0, pushLeased: 0, emailPendingIntents: 0, emailProcessingIntents: 0, emailPendingBatches: 0, emailLeasedBatches: 0, oldestEligiblePushAgeSeconds: 0, oldestEligibleEmailAgeSeconds: 0 };
function fixture(count: number, options: Readonly<{ badRows?: boolean; abortBatch?: number; duplicateKey?: boolean; tooManyRows?: boolean; unseenOrdinal?: number; failHistory?: boolean; abortHistory?: boolean }> = {}) {
  const controller = new AbortController(), attempts: PerformanceCommitAttempt[] = Array.from({ length: count }, (_, index) => ({ key: uuid(index + 1), responseId: uuid(index + 100001), conversationId, senderUserId, recipientUserId }));
  if (options.badRows) { attempts[0] = { ...attempts[0], responseId: uuid(500000) }; attempts[4] = { ...attempts[4], responseId: undefined }; }
  if (options.duplicateKey) attempts[1000] = { ...attempts[1000], key: attempts[0].key };
  let queries = 0, maximumKeys = 0, lookups = 0, syncs = 0, histories = 0;
  const client = {
    hasReceived(id: string, messageId: string) { assert.equal(id, conversationId); lookups++; if (options.unseenOrdinal && messageId === uuid(100000 + options.unseenOrdinal)) return false; return !options.badRows || ![uuid(100006), uuid(100007)].includes(messageId); },
    async sync() { syncs++; return { version: 2 as const, nextCursor: "synthetic", hasMore: false, requiresFullSync: false, changes: [] }; },
    async history(id: string) { assert.equal(id, conversationId); histories++; if (options.failHistory) throw new Error("Controlled recovery failure."); if (options.abortHistory) controller.abort(); return { items: [{ id: uuid(100006), conversationId } as MessagingMessage], nextCursor: null }; },
  };
  const pool = { async query(sql: string, values: unknown[]) {
    assert.match(sql, /sender\."userId"/); assert.match(sql, /LIMIT 2001/);
    const keys = values[0] as string[]; assert(keys.length <= 1000); maximumKeys = Math.max(maximumKeys, keys.length); queries++;
    if (queries === options.abortBatch) controller.abort();
    const rows = keys.flatMap(key => {
      const ordinal = Number(key.slice(-12)), row = { id: uuid(ordinal + 100000), clientMessageId: key, conversationId, senderUserId };
      if (options.badRows && ordinal === 2) return [];
      if (options.badRows && ordinal === 3) return [row, { ...row, id: uuid(600000) }];
      if (options.badRows && ordinal === 4) return [{ ...row, conversationId: uuid(888888) }];
      return [row];
    }).reverse();
    return { rows: options.tooManyRows ? Array.from({ length: 2001 }, () => rows[0]) : rows };
  } } as unknown as Pool;
  return { attempts, controller, async run() { return verifyPerformanceCommitBatches({ pool, attempts, clients: new Map([[recipientUserId, client]]), signal: controller.signal }); }, stats: () => ({ queries, maximumKeys, lookups, syncs, histories }) };
}

test("50000 settled attempts retain only1000-key batches and use direct conversation-qualified event lookup", async () => {
  const f = fixture(50000), result = await f.run();
  assert.equal(result.complete, true); assert.equal(result.committedRows, 50000); assert.equal(result.processedAttempts, 50000);
  assert.equal(result.batches, 50); assert.equal(result.maximumBatchKeys, 1000); assert.equal(result.maximumBatchRows, 1000); assert.equal(result.maximumUnseenIds, 0);
  assert.equal(result.missingSuccessfulCommits + result.duplicatePersisted + result.unexpectedPersistedScope + result.missingAfterReconciliation + result.verificationErrors, 0);
  assert.deepEqual(f.stats(), { queries: 50, maximumKeys: 1000, lookups: 50000, syncs: 0, histories: 0 });
});

test("streamed verification detects exact response mismatches, omission, duplicate and wrong-scope rows while retaining response-after-commit work", async () => {
  const f = fixture(2005, { badRows: true }), result = await f.run();
  assert.equal(result.complete, true); assert.equal(result.committedRows, 2004);
  assert.equal(result.missingSuccessfulCommits, 3); assert.equal(result.duplicatePersisted, 1); assert.equal(result.unexpectedPersistedScope, 1);
  assert.equal(result.maximumUnseenIds, 2); assert.equal(result.recoveredCommitted, 1); assert.equal(result.missingAfterReconciliation, 1);
  assert.equal(f.stats().histories, 1); assert.equal(f.stats().syncs, 1); assert.equal(result.verificationErrors, 0);
});

test("verification stops admitting batches after cancellation, repeated logical keys or duplicate-row explosion", async () => {
  const cancelled = fixture(5000, { abortBatch: 2 }), result = await cancelled.run();
  assert.equal(result.complete, false); assert.equal(result.cancelled, true); assert.equal(result.verificationErrors, 1);
  assert.equal(result.processedAttempts, 1000); assert.equal(result.committedRows, 1000); assert.equal(cancelled.stats().queries, 2);
  const repeated = fixture(2000, { duplicateKey: true }), duplicate = await repeated.run();
  assert.equal(duplicate.complete, false); assert.equal(duplicate.verificationErrors, 1); assert.equal(repeated.stats().queries, 1);
  const overflow = await fixture(1000, { tooManyRows: true }).run();
  assert.equal(overflow.complete, false); assert.equal(overflow.maximumBatchRows, 2001); assert.equal(overflow.verificationErrors, 1);
  for (const recovery of [{ failHistory: true }, { abortHistory: true }]) {
    const f = fixture(3000, { unseenOrdinal: 1001, ...recovery }), incomplete = await f.run();
    assert.equal(incomplete.complete, false); assert.equal(incomplete.committedRows, 2000); assert.equal(incomplete.verificationErrors, 1);
    assert.equal(f.stats().queries, 2); assert.equal(f.stats().histories, 1);
  }
});

function mixedFixture(scenario: "load" | "soak" | "idle", signal: AbortSignal, query: Pool["query"], withParticipants = false) {
  const config = parsePerformanceConfig(["--scenario", scenario, "--users", "2", "--steady-seconds", "12", "--connection-seconds", "1", "--messages-per-second", "0"]);
  const clients = new Map([senderUserId, recipientUserId].map(userId => [userId, { userId,
    diagnostics: () => ({ connected: true, closed: false, unauthorized: 0, invalidEvents: 0, duplicates: 0, presenceSnapshots: 0, presenceChanges: 0 }),
    async unread() { return { unreadMessages: "0", unreadConversations: "0" }; },
  }]));
  const context = { config, signal, pool: { query }, async databaseSample() { return { active: 0, idle: 0, total: 0, lockWaits: 0 }; } } as unknown as PerformanceContext;
  const pairs = withParticipants ? [{ conversationId, senderUserId, recipientUserId, senderIdentityId: senderUserId, recipientIdentityId: recipientUserId }] : [];
  const cohort = { clients, pairs, metrics: new PerformanceMetrics(), setup: {}, typingStarts: new Map() } as unknown as Parameters<typeof runMixedPerformance>[1];
  return { context, cohort };
}

test("abort during final unread verification marks the entire result partial and stops further account checks", async t => {
  let time = 0, queries = 0; t.mock.method(performance, "now", () => time += 1000);
  const controller = new AbortController();
  const query = (async () => { queries++; controller.abort(); return { rows: [{ unreadMessages: "0", unreadConversations: "0" }] }; }) as unknown as Pool["query"];
  const f = mixedFixture("idle", controller.signal, query, true), result = await runMixedPerformance(f.context, f.cohort);
  assert.equal(result.partial, true); assert.equal(result.successful, false); assert.equal(result.correctnessVerification, "NOT VERIFIED");
  assert.equal(result.completedMessagesPerSecond, null); assert.equal(result.correctness.unreadChecksCompleted, 0); assert.equal(queries, 1);
  assert.equal(result.executionFailure, "resource-ceiling-or-operator-abort-during-verification");
});

test("load and soak observe queues serially every5s plus endpoints without providers or worker drain", async t => {
  let time = 0; t.mock.method(performance, "now", () => time += 100);
  for (const scenario of ["load", "soak"] as const) {
    let queries = 0, active = 0, maximumActive = 0;
    const query = (async (sql: string) => { assert(sql.includes('AS "pushPending"')); queries++; active++; maximumActive = Math.max(maximumActive, active); await Promise.resolve(); active--; return { rows: [queue] }; }) as unknown as Pool["query"];
    const f = mixedFixture(scenario, new AbortController().signal, query), result = await runMixedPerformance(f.context, f.cohort);
    assert(result.notificationQueues); assert.equal(result.notificationQueues.sampleIntervalMs, 5000); assert.equal(maximumActive, 1);
    assert(queries >= 3 && queries <= 5); assert.equal(result.notificationQueues.samples.length, queries);
    assert.match(result.notificationQueues.scheduling, /passive-observation-only/); assert.equal(result.notificationQueues.externalProviderCalls, 0);
    assert.deepEqual(result.notificationQueues.recovery, { status: "NOT TESTED", reason: "passive-observation-with-workers-disabled" });
  }
});

test("initial drain query failures and backlog ceilings still stop every actual processor owner", async () => {
  for (const reject of [true, false]) {
    const pool = { async query() { if (reject) throw new Error("Controlled initial queue failure."); return { rows: [{ ...queue, emailPendingIntents: 2 }] }; } } as unknown as Pool;
    const capture = createPerformanceEmailProvider(), workers = createPerformanceNotificationWorkers({ pool, workers: 2, maxPending: 1,
      email: { provider: capture.provider, addressHashKey: Buffer.alloc(32, 1).toString("base64url"), from: "Synthetic <capture@example.test>", baseUrl: "http://127.0.0.1:3100" } });
    try { await assert.rejects(workers.drain()); assert.equal(workers.diagnostics().stopped, true); assert(workers.diagnostics().email.every(owner => owner.stopped && !owner.running)); assert.equal(capture.diagnostics().physicalRequests, 0); }
    finally { await workers.stop(); capture.close(); }
  }
});
