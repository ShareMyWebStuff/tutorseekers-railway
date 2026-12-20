import { setImmediate } from "node:timers/promises";
import type { AccountRole, RoomChangedEvent, RoomSubscriptionAcknowledgement, RoomUnavailableEvent } from "../../../shared/realtime";
import { isRoomSubscriptionInput, roomRealtimeTiming } from "../../../shared/realtime";
import type { RoomPermissionState } from "../notifications/room-store";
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
type View = { roomId: string; subscriptionId: string; revision: number; state?: RoomPermissionState; postingRenewAt?: number; joined: boolean; unavailable: boolean; visible: boolean; noGrace: boolean; occupancy: RoomOccupancyStamp; typing: RoomTypingStamp };
type Source = { identity: Identity; view?: View; tokens: number; tokenAt: number; visibilityTokens: number; visibilityTokenAt: number };
type Entry = { view: View; revision: number; force: boolean; acknowledgements: Acknowledge[] };
type Work = { key: string; roomId: string; userId: string; sessionId: string; entries: Map<Source, Entry> };
type Payloads = { "chat:room:changed": RoomChangedEvent; "chat:room:access-changed": RoomChangedEvent; "chat:room:unavailable": RoomUnavailableEvent; "chat:room-message-moderated": RoomMessageModerated } & RoomOccupancyPayloads & RoomTypingPayloads;

/** Only active local views are indexed. One shared queue, indexed expiry heap
 * and timer serve every socket; no persistent-member fan-out or body lookup. */
export function createRoomSubscriptionManager(options: {
  lookup(roomId: string, userId: string, sessionId: string): Promise<RoomPermissionState | null>;
  emit<Event extends keyof Payloads>(socketId: string, event: Event, payload: Payloads[Event]): void;
  join(socketId: string, roomId: string): Promise<void>;
  leave(socketId: string, roomId: string): Promise<void>;
  isHealthy(): boolean;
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
  let stopped = false, active = 0, admissionRevision = 0, timer: ReturnType<typeof setTimeout> | undefined, coalesce: ReturnType<typeof setTimeout> | undefined;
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
    if (event === "chat:room:changed" && (!options.isHealthy() || !view.state || view.state.sessionExpiresAt <= now() || view.state.expiresAt !== null && view.state.expiresAt <= now())) return false;
    try { options.emit(source.identity.socketId, event, value); counts.outgoing++; return true; } catch { return false; /* HTTP remains authoritative. */ }
  };
  const acknowledge = (callback: Acknowledge, response: RoomSubscriptionAcknowledgement) => { try { callback(response); } catch { /* Untrusted acknowledgement handlers cannot break the queue. */ } };
  const unrelate = (source: Source, view: View) => { for (const userId of view.state?.relatedUserIds ?? []) if (userId !== source.identity.userId) unindex(byUser, userId, source); };
  const leave = (source: Source, view: View, grace = false) => {
    const typingProjection = typingSource(source); if (typingProjection) roomTyping.forget(typingProjection);
    const projection = occupancySource(source); if (projection && !grace) occupancy?.hide(projection);
    view.revision++; unrelate(source, view); unindex(byRoom, view.roomId, source); expiries.delete(source);
    const key = JSON.stringify([view.roomId, source.identity.userId, source.identity.sessionId]), waiting = pending.get(key);
    waiting?.entries.delete(source); if (waiting?.entries.size === 0) pending.delete(key);
    if (pending.size === 0 && coalesce) { clearTimeout(coalesce); coalesce = undefined; }
    if (source.view === view) source.view = undefined;
    occupancy?.refresh(view.roomId);
    void options.leave(source.identity.socketId, view.roomId).catch(() => undefined);
    arm();
  };
  const unavailable = (source: Source, view: View, reason: "access" | "temporary") => {
    if (!current(source, view)) return;
    if (reason === "access" || !view.unavailable) emit(source, view, "chat:room:unavailable", { ...payload(view), reason });
    const typingProjection = typingSource(source); if (typingProjection) roomTyping.hide(typingProjection);
    view.unavailable = true;
    if (reason === "access") leave(source, view);
  };
  function schedule(source: Source, delay = lease) {
    const view = source.view;
    if (!view || stopped) return;
    const state = view.state;
    expiries.set(source, Math.max(now() + 10, Math.min(now() + delay, state?.sessionExpiresAt ?? Infinity, state?.expiresAt ?? Infinity, view.postingRenewAt ?? Infinity)));
    arm();
  }
  function arm() {
    if (timer) clearTimeout(timer); timer = undefined;
    if (stopped || !expiries.peek()) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (let count = 0; count < 500; count++) {
        const next = expiries.peek(); if (!next || next.deadline > now()) break;
        expiries.delete(next.key);
        if (current(next.key)) enqueue(next.key, false); else if (next.key.view) leave(next.key, next.key.view);
      }
      arm();
    }, Math.max(0, expiries.peek()!.deadline - now()));
    timer.unref?.();
  }
  function enqueue(source: Source, force: boolean, callback?: Acknowledge) {
    const view = source.view;
    if (!current(source, view)) { if (callback) acknowledge(callback, { ok: false, code: "NOT_AVAILABLE" }); return; }
    if (!options.isHealthy()) {
      unavailable(source, view!, "temporary"); if (callback) acknowledge(callback, { ok: false, code: "UNAVAILABLE" }); schedule(source); return;
    }
    const key = JSON.stringify([view!.roomId, source.identity.userId, source.identity.sessionId]);
    let work = pending.get(key);
    if (!work && pending.size >= queueMax) { unavailable(source, view!, "temporary"); if (callback) acknowledge(callback, { ok: false, code: "UNAVAILABLE" }); schedule(source, 1_000); return; }
    if (!work) { work = { key, roomId: view!.roomId, userId: source.identity.userId, sessionId: source.identity.sessionId, entries: new Map() }; pending.set(key, work); }
    const previous = work.entries.get(source);
    if (previous && previous.view === view && previous.revision === view!.revision) {
      previous.force ||= force;
      if (callback) { if (previous.acknowledgements.length < 12) previous.acknowledgements.push(callback); else acknowledge(callback, { ok: false, code: "UNAVAILABLE" }); }
    }
    else work.entries.set(source, { view: view!, revision: view!.revision, force, acknowledgements: callback ? [callback] : [] });
    counts.maximumPending = Math.max(counts.maximumPending, pending.size);
    if (!coalesce) { coalesce = setTimeout(() => { coalesce = undefined; pump(); }, roomRealtimeTiming.coalesceMs); coalesce.unref?.(); }
  }
  async function execute(work: Work) {
    const valid = () => [...work.entries].some(([source, entry]) => current(source, entry.view, entry.revision));
    if (!valid()) return;
    const expectedAdmissionRevision = admissionRevision;
    const lookupStartedAt = now();
    let state: RoomPermissionState | null;
    try { counts.queries++; state = await options.lookup(work.roomId, work.userId, work.sessionId); }
    catch {
      for (const [source, entry] of work.entries) if (current(source, entry.view, entry.revision)) {
        unavailable(source, entry.view, "temporary"); schedule(source);
        for (const callback of entry.acknowledgements) acknowledge(callback, { ok: false, code: "UNAVAILABLE" });
      }
      return;
    }
    for (const [source, entry] of work.entries) {
      const view = entry.view;
      if (!current(source, view, entry.revision) || !options.isHealthy()) continue;
      // Before the first lookup discovers its owner dependencies, an owner
      // invalidation cannot find this view in byUser. Fence that first grant
      // against all access hints and retry in the existing bounded queue.
      const retryInitial = () => {
        if (view.state || expectedAdmissionRevision === admissionRevision) return false;
        if (entry.acknowledgements.length) for (const callback of entry.acknowledgements) enqueue(source, entry.force, callback);
        else enqueue(source, entry.force);
        return true;
      };
      if (retryInitial()) continue;
      if (!state || state.role !== source.identity.role || state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now() || view.state && view.state.fence !== state.fence) {
        for (const callback of entry.acknowledgements) acknowledge(callback, { ok: false, code: "NOT_AVAILABLE" });
        unavailable(source, view, "access"); continue;
      }
      const old = view.state, recovered = view.unavailable;
      if (!view.joined) {
        try { await options.join(source.identity.socketId, view.roomId); }
        catch { unavailable(source, view, "temporary"); schedule(source); for (const callback of entry.acknowledgements) acknowledge(callback, { ok: false, code: "UNAVAILABLE" }); continue; }
        if (!current(source, view, entry.revision)) { if (source.view?.roomId !== view.roomId) void options.leave(source.identity.socketId, view.roomId).catch(() => undefined); continue; }
        view.joined = true;
      }
      if (retryInitial()) continue;
      if (state.sessionExpiresAt <= now() || state.expiresAt !== null && state.expiresAt <= now()) {
        for (const callback of entry.acknowledgements) acknowledge(callback, { ok: false, code: "NOT_AVAILABLE" });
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
      for (const callback of entry.acknowledgements) acknowledge(callback, { ok: true, roomId: view.roomId, subscriptionId: view.subscriptionId });
      if (old && (old.visibilityKey !== state.visibilityKey || old.canSend !== state.canSend || postingChanged) || recovered) emit(source, view, "chat:room:access-changed", payload(view));
      // The independent initial hint also closes the HTTP/subscription gap if
      // an otherwise successful acknowledgement times out or is discarded.
      if (!old || entry.force || recovered || BigInt(state.visibleSequence) > BigInt(old.visibleSequence)) emit(source, view, "chat:room:changed", payload(view));
    }
  }
  function pump() {
    if (stopped) return;
    while (active < concurrency) {
      const next = [...pending].find(([key]) => !running.has(key)); if (!next) return;
      pending.delete(next[0]); running.add(next[0]); active++; counts.maximumActive = Math.max(counts.maximumActive, active);
      void execute(next[1]).catch(() => { for (const [source, entry] of next[1].entries) if (current(source, entry.view, entry.revision)) { unavailable(source, entry.view, "temporary"); schedule(source); } })
        .finally(() => { running.delete(next[0]); active--; pump(); });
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
        if (source.view) leave(source, source.view, unexpectedDisconnect); sources.delete(identity.socketId); unindex(byUser, identity.userId, source); unindex(bySession, identity.sessionId, source); };
    },
    subscribe(socketId: string, input: unknown, callback: unknown, identity?: Identity) {
      counts.received++;
      if (typeof callback !== "function") { counts.rejected++; return; }
      const ack = callback as Acknowledge;
      if (!isRoomSubscriptionInput(input)) { counts.rejected++; acknowledge(ack, { ok: false, code: "INVALID_INPUT" }); return; }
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
        if (source.view) leave(source, source.view);
        source.view = { ...input, revision: 0, joined: false, unavailable: false, visible: false, noGrace: false, occupancy: { revision: BigInt(0), fingerprint: "" }, typing: { revision: BigInt(0) } }; index(byRoom, input.roomId, source);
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
    changed(roomId: string) { invalidate(byRoom.get(roomId) ?? [], false, false); },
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
    getTypingDiagnostics: roomTyping.getDiagnostics,
    getVisibilityDiagnostics: () => Object.freeze({ ...visibilityCounts }),
    getDiagnostics: () => Object.freeze({ ...counts, sources: sources.size, subscriptions: [...sources.values()].filter(source => source.view).length, pending: pending.size, pendingSources: [...pending.values()].reduce((count, work) => count + work.entries.size, 0), active, timerCount: Number(!!timer) + Number(!!coalesce), expiryEntries: expiries.size }),
    getOccupancyDiagnostics: () => occupancy?.getDiagnostics() ?? { rooms: 0, pending: 0, active: 0, graces: 0, subscriptions: 0, timerCount: 0, expiryEntries: 0, queries: 0, outgoing: 0, rejected: 0, maximumActive: 0, maximumPending: 0 },
    stop() { if (stopped) return contentRecoveryActive; roomTyping.stop(); occupancy?.stop(); for (const source of sources.values()) if (source.view) leave(source, source.view); stopped = true; contentRecoveryRequested = false; if (timer) clearTimeout(timer); if (coalesce) clearTimeout(coalesce); timer = coalesce = undefined; sources.clear(); byRoom.clear(); byUser.clear(); bySession.clear(); pending.clear(); expiries.clear(); return contentRecoveryActive; },
  };
}

/** Never accepted from a packet. It is selected only after current authority. */
export const roomSocketName = (roomId: string) => `chat-room:${Buffer.from(roomId).toString("base64url")}`;
