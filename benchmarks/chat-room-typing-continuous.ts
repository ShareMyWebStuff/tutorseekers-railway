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

type Factory = typeof createRoomTypingManager;
type DeadlineChange = { at: number; first: number; firstIndex: number; second: number };
type Latest = { at: number; value: RoomTypingChanged };
type Room = { id: string; sources: RoomTypingSource[]; occupancySources: RoomOccupancySource[]; snapshot: RoomOccupancySnapshot;
  deadlines: number[]; changes: DeadlineChange[]; authorityUntil: number; authorityObservedAt: number; snapshotsDuringActivity: number;
  requiredDeliveries: number; deliveryLatencies: number[]; outgoing: number; fresh: Set<string>; starved: Set<string> };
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

async function measure(factory: Factory, size: number, seconds: number, crossRoom: boolean) {
  const clock = new Clock(), latest = new Map<string, Latest>(), initialDeadlines = new Map<string, number>();
  const live = new Map<string, RoomTypingSource>(), locations = new Map<string, { room: Room; index: number }>();
  const rooms: Room[] = [], sources: RoomTypingSource[] = [];
  let outgoing = 0, measuring = false, measuredStarted = 0, maximumExpiredGapMs = 0, minimumRemainingValidityMs = Infinity, maximumUpdateIntervalMs = 0;
  const authorityRenewals: { roomSize: number; elapsedMs: number; observedAt: number }[] = [];
  for (const [roomIndex, count] of [size, ...(crossRoom ? [10, 25, 40, 50] : [])].entries()) {
    const id = `71000000-0000-4000-8000-${String(roomIndex + 1).padStart(12, "0")}`;
    const room: Room = { id, sources: [], occupancySources: [], snapshot: { members: [], grants: [], blockedPairs: [], expiresAt: null },
      deadlines: [], changes: [], authorityUntil: 0, authorityObservedAt: 0, snapshotsDuringActivity: 0, requiredDeliveries: 0,
      deliveryLatencies: [], outgoing: 0, fresh: new Set(), starved: new Set() };
    for (let index = 0; index < count; index++) {
      const socketId = `continuous-native-socket-${roomIndex}-${index}`;
      const source: RoomTypingSource = { socketId, userId: `continuous-native-user-${roomIndex}-${index}`, sessionId: `continuous-native-session-${roomIndex}-${index}`,
        roomId: id, subscriptionId: `72000000-0000-4000-8000-${String(sources.length + 1).padStart(12, "0")}`, fence: "admission-1", canSend: true,
        sessionExpiresAt: clock.now() + Math.max(120_000, seconds * 1_000 + 90_000), expiresAt: null, stamp: { revision: BigInt(0) }, current: () => live.get(socketId) === source };
      live.set(socketId, source); sources.push(source); room.sources.push(source); locations.set(socketId, { room, index });
      room.occupancySources.push({ ...source, role: "parent_guardian", visible: true, noGrace: true, stamp: { revision: BigInt(0), fingerprint: "" } });
    }
    room.snapshot = {
      members: room.sources.map((source, index) => ({ userId: source.userId, displayName: `Member ${String(index).padStart(4, "0")}`, roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
      grants: room.sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })), blockedPairs: [], expiresAt: null,
    };
    rooms.push(room);
  }
  const manager = factory({ clock, source: id => live.get(id), sources: id => rooms.find(room => room.id === id)?.sources ?? [], isHealthy: () => true,
    emit(socketId, _event, value) {
      const at = performance.now(), time = clock.now(), previous = latest.get(socketId), location = locations.get(socketId)!;
      if (measuring && previous?.value.displayNames.length) {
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
    } });
  const occupancy = createRoomOccupancyManager({ clock, isHealthy: () => true,
    sources: id => rooms.find(room => room.id === id)?.occupancySources ?? [],
    lookup: async id => rooms.find(room => room.id === id)?.snapshot ?? null,
    emit() { /* The authority owner publishes occupancy independently. */ },
    onSnapshot(id, snapshot, observedAt) {
      const room = rooms.find(room => room.id === id)!; room.authorityUntil = observedAt + 45_000; room.authorityObservedAt = observedAt;
      if (measuring) { room.snapshotsDuringActivity++; authorityRenewals.push({ roomSize: room.sources.length, elapsedMs: performance.now() - measuredStarted, observedAt }); }
      clock.measure("authoritySnapshot", () => manager.updateRoom(id, snapshot, observedAt));
    } });
  let inputTimer: ReturnType<typeof setTimeout> | undefined, sampleTimer: ReturnType<typeof setInterval> | undefined, checkpointTimer: ReturnType<typeof setTimeout> | undefined;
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
    await ready(); let initialAccepted = 0;
    for (const source of sources) manager.start(source.socketId, input(source), (ack: RoomTypingAcknowledgement) => { if (ack.ok) initialAccepted++; });
    assert.equal(initialAccepted, sources.length); await ready(); assert.equal(latest.size, sources.length);
    for (const source of sources) {
      const { room, index } = locations.get(source.socketId)!;
      assert.equal(latest.get(source.socketId)!.value.displayNames.length + latest.get(source.socketId)!.value.additionalCount, room.sources.length - 1);
      room.deadlines[index] = Math.min((source.stamp.acceptedAt ?? clock.now()) + 8_000, room.authorityUntil, source.sessionExpiresAt);
      initialDeadlines.set(source.socketId, latest.get(source.socketId)!.value.validUntil);
    }
    await delay(3_000); global.gc?.();
    const before = manager.getDiagnostics(), authorityBefore = occupancy.getDiagnostics(), heapBefore = process.memoryUsage().heapUsed, outgoingBefore = outgoing;
    let lastAuthorityIndexRejections: number | undefined = before.authorityIndexRejections;
    const denialProvenance: { elapsedMs: number; roomSize: number; sourceIndex: number; code: string; snapshotAgeMs: number;
      snapshotRemainingMs: number; canonicalFixtureEligible: boolean; counterBefore: number | null; counterAfter: number | null;
      sourceSessionRemainingMs: number; sourceAccessRemainingMs: number | null; grantSessionRemainingMs: number | null; snapshotExpiryRemainingMs: number | null;
      authorityIndexRejectionsDelta: number | null; provenAuthorityIndexRejection: boolean }[] = [];
    clock.maximumSynchronousMs = 0; for (const key of Object.keys(clock.peaks)) delete clock.peaks[key];
    const started = performance.now(), cpuStart = process.cpuUsage(), duration = seconds * 1_000; measuredStarted = started;
    let attempted = 0, accepted = 0, rejected = 0, maximumStarved = 0, observations = 0, maximumInputLagMs = 0;
    let maximumInputBatch = 0, maximumDriverCallbackMs = 0, maximumInitialSourceRefreshMs = 0, maximumSteadySourceRefreshMs = 0, minimumSteadySourceRefreshMs = Infinity;
    const lastMeasuredInput = new Map<string, number>(), rejectedCodes: Record<string, number> = {};
    const interval = 3_000 / sources.length;
    const observe = () => {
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
    const tick = () => {
      if (!running) return;
      const callbackStarted = performance.now(); let batch = 0;
      // Late native timers use bounded rolling-deadline batches. Actual input
      // batching, per-source cadence and lag are retained rather than hidden.
      while (running && batch < 32 && performance.now() >= started + attempted * interval && performance.now() < started + duration) {
        const at = performance.now(), due = started + attempted * interval;
        maximumInputLagMs = Math.max(maximumInputLagMs, at - due);
        const source = sources[attempted % sources.length], prior = source.stamp.acceptedAt, previousMeasured = lastMeasuredInput.get(source.socketId);
        attempted++; batch++;
        clock.measure("input", () => manager.start(source.socketId, input(source), (ack: RoomTypingAcknowledgement) => {
          if (ack.ok) {
            accepted++; const { room, index } = locations.get(source.socketId)!;
            room.deadlines[index] = Math.min(source.stamp.acceptedAt! + 8_000, room.authorityUntil, source.sessionExpiresAt); recordDeadline(room, at);
            if (previousMeasured === undefined) maximumInitialSourceRefreshMs = Math.max(maximumInitialSourceRefreshMs, clock.now() - (prior ?? clock.now()));
            else { maximumSteadySourceRefreshMs = Math.max(maximumSteadySourceRefreshMs, at - previousMeasured); minimumSteadySourceRefreshMs = Math.min(minimumSteadySourceRefreshMs, at - previousMeasured); }
            lastMeasuredInput.set(source.socketId, at);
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
      inputTimer = setTimeout(tick, Math.max(1, started + attempted * interval - performance.now()));
    };
    tick(); sampleTimer = setInterval(observe, 50);
    if (seconds >= 10) checkpointTimer = setTimeout(() => {
      observe(); at9300ms = { elapsedMs: performance.now() - started, attempted, accepted, rejected, freshEligibleViewers: rooms.reduce((sum, room) => sum + room.fresh.size, 0),
        starvedEligibleViewers: rooms.reduce((sum, room) => sum + room.starved.size, 0), maximumExpiredGapMs, ...coverage(false), diagnostics: manager.getDiagnostics() };
    }, 9_300);
    await delay(duration);
    // Live evidence is captured before input stops. Post-settle evidence below
    // can never qualify a viewer that starved while input was still arriving.
    observe(); const observedBeforeTrafficStopped = running, capturedAt = performance.now(), elapsedMs = capturedAt - started;
    const cpu = process.cpuUsage(cpuStart), memory = process.memoryUsage(); running = false; measuring = false;
    if (inputTimer !== undefined) clearTimeout(inputTimer); if (sampleTimer !== undefined) clearInterval(sampleTimer); if (checkpointTimer !== undefined) clearTimeout(checkpointTimer);
    inputTimer = sampleTimer = checkpointTimer = undefined; histogram.disable();
    const current = manager.getDiagnostics(), authorityCurrent = occupancy.getDiagnostics(), liveCoverage = coverage(true, capturedAt);
    const maximumSynchronousMs = clock.maximumSynchronousMs, callbackPeaksMs = { ...clock.peaks };
    const roomMetrics = rooms.map(room => ({ size: room.sources.length, eligibleViewers: room.sources.length, freshEligibleViewers: room.fresh.size,
      starvedEligibleViewers: room.starved.size, requiredDeliveries: room.requiredDeliveries, medianRequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.5),
      p95RequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.95), p99RequiredDeliveryLatencyMs: percentile(room.deliveryLatencies, 0.99),
      maximumRequiredDeliveryLatencyMs: room.deliveryLatencies.reduce((maximum, latency) => Math.max(maximum, latency), 0), outgoingEvents: room.outgoing,
      authoritySnapshotsDuringActivity: room.snapshotsDuringActivity, scalarOracleChanges: room.changes.length }));
    let retainedProjectionBytes = 0;
    for (const source of sources) for (const key of ["projection", "fingerprint"] as const) retainedProjectionBytes += Buffer.byteLength(source.stamp[key] ?? "");
    const freshEligibleViewers = rooms.reduce((sum, room) => sum + room.fresh.size, 0), starvedEligibleViewers = rooms.reduce((sum, room) => sum + room.starved.size, 0);
    const problems: string[] = [];
    if (starvedEligibleViewers) problems.push(`${starvedEligibleViewers} eligible viewers lacked an unexpired nonempty frame during ongoing activity`);
    if (freshEligibleViewers !== sources.length) problems.push(`${sources.length - freshEligibleViewers} viewers received no fresh activity frame before input stopped`);
    if (liveCoverage.distinctRequiredViewersServed !== liveCoverage.eligibleViewersRequiringUpdates) problems.push("Some viewers requiring a legitimate deadline renewal received none during input");
    if (liveCoverage.maximumRequiredRenewalDelayMs > 1_000) problems.push("A legitimate required update exceeded the one-second target during input");
    if (denialProvenance.some(denial => !denial.provenAuthorityIndexRejection)) problems.push("A controlled refresh denial lacks exact authority-indexing branch and valid-fixture provenance");
    if (attempted < Math.floor(duration / interval) - 32) problems.push("Native input driver failed its bounded catch-up allowance");
    if (maximumInitialSourceRefreshMs >= 8_000 || maximumSteadySourceRefreshMs >= 8_000) problems.push("Input driver let an activity lease lapse");
    if (current.databaseOperations !== before.databaseOperations) problems.push("Typing introduced a database operation");
    if (seconds >= 30 && rooms.some(room => !room.snapshotsDuringActivity)) problems.push("Run did not cross a real authority-owner renewal boundary");
    for (const [viewerIndex, source] of sources.entries()) {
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
    const result = { scenario: crossRoom ? "continuous-four-small-rooms" : "sustained-continuous", size, seconds, elapsedMs,
      inputIntervalMs: interval, busyRoomNominalInputIntervalMs: 3_000 / size, expectedAttempts: Math.floor(duration / interval), attempted, accepted, rejected, rejectedCodes,
      eligibleViewers: sources.length, observedBeforeTrafficStopped, observations, freshEligibleViewers, neverServedEligibleViewers: sources.length - freshEligibleViewers,
      starvedEligibleViewers, maximumSimultaneousStarved: maximumStarved, ...liveCoverage, maximumInputLagMs,
      maximumInputBatch, maximumDriverCallbackMs, maximumInitialSourceRefreshMs, maximumSteadySourceRefreshMs,
      minimumSteadySourceRefreshMs: Number.isFinite(minimumSteadySourceRefreshMs) ? minimumSteadySourceRefreshMs : null,
      maximumExpiredGapMs, minimumRemainingValidityMs: Number.isFinite(minimumRemainingValidityMs) ? minimumRemainingValidityMs : null, maximumUpdateIntervalMs,
      outgoingEvents: outgoing - outgoingBefore, outgoingEventsPerSecond: (outgoing - outgoingBefore) * 1_000 / elapsedMs,
      coalescedEvents: current.coalesced - before.coalesced, cpuUserMs: cpu.user / 1_000, cpuSystemMs: cpu.system / 1_000,
      heapBeforeBytes: heapBefore, heapAfterBytes: memory.heapUsed, heapDeltaBytes: memory.heapUsed - heapBefore, rssBytes: memory.rss,
      retainedProjectionBytes, maximumSynchronousMs, callbackPeaksMs, managerLifetimeMaximumSynchronousMs: current.maximumSynchronousMs,
      authorityIndexRejectionsDuringActivity: current.authorityIndexRejections === undefined || before.authorityIndexRejections === undefined ? null : current.authorityIndexRejections - before.authorityIndexRejections,
      denialProvenance,
      eventLoopDelayResolutionMs: 10, maximumEventLoopDelayMs: histogram.max / 1_000_000, p95EventLoopDelayMs: histogram.percentile(95) / 1_000_000,
      p99EventLoopDelayMs: histogram.percentile(99) / 1_000_000, databaseOperations: current.databaseOperations - before.databaseOperations,
      authorityLookupsDuringActivity: authorityCurrent.queries - authorityBefore.queries, authorityRenewals, roomMetrics,
      activeSources: current.sources, distinctAccounts: sources.length, pendingDuringActivity: current.pending, activeDuringActivity: current.active,
      maximumPending: current.maximumPending, maximumActive: current.maximumActive, publicationPasses, at9300ms, problems, correctness: problems.length ? "FAIL" : "PASS" };
    const settleStarted = performance.now(); await ready();
    const postSettle = { elapsedMs: performance.now() - settleStarted, pending: manager.getDiagnostics().pending, active: manager.getDiagnostics().active,
      freshEligibleViewers: sources.filter(source => { const value = latest.get(source.socketId)?.value; return !!value?.displayNames.length && value.validUntil > clock.now(); }).length,
      maximumSynchronousMs: clock.maximumSynchronousMs };
    occupancy.stop(); manager.stop();
    const stopped = manager.getDiagnostics(), authorityStopped = occupancy.getDiagnostics();
    const cleanup = { sources: stopped.sources, accounts: stopped.accounts, accountViews: stopped.accountViews, rooms: stopped.rooms,
      accountIndexes: stopped.accountIndexes ?? 0, roomWorkIndexes: stopped.roomWorkIndexes ?? 0, projectionCharacters: stopped.projectionCharacters ?? 0,
      expiryEntries: stopped.expiryEntries, timers: stopped.timerCount, immediateCount: stopped.immediateCount ?? 0, pending: stopped.pending, active: stopped.active,
      authorityRooms: authorityStopped.rooms, authorityPending: authorityStopped.pending, authorityActive: authorityStopped.active,
      authorityGraces: authorityStopped.graces, authorityExpiryEntries: authorityStopped.expiryEntries, authorityTimers: authorityStopped.timerCount,
      clockTimers: clock.timers.size, clockImmediates: clock.immediates.size, inputTimers: Number(inputTimer !== undefined), sampleTimers: Number(sampleTimer !== undefined), checkpointTimers: Number(checkpointTimer !== undefined) };
    return { ...result, postSettle, cleanup, cleanupStatus: Object.values(cleanup).every(value => value === 0) ? "PASS" : "FAIL" };
  } finally {
    measuring = false;
    if (inputTimer !== undefined) clearTimeout(inputTimer); if (sampleTimer !== undefined) clearInterval(sampleTimer); if (checkpointTimer !== undefined) clearTimeout(checkpointTimer);
    histogram.disable(); occupancy.stop(); manager.stop();
  }
}

type Sample = Awaited<ReturnType<typeof measure>>;
export async function runContinuousBenchmark() {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: string) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? fallback; };
  const sizes = option("--sizes", "50,100,250,500,1000").split(",").map(Number), seconds = Number(option("--seconds", "9"));
  const primarySeconds = Number(option("--primary-seconds", "36")), iterations = Number(option("--iterations", "3")), warmup = Number(option("--warmup", "1"));
  const crossRoom = !args.includes("--no-cross-room"), crossRoomOnly = args.includes("--cross-room-only");
  const modulePath = resolve(option("--module", "realtime/src/messaging/room-typing.ts"));
  const output = resolve(option("--output", `dist/ts-chat-011b/sustained-native-${Date.now()}.json`)), label = option("--label", "working-tree");
  assert(sizes.every(size => Number.isSafeInteger(size) && size >= 3 && size <= 1_000));
  assert(Number.isFinite(seconds) && seconds >= 9 && seconds <= 120); assert(Number.isFinite(primarySeconds) && primarySeconds >= 30 && primarySeconds <= 120);
  assert(Number.isSafeInteger(iterations) && iterations >= 1 && iterations <= 10); assert(Number.isSafeInteger(warmup) && warmup >= 0 && warmup <= 5);
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  const loadedModule = loaded as { createRoomTypingManager?: Factory; default?: { createRoomTypingManager?: Factory } };
  const factory = loadedModule.createRoomTypingManager ?? loadedModule.default?.createRoomTypingManager;
  assert.equal(typeof factory, "function", "Load the actual production room typing manager.");
  const records: { scenario: string; size: number; warmups: Sample[]; samples: Sample[]; correctness: string; cleanup: string; medianCpuMs: number | null; maximumSynchronousMs: number }[] = [];
  const result = { label, recordedAt: new Date().toISOString(), runtime: process.version, platform: platform(), release: release(), arch: process.arch,
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, modulePath, moduleSha256: createHash("sha256").update(await readFile(modulePath)).digest("hex"),
    harnessSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing-continuous.ts"))).digest("hex"),
    entrypointSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing.ts"))).digest("hex"),
    authorityModuleSha256: createHash("sha256").update(await readFile(resolve("realtime/src/messaging/room-occupancy.ts"))).digest("hex"),
    configuration: { sizes, seconds, primarySeconds, iterations, warmup, crossRoom, crossRoomOnly, smallRoomSizes: [10, 25, 40, 50], sourceRefreshMs: 3_000,
      observationMs: 50, setupRefreshDelayMs: 3_000, maximumInputBatch: 32, rollingDeadlineCatchup: true, noFinalDrain: true,
      authority: "Actual occupancy manager calendar-boundary 30s renewal; in-memory authorized lookup; typing cache 45s",
      requiredUpdateDefinition: "First accepted-input timeline change using source.stamp.acceptedAt+8000 whose earliest-other-account deadline exceeds prior frame validUntil; replacement reaches that target; intervening changes coalesce",
      denialProvenanceDefinition: "NOT_AVAILABLE permitted only with delta1 in branch-specific authorityIndexRejections and current canonical source, session, grant, consent and snapshot bounds",
      requiredUpdateTargetMs: 1_000, scalarOracleAndLatestFrameObserverIncludedInCpu: true }, records };
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  const cases = [...(crossRoomOnly ? [] : sizes.map(size => ({ size, cross: false, seconds: size === 1_000 ? primarySeconds : seconds, warmup, iterations }))),
    ...(crossRoom ? [{ size: 1_000, cross: true, seconds: primarySeconds, warmup: 0, iterations: 1 }] : [])];
  for (const current of cases) {
    const warmups: Sample[] = [], samples: Sample[] = [];
    const record = { scenario: current.cross ? "continuous-four-small-rooms" : "sustained-continuous", size: current.size, warmups, samples,
      correctness: "RUNNING", cleanup: "PENDING", medianCpuMs: null as number | null, maximumSynchronousMs: 0 };
    records.push(record);
    for (let index = 0; index < current.warmup; index++) { warmups.push(await measure(factory!, current.size, current.seconds, current.cross)); await writeFile(output, JSON.stringify(result, null, 2) + "\n"); }
    for (let index = 0; index < current.iterations; index++) { samples.push(await measure(factory!, current.size, current.seconds, current.cross)); await writeFile(output, JSON.stringify(result, null, 2) + "\n"); }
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
