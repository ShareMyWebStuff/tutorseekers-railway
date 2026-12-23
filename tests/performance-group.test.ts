import assert from "node:assert/strict";
import test from "node:test";
import { PerformanceClientError } from "../benchmarks/performance/client";
import {
  assertGroupPage,
  groupConfig,
  groupObjectives,
  groupSizes,
  GroupMetrics,
  throughput,
  verifyGroupOrder,
} from "../benchmarks/performance/group-model";

const endpoints = ["--url", "http://127.0.0.1:3100", "--realtime-url", "http://127.0.0.1:3101"];
test("group profiles enforce loopback, distinct endpoints, fixed cohort and explicit high-load ceiling", () => {
  assert.throws(() => groupConfig([]));
  for (const args of [
    ["--url", "https://example.org", ...endpoints.slice(2)],
    [...endpoints.slice(0, 3), endpoints[1]],
    [...endpoints, "--level", "unknown"],
    [...endpoints, "--users", "100"],
    [...endpoints, "--run", "abcd"],
    [...endpoints, "--profile", "medium"],
    [...endpoints, "--level", "growth", "--max-users", "250"],
    [...endpoints, "--level", "extended", "--high-load", "--max-users", "500"],
    [...endpoints, "--steady-seconds", "31"],
    [...endpoints, "--messages-per-second", "2"],
  ])
    assert.throws(() => groupConfig(args));
  const growth = groupConfig([...endpoints, "--level", "growth", "--high-load", "--max-users", "250"]);
  assert.equal(growth.users, 250);
  assert.equal(groupSizes[growth.profile][0], 1000);
  assert.equal(groupConfig([...endpoints, "--level", "soak"]).steadySeconds, 900);
});
test("group snapshots keep failures and limits in the denominator, separate latency samples and omit exception details", async () => {
  const m = new GroupMetrics();
  for (let i = 1; i <= 100; i++) m.record("submission", i - 0.1);
  await m.measure("read", async () => true);
  for (const error of [
    new PerformanceClientError(429),
    new PerformanceClientError(503),
    new PerformanceClientError(0, 0, "http", true),
    Error("private data"),
  ]) {
    await assert.rejects(
      m.measure("read", async () => {
        throw error;
      }),
    );
  }
  const r = JSON.parse(JSON.stringify(m.snapshot()));
  assert.deepEqual([r.attempts, r.successes, r.failed, r.rejected, r.timeouts, r.unexpectedRate], [5, 1, 2, 1, 1, 0.6]);
  assert.equal(r.latency.read.samples, 1);
  const h = r.latency.submission;
  assert.deepEqual([h.samples, h.p50Ms, h.p95Ms, h.p99Ms], [100, 50, 95, 99]);
  assert(!JSON.stringify(r).includes("private data"));
  assert.equal(throughput(5, 2500), 2);
  assert.throws(() => throughput(10, 0));
});
test("unobserved objectives remain unexecuted and equality misses strict limits", () => {
  const metrics = new GroupMetrics();
  metrics.record("read", 200);
  metrics.record("submission", 299);
  const rows = groupObjectives(metrics.snapshot());
  assert.equal(rows.find((row) => row.name === "read")?.result, "FAIL");
  assert.equal(rows.find((row) => row.name === "submission")?.result, "PASS");
  assert.equal(rows.find((row) => row.name === "visibility")?.result, "NOT EXECUTED");
});

test("group witnesses reject duplicate, misplaced, missing and reversed messages across overlapping pages", () => {
  const item = { id: "one", body: "Lesson A sample" };
  assertGroupPage("A", { room: { id: "A" }, items: [item] });
  assert.throws(() => assertGroupPage("B", { room: { id: "A" }, items: [] }));
  assert.throws(() => assertGroupPage("B", { room: { id: "B" }, items: [item] }));
  assert.throws(() => assertGroupPage("A", { room: { id: "A" }, items: [item, item] }));
  const positions = new Map([
    ["one", 1],
    ["two", 3],
    ["three", 4],
  ]);
  verifyGroupOrder(
    [
      ["one", "two"],
      ["two", "three"],
    ],
    positions,
  );
  for (const page of [["one", "one"], ["two", "one"], ["absent"]])
    assert.throws(() => verifyGroupOrder([page], positions));
});
