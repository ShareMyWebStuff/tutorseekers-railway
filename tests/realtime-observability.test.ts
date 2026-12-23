import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeObservability, type ObservationOptions, type ObservationSampler, type ProcessObservation, type RealtimeObservationSources } from "../realtime/src/observability.js";
import type { Logger } from "../realtime/src/logger.js";

const sample: ProcessObservation = { rssBytes: 100, heapUsedBytes: 40, heapTotalBytes: 80, externalBytes: 10, cpuPercent: 25, eventLoopSamples: 20, eventLoopP50Ms: 1, eventLoopP95Ms: 2, eventLoopP99Ms: 3, eventLoopMaxMs: 4 };
function fixture(sources: RealtimeObservationSources = {}, change: Partial<ObservationOptions> = {}) {
  const calls = { started: 0, sampled: 0, stopped: 0, cancelled: 0 };
  const records: { event: string; fields: Parameters<Logger["info"]>[1] }[] = [];
  const pending = new Set<() => void>(), allCallbacks: (() => void)[] = [];
  const sampler: ObservationSampler = { start() { calls.started++; }, sample() { calls.sampled++; return sample; }, stop() { calls.stopped++; } };
  const logger: Logger = { debug() {}, info(event, fields) { records.push({ event, fields }); }, warn() {}, error() {} };
  const options: ObservationOptions = { intervalMs: 1_000, sampler, schedule(callback, delayMs) { assert.equal(delayMs, 1_000); pending.add(callback); allCallbacks.push(callback); return () => { pending.delete(callback); calls.cancelled++; }; }, ...change };
  const observer = createRealtimeObservability(logger, sources, options);
  const tick = () => { assert.equal(pending.size, 1); const callback = [...pending][0]; pending.delete(callback); callback(); };
  return { observer, calls, records, pending, allCallbacks, tick, logger, options };
}

test("runtime observation is inert until started and keeps one cancellable reporting schedule", () => {
  let getterCalls = 0;
  const view = fixture({ pool: () => { getterCalls++; return { total: 2, idle: 1, waiting: 0, max: 5 }; } });
  assert.equal(getterCalls, 0); assert.equal(view.calls.started, 0); assert.equal(view.pending.size, 0);
  view.observer.start(); view.observer.start();
  assert.equal(view.calls.started, 1); assert.equal(getterCalls, 1); assert.equal(view.records.length, 1); assert.equal(view.pending.size, 1);
  view.tick(); assert.equal(getterCalls, 2); assert.equal(view.records.length, 2); assert.equal(view.pending.size, 1);
  view.observer.stop(); view.observer.stop(); view.observer.start();
  assert.equal(view.pending.size, 0); assert.equal(view.calls.stopped, 1); assert.equal(view.calls.cancelled, 1);
  // A scheduler callback already captured before cancellation cannot restart it.
  for (const callback of view.allCallbacks) callback();
  assert.equal(view.records.length, 2); assert.equal(view.pending.size, 0);
});

test("only fixed finite aggregate fields enter logs, excluding identity, SQL, payloads and secrets", () => {
  const privateCanary = "private@example.test / body / session-token / SQL-values";
  const view = fixture({
    network: () => ({ sockets: 4, transports: 5, tcpConnections: 6, roomSubscriptions: 3, joinedRoomSubscriptions: 2, roomId: privateCanary, userId: privateCanary }),
    pool: () => ({ total: 2, idle: 1, waiting: 0, max: 5, connectionString: privateCanary, query: privateCanary }),
    sessions: () => ({ socketCount: 4, sessionCount: 2, validationTimerActive: true, sessionIds: [privateCanary] }),
    listener: () => ({ state: "listening", connectionCount: 1, payload: privateCanary }),
    dispatcher: () => ({ processed: 9, pending: 2, eventId: privateCanary }),
    presence: () => ({ subscriptions: 10, relationships: 20, participants: 3, userIds: [privateCanary] }),
    push: () => ({ ready: true, queueDepth: 7, accepted: 8, credentials: privateCanary }),
    email: () => ({ ready: false, queueDepth: 6, accepted: 5, to: privateCanary, addressFingerprint: privateCanary }),
  });
  view.observer.start(); view.observer.stop();
  assert.equal(view.records[0].event, "realtime_runtime_snapshot");
  const fields = view.records[0].fields!;
  assert.equal(fields.network_roomSubscriptions, 3);
  assert.equal(fields.network_joinedRoomSubscriptions, 2);
  assert.equal(fields.network_sockets, 4); assert.equal(fields.pool_waiting, 0); assert.equal(fields.presence_subscriptions, 10);
  assert.equal(fields.listener_state, "listening"); assert.equal(fields.email_ready, false); assert.equal(fields.push_accepted, 8);
  assert.equal(fields.cpuPercent, 25); assert.equal(fields.eventLoopP99Ms, 3); assert.equal(fields.rssBytes, 100);
  assert(!JSON.stringify(view.records).includes(privateCanary));
  assert(Object.values(fields).every(value => ["number", "boolean", "string"].includes(typeof value)));
  assert(Object.keys(fields).length < 200, "Observation cardinality must stay independent of users and queues.");
});

test("malformed diagnostics cannot inject strings, nonfinite counters or arbitrary states", () => {
  const view = fixture({
    pool: () => ({ total: true, idle: -1, waiting: Infinity, max: "private-secret" }),
    listener: () => ({ state: "private-secret", notificationsReceived: Number.NaN, connectionCount: 1 }),
    email: () => ({ ready: 1, running: "private-secret", queueDepth: 9 }),
  });
  view.observer.start(); view.observer.stop();
  const fields = view.records[0].fields!;
  for (const name of ["pool_total", "pool_idle", "pool_waiting", "pool_max", "listener_state", "listener_notificationsReceived", "email_ready", "email_running"]) assert(!Object.hasOwn(fields, name));
  assert.equal(fields.email_queueDepth, 9); assert.equal(fields.listener_connectionCount, 1);
  assert(!JSON.stringify(view.records).includes("private-secret"));
});

test("a failed sampler or diagnostic getter leaves other groups observable and never echoes errors", () => {
  const secret = "private-database-error-canary";
  const sampler: ObservationSampler = { start() {}, sample() { throw new Error(secret); }, stop() {} };
  const view = fixture({ pool: () => { throw new Error(secret); }, presence: () => ({ subscriptions: 3 }) }, { sampler });
  view.observer.start(); view.tick(); view.observer.stop();
  assert.equal(view.records.length, 2); assert.equal(view.records[0].fields!.pool_available, false);
  assert.equal(view.records[0].fields!.presence_subscriptions, 3); assert.equal(view.observer.getDiagnostics().collectionFailures, 4);
  assert(!JSON.stringify(view.records).includes(secret));
});

test("logging failure does not break scheduling or shutdown", () => {
  const view = fixture(); let attempts = 0;
  view.logger.info = () => { attempts++; throw new Error("private-logger-error"); };
  assert.doesNotThrow(() => view.observer.start());
  assert.doesNotThrow(() => view.tick()); assert.doesNotThrow(() => view.observer.stop());
  assert.equal(attempts, 2); assert.equal(view.observer.getDiagnostics().loggingFailures, 2); assert.equal(view.pending.size, 0);
});

test("stop before startup creates no sampler, reporting timer or diagnostic query", () => {
  let reads = 0; const view = fixture({ pool: () => { reads++; return {}; } });
  view.observer.stop(); view.observer.start();
  assert.equal(reads, 0); assert.equal(view.calls.started, 0); assert.equal(view.calls.stopped, 0); assert.equal(view.pending.size, 0);
});

test("the real process sampler emits finite resource measurements and releases its native monitor", () => {
  const records: Parameters<Logger["info"]>[1][] = [];
  const logger: Logger = { debug() {}, info(_event, fields) { records.push(fields); }, warn() {}, error() {} };
  let cancelled = false;
  const observer = createRealtimeObservability(logger, {}, { schedule() { return () => { cancelled = true; }; } });
  observer.start(); observer.stop();
  assert.equal(cancelled, true); assert.equal(records.length, 1);
  for (const name of Object.keys(sample)) assert.equal(typeof records[0]![name], "number");
  assert(Number(records[0]!.rssBytes) > 0); assert(Number(records[0]!.heapUsedBytes) > 0);
  assert.equal(observer.getDiagnostics().scheduled, false);
});

test("observation intervals reject invalid values without constructing a sampler", () => {
  const view = fixture();
  for (const intervalMs of [0, 99, 3_600_001, Number.NaN, Infinity, 100.5]) assert.throws(() => createRealtimeObservability(view.logger, {}, { intervalMs }), /Invalid observation interval/);
});
