import type { RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";

type Room = { id: string; sources: RoomTypingSource[]; snapshot: RoomOccupancySnapshot; deadlines: number[]; authorityUntil: number };
type Minimum = { index: number; until: number };
type Population = { cutoff: number; count: number; minima: readonly Minimum[] };
type Fact = { at: number; active: readonly boolean[]; ordered: readonly number[]; sharing: readonly boolean[]; blocked: ReadonlyMap<number, ReadonlySet<number>>;
  minima: readonly Minimum[]; authorityUntil: number; revision: number; negativeRevision: number; own: readonly boolean[]; readable: readonly boolean[]; viewerUntil: readonly number[];
  capture: number; cohort: number; reconciled?: { revision: number; contributions: Map<number, number>; minima: Minimum[]; heap: MinimumHeap };
  coverage?: Map<number, { revision: number; contributions: Map<number, number>; minima: Minimum[] }>; coverageRevision?: number };
type Presentation = { names: string[]; count: number; own: boolean; until: number };
type State = { room: Room; active: readonly boolean[]; ordered: readonly number[]; sharing: readonly boolean[]; blocked: ReadonlyMap<number, ReadonlySet<number>>;
  revision: number; negativeRevision: number; events: Fact[]; latencies: number[];
  sourceActive: boolean[]; sourceOrder: number[]; sourceAllowed: boolean[]; viewerAllowed: boolean[]; roomAllowed: boolean;
  activationMinimum: number[]; accountSources: number[][]; authorityRevision: number; sourceOrdered: { index: number; account: number; order: number; until: number }[];
  serial: number; minimumCohort: number; accountOf: number[]; names: Map<number, string>; nameAccounts: Map<string, number>; nameOrder: number[]; firstOrder: Map<number, number>;
  populations: Population[]; own: readonly boolean[]; readable: readonly boolean[]; viewerUntil: readonly number[]; nextExpiry: number;
  capture: number; factCount: number; leases: { capture: number; until: number }[][];
  blockedSnapshot?: RoomOccupancySnapshot["blockedPairs"];
  grantsSnapshot: RoomOccupancySnapshot; grants: Map<string, RoomOccupancySnapshot["grants"][number]>; members: Map<string, RoomOccupancySnapshot["members"][number]> };
type View = { state: State; index: number; value: RoomTypingChanged; cursor: number; pending: number | null; pendingAt: number | null; required: boolean; served: boolean;
  deliveries: number; fresh: boolean; starved: boolean; lastAt: number; emptyAt: number | null; continuouslyAuthorized: boolean };
const sameNames = (first: readonly string[], second: readonly string[]) => first.length === second.length && first.every((name, index) => name === second[index]);
const required = (value: RoomTypingChanged, expected: Presentation) => !sameNames(value.displayNames, expected.names)
  || value.displayNames.length + value.additionalCount !== expected.count || value.canPublish !== expected.own
  || expected.count > 0 && value.validUntil !== expected.until;
const fulfilled = (value: RoomTypingChanged, expected: Presentation) => sameNames(value.displayNames, expected.names)
  && value.displayNames.length + value.additionalCount === expected.count && value.canPublish === expected.own
  && (expected.count === 0 || value.validUntil >= expected.until);
const percentile = (values: readonly number[], fraction: number) => values.length
  ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;
function threeMinima(values: ReadonlyMap<number, number>) {
  const result: Minimum[] = [];
  for (const [index, until] of values) { let position = 0; while (position < result.length && result[position].until <= until) position++;
    if (position < 3) { result.splice(position, 0, { index, until }); if (result.length > 3) result.pop(); } }
  return result;
}

// Independent lazy heap for fixture deadlines. It shares no implementation
// with the production population index and stores only three minima per cohort.
class MinimumHeap {
  private values: (Minimum & { version: number })[] = [];
  private current = new Map<number, number>();
  private version = 0;
  private push(value: Minimum & { version: number }) {
    let at = this.values.length; this.values.push(value);
    while (at) { const parent = (at - 1) >>> 1; if (this.values[parent].until <= value.until) break; this.values[at] = this.values[parent]; at = parent; }
    this.values[at] = value;
  }
  private pop() {
    const first = this.values[0], last = this.values.pop()!; if (!this.values.length) return first;
    let at = 0;
    while (at * 2 + 1 < this.values.length) { let child = at * 2 + 1; if (child + 1 < this.values.length && this.values[child + 1].until < this.values[child].until) child++;
      if (this.values[child].until >= last.until) break; this.values[at] = this.values[child]; at = child; }
    this.values[at] = last; return first;
  }
  set(index: number, until: number) { const version = ++this.version; this.current.set(index, version); this.push({ index, until, version }); }
  delete(index: number) { this.current.delete(index); }
  three() { const found: (Minimum & { version: number })[] = [];
    while (this.values.length && found.length < 3) { const next = this.pop(); if (this.current.get(next.index) === next.version) found.push(next); }
    for (const value of found) this.push(value); return found.map(({ index, until }) => ({ index, until })); }
}

/** Independent source-lease timelines and activation cutoffs model non-monotonic
 * presentations. Cohorts and pending targets are shared between viewers; no
 * complete population is retained per viewer. Consumed facts are pruned after
 * every continuously authorised reader has passed them. */
export class TypingTransitionOracle {
  private readonly states = new Map<string, State>();
  private readonly views = new Map<string, View>();
  private readonly latencies: number[] = [];
  private unsafeFrames = 0;
  private duplicateFrames = 0;
  private maximumExpiredGapMs = 0;
  private minimumRemainingMs = Infinity;
  private maximumDeliveredDelayMs = 0;
  private maximumCancelledRequirementDelayMs = 0;
  private maximumSimultaneousStarved = 0;
  private conservativeEmptyFrames = 0;
  private maximumConservativeEmptyMs = 0;
  private readonly unsafeCategories = { protocol: 0, identity: 0, participant: 0, aggregate: 0, expired: 0, deadline: 0, duplicate: 0 };
  private readonly unsafeWitnesses: Partial<Record<keyof TypingTransitionOracle["unsafeCategories"], {
    at: number; viewerIndex: number; presentedNames: readonly string[]; presentedCount: number; expectedCount: number;
    presentedUntil: number; currentUntil: number; negativeRevision: number;
  }>> = {};
  constructor(rooms: readonly Room[], latest: ReadonlyMap<string, { at: number; value: RoomTypingChanged }>, private readonly clock?: () => number) {
    for (const room of rooms) {
      const sharing = new Map(room.snapshot.members.map(member => [member.userId, member.shareRoomPresence && member.shareRoomTyping === true]));
      const accounts = new Map<string, number>(), accountOf = room.sources.map((source, index) => { if (!accounts.has(source.userId)) accounts.set(source.userId, index); return accounts.get(source.userId)!; });
      const accountSources = room.sources.map(() => [] as number[]); accountOf.forEach((account, index) => accountSources[account].push(index));
      const state: State = { room, active: room.sources.map(() => true), ordered: room.sources.map((_, index) => index),
        sharing: room.sources.map(source => sharing.get(source.userId) === true),
        blocked: new Map(), revision: 0, negativeRevision: 0, events: [], latencies: [], sourceActive: room.sources.map(() => true),
        sourceOrder: room.sources.map(() => 1), sourceAllowed: room.sources.map(() => true), viewerAllowed: room.sources.map(() => true), roomAllowed: true,
        activationMinimum: room.sources.map(() => Infinity), accountSources, authorityRevision: 0, sourceOrdered: [],
        serial: 1, minimumCohort: 1, accountOf, names: new Map(), nameAccounts: new Map(), nameOrder: [], firstOrder: new Map(), populations: [], own: [], readable: [], viewerUntil: [], nextExpiry: Infinity,
        capture: 0, factCount: 0, leases: room.sources.map(() => []),
        grantsSnapshot: room.snapshot, grants: new Map(), members: new Map() };
      this.states.set(room.id, state);
      room.sources.forEach((source, index) => this.views.set(source.socketId, { state, index, value: latest.get(source.socketId)!.value,
        cursor: 0, pending: null, pendingAt: null, required: false, served: false, deliveries: 0, fresh: false, starved: false, lastAt: latest.get(source.socketId)!.at, emptyAt: null, continuouslyAuthorized: true }));
      this.indexAuthority(state);
    }
  }
  private indexAuthority(state: State) {
    state.revision++; state.authorityRevision++;
    state.grantsSnapshot = state.room.snapshot;
    state.grants = new Map(state.room.snapshot.grants.map(grant => [`${grant.userId}\0${grant.sessionId}\0${grant.fence}`, grant]));
    state.members = new Map(state.room.snapshot.members.map(member => [member.userId, member]));
    for (const [index, source] of state.room.sources.entries()) state.names.set(state.accountOf[index], state.members.get(source.userId)?.displayName ?? `Member ${String(index).padStart(4, "0")}`);
    state.nameAccounts = new Map([...state.names].map(([index, name]) => [name, index]));
    state.nameOrder = [...state.names.keys()].sort((a, b) => state.names.get(a)!.localeCompare(state.names.get(b)!, "en") || a - b);
    if (state.blockedSnapshot !== state.room.snapshot.blockedPairs) {
      const accounts = new Map(state.room.sources.map((source, index) => [source.userId, state.accountOf[index]])), blocks = new Map<number, Set<number>>();
      for (const [first, second] of state.room.snapshot.blockedPairs) {
        const a = accounts.get(first), b = accounts.get(second); if (a === undefined || b === undefined) continue;
        for (const [owner, peer] of [[a, b], [b, a]]) { const entries = blocks.get(owner) ?? new Set<number>(); entries.add(peer); blocks.set(owner, entries); }
      }
      state.blocked = blocks; state.blockedSnapshot = state.room.snapshot.blockedPairs; state.negativeRevision++; state.minimumCohort = state.serial;
    }
  }
  setActive(roomId: string, index: number, active: boolean, at: number) {
    const state = this.states.get(roomId)!;
    if (state.sourceActive[index] !== active) {
      state.sourceActive[index] = active; state.revision++;
      if (active) { state.sourceOrder[index] = ++state.serial; state.activationMinimum[index] = Infinity; }
      else this.withdraw(state, index);
    }
    this.capture(roomId, at);
  }
  consent(roomId: string, index: number, sharing: boolean, at: number) {
    const state = this.states.get(roomId)!, account = state.accountOf[index];
    state.sharing = state.sharing.map((value, position) => state.accountOf[position] === account ? sharing : value); state.revision++;
    if (!sharing) for (let source = 0; source < state.sourceActive.length; source++) if (state.accountOf[source] === account) state.sourceActive[source] = false;
    state.negativeRevision++; state.authorityRevision++; state.minimumCohort = state.serial; this.capture(roomId, at);
  }
  block(roomId: string, first: number, second: number, blocked: boolean, at: number) {
    const state = this.states.get(roomId)!, a = state.accountOf[first], b = state.accountOf[second], next = new Map(state.blocked);
    for (const [owner, peer] of [[a, b], [b, a]]) { const entries = new Set(next.get(owner)); if (blocked) entries.add(peer); else entries.delete(peer); next.set(owner, entries); }
    state.blocked = next; state.revision++; state.negativeRevision++; state.authorityRevision++; state.minimumCohort = state.serial; this.capture(roomId, at);
  }
  sourceAuthority(roomId: string, index: number, authorized: boolean, at: number) { const state = this.states.get(roomId)!;
    state.sourceAllowed[index] = authorized; if (!authorized) state.sourceActive[index] = false;
    state.revision++; state.negativeRevision++; state.authorityRevision++; state.minimumCohort = state.serial; this.capture(roomId, at); }
  viewerAuthority(roomId: string, index: number, authorized: boolean, at: number) { const state = this.states.get(roomId)!;
    state.viewerAllowed[index] = authorized; if (!authorized) this.views.get(state.room.sources[index].socketId)!.continuouslyAuthorized = false;
    state.revision++; state.negativeRevision++; state.authorityRevision++; state.minimumCohort = state.serial; this.capture(roomId, at); }
  roomAuthority(roomId: string, authorized: boolean, at: number) { const state = this.states.get(roomId)!;
    state.roomAllowed = authorized; if (!authorized) { state.sourceActive.fill(false); for (const view of this.views.values()) if (view.state === state) view.continuouslyAuthorized = false; }
    state.revision++; state.negativeRevision++; state.authorityRevision++; state.minimumCohort = state.serial; this.capture(roomId, at); }
  capture(roomId: string, at: number, epoch = this.clock?.()) {
    const state = this.states.get(roomId); if (!state) return;
    state.capture++;
    if (state.grantsSnapshot !== state.room.snapshot) this.indexAuthority(state);
    const own: boolean[] = [], readable: boolean[] = [], viewerUntil: number[] = [], active: { index: number; account: number; order: number; until: number }[] = [];
    state.nextExpiry = Infinity;
    for (const [index, source] of state.room.sources.entries()) {
      const grant = state.grants.get(`${source.userId}\0${source.sessionId}\0${source.fence}`), member = state.members.get(source.userId);
      const until = Math.min(source.sessionExpiresAt, source.expiresAt ?? Infinity, grant?.sessionExpiresAt ?? -Infinity, state.room.authorityUntil, state.room.snapshot.expiresAt ?? Infinity);
      readable[index] = state.roomAllowed && state.viewerAllowed[index] && source.current() && !!grant && !!member && (epoch === undefined || until > epoch);
      own[index] = readable[index] && state.sourceAllowed[index] && source.canSend && grant?.canSend === true && state.sharing[index] && member?.shareRoomPresence === true && member.shareRoomTyping === true;
      viewerUntil[index] = until;
      if (readable[index]) state.nextExpiry = Math.min(state.nextExpiry, until);
      if (state.sourceActive[index] && (!own[index] || epoch !== undefined && state.room.deadlines[index] <= epoch)) { state.sourceActive[index] = false; state.revision++; this.withdraw(state, index); }
      if (!readable[index]) this.views.get(source.socketId)!.continuouslyAuthorized = false;
      if (state.sourceActive[index]) { const deadline = Math.min(state.room.deadlines[index], until); state.nextExpiry = Math.min(state.nextExpiry, deadline);
        active.push({ index, account: state.accountOf[index], order: state.sourceOrder[index], until: deadline }); }
      const lease = state.sourceActive[index] ? Math.min(state.room.deadlines[index], until) : 0;
      if (lease > 0) state.activationMinimum[index] = Math.min(state.activationMinimum[index], lease);
      if (state.leases[index].at(-1)?.until !== lease) state.leases[index].push({ capture: state.capture, until: lease });
    }
    active.sort((a, b) => a.order - b.order || a.index - b.index);
    state.sourceOrdered = active;
    const contributions = new Map<number, number>(), heap = new MinimumHeap();
    state.firstOrder = new Map(); state.populations = [];
    for (let position = 0; position < active.length; position++) {
      const source = active[position], previous = contributions.get(source.account);
      if (previous === undefined) {
        state.firstOrder.set(source.account, source.order);
      }
      if (previous === undefined || source.until > previous) { contributions.set(source.account, source.until); heap.set(source.account, source.until); }
      if (position + 1 === active.length || active[position + 1].order !== source.order) state.populations.push({ cutoff: source.order, count: contributions.size, minima: heap.three() });
    }
    const nextActive = state.room.sources.map((_, index) => contributions.has(index)), ordered = state.nameOrder.filter(index => contributions.has(index));
    if (nextActive.some((value, index) => value !== state.active[index])) state.active = nextActive;
    if (ordered.length !== state.ordered.length || ordered.some((value, index) => value !== state.ordered[index])) state.ordered = ordered;
    if (own.some((value, index) => value !== state.own[index]) || own.length !== state.own.length) state.own = own;
    if (readable.some((value, index) => value !== state.readable[index]) || readable.length !== state.readable.length) state.readable = readable;
    if (viewerUntil.some((value, index) => value !== state.viewerUntil[index]) || viewerUntil.length !== state.viewerUntil.length) { state.viewerUntil = viewerUntil; state.revision++; state.authorityRevision++; }
    const minima = [...state.blocked.values()].some(blocked => blocked.size)
      ? [...contributions].map(([index, until]) => ({ index, until })).sort((a, b) => a.until - b.until)
      : state.populations.at(-1)?.minima ?? [];
    const previous = state.events.at(-1);
    if (previous && previous.revision === state.revision && previous.authorityUntil === state.room.authorityUntil
      && previous.own === state.own && previous.readable === state.readable && previous.viewerUntil === state.viewerUntil
      && previous.minima.length === minima.length && minima.every((value, index) => value.index === previous.minima[index].index && value.until === previous.minima[index].until)) return;
    state.events.push({ at, active: state.active, ordered: state.ordered, sharing: state.sharing, blocked: state.blocked,
      minima, authorityUntil: state.room.authorityUntil, revision: state.revision, negativeRevision: state.negativeRevision, own: state.own, readable: state.readable, viewerUntil: state.viewerUntil,
      capture: state.capture, cohort: state.serial });
    state.factCount++;
  }
  private presentation(view: View, fact: Fact): Presentation {
    const account = view.state.accountOf[view.index], blocked = fact.blocked.get(account), count = fact.ordered.length - Number(fact.active[account])
      - [...blocked ?? []].filter(index => fact.active[index]).length;
    const names: string[] = [], maximumNames = count >= 4 ? 2 : 3;
    for (const index of fact.ordered) {
      if (index !== account && !blocked?.has(index)) names.push(view.state.names.get(index)!);
      if (names.length === Math.min(count, maximumNames)) break;
    }
    const minimum = fact.minima.find(value => value.index !== account && !blocked?.has(value.index))?.until ?? Infinity;
    return { names: fact.readable[view.index] ? names : [], count: fact.readable[view.index] ? count : 0, own: fact.own[view.index], until: Math.floor(Math.min(minimum, fact.viewerUntil[view.index])) };
  }
  private capturedSourceUntil(state: State, fact: Fact, index: number) {
    if (!state.sourceActive[index] || state.sourceOrder[index] > fact.cohort) return 0;
    const history = state.leases[index]; let lower = 0, upper = history.length;
    while (lower < upper) { const middle = (lower + upper) >>> 1; if (history[middle].capture <= fact.capture) lower = middle + 1; else upper = middle; }
    let captured = history[lower - 1]?.until ?? 0; if (captured <= 0) return 0;
    // Later authority tightening lowers the old requirement permanently;
    // ordinary refreshes do not move its captured renewal goal forward.
    for (let position = lower; position < history.length; position++) if (history[position].until > 0) captured = Math.min(captured, history[position].until);
    const source = state.room.sources[index], grant = state.grants.get(`${source.userId}\0${source.sessionId}\0${source.fence}`);
    return Math.min(captured, source.sessionExpiresAt, source.expiresAt ?? Infinity, grant?.sessionExpiresAt ?? -Infinity, state.room.authorityUntil, state.room.snapshot.expiresAt ?? Infinity);
  }
  private withdraw(state: State, index: number) {
    const account = state.accountOf[index];
    for (const fact of state.events) {
      const population = fact.reconciled;
      if (!population || population.revision !== state.authorityRevision || state.sourceOrder[index] > fact.cohort || !population.contributions.has(account)) continue;
      let until = 0; for (const source of state.accountSources[account]) until = Math.max(until, this.capturedSourceUntil(state, fact, source));
      if (until === (population.contributions.get(account) ?? 0)) continue;
      if (until > 0) { population.contributions.set(account, until); population.heap.set(account, until); }
      else { population.contributions.delete(account); population.heap.delete(account); }
      population.minima = population.heap.three();
    }
  }
  private reconciled(view: View, fact: Fact): Presentation {
    const state = view.state, current = state.events.at(-1)!, account = state.accountOf[view.index], blocked = current.blocked.get(account);
    if (fact.reconciled?.revision !== state.authorityRevision) {
      const contributions = new Map<number, number>();
      for (let index = 0; index < state.room.sources.length; index++) {
        const until = this.capturedSourceUntil(state, fact, index); if (until <= 0) continue;
        contributions.set(state.accountOf[index], Math.max(contributions.get(state.accountOf[index]) ?? -Infinity, until));
      }
      const heap = new MinimumHeap(); for (const [index, until] of contributions) heap.set(index, until);
      fact.reconciled = { revision: state.authorityRevision, contributions, minima: heap.three(), heap }; fact.coverage?.clear();
    }
    const population = fact.reconciled, count = population.contributions.size - Number(population.contributions.has(account))
      - [...blocked ?? []].filter(index => population.contributions.has(index)).length;
    const names: string[] = [];
    for (const index of state.ordered) { if (population.contributions.has(index) && index !== account && !blocked?.has(index)) names.push(state.names.get(index)!); if (names.length === Math.min(count, count >= 4 ? 2 : 3)) break; }
    let minimum = population.minima.find(value => value.index !== account && !blocked?.has(value.index))?.until ?? Infinity;
    if (minimum === Infinity && count) for (const [index, until] of population.contributions) if (index !== account && !blocked?.has(index)) minimum = Math.min(minimum, until);
    return { names: current.readable[view.index] ? names : [], count: current.readable[view.index] ? count : 0,
      own: current.own[view.index], until: Math.floor(Math.min(minimum, fact.viewerUntil[view.index], current.viewerUntil[view.index])) };
  }
  private covers(view: View, fact: Fact, value: RoomTypingChanged, cutoff: number) {
    const target = this.reconciled(view, fact);
    if (fulfilled(value, target)) return true;
    if (cutoff < fact.cohort || value.canPublish !== target.own || value.displayNames.length + value.additionalCount < target.count) return false;
    const state = view.state, account = state.accountOf[view.index], blocked = state.events.at(-1)!.blocked.get(account);
    fact.coverage ??= new Map(); if (fact.coverageRevision !== state.revision) { fact.coverage.clear(); fact.coverageRevision = state.revision; }
    let extra = fact.coverage.get(cutoff);
    if (extra?.revision !== state.revision) {
      const contributions = new Map<number, number>();
      let lower = 0, upper = state.sourceOrdered.length;
      while (lower < upper) { const middle = (lower + upper) >>> 1; if (state.sourceOrdered[middle].order <= fact.cohort) lower = middle + 1; else upper = middle; }
      for (let position = lower; position < state.sourceOrdered.length && state.sourceOrdered[position].order <= cutoff; position++) {
        const source = state.sourceOrdered[position]; if (fact.reconciled!.contributions.has(source.account)) continue;
        contributions.set(source.account, Math.max(contributions.get(source.account) ?? -Infinity, state.activationMinimum[source.index]));
      }
      extra = { revision: state.revision, contributions, minima: threeMinima(contributions) }; fact.coverage.set(cutoff, extra);
    }
    let minimum = extra.minima.find(value => value.index !== account && !blocked?.has(value.index))?.until ?? Infinity;
    if (minimum === Infinity && extra.contributions.size) for (const [index, until] of extra.contributions) if (index !== account && !blocked?.has(index)) minimum = Math.min(minimum, until);
    return value.validUntil >= Math.min(target.until, minimum);
  }
  private pending(view: View) {
    const latest = view.state.events.at(-1)!;
    // A transient input that coalesces back to the exact delivered projection
    // requires no duplicate frame. A genuinely missed >1s correction remains
    // a sticky failure even when a later input happens to restore that value.
    if (!required(view.value, this.presentation(view, latest))) {
      if (view.pendingAt !== null) { const age = Math.max(0, latest.at - view.pendingAt);
        this.maximumCancelledRequirementDelayMs = Math.max(this.maximumCancelledRequirementDelayMs, age); if (age > 1_000) view.starved = true; }
      view.cursor = view.state.events.length; view.pending = view.pendingAt = null;
      if (!view.deliveries && !view.starved) view.required = false;
      return;
    }
    if (view.pending !== null) return;
    for (let index = view.cursor; index < view.state.events.length; index++) {
      if (required(view.value, this.reconciled(view, view.state.events[index]))) {
        view.pending = index; view.pendingAt = view.state.events[index].at; view.required = true; return;
      }
      view.cursor = index + 1;
    }
  }
  receive(socketId: string, value: RoomTypingChanged, at: number, epoch: number) {
    const view = this.views.get(socketId); if (!view) { this.unsafeFrames++; return; }
    if (view.state.nextExpiry <= epoch) this.capture(view.state.room.id, at, epoch);
    const source = view.state.room.sources[view.index], current = view.state.events.at(-1)!;
    if (!isRoomTypingChanged(value) || value.roomId !== source.roomId || value.subscriptionId !== source.subscriptionId) { this.unsafeFrames++; this.unsafeCategories.protocol++; return; }
    const expected = this.presentation(view, current), count = value.displayNames.length + value.additionalCount;
    let safeCutoff = -1;
    const violation = (category: keyof typeof this.unsafeCategories) => {
      this.unsafeCategories[category]++;
      this.unsafeWitnesses[category] ??= { at, viewerIndex: view.index, presentedNames: value.displayNames.slice(0, 3), presentedCount: count,
        expectedCount: expected.count, presentedUntil: value.validUntil, currentUntil: expected.until, negativeRevision: current.negativeRevision };
    };
    if (value.canPublish && !expected.own) violation("identity");
    if (count > expected.count) violation("aggregate");
    if (value.displayNames.length > 0 && value.validUntil <= epoch) violation("expired");
    const account = view.state.accountOf[view.index];
    const invalidParticipant = new Set(value.displayNames).size !== value.displayNames.length || value.displayNames.some(name => {
        const index = view.state.nameAccounts.get(name) ?? -1;
        return index < 0 || index === account || !current.active[index] || !current.sharing[index] || current.blocked.get(account)?.has(index) || !current.readable[view.index];
      });
    if (invalidParticipant) violation("participant");
    let unsafe = invalidParticipant || value.canPublish && !expected.own || count > expected.count || value.displayNames.length > 0 && value.validUntil <= epoch;
    if (count > 0) {
      // A captured cohort contains exactly those still-live source activations
      // that existed at its cutoff. Stops remove them from EVERY candidate;
      // restarts have a newer serial and cannot inherit an older cohort.
      // Account MAX/source deadlines and viewer MIN are independent of manager
      // state. Security fences discard earlier cutoffs, unlike ordinary stops.
      const currentCap = current.viewerUntil[view.index], state = view.state, blocked = current.blocked.get(account);
      let safeBound = false;
      const countAt = (index: number) => { const population = state.populations[index];
        return population.count - Number((state.firstOrder.get(account) ?? Infinity) <= population.cutoff)
          - [...blocked ?? []].filter(index => (state.firstOrder.get(index) ?? Infinity) <= population.cutoff).length; };
      let lower = 0, upper = state.populations.length;
      while (lower < upper) { const middle = (lower + upper) >>> 1; if (countAt(middle) < count) lower = middle + 1; else upper = middle; }
      for (let index = lower; index < state.populations.length && countAt(index) === count; index++) {
        const population = state.populations[index], maximumCutoff = state.populations[index + 1] ? state.populations[index + 1].cutoff - 1 : state.serial;
        if (maximumCutoff < state.minimumCohort) continue;
        const permittedNames: string[] = [];
        for (const index of state.ordered) { if ((state.firstOrder.get(index) ?? Infinity) <= population.cutoff && index !== account && !blocked?.has(index)) permittedNames.push(state.names.get(index)!);
          if (permittedNames.length === Math.min(count, count >= 4 ? 2 : 3)) break; }
        let minimum = population.minima.find(minimum => minimum.index !== account && !blocked?.has(minimum.index))?.until ?? Infinity;
        if (minimum === Infinity && count) {
          const entries = new Map<number, number>();
          for (const source of state.sourceOrdered) if (source.order <= population.cutoff && source.account !== account && !blocked?.has(source.account)) {
            entries.set(source.account, Math.max(entries.get(source.account) ?? -Infinity, source.until));
          }
          for (const until of entries.values()) minimum = Math.min(minimum, until);
        }
        if (sameNames(value.displayNames, permittedNames) && value.validUntil <= Math.floor(Math.min(minimum, currentCap))) { safeBound = true; safeCutoff = maximumCutoff; break; }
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
      let fulfilledAt = view.pending - 1;
      // Advance the proven frontier only. Never revisit every later fact while
      // an earlier requirement remains unmet; newly arrived actors stay due.
      for (let index = view.pending; index < view.state.events.length; index++) {
        if (unsafe || !this.covers(view, view.state.events[index], value, safeCutoff)) break;
        fulfilledAt = index;
      }
      if (fulfilledAt >= view.pending) {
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
    for (const state of this.states.values()) if (state.nextExpiry <= epoch) this.capture(state.room.id, at, epoch);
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
    // Once every continuously authorised reader has passed a fact, no future
    // requirement can refer to it. Preserve the last fact and the one preceding
    // each retained source-lease lookup; do not retain the whole workload log.
    for (const state of this.states.values()) {
      const roomViews = [...this.views.values()].filter(view => view.state === state && view.continuouslyAuthorized);
      const first = roomViews.reduce((minimum, view) => Math.min(minimum, view.pending ?? view.cursor), state.events.length - 1);
      if (first > 0) {
        state.events.splice(0, first);
        for (const view of this.views.values()) if (view.state === state) { view.cursor = Math.max(0, view.cursor - first); if (view.pending !== null) view.pending = Math.max(0, view.pending - first); }
        const oldest = state.events[0].capture;
        for (const history of state.leases) { let keep = 0; while (keep + 1 < history.length && history[keep + 1].capture <= oldest) keep++; if (keep) history.splice(0, keep); }
      }
    }
  }
  metrics(includePercentiles: boolean, at: number) {
    let pending = 0, maximumPendingDelay = 0;
    const allViews = [...this.views.values()], views = allViews.filter(view => view.continuouslyAuthorized);
    for (const view of views) {
      this.pending(view);
      if (view.pendingAt !== null) { pending++; maximumPendingDelay = Math.max(maximumPendingDelay, at - view.pendingAt); }
    }
    return { eligibleViewersRequiringUpdates: views.filter(view => view.required).length,
      distinctRequiredViewersServed: views.filter(view => view.required && view.served).length,
      freshEligibleViewers: views.filter(view => view.fresh).length, starvedEligibleViewers: views.filter(view => view.starved).length,
      maximumSimultaneousStarved: this.maximumSimultaneousStarved,
      pendingRequiredViewers: pending, maximumRequiredRenewalDelayMs: Math.max(this.maximumDeliveredDelayMs, maximumPendingDelay, this.maximumCancelledRequirementDelayMs),
      overdueRequiredViewers: views.filter(view => view.pendingAt !== null && at - view.pendingAt > 1_000).length,
      continuouslyAuthorisedViewers: views.length, excludedViewers: allViews.length - views.length,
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
          activeTypingAccounts: state.ordered.length,
          freshEligibleViewers: roomViews.filter(view => view.fresh).length, starvedEligibleViewers: roomViews.filter(view => view.starved).length,
          eligibleViewersRequiringUpdates: roomViews.filter(view => view.required).length,
          distinctRequiredViewersServed: roomViews.filter(view => view.required && view.served).length,
          requiredDeliveries: state.latencies.length, medianRequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.5) : null,
          p95RequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.95) : null,
          p99RequiredDeliveryLatencyMs: includePercentiles ? percentile(state.latencies, 0.99) : null,
          maximumRequiredDeliveryLatencyMs: state.latencies.reduce((maximum, delay) => Math.max(maximum, delay), 0), scalarOracleChanges: state.factCount,
          retainedOracleFacts: state.events.length, retainedSourceLeaseFacts: state.leases.reduce((total, entries) => total + entries.length, 0) };
      }),
      viewerProgress: [...this.states.values()].map(state => ({ roomSize: state.room.sources.length, positions: [0, Math.floor(state.room.sources.length / 2), state.room.sources.length - 1]
        .map(index => { const view = this.views.get(state.room.sources[index].socketId)!; return { index, continuouslyAuthorized: view.continuouslyAuthorized, required: view.required, served: view.served, deliveries: view.deliveries,
          starved: view.starved, pending: view.pendingAt !== null, pendingAgeMs: view.pendingAt === null ? 0 : at - view.pendingAt }; }) })) };
  }
  dispose() {
    for (const state of this.states.values()) { state.events.length = 0; state.latencies.length = 0; state.populations.length = 0; state.firstOrder.clear(); state.grants.clear(); state.members.clear(); state.names.clear(); state.nameAccounts.clear(); state.nameOrder.length = 0; state.leases.length = 0; }
    this.states.clear(); this.views.clear(); this.latencies.length = 0;
    for (const category of Object.keys(this.unsafeWitnesses) as (keyof typeof this.unsafeWitnesses)[]) delete this.unsafeWitnesses[category];
  }
  get resources() { return { oracleRooms: this.states.size, oracleViews: this.views.size, oracleLatencies: this.latencies.length }; }
}
