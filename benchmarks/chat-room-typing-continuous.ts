import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { dirname, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { createRoomTypingManager, RoomTypingSource } from "../realtime/src/messaging/room-typing";
import { createRoomOccupancyManager, type RoomOccupancySource } from "../realtime/src/messaging/room-occupancy";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { TypingTransitionOracle } from "./chat-room-typing-transitions";
import { TimestampedReplay } from "./chat-room-typing-replay";

type Factory = typeof createRoomTypingManager;
const continuousScenarios = ["staggered-continuous-refresh", "sustained-busy-room", "continuous-multiple-rooms", "mixed-start-stop-refresh", "continuous-authority-renewal", "security-invalidation-during-continuous-work",
  "sustained-mixed-activity", "mixed-cross-room-fairness", "mixed-security-invalidation", "original-mixed-reproduction"] as const;
type ContinuousScenario = (typeof continuousScenarios)[number];
type ActivityPattern = "round-robin" | "seeded";
type Workload = { scenario: ContinuousScenario; refreshMs: number; jitterPercent: number; seed: number; authorityRefreshMs: number;
  continuousPercent: number; activityPattern: ActivityPattern };
function random(seed: number) { let state = seed >>> 0; return () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 0x1_0000_0000; }; }
function sourceOrder<T>(values: readonly T[], seed: number, shuffle = seed !== 0) {
  const result = [...values], next = random(seed);
  if (shuffle) for (let index = result.length - 1; index > 0; index--) { const other = Math.floor(next() * (index + 1)); [result[index], result[other]] = [result[other], result[index]]; }
  return result;
}
type DeadlineChange = { at: number; first: number; firstIndex: number; second: number };
type Latest = { at: number; value: RoomTypingChanged };
type ModelInitial = { at: number; epoch: number; rooms: { id: string; sources: Omit<RoomTypingSource, "stamp" | "current">[];
  snapshot: RoomOccupancySnapshot; deadlines: number[]; authorityUntil: number }[]; latest: [string, Latest][] };
type ModelEvents = {
  activity: { roomId: string; index: number; active: boolean; deadline: number };
  authority: { roomId: string; snapshot: RoomOccupancySnapshot | null; observedAt: number; until: number };
  control: { roomId: string; action: "consent" | "block"; enabled: boolean; snapshot: RoomOccupancySnapshot; observedAt: number; until: number };
  observation: { checkpoint: boolean };
  frame: { socketId: string; value: RoomTypingChanged };
};
type Room = { id: string; sources: RoomTypingSource[]; occupancySources: RoomOccupancySource[]; snapshot: RoomOccupancySnapshot;
  deadlines: number[]; changes: DeadlineChange[]; authorityUntil: number; authorityObservedAt: number; snapshotsDuringActivity: number;
  requiredDeliveries: number; deliveryLatencies: number[]; outgoing: number; fresh: Set<string>; starved: Set<string>;
  inputOperations: number; maximumInputGapMs: number; lastInputAt?: number };
const percentile = (values: number[], fraction: number) => values.length
  ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;

/** Real native callbacks and epoch time. Callback labels distinguish slow input,
 * timers and manager continuations without assigning an unmeasured cause. */
class Clock {
  readonly timers = new Set<ReturnType<typeof setTimeout>>();
  readonly immediates = new Set<ReturnType<typeof setImmediate>>();
  maximumSynchronousMs = 0;
  readonly peaks: Record<string, number> = {};
  now = Date.now;
  measure(kind: string, run: () => void) {
    const started = performance.now();
    try { run(); } finally {
      const elapsed = performance.now() - started;
      this.maximumSynchronousMs = Math.max(this.maximumSynchronousMs, elapsed);
      this.peaks[kind] = Math.max(this.peaks[kind] ?? 0, elapsed);
    }
  }
  setTimeout = (run: () => void, milliseconds: number) => {
    const handle = setTimeout(() => { this.timers.delete(handle); this.measure("timer", run); }, milliseconds);
    this.timers.add(handle); return handle;
  };
  clearTimeout = (handle: number | ReturnType<typeof setTimeout>) => { clearTimeout(handle); this.timers.delete(handle as ReturnType<typeof setTimeout>); };
  setImmediate = (run: () => void) => {
    const handle = setImmediate(() => { this.immediates.delete(handle); this.measure("typingImmediate", run); });
    this.immediates.add(handle); return handle;
  };
  clearImmediate = (handle: number | ReturnType<typeof setImmediate>) => { clearImmediate(handle as ReturnType<typeof setImmediate>); this.immediates.delete(handle as ReturnType<typeof setImmediate>); };
}
function expectedUntil(change: DeadlineChange, viewerIndex: number) { return change.firstIndex === viewerIndex ? change.second : change.first; }
function firstRequirement(room: Room, viewerIndex: number, afterUntil: number) {
  // Accepted continuous edits extend exact distinct-account deadlines. A scalar
  // shared timeline avoids per-viewer input work and retaining frame histories.
  let lower = 0, upper = room.changes.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (expectedUntil(room.changes[middle], viewerIndex) > afterUntil) upper = middle; else lower = middle + 1;
  }
  return room.changes[lower];
}
function recordDeadline(room: Room, at: number) {
  let first = Infinity, second = Infinity, firstIndex = -1;
  for (let index = 0; index < room.deadlines.length; index++) {
    const deadline = Math.min(room.deadlines[index], room.authorityUntil);
    if (deadline < first) { second = first; first = deadline; firstIndex = index; }
    else if (deadline < second) second = deadline;
  }
  const previous = room.changes.at(-1);
  if (!previous || previous.first !== first || previous.second !== second || previous.firstIndex !== firstIndex) room.changes.push({ at, first, second, firstIndex });
}

async function measure(factory: Factory, size: number, seconds: number, workload: Workload) {
  const originalMixed = workload.scenario === "original-mixed-reproduction";
  const distributedMixed = ["sustained-mixed-activity", "mixed-cross-room-fairness", "mixed-security-invalidation"].includes(workload.scenario);
  const crossRoom = workload.scenario === "continuous-multiple-rooms" || workload.scenario === "mixed-cross-room-fairness";
  const securityControls = workload.scenario === "security-invalidation-during-continuous-work" || workload.scenario === "mixed-security-invalidation";
  const transitions = distributedMixed || originalMixed || workload.scenario === "mixed-start-stop-refresh" || securityControls;
  const clock = new Clock(), latest = new Map<string, Latest>(), initialDeadlines = new Map<string, number>();
  const live = new Map<string, RoomTypingSource>(), locations = new Map<string, { room: Room; index: number }>();
  const rooms: Room[] = [], sources: RoomTypingSource[] = [];
  const active = new Map<string, boolean>();
  let transitionOracle: TypingTransitionOracle | undefined;
  let collector: TimestampedReplay<ModelInitial, ModelEvents> | undefined;
  let collectorSetup: { elapsedMs: number; cpuUserMs: number; cpuSystemMs: number; heapBeforeBytes: number; heapAfterBytes: number;
    rssBeforeBytes: number; rssAfterBytes: number } | null = null;
  let outgoing = 0, measuring = false, measuredStarted = 0, maximumExpiredGapMs = 0, minimumRemainingValidityMs = Infinity, maximumUpdateIntervalMs = 0;
  let invalidOutboundFrames = 0;
  let observerFailures = 0;
  let firstObserverError: { name: string; message: string } | null = null;
  const authorityRenewals: { roomSize: number; elapsedMs: number; observedAt: number }[] = [];
  for (const [roomIndex, count] of [size, ...(crossRoom ? [10, 25, 40, 50] : [])].entries()) {
    const id = `71000000-0000-4000-8000-${String(roomIndex + 1).padStart(12, "0")}`;
    const room: Room = { id, sources: [], occupancySources: [], snapshot: { members: [], grants: [], blockedPairs: [], expiresAt: null },
      deadlines: [], changes: [], authorityUntil: 0, authorityObservedAt: 0, snapshotsDuringActivity: 0, requiredDeliveries: 0,
      deliveryLatencies: [], outgoing: 0, fresh: new Set(), starved: new Set(), inputOperations: 0, maximumInputGapMs: 0 };
    for (let index = 0; index < count; index++) {
      const socketId = `continuous-native-socket-${roomIndex}-${index}`;
      const source: RoomTypingSource = { socketId, userId: `continuous-native-user-${roomIndex}-${index}`, sessionId: `continuous-native-session-${roomIndex}-${index}`,
        roomId: id, subscriptionId: `72000000-0000-4000-8000-${String(sources.length + 1).padStart(12, "0")}`, fence: "admission-1", canSend: true,
        sessionExpiresAt: clock.now() + Math.max(120_000, seconds * 1_000 + 90_000), expiresAt: null, stamp: { revision: BigInt(0) }, current: () => live.get(socketId) === source };
      live.set(socketId, source); active.set(socketId, true); sources.push(source); room.sources.push(source); locations.set(socketId, { room, index });
      room.occupancySources.push({ ...source, role: "parent_guardian", visible: true, noGrace: true, stamp: { revision: BigInt(0), fingerprint: "" } });
    }
    room.snapshot = {
      members: room.sources.map((source, index) => ({ userId: source.userId, displayName: `Member ${String(index).padStart(4, "0")}`, roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
      grants: room.sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })), blockedPairs: [], expiresAt: null,
    };
    rooms.push(room);
  }
  // Spread each room's sources across its whole normal refresh cycle. A flat
  // room-by-room traversal would give the busy room an artificial quiet slice
  // while all smaller rooms submit their inputs together.
  const phasedSources = workload.scenario === "mixed-cross-room-fairness" && workload.activityPattern === "round-robin"
    ? [...sources].sort((first, second) => {
      const a = locations.get(first.socketId)!, b = locations.get(second.socketId)!;
      return a.index / a.room.sources.length - b.index / b.room.sources.length || a.room.id.localeCompare(b.room.id);
    }) : sources;
  const manager = factory({ clock, source: id => live.get(id), sources: id => rooms.find(room => room.id === id)?.sources ?? [], isHealthy: () => true,
    emit(socketId, _event, value) {
      try {
      const at = performance.now(), time = clock.now(), previous = latest.get(socketId), location = locations.get(socketId)!;
      const source = location.room.sources[location.index];
      if (!isRoomTypingChanged(value) || value.roomId !== source.roomId || value.subscriptionId !== source.subscriptionId) invalidOutboundFrames++;
      if (measuring && collector) collector.record("frame", { socketId, value }, { at, epoch: time });
      if (measuring && !transitions && previous?.value.displayNames.length) {
        const remaining = previous.value.validUntil - time;
        minimumRemainingValidityMs = Math.min(minimumRemainingValidityMs, remaining);
        maximumUpdateIntervalMs = Math.max(maximumUpdateIntervalMs, at - previous.at);
        if (remaining < 0) { location.room.starved.add(socketId); maximumExpiredGapMs = Math.max(maximumExpiredGapMs, -remaining); }
        const required = firstRequirement(location.room, location.index, previous.value.validUntil);
        if (required && value.displayNames.length && value.validUntil >= expectedUntil(required, location.index)) {
          location.room.requiredDeliveries++; location.room.deliveryLatencies.push(Math.max(0, at - required.at));
        }
      }
      latest.set(socketId, { at, value }); outgoing++;
      if (measuring) { location.room.outgoing++; if (value.displayNames.length) location.room.fresh.add(socketId); }
      } catch (error) {
        observerFailures++;
        firstObserverError ??= { name: error instanceof Error ? error.name : typeof error,
          message: (error instanceof Error ? error.message : "Non-Error observer failure").replace(/[a-z]+:\/\/\S+/gi, "[url]")
            .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "[id]").slice(0, 240) };
      }
    } });
  const occupancy = createRoomOccupancyManager({ clock, isHealthy: () => true,
    sources: id => rooms.find(room => room.id === id)?.occupancySources ?? [],
    lookup: async id => rooms.find(room => room.id === id)?.snapshot ?? null,
    emit() { /* The authority owner publishes occupancy independently. */ },
    onSnapshot(id, snapshot, observedAt) {
      const room = rooms.find(room => room.id === id)!; room.authorityUntil = observedAt + 45_000; room.authorityObservedAt = observedAt;
      if (measuring) { room.snapshotsDuringActivity++; authorityRenewals.push({ roomSize: room.sources.length, elapsedMs: performance.now() - measuredStarted, observedAt }); }
      if (measuring && collector) collector.record("authority", { roomId: id, snapshot, observedAt, until: room.authorityUntil }, { at: performance.now(), epoch: clock.now() });
      clock.measure("authoritySnapshot", () => manager.updateRoom(id, snapshot, observedAt));
    } });
  let inputTimer: ReturnType<typeof setTimeout> | undefined, sampleTimer: ReturnType<typeof setInterval> | undefined, checkpointTimer: ReturnType<typeof setTimeout> | undefined,
    authorityRefreshTimer: ReturnType<typeof setInterval> | undefined, initialInputTimer: ReturnType<typeof setTimeout> | undefined;
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  const input = (source: RoomTypingSource) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });
  const ready = async () => {
    const until = performance.now() + 5_000;
    for (;;) {
      const state = manager.getDiagnostics(), authority = occupancy.getDiagnostics();
      if (!state.active && !state.pending && !clock.immediates.size && !authority.active && !authority.pending) return;
      assert(performance.now() < until, "Fixture publication failed to settle."); await delay(1);
    }
  };
  try {
    for (const room of rooms) occupancy.refresh(room.id);
    await ready();
    if (originalMixed) {
      // Stopping the occupancy owner correctly withdraws its snapshot. This
      // separate original-pattern fixture supplies its fixed, still-valid
      // canonical authority again; the steady matrix uses real owner renewal.
      const fixed = rooms.map(room => ({ room, observedAt: room.authorityObservedAt, until: room.authorityUntil }));
      occupancy.stop();
      for (const { room, observedAt, until } of fixed) { room.authorityObservedAt = observedAt; room.authorityUntil = until;
        manager.updateRoom(room.id, room.snapshot, observedAt); }
      await ready();
    }
    let initialAccepted = 0;
    const initialAcceptedSources = new Set<string>(), initialRejectedCodes: Record<string, number> = {}, initialStarted = performance.now();
    const initialStart = (source: RoomTypingSource) => manager.start(source.socketId, input(source), (ack: RoomTypingAcknowledgement) => {
      if (ack.ok) { initialAccepted++; initialAcceptedSources.add(source.socketId); }
      else initialRejectedCodes[ack.code] = (initialRejectedCodes[ack.code] ?? 0) + 1;
    });
    if (originalMixed) {
      for (const source of sources) initialStart(source);
      await ready(); await delay(2_960);
    } else {
      // Sustained scenarios start with legitimate per-source phases rather
      // than aging simultaneous starts by3s plus another3s spread. Two native
      // setup cycles also allow a truthful indexing denial to recover at the
      // next ordinary cadence. No source lease or target is extended.
      const ordered = sourceOrder(phasedSources, workload.seed, distributedMixed ? workload.activityPattern === "seeded" : workload.seed !== 0), interval = workload.refreshMs / sources.length;
      await new Promise<void>(resolve => {
        let slot = 0;
        const begin = () => {
          let batch = 0;
          while (slot < ordered.length * 2 && batch < 32 && performance.now() >= initialStarted + slot * interval) { initialStart(ordered[slot++ % ordered.length]); batch++; }
          if (slot === ordered.length * 2) { initialInputTimer = undefined; resolve(); }
          else initialInputTimer = setTimeout(begin, Math.max(1, initialStarted + slot * interval - performance.now()));
        };
        begin();
      });
    }
    assert.equal(initialAcceptedSources.size, sources.length); await ready(); assert.equal(latest.size, sources.length);
    assert.equal(manager.getDiagnostics().sources, sources.length, "Every controlled source must be actively typing before the live window.");
    const initialPublicationMs = performance.now() - initialStarted;
    for (const source of sources) {
      const { room, index } = locations.get(source.socketId)!;
      assert.equal(latest.get(source.socketId)!.value.displayNames.length + latest.get(source.socketId)!.value.additionalCount, room.sources.length - 1);
      room.deadlines[index] = Math.min((source.stamp.acceptedAt ?? clock.now()) + 8_000, room.authorityUntil, source.sessionExpiresAt);
      initialDeadlines.set(source.socketId, latest.get(source.socketId)!.value.validUntil);
    }
    global.gc?.();
    if (transitions) {
      const setupStarted = performance.now(), setupCpu = process.cpuUsage(), setupMemory = process.memoryUsage();
      const initial: ModelInitial = { at: performance.now(), epoch: clock.now(), rooms: rooms.map(room => ({ id: room.id, snapshot: room.snapshot,
        deadlines: [...room.deadlines], authorityUntil: room.authorityUntil, sources: room.sources.map(source => ({ socketId: source.socketId,
          userId: source.userId, sessionId: source.sessionId, roomId: source.roomId, subscriptionId: source.subscriptionId, fence: source.fence,
          canSend: source.canSend, sessionExpiresAt: source.sessionExpiresAt, expiresAt: source.expiresAt })) })), latest: [...latest] };
      collector = new TimestampedReplay({ initial, maximumRecords: Math.min(2_000_000, Math.ceil(seconds * sources.length * 100 + seconds * 1_000 + sources.length * 4)),
        snapshotters: { frame: data => Object.freeze({ socketId: data.socketId,
          value: Object.freeze({ ...data.value, displayNames: Object.freeze([...data.value.displayNames]) }) }) } });
      const setupUsed = process.cpuUsage(setupCpu), setupAfter = process.memoryUsage();
      collectorSetup = { elapsedMs: performance.now() - setupStarted, cpuUserMs: setupUsed.user / 1_000, cpuSystemMs: setupUsed.system / 1_000,
        heapBeforeBytes: setupMemory.heapUsed, heapAfterBytes: setupAfter.heapUsed, rssBeforeBytes: setupMemory.rss, rssAfterBytes: setupAfter.rss };
    }
    const before = manager.getDiagnostics(), authorityBefore = occupancy.getDiagnostics(), heapBefore = process.memoryUsage().heapUsed, outgoingBefore = outgoing;
    let lastAuthorityIndexRejections: number | undefined = before.authorityIndexRejections;
    const denialProvenance: { elapsedMs: number; roomSize: number; sourceIndex: number; code: string; snapshotAgeMs: number;
      snapshotRemainingMs: number; canonicalFixtureEligible: boolean; counterBefore: number | null; counterAfter: number | null;
      sourceSessionRemainingMs: number; sourceAccessRemainingMs: number | null; grantSessionRemainingMs: number | null; snapshotExpiryRemainingMs: number | null;
      authorityIndexRejectionsDelta: number | null; provenAuthorityIndexRejection: boolean }[] = [];
    clock.maximumSynchronousMs = 0; for (const key of Object.keys(clock.peaks)) delete clock.peaks[key];
    const started = performance.now(), cpuStart = process.cpuUsage(), duration = seconds * 1_000; measuredStarted = started;
    let attempted = 0, accepted = 0, rejected = 0, maximumStarved = 0, observations = 0, maximumInputLagMs = 0;
    let stopTransitions = 0, freshStarts = 0, suppressedByConsent = 0, securityMutations = 0, explicitAuthorityRefreshes = 0, deferredAuthorityRefreshes = 0;
    let consentMutations = 0, blockMutations = 0;
    let steadyAcceptedAt: number | null = null, firstSecurityAt: number | null = null;
    const structuralControls: { elapsedMs: number; kind: string; roomSize: number }[] = [];
    const inputOrder = sourceOrder(phasedSources, workload.seed, originalMixed ? false : distributedMixed ? workload.activityPattern === "seeded" : workload.seed !== 0), nextRandom = random(workload.seed || 1), actualInputIntervals: number[] = [];
    const alternating = new Map<string, number>();
    if (distributedMixed) {
      const room = rooms[0], count = Math.round(room.sources.length * (100 - workload.continuousPercent) / 100); let rank = 0;
      for (let index = 0; index < room.sources.length; index++) if (Math.floor(index * count / room.sources.length) !== Math.floor((index - 1) * count / room.sources.length)) alternating.set(room.sources[index].socketId, rank++);
      assert.equal(alternating.size, count);
    }
    let lastInputAt: number | undefined, nextDue = started;
    let maximumInputBatch = 0, maximumDriverCallbackMs = 0, maximumInitialSourceRefreshMs = 0, maximumSteadySourceRefreshMs = 0, minimumSteadySourceRefreshMs = Infinity;
    let maximumRawAcceptedSourceIntervalMs = 0;
    const recordRoomInput = (room: Room, at: number) => {
      room.maximumInputGapMs = Math.max(room.maximumInputGapMs, at - (room.lastInputAt ?? started));
      room.lastInputAt = at; room.inputOperations++;
    };
    const lastMeasuredInput = new Map<string, number>(), rejectedCodes: Record<string, number> = {};
    const interval = workload.refreshMs / sources.length;
    const observe = () => {
      if (collector) { observations++; collector.record("observation", { checkpoint: false }, { at: performance.now(), epoch: clock.now() }); return; }
      let starved = 0; const time = clock.now(); observations++;
      for (const source of sources) {
        const frame = latest.get(source.socketId), room = locations.get(source.socketId)!.room;
        if (frame?.value.displayNames.length) minimumRemainingValidityMs = Math.min(minimumRemainingValidityMs, frame.value.validUntil - time);
        if (!frame?.value.displayNames.length || frame.value.validUntil <= time) {
          starved++; room.starved.add(source.socketId); if (frame) maximumExpiredGapMs = Math.max(maximumExpiredGapMs, time - frame.value.validUntil);
        }
      }
      maximumStarved = Math.max(maximumStarved, starved);
    };
    const coverage = (includePercentiles: boolean, at = performance.now()) => {
      if (transitions) { assert(transitionOracle, "Strict offline model must complete before results qualify."); return transitionOracle.metrics(includePercentiles, at); }
      let maximumRequiredRenewalDelayMs = 0, eligibleViewersRequiringUpdates = 0, distinctRequiredViewersServed = 0, overdueRequiredViewers = 0, pendingRequiredViewers = 0;
      for (const source of sources) {
        const { room, index } = locations.get(source.socketId)!, frame = latest.get(source.socketId)!;
        const first = firstRequirement(room, index, initialDeadlines.get(source.socketId)!);
        if (first) { eligibleViewersRequiringUpdates++; if (frame.value.validUntil >= expectedUntil(first, index)) distinctRequiredViewersServed++; }
        const pending = firstRequirement(room, index, frame.value.validUntil);
        if (pending) { pendingRequiredViewers++; const age = Math.max(0, at - pending.at); maximumRequiredRenewalDelayMs = Math.max(maximumRequiredRenewalDelayMs, age); if (age > 1_000) overdueRequiredViewers++; }
      }
      const delivered = rooms.flatMap(room => room.deliveryLatencies);
      for (const latency of delivered) maximumRequiredRenewalDelayMs = Math.max(maximumRequiredRenewalDelayMs, latency);
      return { eligibleViewersRequiringUpdates, distinctRequiredViewersServed, overdueRequiredViewers, pendingRequiredViewers, maximumRequiredRenewalDelayMs,
        requiredDeliveries: delivered.length, medianRequiredDeliveryLatencyMs: includePercentiles ? percentile(delivered, 0.5) : null,
        p95RequiredDeliveryLatencyMs: includePercentiles ? percentile(delivered, 0.95) : null, p99RequiredDeliveryLatencyMs: includePercentiles ? percentile(delivered, 0.99) : null };
    };
    let running = true; let at9300ms: Record<string, unknown> | null = null;
    measuring = true; histogram.enable(); observe();
    const applySecurityDecision = (sharing: boolean, at: number) => {
      const room = rooms[0], source = room.sources[0];
      room.snapshot = { ...room.snapshot, members: room.snapshot.members.map(member => member.userId === source.userId ? { ...member, shareRoomTyping: sharing } : member) };
      if (!sharing) { active.set(source.socketId, false); room.deadlines[0] = Infinity; }
      room.authorityObservedAt = clock.now(); room.authorityUntil = room.authorityObservedAt + 45_000;
      collector!.record("control", { roomId: room.id, action: "consent", enabled: sharing, snapshot: room.snapshot,
        observedAt: room.authorityObservedAt, until: room.authorityUntil }, { at: performance.now(), epoch: clock.now() });
      clock.measure("securitySnapshot", () => manager.updateRoom(room.id, room.snapshot, room.authorityObservedAt));
      occupancy.refresh(room.id, true);
      securityMutations++; consentMutations++; structuralControls.push({ elapsedMs: at - started, kind: sharing ? "consent-restored-requires-fresh-input" : "consent-withdrawn", roomSize: room.sources.length });
      if (!sharing) firstSecurityAt = at;
    };
    const applyBlockDecision = (blocked: boolean, at: number) => {
      const room = rooms[0], first = room.sources[1], second = room.sources[2];
      room.snapshot = { ...room.snapshot, blockedPairs: blocked ? [[first.userId, second.userId]] : [] };
      room.authorityObservedAt = clock.now(); room.authorityUntil = room.authorityObservedAt + 45_000;
      collector!.record("control", { roomId: room.id, action: "block", enabled: blocked, snapshot: room.snapshot,
        observedAt: room.authorityObservedAt, until: room.authorityUntil }, { at: performance.now(), epoch: clock.now() });
      clock.measure("blockSnapshot", () => manager.updateRoom(room.id, room.snapshot, room.authorityObservedAt));
      occupancy.refresh(room.id, true); securityMutations++; blockMutations++;
      structuralControls.push({ elapsedMs: at - started, kind: blocked ? "bilateral-block-created" : "bilateral-block-removed", roomSize: room.sources.length });
    };
    const tick = () => {
      if (!running) return;
      const callbackStarted = performance.now(); let batch = 0;
      // Late native timers use bounded rolling-deadline batches. Actual input
      // batching, per-source cadence and lag are retained rather than hidden.
      while (running && batch < 32 && performance.now() >= nextDue && performance.now() < started + duration) {
        const at = performance.now(), due = nextDue;
        maximumInputLagMs = Math.max(maximumInputLagMs, at - due);
        const source = inputOrder[attempted % sources.length], prior = source.stamp.acceptedAt, previousMeasured = lastMeasuredInput.get(source.socketId), cycle = Math.floor(attempted / sources.length);
        attempted++; batch++;
        if (lastInputAt !== undefined) actualInputIntervals.push(at - lastInputAt); lastInputAt = at;
        nextDue = workload.jitterPercent ? nextDue + interval * (1 + (nextRandom() * 2 - 1) * workload.jitterPercent / 100) : started + attempted * interval;
        if (securityControls) {
          if (consentMutations === 0 && steadyAcceptedAt !== null && at - started >= workload.refreshMs) applySecurityDecision(false, at);
          // Different source phases avoid rejecting the same legitimate actor
          // at two successive3s slots solely because both controls align.
          if (consentMutations === 1 && firstSecurityAt !== null && at - firstSecurityAt >= workload.refreshMs + workload.authorityRefreshMs) applySecurityDecision(true, at);
          if (workload.scenario === "mixed-security-invalidation" && firstSecurityAt !== null) {
            if (blockMutations === 0 && at - firstSecurityAt >= workload.refreshMs / 2 + workload.authorityRefreshMs) applyBlockDecision(true, at);
            if (blockMutations === 1 && at - firstSecurityAt >= workload.refreshMs * 2 + workload.authorityRefreshMs * 2) applyBlockDecision(false, at);
          }
        }
        const { room, index } = locations.get(source.socketId)!;
        const sharing = room.snapshot.members[index].shareRoomTyping === true;
        if (!sharing) { suppressedByConsent++; continue; }
        const exactShouldStop = originalMixed && (attempted - 1) % 2 === 0 && Math.floor((attempted - 1) / 2) % 2 === Math.floor((attempted - 1) / 1_000) % 2;
        const alternatingRank = alternating.get(source.socketId);
        const distributedShouldStop = distributedMixed && alternatingRank !== undefined && alternatingRank % 2 === cycle % 2;
        if (exactShouldStop || distributedShouldStop || workload.scenario === "mixed-start-stop-refresh" && index >= room.sources.length - Math.max(1, Math.floor(room.sources.length / 50)) && cycle % 2 === 0) {
          if (active.get(source.socketId)) {
            recordRoomInput(room, at);
            active.set(source.socketId, false); room.deadlines[index] = Infinity;
            collector!.record("activity", { roomId: room.id, index, active: false, deadline: Infinity }, { at: performance.now(), epoch: clock.now() });
            clock.measure("stop", () => manager.stopSource(source.socketId, input(source))); stopTransitions++;
            structuralControls.push({ elapsedMs: at - started, kind: "explicit-stop", roomSize: room.sources.length });
          }
          continue;
        }
        recordRoomInput(room, at);
        clock.measure("input", () => manager.start(source.socketId, input(source), (ack: RoomTypingAcknowledgement) => {
          if (ack.ok) {
            accepted++; const wasActive = active.get(source.socketId) === true;
            if (prior !== undefined) maximumRawAcceptedSourceIntervalMs = Math.max(maximumRawAcceptedSourceIntervalMs, source.stamp.acceptedAt! - prior);
            active.set(source.socketId, true); if (!wasActive) freshStarts++;
            room.deadlines[index] = Math.min(source.stamp.acceptedAt! + 8_000, room.authorityUntil, source.sessionExpiresAt);
            if (collector) collector.record("activity", { roomId: room.id, index, active: true, deadline: room.deadlines[index] }, { at: performance.now(), epoch: clock.now() }); else recordDeadline(room, at);
            if (previousMeasured === undefined && wasActive) maximumInitialSourceRefreshMs = Math.max(maximumInitialSourceRefreshMs, clock.now() - (prior ?? clock.now()));
            else if (previousMeasured !== undefined && wasActive) { maximumSteadySourceRefreshMs = Math.max(maximumSteadySourceRefreshMs, at - previousMeasured); minimumSteadySourceRefreshMs = Math.min(minimumSteadySourceRefreshMs, at - previousMeasured); }
            lastMeasuredInput.set(source.socketId, at);
            if (steadyAcceptedAt === null && lastMeasuredInput.size === sources.length) steadyAcceptedAt = performance.now();
          } else {
            rejected++; rejectedCodes[ack.code] = (rejectedCodes[ack.code] ?? 0) + 1;
            const { room, index } = locations.get(source.socketId)!, time = clock.now();
            const grant = room.snapshot.grants.find(value => value.userId === source.userId && value.sessionId === source.sessionId && value.fence === source.fence);
            const member = room.snapshot.members.find(value => value.userId === source.userId);
            const canonicalFixtureEligible = source.current() && live.get(source.socketId) === source && source.canSend
              && source.sessionExpiresAt > time && (source.expiresAt === null || source.expiresAt > time) && room.authorityUntil > time
              && !!grant && grant.canSend === true && grant.sessionExpiresAt > time && !!member?.shareRoomPresence && !!member.shareRoomTyping
              && (room.snapshot.expiresAt === null || room.snapshot.expiresAt > time);
            // Only this fixture calls start. Accepted calls cannot increment the
            // branch-specific diagnostic, so read it only on a denial rather
            // than scanning diagnostic view state on every accepted input.
            const counterAfter: number | undefined = ack.code === "NOT_AVAILABLE" ? manager.getDiagnostics().authorityIndexRejections : lastAuthorityIndexRejections;
            const delta = counterAfter === undefined || lastAuthorityIndexRejections === undefined ? null : counterAfter - lastAuthorityIndexRejections;
            denialProvenance.push({ elapsedMs: performance.now() - started, roomSize: room.sources.length, sourceIndex: index, code: ack.code,
              snapshotAgeMs: time - room.authorityObservedAt, snapshotRemainingMs: room.authorityUntil - time, canonicalFixtureEligible,
              sourceSessionRemainingMs: source.sessionExpiresAt - time, sourceAccessRemainingMs: source.expiresAt === null ? null : source.expiresAt - time,
              grantSessionRemainingMs: grant ? grant.sessionExpiresAt - time : null, snapshotExpiryRemainingMs: room.snapshot.expiresAt === null ? null : room.snapshot.expiresAt - time,
              counterBefore: lastAuthorityIndexRejections ?? null, counterAfter: counterAfter ?? null, authorityIndexRejectionsDelta: delta,
              provenAuthorityIndexRejection: ack.code === "NOT_AVAILABLE" && delta === 1 && canonicalFixtureEligible });
            lastAuthorityIndexRejections = counterAfter;
          }
        }));
      }
      maximumInputBatch = Math.max(maximumInputBatch, batch); maximumDriverCallbackMs = Math.max(maximumDriverCallbackMs, performance.now() - callbackStarted);
      inputTimer = setTimeout(tick, Math.max(1, nextDue - performance.now()));
    };
    tick(); sampleTimer = setInterval(() => clock.measure("observation", observe), 50);
    if (workload.scenario === "continuous-authority-renewal") authorityRefreshTimer = setInterval(() => clock.measure("equivalentAuthorityRequest", () => {
      if (lastMeasuredInput.size !== sources.length) { deferredAuthorityRefreshes++; return; }
      for (const room of rooms) occupancy.refresh(room.id, true); explicitAuthorityRefreshes++;
    }), workload.authorityRefreshMs);
    if (seconds >= 10) checkpointTimer = setTimeout(() => {
      observe(); if (collector) collector.record("observation", { checkpoint: true }, { at: performance.now(), epoch: clock.now() });
      at9300ms = { elapsedMs: performance.now() - started, attempted, accepted, rejected, freshEligibleViewers: rooms.reduce((sum, room) => sum + room.fresh.size, 0),
        starvedEligibleViewers: rooms.reduce((sum, room) => sum + room.starved.size, 0), maximumExpiredGapMs,
        ...(transitions ? { modelMetricsDeferred: true } : coverage(false)), diagnostics: manager.getDiagnostics() };
    }, 9_300);
    await delay(duration);
    // Live evidence is captured before input stops. Post-settle evidence below
    // can never qualify a viewer that starved while input was still arriving.
    observe(); const observedBeforeTrafficStopped = running, capturedAt = performance.now(), capturedEpoch = clock.now(), elapsedMs = capturedAt - started;
    collector?.seal({ at: capturedAt, epoch: capturedEpoch });
    const cpu = process.cpuUsage(cpuStart), memory = process.memoryUsage(); running = false; measuring = false;
    if (inputTimer !== undefined) clearTimeout(inputTimer); if (sampleTimer !== undefined) clearInterval(sampleTimer); if (checkpointTimer !== undefined) clearTimeout(checkpointTimer);
    if (authorityRefreshTimer !== undefined) clearInterval(authorityRefreshTimer);
    inputTimer = sampleTimer = checkpointTimer = authorityRefreshTimer = undefined; histogram.disable();
    const current = manager.getDiagnostics(), authorityCurrent = occupancy.getDiagnostics(), outgoingDuringActivity = outgoing - outgoingBefore;
    const maximumSynchronousMs = clock.maximumSynchronousMs, callbackPeaksMs = { ...clock.peaks };
    const roomMetrics = rooms.map(room => ({ size: room.sources.length, eligibleViewers: room.sources.length, freshEligibleViewers: room.fresh.size,
      starvedEligibleViewers: room.starved.size, requiredDeliveries: room.requiredDeliveries, medianRequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.5),
      p95RequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.95), p99RequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.99),
      maximumRequiredDeliveryLatencyMs: room.deliveryLatencies.reduce((maximum, latency) => Math.max(maximum, latency), 0), outgoingEvents: room.outgoing,
      authoritySnapshotsDuringActivity: room.snapshotsDuringActivity, scalarOracleChanges: room.changes.length,
      inputOperations: room.inputOperations, maximumInputGapMs: Math.max(room.maximumInputGapMs, capturedAt - (room.lastInputAt ?? started)) }));
    let retainedProjectionBytes = 0;
    for (const source of sources) for (const key of ["projection", "fingerprint"] as const) retainedProjectionBytes += Buffer.byteLength(source.stamp[key] ?? "");
    const finishNative = async () => {
      const settleStarted = performance.now(); await ready();
      const postSettle = { elapsedMs: performance.now() - settleStarted, pending: manager.getDiagnostics().pending, active: manager.getDiagnostics().active,
        freshEligibleViewers: sources.filter(source => { const value = latest.get(source.socketId)?.value; return !!value?.displayNames.length && value.validUntil > clock.now(); }).length,
        maximumSynchronousMs: clock.maximumSynchronousMs };
      occupancy.stop(); manager.stop();
      return { postSettle, stopped: manager.getDiagnostics(), authorityStopped: occupancy.getDiagnostics() };
    };
    // Native quiet settling and resource cleanup precede all expected-model
    // work. Only sealed pre-cutoff records can qualify continuous delivery.
    const nativeFinished = collector ? await finishNative() : undefined;
    let collectorMetrics = collector ? { ...collector.diagnostics } : null;
    let modelReplay: { status: string; elapsedMs: number; cpuUserMs: number; cpuSystemMs: number; heapBeforeBytes: number;
      heapAfterBytes: number; rssBeforeBytes: number; rssAfterBytes: number; replayedRecords: number } | null = null;
    if (collector) {
      const modelStarted = performance.now(), modelCpu = process.cpuUsage(), modelMemory = process.memoryUsage();
      let replayedRecords = 0, modelStatus = "PASS";
      try {
        const initial = collector.initial, modelRooms = initial.rooms.map(room => ({ id: room.id, snapshot: room.snapshot,
          deadlines: [...room.deadlines], authorityUntil: room.authorityUntil,
          sources: room.sources.map(source => ({ ...source, stamp: { revision: BigInt(0) }, current: () => true })) }));
        const modelLocations = new Map(modelRooms.map(room => [room.id, room]));
        let modelEpoch = initial.epoch;
        transitionOracle = new TypingTransitionOracle(modelRooms, new Map(initial.latest.map(([id, frame]) => [id, { at: frame.at, value: frame.value }])), () => modelEpoch);
        for (const room of modelRooms) transitionOracle.capture(room.id, initial.at, initial.epoch);
        transitionOracle.observe(initial.at, initial.epoch);
        const modelRoomAuthority = new Map(modelRooms.map(room => [room.id, true]));
        collector.replay(record => {
          modelEpoch = record.epoch; replayedRecords++;
          if (record.kind === "activity") {
            const event = record.data as ModelEvents["activity"], room = modelLocations.get(event.roomId)!;
            room.deadlines[event.index] = event.deadline; transitionOracle!.setActive(event.roomId, event.index, event.active, record.at);
          } else if (record.kind === "authority") {
            const event = record.data as ModelEvents["authority"], room = modelLocations.get(event.roomId)!;
            room.authorityUntil = event.until;
            if (!event.snapshot) { modelRoomAuthority.set(room.id, false); transitionOracle!.roomAuthority(room.id, false, record.at); }
            else { room.snapshot = event.snapshot;
              if (!modelRoomAuthority.get(room.id)) { modelRoomAuthority.set(room.id, true); transitionOracle!.roomAuthority(room.id, true, record.at); }
              else transitionOracle!.capture(room.id, record.at); }
          } else if (record.kind === "control") {
            const event = record.data as ModelEvents["control"], room = modelLocations.get(event.roomId)!;
            room.snapshot = event.snapshot; room.authorityUntil = event.until;
            if (event.action === "consent") transitionOracle!.consent(room.id, 0, event.enabled, record.at);
            else transitionOracle!.block(room.id, 1, 2, event.enabled, record.at);
          } else if (record.kind === "frame") {
            const event = record.data as ModelEvents["frame"]; transitionOracle!.receive(event.socketId, event.value, record.at, record.epoch);
          } else {
            transitionOracle!.observe(record.at, record.epoch);
            if ((record.data as ModelEvents["observation"]).checkpoint && at9300ms) at9300ms = { ...at9300ms, ...transitionOracle!.metrics(false, record.at), modelMetricsDeferred: false };
          }
        });
        modelEpoch = capturedEpoch; transitionOracle.observe(capturedAt, capturedEpoch);
      } catch (error) {
        modelStatus = "FAIL"; observerFailures++;
        firstObserverError ??= { name: error instanceof Error ? error.name : typeof error,
          message: (error instanceof Error ? error.message : "Non-Error replay failure").replace(/[a-z]+:\/\/\S+/gi, "[url]")
            .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "[id]").slice(0, 240) };
      }
      const modelUsed = process.cpuUsage(modelCpu), modelAfter = process.memoryUsage();
      modelReplay = { status: modelStatus, elapsedMs: performance.now() - modelStarted, cpuUserMs: modelUsed.user / 1_000,
        cpuSystemMs: modelUsed.system / 1_000, heapBeforeBytes: modelMemory.heapUsed, heapAfterBytes: modelAfter.heapUsed,
        rssBeforeBytes: modelMemory.rss, rssAfterBytes: modelAfter.rss, replayedRecords };
      collectorMetrics = { ...collector.diagnostics };
    }
    const liveCoverage = coverage(true, capturedAt);
    const transitionMetrics = transitionOracle?.metrics(true, capturedAt);
    const freshEligibleViewers = transitionMetrics?.freshEligibleViewers ?? rooms.reduce((sum, room) => sum + room.fresh.size, 0);
    const starvedEligibleViewers = transitionMetrics?.starvedEligibleViewers ?? rooms.reduce((sum, room) => sum + room.starved.size, 0);
    const problems: string[] = [];
    if (starvedEligibleViewers) problems.push(`${starvedEligibleViewers} eligible viewers lacked an unexpired nonempty frame during ongoing activity`);
    if (freshEligibleViewers !== sources.length) problems.push(`${sources.length - freshEligibleViewers} viewers received no fresh activity frame before input stopped`);
    if (liveCoverage.distinctRequiredViewersServed !== liveCoverage.eligibleViewersRequiringUpdates) problems.push("Some viewers requiring a legitimate deadline renewal received none during input");
    if (liveCoverage.maximumRequiredRenewalDelayMs > 1_000) problems.push("A legitimate required update exceeded the one-second target during input");
    if (transitionMetrics && (transitionMetrics.unsafeFrames || transitionMetrics.duplicateFrames)) problems.push("Transition work emitted an unsafe or duplicate frame");
    if (invalidOutboundFrames) problems.push("An outbound frame violated its protocol or room/subscription scope");
    if (observerFailures) problems.push("The independent observer failed; its delivery measurements cannot qualify this workload");
    if (collectorMetrics?.failed || modelReplay?.status === "FAIL") problems.push("The bounded pre-cutoff collector or strict replay failed; this window cannot qualify");
    if (workload.scenario === "continuous-authority-renewal" && !explicitAuthorityRefreshes) problems.push("Equivalent authority replacements were not exercised.");
    if (securityControls && consentMutations !== 2) problems.push("Both consent withdrawal and restoration must occur during input.");
    if (workload.scenario === "mixed-security-invalidation" && blockMutations !== 2) problems.push("Both bilateral block creation and removal must occur during input.");
    if (denialProvenance.some(denial => !denial.provenAuthorityIndexRejection)) problems.push("A controlled refresh denial lacks exact authority-indexing branch and valid-fixture provenance");
    if (nextDue < started + duration - interval * 32 * (1 + workload.jitterPercent / 100)) problems.push("Native input driver failed its bounded catch-up allowance");
    if (maximumInitialSourceRefreshMs >= 8_000 || maximumSteadySourceRefreshMs >= 8_000) problems.push("Input driver let an activity lease lapse");
    if (current.databaseOperations !== before.databaseOperations) problems.push("Typing introduced a database operation");
    if (!originalMixed && seconds >= 30 && rooms.some(room => !room.snapshotsDuringActivity)) problems.push("Run did not cross a real authority-owner renewal boundary");
    for (const [viewerIndex, source] of sources.entries()) {
      if (transitionOracle) continue; // Its oracle validates every emitted fence and coalesced required presentation.
      const { room, index } = locations.get(source.socketId)!, frame = latest.get(source.socketId)!.value;
      const expectedNames: string[] = [], maximum = room.sources.length - 1 >= 4 ? 2 : 3;
      for (let actor = 0; actor < room.sources.length && expectedNames.length < maximum; actor++) if (actor !== index) expectedNames.push(`Member ${String(actor).padStart(4, "0")}`);
      if (!isRoomTypingChanged(frame) || frame.displayNames.length + frame.additionalCount !== room.sources.length - 1
        || JSON.stringify(frame.displayNames) !== JSON.stringify(expectedNames) || JSON.stringify(frame).includes("continuous-native-")) problems.push(`Final distinct-account projection failed at viewer ${viewerIndex}`);
    }
    const diagnostics = current as typeof current & Partial<Record<"startedPublicationPasses" | "completedPublicationPasses" | "abandonedPublicationPasses", number>>;
    const previousDiagnostics = before as typeof diagnostics;
    const publicationPasses = Object.fromEntries((["startedPublicationPasses", "completedPublicationPasses", "abandonedPublicationPasses"] as const)
      .map(key => [key, diagnostics[key] === undefined || previousDiagnostics[key] === undefined ? null : diagnostics[key]! - previousDiagnostics[key]!]));
    const abandonmentReasons = current.abandonedPublicationReasons && before.abandonedPublicationReasons
      ? Object.fromEntries(Object.entries(current.abandonedPublicationReasons).map(([reason, count]) => [reason, count - before.abandonedPublicationReasons[reason as keyof typeof before.abandonedPublicationReasons]])) : null;
    if (abandonmentReasons && Object.values(abandonmentReasons).reduce((total, count) => total + count, 0) !== publicationPasses.abandonedPublicationPasses) problems.push("Abandonment reasons do not reconcile with abandoned passes");
    if (publicationPasses.startedPublicationPasses !== null && publicationPasses.completedPublicationPasses !== null && publicationPasses.abandonedPublicationPasses !== null
      && publicationPasses.startedPublicationPasses !== publicationPasses.completedPublicationPasses + publicationPasses.abandonedPublicationPasses + current.active - before.active) problems.push("Started/completed/abandoned/running publication counts do not reconcile");
    const result = { scenario: workload.scenario, size, seconds, elapsedMs, seed: workload.seed, jitterPercent: workload.jitterPercent, sourceRefreshMs: workload.refreshMs,
      activityPattern: originalMixed ? "exact-independent-round-robin" : workload.activityPattern,
      requestedContinuousPercent: originalMixed ? 50 : workload.continuousPercent,
      continuousTypists: originalMixed ? 500 : distributedMixed ? size - alternating.size : size,
      alternatingTypists: originalMixed ? 500 : alternating.size,
      actualContinuousPercent: originalMixed ? 50 : (size - alternating.size) * 100 / size,
      actualAlternatingPercent: originalMixed ? 50 : alternating.size * 100 / size,
      inputIntervalMs: interval, busyRoomNominalInputIntervalMs: workload.refreshMs / size, expectedAttempts: Math.floor(duration / interval), attempted, accepted, rejected, rejectedCodes,
      attemptedRefreshes: accepted + rejected, inputSlots: attempted, stopTransitions, freshStarts, suppressedByConsent, securityMutations, consentMutations, blockMutations, explicitAuthorityRefreshes, structuralControls,
      acceptedActivityEvents: accepted + stopTransitions, rejectedActivityEvents: rejected, acceptedRefreshes: accepted - freshStarts,
      acceptedStarts: freshStarts, explicitStops: stopTransitions, validRestarts: freshStarts,
      deferredAuthorityRefreshes, firstFullAcceptedCycleMs: steadyAcceptedAt === null ? null : steadyAcceptedAt - started,
      setup: { mode: originalMixed ? "original-simultaneous-starts-then2960ms" : "phase-aligned-two-native-cycles", acceptedEvents: initialAccepted,
        acceptedSources: initialAcceptedSources.size, rejectedCodes: initialRejectedCodes, initialPublicationMs, excludedFromSustainedMeasurement: true },
      authorityOwnerDuringMeasurement: originalMixed ? "fixed-valid45s-initial-snapshot-no-renewal" : "production-calendar30s-occupancy-renewal",
      actualInputIntervals: { minimumMs: actualInputIntervals.reduce((minimum, value) => Math.min(minimum, value), Infinity), medianMs: percentile(actualInputIntervals, 0.5),
        p95Ms: percentile(actualInputIntervals, 0.95), p99Ms: percentile(actualInputIntervals, 0.99), maximumMs: actualInputIntervals.reduce((maximum, value) => Math.max(maximum, value), 0) },
      eligibleViewers: sources.length, continuouslyAuthorisedViewers: sources.length, excludedViewers: 0,
      observedBeforeTrafficStopped, observations, freshEligibleViewers, neverServedEligibleViewers: sources.length - freshEligibleViewers,
      starvedEligibleViewers, maximumSimultaneousStarved: maximumStarved, ...liveCoverage, maximumInputLagMs,
      maximumInputBatch, maximumDriverCallbackMs, maximumInitialSourceRefreshMs, maximumSteadySourceRefreshMs,
      maximumRawAcceptedSourceIntervalMs,
      minimumSteadySourceRefreshMs: Number.isFinite(minimumSteadySourceRefreshMs) ? minimumSteadySourceRefreshMs : null,
      maximumExpiredGapMs: transitionMetrics?.maximumExpiredGapMs ?? maximumExpiredGapMs,
      minimumRemainingValidityMs: transitionMetrics?.minimumRemainingValidityMs ?? (Number.isFinite(minimumRemainingValidityMs) ? minimumRemainingValidityMs : null), maximumUpdateIntervalMs,
      outgoingEvents: outgoingDuringActivity, outgoingEventsPerSecond: outgoingDuringActivity * 1_000 / elapsedMs,
      coalescedEvents: current.coalesced - before.coalesced, cpuUserMs: cpu.user / 1_000, cpuSystemMs: cpu.system / 1_000,
      heapBeforeBytes: heapBefore, heapAfterBytes: memory.heapUsed, heapDeltaBytes: memory.heapUsed - heapBefore, rssBytes: memory.rss,
      retainedProjectionBytes, maximumSynchronousMs, callbackPeaksMs, managerLifetimeMaximumSynchronousMs: current.maximumSynchronousMs,
      authorityIndexRejectionsDuringActivity: current.authorityIndexRejections === undefined || before.authorityIndexRejections === undefined ? null : current.authorityIndexRejections - before.authorityIndexRejections,
      denialProvenance,
      eventLoopDelayResolutionMs: 10, maximumEventLoopDelayMs: histogram.max / 1_000_000, p95EventLoopDelayMs: histogram.percentile(95) / 1_000_000,
      p99EventLoopDelayMs: histogram.percentile(99) / 1_000_000, databaseOperations: current.databaseOperations - before.databaseOperations,
      authorityLookupsDuringActivity: authorityCurrent.queries - authorityBefore.queries, authorityRenewals,
      roomMetrics: transitionMetrics?.roomMetrics.map((metrics, index) => ({ ...roomMetrics[index], ...metrics })) ?? roomMetrics,
      activeSources: current.sources, distinctAccounts: sources.length, pendingDuringActivity: current.pending, activeDuringActivity: current.active,
      maximumPending: current.maximumPending, maximumActive: current.maximumActive, publicationPasses, abandonmentReasons, at9300ms, invalidOutboundFrames, observerFailures, firstObserverError,
      viewerProgress: transitionMetrics?.viewerProgress ?? rooms.map(room => ({ roomSize: room.sources.length, positions: [0, Math.floor(room.sources.length / 2), room.sources.length - 1]
        .map(index => ({ index, served: room.fresh.has(room.sources[index].socketId), starved: room.starved.has(room.sources[index].socketId) })) })),
      collectorSetup, collectorMetrics, modelReplay, transitionMetrics, problems, correctness: problems.length ? "FAIL" : "PASS" };
    const { postSettle, stopped, authorityStopped } = nativeFinished ?? await finishNative();
    transitionOracle?.dispose();
    collector?.dispose();
    const cleanup = { sources: stopped.sources, accounts: stopped.accounts, accountViews: stopped.accountViews, rooms: stopped.rooms,
      accountIndexes: stopped.accountIndexes ?? 0, roomWorkIndexes: stopped.roomWorkIndexes ?? 0, projectionCharacters: stopped.projectionCharacters ?? 0,
      expiryEntries: stopped.expiryEntries, timers: stopped.timerCount, immediateCount: stopped.immediateCount ?? 0, pending: stopped.pending, active: stopped.active,
      authorityRooms: authorityStopped.rooms, authorityPending: authorityStopped.pending, authorityActive: authorityStopped.active,
      authorityGraces: authorityStopped.graces, authorityExpiryEntries: authorityStopped.expiryEntries, authorityTimers: authorityStopped.timerCount,
      clockTimers: clock.timers.size, clockImmediates: clock.immediates.size, inputTimers: Number(inputTimer !== undefined), sampleTimers: Number(sampleTimer !== undefined), checkpointTimers: Number(checkpointTimer !== undefined),
      authorityRefreshTimers: Number(authorityRefreshTimer !== undefined), ...transitionOracle?.resources,
      collectorRecords: collector?.diagnostics.records ?? 0,
      collectorInitialDescriptors: collector?.diagnostics.initialDescriptors ?? 0,
      initialInputTimers: Number(initialInputTimer !== undefined),
      abandonmentAccountingErrors: Number(!!stopped.abandonedPublicationReasons && Object.values(stopped.abandonedPublicationReasons).reduce((sum, count) => sum + count, 0) !== stopped.abandonedPublicationPasses) };
    return { ...result, postSettle, cleanup, cleanupStatus: Object.values(cleanup).every(value => value === 0) ? "PASS" : "FAIL" };
  } finally {
    measuring = false;
    if (inputTimer !== undefined) clearTimeout(inputTimer); if (sampleTimer !== undefined) clearInterval(sampleTimer); if (checkpointTimer !== undefined) clearTimeout(checkpointTimer);
    if (authorityRefreshTimer !== undefined) clearInterval(authorityRefreshTimer);
    if (initialInputTimer !== undefined) clearTimeout(initialInputTimer);
    transitionOracle?.dispose();
    collector?.dispose();
    histogram.disable(); occupancy.stop(); manager.stop();
  }
}

type Sample = Awaited<ReturnType<typeof measure>>;
export async function runContinuousBenchmark() {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: string) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? fallback; };
  const sizes = option("--sizes", "50,100,250,500,1000").split(",").map(Number), seconds = Number(option("--seconds", "9"));
  const primarySeconds = Number(option("--primary-seconds", "36")), iterations = Number(option("--iterations", "3")), warmup = Number(option("--warmup", "1"));
  const transitionSeconds = Number(option("--transition-seconds", "12")), authoritySeconds = Number(option("--authority-seconds", String(primarySeconds)));
  const refreshMs = Number(option("--refresh-ms", "3000")), seed = Number(option("--seed", "0")), jitterPercent = Number(option("--jitter-percent", "0"));
  const authorityRefreshMs = Number(option("--authority-refresh-ms", "701"));
  const continuousPercents = option("--continuous-percent", "100,90,75,50,25").split(",").map(Number);
  const activityPatterns = option("--activity-pattern", "round-robin,seeded").split(",") as ActivityPattern[];
  const mixedSeconds = Number(option("--mixed-seconds", String(seconds))), originalSeconds = Number(option("--original-seconds", "9"));
  const crossRoom = !args.includes("--no-cross-room"), crossRoomOnly = args.includes("--cross-room-only");
  const requested = option("--scenarios", crossRoomOnly ? "continuous-multiple-rooms" : "staggered-continuous-refresh,sustained-busy-room,continuous-multiple-rooms");
  const scenarios = (requested === "all" ? [...continuousScenarios] : requested.split(",")) as ContinuousScenario[];
  const modulePath = resolve(option("--module", "realtime/src/messaging/room-typing.ts"));
  const output = resolve(option("--output", `dist/ts-chat-011b/sustained-native-${Date.now()}.json`)), label = option("--label", "working-tree");
  assert(sizes.every(size => Number.isSafeInteger(size) && size >= 3 && size <= 1_000));
  assert(Number.isFinite(seconds) && seconds >= 9 && seconds <= 120); assert(Number.isFinite(primarySeconds) && primarySeconds >= 30 && primarySeconds <= 120);
  assert(Number.isFinite(transitionSeconds) && transitionSeconds >= refreshMs * 4 / 1_000 && transitionSeconds <= 120);
  assert(Number.isFinite(authoritySeconds) && authoritySeconds >= 9 && authoritySeconds <= 120);
  assert(Number.isFinite(refreshMs) && refreshMs >= 2_500 && refreshMs <= 3_200, "Refresh cadence must retain the unchanged2s admission/8s expiry safety budget.");
  assert(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffff_ffff); assert(Number.isFinite(jitterPercent) && jitterPercent >= 0 && jitterPercent <= 10);
  assert(Number.isFinite(authorityRefreshMs) && authorityRefreshMs >= 100 && authorityRefreshMs <= 5_000);
  assert(continuousPercents.length && continuousPercents.every(percent => Number.isFinite(percent) && percent >= 0 && percent <= 100));
  assert(activityPatterns.length && activityPatterns.every(pattern => pattern === "round-robin" || pattern === "seeded"));
  assert(Number.isFinite(mixedSeconds) && mixedSeconds >= 9 && mixedSeconds <= 120);
  assert(Number.isFinite(originalSeconds) && originalSeconds >= 9 && originalSeconds <= 15);
  assert(scenarios.length && scenarios.every(scenario => continuousScenarios.includes(scenario)));
  assert(Number.isSafeInteger(iterations) && iterations >= 1 && iterations <= 10); assert(Number.isSafeInteger(warmup) && warmup >= 0 && warmup <= 5);
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  const loadedModule = loaded as { createRoomTypingManager?: Factory; default?: { createRoomTypingManager?: Factory } };
  const factory = loadedModule.createRoomTypingManager ?? loadedModule.default?.createRoomTypingManager;
  assert.equal(typeof factory, "function", "Load the actual production room typing manager.");
  const records: { scenario: string; size: number; warmups: Sample[]; samples: Sample[]; correctness: string; cleanup: string; medianCpuMs: number | null; maximumSynchronousMs: number }[] = [];
  const result = { label, recordedAt: new Date().toISOString(), runtime: process.version, platform: platform(), release: release(), arch: process.arch,
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, modulePath, moduleSha256: createHash("sha256").update(await readFile(modulePath)).digest("hex"),
    harnessSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing-continuous.ts"))).digest("hex"),
    transitionOracleSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing-transitions.ts"))).digest("hex"),
    replayCollectorSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing-replay.ts"))).digest("hex"),
    entrypointSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing.ts"))).digest("hex"),
    authorityModuleSha256: createHash("sha256").update(await readFile(resolve("realtime/src/messaging/room-occupancy.ts"))).digest("hex"),
    configuration: { sizes, scenarios, seconds, primarySeconds, transitionSeconds, authoritySeconds, iterations, warmup, crossRoom, crossRoomOnly,
      seed, jitterPercent, authorityRefreshMs, continuousPercents, activityPatterns, mixedSeconds, originalSeconds, smallRoomSizes: [10, 25, 40, 50], sourceRefreshMs: refreshMs,
      observationMs: 50, setupRefreshDelayMs: scenarios.every(scenario => scenario === "original-mixed-reproduction") ? 2_960 : 0,
      setupNativeCycles: scenarios.every(scenario => scenario === "original-mixed-reproduction") ? 0 : 2,
      maximumInputBatch: 32, rollingDeadlineCatchup: true, noFinalDrain: true,
      authority: "Actual occupancy manager calendar-boundary 30s renewal; in-memory authorized lookup; typing cache 45s",
      requiredUpdateDefinition: "First accepted-input timeline change using source.stamp.acceptedAt+8000 whose earliest-other-account deadline exceeds prior frame validUntil; replacement reaches that target; intervening changes coalesce",
      transitionUpdateDefinition: "First independent captured source-cohort/lease requirement after the prior frame, reconciled through current withdrawals and activation identities; a safe old required cohort may fulfil its original presentation/renewal target without resetting age, while later arrivals remain due; an exact coalesced return needs no duplicate frame. All continuously authorised readers, including non-sharing sources, stay in the denominator.",
      sourceCadenceDefinition: "Raw maximum includes explicitly stopped/consent-disabled intervals; initial/steady lease checks apply only to actors active in the independent model before admission, never inferred from manager expiry; steady scenarios use two phase-aligned native setup cycles outside measurement; original-mixed-reproduction separately preserves simultaneous initial starts and2960ms normal refresh boundary",
      mixedDistributionDefinition: "Alternating sources are distributed across canonical source positions, rounded to the nearest whole source, split into opposite stop/restart phases and revisited at the normal per-source cadence; smaller cross-room peers continuously refresh. Seeded means one reproducible shuffled source phase order with bounded optional jitter, retaining per-source timing.",
      mixedCrossRoomInputDefinition: "Round-robin sources are weighted-interleaved by within-room position in both setup and live phases; the busy room has no room-batched quiet slice. Each room reports actual maximum input gap, including start/end boundaries. Seeded order remains a reproducible global permutation.",
      independentMixedReproduction: "Original i%2/floor(i/2)%2===floor(i/1000)%2 stop pattern, one source per input slot, fixed legitimately valid45s initial authority, actual native timers; steady36s matrix separately exercises actual occupancy renewal",
      observationExecution: "Bounded immutable records capture every live accepted activity, control, authority, frame and observation in original sequence with monotonic and epoch time. The trace seals before input stops; real quiet settlement/native cleanup precede strict offline replay. No post-cutoff frame qualifies delivery; replay uses only recorded time. Capture errors/overflow/replay errors fail the window.",
      captureMemoryDefinition: "Native CPU/heap/RSS include bounded trace capture overhead; collector setup and offline model CPU/heap/RSS phase snapshots are reported separately. Retained projection bytes are manager strings, independent of trace/model storage.",
      collectorMaximumRecords: 2_000_000,
      denialProvenanceDefinition: "Every actual start-call NOT_AVAILABLE denial requires delta1 in branch-specific authorityIndexRejections and current canonical source/session/grant/consent/snapshot bounds; consent-disabled scheduled slots are separately counted as suppressedByConsent without calling start or excluding their authorised reader",
      requiredUpdateTargetMs: 1_000, scalarOracleAndLatestFrameObserverIncludedInCpu: true }, records };
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  const largest = Math.max(...sizes), cases: { size: number; scenario: ContinuousScenario; seconds: number; warmup: number; iterations: number; continuousPercent: number; activityPattern: ActivityPattern }[] = [];
  const addCase = (scenario: ContinuousScenario, size: number, duration: number, repetitions = iterations, warmups = warmup, continuousPercent = 100, activityPattern: ActivityPattern = "round-robin") => cases.push({ size, scenario, seconds: duration, warmup: warmups, iterations: repetitions, continuousPercent, activityPattern });
  if (!crossRoomOnly && scenarios.includes("staggered-continuous-refresh")) for (const size of sizes) {
    if (size === largest && scenarios.includes("sustained-busy-room")) continue;
    addCase("staggered-continuous-refresh", size, size === 1_000 ? primarySeconds : seconds);
  }
  if (!crossRoomOnly && scenarios.includes("sustained-busy-room")) addCase("sustained-busy-room", largest, largest === 1_000 ? primarySeconds : seconds);
  if (crossRoom && scenarios.includes("continuous-multiple-rooms")) addCase("continuous-multiple-rooms", largest, largest === 1_000 ? primarySeconds : seconds, 1, 0);
  for (const scenario of ["mixed-start-stop-refresh", "continuous-authority-renewal", "security-invalidation-during-continuous-work"] as const) {
    if (!crossRoomOnly && scenarios.includes(scenario)) addCase(scenario, largest, scenario === "continuous-authority-renewal" ? authoritySeconds : transitionSeconds);
  }
  if (!crossRoomOnly && scenarios.includes("sustained-mixed-activity")) for (const size of sizes) for (const continuousPercent of continuousPercents) for (const pattern of activityPatterns) {
    addCase("sustained-mixed-activity", size, size === 1_000 ? primarySeconds : mixedSeconds, iterations, warmup, continuousPercent, pattern);
  }
  if (crossRoom && scenarios.includes("mixed-cross-room-fairness")) for (const pattern of activityPatterns) addCase("mixed-cross-room-fairness", largest, largest === 1_000 ? primarySeconds : mixedSeconds, 1, 0, 50, pattern);
  if (!crossRoomOnly && scenarios.includes("mixed-security-invalidation")) for (const pattern of activityPatterns) addCase("mixed-security-invalidation", largest, largest === 1_000 ? primarySeconds : Math.max(12, mixedSeconds), 1, 0, 50, pattern);
  if (!crossRoomOnly && scenarios.includes("original-mixed-reproduction")) { assert.equal(largest, 1_000, "The original mixed reproduction uses exactly1,000 sources."); addCase("original-mixed-reproduction", 1_000, originalSeconds, 1, 0, 50, "round-robin"); }
  assert(cases.length, "Select at least one enabled continuous scenario.");
  for (const current of cases) {
    const warmups: Sample[] = [], samples: Sample[] = [];
    const record = { scenario: current.scenario, size: current.size, continuousPercent: current.continuousPercent, activityPattern: current.activityPattern, warmups, samples,
      correctness: "RUNNING", cleanup: "PENDING", medianCpuMs: null as number | null, maximumSynchronousMs: 0 };
    records.push(record);
    const workload: Workload = { scenario: current.scenario, refreshMs, seed, jitterPercent, authorityRefreshMs, continuousPercent: current.continuousPercent, activityPattern: current.activityPattern };
    for (let index = 0; index < current.warmup; index++) { warmups.push(await measure(factory!, current.size, current.seconds, workload)); await writeFile(output, JSON.stringify(result, null, 2) + "\n"); }
    for (let index = 0; index < current.iterations; index++) { samples.push(await measure(factory!, current.size, current.seconds, workload)); await writeFile(output, JSON.stringify(result, null, 2) + "\n"); }
    const all = [...warmups, ...samples];
    Object.assign(record, { correctness: all.every(sample => sample.correctness === "PASS") ? "PASS" : "FAIL", cleanup: all.every(sample => sample.cleanupStatus === "PASS") ? "PASS" : "FAIL",
      medianCpuMs: percentile(samples.map(sample => sample.cpuUserMs + sample.cpuSystemMs), 0.5), maximumSynchronousMs: Math.max(...samples.map(sample => sample.maximumSynchronousMs)) });
    console.log(JSON.stringify({ ...record, warmups: undefined, samples: undefined, freshViewers: samples.map(sample => sample.freshEligibleViewers), starvedViewers: samples.map(sample => sample.starvedEligibleViewers) }));
    await writeFile(output, JSON.stringify(result, null, 2) + "\n");
  }
  await writeFile(output, JSON.stringify({ ...result, completedAt: new Date().toISOString() }, null, 2) + "\n");
  if (records.some(record => record.correctness !== "PASS" || record.cleanup !== "PASS")) process.exitCode = 1;
}
if (resolve(process.argv[1] ?? "") === resolve("benchmarks/chat-room-typing-continuous.ts")) {
  void runContinuousBenchmark().catch(error => { console.error(error); process.exitCode = 1; });
}
