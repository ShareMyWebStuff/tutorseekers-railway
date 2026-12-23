import { roomTiming, roomTick } from "../room-timing.js";
import { setImmediate } from "node:timers/promises";
import type { AccountRole, RoomChangedEvent, RoomSubscriptionAcknowledgement, RoomUnavailableEvent } from "../../../shared/realtime";
import { isRoomSubscriptionInput, roomRealtimeTiming } from "../../../shared/realtime";
import { roomLookupLimit, type RoomPermissionState, type RoomNotificationStore } from "../notifications/room-store";
import { ExpiryQueue } from "../auth/expiry-queue";
import { createRoomOccupancyManager, type RoomOccupancyClock, type RoomOccupancyPayloads, type RoomOccupancySource, type RoomOccupancyStamp } from "./room-occupancy";
import type { RoomOccupancyCandidate, RoomOccupancySnapshot } from "../notifications/room-store";
import { isRoomOccupancyVisibility, isRoomParticipantsInput, type RoomParticipantsAcknowledgement, type RoomVisibilityAcknowledgement } from "../../../shared/realtime/room-occupancy-events";
import { createRoomTypingManager, type RoomTypingPayloads, type RoomTypingSource, type RoomTypingStamp } from "./room-typing";
import type { RoomMessageModerated } from "../../../shared/realtime/room-moderation-events";
import type { RoomModerationTarget } from "../notifications/room-moderation-store";
import type { RoomModerationDeliveryContext } from "../notifications/room-moderation-delivery";

type Identity = Readonly<{ socketId: string; userId: string; sessionId: string; role: AccountRole; isCurrent(): boolean }>;
type Acknowledge = (value: RoomSubscriptionAcknowledgement) => void;
type PendingAcknowledgement = Readonly<{ callback: Acknowledge; sequence: bigint }>;
type DeferredCheck = { at: number; force: boolean };
type View = { roomId: string; subscriptionId: string; revision: number; acknowledgements: Set<PendingAcknowledgement>; acknowledgementSequence: bigint; deferred?: DeferredCheck; state?: RoomPermissionState; postingRenewAt?: number; joined: boolean; unavailable: boolean; visible: boolean; noGrace: boolean; occupancy: RoomOccupancyStamp; typing: RoomTypingStamp };
type Source = { identity: Identity; view?: View; tokens: number; tokenAt: number; visibilityTokens: number; visibilityTokenAt: number };
type Entry = { view: View; revision: number; force: boolean; acknowledgementCeiling: bigint };
type Work = { queuedAt: number; key: string; roomId: string; userId: string; sessionId: string; entries: Map<Source, Entry> };
type Payloads = { "chat:room:reactions-reset":RoomChangedEvent; "chat:room:reactions-changed":RoomChangedEvent; "chat:room:pins-changed":RoomChangedEvent; "chat:room:mentions-reset":RoomChangedEvent; "chat:room:changed": RoomChangedEvent; "chat:room:access-changed": RoomChangedEvent; "chat:room:unavailable": RoomUnavailableEvent; "chat:room-message-moderated": RoomMessageModerated } & RoomOccupancyPayloads & RoomTypingPayloads;

/** Only active local views are indexed. One shared queue, indexed expiry heap
 * and timer serve every socket; no persistent-member fan-out or body lookup. */
export function createRoomSubscriptionManager(options: {
  lookupMany?: RoomNotificationStore["lookupMany"];
  lookup(roomId: string, userId: string, sessionId: string): Promise<RoomPermissionState | null>;
  emit<Event extends keyof Payloads>(socketId: string, event: Event, payload: Payloads[Event]): void;
  join(socketId: string, roomId: string): Promise<void>;
  leave(socketId: string, roomId: string): Promise<void>;
  isHealthy(): boolean;
  reactionsEnabled?: boolean;
  now?: () => number;
  concurrency?: number;
  queueMax?: number;
  maxSources?: number;
  permissionLeaseMs?: number;
  occupancyLookup?(roomId: string, candidates: readonly RoomOccupancyCandidate[]): Promise<RoomOccupancySnapshot | null>;
  occupancyClock?: RoomOccupancyClock;
}) {
  const now = options.now ?? Date.now, concurrency = options.concurrency ?? 4, queueMax = options.queueMax ?? 1_000;
  const maxSources = options.maxSources ?? 20_000, lease = options.permissionLeaseMs ?? roomRealtimeTiming.permissionLeaseMs;
  if (![concurrency, queueMax, maxSources, lease].every(value => Number.isSafeInteger(value) && value > 0) || concurrency > 8 || queueMax > 10_000 || maxSources > 20_000 || lease > 30_000) throw new Error("Invalid room subscription limits.");
  const sources = new Map<string, Source>(), byRoom = new Map<string, Set<Source>>(), byUser = new Map<string, Set<Source>>(), bySession = new Map<string, Set<Source>>();
  const pending = new Map<string, Work>(), running = new Set<string>(), expiries = new ExpiryQueue<Source>();
  let stopped = false, active = 0, admissionRevision = 0, urgentStarts = 0, timer: ReturnType<typeof setTimeout> | undefined, coalesce: ReturnType<typeof setTimeout> | undefined;
  let contentRecoveryActive: Promise<void> | undefined, contentRecoveryRequested = false;
  const counts = { received: 0, rejected: 0, queries: 0, outgoing: 0, maximumActive: 0, maximumPending: 0 };
  const visibilityCounts = { received: 0, accepted: 0, rateLimited: 0, rejected: 0 };
  const current = (source: Source, view = source.view, revision = view?.revision) => !stopped && !!view && sources.get(source.identity.socketId) === source && source.view === view && view.revision === revision && source.identity.isCurrent();
  const occupancySource = (source: Source): RoomOccupancySource | undefined => {
    const view = source.view, state = view?.state;
    if (!view || !state || !view.joined) return undefined;
    const revision = view.revision;
    return { ...source.identity, roomId: view.roomId, subscriptionId: view.subscriptionId, fence: state.fence, visible: view.visible, noGrace: view.noGrace,
      sessionExpiresAt: state.sessionExpiresAt, expiresAt: state.expiresAt, stamp: view.occupancy, current: () => current(source, view, revision) && !view.unavailable };
  };
  const typingSource = (source: Source): RoomTypingSource | undefined => {
    const view = source.view, state = view?.state;
    if (!view || !state || !view.joined) return undefined;
    const revision = view.revision;
    return { ...source.identity, roomId: view.roomId, subscriptionId: view.subscriptionId, fence: state.fence, stamp: view.typing,
      canSend: state.canSend, sessionExpiresAt: state.sessionExpiresAt, expiresAt: state.expiresAt,
      current: () => current(source, view, revision) && view.visible && !view.unavailable && view.occupancy.authorized === true && view.state?.fence === state.fence && view.state.canSend === state.canSend };
  };
  const roomTyping = createRoomTypingManager({ isHealthy: options.isHealthy, clock: options.occupancyClock,
    source: socketId => { const source = sources.get(socketId); return source && typingSource(source); },
    sources: roomId => [...byRoom.get(roomId) ?? []].flatMap(source => { const value = typingSource(source); return value ? [value] : []; }), emit: options.emit });
  const occupancy = options.occupancyLookup ? createRoomOccupancyManager({ lookup: options.occupancyLookup, isHealthy: options.isHealthy, clock: options.occupancyClock,
    sources: roomId => [...byRoom.get(roomId) ?? []].flatMap(source => { const value = occupancySource(source); return value ? [value] : []; }),
    emit: options.emit, onSnapshot: (roomId, snapshot, observedAt, confirmations = []) => {
      const confirmed = new Set(confirmations);
      for (const source of byRoom.get(roomId) ?? []) if (source.view && confirmed.has(source.view.occupancy)) {
        const projection = typingSource(source); if (projection) roomTyping.resynchronize(projection);
      }
      roomTyping.updateRoom(roomId, snapshot, observedAt);
    } }) : undefined;
  const index = (map: Map<string, Set<Source>>, key: string, source: Source) => { const entries = map.get(key) ?? new Set<Source>(); entries.add(source); map.set(key, entries); };
  const unindex = (map: Map<string, Set<Source>>, key: string, source: Source) => { const entries = map.get(key); entries?.delete(source); if (!entries?.size) map.delete(key); };
  const payload = (view: View): RoomChangedEvent => ({ version: 1, roomId: view.roomId, subscriptionId: view.subscriptionId });
  const emit = <Event extends keyof Payloads>(source: Source, view: View, event: Event, value: Payloads[Event]) => {
    if (!current(source, view)) return false;
    if ((event === "chat:room:changed" || event==="chat:room:mentions-reset") && (!options.isHealthy() || !view.state || view.state.sessionExpiresAt <= now() || view.state.expiresAt !== null && view.state.expiresAt <= now())) return false;
    try { const start = roomTick(); options.emit(source.identity.socketId, event, value); if (event === "chat:room:changed") roomTiming("emit", start); counts.outgoing++; return true; } catch { return false; /* HTTP remains authoritative. */ }
  };
  const acknowledge = (callback: Acknowledge, response: RoomSubscriptionAcknowledgement) => { try { callback(response); } catch { /* Untrusted acknowledgement handlers cannot break the queue. */ } };
  const rejectAcknowledgements = (view: View, code: "NOT_AVAILABLE" | "UNAVAILABLE", requests: readonly PendingAcknowledgement[] = [...view.acknowledgements]) => {
    const owned = requests.filter(request => view.acknowledgements.delete(request));
    for (const request of owned) acknowledge(request.callback, { ok: false, code });
  };
  const entryAcknowledgements = (entry: Entry) => [...entry.view.acknowledgements].filter(request => request.sequence <= entry.acknowledgementCeiling);
  const unrelate = (source: Source, view: View) => { for (const userId of view.state?.relatedUserIds ?? []) if (userId !== source.identity.userId) unindex(byUser, userId, source); };
  const leave = (source: Source, view: View, grace = false) => {
    const typingProjection = typingSource(source); if (typingProjection) roomTyping.forget(typingProjection);
    const projection = occupancySource(source); if (projection && !grace) occupancy?.hide(projection);
    view.revision++; view.deferred = undefined; unrelate(source, view); unindex(byRoom, view.roomId, source); expiries.delete(source);
    const key = JSON.stringify([view.roomId, source.identity.userId, source.identity.sessionId]), waiting = pending.get(key);
    waiting?.entries.delete(source); if (waiting?.entries.size === 0) pending.delete(key);
    if (pending.size === 0 && coalesce) { clearTimeout(coalesce); coalesce = undefined; }
    if (source.view === view) source.view = undefined;
    occupancy?.refresh(view.roomId);
    void options.leave(source.identity.socketId, view.roomId).catch(() => undefined);
    arm();
    // Retire all old indexes and the view before callbacks can subscribe again.
    rejectAcknowledgements(view, "NOT_AVAILABLE");
  };
  const unavailable = (source: Source, view: View, reason: "access" | "temporary", requests?: readonly PendingAcknowledgement[]) => {
    if (!current(source, view)) return;
    if (reason === "access" || !view.unavailable) emit(source, view, "chat:room:unavailable", { ...payload(view), reason });
    const typingProjection = typingSource(source); if (typingProjection) roomTyping.hide(typingProjection);
    view.unavailable = true;
    if (reason === "access") leave(source, view); else rejectAcknowledgements(view, "UNAVAILABLE", requests);
  };
  function schedule(source: Source, delay = lease) {
    const view = source.view;
    if (!view || stopped) return;
    const state = view.state;
    const deadline = Math.min(now() + delay, state?.sessionExpiresAt ?? Infinity, state?.expiresAt ?? Infinity, view.postingRenewAt ?? Infinity);
    expiries.set(source, view.deferred ? Math.min(view.deferred.at, deadline) : Math.max(now() + 10, deadline));
    arm();
  }
  function drainDue(budget: number, availableSlotsOnly = false) {
    const blocked: { source: Source; view: View; deferred: DeferredCheck; deadline: number }[] = [];
    let processed = 0;
    for (; processed < budget; processed++) {
      if (availableSlotsOnly && pending.size >= queueMax) break;
      const next = expiries.peek(); if (!next || next.deadline > now()) break;
      expiries.delete(next.key);
      const view = next.key.view;
      if (current(next.key, view)) {
        enqueue(next.key, false);
        if (view && current(next.key, view) && view.deferred && pending.size >= queueMax) {
          // Do not revisit one rejected anchor within this bounded turn.
          expiries.delete(next.key); blocked.push({ source: next.key, view, deferred: view.deferred, deadline: Math.min(next.deadline, view.deferred.at) });
        }
      } else if (view) leave(next.key, view);
    }
    for (const item of blocked) if (current(item.source, item.view) && item.view.deferred === item.deferred) expiries.set(item.source, item.deadline);
    return processed;
  }
  function arm() {
    if (timer) clearTimeout(timer); timer = undefined;
    if (stopped || !expiries.peek()) return;
    timer = setTimeout(() => {
      timer = undefined;
      drainDue(50);
      arm();
    }, pending.size >= queueMax && expiries.peek()!.deadline <= now() && expiries.peek()!.key.view?.deferred ? 1_000 : Math.max(0, expiries.peek()!.deadline - now()));
    timer.unref?.();
  }
  function enqueue(source: Source, force: boolean, callback?: Acknowledge) {
    const view = source.view;
    if (!current(source, view)) { if (callback) acknowledge(callback, { ok: false, code: "NOT_AVAILABLE" }); return; }
    force ||= view!.deferred?.force === true;
    let acknowledgement: PendingAcknowledgement | undefined;
    if (callback) {
      if (view!.acknowledgements.size >= 12) { acknowledge(callback, { ok: false, code: "UNAVAILABLE" }); return; }
      // Each accepted request owns a distinct record, even for one callback.
      acknowledgement = { callback, sequence: ++view!.acknowledgementSequence }; view!.acknowledgements.add(acknowledgement);
    }
    if (!options.isHealthy()) {
      if (force) { view!.deferred ??= { at: now() + 1_000, force: true }; view!.deferred.force = true; }
      unavailable(source, view!, "temporary");
      if (current(source, view)) {
        const state = view!.state, at = now();
        if (state && (state.sessionExpiresAt <= at || state.expiresAt !== null && state.expiresAt <= at)) unavailable(source, view!, "access");
        else {
          // An outage suspends eligibility, not force debt. Keep the fairness
          // anchor but wake later; an overdue anchor must not create a spin.
          expiries.set(source, Math.min(at + lease, state?.sessionExpiresAt ?? Infinity, state?.expiresAt ?? Infinity)); arm();
        }
      }
      return;
    }
    const key = JSON.stringify([view!.roomId, source.identity.userId, source.identity.sessionId]);
    let work = pending.get(key);
    if (!work && pending.size >= queueMax) {
      const deferred = view!.deferred ?? { at: now() + 1_000, force: false }; deferred.force ||= force; view!.deferred = deferred;
      const state = view!.state, at = now();
      const preserve = !force && !callback && view!.acknowledgements.size === 0 && view!.joined && !view!.unavailable && !view!.noGrace
        && state && state.sessionExpiresAt > at && (state.expiresAt === null || state.expiresAt > at)
        && (view!.postingRenewAt === undefined || view!.postingRenewAt > at);
      if (!preserve) unavailable(source, view!, "temporary", acknowledgement ? [acknowledgement] : []);
      if (current(source, view)) schedule(source, 1_000);
      return;
    }
    if (work) roomTiming("coalesced");
    if (!work) { work = { queuedAt: roomTick(), key, roomId: view!.roomId, userId: source.identity.userId, sessionId: source.identity.sessionId, entries: new Map() }; pending.set(key, work); }
    const previous = work.entries.get(source);
    if (previous && previous.view === view && previous.revision === view!.revision) {
      previous.force ||= force;
      previous.acknowledgementCeiling = view!.acknowledgementSequence;
    }
    else work.entries.set(source, { view: view!, revision: view!.revision, force: force || previous?.view === view && previous?.force === true, acknowledgementCeiling: view!.acknowledgementSequence });
    if (view!.deferred) { view!.deferred = undefined; schedule(source); }
    counts.maximumPending = Math.max(counts.maximumPending, pending.size);
    if (!coalesce) { coalesce = setTimeout(() => { coalesce = undefined; pump(); }, roomRealtimeTiming.coalesceMs); coalesce.unref?.(); }
  }
  function retryCurrent(source: Source, entry: Entry) {
    const view = entry.view;
    if (!current(source, view)) {
      if (sources.get(source.identity.socketId) === source && source.view === view) leave(source, view);
      else rejectAcknowledgements(view, "NOT_AVAILABLE");
      return;
    }
    if (!options.isHealthy()) { unavailable(source, view, "temporary"); schedule(source); return; }
    const key = JSON.stringify([view.roomId, source.identity.userId, source.identity.sessionId]), queued = pending.get(key)?.entries.get(source);
    if (queued?.view === view && queued.revision === view.revision) { queued.force ||= entry.force; return; }
    enqueue(source, entry.force);
  }
  async function execute(work: Work, read?: () => Promise<(RoomPermissionState | null)[]>, slot = 0) {
    const valid = () => [...work.entries].some(([source, entry]) => current(source, entry.view, entry.revision));
    if (!valid()) { for (const [source, entry] of work.entries) retryCurrent(source, entry); return; }
    roomTiming("queue", work.queuedAt);
    const expectedAdmissionRevision = admissionRevision;
    const lookupStartedAt = now();
    let state: RoomPermissionState | null;
    try { counts.queries++; state = read ? (await read())[slot] ?? null : await options.lookup(work.roomId, work.userId, work.sessionId); }
    catch {
      for (const [source, entry] of work.entries) if (current(source, entry.view, entry.revision)) { unavailable(source, entry.view, "temporary", entryAcknowledgements(entry)); schedule(source); }
      else retryCurrent(source, entry);
      return;
    }
    for (const [source, entry] of work.entries) {
      const view = entry.view;
      if (!current(source, view, entry.revision)) { retryCurrent(source, entry); continue; }
      if (!options.isHealthy()) { unavailable(source, view, "temporary"); schedule(source); continue; }
      // Before the first lookup discovers its owner dependencies, an owner
      // invalidation cannot find this view in byUser. Fence that first grant
      // against all access hints and retry in the existing bounded queue.
      const retryInitial = () => {
        if (view.state || expectedAdmissionRevision === admissionRevision) return false;
        retryCurrent(source, entry);
        return true;
      };
      if (retryInitial()) continue;
      if (!state || state.role !== source.identity.role || state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now() || view.state && view.state.fence !== state.fence) {
        unavailable(source, view, "access"); continue;
      }
      const old = view.state, recovered = view.unavailable;
      if (!view.joined) {
        try { await options.join(source.identity.socketId, view.roomId); }
        catch { if (current(source, view, entry.revision)) { unavailable(source, view, "temporary", entryAcknowledgements(entry)); schedule(source); } else retryCurrent(source, entry); continue; }
        if (!current(source, view, entry.revision)) { if (source.view?.roomId !== view.roomId) void options.leave(source.identity.socketId, view.roomId).catch(() => undefined); retryCurrent(source, entry); continue; }
        view.joined = true;
      }
      if (retryInitial()) continue;
      if (state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now()) {
        unavailable(source, view, "access"); continue;
      }
      const postingChanged = old?.postingMute?.muted !== state.postingMute?.muted || old?.postingMute?.expiresAt !== state.postingMute?.expiresAt;
      unrelate(source, view); view.state = state; view.unavailable = false;
      // Reuse the single bounded permission-expiry heap. A database-derived
      // duration triggers a fresh check; a local deadline never grants posting.
      const postingRemaining = state.postingMute?.muted && state.postingMute.expiresAt !== null
        ? Date.parse(state.postingMute.expiresAt) - Date.parse(state.postingMute.serverNow) : NaN;
      view.postingRenewAt = Number.isFinite(postingRemaining) ? lookupStartedAt + Math.max(0, postingRemaining) : undefined;
      // Unchanged message permission checks and longer leases preserve safe
      // publication work. Restrictive policy or shorter authority still fences
      // every yielded calculation before the replacement becomes observable.
      if (old && (old.canSend !== state.canSend || old.visibilityKey !== state.visibilityKey
        || state.sessionExpiresAt < old.sessionExpiresAt || (state.expiresAt ?? Infinity) < (old.expiresAt ?? Infinity))) roomTyping.changed(view.roomId);
      view.noGrace = false;
      for (const userId of state.relatedUserIds ?? []) index(byUser, userId, source);
      schedule(source);
      // Occupancy owns a fixed renewal deadline. Message-triggered permission
      // checks must neither postpone it nor mint a new viewer lease.
      occupancy?.refresh(view.roomId, !old || recovered || postingChanged);
      // A callback may synchronously invalidate or replace this view. Remove
      // each request before invocation and recheck authority before the next.
      for (const request of [...view.acknowledgements]) {
        if (request.sequence > entry.acknowledgementCeiling) continue;
        if (!current(source, view, entry.revision) || !options.isHealthy() || state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now()) break;
        if (view.acknowledgements.delete(request)) acknowledge(request.callback, { ok: true, roomId: view.roomId, subscriptionId: view.subscriptionId });
      }
      if (current(source, view, entry.revision) && (state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now())) { unavailable(source, view, "access"); continue; }
      if (!current(source, view, entry.revision) || !options.isHealthy()) { retryCurrent(source, entry); continue; }
      if (view.acknowledgements.size) retryCurrent(source, entry);
      if (old && (old.visibilityKey !== state.visibilityKey || old.canSend !== state.canSend || postingChanged) || recovered) {
        // Reaction authority has its own request owner. Use the same opaque
        // reset for visibility, posting changes, recovery and target eligibility.
        if (options.reactionsEnabled) emit(source,view,"chat:room:reactions-reset",payload(view));
        emit(source, view, "chat:room:access-changed", payload(view));
      }
      // The independent initial hint also closes the HTTP/subscription gap if
      // an otherwise successful acknowledgement times out or is discarded.
      if (!old || entry.force || recovered || BigInt(state.visibleSequence) > BigInt(old.visibleSequence)) emit(source, view, "chat:room:changed", payload(view));
    }
  }
  const urgent = (work: Work) => {
    const at = now();
    for (const [source, entry] of work.entries) {
      if (!current(source, entry.view, entry.revision)) continue;
      if (entry.force || entry.view.postingRenewAt !== undefined && entry.view.postingRenewAt <= at) return true;
      for (const request of entry.view.acknowledgements) if (request.sequence <= entry.acknowledgementCeiling) return true;
    }
    return false;
  };
  function pump() {
    if (stopped) return;
    let dueBudget = 50;
    while (active < concurrency) {
      let firstUrgent: [string, Work] | undefined, firstOrdinary: [string, Work] | undefined;
      for (const item of pending) {
        if (running.has(item[0])) continue;
        if (urgent(item[1])) firstUrgent ??= item; else firstOrdinary ??= item;
        if (firstUrgent && firstOrdinary) break;
      }
      // Current security/admission deadlines must pass message fan-out. Keep
      // an ordinary FIFO opportunity after at most three urgent worker starts.
      const next = firstUrgent && (urgentStarts < 3 || !firstOrdinary) ? firstUrgent : firstOrdinary;
      if (!next) return;
      urgentStarts = next === firstUrgent ? Math.min(3, urgentStarts + 1) : 0;
      const group = [next];
      const lookupMany = options.lookupMany;
      // Only share a transaction for ordinary queued work. Admission and
      // deadline checks retain priority. Each key stays serial until delivery.
      if (lookupMany && next === firstOrdinary) {
        for (const item of pending) {
          if (item[0] === next[0] || running.has(item[0]) || item[1].roomId !== next[1].roomId || urgent(item[1])) continue;
          group.push(item);
          if (group.length === roomLookupLimit) break;
        }
      }
      for (const [key] of group) { pending.delete(key); running.add(key); }
      active++; counts.maximumActive = Math.max(counts.maximumActive, active);
      // Reserve newly freed queue space for anchored due work before another
      // fixed-order message fan-out can claim it. The existing heap owns it.
      if (dueBudget > 0) dueBudget -= drainDue(dueBudget, true);
      let batch: Promise<(RoomPermissionState | null)[]> | undefined;
      const read = lookupMany && group.length > 1 ? () => batch ??= lookupMany(next[1].roomId,
        group.map(([, { userId, sessionId }]) => ({ userId, sessionId }))) : undefined;
      void Promise.all(group.map(([, work], slot) => execute(work, read, slot).catch(() => {
        for (const [source, entry] of work.entries) {
          if (current(source, entry.view, entry.revision)) {
            unavailable(source, entry.view, "temporary", entryAcknowledgements(entry)); schedule(source);
          } else retryCurrent(source, entry);
        }
      }))).finally(() => {
        for (const [key] of group) running.delete(key);
        active--; pump();
      });
    }
  }
  const invalidate = (entries: Iterable<Source>, force: boolean, suspend: boolean) => {
    for (const source of entries) {
      const view = source.view; if (!view || !current(source, view)) continue;
      if (suspend) { view.noGrace = true; view.revision++; if (view.state) emit(source, view, "chat:room:access-changed", payload(view)); }
      enqueue(source, force);
    }
  };
  const admit = (identity: Identity) => {
    if (stopped || sources.size >= maxSources || !identity.isCurrent()) return undefined;
    const source: Source = { identity, tokens: 12, tokenAt: now(), visibilityTokens: 4, visibilityTokenAt: now() };
    sources.set(identity.socketId, source); index(byUser, identity.userId, source); index(bySession, identity.sessionId, source);
    return source;
  };
  return {
    register(identity: Identity) {
      if (!sources.has(identity.socketId)) admit(identity);
      // The authenticated socket already owns this identity. Keep no rejected
      // socket index: the same cleanup also removes a later lazy admission.
      return (unexpectedDisconnect = false) => { const source = sources.get(identity.socketId); if (source?.identity !== identity) return;
        const projection = occupancySource(source); if (projection) occupancy?.disconnect(projection, unexpectedDisconnect);
        sources.delete(identity.socketId);
        if (source.view) leave(source, source.view, unexpectedDisconnect); unindex(byUser, identity.userId, source); unindex(bySession, identity.sessionId, source); };
    },
    subscribe(socketId: string, input: unknown, callback: unknown, identity?: Identity) {
      counts.received++;
      if (typeof callback !== "function") { counts.rejected++; return; }
      const ack = callback as Acknowledge;
      if (!isRoomSubscriptionInput(input)) { counts.rejected++; acknowledge(ack, { ok: false, code: "INVALID_INPUT" }); return; }
      if (stopped) { counts.rejected++; acknowledge(ack, { ok: false, code: "NOT_AVAILABLE" }); return; }
      // This optional identity is supplied by socket.ts, never by a packet.
      // A capacity rejection is temporary; retry can admit this healthy socket
      // when another socket releases its source slot.
      let source = sources.get(socketId);
      if (!source && identity?.socketId === socketId && identity.isCurrent() && !stopped) {
        source = admit(identity);
        if (!source) { counts.rejected++; acknowledge(ack, { ok: false, code: "UNAVAILABLE" }); return; }
      }
      if (!source || !source.identity.isCurrent()) { counts.rejected++; acknowledge(ack, { ok: false, code: "NOT_AVAILABLE" }); return; }
      source.tokens = Math.min(12, source.tokens + Math.max(0, now() - source.tokenAt) / 2_000); source.tokenAt = now();
      if (source.tokens < 1) { counts.rejected++; acknowledge(ack, { ok: false, code: "RATE_LIMITED" }); return; } source.tokens--;
      if (!source.view || source.view.roomId !== input.roomId || source.view.subscriptionId !== input.subscriptionId) {
        if (source.view) {
          leave(source, source.view);
          if (stopped || sources.get(socketId) !== source || !source.identity.isCurrent() || source.view) { acknowledge(ack, { ok: false, code: "NOT_AVAILABLE" }); return; }
        }
        source.view = { ...input, revision: 0, acknowledgements: new Set(), acknowledgementSequence: BigInt(0), joined: false, unavailable: false, visible: false, noGrace: false, occupancy: { revision: BigInt(0), fingerprint: "" }, typing: { revision: BigInt(0) } }; index(byRoom, input.roomId, source);
      }
      enqueue(source, false, ack);
    },
    unsubscribe(socketId: string, input: unknown) { const source = sources.get(socketId); if (source?.view && isRoomSubscriptionInput(input) && source.view.roomId === input.roomId && source.view.subscriptionId === input.subscriptionId) leave(source, source.view); },
    visibility(socketId: string, input: unknown, callback?: unknown) {
      visibilityCounts.received++;
      const reply = (value: RoomVisibilityAcknowledgement) => { if (typeof callback === "function") { try { callback(value); } catch { /* Isolate untrusted acknowledgements. */ } } };
      const source = sources.get(socketId), view = source?.view;
      if (!isRoomOccupancyVisibility(input)) { counts.rejected++; visibilityCounts.rejected++; reply({ ok: false, code: "INVALID_INPUT" }); return; }
      if (!source || !view || !current(source, view) || view.roomId !== input.roomId || view.subscriptionId !== input.subscriptionId) { counts.rejected++; visibilityCounts.rejected++; reply({ ok: false, code: "NOT_AVAILABLE" }); return; }
      if (input.visible) {
        if (!options.isHealthy() || !occupancy) { reply({ ok: false, code: "UNAVAILABLE" }); return; }
        // Page/subscription demand cannot consume visibility recovery capacity.
        // Only four positive changes burst; hides always bypass admission.
        source.visibilityTokens = Math.min(4, source.visibilityTokens + Math.max(0, now() - source.visibilityTokenAt) / 2_000); source.visibilityTokenAt = now();
        if (source.visibilityTokens < 1) { counts.rejected++; visibilityCounts.rateLimited++; reply({ ok: false, code: "RATE_LIMITED", retryAfterMs: Math.max(1, Math.ceil((1 - source.visibilityTokens) * 2_000)) }); return; }
        source.visibilityTokens--;
      }
      view.visible = input.visible;
      if (input.visible) {
        // A rate-approved, viewer-owned resynchronisation must outrank an old
        // client floor even when the cached population and lease are unchanged.
        view.occupancy.revision++; view.occupancy.available = false; view.occupancy.resynchronize = true;
      }
      const projection = occupancySource(source);
      if (!input.visible && projection) occupancy?.hide(projection); else occupancy?.refresh(view.roomId);
      const typingProjection = typingSource(source);
      if (typingProjection) { if (input.visible) roomTyping.resynchronize(typingProjection); else roomTyping.hide(typingProjection); }
      visibilityCounts.accepted++; reply({ ok: true, ...input });
    },
    participants(socketId: string, input: unknown, callback: unknown) {
      const reply = (value: RoomParticipantsAcknowledgement) => { if (typeof callback === "function") { try { callback(value); } catch { /* Untrusted acknowledgements are isolated. */ } } };
      if (typeof callback !== "function" || !isRoomParticipantsInput(input)) { counts.rejected++; reply({ ok: false, code: "INVALID_INPUT" }); return; }
      const source = sources.get(socketId), view = source?.view;
      if (!source || !view || !current(source, view) || view.roomId !== input.roomId || view.subscriptionId !== input.subscriptionId) { counts.rejected++; reply({ ok: false, code: "NOT_AVAILABLE" }); return; }
      source.tokens = Math.min(12, source.tokens + Math.max(0, now() - source.tokenAt) / 2_000); source.tokenAt = now();
      if (source.tokens < 1) { counts.rejected++; reply({ ok: false, code: "RATE_LIMITED" }); return; } source.tokens--;
      const projection = occupancySource(source); reply(projection && occupancy ? occupancy.participants(projection, input) : { ok: false, code: "UNAVAILABLE" });
    },
    changed(roomId: string) { const start = roomTick(); invalidate(byRoom.get(roomId) ?? [], false, false); roomTiming("dispatch", start); },
    /** A content change never withdraws a valid occupancy/typing admission.
     * The batched store checked this exact session and original target gate. */
    moderated(target: RoomModerationTarget, delivery: RoomModerationDeliveryContext) {
      const sessions = new Set(target.sessionIds);
      // byUser also indexes every viewer dependent on a room's owner. Exact
      // session indexes keep one owner's delivery independent of that fanout.
      for (const sessionId of sessions) for (const source of bySession.get(sessionId) ?? []) {
        const view = source.view, state = view?.state;
        if (!view || !state || !view.joined || view.unavailable || !current(source, view) || !options.isHealthy()
          || view.roomId !== target.roomId || source.identity.userId !== target.userId || !sessions.has(source.identity.sessionId)
          || source.identity.role !== target.role || state.fence !== target.fence || target.expiresAt <= now()
          || state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now()) continue;
        delivery.publish(view, view.revision, () => emit(source, view, "chat:room-message-moderated", { ...payload(view), messageId: target.messageId, revision: target.revision, removed: target.removed }));
      }
    },
    async pinsChanged(roomId:string,messageId:string,lookup:NonNullable<RoomNotificationStore["pinViewers"]>,reactionRoutes?:readonly string[]|"eligibility"){
      // Eligibility, like pins, depends on the readable original. Ordinary
      // counts still require at least one visible reactor in this batch.
      const eligibility=reactionRoutes==="eligibility";
      const event=eligibility?"chat:room:reactions-reset":reactionRoutes?"chat:room:reactions-changed":"chat:room:pins-changed";
      const candidates=Array.from(byRoom.get(roomId)??[],source=>({source,view:source.view,revision:source.view?.revision}));
      for(let start=0;start<candidates.length && !stopped;start+=256){
        const batch=candidates.slice(start,start+256);
        const grants=await lookup(roomId,messageId,batch.map(({source})=>source.identity.sessionId),eligibility?undefined:reactionRoutes);
        const sessions=new Map(grants.map(grant=>[grant.sessionId,grant]));
        for(const {source,view,revision} of batch){
          const state=view?.state,grant=sessions.get(source.identity.sessionId);
          if(!grant || !view || !state || !view.joined || view.unavailable || view.roomId!==roomId ||
            !current(source,view,revision) || !options.isHealthy() || source.identity.userId!==grant.userId ||
            source.identity.role!==grant.role || state.fence!==grant.fence || grant.sessionExpiresAt<=now() ||
            state.sessionExpiresAt<=now() || (state.expiresAt!==null && state.expiresAt<=now()))continue;
          emit(source,view,event,payload(view));
        }
      }
    },
    contentRecovery() {
      if (stopped) return;
      contentRecoveryRequested = true;
      if (contentRecoveryActive) return contentRecoveryActive;
      contentRecoveryActive = (async () => {
        do {
          contentRecoveryRequested = false;
          // A finite snapshot and one follow-up keep recovery fair under churn.
          const captured = [...sources.values()];
          for (let offset = 0; offset < captured.length && !stopped; offset += 50) {
            for (const source of captured.slice(offset, offset + 50)) if (source.view && current(source, source.view)) emit(source, source.view, "chat:room:access-changed", payload(source.view));
            if (offset + 50 < captured.length) await setImmediate();
          }
        } while (contentRecoveryRequested && !stopped);
      })().finally(() => { contentRecoveryActive = undefined; });
      return contentRecoveryActive;
    },
    typingStart(socketId: string, input: unknown, callback?: unknown) { roomTyping.start(socketId, input, callback); },
    typingStop(socketId: string, input: unknown) { roomTyping.stopSource(socketId, input); },
    subscribedRooms(){return [...byRoom.keys()];},
    invalidateMentions(roomId:string){
      for(const source of byRoom.get(roomId)??[]){
        const view=source.view;
        if(view?.state && view.roomId===roomId)emit(source,view,"chat:room:mentions-reset",payload(view));
      }
    },
    invalidateRoom(roomId: string) { admissionRevision++; roomTyping.invalidateRoom(roomId); occupancy?.invalidateRoom(roomId); invalidate(byRoom.get(roomId) ?? [], true, true); },
    invalidatePosting(roomId: string, userId: string) {
      // A posting restriction is not membership/access loss. Retain reading,
      // occupancy and notification authority while fencing every old send fact.
      roomTyping.invalidatePosting(roomId, userId);
      for (const source of byRoom.get(roomId) ?? []) {
        const view = source.view;
        if (source.identity.userId !== userId || !view || !current(source, view)) continue;
        view.revision++; view.postingRenewAt = undefined;
        if (view.state) { view.state = { ...view.state, canSend: false }; emit(source, view, "chat:room:access-changed", payload(view)); }
        enqueue(source, true);
      }
      occupancy?.refresh(roomId, true);
    },
    invalidateMembership(roomId: string, userId: string) {
      // The trusted subject is exact: fence its running admission/typing/
      // occupancy immediately, while unrelated viewers keep their valid
      // admission and read evidence. Owner account/config changes still use
      // the broader existing invalidations below.
      roomTyping.invalidateUser(userId, [roomId], true); occupancy?.invalidateMembership(roomId, userId);
      invalidate([...(byRoom.get(roomId) ?? [])].filter(source => source.identity.userId === userId), true, true);
    },
    invalidateUser(userId: string) {
      admissionRevision++;
      const entries = [...byUser.get(userId) ?? []], ownerRooms = new Set(entries.flatMap(source => source.view && source.identity.userId !== userId ? [source.view.roomId] : []));
      roomTyping.invalidateUser(userId, [...new Set(entries.flatMap(source => source.view ? [source.view.roomId] : []))]);
      for (const roomId of ownerRooms) roomTyping.invalidateRoom(roomId);
      for (const roomId of ownerRooms) occupancy?.invalidateRoom(roomId);
      occupancy?.invalidateUser(userId, [...new Set(entries.flatMap(source => source.view && !ownerRooms.has(source.view.roomId) ? [source.view.roomId] : []))]);
      invalidate(entries, true, true);
    },
    invalidateOccupancyUser(userId: string) {
      roomTyping.invalidateUser(userId, [...new Set([...byUser.get(userId) ?? []].flatMap(source => source.view && source.identity.userId === userId ? [source.view.roomId] : []))]);
      occupancy?.invalidateUser(userId, [...new Set([...byUser.get(userId) ?? []].flatMap(source => source.view && source.identity.userId === userId ? [source.view.roomId] : []))]);
    },
    invalidateSession(sessionId: string) {
      admissionRevision++;
      const entries = [...bySession.get(sessionId) ?? []];
      roomTyping.invalidateSession(sessionId, [...new Set(entries.flatMap(source => source.view ? [source.view.roomId] : []))]);
      occupancy?.invalidateSession(sessionId, [...new Set(entries.flatMap(source => source.view ? [source.view.roomId] : []))]);
      invalidate(entries, true, true);
    },
    async reconcile() { roomTyping.invalidateAll(); occupancy?.invalidateAll(); let index = 0; for (const source of sources.values()) { invalidate([source], true, true); if (++index % 100 === 0) await setImmediate(); } },
    unavailable() { roomTyping.invalidateAll(); occupancy?.invalidateAll(); for (const source of sources.values()) if (source.view && current(source)) { source.view.noGrace = true; source.view.revision++; unavailable(source, source.view, "temporary"); schedule(source); } },
    // Snapshot only. Count the bounded source map without copying it or
    // keeping a second membership index. A join alone cannot prove access.
    getRoomCounts() {
      let roomSubscriptions = 0, joinedRoomSubscriptions = 0;
      for (const { view } of sources.values()) {
        if (!view) continue;
        roomSubscriptions++;
        if (view.joined) joinedRoomSubscriptions++;
      }
      return { roomSubscriptions, joinedRoomSubscriptions };
    },
    getTypingDiagnostics: roomTyping.getDiagnostics,
    getVisibilityDiagnostics: () => Object.freeze({ ...visibilityCounts }),
    getDiagnostics: () => Object.freeze({ ...counts, sources: sources.size, subscriptions: [...sources.values()].filter(source => source.view).length, pending: pending.size, pendingSources: [...pending.values()].reduce((count, work) => count + work.entries.size, 0), pendingAcknowledgements: [...sources.values()].reduce((count, source) => count + (source.view?.acknowledgements.size ?? 0), 0), active, timerCount: Number(!!timer) + Number(!!coalesce), expiryEntries: expiries.size }),
    getOccupancyDiagnostics: () => occupancy?.getDiagnostics() ?? { rooms: 0, pending: 0, active: 0, graces: 0, subscriptions: 0, timerCount: 0, expiryEntries: 0, queries: 0, outgoing: 0, rejected: 0, maximumActive: 0, maximumPending: 0 },
    stop() { if (stopped) return contentRecoveryActive; stopped = true; roomTyping.stop(); occupancy?.stop(); for (const source of sources.values()) if (source.view) leave(source, source.view); contentRecoveryRequested = false; if (timer) clearTimeout(timer); if (coalesce) clearTimeout(coalesce); timer = coalesce = undefined; sources.clear(); byRoom.clear(); byUser.clear(); bySession.clear(); pending.clear(); expiries.clear(); return contentRecoveryActive; },
  };
}

/** Never accepted from a packet. It is selected only after current authority. */
export const roomSocketName = (roomId: string) => `chat-room:${Buffer.from(roomId).toString("base64url")}`;
