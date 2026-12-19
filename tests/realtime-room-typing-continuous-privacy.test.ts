import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { createRoomTypingController } from "../src/components/chat-messages/room-typing-controller";

const roomId = "41000000-0000-4000-8000-000000000001";
type Source = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };
class Clock {
  time = 1_000;
  private sequence = 0;
  readonly timers = new Map<number, { at: number; run(): void }>();
  readonly immediates = new Map<number, () => void>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.time + Math.max(0, delay), run });
    return id;
  };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); };
  setImmediate = (run: () => void) => { const id = ++this.sequence; this.immediates.set(id, run); return id; };
  clearImmediate = (id: number | ReturnType<typeof setImmediate>) => { this.immediates.delete(Number(id)); };
  turn() {
    const next = this.immediates.entries().next().value;
    if (!next) return false;
    this.immediates.delete(next[0]); next[1](); return true;
  }
  drain() { for (let turns = 0; this.turn(); turns++) assert(turns < 100_000, "owned work must make progress"); }
  advance(delay: number) {
    const target = this.time + delay;
    for (let turns = 0; ; turns++) {
      assert(turns < 100_000, "owned timers must make progress");
      const next = [...this.timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      this.time = next[1].at; this.timers.delete(next[0]); next[1].run();
    }
    this.time = target;
  }
}

function fixture() {
  const clock = new Clock(), live = new Map<string, Source>(), enabled = new Set<string>(), labels = new Map<string, string>();
  const frames = new Map<string, RoomTypingChanged>(), events: { socketId: string; value: RoomTypingChanged }[] = [];
  let hook: ((socketId: string, value: RoomTypingChanged) => void) | undefined, dropClient = false, trafficPosition = 0;
  const scope = (source: Source) => ({ scope: 1, roomId, subscriptionId: source.subscriptionId });
  const client = createRoomTypingController({ publish: () => true }, clock);
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: () => [...live.values()], isHealthy: () => true,
    emit(socketId, _event, value) {
      assert(isRoomTypingChanged(value));
      frames.set(socketId, value); events.push({ socketId, value });
      if (!dropClient && socketId === viewer.socketId) client.receive(value, scope(viewer));
      hook?.(socketId, value);
    } });
  const add = (userId: string, name: string, sessionExpiresAt = 600_000): Source => {
    const index = live.size + 1, socketId = "privacy-socket-" + index;
    enabled.add(socketId); labels.set(userId, name);
    const source: Source = { socketId, userId, sessionId: "privacy-session-" + index, roomId,
      subscriptionId: `42000000-0000-4000-8000-${String(index).padStart(12, "0")}`, fence: "current-admission", canSend: true,
      sessionExpiresAt, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => enabled.has(socketId) };
    live.set(socketId, source); return source;
  };
  const sources = Array.from({ length: 1_000 }, (_, index) => add("privacy-user-" + index,
    index === 0 ? "A Sarah" : index === 1 ? "B James" : "Z Fictional " + String(index).padStart(4, "0")));
  const viewer = sources.at(-1)!; client.context(scope(viewer), true, true);
  const snapshot = (overrides: Partial<RoomOccupancySnapshot> = {}): RoomOccupancySnapshot => ({
    members: [...labels].map(([userId, displayName]) => ({ userId, displayName, shareRoomPresence: true, shareRoomTyping: true, roomRole: "member" })),
    grants: [...live.values()].map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: source.canSend })),
    blockedPairs: [], expiresAt: null, ...overrides,
  });
  const grant = (overrides: Partial<RoomOccupancySnapshot> = {}) => { manager.updateRoom(roomId, snapshot(overrides), clock.now()); clock.drain(); };
  const start = (source: Source) => {
    let accepted = false;
    manager.start(source.socketId, { version: 1, roomId, subscriptionId: source.subscriptionId }, (value: { ok: boolean }) => { accepted = value.ok; });
    return accepted;
  };
  const initialPopulation = () => {
    grant(); for (const source of sources) assert(start(source));
    clock.advance(40); clock.drain(); clock.advance(2_000);
  };
  const traffic = (turns: number) => {
    let accepted = 0;
    for (let turn = 0; turn < turns; turn++) {
      clock.advance(3);
      if (start(sources[2 + trafficPosition++ % (sources.length - 2)])) accepted++;
      clock.turn();
    }
    return accepted;
  };
  const close = () => {
    client.dispose(); manager.stop();
    const state = manager.getDiagnostics();
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses);
    for (const field of ["sources", "accounts", "accountViews", "rooms", "accountIndexes", "roomWorkIndexes", "expiryEntries", "projectionCharacters", "timerCount", "immediateCount", "pending", "active"] as const) assert.equal(state[field], 0, field);
    assert.equal(clock.timers.size, 0); assert.equal(clock.immediates.size, 0);
  };
  return { clock, sources, viewer, enabled, live, frames, events, client, manager, add, snapshot, scope, grant, start, initialPopulation, traffic, close,
    onEmit: (value: typeof hook) => { hook = value; }, drop: (value: boolean) => { dropClient = value; } };
}

test("R19 consent invalidation from an emitted batch fences all subsequent frames while positive traffic continues", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  const sarah = f.sources[0], revision = f.frames.get(f.viewer.socketId)!.revision;
  let boundary = Infinity;
  f.onEmit((_socket, value) => {
    if (boundary !== Infinity || !value.displayNames.length) return;
    boundary = f.events.length;
    f.manager.invalidateUser(sarah.userId, [roomId]);
  });
  const departing = f.sources.at(-2)!;
  f.manager.stopSource(departing.socketId, { version: 1, roomId, subscriptionId: departing.subscriptionId });
  f.clock.advance(40);
  for (let turn = 0; boundary === Infinity; turn++) { assert(turn < 40); assert(f.clock.turn()); }
  assert(f.traffic(120) > 0);
  const later = f.events.slice(boundary);
  assert(later.length > 0, "eligible viewers must still receive an authorised replacement during traffic");
  for (const frame of later) {
    assert(!frame.value.displayNames.includes("A Sarah"));
    assert(frame.value.displayNames.length + frame.value.additionalCount <= 998);
  }
  assert(BigInt(f.frames.get(f.viewer.socketId)!.revision) > BigInt(revision));
  assert(!f.client.getSnapshot().wording.includes("Sarah"));
  assert(!f.client.getSnapshot().announcement.includes("Sarah"));
  assert.equal(f.manager.getDiagnostics().databaseOperations, 0);
});

test("R19 bilateral block replacement supersedes a yielded population and preserves an unrelated authorised viewer", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  const sarah = f.sources[0], james = f.sources[1], boundary = f.events.length;
  assert(f.start(f.sources[2])); f.clock.advance(40);
  f.manager.updateRoom(roomId, f.snapshot({ blockedPairs: [[sarah.userId, f.viewer.userId]] }), f.clock.now());
  assert(f.traffic(140) > 0);
  const viewerFrames = f.events.slice(boundary).filter(event => event.socketId === f.viewer.socketId);
  assert(viewerFrames.length > 0, "a blocked viewer must not be starved by later positive refreshes");
  assert(viewerFrames.every(event => !event.value.displayNames.includes("A Sarah")));
  assert.equal(f.frames.get(f.viewer.socketId)!.displayNames.length + f.frames.get(f.viewer.socketId)!.additionalCount, 998);
  assert(f.frames.get(james.socketId)!.displayNames.includes("A Sarah"), "blocking stays bilateral rather than removing the source room-wide");
});

for (const reason of ["typing consent", "room presence", "posting authority", "membership"] as const) {
  test(`R19 ${reason} withdrawal fences captured facts before any later batch despite positive input`, t => {
    const f = fixture(); t.after(f.close); f.initialPopulation();
    const sarah = f.sources[0], boundary = f.events.length;
    assert(f.start(f.sources[2])); f.clock.advance(40);
    if (reason === "posting authority") sarah.canSend = false;
    const snapshot = f.snapshot();
    const members = reason === "membership" ? snapshot.members.filter(member => member.userId !== sarah.userId)
      : snapshot.members.map(member => member.userId !== sarah.userId ? member : {
        ...member,
        shareRoomTyping: reason === "typing consent" ? false : member.shareRoomTyping,
        shareRoomPresence: reason === "room presence" ? false : member.shareRoomPresence,
      });
    f.manager.updateRoom(roomId, { ...snapshot, members }, f.clock.now());
    assert(f.traffic(140) > 0);
    const visible = f.events.slice(boundary).filter(event => event.socketId === f.viewer.socketId);
    assert(visible.length > 0, "an eligible viewer receives the current safe result without waiting for quiet traffic");
    assert(visible.every(event => !event.value.displayNames.includes("A Sarah")));
    assert.equal(f.frames.get(f.viewer.socketId)!.displayNames.length + f.frames.get(f.viewer.socketId)!.additionalCount, 998);
    assert.equal(f.manager.getDiagnostics().sources, 999);
    assert(!f.client.getSnapshot().announcement.includes("Sarah"));
  });
}

test("R19 hidden positive refreshes cannot renew unchanged metadata while the viewer calculation still completes", t => {
  const f = fixture(); t.after(f.close);
  const james = f.sources[1]; f.viewer.sessionExpiresAt = 5_000;
  const blockedPairs: [string, string][] = f.sources.filter(source => source !== james && source !== f.viewer).map(source => [source.userId, f.viewer.userId]);
  f.grant({ blockedPairs });
  for (const source of f.sources) if (source !== f.viewer) assert(f.start(source));
  f.clock.advance(40); f.clock.drain(); f.clock.advance(2_000);
  const before = { ...f.frames.get(f.viewer.socketId)! }, calculations = f.manager.getDiagnostics().viewerCalculations;
  assert.deepEqual(before.displayNames, ["B James"]); assert.equal(before.validUntil, 5_000);
  f.viewer.sessionExpiresAt = 600_000;
  f.manager.updateRoom(roomId, f.snapshot({ blockedPairs }), f.clock.now());
  assert(f.traffic(140) > 0);
  assert(f.manager.getDiagnostics().viewerCalculations - calculations >= 1_000, "metadata equality must not be a false pass caused by starvation");
  assert.deepEqual(f.frames.get(f.viewer.socketId), before);
});

test("R19 a shortened session bound clears the real client at expiry even if its correction is lost amid continued input", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  const sarah = f.sources[0]; sarah.sessionExpiresAt = 3_500;
  f.manager.changed(roomId);
  assert(f.traffic(120) > 0);
  const bounded = f.frames.get(f.viewer.socketId)!;
  assert(bounded.displayNames.includes("A Sarah")); assert.equal(bounded.validUntil, 3_500);
  f.drop(true); f.clock.advance(3_500 - f.clock.now());
  assert.equal(f.client.getSnapshot().wording, ""); assert.equal(f.client.getSnapshot().announcement, "");
  assert(f.traffic(120) > 0);
  const current = f.frames.get(f.viewer.socketId)!;
  assert(!current.displayNames.includes("A Sarah"));
  f.client.receive(bounded, f.scope(f.viewer)); assert.equal(f.client.getSnapshot().wording, "");
  f.client.receive(current, f.scope(f.viewer)); assert(!f.client.getSnapshot().wording.includes("Sarah"));
  assert.equal(f.manager.getDiagnostics().sources, 999);
});

for (const boundary of ["room expiry", "policy freshness"] as const) {
  test(`R19 ${boundary} bounds every retained positive-pass frame and client announcement`, t => {
    const f = fixture(); t.after(f.close); f.initialPopulation();
    f.manager.updateRoom(roomId, f.snapshot(boundary === "room expiry" ? { expiresAt: 3_500 } : {}),
      boundary === "policy freshness" ? -41_500 : f.clock.now());
    assert(f.traffic(100) > 0);
    const frame = f.frames.get(f.viewer.socketId)!;
    assert(frame.displayNames.length > 0); assert.equal(frame.validUntil, 3_500);
    f.drop(true); f.clock.advance(3_500 - f.clock.now());
    assert.equal(f.client.getSnapshot().wording, ""); assert.equal(f.client.getSnapshot().announcement, "");
    f.client.receive(frame, f.scope(f.viewer)); assert.equal(f.client.getSnapshot().wording, "");
    f.clock.drain();
    assert.equal(f.manager.getDiagnostics().sources, 0);
    assert([...f.frames.values()].every(value => value.displayNames.length === 0));
  });
}

test("R19 one expiring device preserves its account until the final legitimate device deadline, including a lost correction", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  const sarah = f.sources[0]; sarah.sessionExpiresAt = 3_300;
  const second = f.add(sarah.userId, "A Sarah", 3_800); f.grant();
  assert(f.start(second)); f.clock.advance(40); f.clock.drain();
  const frame = f.frames.get(f.viewer.socketId)!;
  assert(frame.displayNames.includes("A Sarah")); assert.equal(frame.validUntil, 3_800);
  f.drop(true); f.clock.advance(3_300 - f.clock.now());
  assert(f.traffic(120) > 0);
  assert(f.client.getSnapshot().wording.includes("Sarah"), "the second device remains legitimately active");
  assert.equal(f.manager.getDiagnostics().sources, 1_000);
  assert.equal(f.frames.get(f.viewer.socketId)!.displayNames.length + f.frames.get(f.viewer.socketId)!.additionalCount, 999);
  f.clock.advance(3_800 - f.clock.now());
  assert.equal(f.client.getSnapshot().wording, ""); assert.equal(f.client.getSnapshot().announcement, "");
  assert(f.traffic(120) > 0);
  assert(!f.frames.get(f.viewer.socketId)!.displayNames.includes("A Sarah"));
  assert.equal(f.manager.getDiagnostics().sources, 999);
});

test("R19 a recovery pass does not borrow a later refresh's order or device deadline", t => {
  const f = fixture(); t.after(f.close); f.grant();
  const sarah = f.sources[0]; assert(f.start(sarah)); f.clock.advance(40); f.clock.drain();
  f.enabled.delete(f.viewer.socketId); f.manager.hide(f.viewer); f.clock.advance(2_000); f.clock.drain();
  const second = f.add(sarah.userId, "A Sarah", 4_500); f.grant();
  f.enabled.add(f.viewer.socketId); f.manager.resynchronize(f.viewer);
  assert(f.start(second)); for (const source of f.sources.slice(1, -1)) assert(f.start(source));
  const previousRevision = f.frames.get(f.viewer.socketId)!.revision;
  const validations = f.manager.getDiagnostics().sourceValidations;
  f.clock.advance(40);
  for (let turn = 0; f.manager.getDiagnostics().sourceValidations - validations < 1_000; turn++) { assert(turn < 20); assert(f.clock.turn()); }
  assert(f.start(sarah), "a fresh genuine edit from the older device is allowed for the follow-up pass");
  for (let turn = 0; f.frames.get(f.viewer.socketId)!.revision === previousRevision; turn++) { assert(turn < 40); f.clock.advance(1); assert(f.clock.turn()); }
  const captured = f.frames.get(f.viewer.socketId)!;
  assert(captured.displayNames.includes("A Sarah")); assert.equal(captured.validUntil, 4_500, "the current pass retains its captured post-floor device facts");
  f.clock.advance(40); f.clock.drain();
  assert(f.frames.get(f.viewer.socketId)!.validUntil > 4_500, "the coalesced follow-up can use the later legitimate edit");
});

for (const reason of ["session revocation", "explicit stop", "socket disconnection", "subscription replacement"] as const) {
  test(`R19 ${reason} during a yielded 1,000-account calculation cannot be restored by later ordinary edits`, t => {
    const f = fixture(); t.after(f.close); f.initialPopulation();
    const sarah = f.sources[0], beforeCalculations = f.manager.getDiagnostics().viewerCalculations;
    assert(f.start(f.sources[2])); f.clock.advance(40);
    assert.equal(f.manager.getDiagnostics().active, 1);
    assert.equal(f.manager.getDiagnostics().viewerCalculations, beforeCalculations, "invalidation happens before this pass reaches its viewers");
    const boundary = f.events.length;
    const abandonedBefore = f.manager.getDiagnostics().abandonedPublicationPasses;
    const completedBefore = f.manager.getDiagnostics().completedPublicationPasses;
    if (reason === "session revocation") f.manager.invalidateSession(sarah.sessionId, [roomId]);
    if (reason === "explicit stop") f.manager.stopSource(sarah.socketId, { version: 1, roomId, subscriptionId: sarah.subscriptionId });
    if (reason === "socket disconnection") { f.enabled.delete(sarah.socketId); f.live.delete(sarah.socketId); f.manager.forget(sarah); }
    if (reason === "subscription replacement") {
      sarah.current = () => false;
      const replacement: Source = { ...sarah, subscriptionId: "42000000-0000-4000-8000-000000002000", stamp: { revision: BigInt(0) }, current: () => true };
      f.live.set(sarah.socketId, replacement); f.manager.forget(sarah);
      f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
    }
    assert(f.traffic(200) > 0);
    const later = f.events.slice(boundary);
    assert(later.length > 0, "eligible viewers still receive a safe population during input");
    assert(later.every(event => !event.value.displayNames.includes("A Sarah")));
    assert.equal(f.manager.getDiagnostics().sources, 999);
    const diagnostics = f.manager.getDiagnostics();
    assert.equal(diagnostics.abandonedPublicationPasses - abandonedBefore, reason === "explicit stop" ? 0 : 1,
      reason === "explicit stop" ? "ordinary stop withdraws captured activity without abandoning safe viewer progress"
        : "the one security-invalidated running pass is abandoned exactly once");
    if (reason === "explicit stop") assert(diagnostics.completedPublicationPasses > completedBefore, "the preserved pass actually completes during continued input");
    assert(!f.client.getSnapshot().wording.includes("Sarah"));
    assert(!f.client.getSnapshot().announcement.includes("Sarah"));
    if (reason === "subscription replacement") {
      const replacement = f.live.get(sarah.socketId)!;
      const frame = later.find(event => event.socketId === replacement.socketId);
      assert(frame); assert.equal(frame.value.subscriptionId, replacement.subscriptionId);
      assert(!later.some(event => event.socketId === replacement.socketId && event.value.subscriptionId === sarah.subscriptionId));
    }
  });
}

test("R19 room suspension during a yielded calculation clears every eligible viewer and cannot leak through later edits", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  assert(f.start(f.sources[2])); f.clock.advance(40);
  assert.equal(f.manager.getDiagnostics().active, 1);
  const boundary = f.events.length;
  f.manager.invalidateRoom(roomId);
  assert.equal(f.traffic(200), 0, "suspended authority cannot accept ordinary activity");
  const later = f.events.slice(boundary);
  assert(later.length >= 1_000);
  assert(later.every(event => event.value.displayNames.length === 0 && !event.value.canPublish));
  assert.equal(f.manager.getDiagnostics().sources, 0);
  assert.equal(f.client.getSnapshot().wording, ""); assert.equal(f.client.getSnapshot().announcement, "");
});

test("R19 a session expiring after its facts were captured but before viewer delivery cannot be restored by the yielded pass", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  const sarah = f.sources[0], deadline = f.clock.now() + 50;
  sarah.sessionExpiresAt = deadline;
  assert(f.start(f.sources[2])); f.clock.advance(40);
  assert.equal(f.manager.getDiagnostics().active, 1);
  const boundary = f.events.length;
  f.clock.advance(20);
  assert(f.clock.now() > deadline);
  assert(f.traffic(200) > 0);
  const later = f.events.slice(boundary);
  assert(later.length > 0);
  assert(later.every(event => !event.value.displayNames.includes("A Sarah")), "a captured source cannot outlive its real session deadline");
  assert.equal(f.manager.getDiagnostics().sources, 999);
});

test("R19 service shutdown cancels yielded work, pending positive follow-up and every owned timer", t => {
  const f = fixture(); t.after(f.close); f.initialPopulation();
  assert(f.start(f.sources[2])); f.clock.advance(40);
  assert.equal(f.manager.getDiagnostics().active, 1);
  assert(f.start(f.sources[3]));
  assert(f.manager.getDiagnostics().pending > 0);
  const boundary = f.events.length;
  f.manager.stop();
  f.client.dispose(); // The independent receiving controller owns its own expiry timer.
  assert.equal(f.clock.immediates.size, 0); assert.equal(f.clock.timers.size, 0);
  f.clock.advance(60_000); assert.equal(f.clock.turn(), false);
  assert.equal(f.start(f.sources[4]), false);
  assert.equal(f.events.length, boundary, "no stopped callback can restore activity");
  const state = f.manager.getDiagnostics();
  for (const field of ["sources", "accounts", "accountViews", "rooms", "accountIndexes", "roomWorkIndexes", "expiryEntries", "projectionCharacters", "timerCount", "immediateCount", "pending", "active"] as const) assert.equal(state[field], 0, field);
});
