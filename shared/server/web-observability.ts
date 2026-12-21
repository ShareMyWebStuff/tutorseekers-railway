import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import { chatContentMetrics } from "../../src/lib/chat-rooms/content-enforcement";

export const webRequestOperations = ["sync", "draft-access", "recipients", "conversations", "create-conversation", "conversation", "summary", "messages", "send-message", "read", "delivery", "receipts", "archive", "unread", "room-search", "room-search-context"] as const;
export type WebRequestOperation = typeof webRequestOperations[number];
export type WebRequestObserver = (operation: WebRequestOperation, status: number, durationMs: number) => void;
export type WebSqlKind = "select" | "insert" | "update" | "delete" | "begin" | "commit" | "rollback" | "set" | "other";
type StatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "other";
type PoolSnapshot = Readonly<{ total: number; idle: number; waiting: number }>;
type ProcessSnapshot = Readonly<{ cpuCorePercent: number; rssBytes: number; heapUsedBytes: number; eventLoopP95Ms: number; eventLoopP99Ms: number }>;
type ProcessSampler = Readonly<{ sample(): ProcessSnapshot; stop(): void }>;
type MetricEvent = "web_request_metrics" | "web_database_metrics" | "web_process_metrics";
export const operationalLatencyBoundsMs = [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000] as const;
const maximumCounter = 1_000_000_000, maximumDurationMs = 3_600_000;
const add = (left: number, right = 1) => Math.min(maximumCounter, left + right);
const duration = (value: number) => Number.isFinite(value) && value >= 0 ? Math.min(maximumDurationMs, value) : 0;
const counter = (value: number) => Number.isFinite(value) && value >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, value) : 0;
function histogram() {
  let count = 0, totalMs = 0, maximumMs = 0;
  const buckets = Array<number>(operationalLatencyBoundsMs.length + 1).fill(0);
  return {
    record(value: number) { const measured = duration(value); count = add(count); totalMs = Math.min(Number.MAX_SAFE_INTEGER, totalMs + measured); maximumMs = Math.max(maximumMs, measured); const bucket = operationalLatencyBoundsMs.findIndex(bound => measured <= bound); const index = bucket === -1 ? buckets.length - 1 : bucket; buckets[index] = add(buckets[index]); },
    snapshot: () => ({ count, totalMs, maximumMs, buckets: [...buckets] }),
  };
}
function processSampler(): ProcessSampler {
  const eventLoop = monitorEventLoopDelay({ resolution: 20 }); eventLoop.enable();
  let previousCpu = process.cpuUsage(), previousAt = performance.now(), stopped = false;
  return {
    sample() {
      const cpu = process.cpuUsage(), at = performance.now(), elapsed = Math.max(1, at - previousAt), memory = process.memoryUsage();
      const value = { cpuCorePercent: Math.max(0, (cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1_000 / elapsed * 100),
        rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, eventLoopP95Ms: eventLoop.percentile(95) / 1_000_000, eventLoopP99Ms: eventLoop.percentile(99) / 1_000_000 };
      previousCpu = cpu; previousAt = at; eventLoop.reset(); return value;
    },
    stop() { if (!stopped) { stopped = true; eventLoop.disable(); } },
  };
}

export function createWebObservability(options: Readonly<{
  enabled: boolean; logger?(event: MetricEvent, fields: Readonly<Record<string, unknown>>): void;
  now?(): number; intervalMs?: number; slowQueryMs?: number; createProcessSampler?(): ProcessSampler;
  schedule?(callback: () => void, delay: number): ReturnType<typeof setTimeout>; cancel?(timer: ReturnType<typeof setTimeout>): void;
}>) {
  const now = options.now ?? (() => performance.now()), intervalMs = options.intervalMs ?? 30_000, slowQueryMs = options.slowQueryMs ?? 250;
  if (!Number.isInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 300_000 || !Number.isFinite(slowQueryMs) || slowQueryMs < 1 || slowQueryMs > 60_000) throw new Error("Invalid web observability bounds.");
  const requests = new Map<string, { operation: WebRequestOperation; status: StatusClass; latency: ReturnType<typeof histogram> }>();
  const queries = new Map<WebSqlKind, { latency: ReturnType<typeof histogram>; errors: number; slow: number }>();
  const acquire = histogram(); let acquireErrors = 0, rollbacks = 0, loggerFailures = 0, started = false, stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined, sampler: ProcessSampler | undefined;
  const pools = new Map<"authentication", { snapshot(): PoolSnapshot; cleanup(): void }>();
  const enabled = options.enabled, active = () => enabled && !stopped;
  const safe = (operation: () => void) => { try { operation(); } catch { /* Metrics never become application authority. */ } };
  const log = (event: MetricEvent, fields: Readonly<Record<string, unknown>>) => {
    try { if (options.logger) options.logger(event, fields); else console.info(JSON.stringify({ event, ...fields })); }
    catch { loggerFailures = add(loggerFailures); }
  };
  const observeRequest: WebRequestObserver = (operation, status, durationMs) => {
    if (!active() || !webRequestOperations.includes(operation)) return;
    const statusClass: StatusClass = status >= 200 && status < 600 ? `${Math.floor(status / 100)}xx` as StatusClass : "other";
    const key = `${operation}:${statusClass}`;
    const item = requests.get(key) ?? { operation, status: statusClass, latency: histogram() }; item.latency.record(durationMs); requests.set(key, item);
  };
  const snapshot = () => ({
    requests: [...requests.values()].map(item => ({ operation: item.operation, status: item.status, ...item.latency.snapshot() })),
    queries: [...queries].map(([kind, item]) => ({ kind, errors: item.errors, slow: item.slow, ...item.latency.snapshot() })),
    acquire: { ...acquire.snapshot(), errors: acquireErrors }, rollbacks, loggerFailures,
    pools: [...pools].flatMap(([name, pool]) => { try { const values = pool.snapshot(); return [{ name, total: counter(values.total), idle: counter(values.idle), waiting: counter(values.waiting) }]; } catch { return []; } }),
  });
  const flush = () => {
    if (!active()) return;
    const metrics = snapshot();
    log("web_request_metrics", { operations: metrics.requests, latencyBoundsMs: operationalLatencyBoundsMs });
    log("web_database_metrics", { queries: metrics.queries, acquire: metrics.acquire, rollbacks: metrics.rollbacks, pools: metrics.pools, latencyBoundsMs: operationalLatencyBoundsMs });
    if (sampler) safe(() => { const values = sampler!.sample(); log("web_process_metrics", { cpuCorePercent: counter(values.cpuCorePercent), rssBytes: counter(values.rssBytes), heapUsedBytes: counter(values.heapUsedBytes), eventLoopP95Ms: duration(values.eventLoopP95Ms), eventLoopP99Ms: duration(values.eventLoopP99Ms), loggerFailures, chatContent: chatContentMetrics() }); });
  };
  const schedule = () => {
    if (!active() || !started || timer) return;
    timer = (options.schedule ?? setTimeout)(() => { timer = undefined; safe(flush); schedule(); }, intervalMs); timer.unref?.();
  };
  const stop = () => {
    if (stopped) return; stopped = true;
    if (timer) (options.cancel ?? clearTimeout)(timer); timer = undefined;
    safe(() => sampler?.stop()); sampler = undefined;
    for (const pool of pools.values()) safe(pool.cleanup); pools.clear();
    process.removeListener("beforeExit", stop); process.removeListener("exit", stop);
  };
  return Object.freeze({
    enabled, now, observeRequest, snapshot, flush, stop,
    query(kind: WebSqlKind, durationMs: number, failed: boolean) {
      if (!active() || !["select", "insert", "update", "delete", "begin", "commit", "rollback", "set", "other"].includes(kind)) return;
      const item = queries.get(kind) ?? { latency: histogram(), errors: 0, slow: 0 }; item.latency.record(durationMs);
      if (failed) item.errors = add(item.errors); if (durationMs >= slowQueryMs) item.slow = add(item.slow); if (kind === "rollback") rollbacks = add(rollbacks); queries.set(kind, item);
    },
    acquired(durationMs: number, failed: boolean) { if (active()) { acquire.record(durationMs); if (failed) acquireErrors = add(acquireErrors); } },
    registerPool(snapshot: () => PoolSnapshot, cleanup: () => void) { if (!active()) return; const previous = pools.get("authentication"); if (previous) safe(previous.cleanup); pools.set("authentication", { snapshot, cleanup }); },
    start() {
      if (!active() || started) return; started = true;
      safe(() => { sampler = (options.createProcessSampler ?? processSampler)(); });
      process.once("beforeExit", stop); process.once("exit", stop); schedule();
    },
  });
}
export type WebObservability = ReturnType<typeof createWebObservability>;

function sqlKind(value: unknown): WebSqlKind {
  const text = typeof value === "string" ? value : value && typeof value === "object" && "text" in value && typeof value.text === "string" ? value.text : "";
  const command = /^\s*(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|SET)\b/i.exec(text)?.[1]?.toLowerCase();
  return command as WebSqlKind | undefined ?? "other";
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

/** Preserve pg's callback, promise, QueryConfig and custom submit interfaces. */
export function instrumentWebPool(pool: Pool, observer: WebObservability): () => void {
  if (!observer.enabled) return () => undefined;
  const originalConnect = pool.connect;
  const clients = new Map<PoolClient, { original: PoolClient["query"]; wrapped: PoolClient["query"] }>();
  let stopped = false;
  const quietly = (operation: () => void) => { try { operation(); } catch { /* Preserve the driver result even after observer failure. */ } };
  const instrumentClient = (client: PoolClient) => {
    if (stopped || clients.has(client)) return;
    const original = client.query;
    const wrapped = function (this: PoolClient, ...input: unknown[]) {
      const first = input[0];
      // Cursors/custom query objects own their result lifecycle. Leave their
      // identity and callbacks untouched instead of pretending to time them.
      if (object(first) && (typeof first.submit === "function" || typeof first.callback === "function")) return Reflect.apply(original, this, input);
      const kind = sqlKind(first), began = observer.now(); let finished = false;
      const finish = (failed: boolean) => { if (!finished) { finished = true; quietly(() => observer.query(kind, observer.now() - began, failed)); } };
      const args = [...input], callbackIndex = typeof args[2] === "function" ? 2 : typeof args[1] === "function" ? 1 : -1;
      if (callbackIndex !== -1) {
        const callback = args[callbackIndex] as (...args: unknown[]) => unknown;
        args[callbackIndex] = function (this: unknown, ...values: unknown[]) { finish(values[0] != null); return Reflect.apply(callback, this, values); };
      }
      try {
        const result: unknown = Reflect.apply(original, this, args);
        if (callbackIndex === -1 && object(result) && typeof result.then === "function") void Reflect.apply(result.then, result, [() => finish(false), () => finish(true)]);
        return result;
      } catch (error) { finish(true); throw error; }
    } as PoolClient["query"];
    client.query = wrapped; clients.set(client, { original, wrapped });
  };
  const removeClient = (client: PoolClient) => { const owned = clients.get(client); if (owned && client.query === owned.wrapped) client.query = owned.original; clients.delete(client); };
  const wrappedConnect = function (this: Pool, ...input: unknown[]) {
    const began = observer.now(); let finished = false;
    const finish = (failed: boolean, client?: PoolClient) => { if (!finished) { finished = true; if (client) quietly(() => instrumentClient(client)); quietly(() => observer.acquired(observer.now() - began, failed)); } };
    const args = [...input];
    if (typeof args[0] === "function") {
      const callback = args[0] as (...args: unknown[]) => unknown;
      args[0] = function (this: unknown, ...values: unknown[]) { finish(values[0] != null, values[1] as PoolClient | undefined); return Reflect.apply(callback, this, values); };
    }
    try {
      const result: unknown = Reflect.apply(originalConnect, this, args);
      if (typeof input[0] !== "function" && object(result) && typeof result.then === "function") void Reflect.apply(result.then, result, [(client: PoolClient) => finish(false, client), () => finish(true)]);
      return result;
    } catch (error) { finish(true); throw error; }
  } as Pool["connect"];
  const onConnect = (client: PoolClient) => quietly(() => instrumentClient(client)), onRemove = (client: PoolClient) => quietly(() => removeClient(client));
  pool.connect = wrappedConnect; pool.on("connect", onConnect); pool.on("remove", onRemove);
  const cleanup = () => { if (stopped) return; stopped = true; if (pool.connect === wrappedConnect) pool.connect = originalConnect; pool.off("connect", onConnect); pool.off("remove", onRemove); for (const client of clients.keys()) quietly(() => removeClient(client)); };
  observer.registerPool(() => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }), cleanup);
  return cleanup;
}

const runtime = globalThis as typeof globalThis & { tutorSeekersWebObservability?: WebObservability };
export function getWebObservability(): WebObservability {
  return runtime.tutorSeekersWebObservability ??= createWebObservability({ enabled: process.env.OPERATIONAL_METRICS_ENABLED === "true" });
}
