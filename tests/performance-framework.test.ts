import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, symlink, access, rm, unlink } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { parsePerformanceConfig } from "../benchmarks/performance/config.js";
import { LatencyHistogram, PerformanceMetrics, evaluateLatencyTargets } from "../benchmarks/performance/metrics.js";
import { performanceDatabaseUrl, localOrigin, runSchema, outputPath, ensurePerformanceDirectory, performanceRoot } from "../benchmarks/performance/safety.js";

test("performance controller rejects production, query overrides and non-test databases", () => {
  const valid = { PERF_DATABASE_URL: "postgresql://synthetic:fixture@127.0.0.1:64870/tutorseekers_performance_test", NODE_ENV: "test" as const };
  assert.equal(performanceDatabaseUrl(valid), valid.PERF_DATABASE_URL);
  for (const patch of [{ NODE_ENV: "production" as const }, { RAILWAY_SERVICE_ID: "service" }, { PERF_DATABASE_URL: valid.PERF_DATABASE_URL + "?options=x" }, { PERF_DATABASE_URL: valid.PERF_DATABASE_URL.replace("127.0.0.1", "database.example.test") }, { PERF_DATABASE_URL: valid.PERF_DATABASE_URL.replace("performance_test", "production") }]) assert.throws(() => performanceDatabaseUrl({ ...valid, ...patch }));
});
test("normal service ports, foreign targets and output traversal are rejected", () => {
  for (const origin of ["http://localhost:3000", "http://localhost:3001", "https://example.test", "http://user:pass@localhost:3100", "http://localhost:3100/path", "http://localhost:3100/?x=1"]) assert.throws(() => localOrigin(origin));
  assert.equal(localOrigin("http://127.0.0.1:3100"), "http://127.0.0.1:3100"); assert.throws(() => outputPath("../../src")); assert.throws(() => runSchema("../public"));
});
test("performance writes reject linked directories before creating descendants", async () => {
  const folder = outputPath(`guard-${randomUUID()}`), target = resolve(folder, "target"), alias = resolve(folder, "alias");
  await ensurePerformanceDirectory(folder); await mkdir(target);
  try {
    await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(() => ensurePerformanceDirectory(resolve(alias, "escaped")));
    await assert.rejects(() => access(resolve(target, "escaped")));
  } finally { try { await unlink(alias); } catch { /* A failed link creation leaves no link. */ } assert(!relative(performanceRoot, folder).startsWith("..")); await rm(folder, { recursive: true, force: true }); }
});
test("large load requires an explicit ceiling and opt-in; arbitrary arguments cannot weaken it", () => {
  assert.throws(() => parsePerformanceConfig(["--scenario", "load"]));
  assert.throws(() => parsePerformanceConfig(["--users", "500", "--max-users", "500"]));
  assert.throws(() => parsePerformanceConfig(["--users", "5001", "--max-users", "5000", "--high-load"]));
  assert.throws(() => parsePerformanceConfig(["--unknown", "value"]));
  const config = parsePerformanceConfig(["--scenario", "load", "--max-users", "1000", "--high-load"]); assert.equal(config.users, 1000); assert.equal(config.steadySeconds, 900); assert.equal(config.messagesPerSecond, 50);
});
test("latency tails use all bounded histogram observations with conservative millisecond bounds", () => {
  const histogram = new LatencyHistogram(); for (let index = 0; index < 10000; index++) histogram.record(index < 9500 ? 12.1 : 1000.2);
  assert.equal(histogram.percentile(.5), 13); assert.equal(histogram.percentile(.95), 13); assert.equal(histogram.percentile(.99), 1001); assert.equal(histogram.snapshot().samples, 10000);
  histogram.record(65000); assert.equal(histogram.snapshot().overflow, 1); assert.throws(() => histogram.record(NaN));
});
test("admission failures stay separate from unexpected failures and unknown labels stay bounded", () => {
  const metrics = new PerformanceMetrics(); metrics.record("http.send", 1); metrics.start(); metrics.record("http.send", 10, 200); metrics.record("http.send", 20, 429); metrics.record("http.send", 30, 503);
  for (let index = 0; index < 1000; index++) metrics.record(`user-${index}`, 1); metrics.stop(); metrics.record("http.send", 10000);
  const values = metrics.snapshot(); assert.equal(values["http.send"].samples, 1); assert.equal(values["http.send"].admissionRejected, 1); assert.equal(values["http.send"].unexpectedFailures, 1); assert.equal(Object.keys(values).length, 2);
  assert.equal(evaluateLatencyTargets(values, "fixture").find(row => row.metric === "http.send.p95Ms")?.status, "PASS"); assert.equal(evaluateLatencyTargets(values, "fixture").find(row => row.metric === "http.history.p95Ms")?.status, "NOT TESTED");
});
