import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime";
import type { RoomTypingAcknowledgement } from "../shared/realtime/room-typing-events";

const busyRoom = "10000000-0000-4000-8000-000000000001", smallerRoom = "10000000-0000-4000-8000-000000000002";
const flush = async () => { for (let index = 0; index < 200; index++) await Promise.resolve(); };
const allowed = (overrides: Partial<RoomPermissionState> = {}): RoomPermissionState => ({ role: "student", fence: "current-admission", sessionExpiresAt: Date.now() + 600_000,
  expiresAt: null, visibilityKey: "unblocked", visibleSequence: "1", canSend: true, relatedUserIds: [], ...overrides });
function harness(t: TestContext, queueMax = 2) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const peers = new Map<string, { roomId: string; subscriptionId: string }>(), states = new Map<string, RoomPermissionState | null>();
  const events: { socket: string; event: string }[] = [], lookups: { user: string; resolve(value: RoomPermissionState | null): void }[] = [];
  let held = false, healthy = true, healthChecks = 0, healthBudget = Infinity, onEvent: ((socket: string, event: string) => void) | undefined;
  const manager = createRoomSubscriptionManager({ concurrency: 1, queueMax, isHealthy: () => { assert(++healthChecks <= healthBudget, "Health loss caused an unbounded zero-delay retry loop."); return healthy; },
    lookup: async (_room, user) => !held ? states.get(user) ?? null : new Promise<RoomPermissionState | null>(resolve => lookups.push({ user, resolve })),
    async occupancyLookup(_room, candidates) { return { members: [...new Set(candidates.map(value => value.userId))].map(userId => ({ userId, shareRoomPresence: true,
      shareRoomTyping: true, displayName: userId, roomRole: "member" as const })), grants: candidates.map(candidate => ({ ...candidate,
      sessionExpiresAt: states.get(candidate.userId)?.sessionExpiresAt ?? 0, canSend: states.get(candidate.userId)?.canSend ?? false })), blockedPairs: [], expiresAt: null }; },
    async join() {}, async leave() {}, emit(socket, event) { events.push({ socket, event }); onEvent?.(socket, event); } });
  const advance = async (ms = 40) => { t.mock.timers.tick(ms); await flush(); };
  const request = (user: string, roomId = busyRoom, onAck?: (answer: RoomSubscriptionAcknowledgement) => void) => {
    const input = { roomId, subscriptionId: randomUUID() }, answers: RoomSubscriptionAcknowledgement[] = [];
    peers.set(user, input); states.set(user, allowed());
    manager.register({ socketId: user, userId: user, sessionId: `${user}-session`, role: "student", isCurrent: () => true });
    manager.subscribe(user, input, (answer: RoomSubscriptionAcknowledgement) => { answers.push(answer); onAck?.(answer); });
    return { input, answers };
  };
  const add = async (user: string, roomId = busyRoom) => {
    const pending = request(user, roomId); await advance(); assert.deepEqual(pending.answers, [{ ok: true, ...pending.input }]);
    manager.visibility(user, { ...pending.input, visible: true }); await advance();
  };
  const start = (user: string) => {
    let answer: RoomTypingAcknowledgement | undefined;
    manager.typingStart(user, { version: 1, ...peers.get(user)! }, (value: RoomTypingAcknowledgement) => { answer = value; }); return answer;
  };
  const finish = async (index: number) => { const lookup = lookups[index]; assert(lookup, `Missing held lookup ${index}.`); lookup.resolve(states.get(lookup.user) ?? null); await flush(); };
  const close = async () => {
    manager.stop(); for (const lookup of lookups) lookup.resolve(null); await flush();
    const room = manager.getDiagnostics(), occupancy = manager.getOccupancyDiagnostics(), typing = manager.getTypingDiagnostics();
    for (const key of ["sources", "subscriptions", "pending", "pendingSources", "pendingAcknowledgements", "active", "timerCount", "expiryEntries"] as const) assert.equal(room[key], 0, `Room cleanup retained ${key}.`);
    assert.equal(occupancy.rooms + occupancy.pending + occupancy.active + occupancy.subscriptions + occupancy.timerCount + occupancy.expiryEntries, 0);
    assert.equal(typing.sources + typing.rooms + typing.pending + typing.active + typing.timerCount + typing.immediateCount, 0);
    assert(room.maximumPending <= queueMax); assert(room.maximumActive <= 1);
  };
  t.after(close);
  return { manager, peers, states, events, lookups, request, add, start, advance, finish, close,
    hold: () => { held = true; events.length = 0; }, healthy: (value: boolean) => { healthy = value; },
    boundHealthChecks: (maximum: number) => { healthBudget = healthChecks + maximum; }, onEvent: (callback: typeof onEvent) => { onEvent = callback; } };
}

test("ordinary queue overflow preserves current occupancy and legitimate typing authority", async t => {
  const h = harness(t); for (const user of ["blocker", "queued", "tail"]) await h.add(user);
  assert.equal(h.manager.getOccupancyDiagnostics().subscriptions, 3); h.hold(); h.manager.changed(busyRoom); await h.advance();
  assert.equal(h.manager.getOccupancyDiagnostics().subscriptions, 3, "Optional permission work must not withdraw a still-valid occupancy source.");
  assert.equal(h.start("tail")?.ok, true, "Ordinary overload must not conceal a legitimate current typing source.");
  assert(!h.events.some(value => value.event === "chat:room:unavailable")); await h.close();
});

test("anchored overflow retries admit tail and smaller-room work during repeated same-order fanout", async t => {
  const h = harness(t); for (const user of ["blocker", "queued", "tail"]) await h.add(user); await h.add("small", smallerRoom);
  h.hold(); h.manager.changed(busyRoom); h.manager.changed(smallerRoom); await h.advance();
  for (let index = 0; index < 8; index++) {
    h.manager.changed(busyRoom); h.manager.changed(smallerRoom); await h.advance(400);
    await h.finish(index);
  }
  assert(h.lookups.some(value => value.user === "tail"), "Fixed-order input must not postpone the overflowed tail indefinitely.");
  assert(h.lookups.some(value => value.user === "small"), "A smaller room must get a fresh permission check while the busy room continues.");
  assert.equal(h.manager.getOccupancyDiagnostics().subscriptions, 4); assert.equal(h.start("tail")?.ok, true);
  assert(!h.events.some(value => value.event === "chat:room:unavailable")); await h.close();
});

test("security invalidation during deferred ordinary work stays fenced until its forced fresh denial", async t => {
  const h = harness(t, 1); for (const user of ["blocker", "target"]) await h.add(user);
  h.hold(); h.manager.changed(busyRoom); await h.advance(); h.manager.changed(busyRoom);
  h.states.set("target", null); h.manager.invalidateMembership(busyRoom, "target");
  assert.equal(h.start("target")?.ok, false);
  assert(h.events.some(value => value.socket === "target" && value.event === "chat:room:unavailable"));
  await h.advance(1_100);
  for (let index = 0; index < 4 && h.lookups[index] && !h.lookups.some(value => value.user === "target"); index++) await h.finish(index);
  const index = h.lookups.findIndex(value => value.user === "target"); assert(index >= 0, "Forced deferred work must retain its admission opportunity.");
  await h.finish(index); assert.equal(h.manager.getDiagnostics().subscriptions, 1);
  assert(!h.events.some(value => value.socket === "target" && value.event === "chat:room:changed")); await h.close();
});

test("new acknowledgement overflow fails once without granting a cached admission", async t => {
  const h = harness(t, 1); await h.add("blocker"); await h.add("queued"); h.hold(); h.manager.changed(busyRoom); await h.advance(); h.manager.changed(busyRoom);
  const pending = h.request("new-view"); assert.deepEqual(pending.answers, [{ ok: false, code: "UNAVAILABLE" }]);
  assert.equal(h.start("new-view")?.ok, false); await h.close(); assert.deepEqual(pending.answers, [{ ok: false, code: "UNAVAILABLE" }]);
});

for (const kind of ["session", "room", "posting"] as const) test(`${kind} deadline cannot retain positive authority under ordinary overflow`, async t => {
  const h = harness(t, 1); await h.add("blocker"); await h.add("expired");
  h.states.set("expired", allowed(kind === "session" ? { sessionExpiresAt: Date.now() + 500 } : kind === "room" ? { expiresAt: Date.now() + 500 }
    : { canSend: false, postingMute: { muted: true, expiresAt: new Date(Date.now() + 500).toISOString(), serverNow: new Date().toISOString() } }));
  let refreshed: RoomSubscriptionAcknowledgement | undefined;
  h.manager.subscribe("expired", h.peers.get("expired"), (value: RoomSubscriptionAcknowledgement) => { refreshed = value; });
  await h.advance(); assert(refreshed?.ok, "The finite deadline must be loaded before introducing queue pressure.");
  h.hold(); h.manager.changed(busyRoom); await h.advance();
  await h.advance(600); h.manager.changed(busyRoom);
  assert.equal(h.start("expired")?.ok, false); await h.close();
});

test("unhealthy service never uses preserved ordinary authority", async t => {
  const h = harness(t, 1); await h.add("blocker"); await h.add("target"); h.hold(); h.healthy(false); h.manager.changed(busyRoom);
  assert.equal(h.start("target")?.ok, false); assert(h.events.some(value => value.socket === "target" && value.event === "chat:room:unavailable")); await h.close();
});

test("callback-driven shutdown during a blocked expiry drain cannot restore old heap ownership", async t => {
  const h = harness(t, 1); await h.add("blocker"); await h.add("tail"); await h.add("expiring", smallerRoom);
  h.states.set("expiring", allowed({ sessionExpiresAt: Date.now() + 1_100 }));
  h.manager.subscribe("expiring", h.peers.get("expiring"), () => {}); await h.advance();
  h.hold(); h.manager.changed(busyRoom); await h.advance(); h.manager.changed(busyRoom); h.manager.changed(smallerRoom);
  let stopped = false;
  h.onEvent((socket, event) => { if (socket === "expiring" && event === "chat:room:unavailable") { stopped = true; h.manager.stop(); } });
  await h.advance(1_500); assert.equal(h.start("expiring")?.ok, false, "An actual expiry denies activity before a blocked queue drains.");
  await h.advance(1_000); assert(stopped, "The bounded retry must reach the expired second source while the queue stays full.");
  await h.close();
});

test("health loss suspends an overdue overflow anchor without a zero-delay loop and permits fresh recovery", async t => {
  const h = harness(t, 1); await h.add("blocker"); await h.add("target"); h.hold(); h.manager.changed(busyRoom); await h.advance();
  assert.equal(h.manager.getDiagnostics().pending, 0, "The held worker must leave capacity available before the health loss.");
  h.healthy(false); h.boundHealthChecks(200); await h.advance(2_000);
  assert.equal(h.start("target")?.ok, false);
  h.healthy(true); await h.manager.reconcile(); await h.advance(1_100);
  for (let index = 0; index < 5 && h.lookups[index]; index++) { await h.finish(index); if (h.lookups.slice(0, index + 1).some(value => value.user === "target")) break; }
  assert(h.lookups.some(value => value.user === "target"), "Recovery must use a fresh current permission lookup.");
  await h.close();
});
