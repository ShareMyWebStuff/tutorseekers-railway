import assert from "node:assert/strict";

export type ResultStatus = "PASS" | "FAIL" | "NOT TESTED" | "BLOCKED";
export type PerformanceMetricOutcome = "ok" | "rate_limited" | "unexpected" | "cancelled" | "expected";
export class LatencyHistogram {
  private readonly bins = new Uint32Array(60_001);
  count = 0; totalMs = 0; minimumMs = Infinity; maximumMs = 0; overflow = 0;
  record(milliseconds: number) {
    assert(Number.isFinite(milliseconds) && milliseconds >= 0);
    const index = Math.min(this.bins.length - 1, Math.ceil(milliseconds));
    assert(this.bins[index] < 0xffff_ffff && this.count < Number.MAX_SAFE_INTEGER);
    this.bins[index]++; this.count++; this.totalMs += milliseconds;
    this.minimumMs = Math.min(this.minimumMs, milliseconds); this.maximumMs = Math.max(this.maximumMs, milliseconds);
    if (milliseconds > 60_000) this.overflow++;
  }
  percentile(fraction: number): number | null {
    assert(fraction > 0 && fraction <= 1); if (!this.count) return null;
    const rank = Math.ceil(this.count * fraction); let seen = 0;
    for (let index = 0; index < this.bins.length; index++) { seen += this.bins[index]; if (seen >= rank) return index === 60_000 && this.overflow ? Math.ceil(this.maximumMs) : index; }
    throw new Error("Invalid performance histogram count.");
  }
  snapshot() { return { samples: this.count, resolutionMs: 1, percentileKind: "conservative-upper-bound", p50Ms: this.percentile(0.5), p95Ms: this.percentile(0.95), p99Ms: this.percentile(0.99), minMs: this.count ? this.minimumMs : null, maxMs: this.count ? this.maximumMs : null, meanMs: this.count ? this.totalMs / this.count : null, overflow: this.overflow }; }
}
export const metricNames = ["auth.http", "auth.prepared", "page.messages", "http.conversations", "http.history", "http.older", "http.send", "http.read", "http.unread", "http.receipts", "http.delivery", "http.sync", "http.ticket", "http.preference", "socket.connect", "socket.delivery", "socket.typing", "socket.receipt", "socket.reconnect", "worker.push", "worker.email", "other"] as const;
export type MetricName = typeof metricNames[number];
export class PerformanceMetrics {
  private readonly data = new Map<MetricName, { latency: LatencyHistogram; requests: number; unexpectedFailures: number; admissionRejected: number; cancelled: number }>();
  private enabled = false;
  start() { this.enabled = true; }
  stop() { this.enabled = false; }
  record(name: string, durationMs: number, status = 200, expected: boolean | PerformanceMetricOutcome = false) {
    if (!this.enabled) return;
    const key: MetricName = (metricNames as readonly string[]).includes(name) ? name as MetricName : "other";
    let row = this.data.get(key); if (!row) { row = { latency: new LatencyHistogram(), requests: 0, unexpectedFailures: 0, admissionRejected: 0, cancelled: 0 }; this.data.set(key, row); }
    row.requests++;
    const outcome = typeof expected === "string" ? expected : expected ? "expected" : status === 429 ? "rate_limited" : status === 0 || status >= 400 ? "unexpected" : "ok";
    if (outcome === "rate_limited") row.admissionRejected++;
    else if (outcome === "unexpected") row.unexpectedFailures++;
    else if (outcome === "cancelled") row.cancelled++;
    if (outcome === "ok" && status > 0 && status < 400) row.latency.record(durationMs);
  }
  snapshot() { return Object.fromEntries([...this.data].map(([name, row]) => [name, { ...row.latency.snapshot(), latencyScope: "successful-observations-only", requests: row.requests, unexpectedFailures: row.unexpectedFailures, admissionRejected: row.admissionRejected, cancelled: row.cancelled }])); }
}
export type PerformanceTargetResult = Readonly<{ metric: string; target: string; actual: number | string | null; status: ResultStatus; evidence: string }>;
export function evaluateLatencyTargets(snapshot: ReturnType<PerformanceMetrics["snapshot"]>, evidence: string): PerformanceTargetResult[] {
  const targets = [["http.send", "p95Ms", 300], ["http.conversations", "p95Ms", 500], ["http.history", "p95Ms", 500], ["http.unread", "p95Ms", 200], ["socket.delivery", "p95Ms", 1000], ["socket.delivery", "p99Ms", 2000], ["socket.typing", "p95Ms", 1000], ["socket.receipt", "p95Ms", 1000]] as const;
  return targets.map(([name, percentile, limit]) => {
    const row = snapshot[name], actual = row?.[percentile] ?? null;
    return { metric: `${name}.${percentile}`, target: `<${limit} ms`, actual, status: actual === null ? "NOT TESTED" : actual < limit ? "PASS" : "FAIL", evidence };
  });
}
