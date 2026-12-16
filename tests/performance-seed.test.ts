import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { createPerformanceSeedModel, performanceFixtureId, performanceProfiles, performanceRunHex, type PerformanceProfile } from "../benchmarks/performance/seed-model.js";
import { seedPerformanceDataset } from "../benchmarks/performance/seed.js";
import { collectPerformanceSqlPlans, createPerformanceQueryCapture, sanitizePerformancePlan } from "../benchmarks/performance/sql-plans.js";

const runId = "ea760528-37ed-4a6b-bf65-1ae46b544014", schema = `perf_${performanceRunHex(runId)}`;
const options = { profile: "small" as const, seed: "repeatable-fictional-fixture", runId, sampleUsers: 40, passwordHash: "synthetic-hash-never-a-plaintext-password" };

test("performance profiles preserve the requested exact dataset sizes", () => {
  assert.deepEqual(performanceProfiles, { small: { users: 100, conversations: 200, messages: 2_000 }, medium: { users: 10_000, conversations: 10_000, messages: 100_000 }, large: { users: 100_000, conversations: 100_000, messages: 1_000_000 } });
  for (const profile of ["small", "medium", "large"] as const) {
    const model = createPerformanceSeedModel({ ...options, profile });
    const hot = model.conversation(0), ordinaryCount = model.counts.conversations - 1;
    const ordinary = Math.floor((model.counts.messages - hot.messages) / ordinaryCount), extras = (model.counts.messages - hot.messages) % ordinaryCount;
    assert.equal(hot.messages, profile === "small" ? 10 : 10_000);
    assert.equal(model.conversation(1).messages, ordinary + (extras > 0 ? 1 : 0));
    assert.equal(model.conversation(model.counts.conversations - 1).messages, ordinary);
    assert.equal(hot.messages + ordinary * ordinaryCount + extras, model.counts.messages);
  }
});

test("fixture identifiers are deterministic UUIDs scoped by both run and seed", () => {
  const first = createPerformanceSeedModel(options), again = createPerformanceSeedModel(options);
  assert.deepEqual(first.actors, again.actors); assert.deepEqual(first.conversation(37), again.conversation(37));
  assert.equal(first.schema, schema);
  const value = performanceFixtureId(runId, options.seed, "identity", 123);
  assert.match(value, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(value, performanceFixtureId(runId, "another-seed", "identity", 123));
  assert.notEqual(value, performanceFixtureId("fa760528-37ed-4a6b-bf65-1ae46b544014", options.seed, "identity", 123));
  assert.notEqual(value, performanceFixtureId(runId, options.seed, "user", 123));
});

test("small streaming model includes skew, unread-policy candidates and valid supervised arrangements", () => {
  const model = createPerformanceSeedModel(options);
  let messages = 0, supervised = 0, inactive = 0, hot = 0;
  const usedUsers = new Set<string>();
  for (let index = 0; index < model.counts.conversations; index++) {
    const entry = model.conversation(index); messages += entry.messages;
    usedUsers.add(entry.sender.userId); usedUsers.add(entry.recipient.userId);
    assert.equal(entry.recipient.role, "tutor"); assert.equal(entry.recipient.age, "adult");
    assert.equal(entry.sender.messagingStatus, "enabled");
    if (entry.guardian) {
      supervised++; usedUsers.add(entry.guardian.userId); assert.equal(entry.sender.age, "under_18"); assert.equal(entry.guardian.role, "parent_guardian");
      assert.equal(model.relationship(entry.sender)?.guardian.userId, entry.guardian.userId);
    } else assert.equal(entry.sender.age, "adult");
    if (entry.status !== "active") inactive++;
    if (entry.sender.index === 0) hot++;
  }
  assert.equal(messages, 2_000); assert(supervised > 0); assert(inactive > 0); assert(hot >= 10);
  assert(!usedUsers.has(model.actor(4).userId)); assert(!usedUsers.has(model.actor(5).userId));
  assert(usedUsers.size < model.counts.users);
  for (const pair of model.pairs) {
    assert(model.actors.some((actor) => actor.userId === pair.senderUserId));
    assert(model.actors.some((actor) => actor.userId === pair.recipientUserId));
    assert.notEqual(pair.conversationId, model.conversation(2).id);
  }
});

test("large model retains only bounded actor and pairing handles", () => {
  const model = createPerformanceSeedModel({ ...options, profile: "large", sampleUsers: 5_000 });
  assert.equal(model.actors.length, 5_000); assert(model.pairs.length <= 5_000);
  const last = model.conversation(99_999); assert.equal(last.index, 99_999); assert(last.messages > 0);
  assert.equal(model.actor(99_999).index, 99_999);
  assert.throws(() => model.actor(100_000)); assert.throws(() => model.conversation(100_000));
});

test("conversation seeding limits trigger pressure independently of the bulk account batch", () => {
  const bulk = createPerformanceSeedModel({ ...options, profile: "medium", batchSize: 1_000 });
  assert.equal(bulk.batchSize, 1_000); assert.equal(bulk.conversationBatchSize, 50);
  assert.equal(createPerformanceSeedModel({ ...options, batchSize: 8 }).conversationBatchSize, 8);
});

test("invalid sizes, identifiers and seed inputs fail before dataset allocation", () => {
  for (const sampleUsers of [0, 9, 101, 5_001, 10.5]) assert.throws(() => createPerformanceSeedModel({ ...options, sampleUsers }));
  for (const batchSize of [0, -1, 1_001, 1.5]) assert.throws(() => createPerformanceSeedModel({ ...options, batchSize }));
  for (const runId of ["public", "../other", "a".repeat(31), "g".repeat(32)]) assert.throws(() => createPerformanceSeedModel({ ...options, runId }));
  for (const seed of ["", "x".repeat(129), "line\nchange"]) assert.throws(() => createPerformanceSeedModel({ ...options, seed }));
  assert.throws(() => createPerformanceSeedModel({ ...options, profile: "unknown" as PerformanceProfile }));
});

type FakeOptions = { schema?: string; replicationRole?: string; disabled?: number; localTables?: number; empty?: boolean };
function fakePool(settings: FakeOptions = {}) {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  let releases = 0, connections = 0;
  const query = async (text: string, values: readonly unknown[] = []) => {
    calls.push({ text, values });
    const rows = text.includes("current_schema()") ? [{ schema: settings.schema ?? schema, replicationRole: settings.replicationRole ?? "origin", disabled: settings.disabled ?? 0, localTables: settings.localTables ?? 12 }]
      : text.includes("AS empty") ? [{ empty: settings.empty ?? true }]
      : text.startsWith("EXPLAIN") ? [{ "QUERY PLAN": [{ Plan: { "Node Type": "Index Scan", "Relation Name": "message", "Index Name": "message_conversation_sequence_key", "Actual Rows": 50, "Actual Loops": 1, "Shared Hit Blocks": 8 }, "Planning Time": 0.2, "Execution Time": 0.4 }] }]
      : [];
    return { rows, rowCount: rows.length, command: "SELECT", oid: 0, fields: [] };
  };
  const pool = { query, async connect() { connections++; return { query, release() { releases++; } }; } } as unknown as Pool;
  return { pool, calls, releases: () => releases, connections: () => connections };
}

test("aborted and malformed seed requests never acquire a connection", async () => {
  const database = fakePool(); const controller = new AbortController(); controller.abort();
  await assert.rejects(seedPerformanceDataset(database.pool, { ...options, signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(seedPerformanceDataset(database.pool, { ...options, passwordHash: "plaintext" }));
  assert.equal(database.connections(), 0);
});

test("seed refuses public, disabled-trigger and replica-mode schemas before DML", async () => {
  for (const settings of [{ schema: "public" }, { disabled: 1 }, { replicationRole: "replica" }, { localTables: 11 }]) {
    const database = fakePool(settings);
    await assert.rejects(seedPerformanceDataset(database.pool, options), /fully migrated private schema/);
    assert.equal(database.calls.filter((call) => /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP)\b/i.test(call.text)).length, 0);
    assert.equal(database.calls.at(-1)?.text, "ROLLBACK"); assert.equal(database.releases(), 1);
  }
});

test("seed never adopts existing rows or silently clears a previous fixture", async () => {
  const database = fakePool({ empty: false });
  await assert.rejects(seedPerformanceDataset(database.pool, options), /nonempty schema/);
  assert(!database.calls.some((call) => /\b(?:INSERT|DELETE|TRUNCATE|DROP)\b/.test(call.text)));
  assert.equal(database.calls.at(-1)?.text, "ROLLBACK"); assert.equal(database.releases(), 1);
});

test("plan sanitization preserves measured buffers and timings without conditions or values", () => {
  const plan = sanitizePerformancePlan([{ Plan: { "Node Type": "Nested Loop", "Plan Rows": 30, "Actual Rows": 20, "Actual Loops": 1,
    "Actual Total Time": 4.1, "Shared Hit Blocks": 12, "Temp Written Blocks": 3, Filter: "secret@example.test", "Output": ["private-token"],
    Plans: [{ "Node Type": "Index Scan", "Relation Name": "message", "Index Name": "message_conversation_sequence_key", "Actual Rows": 2, "Actual Loops": 20, "Index Cond": "private-actor-id" }] },
    "Planning Time": 0.2, "Execution Time": 4.2, Triggers: [{ "Trigger Name": "messaging_message_guard", Calls: 1, Time: 0.1 }], Settings: { secret: "private-environment" },
    JIT: { Functions: 12, Options: { private: "private-jit-option" }, Timing: { Generation: 0.2, Inlining: 0, Optimization: 0.4, Emission: 1.1, Total: 1.7, private: "private-jit-timing" }, private: "private-jit-data" } }]);
  assert.equal(plan.nodes[0].sharedHitBlocks, 12); assert.equal(plan.nodes[0].tempWrittenBlocks, 3); assert.equal(plan.nodes[1].loops, 20);
  assert.equal(plan.executionMs, 4.2); assert.equal(plan.triggers?.[0].calls, 1);
  assert.deepEqual(plan.jit, { functions: 12, generationMs: 0.2, inliningMs: 0, optimizationMs: 0.4, emissionMs: 1.1, totalMs: 1.7 });
  const encoded = JSON.stringify(plan);
  for (const forbidden of ["secret@example.test", "private-token", "private-actor-id", "private-environment", "private-jit-option", "private-jit-timing", "private-jit-data", "Index Cond", "Filter"]) assert(!encoded.includes(forbidden));
  assert.equal(sanitizePerformancePlan([{ Plan: { "Node Type": "Result" }, JIT: { Functions: "private-functions", Timing: { Generation: "private-generation", Total: NaN } } }]).jit, undefined);
  assert.throws(() => sanitizePerformancePlan([{ Plan: { "Node Type": "malformed<private>" } }]));
});

test("capture uses actual SQL and plan collector rolls back reads and plan-only writes", async () => {
  const database = fakePool(), capture = createPerformanceQueryCapture(database.pool);
  await capture.run("history-hot", () => capture.pool.query('SELECT id FROM message WHERE "conversationId"=$1 ORDER BY sequence DESC LIMIT 50', ["private-conversation"]));
  await capture.run("send-hot", () => capture.pool.query('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=$1', ["private-conversation"]));
  assert.equal(capture.privateQueries()[0].values[0], "private-conversation");
  assert.equal(capture.metrics().length, 2);
  const plans = await collectPerformanceSqlPlans(database.pool, capture, { schema });
  assert.deepEqual(plans.map((plan) => [plan.status, plan.analyzed]), [["passed", true], ["passed", false]]);
  assert(database.calls.some((call) => call.text.startsWith("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT")));
  assert(database.calls.some((call) => call.text.startsWith("EXPLAIN (FORMAT JSON) UPDATE")));
  assert.equal(database.calls.filter((call) => call.text === `SET LOCAL search_path="${schema}",pg_catalog`).length, 2);
  assert.equal(database.calls.filter((call) => call.text === "ROLLBACK").length, 2);
  assert.equal(database.releases(), 2); assert(!JSON.stringify(plans).includes("private-conversation"));
});

test("SQL capture bounds fail visibly instead of producing an incomplete success report", async () => {
  const database = fakePool(), capture = createPerformanceQueryCapture(database.pool, { maxQueries: 1 });
  await capture.run("first", () => capture.pool.query("SELECT 1"));
  await capture.run("second", () => capture.pool.query("SELECT 2"));
  assert.equal(capture.truncated, true);
  await assert.rejects(collectPerformanceSqlPlans(database.pool, capture, { schema }), /reached its bound/);
  assert.equal(database.connections(), 0);
});

test("SQL plans refuse a mismatched schema without executing captured statements", async () => {
  const database = fakePool({ schema: "public" }), capture = createPerformanceQueryCapture(database.pool);
  await capture.run("history", () => capture.pool.query("SELECT 1"));
  const reports = await collectPerformanceSqlPlans(database.pool, capture, { schema });
  assert.equal(reports[0].status, "failed"); assert.equal(reports[0].errorCode, "PLAN_UNAVAILABLE");
  assert(!database.calls.some((call) => call.text.startsWith("EXPLAIN")));
  assert.equal(database.calls.at(-1)?.text, "ROLLBACK"); assert.equal(database.releases(), 1);
});
