import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createWebObservability, instrumentWebPool, webRequestOperations, type WebRequestOperation } from "../shared/server/web-observability.js";
import { createWebReadiness, webLivenessResponse } from "../src/lib/health.js";
import { createMessagingApi } from "../src/lib/messaging/api.js";

function scheduler() {
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>(); let sequence = 0, cancelled = 0;
  return {
    schedule(callback: () => void) { const timer = { sequence: ++sequence, unref() {} } as unknown as ReturnType<typeof setTimeout>; pending.set(timer, callback); return timer; },
    cancel(timer: ReturnType<typeof setTimeout>) { if (pending.delete(timer)) cancelled++; },
    fire() { const first = pending.entries().next().value; assert(first); pending.delete(first[0]); first[1](); },
    get size() { return pending.size; }, get cancelled() { return cancelled; },
  };
}

function databaseFixture() {
  const failure = new Error("private@example.test credential token and SQL content");
  let released = 0, connectFailure = false, latestConnect: Promise<unknown> | undefined, latestQuery: Promise<unknown> | undefined;
  const calls: unknown[][] = [];
  const result = { rows: [{ safe: true }], rowCount: 1 };
  const release = () => { released++; };
  const client = { release, query(...args: unknown[]) {
    calls.push(args);
    const first = args[0];
    if (first && typeof first === "object" && "submit" in first) return first;
    const text = typeof first === "string" ? first : first && typeof first === "object" && "text" in first ? first.text : "";
    if (text === "THROW private SQL") throw failure;
    const callback = typeof args[2] === "function" ? args[2] : typeof args[1] === "function" ? args[1]
      : first && typeof first === "object" && "callback" in first && typeof first.callback === "function" ? first.callback : undefined;
    if (callback) { queueMicrotask(() => Reflect.apply(callback, client, [text === "FAIL private SQL" ? failure : null, result])); return undefined; }
    latestQuery = text === "FAIL private SQL" ? Promise.reject(failure) : Promise.resolve(result); return latestQuery;
  } };
  const pool = Object.assign(new EventEmitter(), {
    totalCount: 1, idleCount: 1, waitingCount: 0,
    connect(...args: unknown[]) {
      if (typeof args[0] === "function") { const callback = args[0]; queueMicrotask(() => Reflect.apply(callback, pool, [connectFailure ? failure : null, connectFailure ? undefined : client, release])); return undefined; }
      latestConnect = connectFailure ? Promise.reject(failure) : Promise.resolve(client); return latestConnect;
    },
  });
  return { pool: pool as unknown as Pool, rawPool: pool, client: client as unknown as PoolClient, rawClient: client, result, failure, release, calls,
    setConnectFailure() { connectFailure = true; }, get latestConnect() { return latestConnect; }, get latestQuery() { return latestQuery; }, get released() { return released; } };
}

test("disabled web metrics do not patch the pool, create timers or register process hooks", () => {
  const database = databaseFixture(), clock = scheduler(); let samplers = 0;
  const before = process.listenerCount("beforeExit"), observer = createWebObservability({ enabled: false, schedule: clock.schedule, cancel: clock.cancel, createProcessSampler() { samplers++; throw new Error("must not run"); } });
  const original = database.pool.connect; const cleanup = instrumentWebPool(database.pool, observer); observer.start(); observer.observeRequest("messages", 200, 10);
  assert.equal(database.pool.connect, original); assert.equal(observer.snapshot().requests.length, 0); assert.equal(clock.size, 0); assert.equal(samplers, 0); assert.equal(process.listenerCount("beforeExit"), before);
  cleanup(); observer.stop();
});

test("fixed labels and histogram storage exclude sensitive or unbounded metadata", () => {
  const lines: unknown[] = [], observer = createWebObservability({ enabled: true, logger(event, fields) { lines.push({ event, ...fields }); } });
  for (const operation of webRequestOperations) for (const status of [200, 302, 401, 503, 999]) observer.observeRequest(operation, status, 10);
  for (let index = 0; index < 500; index++) observer.observeRequest(`private-user-${index}@example.test` as WebRequestOperation, 500, 10);
  observer.query("select", 1e30, true); observer.query("rollback", 300, false); observer.acquired(5, false); observer.flush();
  const snapshot = observer.snapshot(); assert.equal(snapshot.requests.length, 80); assert.equal(snapshot.queries.length, 2); assert.equal(snapshot.rollbacks, 1);
  assert(snapshot.requests.every(row => row.buckets.length === 12)); assert.equal(snapshot.queries[0].maximumMs, 3_600_000);
  assert(!JSON.stringify(lines).includes("private-user")); assert(!JSON.stringify(lines).includes("example.test"));
  observer.stop();
});

test("content outcomes reuse the existing process metrics timer with only fixed counters", () => {
  const clock = scheduler(), lines: Readonly<Record<string, unknown>>[] = [];
  const observer = createWebObservability({ enabled: true, schedule: clock.schedule, cancel: clock.cancel,
    logger(event, fields) { if (event === "web_process_metrics") lines.push(fields); },
    createProcessSampler: () => ({ sample: () => ({ cpuCorePercent: 0, rssBytes: 0, heapUsedBytes: 0, eventLoopP95Ms: 0, eventLoopP99Ms: 0 }), stop() {} }) });
  observer.start(); clock.fire(); assert.equal(clock.size, 1);
  assert.deepEqual(lines[0].chatContent, { allowed: 0, SPAM_BURST: 0, SPAM_DUPLICATE: 0, CONTENT_LINKS: 0, CONTENT_CONTACT: 0, CONTENT_PHRASE: 0, configuration_failure: 0, enforcement_failure: 0 });
  observer.stop(); assert.equal(clock.size, 0);
});

test("one periodic sampler is bounded, survives logger failure and removes timers/hooks on stop", () => {
  const clock = scheduler(); let samplers = 0, stopped = 0, samples = 0;
  const beforeExit = process.listenerCount("beforeExit"), exit = process.listenerCount("exit");
  const observer = createWebObservability({ enabled: true, intervalMs: 1_000, schedule: clock.schedule, cancel: clock.cancel,
    logger() { throw new Error("private logger failure"); }, createProcessSampler() { samplers++; return { sample() { samples++; return { cpuCorePercent: 2, rssBytes: 100, heapUsedBytes: 50, eventLoopP95Ms: 1, eventLoopP99Ms: 2 }; }, stop() { stopped++; } }; } });
  observer.start(); observer.start(); assert.equal(samplers, 1); assert.equal(clock.size, 1);
  clock.fire(); assert.equal(clock.size, 1); assert.equal(samples, 1); assert.equal(observer.snapshot().loggerFailures, 3);
  observer.stop(); observer.stop(); assert.equal(clock.size, 0); assert.equal(stopped, 1);
  assert.equal(process.listenerCount("beforeExit"), beforeExit); assert.equal(process.listenerCount("exit"), exit);
});

test("pg promise connect/query preserve promise identity, result, parameters and error identity", async () => {
  const database = databaseFixture(); let time = 0;
  const observer = createWebObservability({ enabled: true, now: () => ++time }); instrumentWebPool(database.pool, observer);
  const acquired = database.pool.connect(); assert.equal(acquired, database.latestConnect); const client = await acquired;
  const values = ["private@example.test", "private-token"], config = { text: "SELECT private SQL", rowMode: "array" } as const;
  const query = client.query(config, values); assert.equal(query, database.latestQuery); assert.equal(await query, database.result);
  assert.equal(database.calls[0][0], config); assert.equal(database.calls[0][1], values);
  await assert.rejects(client.query("FAIL private SQL"), error => error === database.failure);
  assert.throws(() => client.query("THROW private SQL"), error => error === database.failure);
  assert.equal(observer.snapshot().acquire.count, 1); assert.equal(observer.snapshot().queries.reduce((count, row) => count + row.errors, 0), 2);
  assert(!JSON.stringify(observer.snapshot()).includes("private")); observer.stop();
});

test("pg callback connect/query preserve callback this, release, result and return contracts", async () => {
  const database = databaseFixture(), observer = createWebObservability({ enabled: true }); instrumentWebPool(database.pool, observer);
  await new Promise<void>((resolve, reject) => {
    const returned = database.pool.connect(function (this: unknown, error, client, release) {
      try { assert.equal(this, database.rawPool); assert.equal(error, null); assert.equal(client, database.client); assert.equal(release, database.release); }
      catch (failure) { reject(failure); return; }
      assert(client);
      const queryReturn = client.query("SELECT private SQL", ["private-parameter"], function (this: unknown, error, result) {
        try { assert.equal(this, database.rawClient); assert.equal(error, null); assert.equal(result, database.result); release(); resolve(); } catch (failure) { reject(failure); }
      });
      assert.equal(queryReturn, undefined);
    });
    assert.equal(returned, undefined);
  });
  assert.equal(database.released, 1); assert.equal(observer.snapshot().acquire.count, 1); assert.equal(observer.snapshot().queries[0].count, 1); observer.stop();
});

test("custom query objects and config-owned callbacks retain their exact pg lifecycle", async () => {
  const database = databaseFixture(), observer = createWebObservability({ enabled: true }); instrumentWebPool(database.pool, observer); const client = await database.pool.connect();
  const custom = { submit() {}, callback() {} };
  assert.equal(Reflect.apply(client.query, client, [custom]), custom);
  await new Promise<void>((resolve, reject) => {
    const callback = function (this: unknown, error: unknown, result: unknown) { try { assert.equal(this, database.rawClient); assert.equal(error, null); assert.equal(result, database.result); resolve(); } catch (failure) { reject(failure); } };
    const config = { text: "SELECT private SQL", callback };
    assert.equal(Reflect.apply(client.query, client, [config]), undefined); assert.equal(config.callback, callback); assert.equal(database.calls.at(-1)?.[0], config);
  });
  assert.equal(observer.snapshot().queries.length, 0); observer.stop();
});

test("failed pool acquisition keeps callback/promise errors and cleanup restores native methods", async () => {
  const database = databaseFixture(), observer = createWebObservability({ enabled: true }); const originalConnect = database.pool.connect, originalQuery = database.client.query;
  instrumentWebPool(database.pool, observer); await database.pool.connect(); assert.notEqual(database.client.query, originalQuery);
  database.setConnectFailure(); await assert.rejects(database.pool.connect(), error => error === database.failure);
  await new Promise<void>(resolve => { database.pool.connect(error => { assert.equal(error, database.failure); resolve(); }); });
  assert.equal(observer.snapshot().acquire.errors, 2);
  observer.stop(); assert.equal(database.pool.connect, originalConnect); assert.equal(database.client.query, originalQuery);
  assert.equal(database.rawPool.listenerCount("connect"), 0); assert.equal(database.rawPool.listenerCount("remove"), 0);
});

test("all fourteen messaging methods report only their fixed operation and response status", async () => {
  const observed: unknown[][] = []; let authentication = 0;
  const api = createMessagingApi({ async getService() { authentication++; throw new Error("private identity"); }, trustedOrigins: () => [], observeRequest: (...values) => observed.push(values) });
  const request = () => new Request("http://localhost/messages/private-conversation?private=token", { method: "OPTIONS" });
  const invoke: (() => Promise<Response>)[] = [() => api.sync(request()), () => api.draftAccess(request()), () => api.recipients(request()), () => api.conversations(request()), () => api.createConversation(request()), () => api.conversation(request(), "private-id"), () => api.summary(request(), "private-id"), () => api.messages(request(), "private-id"), () => api.sendMessage(request(), "private-id"), () => api.read(request(), "private-id"), () => api.delivery(request(), "private-id"), () => api.receipts(request()), () => api.archive(request(), "private-id"), () => api.unread(request())];
  for (const call of invoke) { const response = await call(); assert.equal(response.status, 405); assert(response.headers.get("Allow")); }
  const messagingOperations = ["sync", "draft-access", "recipients", "conversations", "create-conversation", "conversation", "summary", "messages", "send-message", "read", "delivery", "receipts", "archive", "unread"];
  assert.deepEqual([...webRequestOperations], [...messagingOperations, "room-search", "room-search-context"]);
  assert.equal(authentication, 0); assert.deepEqual(observed.map(row => row[0]), messagingOperations);
  assert(observed.every(row => row.length === 3 && row[1] === 405 && typeof row[2] === "number")); assert(!JSON.stringify(observed).includes("private"));
});

test("observer or infrastructure failures never alter the existing private API response", async () => {
  const api = createMessagingApi({ async getService() { throw new Error("secret connection private@example.test"); }, trustedOrigins: () => [], observeRequest() { throw new Error("metrics failure"); } });
  const response = await api.unread(new Request("http://localhost/api/messaging/unread-count")); assert.equal(response.status, 503); assert.equal(response.headers.get("cache-control"), "no-store");
  assert(!JSON.stringify(await response.json()).includes("secret"));
});

test("web readiness coalesces real probe work, caches briefly and leaves liveness independent", async () => {
  let now = 0, calls = 0; const clock = scheduler(), health = createWebReadiness(async () => { calls++; }, { now: () => now, schedule: clock.schedule, cancel: clock.cancel });
  const responses = await Promise.all(Array.from({ length: 100 }, () => health.ready())); assert(responses.every(response => response.status === 200)); assert.equal(calls, 1); assert.equal(clock.size, 0);
  now = 999; assert.equal((await health.ready()).status, 200); assert.equal(calls, 1);
  now = 1_000; assert.equal((await health.ready()).status, 200); assert.equal(calls, 2);
  health.stop(); assert.equal((await health.ready()).status, 503); assert.equal(webLivenessResponse().status, 200);
});

test("hung readiness returns bounded generic failure without spawning replacement queries", async () => {
  let resolve!: () => void, calls = 0, now = 0; const gate = new Promise<void>(done => { resolve = done; }), clock = scheduler();
  const health = createWebReadiness(async () => { calls++; if (calls === 1) await gate; }, { now: () => now, schedule: clock.schedule, cancel: clock.cancel });
  const first = health.ready(); await Promise.resolve(); assert.equal(calls, 1); clock.fire(); assert.equal((await first).status, 503);
  now = 60_000; for (let index = 0; index < 100; index++) assert.equal((await health.ready()).status, 503);
  assert.equal(calls, 1); assert.equal(health.diagnostics().inFlight, true);
  resolve(); await new Promise<void>(done => setImmediate(done)); assert.equal((await health.ready()).status, 200); assert.equal(calls, 2); health.stop();
});

test("readiness errors and shutdown expose no configuration, SQL or credential details", async () => {
  const clock = scheduler(), failed = createWebReadiness(async () => { throw new Error("postgres://secret:password@private SELECT private_email"); }, { schedule: clock.schedule, cancel: clock.cancel });
  const response = await failed.ready(); assert.equal(response.status, 503); assert.deepEqual(await response.json(), { status: "unavailable", service: "tutorseekers-web" }); assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(clock.size, 0); failed.stop();
  let resolve!: () => void; const held = createWebReadiness(() => new Promise<void>(done => { resolve = done; }), { schedule: clock.schedule, cancel: clock.cancel });
  const pending = held.ready(); await Promise.resolve(); held.stop(); assert.equal((await pending).status, 503); assert.equal(clock.size, 0); resolve(); await Promise.resolve(); await Promise.resolve(); assert.equal(held.diagnostics().inFlight, false);
});
