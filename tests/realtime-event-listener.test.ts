import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Logger } from "../realtime/src/logger";
import { createNotificationListener } from "../realtime/src/notifications/listener";
import type { NotificationClient, NotificationClock, NotificationListenerOptions, NotificationMessage } from "../realtime/src/notifications/types";
import { realtimeNotificationChannel } from "../shared/realtime/database-events";

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

async function flush() { for (let index = 0; index < 30; index++) await Promise.resolve(); }

class Clock implements NotificationClock {
  time = 1_800_000_000_000;
  serial = 0;
  tasks = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => {
    const id = ++this.serial;
    this.tasks.set(id, { at: this.time + delay, callback });
    return id;
  };
  clearTimeout = (id: ReturnType<NotificationClock["setTimeout"]>) => { this.tasks.delete(Number(id)); };
  async advance(delay: number) {
    const until = this.time + delay;
    while (true) {
      const next = [...this.tasks].filter(([, task]) => task.at <= until).sort((first, second) => first[1].at - second[1].at)[0];
      if (!next) break;
      this.time = next[1].at;
      this.tasks.delete(next[0]);
      next[1].callback();
      await flush();
    }
    this.time = until;
    await flush();
  }
}

class FakeClient extends EventEmitter implements NotificationClient {
  connectCalls = 0;
  endCalls = 0;
  destroyCalls = 0;
  queries: string[] = [];
  connectWork: () => Promise<unknown> = async () => undefined;
  queryWork: (sql: string) => Promise<unknown> = async () => undefined;
  endWork: () => Promise<unknown> = async () => undefined;
  connect() { this.connectCalls++; return this.connectWork(); }
  query(sql: string) { this.queries.push(sql); return this.queryWork(sql); }
  end() { this.endCalls++; return this.endWork(); }
  destroy() { this.destroyCalls++; }
}

function harness(options: Partial<NotificationListenerOptions> = {}, prepare?: (client: FakeClient, index: number) => void) {
  const clock = new Clock();
  const clients: FakeClient[] = [];
  const messages: NotificationMessage[] = [];
  const logs: { event: string; fields: unknown }[] = [];
  let subscriptions = 0;
  const log: Logger["warn"] = (event, fields) => { logs.push({ event, fields }); };
  const listener = createNotificationListener({
    databaseUrl: "postgresql://fixture@localhost/tutorseekers_realtime_test",
    connectTimeoutMs: 5_000,
    retryMaxMs: 30_000,
    logger: { debug: log, info: log, warn: log, error: log },
    onNotification: (message) => { messages.push(message); },
    onSubscribed: () => { subscriptions++; },
    random: () => 1,
    clock,
    createClient: () => {
      const client = new FakeClient();
      prepare?.(client, clients.length);
      clients.push(client);
      return client;
    },
    ...options,
  });
  return { listener, clock, clients, messages, logs, subscriptions: () => subscriptions };
}

test("listener construction is inert; repeated startup owns one dedicated subscription", async (t) => {
  const state = harness();
  t.after(() => state.listener.forceStop());
  assert.equal(state.listener.getState(), "stopped");
  assert.equal(state.clients.length, 0);
  state.listener.start();
  state.listener.start();
  assert.equal(state.listener.getState(), "connecting");
  await flush();
  assert.equal(state.clients.length, 1);
  assert.equal(state.clients[0].connectCalls, 1);
  assert.deepEqual(state.clients[0].queries, [`LISTEN ${realtimeNotificationChannel}`]);
  assert.equal(state.listener.isListening(), true);
  assert.equal(state.subscriptions(), 1);
  state.listener.start();
  await flush();
  assert.equal(state.clients.length, 1);
  assert.equal(state.listener.getDiagnostics().connectionCount, 1);
});

test("readiness waits for successful LISTEN completion rather than connection establishment", async (t) => {
  const subscribed = deferred<unknown>();
  const state = harness({}, (client) => { client.queryWork = () => subscribed.promise; });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  assert.equal(state.listener.isListening(), false);
  assert.equal(state.listener.getState(), "connecting");
  assert.equal(state.subscriptions(), 0);
  subscribed.resolve(undefined);
  await flush();
  assert.equal(state.listener.isListening(), true);
  assert.equal(state.subscriptions(), 1);
});

test("only the trusted channel is forwarded and callback failures do not poison later notifications", async (t) => {
  let calls = 0;
  const state = harness({ onNotification: () => { calls++; if (calls === 1) throw new Error("private rejected payload"); } });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  state.clients[0].emit("notification", { channel: "another_channel", payload: "untrusted" });
  assert.equal(calls, 0);
  state.clients[0].emit("notification", { channel: realtimeNotificationChannel, payload: "private rejected payload" });
  state.clients[0].emit("notification", { channel: realtimeNotificationChannel, payload: "{}" });
  assert.equal(calls, 2);
  assert.equal(state.listener.isListening(), true);
  assert.equal(state.listener.getDiagnostics().notificationsReceived, 2);
  assert(!JSON.stringify(state.logs).includes("private rejected payload"));
});

test("an error/end burst retires the old session, schedules one retry and reissues LISTEN once", async (t) => {
  const state = harness();
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  const old = state.clients[0];
  old.emit("error", new Error("postgresql://private-credential"));
  old.emit("end");
  old.emit("error", new Error("private payload"));
  assert.equal(state.listener.isListening(), false);
  assert.equal(old.destroyCalls, 1);
  await flush();
  assert.equal(old.endCalls, 1);
  assert.equal(state.listener.getDiagnostics().retryAttempt, 1);
  await state.clock.advance(999);
  assert.equal(state.clients.length, 1);
  await state.clock.advance(1);
  assert.equal(state.clients.length, 2);
  assert.equal(state.listener.isListening(), true);
  assert.deepEqual(state.clients[1].queries, [`LISTEN ${realtimeNotificationChannel}`]);
  assert.equal(state.subscriptions(), 2);
  state.clients[1].emit("notification", { channel: realtimeNotificationChannel, payload: "new" });
  assert.equal(state.messages.length, 1);
  assert(!JSON.stringify(state.logs).includes("private"));
});

test("failed connect and subscription attempts back off instead of overlapping", async (t) => {
  const state = harness({}, (client, index) => {
    if (index === 0) client.connectWork = async () => { throw new Error("private host"); };
    if (index === 1) client.queryWork = async () => { throw new Error("private SQL"); };
  });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  assert.equal(state.listener.getState(), "reconnecting");
  assert.deepEqual(state.clients[0].queries, []);
  await state.clock.advance(1_000);
  assert.equal(state.clients.length, 2);
  assert.equal(state.listener.getDiagnostics().retryAttempt, 2);
  assert.equal(state.listener.getDiagnostics().nextRetryAt, state.clock.now() + 2_000);
  await state.clock.advance(1_999);
  assert.equal(state.clients.length, 2);
  await state.clock.advance(1);
  assert.equal(state.clients.length, 3);
  assert.equal(state.listener.isListening(), true);
  assert(state.logs.some(({ event }) => event === "listener_subscription_failed"));
});

test("ignored connection establishment and subscription hangs have a hard deadline", async (t) => {
  const never = deferred<unknown>();
  const state = harness({}, (client, index) => {
    if (index === 0) client.connectWork = () => never.promise;
    if (index === 1) client.queryWork = () => never.promise;
  });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  await state.clock.advance(5_000);
  assert.equal(state.clients[0].destroyCalls, 1);
  assert.equal(state.listener.getState(), "reconnecting");
  await state.clock.advance(1_000);
  assert.equal(state.clients.length, 2);
  await state.clock.advance(5_000);
  assert.equal(state.clients[1].destroyCalls, 1);
  await state.clock.advance(2_000);
  assert.equal(state.clients.length, 3);
  assert.equal(state.listener.isListening(), true);
  never.resolve(undefined);
  await flush();
  assert.equal(state.subscriptions(), 1);
});

test("silent unusable sessions are probed cheaply and replaced after a bounded probe timeout", async (t) => {
  const never = deferred<unknown>();
  const state = harness({}, (client, index) => {
    if (index === 0) client.queryWork = (sql) => sql === "SELECT 1" ? never.promise : Promise.resolve();
  });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  await state.clock.advance(29_999);
  assert.deepEqual(state.clients[0].queries, [`LISTEN ${realtimeNotificationChannel}`]);
  await state.clock.advance(1);
  assert.deepEqual(state.clients[0].queries, [`LISTEN ${realtimeNotificationChannel}`, "SELECT 1"]);
  await state.clock.advance(5_000);
  assert.equal(state.listener.isListening(), false);
  await state.clock.advance(1_000);
  assert.equal(state.listener.isListening(), true);
  assert.equal(state.clients.length, 2);
  never.resolve(undefined);
  await flush();
  assert.equal(state.clients[0].queries.length, 2);
});

test("successful probes remain serial and rapid connection flaps retain backoff until stable", async (t) => {
  const state = harness();
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  state.clients[0].emit("end");
  await flush();
  await state.clock.advance(1_000);
  state.clients[1].emit("end");
  await flush();
  assert.equal(state.listener.getDiagnostics().retryAttempt, 2);
  await state.clock.advance(2_000);
  await state.clock.advance(10_000);
  assert.equal(state.listener.getDiagnostics().retryAttempt, 0);
  await state.clock.advance(50_000);
  assert.equal(state.clients[2].queries.filter((sql) => sql === "SELECT 1").length, 2);
  state.clients[2].emit("end");
  await flush();
  assert.equal(state.listener.getDiagnostics().retryAttempt, 1);
});

test("captured callbacks from a retired session cannot replace state or deliver to its successor", async (t) => {
  const state = harness();
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  const old = state.clients[0];
  const notification = old.listeners("notification")[0];
  const error = old.listeners("error")[0];
  const end = old.listeners("end")[0];
  old.emit("end");
  await flush();
  await state.clock.advance(1_000);
  const current = state.listener.getDiagnostics();
  notification({ channel: realtimeNotificationChannel, payload: "obsolete" });
  error(new Error("obsolete"));
  end();
  await flush();
  assert.deepEqual(state.listener.getDiagnostics(), current);
  assert.equal(state.messages.length, 0);
  assert.equal(old.listenerCount("notification"), 0);
  assert.equal(old.listenerCount("end"), 0);
});

test("shutdown during startup rejects obsolete work and repeated stop cancels every timer", async () => {
  const late = deferred<unknown>();
  const state = harness({}, (client) => { client.connectWork = () => late.promise; });
  state.listener.start();
  await flush();
  const first = state.listener.stop();
  const second = state.listener.stop();
  assert.equal(first, second);
  assert.equal(state.listener.getState(), "shutting_down");
  await first;
  late.resolve(undefined);
  await flush();
  assert.equal(state.listener.getState(), "stopped");
  assert.equal(state.listener.isListening(), false);
  assert.equal(state.clients[0].destroyCalls, 1);
  assert.equal(state.clients[0].endCalls, 1);
  assert.equal(state.clients[0].queries.length, 0);
  assert.equal(state.clock.tasks.size, 0);
  assert.equal(state.subscriptions(), 0);
});

test("shutdown during LISTEN, backoff and a live liveness probe cannot restart work", async (t) => {
  for (const phase of ["subscription", "backoff", "probe"] as const) {
    await t.test(phase, async () => {
      const pending = deferred<unknown>();
      const state = harness({}, (client) => {
        if (phase === "subscription") client.queryWork = () => pending.promise;
        if (phase === "probe") client.queryWork = (sql) => sql === "SELECT 1" ? pending.promise : Promise.resolve();
      });
      state.listener.start();
      await flush();
      if (phase === "backoff") { state.clients[0].emit("end"); await flush(); }
      if (phase === "probe") await state.clock.advance(30_000);
      await state.listener.stop();
      pending.resolve(undefined);
      await state.clock.advance(1_000_000);
      assert.equal(state.clients.length, 1);
      assert.equal(state.listener.getState(), "stopped");
      assert.equal(state.clock.tasks.size, 0);
    });
  }
});

test("transport retirement finishes before replacement, and a stalled close remains bounded", async (t) => {
  const ending = deferred<unknown>();
  const state = harness({}, (client, index) => { if (index === 0) client.endWork = () => ending.promise; });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  state.clients[0].emit("end");
  await flush();
  assert.equal(state.clients[0].destroyCalls, 1);
  assert.equal(state.listener.getDiagnostics().retryTimerActive, false);
  await state.clock.advance(4_999);
  assert.equal(state.clients.length, 1);
  await state.clock.advance(1);
  assert.equal(state.listener.getDiagnostics().retryTimerActive, true);
  await state.clock.advance(1_000);
  assert.equal(state.clients.length, 2);
  assert.equal(state.listener.isListening(), true);
  ending.resolve(undefined);
  await flush();
});

test("forced shutdown resolves a stalled close at the enclosing shutdown deadline", async () => {
  const ending = deferred<unknown>();
  const state = harness({}, (client) => { client.endWork = () => ending.promise; });
  state.listener.start();
  await flush();
  const closed = state.listener.stop();
  state.listener.forceStop();
  await closed;
  assert.equal(state.listener.getState(), "stopped");
  assert.equal(state.clock.tasks.size, 0);
  assert.equal(state.listener.getDiagnostics().connectionCount, 0);
  ending.resolve(undefined);
  await flush();
});

test("a stopped listener can start again without duplicate channels or callbacks", async () => {
  const state = harness();
  for (let iteration = 0; iteration < 3; iteration++) {
    state.listener.start();
    await flush();
    assert.equal(state.listener.isListening(), true);
    state.clients[iteration].emit("notification", { channel: realtimeNotificationChannel, payload: "{}" });
    await state.listener.stop();
    assert.equal(state.clock.tasks.size, 0);
    assert.equal(state.clients[iteration].listenerCount("notification"), 0);
  }
  assert.equal(state.clients.length, 3);
  assert.equal(state.messages.length, 3);
  assert.equal(state.subscriptions(), 3);
});

test("repetitive diagnostics are rate limited without logging exception or payload data", async (t) => {
  const state = harness({ onNotification: () => { throw new Error("private payload"); } });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  for (let index = 0; index < 1_000; index++) state.clients[0].emit("notification", { channel: realtimeNotificationChannel, payload: "secret" });
  assert.equal(state.logs.filter(({ event }) => event === "listener_notification_failed").length, 1);
  assert(!JSON.stringify(state.logs).includes("secret"));
  await state.clock.advance(30_000);
  state.clients[0].emit("notification", { channel: realtimeNotificationChannel, payload: "secret" });
  assert.equal(state.logs.filter(({ event }) => event === "listener_notification_failed").length, 2);
});

test("asynchronous subscription reconciliation failures are contained", async (t) => {
  const state = harness({ onSubscribed: async () => { throw new Error("private database error"); } });
  t.after(() => state.listener.forceStop());
  state.listener.start();
  await flush();
  assert.equal(state.listener.isListening(), true);
  assert(state.logs.some(({ event }) => event === "listener_subscription_hook_failed"));
  assert(!JSON.stringify(state.logs).includes("private"));
});
