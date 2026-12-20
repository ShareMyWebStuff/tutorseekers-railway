import { ExpiryQueue } from "../auth/expiry-queue";
import type { RoomOccupancySnapshot } from "../notifications/room-store";
import type { RoomOccupancyClock } from "./room-occupancy";
import { isRoomTypingInput, roomTypingLimits, roomTypingTiming, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../../../shared/realtime/room-typing-events";
import { roomPresenceDisplayName } from "../../../shared/room-occupancy";
import { compareTypingAccounts, typingPresentation, TypingPopulationIndex, type TypingAccount, type TypingPresentation } from "./room-typing-population";

export type RoomTypingStamp = { revision: bigint; fingerprint?: string; idleUntil?: number; floor?: number; acceptedAt?: number; visible?: boolean; canPublish?: boolean;
  projection?: string; visibleUntil?: number; tokens?: number; tokenAt?: number };
export type RoomTypingSource = Readonly<{
  socketId: string; userId: string; sessionId: string; roomId: string; subscriptionId: string; fence: string;
  canSend: boolean; sessionExpiresAt: number; expiresAt: number | null;
  stamp: RoomTypingStamp; current(): boolean;
}>;
export type RoomTypingPayloads = { "chat:room:typing-changed": RoomTypingChanged };
type Cache = { snapshot: RoomOccupancySnapshot; until: number; grants: Map<string, RoomOccupancySnapshot["grants"][number]>;
  members: Map<string, RoomOccupancySnapshot["members"][number]>; blocks: Map<string, Set<string>>; ready: boolean; indexing?: Generator<void>;
  deniedUsers: Set<string>; deniedSessions: Set<string>; deniedPostingUsers: Set<string> };
type Activity = { source: RoomTypingSource; until: number; order: number };
type ActivityFact = Readonly<Activity & { activity: Activity }>;
type AbandonReason = "authority" | "policy" | "expiry" | "stop" | "view" | "departure" | "user" | "session" | "room" | "service" | "shutdown" | "superseded";
type RoomWork = { roomId: string; generation: number; cache?: Cache; deadline: number; run?: Generator<void>; settled?: boolean; abandonReason?: AbandonReason;
  withdraw?(activity: Activity): void };
export type RoomTypingClock = RoomOccupancyClock & Readonly<{
  setImmediate?(callback: () => void): ReturnType<typeof setImmediate> | number;
  clearImmediate?(handle: ReturnType<typeof setImmediate> | number): void;
}>;
const key = (value: Pick<RoomTypingSource, "userId" | "sessionId" | "fence">) => JSON.stringify([value.userId, value.sessionId, value.fence]);

/** No SQL or durable signals. The existing occupancy authority owner supplies
 * exact-view snapshots; positive activity cannot refresh those snapshots. */
export function createRoomTypingManager(options: {
  source(socketId: string): RoomTypingSource | undefined;
  sources(roomId: string): readonly RoomTypingSource[];
  emit<Event extends keyof RoomTypingPayloads>(socketId: string, event: Event, value: RoomTypingPayloads[Event]): void;
  isHealthy(): boolean;
  clock?: RoomTypingClock;
  maxSources?: number;
}) {
  const clock: RoomTypingClock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) };
  if (!!clock.setImmediate !== !!clock.clearImmediate) throw new Error("Room typing immediate hooks must be paired.");
  const maxSources = options.maxSources ?? roomTypingLimits.maximumSources;
  if (!Number.isSafeInteger(maxSources) || maxSources <= 0 || maxSources > roomTypingLimits.maximumSources) throw new Error("Invalid room typing limits.");
  const caches = new Map<string, Cache>(), activities = new Map<RoomTypingStamp, Activity>(), byRoom = new Map<string, Set<Activity>>();
  const roomAccounts = new Map<string, Map<string, number>>();
  const views = new Map<RoomTypingStamp, string>(), accounts = new Map<string, { views: Set<RoomTypingStamp>; tokens: number; at: number }>();
  const pending = new Set<string>(), ready = new Set<string>(), work = new Map<string, RoomWork>(), running = new Map<string, RoomWork>(), turns: RoomWork[] = [], expiries = new ExpiryQueue<Activity>();
  let stopped = false, order = 0, timer: ReturnType<RoomOccupancyClock["setTimeout"]> | undefined, coalesce: ReturnType<RoomOccupancyClock["setTimeout"]> | undefined;
  let immediate: ReturnType<typeof setImmediate> | number | ReturnType<RoomOccupancyClock["setTimeout"]> | undefined, pumping = false;
  const counts = { incoming: 0, accepted: 0, rejected: 0, outgoing: 0, coalesced: 0, expired: 0, databaseOperations: 0,
    processingTurns: 0, maximumSynchronousMs: 0, yielded: 0, maximumPending: 0, maximumActive: 0,
    sourceValidations: 0, accountNormalizations: 0, populationSorts: 0, viewerCalculations: 0,
    startedPublicationPasses: 0, completedPublicationPasses: 0, abandonedPublicationPasses: 0, authorityIndexRejections: 0 };
  const abandonedPublicationReasons: Record<AbandonReason, number> = { authority: 0, policy: 0, expiry: 0, stop: 0, view: 0, departure: 0,
    user: 0, session: 0, room: 0, service: 0, shutdown: 0, superseded: 0 };
  const now = () => clock.now();
  const accountFor = (source: RoomTypingSource) => {
    let account = accounts.get(source.userId);
    if (!account) { account = { views: new Set(), tokens: 12, at: now() }; accounts.set(source.userId, account); }
    account.views.add(source.stamp); views.set(source.stamp, source.userId); return account;
  };
  const cacheFor = (roomId: string) => { const cache = caches.get(roomId); return cache?.ready && cache.until > now() && (cache.snapshot.expiresAt === null || cache.snapshot.expiresAt > now()) ? cache : undefined; };
  const authority = (source: RoomTypingSource, cache: Cache) => {
    const grant = cache.grants.get(key(source));
    return source.current() && source.sessionExpiresAt > now() && (source.expiresAt === null || source.expiresAt > now())
      && grant && grant.sessionExpiresAt > now() && cache.members.has(source.userId) ? grant : undefined;
  };
  const canPublish = (source: RoomTypingSource, cache: Cache) => {
    const grant = authority(source, cache), member = cache.members.get(source.userId);
    return !!grant && !cache.deniedPostingUsers.has(source.userId) && grant.canSend === true && source.canSend && member?.shareRoomPresence === true && member.shareRoomTyping === true;
  };
  const currentActivity = (activity: Activity, cache: Cache) => {
    const previous = activity.source, source = options.source(previous.socketId);
    // Routine policy checks replace metadata without replacing an authorised
    // source. Retain the original current() closure as well: a newer view can
    // never inherit a pre-invalidation activity, even with identical IDs.
    if (!previous.current() || !source || source.stamp !== previous.stamp || source.userId !== previous.userId || source.sessionId !== previous.sessionId
      || source.roomId !== previous.roomId || source.subscriptionId !== previous.subscriptionId || source.fence !== previous.fence || !canPublish(source, cache)) return false;
    activity.source = source;
    const grant = authority(source, cache)!;
    const bounded = Math.min(activity.until, source.sessionExpiresAt, source.expiresAt ?? Infinity, grant.sessionExpiresAt, cache.until, cache.snapshot.expiresAt ?? Infinity);
    if (bounded <= now()) return false;
    if (bounded < activity.until) { activity.until = bounded; expiries.set(activity, bounded); }
    return true;
  };
  const remove = (activity: Activity) => {
    if (activities.get(activity.source.stamp) !== activity) return;
    activities.delete(activity.source.stamp); expiries.delete(activity);
    running.get(activity.source.roomId)?.withdraw?.(activity);
    const room = byRoom.get(activity.source.roomId); room?.delete(activity); if (!room?.size) byRoom.delete(activity.source.roomId);
    const indexed = roomAccounts.get(activity.source.roomId), remaining = (indexed?.get(activity.source.userId) ?? 1) - 1;
    if (remaining) indexed!.set(activity.source.userId, remaining); else indexed?.delete(activity.source.userId);
    if (!indexed?.size) roomAccounts.delete(activity.source.roomId);
  };
  function arm() {
    if (timer !== undefined) clock.clearTimeout(timer); timer = undefined;
    if (stopped || !expiries.peek()) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      const dirty = new Set<string>();
      for (let count = 0; count < 500; count++) {
        const next = expiries.peek(); if (!next || next.deadline > now()) break;
        expiries.delete(next.key); const roomId = next.key.source.roomId; remove(next.key); counts.expired++; dirty.add(roomId);
      }
      // A combined frame expires at its first account deadline. Supply its
      // authorised replacement promptly rather than adding the dirty delay.
      for (const roomId of dirty) queue(roomId, true, false, true, "expiry");
      if (dirty.size) pump();
      arm();
    }, Math.max(0, expiries.peek()!.deadline - now()));
    if (typeof timer !== "number") timer.unref?.();
  }
  function* indexCache(cache: Cache): Generator<void> {
    for (const member of cache.snapshot.members) { cache.members.set(member.userId, member); yield; }
    for (const grant of cache.snapshot.grants) {
      if (!cache.deniedUsers.has(grant.userId) && !cache.deniedSessions.has(grant.sessionId)) cache.grants.set(key(grant), grant);
      yield;
    }
    for (const [first, second] of cache.snapshot.blockedPairs) {
      const a = cache.blocks.get(first) ?? new Set<string>(), b = cache.blocks.get(second) ?? new Set<string>();
      a.add(second); b.add(first); cache.blocks.set(first, a); cache.blocks.set(second, b); yield;
    }
    cache.ready = true; cache.indexing = undefined;
  }
  const currentWork = (entry: RoomWork) => !stopped && work.get(entry.roomId) === entry && caches.get(entry.roomId) === entry.cache;
  const settle = (entry: RoomWork | undefined, completed = false, reason: AbandonReason = "superseded") => {
    if (!entry?.run || entry.settled) return;
    entry.settled = true; entry.withdraw = undefined;
    if (completed) counts.completedPublicationPasses++;
    else { counts.abandonedPublicationPasses++; abandonedPublicationReasons[entry.abandonReason ?? reason]++; }
  };
  function publish(source: RoomTypingSource, cache: Cache | undefined, presentation: TypingPresentation) {
    if (!source.current()) return;
    const grant = cache && authority(source, cache), own = !!cache && options.isHealthy() && canPublish(source, cache);
    const { displayNames, additionalCount } = grant && options.isHealthy() ? presentation : { displayNames: [], additionalCount: 0 };
    const visible = displayNames.length > 0;
    if (source.stamp.idleUntil === undefined || source.stamp.visible === true && !visible || source.stamp.canPublish !== own) {
      source.stamp.idleUntil = Math.floor(grant && options.isHealthy()
        ? Math.min(now() + roomTypingTiming.clientExpiryMs, source.sessionExpiresAt, grant.sessionExpiresAt, source.expiresAt ?? Infinity, cache!.until, cache!.snapshot.expiresAt ?? Infinity)
        : now() + roomTypingTiming.clientExpiryMs);
    }
    // Exact, bounded presentation state, including only the earliest permitted
    // account deadline. A hidden transition cannot renew an unchanged view
    // after an unrelated viewer-policy extension. No population digest needed.
    const projection = JSON.stringify([displayNames, additionalCount, visible ? presentation.until : null]);
    const desired = visible ? Math.floor(Math.min(presentation.until, source.sessionExpiresAt, grant!.sessionExpiresAt, source.expiresAt ?? Infinity, cache!.until, cache!.snapshot.expiresAt ?? Infinity)) : undefined;
    if (desired !== undefined) source.stamp.visibleUntil = source.stamp.projection !== projection || source.stamp.fingerprint === undefined || source.stamp.visibleUntil === undefined
      ? desired : Math.min(source.stamp.visibleUntil, desired);
    source.stamp.projection = projection;
    const validUntil = visible ? source.stamp.visibleUntil! : source.stamp.idleUntil;
    const fingerprint = JSON.stringify([displayNames, additionalCount, own, validUntil]);
    source.stamp.visible = visible; source.stamp.canPublish = own; accountFor(source);
    if (source.stamp.fingerprint === fingerprint) { counts.coalesced++; return; }
    source.stamp.fingerprint = fingerprint;
    const value: RoomTypingChanged = { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: String(++source.stamp.revision), displayNames, additionalCount, canPublish: own, validUntil: Math.max(1, validUntil) };
    try { options.emit(source.socketId, "chat:room:typing-changed", value); counts.outgoing++; } catch { /* Optional activity cannot interrupt chat. */ }
  }
  function* calculate(entry: RoomWork): Generator<void> {
    const { roomId } = entry;
    const indexing = entry.cache?.indexing;
    if (indexing) while (!indexing.next().done) yield;
    const cache = cacheFor(roomId), live = options.sources(roomId);
    const authorityDeadline = cache ? Math.min(cache.until, cache.snapshot.expiresAt ?? Infinity) : Infinity;
    entry.deadline = authorityDeadline;
    const population = new Map<string, TypingAccount>(), active: ActivityFact[] = [];
    const facts = new Map<Activity, ActivityFact>(), admitted = new Map<string, ExpiryQueue<ActivityFact>>();
    let withdrawn = false, reconciled = false, index: TypingPopulationIndex | undefined, capturedExpiries: ExpiryQueue<ActivityFact> | undefined;
    const deadline = () => { entry.deadline = Math.min(authorityDeadline, capturedExpiries?.peek()?.deadline ?? Infinity); };
    entry.withdraw = activity => {
      const fact = facts.get(activity); if (!fact) return;
      facts.delete(activity); withdrawn = true; capturedExpiries?.delete(fact);
      const devices = admitted.get(fact.source.userId);
      if (devices?.delete(fact)) {
        index?.set(fact.source.userId, devices.peek() ? -devices.peek()!.deadline : undefined);
        if (!devices.size) admitted.delete(fact.source.userId);
      }
      // While rebuilding the stop-safe index there is no publication. Once
      // ready, the remaining captured sources restore the exact expiry fence.
      if (reconciled) deadline(); else entry.deadline = authorityDeadline;
    };
    const admit = (fact: ActivityFact) => {
      if (facts.get(fact.activity) !== fact) return;
      let devices = admitted.get(fact.source.userId);
      if (!devices) { devices = new ExpiryQueue<ActivityFact>(); admitted.set(fact.source.userId, devices); }
      devices.set(fact, -fact.until);
      index!.set(fact.source.userId, -devices.peek()!.deadline);
    };
    // A positive refresh may arrive while this bounded pass is yielding. Its
    // follow-up must not restart this pass or mutate its recovery order and
    // deadlines. New sources are collected by the next coalesced pass.
    const captured = [...byRoom.get(roomId) ?? []];
    let minimumOrder = Infinity;
    for (const activity of captured) {
      counts.sourceValidations++;
      if (activities.get(activity.source.stamp) !== activity) { yield; continue; }
      if (!cache || !options.isHealthy() || activity.until <= now() || !currentActivity(activity, cache)) remove(activity);
      else {
        const fact: ActivityFact = { activity, source: activity.source, until: activity.until, order: activity.order };
        facts.set(activity, fact); active.push(fact); minimumOrder = Math.min(minimumOrder, fact.order);
        if (!withdrawn) entry.deadline = Math.min(entry.deadline, fact.until);
        const userId = fact.source.userId, previous = population.get(userId);
        if (!previous) {
          counts.accountNormalizations++;
          population.set(userId, { userId, name: roomPresenceDisplayName(cache.members.get(userId)!.displayName), until: fact.until });
        } else if (fact.until > previous.until) population.set(userId, { ...previous, until: fact.until });
      }
      yield;
    }
    const named = [...population.values()].sort(compareTypingAccounts); counts.populationSorts++;
    let hasRecoveryExclusion = false;
    for (const source of live) { if ((source.stamp.floor ?? 0) > minimumOrder) hasRecoveryExclusion = true; yield; }
    // The ordinary no-stop path keeps its shared sorted-array queries. A stop
    // lazily upgrades this finite pass to one shared mutable index. Stops then
    // remove captured identities in O(log sources + log devices + log accounts),
    // including during the yielded rebuild; no viewer restarts at zero.
    function* reconcile(): Generator<void> {
      if (capturedExpiries) return;
      index ??= new TypingPopulationIndex(named);
      capturedExpiries = new ExpiryQueue<ActivityFact>();
      entry.deadline = authorityDeadline;
      for (const fact of active) {
        if (facts.get(fact.activity) === fact) {
          if (fact.until <= now()) entry.withdraw!(fact.activity);
          else { capturedExpiries.set(fact, fact.until); if (!hasRecoveryExclusion) admit(fact); }
        }
        yield;
      }
      reconciled = true; deadline();
    }
    const empty: TypingPresentation = { displayNames: [], additionalCount: 0, until: Infinity };
    if (!hasRecoveryExclusion) {
      const deadlines = [...named].sort((a, b) => a.until - b.until); counts.populationSorts++;
      for (const source of live) {
        if (withdrawn) yield* reconcile();
        if (entry.deadline <= now()) { yield; return; }
        counts.viewerCalculations++;
        publish(source, cache, cache ? index ? index.presentation(source.userId, cache.blocks.get(source.userId))
          : typingPresentation(named, deadlines, population, source.userId, cache.blocks.get(source.userId)) : empty);
        yield;
      }
    } else {
      // A recovery floor excludes pre-invalidation edits, including older
      // devices of an otherwise active account. Sweep sources/floors once;
      // indexed count/min/name queries replace per-viewer population scans.
      index = new TypingPopulationIndex(named);
      const ordered = [...active].sort((a, b) => b.order - a.order);
      const viewers = [...live].sort((a, b) => (b.stamp.floor ?? 0) - (a.stamp.floor ?? 0));
      let position = 0;
      for (const source of viewers) {
        const floor = source.stamp.floor ?? 0;
        while (position < ordered.length && ordered[position].order >= floor) {
          admit(ordered[position++]); yield;
        }
        if (withdrawn) yield* reconcile();
        if (entry.deadline <= now()) { yield; return; }
        counts.viewerCalculations++;
        publish(source, cache, cache ? index.presentation(source.userId, cache.blocks.get(source.userId)) : empty);
        yield;
      }
    }
    arm();
  }
  function requestTurn() {
    if (stopped || immediate !== undefined || !turns.length && !ready.size) return;
    const callback = () => { immediate = undefined; pump(); };
    // Production yields through the event loop, not a microtask chain. Legacy
    // deterministic clocks can model that same ownership with a zero timer.
    immediate = clock.setImmediate ? clock.setImmediate(callback) : options.clock ? clock.setTimeout(callback, 0) : setImmediate(callback);
  }
  function pump() {
    if (stopped || pumping) return;
    pumping = true; const started = performance.now(); counts.processingTurns++;
    try {
      for (const roomId of ready) {
        if (running.size >= 4) break;
        if (running.has(roomId)) continue;
        ready.delete(roomId); const entry = work.get(roomId); if (!entry) continue;
        entry.run = calculate(entry); counts.startedPublicationPasses++; running.set(roomId, entry); turns.push(entry);
      }
      counts.maximumActive = Math.max(counts.maximumActive, running.size);
      const entry = turns.shift();
      if (entry) {
        let done = false, completed = false;
        for (let unit = 0; unit < 512; unit++) {
          if (!currentWork(entry)) { done = true; break; }
          if (entry.deadline <= now()) { queue(entry.roomId, true, true, true, "expiry"); done = true; break; }
          if (entry.run!.next().done) { done = completed = true; break; }
          if ((unit & 31) === 31 && performance.now() - started >= 8) break;
        }
        if (done) {
          settle(entry, completed);
          running.delete(entry.roomId);
          if (work.get(entry.roomId) === entry) {
            if (pending.has(entry.roomId) || ready.has(entry.roomId)) work.set(entry.roomId, replacement(entry.roomId, entry));
            else work.delete(entry.roomId);
          }
        } else { turns.push(entry); counts.yielded++; }
      }
    } finally {
      pumping = false; counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - started);
      requestTurn();
    }
  }
  const replacement = (roomId: string, previous?: RoomWork): RoomWork => ({ roomId, generation: (previous?.generation ?? 0) + 1, cache: caches.get(roomId), deadline: Infinity });
  function queue(roomId: string, prompt = false, startNow = true, supersede = true, reason: AbandonReason = "policy") {
    if (stopped) return;
    if (pending.has(roomId) || ready.has(roomId)) counts.coalesced++;
    const previous = work.get(roomId);
    // Positive input cannot make a currently authorised fact less private.
    // Finish its finite pass, then publish one fresh coalesced population.
    // Authority, removal and expiry paths still supersede work immediately.
    if (supersede || !previous || previous.cache !== caches.get(roomId)) {
      const active = running.get(roomId);
      // Keep only the first invalidation cause for a running pass. Aggregate
      // fixed-category counters never retain account or room identities.
      if (active && !active.settled) active.abandonReason ??= reason;
      work.set(roomId, replacement(roomId, previous));
    }
    if (prompt) {
      pending.delete(roomId); ready.add(roomId);
      if (!pending.size && coalesce !== undefined) { clock.clearTimeout(coalesce); coalesce = undefined; }
      if (!pumping && startNow) pump();
    } else if (!ready.has(roomId)) {
      pending.add(roomId);
      if (coalesce === undefined) {
        coalesce = clock.setTimeout(() => {
          coalesce = undefined;
          for (const id of pending) ready.add(id);
          pending.clear(); pump();
        }, roomTypingTiming.coalesceMs);
        if (typeof coalesce !== "number") coalesce.unref?.();
      }
    }
    counts.maximumPending = Math.max(counts.maximumPending, pending.size + ready.size);
  }
  const schedule = (roomId: string, reason: AbandonReason = "policy") => queue(roomId, false, true, true, reason);
  const schedulePositive = (roomId: string) => queue(roomId, false, true, false);
  const cancelImmediate = () => {
    if (immediate === undefined) return;
    if (clock.clearImmediate) clock.clearImmediate(immediate as ReturnType<typeof setImmediate> | number);
    else if (options.clock) clock.clearTimeout(immediate as ReturnType<RoomOccupancyClock["setTimeout"]>);
    else clearImmediate(immediate as ReturnType<typeof setImmediate>);
    immediate = undefined;
  };
  const cancelWork = (roomId: string) => {
    settle(running.get(roomId), false, "departure");
    pending.delete(roomId); ready.delete(roomId); work.delete(roomId); running.delete(roomId);
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i].roomId === roomId) turns.splice(i, 1);
    if (!pending.size && coalesce !== undefined) { clock.clearTimeout(coalesce); coalesce = undefined; }
    if (!ready.size && !turns.length) cancelImmediate();
  };
  const invalidateView = (source: RoomTypingSource) => {
    const activity = activities.get(source.stamp); if (activity) remove(activity);
    source.stamp.fingerprint = undefined; source.stamp.idleUntil = undefined; source.stamp.floor = order + 1;
    source.stamp.projection = undefined; source.stamp.visibleUntil = undefined; source.stamp.visible = false;
  };
  const reply = (callback: unknown, value: RoomTypingAcknowledgement) => { if (typeof callback === "function") { try { callback(value); } catch { /* Untrusted ack cannot disrupt chat. */ } } };
  return Object.freeze({
    updateRoom(roomId: string, snapshot: RoomOccupancySnapshot | null, observedAt: number) {
      if (stopped) return;
      const started = performance.now();
      if (!snapshot) { caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); }
      else {
        const cache: Cache = { snapshot, until: observedAt + 45_000, blocks: new Map(), members: new Map(), grants: new Map(), ready: false, deniedUsers: new Set(), deniedSessions: new Set(), deniedPostingUsers: new Set() };
        cache.indexing = indexCache(cache); caches.set(roomId, cache);
      }
      // Small initial/recovery confirmations retain same-turn delivery. Large
      // snapshot indexes and projections share the bounded room work owner.
      queue(roomId, true, true, true, "authority");
      counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - started);
    },
    changed(roomId: string) { schedule(roomId); },
    resynchronize(source: RoomTypingSource) { if (stopped) return; source.stamp.fingerprint = undefined; source.stamp.idleUntil = undefined; schedule(source.roomId, "view"); },
    start(socketId: string, input: unknown, callback?: unknown) {
      counts.incoming++;
      const reject = (value: RoomTypingAcknowledgement) => { counts.rejected++; reply(callback, value); };
      if (!isRoomTypingInput(input)) { reject({ ok: false, code: "INVALID_INPUT" }); return; }
      if (stopped || !options.isHealthy()) { reject({ ok: false, code: "UNAVAILABLE" }); return; }
      const source = options.source(socketId), cache = cacheFor(input.roomId);
      if (!source || source.roomId !== input.roomId || source.subscriptionId !== input.subscriptionId || !cache || !canPublish(source, cache)) {
        if (source?.roomId === input.roomId && source.subscriptionId === input.subscriptionId && !cache && caches.get(input.roomId)?.ready === false) counts.authorityIndexRejections++;
        reject({ ok: false, code: "NOT_AVAILABLE" }); return;
      }
      let activity = activities.get(source.stamp);
      if (activity && source.stamp.acceptedAt !== undefined && now() - source.stamp.acceptedAt < roomTypingTiming.minAcceptedRefreshMs) {
        reject({ ok: false, code: "RATE_LIMITED", retryAfterMs: Math.max(1, Math.ceil(roomTypingTiming.minAcceptedRefreshMs - (now() - source.stamp.acceptedAt))) }); return;
      }
      if (!activity && activities.size >= maxSources) { reject({ ok: false, code: "UNAVAILABLE" }); return; }
      const indexed = roomAccounts.get(source.roomId);
      if (!activity && !indexed?.has(source.userId) && (indexed?.size ?? 0) >= roomTypingLimits.maximumAccounts) { reject({ ok: false, code: "UNAVAILABLE" }); return; }
      source.stamp.tokens = Math.min(4, (source.stamp.tokens ?? 4) + Math.max(0, now() - (source.stamp.tokenAt ?? now())) / roomTypingTiming.minAcceptedRefreshMs); source.stamp.tokenAt = now();
      const account = accountFor(source); account.tokens = Math.min(12, account.tokens + Math.max(0, now() - account.at) / 500); account.at = now();
      if (source.stamp.tokens < 1 || account.tokens < 1) { reject({ ok: false, code: "RATE_LIMITED", retryAfterMs: Math.max(1, Math.ceil(Math.max((1 - source.stamp.tokens) * roomTypingTiming.minAcceptedRefreshMs, (1 - account.tokens) * 500))) }); return; }
      source.stamp.tokens--; account.tokens--;
      const acceptedAt = now(); source.stamp.acceptedAt = acceptedAt;
      // The shared bulk grant is the canonical read/send/consent authority.
      // Its fixed renewal has a safety margin; a second individual 30-second
      // deadline would expire at the instant its ordinary lookup is queued.
      const grant = authority(source, cache)!;
      const until = Math.min(acceptedAt + roomTypingTiming.serverExpiryMs, source.sessionExpiresAt, source.expiresAt ?? Infinity, cache.until, grant.sessionExpiresAt, cache.snapshot.expiresAt ?? Infinity);
      if (!activity) {
        activity = { source, until, order: ++order }; activities.set(source.stamp, activity);
        const room = byRoom.get(source.roomId) ?? new Set<Activity>(); room.add(activity); byRoom.set(source.roomId, room);
        const indexed = roomAccounts.get(source.roomId) ?? new Map<string, number>(); indexed.set(source.userId, (indexed.get(source.userId) ?? 0) + 1); roomAccounts.set(source.roomId, indexed);
      }
      else { activity.source = source; activity.until = until; activity.order = ++order; }
      expiries.set(activity, until); counts.accepted++; schedulePositive(source.roomId); arm(); reply(callback, { ok: true });
    },
    stopSource(socketId: string, input: unknown) {
      counts.incoming++;
      if (!isRoomTypingInput(input)) { counts.rejected++; return; }
      const source = options.source(socketId);
      if (!source || source.roomId !== input.roomId || source.subscriptionId !== input.subscriptionId) return;
      const activity = source && activities.get(source.stamp);
      if (!activity) return;
      // Withdrawal updates any captured population before further publication.
      // Preserve its cursor and coalesce one fresh follow-up for newer edits.
      remove(activity); counts.accepted++; schedulePositive(source.roomId); arm();
    },
    hide(source: RoomTypingSource) { if (stopped) return; invalidateView(source); schedule(source.roomId, "view"); arm(); },
    forget(source: RoomTypingSource) {
      if (stopped) return; invalidateView(source);
      const userId = views.get(source.stamp), account = userId === undefined ? undefined : accounts.get(userId);
      views.delete(source.stamp); account?.views.delete(source.stamp); if (account?.views.size === 0) accounts.delete(userId!);
      if (!options.sources(source.roomId).some(s => s.stamp !== source.stamp)) { caches.delete(source.roomId); cancelWork(source.roomId); }
      else schedule(source.roomId, "departure");
      arm();
    },
    invalidatePosting(roomId: string, userId: string) {
      if (stopped) return;
      const cache = caches.get(roomId);
      if (!cache?.snapshot.members.some(member => member.userId === userId)
        && !options.sources(roomId).some(source => source.userId === userId) && !roomAccounts.get(roomId)?.has(userId)) return;
      // Posting withdrawal leaves this participant's read/view grant intact.
      // The deny set also fences an unfinished bulk index using older facts.
      cache?.deniedPostingUsers.add(userId);
      for (const activity of [...byRoom.get(roomId) ?? []]) if (activity.source.userId === userId) remove(activity);
      schedule(roomId, "policy"); arm();
    },
    invalidateUser(userId: string, roomIds: readonly string[], exactMembership = false) {
      if (stopped) return;
      for (const roomId of roomIds) {
        const cache = caches.get(roomId);
        // A precise membership hint for an absent subject cannot affect the
        // captured activity/authority. Keep it out of pending work and denied
        // sets; real subjects retain the same immediate publication fence.
        if (exactMembership && !cache?.snapshot.members.some(member => member.userId === userId)
          && !options.sources(roomId).some(source => source.userId === userId) && !roomAccounts.get(roomId)?.has(userId)) continue;
        cache?.deniedUsers.add(userId);
        for (const [id, grant] of cache?.grants ?? []) if (grant.userId === userId) cache!.grants.delete(id);
        for (const source of options.sources(roomId)) if (source.userId === userId) invalidateView(source);
        schedule(roomId, "user");
      }
      arm();
    },
    invalidateSession(sessionId: string, roomIds: readonly string[]) {
      if (stopped) return;
      for (const roomId of roomIds) {
        const cache = caches.get(roomId);
        cache?.deniedSessions.add(sessionId);
        for (const [id, grant] of cache?.grants ?? []) if (grant.sessionId === sessionId) cache!.grants.delete(id);
        for (const source of options.sources(roomId)) if (source.sessionId === sessionId) invalidateView(source);
        schedule(roomId, "session");
      }
      arm();
    },
    invalidateRoom(roomId: string) { if (stopped) return; caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); schedule(roomId, "room"); arm(); },
    invalidateAll() { if (stopped) return; for (const roomId of new Set([...caches.keys(), ...byRoom.keys()])) { caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); schedule(roomId, "service"); } arm(); },
    getDiagnostics: () => Object.freeze({ ...counts, sources: activities.size, accountViews: views.size, accounts: accounts.size, rooms: caches.size, expiryEntries: expiries.size,
      abandonedPublicationReasons: Object.freeze({ ...abandonedPublicationReasons }),
      projectionCharacters: [...views.keys()].reduce((total, stamp) => total + (stamp.projection?.length ?? 0) + (stamp.fingerprint?.length ?? 0), 0),
      timerCount: Number(timer !== undefined) + Number(coalesce !== undefined), immediateCount: Number(immediate !== undefined), pending: pending.size + ready.size, active: running.size,
      accountIndexes: roomAccounts.size, roomWorkIndexes: work.size }),
    stop() {
      if (stopped) return; stopped = true;
      for (const entry of running.values()) settle(entry, false, "shutdown");
      if (timer !== undefined) clock.clearTimeout(timer); if (coalesce !== undefined) clock.clearTimeout(coalesce); cancelImmediate(); timer = coalesce = undefined;
      for (const stamp of views.keys()) { stamp.projection = stamp.fingerprint = undefined; stamp.visibleUntil = stamp.idleUntil = undefined; stamp.visible = false; stamp.canPublish = false; }
      caches.clear(); activities.clear(); byRoom.clear(); roomAccounts.clear(); views.clear(); accounts.clear(); pending.clear(); ready.clear(); work.clear(); running.clear(); turns.length = 0; expiries.clear();
    },
  });
}
