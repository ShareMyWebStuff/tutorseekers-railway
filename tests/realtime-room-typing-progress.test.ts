import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "81000000-0000-4000-8000-000000000001";
const abandonmentKeys = ["authority", "policy", "expiry", "stop", "view", "departure", "user", "session", "room", "service", "shutdown", "superseded"].sort();
type Source = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };
const input = (source: Source) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });
class Clock {
  time = 1_000; sequence = 0;
  readonly timers = new Map<number, { at: number; run(): void }>();
  readonly immediates = new Map<number, () => void>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => { const id = ++this.sequence; this.timers.set(id, { at: this.time + Math.max(0, delay), run }); return id; };
  clearTimeout = (handle: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(handle)); };
  setImmediate = (run: () => void) => { const id = ++this.sequence; this.immediates.set(id, run); return id; };
  clearImmediate = (handle: number | ReturnType<typeof setImmediate>) => { this.immediates.delete(Number(handle)); };
  turn() { const next = this.immediates.entries().next().value; if (!next) return false; this.immediates.delete(next[0]); next[1](); return true; }
  drain() { for (let turns = 0; this.turn(); turns++) assert(turns < 100_000, "owned continuation must finish"); }
  advance(delay: number) {
    const target = this.time + delay;
    for (let count = 0; ; count++) {
      assert(count < 100_000, "owned timers must finish");
      let first: [number, { at: number; run(): void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= target && (!first || entry[1].at < first[1].at || entry[1].at === first[1].at && entry[0] < first[0])) first = entry;
      if (!first) break;
      this.time = first[1].at; this.timers.delete(first[0]); first[1].run();
    }
    this.time = target;
  }
}

function fixture(size = 1_000) {
  const clock = new Clock(), live = new Map<string, Source>(), enabled = new Set<string>(), labels = new Map<string, string>();
  const events: { socketId: string; at: number; value: RoomTypingChanged }[] = [], latest = new Map<string, { at: number; value: RoomTypingChanged }>();
  let sequence = 0, healthy = true, failing = false, failedEmits = 0, position = 0;
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: id => [...live.values()].filter(source => source.roomId === id), isHealthy: () => healthy,
    emit(socketId, _event, value) {
      assert(isRoomTypingChanged(value));
      if (failing) { failedEmits++; throw new Error("Controlled optional publication failure"); }
      const event = { socketId, at: clock.now(), value }; events.push(event); latest.set(socketId, event);
    } });
  const add = (userId: string, name: string, room = roomId, sessionExpiresAt = 600_000): Source => {
    const id = ++sequence, socketId = "progress-socket-" + id; enabled.add(socketId); labels.set(userId, name);
    const source: Source = { socketId, userId, sessionId: "progress-session-" + id, roomId: room,
      subscriptionId: `82000000-0000-4000-8000-${String(id).padStart(12, "0")}`, fence: "admission-1", canSend: true,
      sessionExpiresAt, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => enabled.has(socketId) };
    live.set(socketId, source); return source;
  };
  const sources = Array.from({ length: size }, (_, index) => add("progress-user-" + index,
    index === 0 ? "A Ada" : index === 1 ? "B Bea" : "Z Member " + String(index).padStart(4, "0")));
  const snapshot = (room = roomId): RoomOccupancySnapshot => {
    const views = [...live.values()].filter(source => source.roomId === room);
    return { members: [...new Set(views.map(source => source.userId))].map(userId => ({ userId, displayName: labels.get(userId)!, roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
      grants: views.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: source.canSend })), blockedPairs: [], expiresAt: null };
  };
  const grant = (state = snapshot(), room = roomId) => { manager.updateRoom(room, state, clock.now()); clock.drain(); };
  const start = (source: Source): RoomTypingAcknowledgement => {
    let reply: RoomTypingAcknowledgement | undefined;
    manager.start(source.socketId, input(source), (value: RoomTypingAcknowledgement) => { reply = value; }); assert(reply); return reply;
  };
  const warm = (state = snapshot()) => { grant(state); for (const source of sources) assert(start(source).ok); clock.advance(40); clock.drain(); clock.advance(2_000); };
  const beginYield = () => { assert(start(sources[2]).ok); clock.advance(40); assert.equal(manager.getDiagnostics().active, 1); };
  const traffic = (turns = 160) => {
    let accepted = 0;
    for (let turn = 0; turn < turns; turn++) {
      clock.advance(3);
      const source = sources[2 + position++ % Math.max(1, sources.length - 3)];
      if (live.get(source.socketId) === source) { const ack = start(source); if (ack.ok) accepted++; }
      clock.turn();
    }
    return accepted;
  };
  const resources = () => {
    const state = manager.getDiagnostics();
    for (const field of ["sources", "accounts", "accountViews", "rooms", "accountIndexes", "roomWorkIndexes", "projectionCharacters", "expiryEntries", "timerCount", "immediateCount", "pending", "active"] as const) assert.equal(state[field], 0, field);
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses);
    assert.deepEqual(Object.keys(state.abandonedPublicationReasons).sort(), abandonmentKeys);
    assert(Object.isFrozen(state.abandonedPublicationReasons));
    assert.equal(Object.values(state.abandonedPublicationReasons).reduce((total, count) => total + count, 0), state.abandonedPublicationPasses);
    assert(Object.values(state.abandonedPublicationReasons).every(count => Number.isSafeInteger(count) && count >= 0));
    assert(!JSON.stringify(state.abandonedPublicationReasons).includes("progress-"), "aggregate reasons contain no source, account or session identifiers");
    assert.equal(clock.timers.size, 0); assert.equal(clock.immediates.size, 0);
  };
  const close = () => { manager.stop(); resources(); };
  const depart = (source: Source) => { enabled.delete(source.socketId); manager.forget(source); live.delete(source.socketId); };
  return { clock, live, enabled, labels, sources, events, latest, manager, add, snapshot, grant, start, warm, beginYield, traffic, resources, close, depart,
    healthy: (value: boolean) => { healthy = value; }, fail: (value: boolean) => { failing = value; }, failedEmits: () => failedEmits };
}

test("R22 absent membership subjects cannot cancel safe yielded typing publication or grow its pending work", t => {
  const f = fixture(); t.after(f.close); f.warm(); f.beginYield();
  const before = f.manager.getDiagnostics();
  for (let index = 0; index < 1_000; index++) { f.manager.invalidateUser(`absent-member-${index}`, [roomId], true); f.clock.turn(); }
  f.clock.drain();
  const after = f.manager.getDiagnostics();
  assert.equal(after.abandonedPublicationPasses, before.abandonedPublicationPasses);
  assert.equal(after.abandonedPublicationReasons.user, before.abandonedPublicationReasons.user);
  assert(after.completedPublicationPasses > before.completedPublicationPasses);
  assert.equal(after.pending, 0); assert.equal(after.active, 0);
});

test("R19 occasional accepted bursts and one highly active rate-limited participant cannot starve 1,000 eligible viewers", t => {
  const f = fixture(); t.after(f.close); f.warm();
  const started = f.clock.now(); let hotAccepted = 0, hotLimited = 0, burstAccepted = 0;
  for (let step = 0; step < 4_000; step++) {
    const hot = f.start(f.sources[0]); if (hot.ok) hotAccepted++; else { assert.equal(hot.code, "RATE_LIMITED"); hotLimited++; }
    const ordinary = f.start(f.sources[1 + step % 999]); assert(ordinary.ok || ordinary.code === "RATE_LIMITED");
    if (step % 1_000 === 0) for (const source of f.sources.slice(160, 176)) { const ack = f.start(source); if (ack.ok) burstAccepted++; else assert.equal(ack.code, "RATE_LIMITED"); }
    f.clock.advance(3); f.clock.turn();
    if (step % 100 === 0) for (const source of f.sources) { const frame = f.latest.get(source.socketId)!.value; assert(frame.displayNames.length > 0 && frame.validUntil > f.clock.now()); }
    const state = f.manager.getDiagnostics(); assert(state.pending <= 1 && state.active <= 1 && state.roomWorkIndexes <= 1);
  }
  assert(hotAccepted > 1 && hotLimited > 1 && burstAccepted > 1);
  for (const [index, source] of f.sources.entries()) {
    const frame = f.latest.get(source.socketId)!; assert(frame.at >= started); assert(frame.value.validUntil > f.clock.now());
    assert.equal(frame.value.displayNames.length + frame.value.additionalCount, 999); assert.equal(new Set(frame.value.displayNames).size, frame.value.displayNames.length);
    if ([0, 500, 999].includes(index)) assert(frame.at > started, "first, middle and final viewers progress during input");
  }
  assert.equal(f.manager.getDiagnostics().databaseOperations, 0);
  t.diagnostic(JSON.stringify({ accounts: 1_000, simulatedMs: f.clock.now() - started, hotAccepted, hotLimited, burstAccepted, starved: 0 }));
});

for (const consent of ["typing", "presence"] as const) {
  test(`R19 a viewer's ${consent} consent withdrawal during yielded work removes its publication but preserves authorised reception`, t => {
    const f = fixture(); t.after(f.close); f.warm(); f.beginYield();
    const viewer = f.sources.at(-1)!, boundary = f.events.length, state = f.snapshot();
    f.manager.updateRoom(roomId, { ...state, members: state.members.map(member => member.userId !== viewer.userId ? member : {
      ...member, ...(consent === "typing" ? { shareRoomTyping: false } : { shareRoomPresence: false }),
    }) }, f.clock.now());
    assert(f.traffic() > 0);
    const received = f.events.slice(boundary).filter(event => event.socketId === viewer.socketId);
    assert(received.length > 0); assert(received.every(event => !event.value.canPublish));
    assert.equal(f.latest.get(viewer.socketId)!.value.displayNames.length + f.latest.get(viewer.socketId)!.value.additionalCount, 999);
    for (const source of f.sources.slice(0, -1)) {
      const value = f.latest.get(source.socketId)!.value; assert.equal(value.displayNames.length + value.additionalCount, 998);
    }
    assert.equal(f.manager.getDiagnostics().sources, 999); assert.equal(f.start(viewer).ok, false);
  });
}

test("R19 a viewer session expiring after source capture cannot receive a later protected yielded frame", t => {
  const f = fixture(); t.after(f.close); const viewer = f.sources.at(-1)!; viewer.sessionExpiresAt = 3_400; f.warm(); f.beginYield();
  const before = f.manager.getDiagnostics().sourceValidations;
  for (let turn = 0; f.manager.getDiagnostics().sourceValidations - before < 488; turn++) { assert(turn < 20); f.clock.turn(); }
  const boundary = f.events.length; f.clock.advance(3_400 - f.clock.now()); assert(f.traffic() > 0);
  const late = f.events.slice(boundary).filter(event => event.socketId === viewer.socketId);
  assert(late.length > 0); assert(late.every(event => event.value.displayNames.length === 0 && !event.value.canPublish));
  assert.equal(f.manager.getDiagnostics().sources, 999);
  for (const source of f.sources.slice(0, -1)) { const value = f.latest.get(source.socketId)!.value; assert.equal(value.displayNames.length + value.additionalCount, 998); }
});

test("R19 block removal during yielded work cannot recover pre-invalidation typing without genuine renewed input", t => {
  const f = fixture(); t.after(f.close); const viewer = f.sources.at(-1)!, actor = f.sources[0];
  f.warm({ ...f.snapshot(), blockedPairs: [[actor.userId, viewer.userId]] }); f.beginYield();
  const boundary = f.events.length; f.manager.invalidateUser(viewer.userId, [roomId]); f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
  assert(f.traffic() > 0);
  const received = f.events.slice(boundary).filter(event => event.socketId === viewer.socketId); assert(received.length > 0);
  assert(received.every(event => !event.value.displayNames.includes("A Ada")));
  assert(f.start(actor).ok); assert(f.traffic(80) > 0);
  assert(f.latest.get(viewer.socketId)!.value.displayNames.includes("A Ada"));
});

test("R19 replacement membership admission during yielded work cannot inherit the retired member's activity", t => {
  const f = fixture(); t.after(f.close); f.warm(); f.beginYield();
  const actor = f.sources[0], boundary = f.events.length; actor.current = () => false; f.manager.forget(actor);
  const replacement: Source = { ...actor, subscriptionId: "82000000-0000-4000-8000-000000002001", fence: "admission-2", stamp: { revision: BigInt(0) }, current: () => true };
  f.live.set(actor.socketId, replacement); f.manager.updateRoom(roomId, f.snapshot(), f.clock.now()); assert(f.traffic() > 0);
  assert(f.events.slice(boundary).every(event => !event.value.displayNames.includes("A Ada")));
  assert.equal(f.manager.getDiagnostics().sources, 999);
  assert(f.start(replacement).ok); assert(f.traffic(80) > 0);
  const value = f.latest.get(f.sources.at(-1)!.socketId)!.value; assert(value.displayNames.includes("A Ada")); assert.equal(value.displayNames.length + value.additionalCount, 999);
});

test("R19 navigation to another room during yielded work cannot receive the retired room subscription", t => {
  const f = fixture(); t.after(f.close); f.warm(); f.beginYield();
  const viewer = f.sources.at(-1)!, boundary = f.events.length; f.depart(viewer);
  const otherRoom = "81000000-0000-4000-8000-000000000002";
  const replacement: Source = { ...viewer, roomId: otherRoom, subscriptionId: "82000000-0000-4000-8000-000000002002", stamp: { revision: BigInt(0) }, current: () => true };
  f.live.set(viewer.socketId, replacement);
  const other = f.add("other-room-actor", "Other Room Member", otherRoom);
  f.manager.updateRoom(otherRoom, f.snapshot(otherRoom), f.clock.now());
  // Readiness belongs to the new view, rather than a quiet global scheduler:
  // the old room deliberately remains active throughout navigation.
  for (let turn = 0; f.latest.get(viewer.socketId)?.value.subscriptionId !== replacement.subscriptionId; turn++) { assert(turn < 40); f.traffic(1); }
  assert(f.start(other).ok); assert(f.traffic() > 0);
  const received = f.events.slice(boundary).filter(event => event.socketId === viewer.socketId); assert(received.length > 0);
  assert(received.every(event => event.value.roomId === otherRoom && event.value.subscriptionId === replacement.subscriptionId));
  assert.deepEqual(f.latest.get(viewer.socketId)!.value.displayNames, ["Other Room Member"]);
});

for (const reason of ["owner eligibility loss", "realtime degradation"] as const) {
  test(`R19 ${reason} during yielded work retires protected populations until fresh authority and genuine edits`, t => {
    const f = fixture(); t.after(f.close); f.warm(); f.beginYield(); const boundary = f.events.length;
    // The canonical SQL/store integration suites independently verify that
    // owner ineligibility produces no grant; this manager consumes that result.
    if (reason === "owner eligibility loss") f.manager.updateRoom(roomId, null, f.clock.now());
    else { f.healthy(false); f.manager.invalidateAll(); }
    assert.equal(f.traffic(), 0);
    const revoked = f.events.slice(boundary); assert(revoked.length >= 1_000); assert(revoked.every(event => !event.value.displayNames.length && !event.value.canPublish));
    assert.equal(f.manager.getDiagnostics().sources, 0);
    f.healthy(true); f.manager.updateRoom(roomId, f.snapshot(), f.clock.now()); const recovering = f.events.length;
    assert(f.traffic() > 0);
    const fresh = f.events.slice(recovering); assert(fresh.some(event => event.value.displayNames.length > 0)); assert(fresh.every(event => !event.value.displayNames.includes("A Ada")));
  });
}

test("R19 repeated room creation, interrupted departure, security invalidation and failed optional publication leave no retained scheduler resources", t => {
  const f = fixture(0); t.after(f.close); let failedCycles = 0;
  for (let cycle = 0; cycle < 9; cycle++) {
    const room = `81000000-0000-4000-8000-${String(cycle + 10).padStart(12, "0")}`;
    const sources = Array.from({ length: 600 }, (_, index) => f.add(`cycle-${cycle}-user-${index}`, "Cycle Member " + String(index).padStart(4, "0"), room));
    f.grant(f.snapshot(room), room); for (const source of sources) assert(f.start(source).ok);
    f.clock.advance(40); assert.equal(f.manager.getDiagnostics().active, 1, "departure interrupts a real yielded population");
    if (cycle % 3 === 1) { f.manager.invalidateRoom(room); f.clock.advance(40); f.clock.drain(); }
    if (cycle % 3 === 2) { const failures = f.failedEmits(); f.fail(true); f.clock.drain(); f.fail(false); assert(f.failedEmits() - failures >= 600); failedCycles++; }
    for (const source of sources) f.depart(source);
    f.resources();
    assert(sources.every(source => source.stamp.projection === undefined && source.stamp.fingerprint === undefined));
  }
  assert.equal(failedCycles, 3); assert.equal(f.manager.getDiagnostics().databaseOperations, 0);
  t.diagnostic(JSON.stringify({ roomCycles: 9, participantsPerRoom: 600, failedPublicationCycles: failedCycles, remainingResources: 0 }));
});

for (const reason of ["expiry", "session", "stop", "departure", "shutdown"] as const) {
  test(`R19 aggregate abandonment accounting records ${reason === "stop" ? "session invalidation after an ordinary stop" : reason} once without retaining identifiers or mutable snapshots`, t => {
    const f = fixture(); t.after(f.close);
    if (reason === "expiry") f.sources[0].sessionExpiresAt = 3_400;
    f.warm(); f.beginYield();
    const before = f.manager.getDiagnostics(), snapshot = before.abandonedPublicationReasons, serialized = JSON.stringify(snapshot);
    if (reason === "expiry") f.clock.advance(3_400 - f.clock.now());
    if (reason === "session") f.manager.invalidateSession(f.sources[0].sessionId, [roomId]);
    if (reason === "stop") {
      f.manager.stopSource(f.sources[0].socketId, input(f.sources[0]));
      f.clock.turn();
      assert.equal(f.manager.getDiagnostics().abandonedPublicationPasses, before.abandonedPublicationPasses, "an ordinary stop preserves safe progress");
      // The first hard signal still fences the preserved pass. A second hard
      // policy signal must not overwrite that cause or count the pass twice.
      f.manager.invalidateSession(f.sources[1].sessionId, [roomId]);
      f.manager.changed(roomId);
    }
    if (reason === "departure") f.depart(f.sources[0]);
    if (reason === "shutdown") f.manager.stop(); else assert(f.traffic() > 0);
    const after = f.manager.getDiagnostics();
    assert.equal(after.abandonedPublicationPasses - before.abandonedPublicationPasses, 1);
    assert.equal(after.abandonedPublicationReasons[reason === "stop" ? "session" : reason] - snapshot[reason === "stop" ? "session" : reason], 1);
    if (reason === "stop") assert.equal(after.abandonedPublicationReasons.stop, snapshot.stop, "safe ordinary stops are not abandoned security work");
    assert.equal(JSON.stringify(snapshot), serialized, "prior diagnostic snapshots cannot mutate after later work settles");
    assert(Object.isFrozen(snapshot)); assert(Object.isFrozen(after.abandonedPublicationReasons));
    assert.notEqual(after.abandonedPublicationReasons, snapshot, "each read returns a detached fixed-size aggregate snapshot");
    assert.deepEqual(Object.keys(after.abandonedPublicationReasons).sort(), abandonmentKeys);
    assert.equal(Object.values(after.abandonedPublicationReasons).reduce((total, count) => total + count, 0), after.abandonedPublicationPasses);
  });
}
