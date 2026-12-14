import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { DatabaseRealtimeEvent } from "../shared/realtime/database-event-types";
import { realtimeNotificationChannel } from "../shared/realtime/database-events";
import { createEventDispatcher } from "../realtime/src/notifications/dispatcher";
import type { DatabaseEventHandlers } from "../realtime/src/notifications/handlers";
import type { Logger } from "../realtime/src/logger";

const envelope = { version: 1 as const, eventId: "538c3fd2-9ced-49c4-9516-ad62471f11aa", occurredAt: "2026-12-14T12:34:56.789Z" };
const session = (sessionId: string, eventId = envelope.eventId): DatabaseRealtimeEvent => ({ ...envelope, type: "session.revoked", sessionId, eventId });
const user = (userId: string): DatabaseRealtimeEvent => ({ ...envelope, type: "user.access_changed", userId });

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<void>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function harness(overrides: Partial<Parameters<typeof createEventDispatcher>[0]> = {}) {
  const handled: DatabaseRealtimeEvent[] = [];
  const logs: { level: keyof Logger; event: string; fields?: Parameters<Logger["warn"]>[1] }[] = [];
  const logger = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event: string, fields?: Parameters<Logger["warn"]>[1]) => { logs.push({ level: level as keyof Logger, event, fields }); }])) as Logger;
  const handlers: DatabaseEventHandlers = {
    "session.revoked": async (event) => { handled.push(event); },
    "user.access_changed": async (event) => { handled.push(event); },
  };
  let reconciliations = 0;
  const dispatcher = createEventDispatcher({ handlers, concurrency: 2, queueMax: 4, reconcile: async () => { reconciliations++; }, logger, ...overrides });
  return { dispatcher, handled, logs, get reconciliations() { return reconciliations; } };
}

test("the database dispatcher maps only the explicit production event allowlist", async () => {
  const state = harness();
  try {
    assert(state.dispatcher.dispatch(session("desktop")));
    assert(state.dispatcher.receive(realtimeNotificationChannel, JSON.stringify(user("member"))));
    await setImmediate();
    assert.deepEqual(state.handled, [session("desktop"), user("member")]);
    assert.equal(state.dispatcher.getDiagnostics().processed, 2);
  } finally { await state.dispatcher.stop(); }
});

test("malformed channels, versions, types and sensitive payloads never select handlers or leak raw data", async () => {
  const state = harness();
  const privateValue = "private-notification-value";
  try {
    const candidates: unknown[] = [null, [], {}, { ...session("member"), type: "disconnectUser", userId: privateValue },
      { ...session("member"), version: 2 }, { ...session("member"), token: privateValue }, { ...session("member"), eventId: privateValue }];
    for (const event of candidates) {
      assert.equal(state.dispatcher.receive(realtimeNotificationChannel, JSON.stringify(event)), false);
      assert.equal(state.dispatcher.dispatch(event as DatabaseRealtimeEvent), false);
    }
    assert.equal(state.dispatcher.receive("arbitrary_channel", JSON.stringify(session(privateValue))), false);
    assert.equal(state.dispatcher.receive(realtimeNotificationChannel, "not-json"), false);
    assert.equal(state.dispatcher.receive(realtimeNotificationChannel, "x".repeat(2049)), false);
    await setImmediate();
    assert.deepEqual(state.handled, []);
    assert(!JSON.stringify(state.logs).includes(privateValue));
    assert(!JSON.stringify(state.logs).includes("arbitrary_channel"));
    assert(state.logs.every((entry) => entry.event === "notification_rejected"));
    assert(state.dispatcher.dispatch(user("valid-member")));
    await setImmediate();
    assert.deepEqual(state.handled, [user("valid-member")]);
  } finally { await state.dispatcher.stop(); }
});

test("event-processing configuration rejects invalid concurrency and queue bounds", () => {
  const handlers: DatabaseEventHandlers = { "session.revoked": async () => undefined, "user.access_changed": async () => undefined };
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
  for (const concurrency of [0, 9, 1.5, NaN, Infinity]) {
    assert.throws(() => createEventDispatcher({ handlers, logger, concurrency, queueMax: 4, reconcile: async () => undefined }), /Invalid event processing configuration/);
  }
  for (const queueMax of [0, 10_001, 1.5, NaN, Infinity]) {
    assert.throws(() => createEventDispatcher({ handlers, logger, concurrency: 1, queueMax, reconcile: async () => undefined }), /Invalid event processing configuration/);
  }
});

test("queued signals for one target coalesce while an in-flight signal always gets a fresh following check", async () => {
  const first = deferred();
  const calls: string[] = [];
  const state = harness({ concurrency: 3, handlers: {
    "session.revoked": async (event) => { calls.push(event.eventId); if (calls.length === 1) await first.promise; },
    "user.access_changed": async () => undefined,
  } });
  try {
    const ids = ["34dd749b-68d5-4c3c-a6d5-235b0c835992", "9582d6f8-46dd-4f78-b2fb-b46d16909e94", "d114ea82-9cbf-4e18-a45d-54ed622e3c37"];
    assert(state.dispatcher.dispatch(session("same-session", ids[0])));
    await setImmediate();
    assert(state.dispatcher.dispatch(session("same-session", ids[1])));
    assert(state.dispatcher.dispatch(session("same-session", ids[2])));
    await setImmediate();
    assert.deepEqual(calls, [ids[0]]);
    assert.equal(state.dispatcher.getDiagnostics().pending, 1);
    first.resolve();
    await setImmediate();
    assert.deepEqual(calls, [ids[0], ids[2]]);
    assert.equal(state.dispatcher.getDiagnostics().pending, 0);
    assert.equal(state.dispatcher.getDiagnostics().active, 0);
  } finally { first.resolve(); await state.dispatcher.stop(); }
});

test("session and user targets do not collide and independent targets use bounded concurrency", async () => {
  const release = deferred();
  const targets: string[] = [];
  let active = 0;
  let maximum = 0;
  const run = async (target: string) => { targets.push(target); active++; maximum = Math.max(maximum, active); await release.promise; active--; };
  const state = harness({ concurrency: 2, handlers: {
    "session.revoked": (event) => run(`session:${event.sessionId}`),
    "user.access_changed": (event) => run(`user:${event.userId}`),
  } });
  try {
    assert(state.dispatcher.dispatch(session("same-id")));
    assert(state.dispatcher.dispatch(user("same-id")));
    assert(state.dispatcher.dispatch(session("third")));
    await setImmediate();
    assert.deepEqual(targets, ["session:same-id", "user:same-id"]);
    assert.equal(maximum, 2);
    assert.equal(state.dispatcher.getDiagnostics().pending, 1);
    release.resolve();
    await setImmediate();
    assert.deepEqual(targets, ["session:same-id", "user:same-id", "session:third"]);
    assert.equal(maximum, 2);
  } finally { release.resolve(); await state.dispatcher.stop(); }
});

test("notification bursts keep pending work bounded and recover saturation through coalesced reconciliation", async () => {
  const release = deferred();
  let checks = 0;
  let reconciliations = 0;
  const state = harness({ concurrency: 1, queueMax: 2, handlers: {
    "session.revoked": async () => { checks++; await release.promise; },
    "user.access_changed": async () => undefined,
  }, reconcile: async () => { reconciliations++; } });
  try {
    assert(state.dispatcher.dispatch(session("active")));
    await setImmediate();
    assert(state.dispatcher.dispatch(session("queued-1")));
    assert(state.dispatcher.dispatch(session("queued-2")));
    for (let index = 0; index < 1000; index++) assert.equal(state.dispatcher.dispatch(session(`overflow-${index}`)), false);
    const diagnostics = state.dispatcher.getDiagnostics();
    assert.equal(diagnostics.active, 1);
    assert.equal(diagnostics.pending, 2);
    assert.equal(diagnostics.saturated, 1000);
    assert.equal(diagnostics.reconciliationNeeded, true);
    assert.equal(state.logs.filter((entry) => entry.event === "notification_queue_saturated").length, 1);
    release.resolve();
    await setImmediate();
    assert.equal(checks, 3);
    assert.equal(reconciliations, 1);
    assert.equal(state.dispatcher.getDiagnostics().pending, 0);
    assert.equal(state.dispatcher.getDiagnostics().reconciliationNeeded, false);
  } finally { release.resolve(); await state.dispatcher.stop(); }
});

test("handler failures are isolated and do not prevent queued checks for the same target", async () => {
  const first = deferred();
  let calls = 0;
  const state = harness({ handlers: {
    "session.revoked": async () => { calls++; if (calls === 1) { await first.promise; throw new Error("private-database-detail"); } },
    "user.access_changed": async () => undefined,
  } });
  try {
    state.dispatcher.dispatch(session("one-target"));
    await setImmediate();
    state.dispatcher.dispatch(session("one-target"));
    first.resolve();
    await setImmediate();
    assert.equal(calls, 2);
    assert.equal(state.dispatcher.getDiagnostics().handlerFailures, 1);
    assert.equal(state.dispatcher.getDiagnostics().processed, 1);
    assert.equal(state.logs.filter((entry) => entry.event === "notification_handler_failed").length, 1);
    assert(!JSON.stringify(state.logs).includes("private-database-detail"));
  } finally { first.resolve(); await state.dispatcher.stop(); }
});

test("reconciliation requests coalesce during an active sweep without discarding a later request or notification", async () => {
  const first = deferred();
  let sweeps = 0;
  const state = harness({ concurrency: 2, reconcile: async () => { sweeps++; if (sweeps === 1) await first.promise; } });
  try {
    state.dispatcher.reconcile();
    await setImmediate();
    for (let index = 0; index < 100; index++) state.dispatcher.reconcile();
    assert(state.dispatcher.dispatch(session("during-recovery")));
    await setImmediate();
    assert.equal(sweeps, 1);
    assert.deepEqual(state.handled, [session("during-recovery")]);
    assert.equal(state.dispatcher.getDiagnostics().reconciliationNeeded, true);
    first.resolve();
    await setImmediate();
    assert.equal(sweeps, 2);
    assert.equal(state.dispatcher.getDiagnostics().reconciling, false);
    assert.equal(state.dispatcher.getDiagnostics().reconciliationNeeded, false);
  } finally { first.resolve(); await state.dispatcher.stop(); }
});

test("a failed reconciliation does not stop a subsequent sweep or supported notification", async () => {
  let attempts = 0;
  const state = harness({ reconcile: async () => { attempts++; if (attempts === 1) throw new Error("private-query-error"); } });
  try {
    state.dispatcher.reconcile();
    await setImmediate();
    assert.equal(state.dispatcher.getDiagnostics().handlerFailures, 1);
    state.dispatcher.reconcile();
    state.dispatcher.dispatch(user("after-outage"));
    await setImmediate();
    assert.equal(attempts, 2);
    assert.equal(state.dispatcher.getDiagnostics().reconciliations, 1);
    assert.deepEqual(state.handled, [user("after-outage")]);
    assert(!JSON.stringify(state.logs).includes("private-query-error"));
  } finally { await state.dispatcher.stop(); }
});

test("duplicate event identifiers remain safe without requiring an unbounded processed-ID collection", async () => {
  const state = harness();
  try {
    for (let index = 0; index < 100; index++) {
      assert(state.dispatcher.dispatch(session("same-target")));
      await setImmediate();
    }
    assert.equal(state.handled.length, 100);
    assert.equal(new Set(state.handled.map((event) => event.eventId)).size, 1);
    assert.equal(state.dispatcher.getDiagnostics().pending, 0);
    assert.equal(state.dispatcher.getDiagnostics().active, 0);
  } finally { await state.dispatcher.stop(); }
});

test("malformed bursts produce bounded sanitized logs while valid events continue", async () => {
  let now = 10_000;
  const state = harness({ now: () => now });
  try {
    for (let index = 0; index < 1000; index++) state.dispatcher.receive(realtimeNotificationChannel, "private-invalid-payload");
    assert.equal(state.logs.length, 1);
    assert.equal(state.dispatcher.getDiagnostics().rejected, 1000);
    assert(!JSON.stringify(state.logs).includes("private-invalid-payload"));
    now += 30_000;
    state.dispatcher.receive(realtimeNotificationChannel, "still-invalid");
    assert.equal(state.logs.length, 2);
    state.dispatcher.dispatch(session("valid-after-burst"));
    await setImmediate();
    assert.equal(state.handled.length, 1);
  } finally { await state.dispatcher.stop(); }
});

test("shutdown clears queued work, rejects late signals and waits idempotently for active handlers", async () => {
  const active = deferred();
  const targets: string[] = [];
  const state = harness({ concurrency: 1, handlers: {
    "session.revoked": async (event) => { targets.push(event.sessionId); await active.promise; },
    "user.access_changed": async () => undefined,
  } });
  state.dispatcher.dispatch(session("active"));
  await setImmediate();
  state.dispatcher.dispatch(session("queued"));
  const stopped = state.dispatcher.stop();
  assert.equal(state.dispatcher.stop(), stopped);
  let finished = false;
  void stopped.then(() => { finished = true; });
  assert.equal(state.dispatcher.getDiagnostics().pending, 0);
  assert.equal(state.dispatcher.getDiagnostics().accepting, false);
  assert.equal(state.dispatcher.dispatch(session("late")), false);
  assert.equal(state.dispatcher.receive(realtimeNotificationChannel, JSON.stringify(user("late"))), false);
  state.dispatcher.reconcile();
  await setImmediate();
  assert.equal(finished, false);
  active.resolve();
  await stopped;
  assert.deepEqual(targets, ["active"]);
  assert.equal(state.dispatcher.getDiagnostics().active, 0);
  assert.equal(state.reconciliations, 0);
});

test("shutdown before queued microtasks start prevents new database work and leaves stopped reconciliation state", async () => {
  const state = harness();
  state.dispatcher.reconcile();
  state.dispatcher.dispatch(session("not-started"));
  await state.dispatcher.stop();
  assert.deepEqual(state.handled, []);
  assert.equal(state.reconciliations, 0);
  assert.equal(state.dispatcher.getDiagnostics().active, 0);
  assert.equal(state.dispatcher.getDiagnostics().reconciling, false);
  assert.equal(state.dispatcher.getDiagnostics().reconciliationNeeded, false);
});
