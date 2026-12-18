import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingInput, isRoomTypingChanged, isRoomTypingAcknowledgement, roomTypingTiming, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

const room = "10000000-0000-4000-8000-000000000001", otherRoom = "10000000-0000-4000-8000-000000000002";
const subscription = (id: number) => `20000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const input = (source: RoomTypingSource) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });
class Clock {
  time = 1_000;
  private next = 0;
  readonly tasks = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.next; this.tasks.set(id, { at: this.time + delay, callback }); return id; };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.tasks.delete(id as number); };
  advance(delay: number) {
    const target = this.time + delay;
    for (let count = 0; ; count++) {
      assert(count < 100_000, "owned timers must make progress");
      const next = [...this.tasks].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > target) break;
      this.time = next[1].at; this.tasks.delete(next[0]); next[1].callback();
    }
    this.time = target;
  }
}
type MutableSource = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };
function fixture(names: readonly string[] = ["Sarah", "James", "Claire"], maxSources?: number) {
  const clock = new Clock(), live = new Map<string, MutableSource>(), enabled = new Set<string>();
  const labels = new Map<string, string>(), events: { socketId: string; value: RoomTypingChanged }[] = [];
  const reads = { source: 0, room: 0 };
  let healthy = true;
  const manager = createRoomTypingManager({ clock, maxSources, isHealthy: () => healthy,
    source: socketId => { reads.source++; return live.get(socketId); },
    sources: id => { reads.room++; return [...live.values()].filter(source => source.roomId === id); }, emit: (socketId, _event, value) => { assert(isRoomTypingChanged(value)); events.push({ socketId, value }); } });
  function add(userId: string, name: string, id = live.size + 1, roomId = room): MutableSource {
    const socketId = "socket-" + id; enabled.add(socketId); labels.set(userId, name);
    const source: MutableSource = { socketId, userId, sessionId: "session-" + id, roomId, subscriptionId: subscription(id), fence: "admission-1",
      canSend: true, sessionExpiresAt: 90_000, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => enabled.has(socketId) };
    live.set(socketId, source); return source;
  }
  const sources = names.map((name, index) => add("user-" + index, name));
  function snapshot(overrides: Partial<RoomOccupancySnapshot> = {}, roomId = room): RoomOccupancySnapshot {
    const relevant = [...live.values()].filter(source => source.roomId === roomId);
    return { members: [...new Set(relevant.map(s => s.userId))].map(userId => ({ userId, shareRoomPresence: true, shareRoomTyping: true, displayName: labels.get(userId) ?? "Room member", roomRole: "member" })),
      grants: relevant.map(s => ({ userId: s.userId, sessionId: s.sessionId, fence: s.fence, sessionExpiresAt: s.sessionExpiresAt, canSend: true })), blockedPairs: [], expiresAt: null, ...overrides };
  }
  function grant(overrides: Partial<RoomOccupancySnapshot> = {}, roomId = room) { manager.updateRoom(roomId, snapshot(overrides, roomId), clock.now()); clock.advance(40); }
  const take = (source: RoomTypingSource) => events.filter(e => e.socketId === source.socketId).map(e => e.value);
  const last = (source: RoomTypingSource) => take(source).at(-1)!;
  function start(source: RoomTypingSource, value: unknown = input(source)) {
    let response: RoomTypingAcknowledgement | undefined;
    manager.start(source.socketId, value, (reply: RoomTypingAcknowledgement) => { assert(isRoomTypingAcknowledgement(reply)); response = reply; });
    return response!;
  }
  return { clock, live, enabled, events, reads, sources, manager, add, snapshot, grant, take, last, start, healthy: (value: boolean) => { healthy = value; } };
}

test("room typing strict versioned contracts reject extra, oversized, inherited and malformed data", () => {
  const request = { version: 1, roomId: room, subscriptionId: subscription(1) };
  assert(isRoomTypingInput(request));
  for (const bad of [null, [], { ...request, version: 2 }, { ...request, roomId: "x" }, { ...request, subscriptionId: "x" }, { ...request, userId: "leak" }, { ...request, draft: "private" }, { ...request, [Symbol("hidden")]: 1 }, Object.create(request)]) assert(!isRoomTypingInput(bad));
  const value = { ...request, revision: "1", displayNames: ["Sarah"], additionalCount: 0, canPublish: false, validUntil: 10_000 };
  assert(isRoomTypingChanged(value));
  assert(!isRoomTypingChanged({ ...value, displayNames: Array(1) }));
  for (const bad of [{ ...value, revision: "0" }, { ...value, revision: "01" }, { ...value, revision: "1".repeat(41) }, { ...value, displayNames: [""] }, { ...value, displayNames: ["a@b.test"] }, { ...value, displayNames: ["x".repeat(101)] }, { ...value, displayNames: ["x\u0000"] }, { ...value, displayNames: ["A", "B", "C", "D"] }, { ...value, additionalCount: 1 }, { ...value, additionalCount: 2 }, { ...value, canPublish: 1 }, { ...value, validUntil: Infinity }, { ...value, validUntil: 1.1 }, { ...value, internalId: "hidden" }]) assert(!isRoomTypingChanged(bad));
  assert(isRoomTypingChanged({ ...value, displayNames: ["A", "B"], additionalCount: 998 }));
  assert(!isRoomTypingChanged({ ...value, displayNames: ["A", "B"], additionalCount: 999 }));
  assert(isRoomTypingAcknowledgement({ ok: true }));
  assert(!isRoomTypingAcknowledgement({ ok: true, userId: "hidden" }));
  assert(!isRoomTypingAcknowledgement({ ok: false, code: "RATE_LIMITED", retryAfterMs: 0 }));
  assert(!isRoomTypingAcknowledgement({ ok: false, code: "RATE_LIMITED", retryAfterMs: 2_001 }));
  assert.deepEqual(roomTypingTiming, { refreshMs: 3_000, inactivityMs: 4_000, serverExpiryMs: 8_000, clientExpiryMs: 10_000, minAcceptedRefreshMs: 2_000, coalesceMs: 40 });
});

test("first genuine start uses confirmed own consent and emits only approved viewer-specific labels", () => {
  const f = fixture(); f.grant();
  assert(f.sources.every(s => f.last(s).canPublish));
  assert(f.sources.every(s => f.last(s).displayNames.length === 0));
  assert.deepEqual(f.start(f.sources[0]), { ok: true }); f.clock.advance(40);
  assert.deepEqual(f.last(f.sources[0]).displayNames, []);
  for (const viewer of f.sources.slice(1)) assert.deepEqual(f.last(viewer).displayNames, ["Sarah"]);
  assert.deepEqual(Object.keys(f.last(f.sources[1])).sort(), ["version", "roomId", "subscriptionId", "revision", "displayNames", "additionalCount", "canPublish", "validUntil"].sort());
  assert.equal(f.manager.getDiagnostics().databaseOperations, 0); f.manager.stop();
});

for (const total of [1, 2, 3, 4, 10]) test(`bounded summary represents ${total} distinct accounts with stable ordering`, () => {
  const f = fixture(["Viewer", ...Array.from({ length: total }, (_, i) => "Name " + String(i).padStart(2, "0"))]); f.grant();
  for (const source of f.sources.slice(1).reverse()) assert.deepEqual(f.start(source), { ok: true });
  f.clock.advance(40);
  const value = f.last(f.sources[0]);
  assert.equal(value.displayNames.length, total >= 4 ? 2 : total); assert.equal(value.additionalCount, total >= 4 ? total - 2 : 0);
  assert.deepEqual(value.displayNames, Array.from({ length: total >= 4 ? 2 : total }, (_, i) => "Name " + String(i).padStart(2, "0")));
  f.manager.stop();
});

test("duplicate names, empty labels, contact labels and Unicode use the approved safe projection", () => {
  const f = fixture(["Viewer", "Sarah", "Sarah", "  李\u0000  明  ", "a@private.test", ""]); f.grant();
  for (const source of f.sources.slice(1)) f.start(source); f.clock.advance(40);
  const value = f.last(f.sources[0]); assert.equal(value.additionalCount, 3);
  assert(!JSON.stringify(value).includes("private.test")); assert(!JSON.stringify(value).includes("user-"));
  f.manager.stop();
  const duplicate = fixture(["Viewer", "Sarah", "Sarah"]); duplicate.grant(); duplicate.start(duplicate.sources[1]); duplicate.start(duplicate.sources[2]); duplicate.clock.advance(40);
  assert.deepEqual(duplicate.last(duplicate.sources[0]).displayNames, ["Sarah", "Sarah"]); duplicate.manager.stop();
  const unicode = fixture(["Viewer", "  李\u0000  明  ", ""]); unicode.grant(); unicode.start(unicode.sources[1]); unicode.start(unicode.sources[2]); unicode.clock.advance(40);
  assert.deepEqual(unicode.last(unicode.sources[0]).displayNames, ["Room member", "李 明"]); unicode.manager.stop();
});

test("multiple tabs and independent sessions aggregate by account; one stop preserves another source", () => {
  const f = fixture(), [sarah, james] = f.sources, tab = f.add(sarah.userId, "Sarah"); f.grant();
  f.start(sarah); f.start(tab); f.clock.advance(40);
  assert.deepEqual(f.last(james).displayNames, ["Sarah"]); assert.deepEqual(f.last(tab).displayNames, []);
  f.manager.stopSource(sarah.socketId, input(sarah)); f.clock.advance(40); assert.deepEqual(f.last(james).displayNames, ["Sarah"]);
  f.manager.stopSource(tab.socketId, input(tab)); f.clock.advance(40); assert.deepEqual(f.last(james).displayNames, []);
  assert.equal(f.manager.getDiagnostics().sources, 0); f.manager.stop();
});

test("same-session tabs remain separate authenticated sources", () => {
  const f = fixture(), tab = f.add(f.sources[0].userId, "Sarah"); tab.sessionId = f.sources[0].sessionId; f.grant();
  f.start(f.sources[0]); f.start(tab); f.clock.advance(40); f.manager.hide(f.sources[0]); f.enabled.delete(f.sources[0].socketId); f.clock.advance(40);
  assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]); f.manager.stop();
});

for (const condition of ["missing-typing", "typing-disabled", "presence-disabled", "both-disabled", "missing-member", "missing-grant", "posting-disabled", "canonical-posting-disabled"] as const) test(`${condition} fails closed without denying authorised reception`, () => {
  const f = fixture(), actor = f.sources[0], snapshot = f.snapshot();
  const members = snapshot.members.map(m => m.userId !== actor.userId ? m : { ...m,
    ...(condition === "missing-typing" ? { shareRoomTyping: undefined } : {}),
    ...(["typing-disabled", "both-disabled"].includes(condition) ? { shareRoomTyping: false } : {}),
    ...(["presence-disabled", "both-disabled"].includes(condition) ? { shareRoomPresence: false } : {}),
  }).filter(m => condition !== "missing-member" || m.userId !== actor.userId);
  const grants = snapshot.grants.map(g => condition === "posting-disabled" && g.userId === actor.userId ? { ...g, canSend: false } : g).filter(g => condition !== "missing-grant" || g.userId !== actor.userId);
  if (condition === "canonical-posting-disabled") actor.canSend = false;
  f.grant({ members, grants }); assert.equal(f.last(actor).canPublish, false);
  assert.deepEqual(f.start(actor), { ok: false, code: "NOT_AVAILABLE" });
  f.start(f.sources[1]); f.clock.advance(40);
  if (!["missing-member", "missing-grant"].includes(condition)) assert.deepEqual(f.last(actor).displayNames, ["James"]);
  else assert.deepEqual(f.last(actor).displayNames, []);
  f.manager.stop();
});

test("unregistered, obsolete, invisible and invalid subscriptions cannot publish or clear a newer source", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0];
  let response: unknown; f.manager.start("unknown", input(actor), (value: unknown) => { response = value; }); assert.deepEqual(response, { ok: false, code: "NOT_AVAILABLE" });
  assert.deepEqual(f.start(actor, { ...input(actor), subscriptionId: subscription(99) }), { ok: false, code: "NOT_AVAILABLE" });
  f.enabled.delete(actor.socketId); assert.deepEqual(f.start(actor), { ok: false, code: "NOT_AVAILABLE" }); f.enabled.add(actor.socketId);
  f.start(actor); f.clock.advance(40);
  f.manager.stopSource(actor.socketId, { ...input(actor), subscriptionId: subscription(99) }); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]);
  f.manager.stopSource(actor.socketId, { ...input(actor), roomId: otherRoom }); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]); f.manager.stop();
});

test("malformed starts and stops neither query nor disclose nor remove valid activity", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0]; f.start(actor); f.clock.advance(40); const before = f.events.length;
  for (let i = 0; i < 100; i++) { f.manager.start(actor.socketId, { ...input(actor), text: "never transmitted" }); f.manager.stopSource(actor.socketId, { ...input(actor), userId: "other" }); }
  f.clock.advance(40); assert.equal(f.events.length, before); assert.equal(f.manager.getDiagnostics().sources, 1); assert.equal(f.manager.getDiagnostics().databaseOperations, 0); f.manager.stop();
});

test("positive rate admission is independent, bounded and naturally recoverable; stop bypasses it", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0]; f.start(actor); f.clock.advance(40);
  for (let i = 0; i < 100; i++) assert.equal(f.start(actor).ok, false);
  f.manager.stopSource(actor.socketId, input(actor)); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, []);
  const before = f.events.length; for (let i = 0; i < 100; i++) f.manager.stopSource(actor.socketId, input(actor)); f.clock.advance(40); assert.equal(f.events.length, before);
  f.clock.advance(2_000); assert.deepEqual(f.start(actor), { ok: true }); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]);
  assert.equal(f.manager.getDiagnostics().accepted, 3); f.manager.stop();
});

test("refreshes extend only permitted viewer expiry and never produce one event per keystroke", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0], viewer = f.sources[1]; f.start(actor); f.clock.advance(40); const first = f.last(viewer), before = f.take(viewer).length;
  for (let i = 0; i < 100; i++) f.start(actor); f.clock.advance(1_960); assert.equal(f.take(viewer).length, before);
  f.start(actor); f.clock.advance(40); const next = f.last(viewer); assert(next.validUntil > first.validUntil); assert(BigInt(next.revision) > BigInt(first.revision));
  assert.deepEqual(next.displayNames, first.displayNames); assert.equal(f.manager.getDiagnostics().sources, 1); f.manager.stop();
});

test("a lost stop expires at eight seconds through one indexed timer", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0], viewer = f.sources[1]; f.start(actor); f.clock.advance(40);
  const deadline = f.last(viewer).validUntil; f.clock.advance(deadline - f.clock.now() - 1); assert.deepEqual(f.last(viewer).displayNames, ["Sarah"]);
  f.clock.advance(41); assert.deepEqual(f.last(viewer).displayNames, []); assert.equal(f.manager.getDiagnostics().sources, 0); assert.equal(f.manager.getDiagnostics().expiryEntries, 0); assert.equal(f.manager.getDiagnostics().timerCount, 0); f.manager.stop();
});

test("long continuous activity still receives a future-dated prompt final stop", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0], viewer = f.sources[1];
  for (let i = 0; i < 5; i++) { f.start(actor); f.clock.advance(3_000); }
  f.manager.stopSource(actor.socketId, input(actor)); f.clock.advance(40);
  assert.deepEqual(f.last(viewer).displayNames, []); assert(f.last(viewer).validUntil > f.clock.now()); f.manager.stop();
});

test("a genuine edit can restart promptly after stopping while rapid start-stop abuse remains bounded", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0], viewer = f.sources[1];
  f.start(actor); f.clock.advance(40); f.manager.stopSource(actor.socketId, input(actor)); f.clock.advance(40);
  assert.deepEqual(f.start(actor), { ok: true }); f.clock.advance(40); assert.deepEqual(f.last(viewer).displayNames, ["Sarah"]);
  f.manager.stopSource(actor.socketId, input(actor));
  let accepted = 0, rejected = 0;
  for (let i = 0; i < 100; i++) { const response = f.start(actor); if (response.ok) accepted++; else rejected++; f.manager.stopSource(actor.socketId, input(actor)); }
  f.clock.advance(40); assert(accepted <= 2); assert(rejected >= 98); assert.deepEqual(f.last(viewer).displayNames, []);
  f.clock.advance(2_000); assert.deepEqual(f.start(actor), { ok: true }); f.manager.stop();
});

test("multiple tabs cannot multiply one account's positive activity budget", () => {
  const f = fixture(), actor = f.sources[0], tabs = Array.from({ length: 15 }, () => f.add(actor.userId, "Sarah")); f.grant();
  const results = [actor, ...tabs].map(source => f.start(source)); assert.equal(results.filter(r => r.ok).length, 12);
  for (const source of [actor, ...tabs]) f.manager.stopSource(source.socketId, input(source));
  assert.equal(f.manager.getDiagnostics().sources, 0);
  f.clock.advance(500); assert.deepEqual(f.start(tabs.at(-1)!), { ok: true }); f.manager.stop();
});

test("packet admission resolves its authenticated source directly instead of enumerating a room", () => {
  const f = fixture(); f.grant(); const before = f.reads.room, actor = f.sources[0];
  f.start(actor); for (let i = 0; i < 100; i++) f.start(actor);
  f.manager.stopSource(actor.socketId, input(actor)); for (let i = 0; i < 100; i++) f.manager.stopSource(actor.socketId, input(actor));
  assert.equal(f.reads.room, before); assert(f.reads.source >= 202); assert.equal(f.manager.getDiagnostics().databaseOperations, 0); f.manager.stop();
});

test("a hidden start cannot extend a visible typing lease after an independent viewer session renewal", () => {
  const f = fixture(["Viewer", "Sarah", "Hidden"]), [viewer, sarah, hidden] = f.sources;
  viewer.sessionExpiresAt = f.clock.now() + 5_000; f.grant({ blockedPairs: [[viewer.userId, hidden.userId]] });
  f.start(sarah); f.clock.advance(40); const before = f.last(viewer), count = f.take(viewer).length;
  viewer.sessionExpiresAt += 10_000; f.grant({ blockedPairs: [[viewer.userId, hidden.userId]] }); f.start(hidden); f.clock.advance(40);
  assert.equal(f.take(viewer).length, count); assert.deepEqual(f.last(viewer), before);
  f.clock.advance(3_000); f.start(sarah); f.clock.advance(40); assert(f.last(viewer).validUntil > before.validUntil); f.manager.stop();
});

test("empty authority recovery and late idle consent withdrawal emit a fresh bounded confirmation", () => {
  const f = fixture(), viewer = f.sources[0]; f.grant(); const first = f.last(viewer);
  f.clock.advance(12_000); f.enabled.delete(viewer.socketId); f.manager.updateRoom(room, null, f.clock.now());
  f.enabled.add(viewer.socketId); f.grant(); const recovered = f.last(viewer);
  assert(BigInt(recovered.revision) > BigInt(first.revision)); assert(recovered.validUntil > f.clock.now()); assert(recovered.canPublish);
  f.clock.advance(12_000); f.manager.invalidateUser(viewer.userId, [room]); f.clock.advance(40); const revoked = f.last(viewer);
  assert(!revoked.canPublish); assert(revoked.validUntil > f.clock.now()); assert.deepEqual(revoked.displayNames, []); f.manager.stop();
});

test("routine replacement of the exact source metadata cannot extend the last genuine edit or resurrect it after expiry", () => {
  const f = fixture(), actor = f.sources[0]; f.grant(); f.start(actor); f.clock.advance(40);
  const until = f.last(f.sources[1]).validUntil;
  f.live.set(actor.socketId, { ...actor }); f.clock.advance(2_000); f.grant();
  assert.equal(f.manager.getDiagnostics().sources, 1); assert.equal(f.last(f.sources[1]).validUntil, until);
  f.clock.advance(until - f.clock.now() + 40); assert.equal(f.manager.getDiagnostics().sources, 0);
  f.grant(); assert.equal(f.manager.getDiagnostics().sources, 0); assert.deepEqual(f.last(f.sources[1]).displayNames, []); f.manager.stop();
});

test("a newer matching source cannot revive activity when its original exact-view generation was invalidated", () => {
  const f = fixture(), actor = f.sources[0]; f.grant(); f.start(actor); f.clock.advance(40);
  f.enabled.delete(actor.socketId); f.live.set(actor.socketId, { ...actor, current: () => true }); f.grant();
  assert.equal(f.manager.getDiagnostics().sources, 0); assert.deepEqual(f.last(f.sources[1]).displayNames, []);
  f.grant(); assert.equal(f.manager.getDiagnostics().sources, 0); f.manager.stop();
});

for (const reason of ["session", "room", "grant", "cache", "snapshot-room"] as const) test(`a fresh ${reason} bound shortens both a retained activity and its indexed expiry`, () => {
  const f = fixture(), actor = f.sources[0]; f.grant(); f.start(actor); f.clock.advance(40);
  const deadline = f.clock.now() + 2_000;
  if (reason === "session") f.live.set(actor.socketId, { ...actor, sessionExpiresAt: deadline });
  if (reason === "room") f.live.set(actor.socketId, { ...actor, expiresAt: deadline });
  const state = f.snapshot();
  const next = reason === "grant" ? { ...state, grants: state.grants.map(g => g.userId === actor.userId ? { ...g, sessionExpiresAt: deadline } : g) }
    : reason === "snapshot-room" ? { ...state, expiresAt: deadline } : state;
  f.manager.updateRoom(room, next, reason === "cache" ? deadline - 45_000 : f.clock.now());
  assert.equal(f.last(f.sources[1]).validUntil, deadline);
  f.clock.advance(2_040); assert.equal(f.manager.getDiagnostics().sources, 0); assert.equal(f.manager.getDiagnostics().expiryEntries, 0);
  assert.deepEqual(f.last(f.sources[1]).displayNames, []); f.manager.stop();
});

for (const reason of ["session", "room", "grant", "cache"] as const) test(`typing cannot outlive ${reason} authority`, () => {
  const f = fixture(), actor = f.sources[0];
  if (reason === "session") actor.sessionExpiresAt = f.clock.now() + 2_000;
  if (reason === "room") actor.expiresAt = f.clock.now() + 2_000;
  if (reason === "cache") f.clock.time = 44_000;
  const observedAt = reason === "cache" ? 1_000 : f.clock.now(), state = f.snapshot();
  f.manager.updateRoom(room, reason === "grant" ? { ...state, grants: state.grants.map(g => g.userId === actor.userId ? { ...g, sessionExpiresAt: f.clock.now() + 2_000 } : g) } : state, observedAt); f.clock.advance(40);
  f.start(actor); f.clock.advance(2_040); assert.equal(f.manager.getDiagnostics().sources, 0); f.manager.stop();
});

test("disconnect, hide and removal promptly retire one source without occupancy grace", () => {
  const f = fixture(); f.grant(); const actor = f.sources[0]; f.start(actor); f.clock.advance(40);
  f.manager.hide(actor); f.enabled.delete(actor.socketId); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, []); assert.equal(f.manager.getDiagnostics().sources, 0);
  f.enabled.add(actor.socketId); f.manager.resynchronize(actor); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, []);
  f.clock.advance(2_000); f.start(actor); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]);
  f.manager.forget(actor); f.live.delete(actor.socketId); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, []); f.manager.stop();
});

test("bilateral blocks filter both directions while a third viewer receives authorised activity", () => {
  const f = fixture(), [sarah, james, claire] = f.sources; f.grant({ blockedPairs: [[sarah.userId, james.userId]] });
  f.start(sarah); f.start(james); f.clock.advance(40);
  assert.deepEqual(f.last(sarah).displayNames, []); assert.deepEqual(f.last(james).displayNames, []); assert.deepEqual(f.last(claire).displayNames, ["James", "Sarah"]);
  const hiddenFrame = f.last(sarah), before = f.take(sarah).length;
  f.clock.advance(3_000); f.start(james); f.clock.advance(40);
  assert.equal(f.take(sarah).length, before); assert.deepEqual(f.last(sarah), hiddenFrame); f.manager.stop();
});

test("hidden-only start, refresh, stop and expiry leave viewer revision, expiry and event count unchanged", () => {
  const f = fixture(), [sarah, james] = f.sources; f.grant({ blockedPairs: [[sarah.userId, james.userId]] });
  const initial = f.last(sarah), count = f.take(sarah).length;
  f.start(james); f.clock.advance(40); f.clock.advance(3_000); f.start(james); f.clock.advance(40);
  f.manager.stopSource(james.socketId, input(james)); f.clock.advance(40); f.clock.advance(3_000); f.start(james); f.clock.advance(8_040);
  assert.equal(f.take(sarah).length, count); assert.deepEqual(f.last(sarah), initial); f.manager.stop();
});

test("non-sharing activity cannot change any peer-visible metadata", () => {
  const f = fixture(), actor = f.sources[0], state = f.snapshot(); f.grant({ members: state.members.map(m => m.userId === actor.userId ? { ...m, shareRoomTyping: false } : m) });
  const snapshots = f.sources.slice(1).map(s => f.last(s)), counts = f.sources.slice(1).map(s => f.take(s).length);
  for (let i = 0; i < 20; i++) { assert.equal(f.start(actor).ok, false); f.clock.advance(3_000); }
  for (const [i, source] of f.sources.slice(1).entries()) { assert.deepEqual(f.last(source), snapshots[i]); assert.equal(f.take(source).length, counts[i]); } f.manager.stop();
});

test("consent withdrawal clears active publication and requires a new edit after reconsent", () => {
  const f = fixture(), actor = f.sources[0]; f.grant(); f.start(actor); f.clock.advance(40);
  f.manager.invalidateUser(actor.userId, [room]); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, []); assert.equal(f.last(actor).canPublish, false);
  const state = f.snapshot(); f.grant({ members: state.members.map(m => m.userId === actor.userId ? { ...m, shareRoomTyping: false } : m) }); assert.equal(f.start(actor).ok, false);
  f.grant(); assert.deepEqual(f.last(f.sources[1]).displayNames, []); f.clock.advance(2_000); f.start(actor); f.clock.advance(40); assert.deepEqual(f.last(f.sources[1]).displayNames, ["Sarah"]); f.manager.stop();
});

test("unblocking a viewer never restores an old source without a fresh genuine activity signal", () => {
  const f = fixture(), [sarah, james] = f.sources; f.grant({ blockedPairs: [[sarah.userId, james.userId]] }); f.start(james); f.clock.advance(40);
  f.manager.invalidateUser(sarah.userId, [room]); f.grant(); assert.deepEqual(f.last(sarah).displayNames, []);
  f.clock.advance(3_000); f.start(james); f.clock.advance(40); assert.deepEqual(f.last(sarah).displayNames, ["James"]); f.manager.stop();
});

test("authority revocation, room invalidation and unhealthy service cannot replay old activity", () => {
  for (const reason of ["user", "session", "room", "all", "unhealthy"] as const) {
    const f = fixture(), actor = f.sources[0]; f.grant(); f.start(actor); f.clock.advance(40);
    if (reason === "user") f.manager.invalidateUser(actor.userId, [room]);
    if (reason === "session") f.manager.invalidateSession(actor.sessionId, [room]);
    if (reason === "room") f.manager.invalidateRoom(room);
    if (reason === "all") f.manager.invalidateAll();
    if (reason === "unhealthy") { f.healthy(false); f.manager.invalidateAll(); }
    f.clock.advance(40); assert.equal(f.manager.getDiagnostics().sources, 0); assert.deepEqual(f.last(f.sources[1]).displayNames, []);
    f.healthy(true); f.grant(); assert.deepEqual(f.last(f.sources[1]).displayNames, []); f.manager.stop();
  }
});

test("viewer resynchronisation preserves monotonic subscription revision without restoring its old activity", () => {
  const f = fixture(), [sarah, james] = f.sources; f.grant(); f.start(james); f.clock.advance(40); const before = f.last(sarah);
  f.manager.hide(sarah); f.enabled.delete(sarah.socketId); f.clock.advance(40); f.enabled.add(sarah.socketId); f.manager.resynchronize(sarah); f.clock.advance(40);
  assert(BigInt(f.last(sarah).revision) > BigInt(before.revision)); assert.deepEqual(f.last(sarah).displayNames, []); assert(f.last(sarah).canPublish); f.manager.stop();
});

test("rooms are isolated and a stale admission cannot publish", () => {
  const f = fixture(), second = f.add("other-user", "Other", 4, otherRoom), secondViewer = f.add("other-viewer", "Viewer", 5, otherRoom); f.grant(); f.grant({}, otherRoom);
  const before = f.take(secondViewer).length; f.start(f.sources[0]); f.clock.advance(40); assert.equal(f.take(secondViewer).length, before);
  f.start(second); f.clock.advance(40); assert.deepEqual(f.last(secondViewer).displayNames, ["Other"]);
  f.sources[0].fence = "admission-2"; assert.equal(f.start(f.sources[0]).ok, false); f.manager.stop();
});

test("bounded capacity suppresses optional starts while stops free capacity and all owned resources close", () => {
  const f = fixture(undefined, 1); f.grant(); f.start(f.sources[0]); assert.deepEqual(f.start(f.sources[1]), { ok: false, code: "UNAVAILABLE" });
  f.manager.stopSource(f.sources[0].socketId, input(f.sources[0])); assert.deepEqual(f.start(f.sources[1]), { ok: true });
  f.clock.advance(40); const stats = f.manager.getDiagnostics(); assert.equal(stats.sources, 1); assert.equal(stats.expiryEntries, 1); assert(stats.timerCount <= 2); assert.equal(stats.databaseOperations, 0);
  f.manager.stop(); f.manager.stop();
  const clean = f.manager.getDiagnostics(); for (const name of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "pending", "active"] as const) assert.equal(clean[name], 0);
  assert.equal(f.clock.tasks.size, 0); assert.deepEqual(f.start(f.sources[0]), { ok: false, code: "UNAVAILABLE" });
});

test("invalid manager bounds are rejected", () => {
  for (const maxSources of [0, -1, 20_001, 1.1, Infinity]) assert.throws(() => createRoomTypingManager({ maxSources, source: () => undefined, sources: () => [], emit: () => {}, isHealthy: () => true }));
});
