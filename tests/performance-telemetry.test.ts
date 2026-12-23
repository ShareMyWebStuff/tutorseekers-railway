import assert from "node:assert/strict";
import test from "node:test";
import { createPerformanceTelemetry } from "../benchmarks/performance/telemetry.js";
import { createRealtimeObservability } from "../realtime/src/observability.js";
import { createWebObservability } from "../shared/server/web-observability.js";

const canary = "PRIVATE_MEMBER_ADDRESS_COOKIE_MESSAGE_014@example.test";
const processMetrics = () => ({ event: "web_process_metrics", cpuCorePercent: 5, rssBytes: 100000, heapUsedBytes: 50000, eventLoopP95Ms: 1, eventLoopP99Ms: 2, loggerFailures: 0 });
const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const histogram = () => ({ count: 2, totalMs: 2, maximumMs: 1, buckets: [2, ...Array(11).fill(0)] });
const requestMetrics = () => ({ event: "web_request_metrics", operations: [{ operation: "send-message", status: "2xx", ...histogram() }], latencyBoundsMs: bounds });
const write = (stream: ReturnType<ReturnType<typeof createPerformanceTelemetry>["stream"]>, value: unknown) => stream.write(Buffer.from(JSON.stringify(value) + "\n"));
const privateFree = (value: unknown) => { assert(!JSON.stringify(value).includes(canary), "Raw private data must never enter retained results."); };

test("old compiled baseline and arbitrary raw output remain explicitly unavailable", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0");
  stream.write(Buffer.from(`${canary}\n`));
  write(stream, { event: "arbitrary-event", userId: canary, message: canary });
  write(stream, { event: { id: canary } }); stream.close();
  const result = collector.snapshot();
  assert.equal(result.state, "not-available"); assert.equal(result.records.length, 0);
  assert.equal(result.counts.malformedLines, 1); assert.equal(result.counts.unsupportedLines, 2);
  assert(result.availability.every(instance => instance.events.every(event => event.state === "not-available")));
  privateFree(result);
});

test("actual web and realtime emitters produce all four supported aggregate schemas", () => {
  const collector = createPerformanceTelemetry(), web = collector.stream("web-0"), realtime = collector.stream("realtime-1");
  const observer = createWebObservability({ enabled: true, logger: (event, fields) => write(web, { event, ...fields }),
    createProcessSampler: () => ({ sample: () => ({ cpuCorePercent: 1, rssBytes: 1000, heapUsedBytes: 500, eventLoopP95Ms: 2, eventLoopP99Ms: 3 }), stop() {} }),
    schedule: () => ({ unref() {} }) as unknown as ReturnType<typeof setTimeout>, cancel() {},
  });
  try {
    observer.start(); observer.observeRequest("send-message", 201, 20); observer.query("select", 30, false); observer.acquired(2, false);
    observer.registerPool(() => ({ total: 3, idle: 2, waiting: 1 }), () => undefined); observer.flush();
  } finally { observer.stop(); }
  const rt = createRealtimeObservability({ info: (event, fields) => write(realtime, { ...fields, event, timestamp: canary, service: canary, level: canary }), debug() {}, warn() {}, error() {} }, {
    network: () => ({ roomSubscriptions: 3, joinedRoomSubscriptions: 2, roomId: canary }),
    pool: () => ({ total: 4, idle: 3, waiting: 1, max: 5 }), listener: () => ({ state: "listening", connectionCount: 1 }),
  }, {
    schedule: () => () => undefined,
    sampler: { start() {}, stop() {}, sample: () => ({ rssBytes: 1000, heapUsedBytes: 500, heapTotalBytes: 2000, externalBytes: 10, cpuPercent: 5, eventLoopSamples: 3, eventLoopP50Ms: 1, eventLoopP95Ms: 2, eventLoopP99Ms: 3, eventLoopMaxMs: 4 }) },
  });
  try { rt.start(); } finally { rt.stop(); collector.close(); }
  const result = collector.snapshot();
  assert.equal(result.state, "observed"); assert.equal(result.records.length, 4);
  assert.deepEqual(result.records.map(record => record.event).sort(), ["realtime_runtime_snapshot", "web_database_metrics", "web_process_metrics", "web_request_metrics"]);
  const database = result.records.find(record => record.event === "web_database_metrics")!.metrics;
  assert.deepEqual(database.pools, [{ name: "authentication", total: 3, idle: 2, waiting: 1 }]);
  assert.equal((database.acquire as { count: number }).count, 1);
  const metrics = result.records.find(record => record.event === "realtime_runtime_snapshot")!.metrics;
  assert.equal(metrics.pool_waiting, 1);
  assert.equal(metrics.network_roomSubscriptions, 3);
  assert.equal(metrics.network_joinedRoomSubscriptions, 2);
  assert.equal(result.activeStreams, 0); privateFree(result);
});

test("unknown identities, content, SQL, cookies and nested fields are reconstructed away", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0");
  write(stream, { ...requestMetrics(), userId: canary, content: canary, headers: { cookie: canary }, operations: [{ operation: "send-message", status: "2xx", ...histogram(), conversationId: canary, address: canary }, { operation: canary, status: "2xx", ...histogram() }] });
  write(stream, { event: "web_database_metrics", queries: [{ kind: "select", errors: 0, slow: 0, ...histogram(), sql: canary, parameters: [canary] }, { kind: canary, errors: 0, slow: 0, ...histogram() }],
    acquire: { ...histogram(), errors: 0, credentials: canary }, rollbacks: 1, pools: [{ name: "authentication", total: 2, idle: 1, waiting: 0, connectionString: canary }], latencyBoundsMs: bounds, recipient: { email: canary } });
  collector.close(); const result = collector.snapshot();
  assert.equal(result.records.length, 2); assert(result.counts.discardedFields >= 10);
  assert.equal((result.records[0].metrics.operations as unknown[]).length, 1);
  assert.equal((result.records[1].metrics.queries as unknown[]).length, 1); privateFree(result);
});

test("fixed event/operation/status/SQL/pool categories reject arbitrary strings", () => {
  const collector = createPerformanceTelemetry(), web = collector.stream("web-0"), rt = collector.stream("realtime-0");
  write(web, { ...requestMetrics(), operations: [{ operation: "send-message", status: canary, ...histogram() }] });
  write(web, { event: "web_database_metrics", queries: [{ kind: canary, errors: 0, slow: 0, ...histogram() }], acquire: { ...histogram(), errors: 0 }, rollbacks: 0, pools: [{ name: canary, total: 1, idle: 0, waiting: 0 }], latencyBoundsMs: bounds });
  write(web, { event: "realtime_runtime_snapshot", intervalMs: 60000, snapshots: 1 });
  write(rt, processMetrics());
  collector.close(); const result = collector.snapshot();
  assert.equal(result.records.length, 2); assert.equal(result.counts.unsupportedLines, 2);
  assert.deepEqual(result.records[0].metrics.operations, []); assert.deepEqual(result.records[1].metrics.queries, []); assert.deepEqual(result.records[1].metrics.pools, []); privateFree(result);
});

test("realtime snapshots retain only explicitly typed finite aggregate fields", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("realtime-0");
  write(stream, { event: "realtime_runtime_snapshot", intervalMs: 60000, snapshots: 1, pool_available: true, pool_total: 3, listener_state: "listening", sessions_validationTimerActive: true,
    userId: canary, message: { content: canary }, cpuPercent: canary, network_sockets: -1, pool_waiting: 1e100, presence_accounts: null, email_ready: canary, listener_notificationsReceived: Number.NaN });
  write(stream, { event: "realtime_runtime_snapshot", intervalMs: 60000, snapshots: 2, listener_state: canary });
  collector.close(); const result = collector.snapshot();
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.records[0].metrics, { intervalMs: 60000, snapshots: 1, pool_available: true, pool_total: 3, listener_state: "listening", sessions_validationTimerActive: true });
  assert.equal(result.records[1].metrics.listener_state, undefined); privateFree(result);
});

test("histogram sizes, fixed bounds, finite numbers, counts and unique rows are validated", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0");
  write(stream, { ...requestMetrics(), latencyBoundsMs: [...bounds, 10000] });
  write(stream, { ...processMetrics(), rssBytes: 1e100 });
  write(stream, { ...requestMetrics(), operations: [{ operation: "send-message", status: "2xx", ...histogram(), buckets: [2] }, { operation: "messages", status: "2xx", ...histogram(), count: -1 }, { operation: "unread", status: "2xx", ...histogram(), count: 3 }] });
  write(stream, { ...requestMetrics(), operations: [requestMetrics().operations[0], requestMetrics().operations[0]] });
  write(stream, { ...requestMetrics(), operations: Array(71).fill(requestMetrics().operations[0]) });
  collector.close(); const result = collector.snapshot();
  assert.equal(result.counts.unsupportedLines, 3); assert.equal(result.records.length, 2);
  assert.deepEqual(result.records[0].metrics.operations, []); assert.equal((result.records[1].metrics.operations as unknown[]).length, 1);
});

test("UTF-8 split over chunks survives while malformed input is discarded without echo", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0");
  const input = Buffer.from(JSON.stringify({ ...processMetrics(), ignored: `\u{1f600}${canary}` }) + "\r\n");
  for (const byte of input) stream.write(Buffer.from([byte]));
  stream.write(Buffer.from([0xff, 10])); collector.close();
  const result = collector.snapshot(); assert.equal(result.records.length, 1); assert.equal(result.counts.malformedLines, 1); privateFree(result);
});

test("64KiB boundary accepts a full line, discards oversized fragments and resumes at newline", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0"), limit = collector.snapshot().limits.maximumLineBytes;
  const base = JSON.stringify({ ...processMetrics(), ignored: "" });
  const exact = JSON.stringify({ ...processMetrics(), ignored: "x".repeat(limit - Buffer.byteLength(base)) });
  assert.equal(Buffer.byteLength(exact), limit); stream.write(Buffer.from(exact + "\n"));
  stream.write(Buffer.alloc(limit, 120)); stream.write(Buffer.from(canary)); stream.write(Buffer.alloc(limit * 20, 120));
  stream.write(Buffer.from("\n")); write(stream, processMetrics()); collector.close();
  const result = collector.snapshot(); assert.equal(result.records.length, 2); assert.equal(result.counts.oversizedLines, 1);
  assert.equal(result.maximumBufferedBytesSeen, limit); privateFree(result);
});

test("retention is capped at5000 records while observation/drop counts remain explicit", () => {
  const collector = createPerformanceTelemetry(), stream = collector.stream("web-0"), line = Buffer.from(JSON.stringify(processMetrics()) + "\n");
  for (let index = 0; index < 5003; index++) stream.write(line);
  collector.close(); const result = collector.snapshot();
  assert.equal(result.records.length, 5000); assert.equal(result.counts.droppedRecords, 3);
  assert.equal(result.availability.find(instance => instance.instance === "web-0")!.events.find(event => event.event === "web_process_metrics")!.records, 5003);
  assert(Object.isFrozen(result.records[0])); assert(Object.isFrozen(result.records[0].metrics));
});

test("stream cleanup clears partial data, bounds active streams and ignores late writes", () => {
  const collector = createPerformanceTelemetry(), streams = Array.from({ length: 6 }, () => collector.stream("web-0"));
  assert.throws(() => collector.stream("web-0"), /bounded owned/);
  streams[0].write(Buffer.from(`{"private":"${canary}`)); streams[0].close(); streams[0].close();
  write(streams[0], processMetrics());
  const replacement = collector.stream("realtime-0"); replacement.close(); collector.close();
  const result = collector.snapshot(); assert.equal(result.counts.truncatedLines, 1); assert.equal(result.activeStreams, 0); assert.equal(result.records.length, 0); privateFree(result);
});
