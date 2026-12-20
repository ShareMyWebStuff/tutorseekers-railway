import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";

const roomId = "10000000-0000-4000-8000-000000000001";
const flush = async () => { for (let index = 0; index < 100; index++) await Promise.resolve(); };
const state = (overrides: Partial<RoomPermissionState> = {}): RoomPermissionState => ({ role: "student", fence: "current-admission",
  sessionExpiresAt: Date.now() + 60_000, expiresAt: null, visibilityKey: "unblocked", visibleSequence: "0", canSend: true, relatedUserIds: [], ...overrides });
function deferred<Value>() {
  let resolve!: (value: Value) => void, reject!: (reason: Error) => void;
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(t: TestContext, options: { join?: () => Promise<void>; queueMax?: number } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const lookups: ReturnType<typeof deferred<RoomPermissionState | null>>[] = [], joins: string[] = [], leaves: string[] = [], events: string[] = [];
  let healthy = true;
  const manager = createRoomSubscriptionManager({ concurrency: 1, queueMax: options.queueMax ?? 10,
    lookup: async () => { const held = deferred<RoomPermissionState | null>(); lookups.push(held); return held.promise; },
    isHealthy: () => healthy, emit(_socket, name) { events.push(name); },
    async join(socket) { joins.push(socket); await options.join?.(); }, async leave(socket) { leaves.push(socket); } });
  const add = (socketId = "viewer") => manager.register({ socketId, userId: socketId, sessionId: `${socketId}-session`, role: "student", isCurrent: () => true });
  add();
  const tick = async (duration = 40) => { t.mock.timers.tick(duration); await flush(); };
  const request = () => ({ roomId, subscriptionId: randomUUID() });
  const subscribe = (input = request(), socketId = "viewer", onAck?: (value: RoomSubscriptionAcknowledgement) => void) => {
    const answers: RoomSubscriptionAcknowledgement[] = [];
    manager.subscribe(socketId, input, (value: RoomSubscriptionAcknowledgement) => { answers.push(value); onAck?.(value); });
    return { input, answers };
  };
  t.after(async () => { manager.stop(); for (const held of lookups) held.resolve(null); await flush(); });
  return { manager, lookups, joins, leaves, events, add, tick, request, subscribe, healthy: (value: boolean) => { healthy = value; } };
}
function idle(manager: ReturnType<typeof createRoomSubscriptionManager>) {
  const value = manager.getDiagnostics();
  for (const key of ["sources", "subscriptions", "pending", "pendingSources", "pendingAcknowledgements", "active", "timerCount", "expiryEntries"] as const) assert.equal(value[key], 0, `Cleanup retained ${key}.`);
}

for (const permitted of [true, false]) test(`initial acknowledgement follows membership invalidation to fresh ${permitted ? "admission" : "denial"}`, async t => {
  const h = harness(t), pending = h.subscribe(); await h.tick(); assert.equal(h.lookups.length, 1);
  h.manager.invalidateMembership(roomId, "viewer");
  h.lookups[0].resolve(state({ fence: "obsolete-initial-snapshot" })); await flush();
  assert.deepEqual(pending.answers, [], "The pre-invalidation lookup must not acknowledge authority.");
  assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(permitted ? state({ fence: "fresh-admission" }) : null); await flush();
  assert.deepEqual(pending.answers, [permitted ? { ok: true, ...pending.input } : { ok: false, code: "NOT_AVAILABLE" }]);
  assert.equal(h.joins.length, permitted ? 1 : 0);
  h.manager.stop(); await flush(); idle(h.manager);
});

for (const kind of ["room", "user", "session", "posting", "reconcile"] as const) test(`${kind} security revisions preserve a pending current-subscription acknowledgement`, async t => {
  const h = harness(t), pending = h.subscribe(); await h.tick();
  if (kind === "room") h.manager.invalidateRoom(roomId);
  if (kind === "user") h.manager.invalidateUser("viewer");
  if (kind === "session") h.manager.invalidateSession("viewer-session");
  if (kind === "posting") h.manager.invalidatePosting(roomId, "viewer");
  if (kind === "reconcile") await h.manager.reconcile();
  h.lookups[0].resolve(state()); await flush(); assert.deepEqual(pending.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(state({ canSend: false })); await flush();
  assert.deepEqual(pending.answers, [{ ok: true, ...pending.input }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("rapid repeated invalidations coalesce without losing either running or queued acknowledgements", async t => {
  const h = harness(t), first = h.subscribe(); await h.tick();
  h.manager.invalidateMembership(roomId, "viewer"); const second = h.subscribe(first.input);
  for (let index = 0; index < 100; index++) h.manager.invalidateMembership(roomId, "viewer");
  assert.equal(h.manager.getDiagnostics().pendingSources, 1);
  h.lookups[0].resolve(state()); await flush(); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(first.answers, [{ ok: true, ...first.input }]); assert.deepEqual(second.answers, [{ ok: true, ...first.input }]);
  assert.equal(h.manager.getDiagnostics().queries, 2); assert(h.manager.getDiagnostics().maximumPending <= 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("subscription replacement rejects the old request immediately and grants only the replacement", async t => {
  const h = harness(t), first = h.subscribe(); await h.tick(); const replacement = h.subscribe();
  assert.deepEqual(first.answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.deepEqual(replacement.answers, []);
  h.lookups[0].resolve(state()); await flush(); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(first.answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.deepEqual(replacement.answers, [{ ok: true, ...replacement.input }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

for (const kind of ["unsubscribe", "unregister", "stop"] as const) test(`${kind} settles a held acknowledgement before its obsolete lookup returns`, async t => {
  const h = harness(t), unregister = h.add("retiring"), pending = h.subscribe(h.request(), "retiring"); await h.tick();
  if (kind === "unsubscribe") h.manager.unsubscribe("retiring", pending.input);
  if (kind === "unregister") unregister();
  if (kind === "stop") h.manager.stop();
  assert.deepEqual(pending.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.lookups[0].resolve(state()); await flush();
  assert.deepEqual(pending.answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.equal(h.joins.length, 0);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("shutdown drains both running and queued owners before rejecting callback-driven admission", async t => {
  const h = harness(t); h.add("queued"); const late: RoomSubscriptionAcknowledgement[] = [];
  const first = h.subscribe(undefined, "viewer", () => {
    const identity = { socketId: "late", userId: "late", sessionId: "late-session", role: "student" as const, isCurrent: () => true };
    h.manager.register(identity); h.manager.subscribe("late", h.request(), (value: RoomSubscriptionAcknowledgement) => late.push(value), identity);
  });
  await h.tick(); const second = h.subscribe(undefined, "queued"); h.manager.stop();
  assert.deepEqual(first.answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert.deepEqual(second.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  assert.deepEqual(late, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.lookups[0].resolve(state()); await flush(); idle(h.manager); assert.equal(h.lookups.length, 1);
});

test("a positive callback cannot let the remaining batch publish authority after reentrant invalidation", async t => {
  const h = harness(t), input = h.request();
  const first = h.subscribe(input, "viewer", value => { if (value.ok) h.manager.invalidateMembership(roomId, "viewer"); });
  const second = h.subscribe(input); await h.tick(); h.lookups[0].resolve(state()); await flush();
  assert.deepEqual(first.answers, [{ ok: true, ...input }]); assert.deepEqual(second.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(null); await flush();
  assert.deepEqual(second.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("callback-driven replacement rejects remaining old acknowledgements without removing its new view", async t => {
  const h = harness(t), input = h.request(); let replacement: ReturnType<typeof h.subscribe> | undefined;
  h.subscribe(input, "viewer", value => { if (value.ok) replacement = h.subscribe(); }); const second = h.subscribe(input);
  await h.tick(); h.lookups[0].resolve(state()); await flush();
  assert(replacement); assert.deepEqual(second.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(replacement.answers, [{ ok: true, ...replacement.input }]); assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("a denial callback may start a new view after the retired view has finished teardown", async t => {
  const h = harness(t); let replacement: ReturnType<typeof h.subscribe> | undefined;
  const first = h.subscribe(undefined, "viewer", value => { if (!value.ok) replacement = h.subscribe(); });
  await h.tick(); h.lookups[0].resolve(null); await flush(); await h.tick();
  assert.deepEqual(first.answers, [{ ok: false, code: "NOT_AVAILABLE" }]); assert(replacement); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush(); assert.deepEqual(replacement.answers, [{ ok: true, ...replacement.input }]);
  assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("the twelve-callback bound spans queued/running revisions and counts repeated callback functions separately", async t => {
  const h = harness(t), input = h.request(), answers: RoomSubscriptionAcknowledgement[] = [], rejected: RoomSubscriptionAcknowledgement[] = [];
  const callback = (value: RoomSubscriptionAcknowledgement) => { answers.push(value); if (answers.length === 1) throw new Error("Controlled acknowledgement handler failure."); };
  h.manager.subscribe("viewer", input, callback); await h.tick();
  for (let index = 0; index < 11; index++) h.manager.subscribe("viewer", input, callback);
  await h.tick(2_000); h.manager.subscribe("viewer", input, (value: RoomSubscriptionAcknowledgement) => rejected.push(value));
  assert.deepEqual(rejected, [{ ok: false, code: "UNAVAILABLE" }]);
  assert.equal(h.manager.getDiagnostics().pendingAcknowledgements, 12);
  for (let index = 0; index < 20; index++) h.manager.invalidateMembership(roomId, "viewer");
  h.lookups[0].resolve(state()); await flush(); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush(); assert.equal(answers.length, 12); assert(answers.every(value => value.ok));
  assert.equal(h.manager.getDiagnostics().pendingAcknowledgements, 0);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("an obsolete lookup failure preserves the original request for the fresh revision", async t => {
  const h = harness(t), pending = h.subscribe(); await h.tick(); h.manager.invalidateMembership(roomId, "viewer");
  h.lookups[0].reject(new Error("Controlled obsolete lookup failure.")); await flush();
  assert.deepEqual(pending.answers, []); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush(); assert.deepEqual(pending.answers, [{ ok: true, ...pending.input }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("current lookup failure and service unavailability each settle once without retaining callbacks", async t => {
  const h = harness(t), pending = h.subscribe(); await h.tick();
  h.lookups[0].reject(new Error("Controlled current lookup failure.")); await flush();
  assert.deepEqual(pending.answers, [{ ok: false, code: "UNAVAILABLE" }]);
  const next = h.subscribe(pending.input); await h.tick(); h.healthy(false); h.manager.unavailable();
  assert.deepEqual(next.answers, [{ ok: false, code: "UNAVAILABLE" }]);
  h.lookups[1].resolve(state()); await flush(); assert.equal(pending.answers.length, 1); assert.equal(next.answers.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("membership invalidation while adapter join is held rechecks authority before acknowledging", async t => {
  const joined = deferred<void>(); let joins = 0;
  const h = harness(t, { join: async () => { if (++joins === 1) await joined.promise; } }), pending = h.subscribe();
  await h.tick(); h.lookups[0].resolve(state()); await flush(); assert.equal(h.joins.length, 1);
  h.manager.invalidateMembership(roomId, "viewer"); joined.resolve(); await flush();
  assert.deepEqual(pending.answers, []); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(null); await flush(); assert.deepEqual(pending.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  assert.equal(h.joins.length, 1); assert.equal(h.leaves.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("a later same-revision request awaits its own fresh lookup instead of the older running snapshot", async t => {
  const h = harness(t), first = h.subscribe(); await h.tick(); const later = h.subscribe(first.input);
  h.lookups[0].resolve(state()); await flush();
  assert.deepEqual(first.answers, [{ ok: true, ...first.input }]); assert.deepEqual(later.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(null); await flush();
  assert.deepEqual(later.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("a subscribe created inside a positive callback awaits fresh work", async t => {
  const h = harness(t), input = h.request(); let later: ReturnType<typeof h.subscribe> | undefined;
  h.subscribe(input, "viewer", value => { if (value.ok) later = h.subscribe(input); });
  await h.tick(); h.lookups[0].resolve(state()); await flush(); assert(later); assert.deepEqual(later.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(null); await flush();
  assert.deepEqual(later.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("a negative old callback's newer subscription cannot be overwritten by the outer replacement", async t => {
  const h = harness(t); let newest: ReturnType<typeof h.subscribe> | undefined;
  const original = h.subscribe(undefined, "viewer", value => { if (!value.ok) newest = h.subscribe(); }); await h.tick();
  const outer = h.subscribe(); assert(newest);
  assert.deepEqual(original.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  assert.deepEqual(outer.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.lookups[0].resolve(state()); await flush(); assert.equal(h.lookups.length, 2);
  h.lookups[1].resolve(state()); await flush(); assert.deepEqual(newest.answers, [{ ok: true, ...newest.input }]);
  assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("unregister detaches its source before a negative callback attempts to resubscribe", async t => {
  const h = harness(t), unregister = h.add("retiring"); let later: ReturnType<typeof h.subscribe> | undefined;
  h.subscribe(undefined, "retiring", value => { if (!value.ok) later = h.subscribe(undefined, "retiring"); }); await h.tick();
  unregister(); assert(later); assert.deepEqual(later.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  h.lookups[0].resolve(state()); await flush(); assert.equal(h.lookups.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

for (const expiry of ["session", "room"] as const) test(`callback reentrancy cannot grant another request after ${expiry} expiry`, async t => {
  const h = harness(t), input = h.request();
  const first = h.subscribe(input, "viewer", value => { if (value.ok) t.mock.timers.tick(100); }); const second = h.subscribe(input);
  await h.tick(); h.lookups[0].resolve(state(expiry === "session" ? { sessionExpiresAt: Date.now() + 100 } : { expiresAt: Date.now() + 100 })); await flush();
  assert.deepEqual(first.answers, [{ ok: true, ...input }]); assert.deepEqual(second.answers, [{ ok: false, code: "NOT_AVAILABLE" }]);
  assert.equal(h.lookups.length, 1); h.manager.stop(); await flush(); idle(h.manager);
});

test("an older lookup failure rejects only its request while the later same-revision lookup may grant", async t => {
  const h = harness(t), first = h.subscribe(); await h.tick(); const later = h.subscribe(first.input);
  h.lookups[0].reject(new Error("Controlled older lookup failure.")); await flush();
  assert.deepEqual(first.answers, [{ ok: false, code: "UNAVAILABLE" }]); assert.deepEqual(later.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(later.answers, [{ ok: true, ...later.input }]); assert.equal(first.answers.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("an older join failure rejects only its request while the later same-revision lookup may grant", async t => {
  const joining = deferred<void>(); let attempts = 0;
  const h = harness(t, { join: async () => { if (++attempts === 1) await joining.promise; } }), first = h.subscribe();
  await h.tick(); h.lookups[0].resolve(state()); await flush(); const later = h.subscribe(first.input);
  joining.reject(new Error("Controlled older join failure.")); await flush();
  assert.deepEqual(first.answers, [{ ok: false, code: "UNAVAILABLE" }]); assert.deepEqual(later.answers, []);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(later.answers, [{ ok: true, ...later.input }]); assert.equal(first.answers.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});

test("queue rejection settles only the new request and preserves its older running acknowledgement", async t => {
  const h = harness(t, { queueMax: 1 }); h.add("queued");
  const first = h.subscribe(); await h.tick(); const queued = h.subscribe(undefined, "queued"); const rejected = h.subscribe(first.input);
  assert.deepEqual(rejected.answers, [{ ok: false, code: "UNAVAILABLE" }]); assert.deepEqual(first.answers, []); assert.deepEqual(queued.answers, []);
  assert.equal(h.manager.getDiagnostics().pendingAcknowledgements, 2);
  h.lookups[0].resolve(state()); await flush(); assert.deepEqual(first.answers, [{ ok: true, ...first.input }]);
  assert.equal(h.lookups.length, 2); h.lookups[1].resolve(state()); await flush();
  assert.deepEqual(queued.answers, [{ ok: true, ...queued.input }]); assert.equal(rejected.answers.length, 1);
  h.manager.stop(); await flush(); idle(h.manager);
});
