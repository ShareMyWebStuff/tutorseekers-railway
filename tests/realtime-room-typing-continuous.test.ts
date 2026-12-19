import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "61000000-0000-4000-8000-000000000001";
type Source = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };
const input = (source: Source) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });

/** Timers and one event-loop continuation are advanced independently. A new
 * genuine input is admitted between turns; the workload never drains a busy
 * room to manufacture a quiet period in which publication can finally finish. */
class Clock {
  time = 1_000;
  sequence = 0;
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
  drainSetup() { for (let count = 0; this.turn(); count++) assert(count < 100_000); }
  advance(delay: number) {
    const target = this.time + delay;
    for (let count = 0; ; count++) {
      assert(count < 100_000, "owned timers must make progress");
      let next: [number, { at: number; run(): void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= target && (!next || entry[1].at < next[1].at || entry[1].at === next[1].at && entry[0] < next[0])) next = entry;
      if (!next) break;
      this.time = next[1].at; this.timers.delete(next[0]); next[1].run();
    }
    this.time = target;
  }
}

function fixture(size = 1_000) {
  const clock = new Clock(), current = new Set<string>(), live = new Map<string, Source>();
  const latest = new Map<string, { at: number; value: RoomTypingChanged }>();
  const labels = new Map<string, string>();
  let outgoing = 0, sequence = 0;
  let coverageStarted: number | undefined, coverageGrace = 0, maximumExpiredGapMs = 0, minimumRemainingMs = Infinity;
  const expiredBetweenFrames = new Set<string>();
  const add = (userId: string, label: string, room = roomId): Source => {
    const index = sequence++, socketId = `continuous-socket-${index}`; current.add(socketId); labels.set(userId, label);
    const source: Source = { socketId, userId, sessionId: `continuous-session-${index}`,
      roomId: room, subscriptionId: `62000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, fence: "admission-1", canSend: true,
      sessionExpiresAt: 600_000, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => current.has(socketId) };
    live.set(socketId, source); return source;
  };
  const sources = Array.from({ length: size }, (_, index) => add(`continuous-user-${index}`, `Member ${String(index).padStart(4, "0")}`));
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: id => [...live.values()].filter(source => source.roomId === id), isHealthy: () => true,
    emit(socketId, _event, value) {
      assert(isRoomTypingChanged(value));
      const previous = latest.get(socketId), at = clock.now();
      if (coverageStarted !== undefined && at >= coverageStarted + coverageGrace && previous?.value.displayNames.length) {
        minimumRemainingMs = Math.min(minimumRemainingMs, previous.value.validUntil - at);
        if (at > previous.value.validUntil) { expiredBetweenFrames.add(socketId); maximumExpiredGapMs = Math.max(maximumExpiredGapMs, at - previous.value.validUntil); }
      }
      latest.set(socketId, { at, value }); outgoing++;
    } });
  const snapshot = (room = roomId): RoomOccupancySnapshot => {
    const members = [...live.values()].filter(source => source.roomId === room);
    return { members: [...new Set(members.map(source => source.userId))].map(userId => ({ userId, displayName: labels.get(userId)!, roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
      grants: members.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: source.canSend })), blockedPairs: [], expiresAt: null };
  };
  manager.updateRoom(roomId, snapshot(), clock.now()); clock.drainSetup();
  const attempt = (source: Source) => {
    let accepted = false, code: string | undefined;
    manager.start(source.socketId, input(source), (response: RoomTypingAcknowledgement) => { accepted = response.ok; if (!response.ok) code = response.code; });
    return { accepted, code };
  };
  const start = (source: Source) => { assert(attempt(source).accepted, "all controlled edits must fit the unchanged positive admission budget"); };
  const cleanup = () => {
    manager.stop(); const state = manager.getDiagnostics();
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses, "every started pass is completed or abandoned after shutdown");
    for (const name of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes", "projectionCharacters"] as const) assert.equal(state[name], 0, name);
    assert.equal(clock.timers.size, 0); assert.equal(clock.immediates.size, 0);
  };
  const beginCoverage = (grace = 0) => { coverageStarted = clock.now(); coverageGrace = grace; expiredBetweenFrames.clear(); maximumExpiredGapMs = 0; minimumRemainingMs = Infinity; };
  const coverage = () => ({ expiredBetweenFrames: expiredBetweenFrames.size, maximumExpiredGapMs, minimumRemainingMs: Number.isFinite(minimumRemainingMs) ? minimumRemainingMs : null });
  return { clock, sources, current, live, latest, manager, snapshot, start, attempt, add, cleanup, beginCoverage, coverage, outgoing: () => outgoing };
}

type Fixture = ReturnType<typeof fixture>;
function warm(f: Fixture) {
  for (const source of f.sources) f.start(source);
  f.clock.advance(40); f.clock.drainSetup(); f.clock.advance(2_960);
}
function assertProgress(f: Fixture, started: number, viewers: readonly Source[] = f.sources) {
  let starved = 0, neverUpdated = 0;
  for (const viewer of viewers) {
    const frame = f.latest.get(viewer.socketId);
    if (!frame?.value.displayNames.length || frame.value.validUntil <= f.clock.now()) starved++;
    if (!frame || frame.at < started) neverUpdated++;
    assert.equal(new Set(frame?.value.displayNames).size, frame?.value.displayNames.length, "unique fixture labels cannot appear twice");
  }
  assert.equal(starved, 0, "every continuously eligible viewer has unexpired activity during input");
  assert.equal(neverUpdated, 0, "every continuously eligible viewer receives a required update during input");
  for (const index of [0, Math.floor(viewers.length / 2), viewers.length - 1]) {
    const frame = f.latest.get(viewers[index].socketId)!;
    assert(frame.at >= started, `viewer ${index} must make progress without a quiet drain`);
  }
  assert.equal(f.coverage().expiredBetweenFrames, 0);
  return { eligibleViewers: viewers.length, starved, neverUpdated, ...f.coverage() };
}
function sustain(f: Fixture, sources: readonly Source[], duration = 12_000, options: { graceMs?: number; onStep?(step: number): void; allowUnavailable?: boolean } = {}) {
  const started = f.clock.now(), stepMs = 3_000 / sources.length, steps = Math.ceil(duration / stepMs);
  f.beginCoverage(options.graceMs);
  const viewers = [...f.live.values()], seen = new Set<string>();
  let worstStarved = 0, unavailable = 0;
  for (let step = 0; step < steps; step++) {
    options.onStep?.(step);
    const response = f.attempt(sources[step % sources.length]);
    if (!response.accepted) {
      assert(options.allowUnavailable && response.code === "NOT_AVAILABLE", "ordinary input cannot be suppressed by rate or capacity limits");
      unavailable++;
    }
    f.clock.turn(); f.clock.advance(stepMs);
    if (step % Math.ceil(100 / stepMs) !== 0 && step !== steps - 1) continue;
    let starved = 0;
    for (const source of viewers) {
      const frame = f.latest.get(source.socketId);
      if (frame && frame.at >= started && frame.value.displayNames.length) seen.add(source.socketId);
      if (f.clock.now() - started >= (options.graceMs ?? 0) && (!frame?.value.displayNames.length || frame.value.validUntil <= f.clock.now())) starved++;
    }
    worstStarved = Math.max(worstStarved, starved);
  }
  assert.equal(worstStarved, 0, "all eligible viewers retain an authorized unexpired frame during ongoing activity");
  assert.equal(seen.size, viewers.length, "no eligible viewer waits for a final traffic drain");
  assert.equal(f.coverage().expiredBetweenFrames, 0, "an expiry gap between observations cannot be hidden by a later replacement");
  return { elapsedMs: f.clock.now() - started, viewers: viewers.length, freshViewers: seen.size, starved: worstStarved, unavailable, ...f.coverage() };
}

test("R19 sustained staggered 1,000-account activity serves every eligible viewer before input stops", t => {
  const f = fixture(); t.after(f.cleanup);
  for (const source of f.sources) f.start(source);
  f.clock.advance(40); f.clock.drainSetup();
  assert.equal(f.latest.size, 1_000);
  f.clock.advance(2_960); // Each source's next edit is at least three seconds later.
  const started = f.clock.now(), rejectedBefore = f.manager.getDiagnostics().rejected, outgoingBefore = f.outgoing();
  f.beginCoverage();
  const neverServed = new Set(f.sources.map(source => source.socketId));
  let worstStarvedAtCheckpoint = 0;
  for (let step = 0; step < 4_000; step++) {
    f.start(f.sources[step % f.sources.length]);
    f.clock.turn(); // Exactly one scheduler turn; do not drain queued work.
    f.clock.advance(3); // One account edits every 3ms; each account refreshes every 3s.
    if ((step + 1) % 34 === 0 || step === 3_999) {
      let starved = 0;
      for (const source of f.sources) {
        const frame = f.latest.get(source.socketId);
        if (frame && frame.at >= started && frame.value.displayNames.length) neverServed.delete(source.socketId);
        // An unchanged, still-valid authorized frame needs no redundant
        // refresh. Starvation means the viewer lacks usable current activity.
        if (!frame || !frame.value.displayNames.length || frame.value.validUntil <= f.clock.now()) starved++;
      }
      worstStarvedAtCheckpoint = Math.max(worstStarvedAtCheckpoint, starved);
    }
  }
  // These observations happen while a fresh accepted input and queued work are
  // still present. A final settle()/drain() would hide the original starvation.
  const state = f.manager.getDiagnostics();
  t.diagnostic(JSON.stringify({ accounts: 1_000, simulatedMs: f.clock.now() - started, neverServed: neverServed.size,
    worstStarvedAtCheckpoint, rejected: state.rejected - rejectedBefore, outgoingDuringActivity: f.outgoing() - outgoingBefore, processingTurns: state.processingTurns,
    sourceValidations: state.sourceValidations, pending: state.pending, active: state.active, ...f.coverage() }));
  assert.equal(state.sources, 1_000);
  assert.equal(state.rejected - rejectedBefore, 0);
  assert.equal(neverServed.size, 0, "every eligible viewer must receive fresh typing while staggered input continues");
  assert.equal(worstStarvedAtCheckpoint, 0, "eligible viewers must not starve during continuous accepted activity");
  assert.equal(f.coverage().expiredBetweenFrames, 0, "replacements must not conceal brief expiry gaps");
  for (const source of f.sources) {
    const frame = f.latest.get(source.socketId)!.value;
    assert.equal(frame.displayNames.length + frame.additionalCount, 999);
    assert(frame.validUntil > f.clock.now());
  }
});

test("R19 initial publication completes while accepted staggered input continues without a quiet setup drain", t => {
  const f = fixture(); t.after(f.cleanup);
  for (const source of f.sources) f.start(source);
  f.clock.advance(3_000); // Initial work is still yielded, not drained.
  assert.equal(f.manager.getDiagnostics().active, 1);
  t.diagnostic(JSON.stringify({ coldStart: true, ...sustain(f, f.sources, 12_000, { graceMs: 1_000 }) }));
  assert.equal(f.manager.getDiagnostics().sources, 1_000);
});

test("R19 two devices per 1,000 accounts keep every viewer current and count each other account once", t => {
  const f = fixture(); t.after(f.cleanup);
  for (const [index, source] of f.sources.entries()) f.add(source.userId, `Member ${String(index).padStart(4, "0")}`);
  f.manager.updateRoom(roomId, f.snapshot(), f.clock.now()); f.clock.drainSetup();
  const devices = [...f.live.values()];
  for (const source of devices) f.start(source);
  f.clock.advance(40); f.clock.drainSetup(); f.clock.advance(2_960);
  t.diagnostic(JSON.stringify({ devices: 2_000, ...sustain(f, devices) }));
  for (const source of devices) {
    const value = f.latest.get(source.socketId)!.value;
    assert.equal(value.displayNames.length + value.additionalCount, 999);
  }
  assert.equal(f.manager.getDiagnostics().sources, 2_000);
});

test("R19 a continuously busy 1,000-account room does not starve an independent three-account room", t => {
  const f = fixture(); t.after(f.cleanup);
  const smallRoom = "61000000-0000-4000-8000-000000000002";
  const small = Array.from({ length: 3 }, (_, index) => f.add(`small-user-${index}`, `Small ${index}`, smallRoom));
  f.manager.updateRoom(smallRoom, f.snapshot(smallRoom), f.clock.now()); f.clock.drainSetup();
  for (const source of [...f.sources, ...small]) f.start(source);
  f.clock.advance(40); f.clock.drainSetup(); f.clock.advance(2_960);
  t.diagnostic(JSON.stringify({ rooms: 2, ...sustain(f, f.sources, 12_000, { onStep(step) { if (step % 1_000 === 0) for (const source of small) f.start(source); } }) }));
  for (const source of small) assert.equal(f.latest.get(source.socketId)!.value.displayNames.length, 2);
});

test("R19 ongoing 1,000-account activity remains visible across fixed 30-second canonical renewal", t => {
  const f = fixture(); t.after(f.cleanup);
  for (const source of f.sources) f.start(source);
  f.clock.advance(40); f.clock.drainSetup(); f.clock.advance(2_960);
  let renewals = 0;
  const result = sustain(f, f.sources, 36_000, { allowUnavailable: true, onStep() {
    if (!renewals && f.clock.now() >= 30_000) { renewals++; f.manager.updateRoom(roomId, f.snapshot(), 30_000); }
  } });
  assert.equal(renewals, 1);
  assert.equal(f.manager.getDiagnostics().sources, 1_000);
  t.diagnostic(JSON.stringify({ fixedRenewals: renewals, ...result }));
});

test("R19 original deterministic 1,000-account reproduction completes with three one-millisecond turns between each of 3,000 refreshes", t => {
  const f = fixture(); t.after(f.cleanup); warm(f);
  const started = f.clock.now(); f.beginCoverage();
  const before = f.manager.getDiagnostics(), acceptedBefore = before.accepted;
  for (let step = 0; step < 3_000; step++) {
    f.start(f.sources[step % 1_000]);
    for (let turn = 0; turn < 3; turn++) { f.clock.advance(1); f.clock.turn(); }
    const state = f.manager.getDiagnostics();
    assert(state.pending <= 1 && state.active <= 1 && state.roomWorkIndexes <= 1);
    assert.equal(state.startedPublicationPasses, state.completedPublicationPasses + state.abandonedPublicationPasses + state.active);
  }
  assert.equal(f.manager.getDiagnostics().accepted - acceptedBefore, 3_000);
  assert.equal(f.manager.getDiagnostics().accepted, 4_000, "initial starts plus the original refresh count");
  assert.equal(f.manager.getDiagnostics().rejected, 0);
  assert(f.manager.getDiagnostics().completedPublicationPasses > before.completedPublicationPasses, "safe passes complete while ordinary refreshes keep arriving");
  assert.equal(f.manager.getDiagnostics().abandonedPublicationPasses, before.abandonedPublicationPasses, "ordinary refreshes cannot abandon safe running work");
  t.diagnostic(JSON.stringify({ exactOriginalDeterministic: true, accepted: 4_000, simulatedMs: f.clock.now() - started, ...assertProgress(f, started) }));
});

test("R19 deterministic model of the 9.3-second real-timer reproduction serves all viewers during its 3,520 accepted starts and refreshes", t => {
  const f = fixture(); t.after(f.cleanup); warm(f);
  const started = f.clock.now(); f.beginCoverage();
  for (let step = 0; step < 2_520; step++) {
    f.start(f.sources[step % 1_000]);
    f.clock.turn(); f.clock.advance(9_300 / 2_520);
  }
  assert(Math.abs(f.clock.now() - started - 9_300) < 0.001);
  assert.equal(f.manager.getDiagnostics().accepted, 3_520);
  assert.equal(f.manager.getDiagnostics().rejected, 0);
  t.diagnostic(JSON.stringify({ originalRealTimerPattern: true, accepted: 3_520, simulatedMs: f.clock.now() - started, ...assertProgress(f, started) }));
});

for (const seed of [19, 247, 2_026]) {
  test(`R19 deterministic seeded stagger ${seed} admits ordinary input before every continuation, including multiple edits between turns`, t => {
    const f = fixture(); t.after(f.cleanup); warm(f);
    let randomState = seed;
    const random = () => { randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0; return randomState; };
    const ordered = [...f.sources];
    for (let index = ordered.length - 1; index > 0; index--) { const other = random() % (index + 1); [ordered[index], ordered[other]] = [ordered[other], ordered[index]]; }
    const started = f.clock.now(); f.beginCoverage();
    let position = 0, turns = 0, multiple = 0;
    while (position < 4_000) {
      const batch = Math.min(1 + random() % 8, 4_000 - position); if (batch > 1) multiple++;
      for (let edit = 0; edit < batch; edit++) { f.start(ordered[position++ % ordered.length]); f.clock.advance(3); }
      f.clock.turn(); turns++;
      assert(f.manager.getDiagnostics().pending <= 1);
    }
    assert(multiple > 0); assert(turns > 0);
    assert.equal(f.manager.getDiagnostics().rejected, 0);
    t.diagnostic(JSON.stringify({ seed, turns, multipleEditTurns: multiple, ...assertProgress(f, started) }));
  });
}

test("R19 a simultaneous 1,000-source refresh burst is followed by required updates while staggered activity continues", t => {
  const f = fixture(); t.after(f.cleanup); warm(f);
  for (const source of f.sources) f.start(source);
  f.clock.advance(3_000); // Keep the queued burst yielded while the next legitimate cadence arrives.
  const started = f.clock.now();
  const result = sustain(f, f.sources, 9_000);
  t.diagnostic(JSON.stringify({ simultaneousRefreshes: 1_000, ...result, ...assertProgress(f, started) }));
});

test("R19 mixed genuine starts, refreshes and stops keep eligible viewers current while participants join and leave", t => {
  const f = fixture(); t.after(f.cleanup); warm(f);
  const initialViewers = [...f.sources], transient = f.sources.slice(900, 920);
  const started = f.clock.now(); f.beginCoverage(); let stops = 0, starts = 0;
  for (let step = 0; step < 4_000; step++) {
    if (step % 100 === 0) {
      const source = transient[Math.floor(step / 100) % transient.length];
      f.manager.stopSource(source.socketId, input(source)); stops++;
      f.start(source); starts++;
    }
    // Sources used for stops still follow the exact same 3s refresh cadence.
    const source = f.sources[step % f.sources.length];
    if (!transient.includes(source) || f.clock.now() - (source.stamp.acceptedAt ?? -Infinity) >= 2_000) {
      const response = f.attempt(source);
      assert(response.accepted || response.code === "NOT_AVAILABLE", "authority replacement may suppress input only while its new index is unavailable");
    }
    if (step === 1_000) {
      const leaving = f.sources.at(-1)!;
      f.current.delete(leaving.socketId); f.live.delete(leaving.socketId); f.manager.forget(leaving);
      const arriving = f.add("new-continuous-member", "Member newly arrived");
      f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
      // Indexing is deliberately left yielded; admission follows its completion.
      f.sources[f.sources.length - 1] = arriving;
    }
    if (step === 1_050) f.start(f.sources.at(-1)!);
    f.clock.turn(); f.clock.advance(3);
  }
  assert(stops > 0 && starts > 0);
  const viewers = [...initialViewers.slice(0, -1), f.sources.at(-1)!];
  t.diagnostic(JSON.stringify({ starts, stops, participantArrivals: 1, participantDepartures: 1, ...assertProgress(f, started, viewers) }));
});

for (const density of ["sparse", "dense"] as const) {
  test(`R19 ${density} bilateral blocks and non-sharing authorised viewers make progress during sustained activity`, t => {
    const f = fixture(density === "dense" ? 100 : 1_000); t.after(f.cleanup);
    const hidden = new Set(f.sources.filter((_, index) => index % 10 === 0).map(source => source.userId));
    const blockedPairs: [string, string][] = [];
    const blocked = new Map<string, Set<string>>();
    const addBlock = (first: Source, second: Source) => {
      blockedPairs.push([first.userId, second.userId]);
      for (const [a, b] of [[first.userId, second.userId], [second.userId, first.userId]]) { const set = blocked.get(a) ?? new Set<string>(); set.add(b); blocked.set(a, set); }
    };
    for (let index = 0; index < f.sources.length; index++) {
      const neighbours = density === "dense" ? 25 : 1;
      for (let offset = 1; offset <= neighbours; offset++) addBlock(f.sources[index], f.sources[(index + offset) % f.sources.length]);
    }
    const snapshot = f.snapshot();
    f.manager.updateRoom(roomId, { ...snapshot, members: snapshot.members.map(member => ({ ...member, shareRoomTyping: !hidden.has(member.userId) })), blockedPairs }, f.clock.now());
    f.clock.drainSetup();
    const active = f.sources.filter(source => !hidden.has(source.userId));
    for (const source of active) f.start(source);
    f.clock.advance(40); f.clock.drainSetup(); f.clock.advance(2_960);
    t.diagnostic(JSON.stringify({ density, blockPairs: blockedPairs.length, nonSharingViewers: hidden.size, ...sustain(f, active, 9_000) }));
    for (const source of f.sources) {
      const value = f.latest.get(source.socketId)!.value;
      const expected = active.filter(other => other.userId !== source.userId && !blocked.get(source.userId)?.has(other.userId));
      assert.equal(value.displayNames.length + value.additionalCount, expected.length);
      const expectedNames = expected.map(other => `Member ${String(f.sources.indexOf(other)).padStart(4, "0")}`).sort().slice(0, expected.length > 3 ? 2 : 3);
      assert.deepEqual(value.displayNames, expectedNames, "neither hidden nor bilaterally blocked labels may escape");
      assert.equal(value.canPublish, !hidden.has(source.userId));
    }
  });
}
