import assert from "node:assert/strict";

export const performanceTelemetryEvents = ["realtime_runtime_snapshot", "web_request_metrics", "web_database_metrics", "web_process_metrics"] as const;
export type PerformanceTelemetryEvent = typeof performanceTelemetryEvents[number];
export type PerformanceTelemetryInstance = "web-0" | "realtime-0" | "realtime-1";
export type PerformanceTelemetryRecord = Readonly<{ instance: PerformanceTelemetryInstance; event: PerformanceTelemetryEvent; at: number; metrics: Readonly<Record<string, unknown>> }>;
const instances = ["web-0", "realtime-0", "realtime-1"] as const;
const latencyBounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const;
const operations = ["sync", "draft-access", "recipients", "conversations", "create-conversation", "conversation", "summary", "messages", "send-message", "read", "delivery", "receipts", "archive", "unread"];
const statuses = ["2xx", "3xx", "4xx", "5xx", "other"];
const sqlKinds = ["select", "insert", "update", "delete", "begin", "commit", "rollback", "set", "other"];
const realtimeGroups = {
  network: ["sockets", "transports", "tcpConnections", "roomSubscriptions", "joinedRoomSubscriptions"],
  delivery: ["slowConsumers", "unavailableBuffers"],
  pool: ["total", "idle", "waiting", "max"],
  sessions: ["socketCount", "sessionCount", "expiryCount", "validationTimerActive", "expiryTimerActive"],
  listener: ["connectionCount", "notificationsReceived", "reconnectAttempts", "retryAttempt"],
  dispatcher: ["received", "processed", "rejected", "handlerFailures", "saturated", "reconciliations", "pending", "active", "reconciling"],
  typing: ["received", "rejected", "outgoing", "queries", "sources", "activeSources", "participants", "pending", "activeLookups", "expiryEntries"],
  presence: ["received", "rejected", "outgoing", "queries", "sources", "accounts", "subscriptions", "participants", "relationships", "pending", "activeLookups", "expiryEntries"],
  push: ["ready", "running", "inFlight", "queueDepth", "oldestPendingAgeSeconds", "claimed", "accepted", "suppressed", "expired", "retried", "failed", "databaseFailures", "rateLimited", "temporaryErrors", "configurationErrors", "permanentErrors"],
  email: ["ready", "running", "inFlight", "queueDepth", "oldestPendingAgeSeconds", "claimed", "accepted", "captured", "suppressed", "cancelled", "readCancelled", "deferred", "frequencyDeferred", "retried", "failed", "databaseFailures", "consolidatedMessages"],
} as const;
const booleanSuffixes = new Set(["validationTimerActive", "expiryTimerActive", "reconciling", "ready", "running"]);
const processNumbers = ["rssBytes", "heapUsedBytes", "heapTotalBytes", "externalBytes", "cpuPercent", "eventLoopSamples", "eventLoopP50Ms", "eventLoopP95Ms", "eventLoopP99Ms", "eventLoopMaxMs"];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum;
const count = (value: unknown, maximum = 1_000_000_000): value is number => number(value, maximum) && Number.isSafeInteger(value);
const oneOf = (value: unknown, values: readonly string[]): value is string => typeof value === "string" && values.includes(value);
const deepFreeze = <T>(value: T): T => { if (value && typeof value === "object") { for (const item of Object.values(value)) deepFreeze(item); Object.freeze(value); } return value; };

/** Bounded private stdout/stderr input. Only reconstructed known aggregates survive. */
export function createPerformanceTelemetry() {
  const limits = Object.freeze({ maximumRecords: 5000, maximumLineBytes: 64 * 1024, maximumStreams: 6 });
  const records: PerformanceTelemetryRecord[] = [];
  const counts = { receivedLines: 0, unsupportedLines: 0, malformedLines: 0, oversizedLines: 0, truncatedLines: 0, droppedRecords: 0, discardedFields: 0 };
  const observed = Object.fromEntries(instances.map(instance => [instance, Object.fromEntries(performanceTelemetryEvents.map(event => [event, 0]))])) as Record<PerformanceTelemetryInstance, Record<PerformanceTelemetryEvent, number>>;
  const streams = new Set<{ close(): void }>(); let maximumBufferedBytesSeen = 0;
  const increment = (field: keyof typeof counts, amount = 1) => { counts[field] = Math.min(Number.MAX_SAFE_INTEGER, counts[field] + amount); };
  const discardUnknown = (value: Record<string, unknown>, allowed: readonly string[]) => {
    increment("discardedFields", Object.keys(value).filter(key => !allowed.includes(key)).length);
  };
  const histogram = (value: unknown, extras: readonly string[] = []): Record<string, unknown> | null => {
    if (!object(value) || !count(value.count) || !number(value.totalMs) || !number(value.maximumMs, 3_600_000) || !Array.isArray(value.buckets) || value.buckets.length !== latencyBounds.length + 1 || !value.buckets.every(item => count(item)) || value.buckets.reduce((sum, item) => sum + item, 0) !== value.count) return null;
    discardUnknown(value, ["count", "totalMs", "maximumMs", "buckets", ...extras]);
    return { count: value.count, totalMs: value.totalMs, maximumMs: value.maximumMs, buckets: [...value.buckets] };
  };
  const boundsMatch = (value: unknown) => Array.isArray(value) && value.length === latencyBounds.length && value.every((entry, index) => entry === latencyBounds[index]);
  const sanitize = (event: PerformanceTelemetryEvent, value: Record<string, unknown>): Record<string, unknown> | null => {
    if (event === "web_request_metrics") {
      if (!boundsMatch(value.latencyBoundsMs) || !Array.isArray(value.operations) || value.operations.length > operations.length * statuses.length) return null;
      const rows: Record<string, unknown>[] = [], seen = new Set<string>();
      for (const row of value.operations) {
        if (!object(row) || !oneOf(row.operation, operations) || !oneOf(row.status, statuses)) { increment("discardedFields"); continue; }
        const metric = histogram(row, ["operation", "status"]), key = `${row.operation}:${row.status}`;
        if (!metric || seen.has(key)) { increment("discardedFields"); continue; }
        seen.add(key); rows.push({ operation: row.operation, status: row.status, ...metric });
      }
      discardUnknown(value, ["event", "operations", "latencyBoundsMs"]);
      return { operations: rows, latencyBoundsMs: [...latencyBounds] };
    }
    if (event === "web_database_metrics") {
      if (!boundsMatch(value.latencyBoundsMs) || !Array.isArray(value.queries) || value.queries.length > sqlKinds.length || !object(value.acquire) || !count(value.acquire.errors) || !count(value.rollbacks) || !Array.isArray(value.pools) || value.pools.length > 1) return null;
      const acquire = histogram(value.acquire, ["errors"]); if (!acquire) return null;
      const queries: Record<string, unknown>[] = [], pools: Record<string, unknown>[] = [], seen = new Set<string>();
      for (const row of value.queries) {
        if (!object(row) || !oneOf(row.kind, sqlKinds) || !count(row.errors) || !count(row.slow)) { increment("discardedFields"); continue; }
        const metric = histogram(row, ["kind", "errors", "slow"]);
        if (!metric || seen.has(row.kind)) { increment("discardedFields"); continue; }
        seen.add(row.kind); queries.push({ kind: row.kind, errors: row.errors, slow: row.slow, ...metric });
      }
      for (const pool of value.pools) {
        if (!object(pool) || pool.name !== "authentication" || !count(pool.total) || !count(pool.idle) || !count(pool.waiting)) { increment("discardedFields"); continue; }
        discardUnknown(pool, ["name", "total", "idle", "waiting"]); pools.push({ name: "authentication", total: pool.total, idle: pool.idle, waiting: pool.waiting });
      }
      discardUnknown(value, ["event", "queries", "acquire", "rollbacks", "pools", "latencyBoundsMs"]);
      return { queries, acquire: { ...acquire, errors: value.acquire.errors }, rollbacks: value.rollbacks, pools, latencyBoundsMs: [...latencyBounds] };
    }
    if (event === "web_process_metrics") {
      const fields = ["cpuCorePercent", "rssBytes", "heapUsedBytes", "eventLoopP95Ms", "eventLoopP99Ms"];
      if (!fields.every(field => number(value[field]))) return null;
      const metrics: Record<string, unknown> = {};
      for (const field of fields) metrics[field] = value[field];
      if (count(value.loggerFailures)) metrics.loggerFailures = value.loggerFailures;
      else if (value.loggerFailures !== undefined) increment("discardedFields");
      discardUnknown(value, ["event", ...fields, "loggerFailures"]); return metrics;
    }
    if (!count(value.intervalMs, 3_600_000) || value.intervalMs < 100 || !count(value.snapshots) || value.snapshots < 1) return null;
    const metrics: Record<string, unknown> = { intervalMs: value.intervalMs, snapshots: value.snapshots };
    const allowed = ["event", "timestamp", "service", "level", "intervalMs", "snapshots", "listener_state", ...processNumbers, "collectionFailures", "loggingFailures"];
    for (const field of [...processNumbers, "collectionFailures", "loggingFailures"]) {
      if (number(value[field])) metrics[field] = value[field]; else if (value[field] !== undefined) increment("discardedFields");
    }
    for (const [group, fields] of Object.entries(realtimeGroups)) {
      const available = `${group}_available`; allowed.push(available);
      if (typeof value[available] === "boolean") metrics[available] = value[available]; else if (value[available] !== undefined) increment("discardedFields");
      for (const suffix of fields) {
        const field = `${group}_${suffix}`; allowed.push(field);
        if (booleanSuffixes.has(suffix) ? typeof value[field] === "boolean" : number(value[field])) metrics[field] = value[field];
        else if (value[field] !== undefined) increment("discardedFields");
      }
    }
    if (oneOf(value.listener_state, ["stopped", "connecting", "listening", "reconnecting", "unavailable", "shutting_down"])) metrics.listener_state = value.listener_state;
    else if (value.listener_state !== undefined) increment("discardedFields");
    discardUnknown(value, allowed); return metrics;
  };
  const accept = (instance: PerformanceTelemetryInstance, bytes: Buffer) => {
    increment("receivedLines");
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { increment("malformedLines"); return; }
    if (!object(value) || !oneOf(value.event, performanceTelemetryEvents) || (instance === "web-0") === (value.event === "realtime_runtime_snapshot")) { increment("unsupportedLines"); return; }
    const event = value.event as PerformanceTelemetryEvent, metrics = sanitize(event, value);
    if (!metrics) { increment("unsupportedLines"); return; }
    observed[instance][event] = Math.min(Number.MAX_SAFE_INTEGER, observed[instance][event] + 1);
    if (records.length >= limits.maximumRecords) { increment("droppedRecords"); return; }
    records.push(deepFreeze({ instance, event, at: Date.now(), metrics }));
  };
  return {
    stream(instance: PerformanceTelemetryInstance) {
      assert(instances.includes(instance) && streams.size < limits.maximumStreams, "Use only bounded owned performance telemetry streams.");
      let pending = Buffer.alloc(0), skipping = false, closed = false;
      const stream = {
        write(chunk: Uint8Array) {
          if (closed) return;
          const input = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          let start = 0;
          while (start < input.length) {
            const newline = input.indexOf(10, start), end = newline < 0 ? input.length : newline;
            if (!skipping) {
              if (pending.length + end - start > limits.maximumLineBytes) { increment("oversizedLines"); pending = Buffer.alloc(0); skipping = true; }
              else {
                pending = Buffer.concat([pending, input.subarray(start, end)]);
                maximumBufferedBytesSeen = Math.max(maximumBufferedBytesSeen, pending.length);
                if (newline >= 0) { accept(instance, pending); pending = Buffer.alloc(0); }
              }
            }
            if (newline < 0) break;
            skipping = false; start = newline + 1;
          }
        },
        close() { if (closed) return; closed = true; if (pending.length) increment("truncatedLines"); pending = Buffer.alloc(0); streams.delete(stream); },
      };
      streams.add(stream); return stream;
    },
    close() { for (const stream of streams) stream.close(); },
    snapshot() {
      return {
        state: records.length ? "observed" as const : "not-available" as const,
        records: [...records], limits, counts: { ...counts }, activeStreams: streams.size, maximumBufferedBytesSeen,
        availability: instances.map(instance => ({ instance, events: performanceTelemetryEvents.filter(event => (instance === "web-0") !== (event === "realtime_runtime_snapshot")).map(event => ({ event, state: observed[instance][event] ? "observed" as const : "not-available" as const, records: observed[instance][event] })) })),
      };
    },
  };
}
