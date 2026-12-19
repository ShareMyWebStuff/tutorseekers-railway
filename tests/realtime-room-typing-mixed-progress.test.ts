import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "10000000-0000-4000-8000-000000000001";
const uuid = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
type Source = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };
type Snapshot = { -readonly [Field in keyof RoomOccupancySnapshot]: RoomOccupancySnapshot[Field] };
const input = (source: RoomTypingSource) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });

// Same independently controlled timer and one-continuation clock as the
// reviewed scheduling fixture. Advancing time never drains immediate work.
class Clock {
  time = 1_000; sequence = 0;
  timers = new Map<number, { at: number; run(): void }>();
  immediate = new Map<number, () => void>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => { const id = ++this.sequence; this.timers.set(id, { at: this.time + delay, run }); return id; };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); };
  setImmediate = (run: () => void) => { const id = ++this.sequence; this.immediate.set(id, run); return id; };
  clearImmediate = (id: number | ReturnType<typeof setImmediate>) => { this.immediate.delete(Number(id)); };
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
  const clock = new Clock(), live = new Map<string, Source>(), enabled = new Set<string>();
  const events: { socketId: string; value: RoomTypingChanged; at: number }[] = [];
  const latestValues = new Map<string, RoomTypingChanged>();
  let onEmit: ((socketId: string, value: RoomTypingChanged) => void) | undefined, healthy = true;
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: id => [...live.values()].filter(source => source.roomId === id), isHealthy: () => healthy,
    emit(socketId, _event, value) { assert(isRoomTypingChanged(value)); events.push({ socketId, value, at: clock.now() }); latestValues.set(socketId, value); onEmit?.(socketId, value); } });
  const add = (number: number, room = roomId, userId = "user-" + number): Source => {
    const socketId = "socket-" + number; enabled.add(socketId);
    const source: Source = { socketId, userId, sessionId: "session-" + number, roomId: room, subscriptionId: uuid(number), fence: "admission", canSend: true,
      sessionExpiresAt: 600_000, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => enabled.has(socketId) };
    live.set(socketId, source); return source;
  };
  const label = (source: RoomTypingSource) => "Fictional " + source.userId.slice(5).padStart(4, "0");
  const snapshot = (room = roomId): Snapshot => {
    const sources = [...live.values()].filter(source => source.roomId === room);
    return { members: [...new Set(sources.map(source => source.userId))].map(userId => ({ userId, displayName: "Fictional " + userId.slice(5).padStart(4, "0"), shareRoomPresence: true, shareRoomTyping: true, roomRole: "member" })),
      grants: sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: source.canSend })), blockedPairs: [], expiresAt: null };
  };
  const grant = (room = roomId) => { manager.updateRoom(room, snapshot(room), clock.now()); clock.drain(); };
  const start = (source: RoomTypingSource) => {
    let response: RoomTypingAcknowledgement | undefined;
    manager.start(source.socketId, input(source), (value: RoomTypingAcknowledgement) => { response = value; });
    assert.deepEqual(response, { ok: true }, "controlled genuine input must satisfy existing authority and rate limits");
  };
  const latest = (source: RoomTypingSource) => latestValues.get(source.socketId);
  const settle = () => { clock.advance(41); clock.drain(); };
  const cleanup = () => {
    manager.stop(); const state = manager.getDiagnostics();
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses);
    for (const field of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes", "projectionCharacters"] as const) assert.equal(state[field], 0, field);
    assert.equal(clock.timers.size, 0); assert.equal(clock.immediate.size, 0);
  };
  return { clock, manager, live, enabled, events, add, label, snapshot, grant, start, latest, settle, cleanup,
    onEmit: (callback: typeof onEmit) => { onEmit = callback; }, healthy: (value: boolean) => { healthy = value; } };
}

test("R20 exact independent 1,000-account mixed reproduction serves every viewer during one continuation per operation", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index));
  f.grant();
  for (const source of sources) f.manager.start(source.socketId, input(source));
  f.clock.advance(40); f.clock.drain();
  f.events.length = 0;
  f.clock.advance(2_960);
  const started = f.clock.now(), before = f.manager.getDiagnostics();
  for (let i = 0; i < 3_000; i++) {
    const source = sources[i % 1_000];
    const shouldStop = i % 2 === 0 && Math.floor(i / 2) % 2 === Math.floor(i / 1_000) % 2;
    if (shouldStop) f.manager.stopSource(source.socketId, input(source));
    else f.manager.start(source.socketId, input(source));
    f.clock.turn();
    f.clock.advance(3);
  }
  // Freeze live observations before any settling or fixture cleanup.
  const diagnostics = f.manager.getDiagnostics();
  const servedViewers = new Set(f.events.map(event => event.socketId)).size;
  const finalViewerUpdates = f.events.filter(event => event.socketId === sources[999].socketId).length;
  const progress = [sources[0], sources[500], sources[999]].map(source => f.events.some(event => event.socketId === source.socketId));
  const liveFrames = f.events.length;
  t.diagnostic(JSON.stringify({ exactOriginalR20: true, accounts: 1_000, continuousAccounts: 500, elapsedMs: f.clock.now() - started,
    accepted: diagnostics.accepted - before.accepted, rejected: diagnostics.rejected - before.rejected, activeAccounts: diagnostics.sources,
    servedViewers, starvedViewers: 1_000 - servedViewers, finalViewerUpdates, firstMiddleFinal: progress,
    abandonedBecauseOfStops: diagnostics.abandonedPublicationReasons.stop - before.abandonedPublicationReasons.stop,
    pending: diagnostics.pending, active: diagnostics.active }));
  f.clock.advance(41); f.clock.drain();
  t.diagnostic(JSON.stringify({ exactOriginalR20SeparateSettling: true, additionalFrames: f.events.length - liveFrames,
    settledViewers: new Set(f.events.slice(liveFrames).map(event => event.socketId)).size }));
  assert.equal(diagnostics.rejected - before.rejected, 0);
  assert.equal(diagnostics.sources, 750);
  assert.equal(servedViewers, 1_000, "all viewers requiring renewed presentation must progress before mixed input stops");
  assert(finalViewerUpdates > 0, "the final viewer must receive an update during input");
  assert(progress.every(Boolean), "first, middle and final viewers must all progress");
  assert(diagnostics.pending <= 1 && diagnostics.active <= 1 && diagnostics.roomWorkIndexes <= 1);
});

type Fixture = ReturnType<typeof fixture>;
const prepare = (f: Fixture, sources: readonly Source[]) => {
  f.grant(); for (const source of sources) f.start(source);
  f.clock.advance(40); f.clock.drain(); f.clock.advance(2_960); f.events.length = 0;
};
const count = (value: RoomTypingChanged | undefined) => value ? value.displayNames.length + value.additionalCount : -1;
const assertNoSource = (f: Fixture, source: Source, from = 0) => {
  assert(f.events.length > from, "authorised corrections must be observable");
  for (const event of f.events.slice(from)) assert(!event.value.displayNames.includes(f.label(source)), "stopped activity cannot be restored by yielded work");
};

test("R20 retained exact R19 positive-refresh reproduction still serves all viewers during input", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  for (let operation = 0; operation < 3_000; operation++) {
    f.start(sources[operation % 1_000]);
    for (let turn = 0; turn < 3; turn++) { f.clock.advance(1); f.clock.turn(); }
  }
  assert.equal(new Set(f.events.map(event => event.socketId)).size, 1_000);
  for (const source of sources) { const value = f.latest(source)!; assert.equal(count(value), 999); assert(value.validUntil > f.clock.now()); }
  assert.equal(f.manager.getDiagnostics().rejected, 0);
});

for (const phase of ["before capture registration", "captured population", "sorting boundary", "viewer publication"] as const) {
  test(`R20 an explicit stop at the ${phase} excludes the withdrawn source without losing viewer progress`, t => {
    const f = fixture(); t.after(f.cleanup);
    const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
    for (const source of sources) f.start(source);
    const before = f.manager.getDiagnostics(); f.clock.advance(40);
    const target = phase === "before capture registration" ? sources[999] : sources[0];
    if (phase === "sorting boundary") {
      while (f.manager.getDiagnostics().sourceValidations - before.sourceValidations < 1_000) assert(f.clock.turn());
      assert.equal(f.manager.getDiagnostics().viewerCalculations, before.viewerCalculations);
    } else if (phase === "viewer publication") {
      while (!f.events.length) assert(f.clock.turn());
      assert(f.manager.getDiagnostics().active > 0, "the publishing pass remains yielded");
    }
    const from = f.events.length; f.manager.stopSource(target.socketId, input(target));
    f.clock.drain(); f.settle();
    assertNoSource(f, target, from);
    for (const source of sources) assert.equal(count(f.latest(source)), source === target ? 999 : 998);
    assert.equal(f.manager.getDiagnostics().sources, 999);
  });
}

test("R20 a stop while fresh authority indexing is yielded cannot be re-registered by its older activity capture", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
  assert(f.manager.getDiagnostics().active > 0);
  const from = f.events.length; f.manager.stopSource(sources[0].socketId, input(sources[0]));
  f.clock.drain(); f.settle(); assertNoSource(f, sources[0], from);
  assert.equal(count(f.latest(sources[999])), 998);
});

test("R20 a synchronous stop after the first publication corrects already served viewers and fences remaining viewers", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  let firstRecipient: string | undefined, stoppedAt = -1;
  f.onEmit((socketId, value) => {
    if (firstRecipient || !value.displayNames.length) return;
    firstRecipient = socketId; stoppedAt = f.events.length;
    f.manager.stopSource(sources[0].socketId, input(sources[0]));
  });
  for (const source of sources) f.start(source);
  f.settle(); f.settle();
  assert(firstRecipient); assert(stoppedAt >= 1); assertNoSource(f, sources[0], stoppedAt);
  const corrected = f.events.filter(event => event.socketId === firstRecipient).at(-1)!;
  assert.equal(count(corrected.value), firstRecipient === sources[0].socketId ? 999 : 998);
});

test("R20 multiple same-turn stops preserve other activity and repeated inactive stops cause no fan-out", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  for (const source of sources) f.start(source); f.clock.advance(40);
  for (const source of sources.slice(0, 100)) f.manager.stopSource(source.socketId, input(source));
  f.clock.drain(); f.settle();
  for (const event of f.events) assert(!event.value.displayNames.some(name => Number(name.slice(-4)) < 100));
  assert.equal(count(f.latest(sources[999])), 899);
  const events = f.events.length, before = f.manager.getDiagnostics();
  for (let repetition = 0; repetition < 5; repetition++) for (const source of sources.slice(0, 100)) f.manager.stopSource(source.socketId, input(source));
  f.settle();
  assert.equal(f.events.length, events);
  assert.equal(f.manager.getDiagnostics().processingTurns, before.processingTurns);
  assert.equal(f.manager.getDiagnostics().sources, 900);
});

test("R20 a stopped captured activity cannot inherit an immediate genuine restart or a stale subscription stop", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  for (const source of sources.slice(1)) f.start(source); f.clock.advance(40);
  const from = f.events.length; f.manager.stopSource(sources[0].socketId, input(sources[0]));
  f.start(sources[0]);
  f.manager.stopSource(sources[0].socketId, { ...input(sources[0]), subscriptionId: uuid(9_999) });
  f.clock.drain(); f.settle();
  assert(f.events.slice(from).some(event => event.value.displayNames.includes(f.label(sources[0]))), "a new accepted edit must recover in the bounded follow-up");
  assert.equal(count(f.latest(sources[999])), 999);
  assert.equal(f.manager.getDiagnostics().sources, 1_000);
  assert.equal(f.latest(sources[999])!.validUntil, 12_000);
});

for (const sameSession of [true, false]) for (const stopNewer of [true, false]) {
  test(`R20 ${sameSession ? "same-session tabs" : "different-session devices"} retain the correct account maximum when the ${stopNewer ? "newer" : "older"} device stops`, t => {
    const f = fixture(); t.after(f.cleanup);
    const first = f.add(0), viewer = f.add(1), second = f.add(2, roomId, first.userId);
    if (sameSession) second.sessionId = first.sessionId;
    f.grant(); f.start(first); f.clock.advance(40); f.clock.drain(); f.clock.advance(2_960);
    f.start(second); f.settle(); assert.equal(count(f.latest(viewer)), 1); assert.equal(f.latest(viewer)!.validUntil, 12_000);
    assert.equal(count(f.latest(first)), 0); assert.equal(count(f.latest(second)), 0, "own activity never appears through another device");
    const stopped = stopNewer ? second : first, remaining = stopNewer ? first : second;
    f.events.length = 0; f.manager.stopSource(stopped.socketId, input(stopped)); f.settle();
    assert.equal(count(f.latest(viewer)), 1); assert.equal(f.latest(viewer)!.validUntil, stopNewer ? 9_000 : 12_000);
    if (!stopNewer) assert.equal(f.events.length, 0, "an unchanged distinct-account contribution needs no duplicate frame");
    f.manager.stopSource(remaining.socketId, input(remaining)); f.settle();
    assert.equal(count(f.latest(viewer)), 0); assert.equal(f.manager.getDiagnostics().sources, 0);
  });
}

for (const targetIndex of [0, 999]) {
  test(`R20 stopping ${targetIndex === 0 ? "the earliest named" : "an unnamed additional"} participant updates the aggregate and remaining minimum deadline`, t => {
    const f = fixture(); t.after(f.cleanup);
    const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
    for (const source of sources) if (source !== sources[targetIndex]) f.start(source);
    f.clock.advance(40); const from = f.events.length;
    f.manager.stopSource(sources[targetIndex].socketId, input(sources[targetIndex])); f.clock.drain(); f.settle();
    assertNoSource(f, sources[targetIndex], from);
    const viewer = sources[targetIndex === 999 ? 998 : 999], value = f.latest(viewer)!;
    assert.equal(count(value), 998); assert.equal(value.validUntil, 12_000, "the stopped earliest contribution cannot bound or inflate remaining expiry");
  });
}

test("R20 stopping the latest participant does not extend other accounts beyond their earliest legitimate expiry", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  f.start(sources[0]); f.clock.advance(40);
  const from = f.events.length; f.manager.stopSource(sources[0].socketId, input(sources[0])); f.clock.drain(); f.settle();
  assertNoSource(f, sources[0], from); assert.equal(f.latest(sources[999])!.validUntil, 9_000);
  f.clock.advance(9_000 - f.clock.now()); f.clock.drain();
  assert.equal(count(f.latest(sources[999])), 0);
  assert.equal(f.manager.getDiagnostics().sources, 0);
});

test("R20 recovery-floor indexes remove a stopped fresh device without disclosing its older hidden device", t => {
  const f = fixture(); t.after(f.cleanup);
  const viewer = f.add(0), actors = Array.from({ length: 1_000 }, (_, index) => f.add(index + 1));
  const freshDevice = f.add(2_001, roomId, actors[0].userId); prepare(f, [...actors, freshDevice]);
  f.manager.hide(viewer);
  for (const source of [freshDevice, ...actors.filter((_, index) => index > 0 && index % 2 === 0)]) f.start(source);
  const before = f.manager.getDiagnostics(); f.clock.advance(40);
  while (f.manager.getDiagnostics().sourceValidations - before.sourceValidations < 1_001) assert(f.clock.turn());
  const from = f.events.length; f.manager.stopSource(freshDevice.socketId, input(freshDevice));
  f.clock.drain(); f.settle();
  const recovered = f.latest(viewer)!;
  assert.equal(count(recovered), 499); assert(!recovered.displayNames.includes(f.label(actors[0])));
  assert.equal(recovered.validUntil, 12_000);
  for (const event of f.events.slice(from).filter(event => event.socketId === viewer.socketId)) assert(!event.value.displayNames.includes(f.label(actors[0])));
  assert.equal(count(f.latest(actors[999])), 999, "other viewers retain the independently authorised old device");
});

for (const continuousPercent of [100, 90, 75, 50, 25]) {
  test(`R20 seeded ${continuousPercent}% continuous activity plus distributed stops/restarts is safe and fair without a quiet drain`, t => {
    const f = fixture(); t.after(f.cleanup);
    const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
    let seed = 2_026 + continuousPercent;
    const next = () => { seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0; return seed; };
    const ordered = [...sources];
    for (let index = ordered.length - 1; index > 0; index--) { const other = next() % (index + 1); [ordered[index], ordered[other]] = [ordered[other], ordered[index]]; }
    const active = new Set(sources.map(source => source.userId));
    const allowedNames = new Set(sources.map(f.label)), violations: string[] = [];
    const previous = new Map(sources.map(source => [source.socketId, f.latest(source)!]));
    const served = new Set<string>(), startsAt = f.clock.now();
    f.onEmit((socketId, value) => {
      const viewer = f.live.get(socketId)!;
      if (count(value) > active.size - Number(active.has(viewer.userId))) violations.push("stopped account inflated an aggregate");
      if (value.displayNames.some(name => !allowedNames.has(name) || name === f.label(viewer))) violations.push("stopped or own activity disclosed");
      if (new Set(value.displayNames).size !== value.displayNames.length) violations.push("duplicate account");
      if (value.displayNames.length && value.validUntil <= f.clock.now()) violations.push("expired projection restored");
      const old = previous.get(socketId);
      if (old?.displayNames.length && old.validUntil < f.clock.now()) violations.push("continuously legitimate activity expired before its replacement");
      previous.set(socketId, value);
      if (value.displayNames.length) served.add(socketId);
    });
    let stops = 0, restarts = 0;
    const alternating = 1_000 - continuousPercent * 10;
    for (let operation = 0; operation < 4_000; operation++) {
      const index = operation % 1_000, source = ordered[index], cycle = Math.floor(operation / 1_000);
      if (index < alternating && cycle % 2 === 0) {
        active.delete(source.userId); allowedNames.delete(f.label(source)); stops++;
        f.manager.stopSource(source.socketId, input(source));
      } else {
        if (!active.has(source.userId)) restarts++;
        active.add(source.userId); allowedNames.add(f.label(source)); f.start(source);
      }
      f.clock.turn(); f.clock.advance(3);
      const state = f.manager.getDiagnostics(); assert(state.pending <= 1 && state.active <= 1 && state.roomWorkIndexes <= 1);
      if (operation % 34 === 0) for (const viewer of sources) {
        const value = f.latest(viewer)!;
        assert(value.displayNames.length > 0 && value.validUntil > f.clock.now(), "legitimate continuous indicators remain usable throughout input");
      }
    }
    assert.equal(violations.length, 0, violations.slice(0, 5).join("; "));
    assert.equal(served.size, 1_000, "all eligible viewers receive useful frames during continuing input");
    for (const source of sources) { assert(f.latest(source)!.displayNames.length > 0); assert(f.latest(source)!.validUntil > f.clock.now()); }
    for (const index of [0, 500, 999]) assert(f.events.some(event => event.socketId === sources[index].socketId && event.at >= startsAt));
    assert.equal(f.manager.getDiagnostics().rejected, 0);
    t.diagnostic(JSON.stringify({ seed: 2_026 + continuousPercent, continuousPercent, alternatingPercent: 100 - continuousPercent,
      elapsedMs: f.clock.now() - startsAt, stops, restarts, served: served.size, starved: 1_000 - served.size, unsafeFrames: violations.length }));
  });
}

test("R20 mixed stops continue across multiple typing expiry periods and authoritative renewal", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
  let renewals = 0;
  for (let operation = 0; operation < 12_000; operation++) {
    if (f.clock.now() >= 30_000 && !renewals) { f.manager.updateRoom(roomId, f.snapshot(), 30_000); renewals++; }
    const source = sources[operation % 1_000], cycle = Math.floor(operation / 1_000);
    if (operation % 4 === 0 && cycle % 2 === 0) f.manager.stopSource(source.socketId, input(source));
    else {
      let response: RoomTypingAcknowledgement | undefined;
      f.manager.start(source.socketId, input(source), (value: RoomTypingAcknowledgement) => { response = value; });
      assert(response && (response.ok || response.code === "NOT_AVAILABLE"), "only genuinely rebuilding authority may temporarily deny a refresh");
    }
    f.clock.turn(); f.clock.advance(3);
  }
  assert.equal(renewals, 1);
  for (const source of sources) { assert(f.latest(source)!.displayNames.length); assert(f.latest(source)!.validUntil > f.clock.now()); }
  assert(f.events.filter(event => event.at >= 30_000).some(event => event.socketId === sources[999].socketId));
});

for (const control of ["session revocation", "bilateral blocking", "typing consent", "presence consent", "membership restriction", "room suspension", "visibility loss", "source replacement", "service degradation"] as const) {
  test(`R20 ${control} during a stop-resilient yielded pass still immediately fences unsafe activity`, t => {
    const f = fixture(); t.after(f.cleanup);
    const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
    for (const source of sources) f.start(source); f.clock.advance(40);
    f.manager.stopSource(sources[100].socketId, input(sources[100]));
    const from = f.events.length, target = sources[0], viewer = sources[999];
    if (control === "session revocation") f.manager.invalidateSession(target.sessionId, [roomId]);
    else if (control === "visibility loss") { f.manager.hide(target); }
    else if (control === "source replacement") {
      f.enabled.delete(target.socketId); f.manager.forget(target); f.live.delete(target.socketId);
      f.add(2_000, roomId, target.userId); f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
    } else if (control === "service degradation") { f.healthy(false); f.manager.invalidateAll(); }
    else if (control === "room suspension") f.manager.invalidateRoom(roomId);
    else {
      const snapshot = f.snapshot();
      if (control === "bilateral blocking") snapshot.blockedPairs = [[target.userId, viewer.userId]];
      else if (control === "membership restriction") snapshot.grants = snapshot.grants.map(grant => grant.userId === target.userId ? { ...grant, canSend: false } : grant);
      else snapshot.members = snapshot.members.map(member => member.userId === target.userId ? { ...member, [control === "typing consent" ? "shareRoomTyping" : "shareRoomPresence"]: false } : member);
      f.manager.updateRoom(roomId, snapshot, f.clock.now());
    }
    f.clock.drain(); f.settle();
    const after = f.events.slice(from);
    assert(after.length > 0);
    const protectedFrames = control === "bilateral blocking" ? after.filter(event => event.socketId === viewer.socketId) : after;
    assert(protectedFrames.every(event => !event.value.displayNames.includes(f.label(target))), "new stop resilience cannot weaken negative-authority fencing");
    if (control === "bilateral blocking") assert(!f.latest(viewer)!.displayNames.includes(f.label(target)), "the affected viewer must actually receive its correction");
    else for (const source of sources) if (control !== "source replacement" || source !== target) {
      assert(!f.latest(source)!.displayNames.includes(f.label(target)), "all remaining viewer presentations must be corrected");
    }
    if (control === "room suspension" || control === "service degradation") {
      assert(after.every(event => count(event.value) === 0));
      for (const source of sources) assert.equal(count(f.latest(source)), 0, "empty-room invalidation must reach every viewer");
    }
    if (control === "source replacement") assert(after.every(event => event.socketId !== target.socketId));
  });
}

test("R20 four small rooms make progress while a thousand-account room continuously stops and restarts", t => {
  const f = fixture(); t.after(f.cleanup);
  const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index));
  const rooms = [10, 25, 40, 50].map((size, roomIndex) => {
    const id = `10000000-0000-4000-8000-${String(roomIndex + 2).padStart(12, "0")}`;
    return { id, sources: Array.from({ length: size }, (_, index) => f.add(2_000 + roomIndex * 100 + index, id)) };
  });
  f.grant(); for (const room of rooms) f.grant(room.id);
  for (const source of [...sources, ...rooms.flatMap(room => room.sources)]) f.start(source);
  f.clock.advance(40); f.clock.drain(); f.clock.advance(2_960); f.events.length = 0;
  for (let operation = 0; operation < 4_000; operation++) {
    const source = sources[operation % 1_000], cycle = Math.floor(operation / 1_000);
    if (operation % 4 === 0 && cycle % 2 === 0) f.manager.stopSource(source.socketId, input(source)); else f.start(source);
    if (operation % 1_000 === 0) for (const room of rooms) for (const peer of room.sources) f.start(peer);
    f.clock.turn(); f.clock.advance(3);
  }
  assert.equal(new Set(f.events.map(event => event.socketId)).size, 1_125);
  for (const room of rooms) for (const peer of room.sources) {
    const value = f.latest(peer)!; assert.equal(value.roomId, room.id); assert.equal(count(value), room.sources.length - 1); assert(value.validUntil > f.clock.now());
    assert(value.displayNames.every(name => room.sources.some(source => f.label(source) === name)));
  }
  const state = f.manager.getDiagnostics(); assert(state.maximumActive <= 4); assert(state.maximumPending <= 5);
});

test("R20 hidden blocked activity stops do not alter an unaffected viewer's label, count, revision or deadline", t => {
  const f = fixture(); t.after(f.cleanup);
  const hidden = f.add(0), visible = f.add(1), viewer = f.add(2);
  const snapshot = f.snapshot(); snapshot.blockedPairs = [[hidden.userId, viewer.userId]];
  f.manager.updateRoom(roomId, snapshot, f.clock.now()); f.clock.drain();
  f.start(hidden); f.clock.advance(3_000); f.start(visible); f.settle();
  const before = f.latest(viewer)!; assert.deepEqual(before.displayNames, [f.label(visible)]);
  assert.equal(before.validUntil, 12_000, "the earlier blocked deadline never bounds an unaffected viewer");
  const frames = f.events.filter(event => event.socketId === viewer.socketId).length;
  f.manager.stopSource(hidden.socketId, input(hidden)); f.settle();
  assert.deepEqual(f.latest(viewer), before);
  assert.equal(f.events.filter(event => event.socketId === viewer.socketId).length, frames);
});

test("R20 lost correction recovery, interrupted cleanup and failed optional publication release all scheduler resources", t => {
  for (const failure of [false, true]) {
    const f = fixture();
    try {
      const sources = Array.from({ length: 1_000 }, (_, index) => f.add(index)); prepare(f, sources);
      for (const source of sources) f.start(source); f.clock.advance(40);
      f.manager.stopSource(sources[0].socketId, input(sources[0]));
      if (failure) f.onEmit(() => { throw new Error("optional activity transport failure"); });
      f.clock.drain(); f.settle();
      if (!failure) {
        f.manager.resynchronize(sources[999]); f.settle();
        assert(!f.latest(sources[999])!.displayNames.includes(f.label(sources[0])));
        assert.equal(count(f.latest(sources[999])), 998);
      }
      f.clock.advance(3_000); f.start(sources[1]); f.clock.advance(40);
      f.manager.stopSource(sources[1].socketId, input(sources[1]));
    } finally { f.cleanup(); }
  }
  t.diagnostic("Both interrupted stop-safe and failed optional publication fixtures cleaned all owned resources.");
});
