import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationBenchmarkDistribution, notificationBenchmarkMaximum } from "../benchmarks/performance/notification-statistics.js";

test("notification benchmark aggregates every sustained delivery above the function argument limit", () => {
  const samples = Array.from({ length: 300_000 }, (_, index) => 1 + index % 1000);
  assert.deepEqual(notificationBenchmarkDistribution(samples), { samples: 300_000, medianMs: 500, p95Ms: 950, p99Ms: 990, maximumMs: 1000 });
  assert.equal(samples[0], 1); assert.equal(samples[1000], 1); assert.equal(samples.at(-1), 1000);
});

test("notification first-presentation maximum includes late threshold violations across a full sustained sample", () => {
  const samples = Array.from({ length: 300_000 }, () => 1);
  samples[samples.length - 1] = 999;
  assert.equal(notificationBenchmarkMaximum(samples), 999);
  samples[samples.length - 1] = 1000;
  const maximum = notificationBenchmarkMaximum(samples);
  assert.equal(maximum, 1000);
  assert.equal(maximum !== null && maximum < 1000, false);
});

test("notification statistics preserve empty, singleton and negative sample semantics", () => {
  assert.deepEqual(notificationBenchmarkDistribution([]), { samples: 0, medianMs: null, p95Ms: null, p99Ms: null, maximumMs: null });
  assert.deepEqual(notificationBenchmarkDistribution([7]), { samples: 1, medianMs: 7, p95Ms: 7, p99Ms: 7, maximumMs: 7 });
  assert.equal(notificationBenchmarkMaximum([-9, -2, -7]), -2);
});
