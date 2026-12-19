import type { RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

type Room = { id: string; sources: RoomTypingSource[]; snapshot: RoomOccupancySnapshot; deadlines: number[]; authorityUntil: number };
type Minimum = { index: number; until: number };
type Fact = { at: number; active: readonly boolean[]; ordered: readonly number[]; sharing: readonly boolean[]; blocked: ReadonlyMap<number, ReadonlySet<number>>;
  minima: readonly Minimum[]; authorityUntil: number; revision: number; negativeRevision: number };
type Presentation = { names: string[]; count: number; own: boolean; until: number };
type State = { room: Room; active: readonly boolean[]; ordered: readonly number[]; sharing: readonly boolean[]; blocked: ReadonlyMap<number, ReadonlySet<number>>;
  revision: number; negativeRevision: number; events: Fact[]; latencies: number[]; boundsRevision: number;
  populationBounds: Map<readonly number[], readonly Minimum[]> };
type View = { state: State; index: number; value: RoomTypingChanged; cursor: number; pending: number | null; pendingAt: number | null; required: boolean; served: boolean;
  deliveries: number; fresh: boolean; starved: boolean; lastAt: number; emptyAt: number | null };
const sameNames = (first: readonly string[], second: readonly string[]) => first.length === second.length && first.every((name, index) => name === second[index]);
const required = (value: RoomTypingChanged, expected: Presentation) => !sameNames(value.displayNames, expected.names)
  || value.displayNames.length + value.additionalCount !== expected.count || value.canPublish !== expected.own
  || expected.count > 0 && value.validUntil < expected.until;
const fulfilled = (value: RoomTypingChanged, expected: Presentation) => sameNames(value.displayNames, expected.names)
  && value.displayNames.length + value.additionalCount === expected.count && value.canPublish === expected.own
  && (expected.count === 0 || value.validUntil >= expected.until);
const percentile = (values: readonly number[], fraction: number) => values.length
  ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;

/** Independent fixture oracle for non-monotonic presentations. Population facts
 * are shared between viewers; ordinary input captures only three minima. Full
 * population arrays are copied only on actual start/stop/consent changes. */
export class TypingTransitionOracle {
  private readonly states = new Map<string, State>();
  private readonly views = new Map<string, View>();
  private readonly latencies: number[] = [];
  private unsafeFrames = 0;
  private duplicateFrames = 0;
  private maximumExpiredGapMs = 0;
  private minimumRemainingMs = Infinity;
  private maximumDeliveredDelayMs = 0;
  private maximumSimultaneousStarved = 0;
  private conservativeEmptyFrames = 0;
  private maximumConservativeEmptyMs = 0;
  private readonly unsafeCategories = { protocol: 0, identity: 0, participant: 0, aggregate: 0, expired: 0, deadline: 0, duplicate: 0 };
  private readonly unsafeWitnesses: Partial<Record<keyof TypingTransitionOracle["unsafeCategories"], {
    at: number; viewerIndex: number; presentedNames: readonly string[]; presentedCount: number; expectedCount: number;
    presentedUntil: number; currentUntil: number; negativeRevision: number;
  }>> = {};
  constructor(rooms: readonly Room[], latest: ReadonlyMap<string, { at: number; value: RoomTypingChanged }>) {
    for (const room of rooms) {
      const sharing = new Map(room.snapshot.members.map(member => [member.userId, member.shareRoomTyping === true]));
      const state: State = { room, active: room.sources.map(() => true), ordered: room.sources.map((_, index) => index),
        sharing: room.sources.map(source => sharing.get(source.userId) === true),
        blocked: new Map(), revision: 0, negativeRevision: 0, events: [], latencies: [], boundsRevision: 0, populationBounds: new Map() };
      this.states.set(room.id, state);
      room.sources.forEach((source, index) => this.views.set(source.socketId, { state, index, value: latest.get(source.socketId)!.value,
        cursor: 0, pending: null, pendingAt: null, required: false, served: false, deliveries: 0, fresh: false, starved: false, lastAt: latest.get(source.socketId)!.at, emptyAt: null }));
    }
  }
  setActive(roomId: string, index: number, active: boolean, at: number) {
    const state = this.states.get(roomId)!;
    if (state.active[index] !== active) {
      state.active = state.active.map((value, position) => position === index ? active : value);
      state.ordered = state.active.flatMap((value, position) => value ? [position] : []); state.revision++;
      if (!active) state.negativeRevision++;
    }
    this.capture(roomId, at);
  }
  consent(roomId: string, index: number, sharing: boolean, at: number) {
    const state = this.states.get(roomId)!;
    state.sharing = state.sharing.map((value, position) => position === index ? sharing : value); state.revision++;
    if (!sharing) state.negativeRevision++;
    if (!sharing) this.setActive(roomId, index, false, at); else this.capture(roomId, at);
  }
  capture(roomId: string, at: number) {
    const state = this.states.get(roomId); if (!state) return;
    if (state.boundsRevision !== state.negativeRevision) { state.populationBounds.clear(); state.boundsRevision = state.negativeRevision; }
    if (!state.populationBounds.has(state.ordered)) state.populationBounds.set(state.ordered, []);
    // Existing actors can refresh after a newer actor joins but before their
    // captured pass finishes. Recompute bounds for each still-safe captured
    // membership once per input, shared by every viewer of that population.
    // Negative decisions discard all older populations immediately.
    for (const ordered of state.populationBounds.keys()) {
      let first = Infinity, second = Infinity, third = Infinity, firstIndex = -1, secondIndex = -1, thirdIndex = -1;
      for (const index of ordered) {
        const until = Math.min(state.room.deadlines[index], state.room.authorityUntil);
        if (until < first) { third = second; thirdIndex = secondIndex; second = first; secondIndex = firstIndex; first = until; firstIndex = index; }
        else if (until < second) { third = second; thirdIndex = secondIndex; second = until; secondIndex = index; }
        else if (until < third) { third = until; thirdIndex = index; }
      }
      state.populationBounds.set(ordered, [{ index: firstIndex, until: first }, { index: secondIndex, until: second }, { index: thirdIndex, until: third }].filter(value => value.index >= 0));
    }
    const minima = state.populationBounds.get(state.ordered)!;
    const previous = state.events.at(-1);
    if (previous && previous.revision === state.revision && previous.authorityUntil === state.room.authorityUntil
      && previous.minima.length === minima.length && minima.every((value, index) => value.index === previous.minima[index].index && value.until === previous.minima[index].until)) return;
    state.events.push({ at, active: state.active, ordered: state.ordered, sharing: state.sharing, blocked: state.blocked,
      minima, authorityUntil: state.room.authorityUntil, revision: state.revision, negativeRevision: state.negativeRevision });
  }
  private presentation(view: View, fact: Fact): Presentation {
    const blocked = fact.blocked.get(view.index), count = fact.ordered.length - Number(fact.active[view.index])
      - [...blocked ?? []].filter(index => fact.active[index]).length;
    const names: string[] = [], maximumNames = count >= 4 ? 2 : 3;
    for (const index of fact.ordered) {
      if (index !== view.index && !blocked?.has(index)) names.push(`Member ${String(index).padStart(4, "0")}`);
      if (names.length === Math.min(count, maximumNames)) break;
    }
    const source = view.state.room.sources[view.index];
    const minimum = fact.minima.find(value => value.index !== view.index && !blocked?.has(value.index))?.until ?? Infinity;
    return { names, count, own: fact.sharing[view.index] && source.canSend,
      until: Math.floor(Math.min(minimum, source.sessionExpiresAt, source.expiresAt ?? Infinity, fact.authorityUntil, view.state.room.snapshot.expiresAt ?? Infinity)) };
  }
  private pending(view: View) {
    if (view.pending !== null) return;
    for (let index = view.cursor; index < view.state.events.length; index++) {
      if (required(view.value, this.presentation(view, view.state.events[index]))) {
        view.pending = index; view.pendingAt = view.state.events[index].at; view.required = true; return;
      }
      view.cursor = index + 1;
    }
  }
  receive(socketId: string, value: RoomTypingChanged, at: number, epoch: number) {
    const view = this.views.get(socketId); if (!view) { this.unsafeFrames++; return; }
    const source = view.state.room.sources[view.index], current = view.state.events.at(-1)!;
    if (!isRoomTypingChanged(value) || value.roomId !== source.roomId || value.subscriptionId !== source.subscriptionId) { this.unsafeFrames++; this.unsafeCategories.protocol++; return; }
    const expected = this.presentation(view, current), count = value.displayNames.length + value.additionalCount;
    const violation = (category: keyof typeof this.unsafeCategories) => {
      this.unsafeCategories[category]++;
      this.unsafeWitnesses[category] ??= { at, viewerIndex: view.index, presentedNames: value.displayNames.slice(0, 3), presentedCount: count,
        expectedCount: expected.count, presentedUntil: value.validUntil, currentUntil: expected.until, negativeRevision: current.negativeRevision };
    };
    if (value.canPublish && !expected.own) violation("identity");
    if (count > expected.count) violation("aggregate");
    if (value.displayNames.length > 0 && value.validUntil <= epoch) violation("expired");
    const invalidParticipant = new Set(value.displayNames).size !== value.displayNames.length || value.displayNames.some(name => {
        const match = /^Member (\d+)$/.exec(name), index = match ? Number(match[1]) : -1;
        return index < 0 || index === view.index || !current.active[index] || !current.sharing[index] || current.blocked.get(view.index)?.has(index);
      });
    if (invalidParticipant) violation("participant");
    let unsafe = invalidParticipant || value.canPublish && !expected.own || count > expected.count || value.displayNames.length > 0 && value.validUntil <= epoch;
    if (count > 0) {
      // A new positive typist can have a shorter deadline than an older safe
      // captured subset. Admit that older shape only since the latest negative
      // decision, and always apply the viewer's current authority bounds.
      const currentCap = Math.min(source.sessionExpiresAt, source.expiresAt ?? Infinity, current.authorityUntil, view.state.room.snapshot.expiresAt ?? Infinity);
      let safeBound = false;
      for (let index = view.state.events.length - 1; index >= 0; index--) {
        const fact = view.state.events[index]; if (fact.negativeRevision !== current.negativeRevision) break;
        const permitted = index === view.state.events.length - 1 ? expected : this.presentation(view, fact);
        const subsetMinimum = view.state.populationBounds.get(fact.ordered)?.find(minimum => minimum.index !== view.index && !fact.blocked.get(view.index)?.has(minimum.index))?.until ?? Infinity;
        if (count === permitted.count && sameNames(value.displayNames, permitted.names) && value.validUntil <= Math.floor(Math.min(subsetMinimum, currentCap))) { safeBound = true; break; }
      }
      if (!safeBound) violation("deadline"); unsafe ||= !safeBound;
    }
    if (unsafe) this.unsafeFrames++;
    if (sameNames(value.displayNames, view.value.displayNames) && value.additionalCount === view.value.additionalCount
      && value.canPublish === view.value.canPublish && value.validUntil === view.value.validUntil) { this.duplicateFrames++; violation("duplicate"); }
    if (expected.count > 0 && view.value.displayNames.length && view.value.validUntil < epoch) {
      view.starved = true; this.maximumExpiredGapMs = Math.max(this.maximumExpiredGapMs, epoch - view.value.validUntil);
    }
    if (expected.count > 0 && view.value.displayNames.length) this.minimumRemainingMs = Math.min(this.minimumRemainingMs, view.value.validUntil - epoch);
    this.pending(view);
    if (view.pending !== null) {
      let fulfilledAt = -1;
      for (let index = view.pending; index < view.state.events.length; index++) if (fulfilled(value, this.presentation(view, view.state.events[index]))) fulfilledAt = index;
      if (fulfilledAt >= 0) {
        const delay = Math.max(0, at - view.pendingAt!);
        this.latencies.push(delay); view.state.latencies.push(delay); this.maximumDeliveredDelayMs = Math.max(this.maximumDeliveredDelayMs, delay);
        view.served = true; view.deliveries++; view.cursor = fulfilledAt + 1; view.pending = view.pendingAt = null;
      }
    }
    if (!value.displayNames.length && expected.count > 0) { this.conservativeEmptyFrames++; view.emptyAt ??= at; }
    else if (view.emptyAt !== null) { this.maximumConservativeEmptyMs = Math.max(this.maximumConservativeEmptyMs, at - view.emptyAt); view.emptyAt = null; }
    view.value = value; view.fresh = true; view.lastAt = at;
    this.pending(view);
    // A conservative empty or regressed frame can itself create missing work
    // after every input fact has already been consumed. Its arrival starts the
    // requirement only when no older required update is still pending.
    if (view.pending === null && required(value, expected)) {
      view.pending = view.state.events.length - 1; view.pendingAt = at; view.required = true;
    }
  }
  observe(at: number, epoch: number) {
    let currentlyStarved = 0;
    for (const view of this.views.values()) {
      this.pending(view);
      const expected = this.presentation(view, view.state.events.at(-1)!);
      const expired = expected.count > 0 && view.value.displayNames.length > 0 && view.value.validUntil <= epoch;
      const overdue = view.pendingAt !== null && at - view.pendingAt > 1_000;
      if (expired) {
        view.starved = true; this.maximumExpiredGapMs = Math.max(this.maximumExpiredGapMs, epoch - view.value.validUntil);
      }
      if (overdue) view.starved = true;
      if (expired || overdue) currentlyStarved++;
      if (expected.count > 0 && view.value.displayNames.length) this.minimumRemainingMs = Math.min(this.minimumRemainingMs, view.value.validUntil - epoch);
    }
    this.maximumSimultaneousStarved = Math.max(this.maximumSimultaneousStarved, currentlyStarved);
  }
  metrics(includePercentiles: boolean, at: number) {
    let pending = 0, maximumPendingDelay = 0;
    const views = [...this.views.values()];
    for (const view of views) {
      this.pending(view);
      if (view.pendingAt !== null) { pending++; maximumPendingDelay = Math.max(maximumPendingDelay, at - view.pendingAt); }
    }
    return { eligibleViewersRequiringUpdates: views.filter(view => view.required).length,
      distinctRequiredViewersServed: views.filter(view => view.required && view.served).length,
      freshEligibleViewers: views.filter(view => view.fresh).length, starvedEligibleViewers: views.filter(view => view.starved).length,
      maximumSimultaneousStarved: this.maximumSimultaneousStarved,
      pendingRequiredViewers: pending, maximumRequiredRenewalDelayMs: Math.max(this.maximumDeliveredDelayMs, maximumPendingDelay),
      requiredDeliveries: this.latencies.length, medianRequiredDeliveryLatencyMs: includePercentiles ? percentile(this.latencies, 0.5) : null,
      p95RequiredDeliveryLatencyMs: includePercentiles ? percentile(this.latencies, 0.95) : null,
      p99RequiredDeliveryLatencyMs: includePercentiles ? percentile(this.latencies, 0.99) : null,
      maximumExpiredGapMs: this.maximumExpiredGapMs, minimumRemainingValidityMs: Number.isFinite(this.minimumRemainingMs) ? this.minimumRemainingMs : null,
      unsafeFrames: this.unsafeFrames, duplicateFrames: this.duplicateFrames, conservativeEmptyFrames: this.conservativeEmptyFrames,
      unsafeCategories: { ...this.unsafeCategories }, unsafeWitnesses: { ...this.unsafeWitnesses },
      maximumConservativeEmptyMs: views.reduce((maximum, view) => view.emptyAt === null ? maximum : Math.max(maximum, at - view.emptyAt), this.maximumConservativeEmptyMs),
      roomMetrics: [...this.states.values()].map(state => {
        const roomViews = views.filter(view => view.state === state);
        return { size: state.room.sources.length, eligibleViewers: roomViews.length, continuouslyAuthorisedViewers: roomViews.length,
          freshEligibleViewers: roomViews.filter(view => view.fresh).length, starvedEligibleViewers: roomViews.filter(view => view.starved).length,
          eligibleViewersRequiringUpdates: roomViews.filter(view => view.required).length,
          distinctRequiredViewersServed: roomViews.filter(view => view.required && view.served).length,
          requiredDeliveries: state.latencies.length, medianRequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.5) : null,
          p95RequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.95) : null,
          p99RequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.99) : null,
          maximumRequiredDeliveryLatencyMs: state.latencies.reduce((maximum, delay) => Math.max(maximum, delay), 0), scalarOracleChanges: state.events.length };
      }),
      viewerProgress: [...this.states.values()].map(state => ({ roomSize: state.room.sources.length, positions: [0, Math.floor(state.room.sources.length / 2), state.room.sources.length - 1]
        .map(index => { const view = this.views.get(state.room.sources[index].socketId)!; return { index, required: view.required, served: view.served, deliveries: view.deliveries,
          starved: view.starved, pending: view.pendingAt !== null, pendingAgeMs: view.pendingAt === null ? 0 : at - view.pendingAt }; }) })) };
  }
  dispose() {
    for (const state of this.states.values()) { state.events.length = 0; state.latencies.length = 0; state.populationBounds.clear(); }
    this.states.clear(); this.views.clear(); this.latencies.length = 0;
    for (const category of Object.keys(this.unsafeWitnesses) as (keyof typeof this.unsafeWitnesses)[]) delete this.unsafeWitnesses[category];
  }
  get resources() { return { oracleRooms: this.states.size, oracleViews: this.views.size, oracleLatencies: this.latencies.length }; }
}
