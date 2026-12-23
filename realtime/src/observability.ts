import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { cpuUsage, memoryUsage } from "node:process";
import type { Logger } from "./logger";

// Fixed aggregate fields only. Diagnostic objects can contain richer internal
// state; neither their arbitrary keys nor strings become operational labels.
const fields = {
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
type Group = keyof typeof fields;
const booleanFields = new Set(["validationTimerActive", "expiryTimerActive", "reconciling", "ready", "running"]);
type Aggregate = Record<string, number | boolean | string>;
export type RealtimeObservationSources = Partial<Readonly<Record<Group, () => unknown>>>;
export type ProcessObservation = Readonly<{
  rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; externalBytes: number;
  cpuPercent: number; eventLoopSamples: number; eventLoopP50Ms: number; eventLoopP95Ms: number; eventLoopP99Ms: number; eventLoopMaxMs: number;
}>;
export type ObservationSampler = Readonly<{ start(): void; sample(): ProcessObservation; stop(): void }>;
export type ObservationOptions = Readonly<{
  intervalMs?: number;
  // Trusted programmatic seams, never request input or environment switches.
  schedule?(callback: () => void, delayMs: number): () => void;
  sampler?: ObservationSampler;
}>;

function processSampler(): ObservationSampler {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  let previousCpu = cpuUsage(), previousTime = performance.now();
  return {
    start() { previousCpu = cpuUsage(); previousTime = performance.now(); histogram.enable(); },
    sample() {
      const memory = memoryUsage(), currentCpu = cpuUsage(), currentTime = performance.now();
      const elapsed = currentTime - previousTime;
      const cpuPercent = elapsed > 0 ? ((currentCpu.user - previousCpu.user) + (currentCpu.system - previousCpu.system)) / (elapsed * 10) : 0;
      previousCpu = currentCpu; previousTime = currentTime;
      const eventLoopSamples = histogram.count;
      const value = {
        rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, externalBytes: memory.external,
        cpuPercent, eventLoopSamples,
        eventLoopP50Ms: eventLoopSamples ? histogram.percentile(50) / 1e6 : 0,
        eventLoopP95Ms: eventLoopSamples ? histogram.percentile(95) / 1e6 : 0,
        eventLoopP99Ms: eventLoopSamples ? histogram.percentile(99) / 1e6 : 0,
        eventLoopMaxMs: eventLoopSamples ? histogram.max / 1e6 : 0,
      };
      histogram.reset(); return value;
    },
    stop() { histogram.disable(); },
  };
}

export function createRealtimeObservability(logger: Logger, sources: RealtimeObservationSources, options: ObservationOptions = {}) {
  const intervalMs = options.intervalMs ?? 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 3_600_000) throw new Error("Invalid observation interval.");
  const schedule = options.schedule ?? ((callback, delayMs) => { const timer = setTimeout(callback, delayMs); timer.unref(); return () => clearTimeout(timer); });
  let sampler: ObservationSampler | undefined;
  let started = false, stopped = false, cancel: (() => void) | undefined;
  let snapshots = 0, collectionFailures = 0, loggingFailures = 0;
  const collect = () => {
    if (!started || stopped) return;
    const aggregate: Aggregate = { intervalMs, snapshots: ++snapshots, collectionFailures, loggingFailures };
    try {
      const process = sampler?.sample();
      if (process) for (const name of ["rssBytes", "heapUsedBytes", "heapTotalBytes", "externalBytes", "cpuPercent", "eventLoopSamples", "eventLoopP50Ms", "eventLoopP95Ms", "eventLoopP99Ms", "eventLoopMaxMs"] as const) {
        const value = process[name]; if (typeof value === "number" && Number.isFinite(value) && value >= 0) aggregate[name] = value;
      }
    } catch { collectionFailures++; }
    for (const group of Object.keys(fields) as Group[]) {
      try {
        const source = sources[group]?.();
        aggregate[`${group}_available`] = !!source && typeof source === "object";
        if (!source || typeof source !== "object") continue;
        for (const name of fields[group]) {
          const value = (source as Record<string, unknown>)[name];
          if (typeof value === "boolean" && booleanFields.has(name) || typeof value === "number" && !booleanFields.has(name) && Number.isFinite(value) && value >= 0) aggregate[`${group}_${name}`] = value;
        }
        if (group === "listener") {
          const state = (source as Record<string, unknown>).state;
          if (typeof state === "string" && ["stopped", "connecting", "listening", "reconnecting", "unavailable", "shutting_down"].includes(state)) aggregate.listener_state = state;
        }
      } catch { collectionFailures++; aggregate[`${group}_available`] = false; }
    }
    aggregate.collectionFailures = collectionFailures;
    try { logger.info("realtime_runtime_snapshot", aggregate); } catch { loggingFailures++; }
  };
  const arm = () => {
    if (stopped) return;
    try { cancel = schedule(() => { cancel = undefined; if (stopped) return; collect(); arm(); }, intervalMs); }
    catch { collectionFailures++; }
  };
  return {
    start() {
      if (started || stopped) return;
      started = true;
      try { sampler = options.sampler ?? processSampler(); sampler.start(); } catch { collectionFailures++; }
      collect(); arm();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      try { cancel?.(); } catch { collectionFailures++; }
      cancel = undefined;
      try { sampler?.stop(); } catch { collectionFailures++; }
    },
    getDiagnostics: () => Object.freeze({ started, stopped, scheduled: cancel !== undefined, snapshots, collectionFailures, loggingFailures }),
  };
}
