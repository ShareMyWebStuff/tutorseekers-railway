import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";

const busyRoom = "10000000-0000-4000-8000-000000000001";
const smallerRoom = "10000000-0000-4000-8000-000000000002";
const finalRoom = "10000000-0000-4000-8000-000000000003";
const flush = async () => { for (let index = 0; index < 400; index++) await Promise.resolve(); };
const permitted = (overrides: Partial<RoomPermissionState> = {}): RoomPermissionState => ({ role: "student", fence: "current-admission",
  sessionExpiresAt: Date.now() + 60_000, expiresAt: null, visibilityKey: "unblocked", visibleSequence: "0", canSend: true, relatedUserIds: [], ...overrides });

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const states = new Map<string, RoomPermissionState | null>();
  const events: { user: string; event: string }[] = [];
  const lookups: { user: string; room: string; resolve(value: RoomPermissionState | null): void }[] = [];
  const requests = new Map<string, { input: { roomId: string; subscriptionId: string }; answers: RoomSubscriptionAcknowledgement[] }>();
  let held = false;
  const manager = createRoomSubscriptionManager({ concurrency: 1, queueMax: 100,
    lookup: async (room, user) => {
      if (!held) return states.get(user) ?? null;
      return new Promise<RoomPermissionState | null>(resolve => { lookups.push({ user, room, resolve }); });
    }, isHealthy: () => true, emit(user, event) { events.push({ user, event }); }, async join() {}, async leave() {} });
  const add = (user: string, roomId = busyRoom, value: RoomPermissionState | null = permitted()) => {
    states.set(user, value);
    manager.register({ socketId: user, userId: user, sessionId: `${user}-session`, role: "student", isCurrent: () => true });
    const request = { input: { roomId, subscriptionId: randomUUID() }, answers: [] as RoomSubscriptionAcknowledgement[] };
    requests.set(user, request);
    manager.subscribe(user, request.input, (answer: RoomSubscriptionAcknowledgement) => request.answers.push(answer));
    return request;
  };
  const tick = async (ms = 40) => { t.mock.timers.tick(ms); await flush(); };
  const ready = async () => {
    await tick();
    for (const request of requests.values()) assert.deepEqual(request.answers, [{ ok: true, ...request.input }]);
    events.length = 0; held = true;
  };
  const finish = async (index: number) => {
    const lookup = lookups[index]; assert(lookup, `Expected held lookup ${index}.`);
    lookup.resolve(states.get(lookup.user) ?? null); await flush();
  };
  const close = async () => {
    manager.stop(); for (const lookup of lookups) lookup.resolve(null); await flush();
    const diagnostics = manager.getDiagnostics();
    for (const key of ["sources", "subscriptions", "pending", "pendingSources", "pendingAcknowledgements", "active", "timerCount", "expiryEntries"] as const)
      assert.equal(diagnostics[key], 0, `Cleanup retained ${key}.`);
    assert(diagnostics.maximumActive <= 1); assert(diagnostics.maximumPending <= 100);
  };
  t.after(close);
  return { manager, states, events, lookups, add, tick, ready, finish, close };
}

test("current membership denial passes an older ordinary message backlog without granting stale authority", async t => {
  const h = harness(t); h.add("blocker");
  for (let index = 0; index < 20; index++) h.add(`ordinary-${index}`);
  h.add("removed-target"); await h.ready();
  h.manager.changed(busyRoom); await h.tick(); assert.equal(h.lookups[0].user, "blocker");
  h.states.set("removed-target", null); h.manager.invalidateMembership(busyRoom, "removed-target");
  await h.finish(0);
  assert.equal(h.lookups[1].user, "removed-target", "Current denial must not wait for every ordinary message recheck.");
  await h.finish(1);
  assert(h.events.some(value => value.user === "removed-target" && value.event === "chat:room:unavailable"));
  assert(!h.events.some(value => value.user === "removed-target" && value.event === "chat:room:changed"));
  assert.equal(h.lookups.filter(value => value.user.startsWith("ordinary-")).length, 1);
  await h.close();
});

test("posting withdrawal is reconciled before unrelated queued message permissions", async t => {
  const h = harness(t); h.add("blocker");
  for (let index = 0; index < 20; index++) h.add(`ordinary-${index}`);
  h.add("muted-target"); await h.ready(); h.manager.changed(busyRoom); await h.tick();
  h.states.set("muted-target", permitted({ canSend: false, postingMute: { muted: true, expiresAt: null, serverNow: new Date().toISOString() } }));
  h.manager.invalidatePosting(busyRoom, "muted-target"); await h.finish(0);
  assert.equal(h.lookups[1].user, "muted-target"); await h.finish(1);
  assert.equal(h.manager.getDiagnostics().subscriptions, 22, "Posting denial must retain reading membership.");
  assert.equal(h.events.filter(value => value.user === "muted-target" && value.event === "chat:room:unavailable").length, 0);
  assert(h.events.some(value => value.user === "muted-target" && value.event === "chat:room:changed"));
  await h.close();
});

test("fresh subscription acknowledgements pass ordinary backlog and preserve FIFO within their class", async t => {
  const h = harness(t); h.add("blocker");
  for (let index = 0; index < 20; index++) h.add(`ordinary-${index}`);
  await h.ready(); h.manager.changed(busyRoom); await h.tick();
  const first = h.add("reconnected-first"), second = h.add("reconnected-second", smallerRoom);
  await h.finish(0); assert.equal(h.lookups[1].user, "reconnected-first");
  await h.finish(1); assert.deepEqual(first.answers, [{ ok: true, ...first.input }]); assert.deepEqual(second.answers, []);
  assert.equal(h.lookups[2].user, "reconnected-second"); await h.finish(2);
  assert.deepEqual(second.answers, [{ ok: true, ...second.input }]);
  assert.equal(h.lookups.filter(value => value.user.startsWith("ordinary-")).length, 1);
  await h.close();
});

test("a due finite posting expiry receives a fresh authoritative check ahead of ordinary backlog", async t => {
  const h = harness(t); h.add("blocker");
  for (let index = 0; index < 20; index++) h.add(`ordinary-${index}`);
  h.add("expiry-target", busyRoom, permitted({ canSend: false, postingMute: { muted: true,
    expiresAt: new Date(Date.now() + 1_000).toISOString(), serverNow: new Date().toISOString() } }));
  await h.ready(); h.manager.changed(busyRoom); await h.tick();
  await h.tick(1_000);
  assert(!h.events.some(value => value.user === "expiry-target" && value.event === "chat:room:access-changed"), "A local deadline cannot grant posting.");
  h.states.set("expiry-target", permitted({ postingMute: { muted: false, expiresAt: null, serverNow: new Date().toISOString() } }));
  await h.finish(0); assert.equal(h.lookups[1].user, "expiry-target"); await h.finish(1);
  assert(h.events.some(value => value.user === "expiry-target" && value.event === "chat:room:access-changed"));
  await h.close();
});

test("continuously arriving urgent subscriptions preserve bounded ordinary and cross-room progress", async t => {
  const h = harness(t); h.add("blocker"); h.add("ordinary-first"); h.add("ordinary-small", smallerRoom); h.add("ordinary-final", finalRoom);
  await h.ready();
  for (const user of ["ordinary-first", "ordinary-small", "ordinary-final"]) h.states.set(user, permitted({ visibleSequence: "1" }));
  h.manager.changed(busyRoom); h.manager.changed(smallerRoom); h.manager.changed(finalRoom); await h.tick();
  let nextUrgent = 0;
  const addUrgent = () => h.add(`urgent-${nextUrgent++}`, smallerRoom);
  for (let index = 0; index < 4; index++) addUrgent();
  await h.finish(0);
  assert.equal(h.lookups[1].user, "urgent-0", "Urgent admission must advance while ordinary demand remains queued.");
  const urgentOrder: string[] = [], ordinaryOrder: string[] = [];
  let consecutiveUrgent = 0;
  for (let index = 1; index <= 13; index++) {
    const lookup = h.lookups[index]; assert(lookup);
    if (lookup.user.startsWith("urgent-")) {
      urgentOrder.push(lookup.user); consecutiveUrgent++;
      if (ordinaryOrder.length < 3) assert(consecutiveUrgent <= 3, "Urgent demand must leave one processing opportunity for older ordinary work.");
      addUrgent();
    } else {
      ordinaryOrder.push(lookup.user); consecutiveUrgent = 0;
    }
    await h.finish(index);
  }
  assert.deepEqual(ordinaryOrder, ["ordinary-first", "ordinary-small", "ordinary-final"]);
  assert.deepEqual(urgentOrder, urgentOrder.map((_user, index) => `urgent-${index}`));
  assert(h.manager.getDiagnostics().pendingAcknowledgements > 0, "Progress must occur while urgent requests remain outstanding.");
  assert.equal(h.events.filter(value => value.event === "chat:room:changed" && value.user.startsWith("ordinary-")).length, 3);
  await h.close();
});
