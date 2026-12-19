import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import { compareTypingAccounts, typingPresentation, TypingPopulationIndex, type TypingAccount } from "../realtime/src/messaging/room-typing-population";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import type { RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "10000000-0000-4000-8000-000000000001";
const uuid = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const input = (source: RoomTypingSource) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });
class Clock {
  time = 1_000; sequence = 0;
  timers = new Map<number, { at: number; run(): void }>();
  immediate = new Map<number, () => void>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => { const id = ++this.sequence; this.timers.set(id, { at: this.time + delay, run }); return id; };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(id as number); };
  setImmediate = (run: () => void) => { const id = ++this.sequence; this.immediate.set(id, run); return id; };
  clearImmediate = (id: number | ReturnType<typeof setImmediate>) => { this.immediate.delete(id as number); };
  turn() {
    const next = this.immediate.entries().next().value;
    if (!next) return false;
    this.immediate.delete(next[0]); next[1](); return true;
  }
  drain() { for (let count = 0; this.turn(); count++) assert(count < 100_000, "bounded work must make progress"); }
  advance(delay: number) {
    const target = this.time + delay;
    for (let count = 0; ; count++) {
      assert(count < 100_000, "indexed timer must make progress");
      const next = [...this.timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > target) break;
      this.time = next[1].at; this.timers.delete(next[0]); next[1].run();
    }
    this.time = target;
  }
}
function fixture() {
  const clock = new Clock(), live = new Map<string, RoomTypingSource>(), enabled = new Set<string>();
  const events: { socketId: string; value: RoomTypingChanged }[] = [];
  let onEmit: ((socketId: string, value: RoomTypingChanged) => void) | undefined;
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: id => [...live.values()].filter(source => source.roomId === id), isHealthy: () => true,
    emit(socketId, _event, value) { events.push({ socketId, value }); onEmit?.(socketId, value); } });
  const add = (number: number, room = roomId, userId = "user-" + number) => {
    const socketId = "socket-" + number; enabled.add(socketId);
    const source: RoomTypingSource = { socketId, userId, sessionId: "session-" + number, roomId: room, subscriptionId: uuid(number), fence: "admission", canSend: true,
      sessionExpiresAt: 600_000, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => enabled.has(socketId) };
    live.set(socketId, source); return source;
  };
  const snapshot = (room = roomId): RoomOccupancySnapshot => {
    const sources = [...live.values()].filter(source => source.roomId === room);
    return { members: [...new Set(sources.map(s => s.userId))].map(userId => ({ userId, displayName: "Fictional " + userId.slice(5).padStart(4, "0"), shareRoomPresence: true, shareRoomTyping: true, roomRole: "member" })),
      grants: sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })), blockedPairs: [], expiresAt: null };
  };
  const grant = (room = roomId) => { manager.updateRoom(room, snapshot(room), clock.now()); clock.drain(); };
  const cleanup = () => {
    manager.stop(); const state = manager.getDiagnostics();
    for (const field of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes", "projectionCharacters"] as const) assert.equal(state[field], 0, field);
    assert.equal(clock.timers.size, 0); assert.equal(clock.immediate.size, 0);
  };
  return { clock, manager, live, enabled, events, add, snapshot, grant, cleanup, onEmit: (callback: typeof onEmit) => { onEmit = callback; } };
}

test("R16 ordinary publication validates sources and normalizes/sorts room accounts once, with bounded viewer state", () => {
  const f = fixture(), sources = Array.from({ length: 500 }, (_, i) => f.add(i)); f.grant();
  const before = f.manager.getDiagnostics();
  for (const source of sources) f.manager.start(source.socketId, input(source));
  f.clock.advance(40);
  assert(f.manager.getDiagnostics().active > 0); assert(f.clock.immediate.size > 0, "large work must yield through the event loop");
  f.clock.drain(); const after = f.manager.getDiagnostics();
  assert.equal(after.sourceValidations - before.sourceValidations, 500);
  assert.equal(after.accountNormalizations - before.accountNormalizations, 500);
  assert.equal(after.populationSorts - before.populationSorts, 2);
  assert.equal(after.viewerCalculations - before.viewerCalculations, 500);
  for (const source of sources) {
    assert((source.stamp.projection?.length ?? 0) < 200);
    assert((source.stamp.fingerprint?.length ?? 0) < 200);
    const frame = f.events.filter(event => event.socketId === source.socketId).at(-1)!.value;
    assert.equal(frame.displayNames.length + frame.additionalCount, 499);
  }
  assert(after.maximumActive <= 4); assert.equal(after.pending, 0); assert.equal(after.active, 0); assert.equal(after.databaseOperations, 0);
  f.cleanup(); assert(sources.every(source => source.stamp.projection === undefined && source.stamp.fingerprint === undefined));
});

test("R16 synchronous revocation from an emitted frame supersedes every remaining obsolete publication", () => {
  const f = fixture(), sources = Array.from({ length: 500 }, (_, i) => f.add(i)); f.grant();
  let revoked = false, after = 0;
  f.onEmit((_socket, value) => {
    if (!value.displayNames.length) return;
    if (!revoked) { revoked = true; f.manager.invalidateUser(sources[0].userId, [roomId]); return; }
    after++; assert(!value.displayNames.includes("Fictional 0000"));
    assert(value.displayNames.length + value.additionalCount <= 498);
  });
  for (const source of sources) f.manager.start(source.socketId, input(source));
  f.clock.advance(40); f.clock.drain(); f.clock.advance(40); f.clock.drain();
  assert(revoked); assert(after > 0); assert.equal(f.manager.getDiagnostics().sources, 499); f.cleanup();
});

test("R16 revocation during yielded snapshot indexing cannot add a late stale grant", () => {
  const f = fixture(), sources = Array.from({ length: 500 }, (_, i) => f.add(i));
  f.manager.updateRoom(roomId, f.snapshot(), f.clock.now()); assert.equal(f.manager.getDiagnostics().active, 1);
  const target = sources.at(-1)!; f.manager.invalidateUser(target.userId, [roomId]); f.clock.drain(); f.clock.advance(40); f.clock.drain();
  let response: unknown; f.manager.start(target.socketId, input(target), (value: unknown) => { response = value; });
  assert.deepEqual(response, { ok: false, code: "NOT_AVAILABLE" });
  assert.equal(f.events.filter(event => event.socketId === target.socketId).at(-1)!.value.canPublish, false); f.cleanup();
});

test("R16 a large dirty room yields and lets a later small room publish without waiting for its complete pass", () => {
  const f = fixture(), large = Array.from({ length: 1_000 }, (_, i) => f.add(i)); f.grant();
  const smallRoom = "10000000-0000-4000-8000-000000000002", one = f.add(2_001, smallRoom), two = f.add(2_002, smallRoom); f.grant(smallRoom);
  f.events.length = 0;
  for (const source of large) f.manager.start(source.socketId, input(source));
  f.clock.advance(40); assert.equal(f.manager.getDiagnostics().active, 1);
  f.manager.start(one.socketId, input(one)); f.clock.advance(40);
  for (let turn = 0; !f.events.some(e => e.socketId === two.socketId); turn++) { assert(turn < 8); assert(f.clock.turn()); }
  assert(f.manager.getDiagnostics().active > 0, "large room remains incomplete when the small room is served");
  f.clock.drain(); f.cleanup();
});

test("R16 one indexed expiry callback admits many dirty rooms but runs at most one processing turn", () => {
  const f = fixture();
  for (let i = 1; i <= 200; i++) {
    const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const actor = f.add(i * 2, id); f.add(i * 2 + 1, id); f.grant(id); f.manager.start(actor.socketId, input(actor));
  }
  f.clock.advance(40); f.clock.drain(); const before = f.manager.getDiagnostics().processingTurns;
  f.clock.advance(7_960);
  assert(f.manager.getDiagnostics().processingTurns - before <= 1);
  assert(f.clock.immediate.size > 0); f.clock.drain();
  assert.equal(f.manager.getDiagnostics().sources, 0); f.cleanup();
});

test("R16 repeated changes retain one current replacement per room and shutdown cancels suspended work", () => {
  const f = fixture(), sources = Array.from({ length: 1_000 }, (_, i) => f.add(i)); f.grant();
  for (const source of sources) f.manager.start(source.socketId, input(source)); f.clock.advance(40);
  for (let i = 0; i < 100; i++) f.manager.changed(roomId);
  const state = f.manager.getDiagnostics(); assert(state.pending <= 1); assert(state.active <= 1); assert.equal(state.roomWorkIndexes, 1);
  assert(f.clock.immediate.size > 0); f.cleanup();
});

test("R19 a newly accepted positive source does not restart a finite pass and joins its coalesced follow-up", () => {
  const f = fixture(), sources = Array.from({ length: 1_000 }, (_, i) => f.add(i)); f.grant();
  const before = f.manager.getDiagnostics(); f.events.length = 0;
  f.manager.start(sources[0].socketId, input(sources[0])); f.clock.advance(40);
  assert.equal(f.manager.getDiagnostics().active, 1);
  assert.equal(f.manager.getDiagnostics().viewerCalculations - before.viewerCalculations, 0);
  f.manager.start(sources[1].socketId, input(sources[1])); f.clock.drain();
  assert.equal(f.manager.getDiagnostics().viewerCalculations - before.viewerCalculations, 1_000, "the already-running pass completes without a quiet interval");
  assert.deepEqual(f.events.filter(event => event.socketId === sources[2].socketId).at(-1)!.value.displayNames, ["Fictional 0000"], "the finite captured population cannot grow while the pass yields");
  f.clock.advance(40); f.clock.drain();
  assert.deepEqual(f.events.filter(event => event.socketId === sources[2].socketId).at(-1)!.value.displayNames, ["Fictional 0000", "Fictional 0001"]);
  assert.equal(f.manager.getDiagnostics().active, 0); assert.equal(f.manager.getDiagnostics().pending, 0); assert.equal(f.manager.getDiagnostics().roomWorkIndexes, 0);
  f.cleanup();
});

test("R19 a hard stop fences a partially calculated population even after a positive follow-up was coalesced", () => {
  const f = fixture(), sources = Array.from({ length: 1_000 }, (_, i) => f.add(i)); f.grant();
  for (const source of sources.slice(0, 500)) f.manager.start(source.socketId, input(source));
  f.clock.advance(40); assert.equal(f.manager.getDiagnostics().active, 1);
  f.manager.start(sources[500].socketId, input(sources[500]));
  const stoppedAt = f.events.length;
  f.manager.stopSource(sources[0].socketId, input(sources[0]));
  f.clock.drain(); f.clock.advance(40); f.clock.drain();
  const afterStop = f.events.slice(stoppedAt);
  assert(afterStop.length > 0);
  assert(afterStop.every(event => !event.value.displayNames.includes("Fictional 0000")), "positive coalescing must never retain a subsequently stopped source");
  assert.equal(f.manager.getDiagnostics().sources, 500); f.cleanup();
});

test("R16 1,000 distinct composing accounts enforce the existing public capacity while another device remains legal", () => {
  const f = fixture(), sources = Array.from({ length: 1_001 }, (_, i) => f.add(i));
  const tab = f.add(2_000, roomId, sources[0].userId); f.grant();
  for (const source of sources.slice(0, 1_000)) f.manager.start(source.socketId, input(source));
  let denied: unknown, accepted: unknown;
  f.manager.start(sources[1_000].socketId, input(sources[1_000]), (value: unknown) => { denied = value; });
  f.manager.start(tab.socketId, input(tab), (value: unknown) => { accepted = value; });
  assert.deepEqual(denied, { ok: false, code: "UNAVAILABLE" }); assert.deepEqual(accepted, { ok: true });
  assert.equal(f.manager.getDiagnostics().sources, 1_001); f.clock.advance(40); f.clock.drain(); f.cleanup();
});

test("R16 recovery index agrees with the ordinary exact projection across device deadlines and indexed blocks", () => {
  const named: TypingAccount[] = Array.from({ length: 100 }, (_, i) => ({ userId: "user-" + i, name: "Fictional " + (i % 23), until: 2_000 + i * 10 })).sort(compareTypingAccounts);
  const index = new TypingPopulationIndex(named);
  const admitted = new Map<string, TypingAccount>();
  for (let step = 0; step < 200; step++) {
    const actor = named[step % 100], until = 2_000 + step * 10;
    index.admit(actor.userId, until); admitted.set(actor.userId, { ...actor, until });
    const userId = "user-" + (step * 7 % 100), blocked = new Set(Array.from({ length: step % 35 }, (_, i) => "user-" + (i * 3 % 100)));
    const eligible = [...admitted.values()].sort(compareTypingAccounts), deadlines = [...eligible].sort((a, b) => a.until - b.until);
    assert.deepEqual(index.presentation(userId, blocked), typingPresentation(eligible, deadlines, admitted, userId, blocked));
    assert.deepEqual(index.presentation(userId, undefined), typingPresentation(eligible, deadlines, admitted, userId, undefined), "temporary masks must be restored");
  }
});
