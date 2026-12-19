import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createRoomOccupancyManager, type RoomOccupancySource } from "../realtime/src/messaging/room-occupancy";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime/room-events";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";

const roomId = "10000000-0000-4000-8000-000000000001", subscriptionId = "20000000-0000-4000-8000-000000000001";
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Clock {
  time = 1_000; sequence = 0; timers = new Map<number, { at: number; run(): void }>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => { const id = ++this.sequence; this.timers.set(id, { at: this.time + delay, run }); return id; };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(id as number); };
  async advance(delay: number) {
    const target = this.time + delay;
    for (let i = 0; ; i++) { assert(i < 100_000); const next = [...this.timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]; if (!next || next[1].at > target) break; this.time = next[1].at; this.timers.delete(next[0]); next[1].run(); await flush(); }
    this.time = target; await flush();
  }
}

test("an expired occupancy lease after a failed renewal re-confirms empty typing on a later nonnull authority snapshot", async () => {
  const clock = new Clock(), frames: RoomTypingChanged[] = [], wire: string[] = [];
  const occupancyStamp = { revision: BigInt(0), fingerprint: "", authorized: false, available: false };
  const typingSource: RoomTypingSource = { socketId: "socket", userId: "user", sessionId: "session", roomId, subscriptionId, fence: "admission", canSend: true, sessionExpiresAt: 600_000, expiresAt: null,
    stamp: { revision: BigInt(0) }, current: () => occupancyStamp.authorized === true };
  const occupancySource: RoomOccupancySource = { ...typingSource, role: "student", visible: true, noGrace: false, stamp: occupancyStamp, current: () => true };
  const typing = createRoomTypingManager({ clock, source: id => id === "socket" ? typingSource : undefined, sources: () => [typingSource], isHealthy: () => true,
    emit(_socket, _event, value) { assert(isRoomTypingChanged(value)); frames.push(value); wire.push("typing"); } });
  let fail = false;
  const snapshot = (): RoomOccupancySnapshot => ({ members: [{ userId: "user", shareRoomPresence: true, shareRoomTyping: true, displayName: "Member", roomRole: "member" }],
    grants: [{ userId: "user", sessionId: "session", fence: "admission", sessionExpiresAt: 600_000, canSend: true }], blockedPairs: [], expiresAt: null });
  const occupancy = createRoomOccupancyManager({ clock, sources: () => [occupancySource], isHealthy: () => true,
    async lookup() { if (fail) throw new Error("Controlled isolated lookup failure"); return snapshot(); },
    emit(_socket, event) { wire.push(event); },
    onSnapshot(id, state, observedAt, confirmations = []) {
      if (confirmations.includes(occupancyStamp)) typing.resynchronize(typingSource);
      typing.updateRoom(id, state, observedAt);
    } });
  try {
    occupancy.refresh(roomId); await clock.advance(40); const initial = frames.at(-1)!; assert(initial.canPublish); assert(initial.validUntil > clock.now());
    assert(wire.indexOf("chat:room:occupancy") < wire.indexOf("typing"), "Initial typing confirmation follows authorised occupancy on the same wire.");
    fail = true; await clock.advance(45_100); assert(wire.includes("chat:room:occupancy-unavailable")); assert.equal(occupancyStamp.available, false);
    assert(initial.validUntil < clock.now()); const count = frames.length;
    fail = false; occupancy.refresh(roomId, true); await clock.advance(40);
    assert.equal(occupancyStamp.available, true); assert.equal(frames.length, count + 1);
    const recovered = frames.at(-1)!; assert(BigInt(recovered.revision) > BigInt(initial.revision)); assert(recovered.validUntil > clock.now()); assert(recovered.canPublish); assert.deepEqual(recovered.displayNames, []);
    assert.equal(typing.getDiagnostics().sources, 0); assert.equal(typing.getDiagnostics().databaseOperations, 0);
  } finally { typing.stop(); occupancy.stop(); }
  assert.equal(clock.timers.size, 0);
});

test("50 continuously composing sources survive ordinary individual policy rollover using the unchanged canonical bulk grant", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const frames = new Map<string, RoomTypingChanged>(), received: RoomTypingChanged[] = [];
  const peers: { socketId: string; source: { roomId: string; subscriptionId: string }; release(): void; ack: RoomSubscriptionAcknowledgement | null }[] = [];
  const manager = createRoomSubscriptionManager({ isHealthy: () => true,
    async lookup() { return { role: "student", fence: "admission", sessionExpiresAt: 600_000, expiresAt: null, visibilityKey: "unchanged", visibleSequence: "0", canSend: true, relatedUserIds: [] }; },
    async occupancyLookup(_room, candidates) { return {
      members: candidates.map(c => ({ userId: c.userId, shareRoomPresence: true, shareRoomTyping: true, displayName: "Fictional typist", roomRole: "member" })),
      grants: candidates.map(c => ({ ...c, sessionExpiresAt: 600_000, canSend: true })), blockedPairs: [], expiresAt: null,
    }; },
    async join() {}, async leave() {},
    emit(socketId, event, value) { if (event === "chat:room:typing-changed") { assert(isRoomTypingChanged(value)); frames.set(socketId, value); received.push(value); } },
  });
  const advance = async (delay: number) => { t.mock.timers.tick(delay); for (let i = 0; i < 1_000; i++) await Promise.resolve(); };
  const at = (time: number) => advance(time - Date.now());
  const add = async () => {
    const batch: typeof peers = [];
    for (let i = 0; i < 25; i++) {
      const number = peers.length + 1, socketId = "socket-" + number;
      const source = { roomId, subscriptionId: `20000000-0000-4000-8000-${String(number).padStart(12, "0")}` };
      const release = manager.register({ socketId, userId: "user-" + number, sessionId: "session-" + number, role: "student", isCurrent: () => true });
      const peer = { socketId, source, release, ack: null as RoomSubscriptionAcknowledgement | null }; peers.push(peer); batch.push(peer);
      manager.subscribe(socketId, source, (value: RoomSubscriptionAcknowledgement) => { peer.ack = value; });
    }
    await advance(40); assert(batch.every(p => p.ack?.ok));
    for (const peer of batch) manager.visibility(peer.socketId, { ...peer.source, visible: true });
    await advance(40);
  };
  try {
    await add(); await at(21_000); await add();
    for (const time of [21_080, 24_080, 27_080, 30_080]) {
      await at(time);
      for (const peer of peers) manager.typingStart(peer.socketId, { version: 1, ...peer.source });
      await advance(40);
    }
    // The original sources' individual 30s lookup is now queued/completing,
    // while the ordinary fixed-grid bulk snapshot has already renewed.
    // Three rendering sources make a further edit before the 22 older peer
    // sources reach their next 3s cadence. No composing fact is inferred.
    await at(31_120); await advance(40);
    for (const peer of peers.slice(0, 3)) manager.typingStart(peer.socketId, { version: 1, ...peer.source });
    await advance(40);
    assert.equal(manager.getTypingDiagnostics().sources, 50);
    for (const peer of peers) {
      const value = frames.get(peer.socketId); assert(value);
      assert.equal(value.displayNames.length + value.additionalCount, 49);
      assert(value.validUntil > Date.now()); assert(value.canPublish);
    }
    assert(received.every(value => value.canPublish), "Healthy policy rollover must not manufacture an own-consent denial.");
    assert.equal(manager.getDiagnostics().queries, 75, "Only initial and ordinarily scheduled individual policy work is permitted.");
    assert.equal(manager.getOccupancyDiagnostics().queries, 3, "Typing must not add or postpone the ordinary bulk renewals.");
    assert.equal(manager.getTypingDiagnostics().databaseOperations, 0);
    // Policy renewal did not extend the actual eight-second composing fact.
    // The extra three starts were bounded refresh denials, not new facts.
    await at(38_081); await advance(40);
    assert.equal(manager.getTypingDiagnostics().sources, 0); assert.equal(manager.getTypingDiagnostics().expiryEntries, 0);
    assert.equal(manager.getTypingDiagnostics().timerCount, 0);
    assert([...frames.values()].every(value => value.displayNames.length + value.additionalCount === 0));
    assert.equal(manager.getDiagnostics().queries, 75); assert.equal(manager.getOccupancyDiagnostics().queries, 3);
  } finally { manager.stop(); }
});

/** The room manager's ordinary permission queue uses Node timers. Only typing
 * continuations are manually yielded, so a permission response can interleave
 * with an unfinished production calculation without draining it to completion. */
async function permissionProgressFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const continuations = new Map<number, () => void>(); let sequence = 0;
  const clock = { now: Date.now,
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay), clearTimeout: (handle: ReturnType<typeof setTimeout> | number) => clearTimeout(handle),
    setImmediate: (callback: () => void) => { const id = ++sequence; continuations.set(id, callback); return id; },
    clearImmediate: (handle: ReturnType<typeof setImmediate> | number) => { continuations.delete(Number(handle)); } };
  const turn = () => { const next = continuations.entries().next().value; if (!next) return false; continuations.delete(next[0]); next[1](); return true; };
  const drain = () => { for (let turns = 0; turn(); turns++) assert(turns < 100_000); };
  const policies = new Map<string, RoomPermissionState>();
  const peers = Array.from({ length: 1_000 }, (_, index) => {
    const peer = { socketId: `permission-progress-${index}`, userId: `permission-user-${index}`, sessionId: `permission-session-${index}`,
      roomId, subscriptionId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` };
    policies.set(peer.userId, { role: "student", fence: "admission", sessionExpiresAt: 600_000, expiresAt: null, visibilityKey: "unchanged", visibleSequence: "0", canSend: true, relatedUserIds: [] });
    return peer;
  });
  const frames = new Map<string, { at: number; value: RoomTypingChanged }>();
  let acknowledged = 0;
  const manager = createRoomSubscriptionManager({ now: Date.now, occupancyClock: clock, isHealthy: () => true,
    async lookup(_room, userId) { return { ...policies.get(userId)! }; },
    async occupancyLookup(_room, candidates) { return {
      members: candidates.map(candidate => ({ userId: candidate.userId, shareRoomPresence: true, shareRoomTyping: true, displayName: `Member ${candidate.userId.slice(16).padStart(4, "0")}`, roomRole: "member" })),
      grants: candidates.map(candidate => ({ ...candidate, sessionExpiresAt: 600_000, canSend: true })), blockedPairs: [], expiresAt: null,
    }; },
    async join() {}, async leave() {},
    emit(socketId, event, value) { if (event === "chat:room:typing-changed") { assert(isRoomTypingChanged(value)); frames.set(socketId, { at: Date.now(), value }); } },
  });
  const acknowledge = (value: RoomSubscriptionAcknowledgement) => { assert(value.ok); acknowledged++; };
  const subscribe = (peer: typeof peers[number]) => manager.subscribe(peer.socketId, { roomId, subscriptionId: peer.subscriptionId }, acknowledge);
  const settleLookups = async () => { for (let turns = 0; manager.getDiagnostics().active || manager.getDiagnostics().pending; turns++) { assert(turns < 1_000); await flush(); } };
  for (const peer of peers) { manager.register({ ...peer, role: "student", isCurrent: () => true }); subscribe(peer); }
  t.mock.timers.tick(40); await settleLookups(); assert.equal(acknowledged, 1_000);
  t.mock.timers.tick(40); await flush(); drain();
  for (const peer of peers) manager.visibility(peer.socketId, { roomId, subscriptionId: peer.subscriptionId, visible: true });
  t.mock.timers.tick(40); await flush(); drain();
  const start = (peer: typeof peers[number]) => { let accepted = false; manager.typingStart(peer.socketId, { version: 1, roomId, subscriptionId: peer.subscriptionId }, (value: { ok: boolean }) => { accepted = value.ok; }); assert(accepted); };
  for (const peer of peers) start(peer);
  t.mock.timers.tick(40); await flush(); drain();
  assert.equal(manager.getTypingDiagnostics().sources, 1_000);
  t.mock.timers.tick(3_000); await flush();
  const close = async () => {
    manager.stop(); await flush(); assert.equal(continuations.size, 0);
    const typing = manager.getTypingDiagnostics(), occupancy = manager.getOccupancyDiagnostics(), subscription = manager.getDiagnostics();
    assert.equal(typing.startedPublicationPasses, typing.completedPublicationPasses + typing.abandonedPublicationPasses);
    for (const field of ["sources", "accounts", "accountViews", "rooms", "accountIndexes", "roomWorkIndexes", "expiryEntries", "projectionCharacters", "timerCount", "immediateCount", "pending", "active"] as const) assert.equal(typing[field], 0, field);
    for (const field of ["sources", "subscriptions", "pending", "pendingSources", "active", "timerCount", "expiryEntries"] as const) assert.equal(subscription[field], 0, field);
    for (const field of ["rooms", "pending", "active", "graces", "subscriptions", "timerCount", "expiryEntries"] as const) assert.equal(occupancy[field], 0, field);
  };
  t.after(close);
  return { manager, peers, policies, frames, turn, drain, start, subscribe, settleLookups, acknowledged: () => acknowledged };
}

for (const mixed of [false, true]) test(mixed
  ? "R20 unchanged message permission checks preserve 1,000-viewer progress during distributed starts, refreshes and stops"
  : "R19 unchanged ordinary permission checks cannot starve 1,000 viewers while genuine staggered input continues", async t => {
  const f = await permissionProgressFixture(t), started = Date.now(), before = f.manager.getTypingDiagnostics();
  const occupancyQueries = f.manager.getOccupancyDiagnostics().queries;
  for (let step = 0; step < 3_000; step++) {
    const peer = f.peers[step % 1_000];
    if (mixed && step % 2 === 0 && Math.floor(step / 2) % 2 === Math.floor(step / 1_000) % 2) {
      f.manager.typingStop(peer.socketId, { version: 1, roomId, subscriptionId: peer.subscriptionId });
    } else f.start(peer);
    f.subscribe(peer);
    t.mock.timers.tick(3); await flush();
    if (step % 7 === 0) f.turn();
    const state = f.manager.getTypingDiagnostics();
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses + state.active);
  }
  let starved = 0, neverUpdated = 0;
  for (const peer of f.peers) {
    const frame = f.frames.get(peer.socketId);
    if (!frame?.value.displayNames.length || frame.value.validUntil <= Date.now()) starved++;
    if (!frame || frame.at < started) neverUpdated++;
  }
  assert.equal(starved, 0); assert.equal(neverUpdated, 0);
  for (const index of [0, 500, 999]) assert(f.frames.get(f.peers[index].socketId)!.at >= started);
  const state = f.manager.getTypingDiagnostics();
  assert(state.completedPublicationPasses > before.completedPublicationPasses);
  assert.equal(state.abandonedPublicationPasses, before.abandonedPublicationPasses, "unchanged successful policy checks do not supersede safe work");
  assert.equal(state.databaseOperations, 0);
  assert.equal(f.manager.getOccupancyDiagnostics().queries, occupancyQueries, "ordinary checks cannot create or postpone bulk grant renewals");
  assert(f.acknowledged() > 3_500, "ordinary permission queue actually executes while typing work yields");
  t.diagnostic(JSON.stringify({ accounts: 1_000, mixed, ordinaryPermissions: f.acknowledged() - 1_000, simulatedMs: Date.now() - started, starved, neverUpdated, completedPasses: state.completedPublicationPasses - before.completedPublicationPasses }));
});

for (const restriction of ["posting", "visibility", "session bound", "room bound"] as const) {
  test(`R19 an ordinary permission response with a changed ${restriction} fences a yielded 1,000-account pass`, async t => {
    const f = await permissionProgressFixture(t), target = f.peers[0];
    f.start(f.peers[2]); t.mock.timers.tick(40); await flush();
    assert.equal(f.manager.getTypingDiagnostics().active, 1);
    const before = f.manager.getTypingDiagnostics(), boundary = Date.now();
    const policy = f.policies.get(target.userId)!;
    f.policies.set(target.userId, { ...policy,
      ...(restriction === "posting" ? { canSend: false } : {}),
      ...(restriction === "visibility" ? { visibilityKey: "restricted-visibility" } : {}),
      ...(restriction === "session bound" ? { sessionExpiresAt: boundary + 500 } : {}),
      ...(restriction === "room bound" ? { expiresAt: boundary + 500 } : {}),
    });
    f.subscribe(target); t.mock.timers.tick(40); await flush();
    t.mock.timers.tick(40); await flush(); f.drain();
    assert.equal(f.manager.getTypingDiagnostics().abandonedPublicationPasses - before.abandonedPublicationPasses, 1);
    assert(f.manager.getTypingDiagnostics().viewerCalculations - before.viewerCalculations >= 1_000, "the safe replacement actually visits every viewer");
    for (const peer of f.peers) {
      const frame = f.frames.get(peer.socketId)!;
      if (restriction !== "visibility") assert(frame.at >= boundary, "a changed visible presentation is emitted after the policy response");
      if (restriction === "posting") {
        assert.equal(frame.value.canPublish, peer !== target);
        assert.equal(frame.value.displayNames.length + frame.value.additionalCount, peer === target ? 999 : 998);
      }
      if (restriction === "session bound" || restriction === "room bound") assert(frame.value.validUntil <= boundary + 500, "new deadline bounds every affected presentation");
    }
  });
}
