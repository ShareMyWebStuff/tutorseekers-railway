import assert from "node:assert/strict";
import { parsePerformanceConfig } from "./config";
import { LatencyHistogram } from "./metrics";
import { PerformanceClientError } from "./client";

const levels = {
  smoke: [10, 30, 1, "small"],
  baseline: [50, 120, 2, "small"],
  moderate: [100, 180, 4, "medium"],
  growth: [250, 180, 6, "medium"],
  load: [500, 300, 10, "large"],
  extended: [1000, 300, 15, "large"],
  burst: [100, 30, 10, "medium"],
  soak: [50, 900, 1, "small"],
} as const;
export const groupSizes = { small: [100, 10, 1200], medium: [1000, 100, 25000], large: [10000, 500, 100000] } as const;

export function groupConfig(args: string[]) {
  const i = args.indexOf("--level");
  const level = i < 0 ? "smoke" : args[i + 1];
  assert(Object.hasOwn(levels, level), "Unknown group level");
  const rest = i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
  assert(rest.includes("--url") && rest.includes("--realtime-url"), "Supply both owned loopback endpoints");
  assert(
    !rest.some((key) =>
      [
        "--scenario",
        "--allow-chaos",
        "--run",
        "--second-realtime-url",
        "--connection-seconds",
        "--enforce-targets",
      ].includes(key),
    ),
  );
  const [users, seconds, rate, profile] = levels[level as keyof typeof levels];
  const config = parsePerformanceConfig([
    "--scenario",
    "smoke",
    "--profile",
    profile,
    "--users",
    String(users),
    "--prepared-sessions",
    "--ramp-seconds",
    String(Math.ceil(users / 5)),
    ...rest,
    ...(rest.includes("--steady-seconds") ? [] : ["--steady-seconds", String(seconds)]),
    ...(rest.includes("--messages-per-second") ? [] : ["--messages-per-second", String(rate)]),
  ]);
  assert(
    config.messagesPerSecond > 0 &&
      config.messagesPerSecond <= rate &&
      config.steadySeconds >= 4 &&
      config.steadySeconds <= seconds,
  );
  assert(config.messagesPerSecond * config.steadySeconds <= 5000);
  assert(config.maxInFlight >= 4 && config.maxInFlight <= 100);
  return { ...config, level };
}

export class GroupMetrics {
  readonly series = new Map<string, LatencyHistogram>();
  attempts = 0;
  successes = 0;
  timeouts = 0;
  rejected = 0;
  failed = 0;
  readonly errors: Record<string, number> = {};
  record(key: string, ms: number) {
    let histogram = this.series.get(key);
    if (!histogram) {
      histogram = new LatencyHistogram();
      this.series.set(key, histogram);
    }
    histogram.record(ms);
  }
  async measure<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const start = performance.now();
    this.attempts++;
    try {
      const result = await operation();
      this.record(key, performance.now() - start);
      this.successes++;
      return result;
    } catch (error) {
      const code =
        error instanceof PerformanceClientError
          ? error.timedOut ? "timeout" : error.status || error.category
          : error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "assertion";
      const label = key + "." + code;
      this.errors[label] = (this.errors[label] ?? 0) + 1;
      if (code === 429) this.rejected++;
      else if (code === "timeout") this.timeouts++;
      else this.failed++;
      throw error;
    }
  }
  snapshot() {
    const { attempts, successes, failed, rejected, timeouts, errors } = this;
    return {
      attempts,
      successes,
      failed,
      rejected,
      timeouts,
      errors,
      unexpectedRate: attempts ? (failed + timeouts) / attempts : null,
      latency: Object.fromEntries([...this.series].map(([name, h]) => [name, h.snapshot()])),
    };
  }
}
// Local objectives are reported independently of the CI correctness gate.
export function groupObjectives(summary: ReturnType<GroupMetrics["snapshot"]>) {
  const limits = {
    submission: 300,
    visibility: 1000,
    history: 500,
    older: 500,
    directory: 500,
    search: 750,
    reaction: 300,
    read: 200,
    edit: 400,
    bookmark: 300,
    pinUpdate: 400,
    monitor: 250,
    typingAck: 1000,
  };
  return [
    ...Object.entries(limits).map(([name, limit]) => ({ name, limit, actual: summary.latency[name]?.p95Ms ?? null })),
    { name: "visibilityP99", limit: 2000, actual: summary.latency.visibility?.p99Ms ?? null },
  ].map((row) => ({ ...row, result: row.actual === null ? "NOT EXECUTED" : row.actual < row.limit ? "PASS" : "FAIL" }));
}

export function assertGroupPage(
  room: string,
  page: { room: { id: string }; items: readonly { id: string; body: string }[] },
) {
  assert.equal(page.room.id, room);
  const ids = new Set<string>();
  for (const item of page.items) {
    assert(!ids.has(item.id), "Duplicate visible message");
    ids.add(item.id);
    if (item.body.startsWith("Lesson ")) assert(item.body.startsWith("Lesson " + room + " "), "Cross-room content");
  }
}
export function verifyGroupOrder(pages: readonly string[][], positions: Map<string, number>) {
  for (const ids of pages) {
    let last = 0;
    for (const id of ids) {
      const sequence = positions.get(id);
      assert(sequence && sequence > last, "Unknown, repeated or out-of-order message");
      last = sequence;
    }
  }
}
export function throughput(completed: number, elapsedMs: number) {
  assert(Number.isInteger(completed) && completed >= 0 && Number.isFinite(elapsedMs) && elapsedMs > 0);
  return (completed * 1000) / elapsedMs;
}
