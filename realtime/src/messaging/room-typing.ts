import { ExpiryQueue } from "../auth/expiry-queue";
import type { RoomOccupancySnapshot } from "../notifications/room-store";
import type { RoomOccupancyClock } from "./room-occupancy";
import { isRoomTypingInput, roomTypingLimits, roomTypingTiming, type RoomTypingAcknowledgement, type RoomTypingChanged } from "../../../shared/realtime/room-typing-events";
import { roomPresenceDisplayName } from "../../../shared/room-occupancy";

export type RoomTypingStamp = { revision: bigint; fingerprint?: string; idleUntil?: number; floor?: number; acceptedAt?: number; visible?: boolean; canPublish?: boolean;
  projection?: string; visibleUntil?: number; tokens?: number; tokenAt?: number };
export type RoomTypingSource = Readonly<{
  socketId: string; userId: string; sessionId: string; roomId: string; subscriptionId: string; fence: string;
  canSend: boolean; sessionExpiresAt: number; expiresAt: number | null;
  stamp: RoomTypingStamp; current(): boolean;
}>;
export type RoomTypingPayloads = { "chat:room:typing-changed": RoomTypingChanged };
type Cache = { snapshot: RoomOccupancySnapshot; until: number; grants: Map<string, RoomOccupancySnapshot["grants"][number]>;
  members: Map<string, RoomOccupancySnapshot["members"][number]>; blocks: Map<string, Set<string>> };
type Activity = { source: RoomTypingSource; until: number; order: number };
const key = (value: Pick<RoomTypingSource, "userId" | "sessionId" | "fence">) => JSON.stringify([value.userId, value.sessionId, value.fence]);

/** No SQL or durable signals. The existing occupancy authority owner supplies
 * exact-view snapshots; positive activity cannot refresh those snapshots. */
export function createRoomTypingManager(options: {
  source(socketId: string): RoomTypingSource | undefined;
  sources(roomId: string): readonly RoomTypingSource[];
  emit<Event extends keyof RoomTypingPayloads>(socketId: string, event: Event, value: RoomTypingPayloads[Event]): void;
  isHealthy(): boolean;
  clock?: RoomOccupancyClock;
  maxSources?: number;
}) {
  const clock: RoomOccupancyClock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) };
  const maxSources = options.maxSources ?? roomTypingLimits.maximumSources;
  if (!Number.isSafeInteger(maxSources) || maxSources <= 0 || maxSources > roomTypingLimits.maximumSources) throw new Error("Invalid room typing limits.");
  const caches = new Map<string, Cache>(), activities = new Map<RoomTypingStamp, Activity>(), byRoom = new Map<string, Set<Activity>>();
  const views = new Map<RoomTypingStamp, string>(), accounts = new Map<string, { views: Set<RoomTypingStamp>; tokens: number; at: number }>();
  const pending = new Set<string>(), expiries = new ExpiryQueue<Activity>();
  let stopped = false, order = 0, timer: ReturnType<RoomOccupancyClock["setTimeout"]> | undefined, coalesce: ReturnType<RoomOccupancyClock["setTimeout"]> | undefined;
  const counts = { incoming: 0, accepted: 0, rejected: 0, outgoing: 0, coalesced: 0, expired: 0, databaseOperations: 0 };
  const now = () => clock.now();
  const accountFor = (source: RoomTypingSource) => {
    let account = accounts.get(source.userId);
    if (!account) { account = { views: new Set(), tokens: 12, at: now() }; accounts.set(source.userId, account); }
    account.views.add(source.stamp); views.set(source.stamp, source.userId); return account;
  };
  const cacheFor = (roomId: string) => { const cache = caches.get(roomId); return cache && cache.until > now() && (cache.snapshot.expiresAt === null || cache.snapshot.expiresAt > now()) ? cache : undefined; };
  const authority = (source: RoomTypingSource, cache: Cache) => {
    const grant = cache.grants.get(key(source));
    return source.current() && source.sessionExpiresAt > now() && (source.expiresAt === null || source.expiresAt > now())
      && grant && grant.sessionExpiresAt > now() && cache.members.has(source.userId) ? grant : undefined;
  };
  const canPublish = (source: RoomTypingSource, cache: Cache) => {
    const grant = authority(source, cache), member = cache.members.get(source.userId);
    return !!grant && grant.canSend === true && source.canSend && member?.shareRoomPresence === true && member.shareRoomTyping === true;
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
    const room = byRoom.get(activity.source.roomId); room?.delete(activity); if (!room?.size) byRoom.delete(activity.source.roomId);
  };
  function arm() {
    if (timer !== undefined) clock.clearTimeout(timer); timer = undefined;
    if (stopped || !expiries.peek()) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      for (let count = 0; count < 500; count++) {
        const next = expiries.peek(); if (!next || next.deadline > now()) break;
        expiries.delete(next.key); const roomId = next.key.source.roomId; remove(next.key); counts.expired++; schedule(roomId);
      }
      arm();
    }, Math.max(0, expiries.peek()!.deadline - now()));
    if (typeof timer !== "number") timer.unref?.();
  }
  function publish(roomId: string) {
    const cache = cacheFor(roomId), live = options.sources(roomId);
    for (const activity of [...byRoom.get(roomId) ?? []]) if (!cache || !options.isHealthy() || activity.until <= now() || !currentActivity(activity, cache)) remove(activity);
    const active = [...byRoom.get(roomId) ?? []];
    for (const source of live) {
      if (!source.current()) continue;
      const grant = cache && authority(source, cache), own = !!cache && options.isHealthy() && canPublish(source, cache);
      // An unauthorised exact view gets no protected peer projection. Existing
      // room lifecycle hints clear client state; this empty frame also closes
      // an own-consent race without disclosing another participant's activity.
      const allowed = new Map<string, { name: string; until: number }>();
      if (grant && options.isHealthy()) for (const activity of active) {
        const actor = activity.source;
        if (actor.userId === source.userId || cache!.blocks.get(source.userId)?.has(actor.userId) || activity.order < (source.stamp.floor ?? 0)) continue;
        const member = cache!.members.get(actor.userId)!;
        const prior = allowed.get(actor.userId), until = Math.max(prior?.until ?? 0, activity.until);
        allowed.set(actor.userId, { name: roomPresenceDisplayName(member.displayName), until });
      }
      const entries = [...allowed].sort((a, b) => a[1].name.localeCompare(b[1].name, "en", { sensitivity: "base" }) || a[0].localeCompare(b[0]));
      const displayNames = entries.slice(0, entries.length >= 4 ? 2 : 3).map(([, value]) => value.name), additionalCount = entries.length >= 4 ? entries.length - 2 : 0;
      // Only visible source deadlines participate in this viewer's expiry.
      // In particular, hidden refreshes cannot advance an empty lease.
      if (source.stamp.idleUntil === undefined || source.stamp.visible === true && entries.length === 0 || source.stamp.canPublish !== own) {
        source.stamp.idleUntil = Math.floor(grant && options.isHealthy()
          ? Math.min(now() + roomTypingTiming.clientExpiryMs, source.sessionExpiresAt, grant.sessionExpiresAt, source.expiresAt ?? Infinity, cache!.until, cache!.snapshot.expiresAt ?? Infinity)
          : now() + roomTypingTiming.clientExpiryMs);
      }
      const projection = JSON.stringify(entries);
      const desired = entries.length ? Math.floor(Math.min(Math.max(...entries.map(([, value]) => value.until)), source.sessionExpiresAt, grant!.sessionExpiresAt, source.expiresAt ?? Infinity, cache!.until, cache!.snapshot.expiresAt ?? Infinity)) : undefined;
      if (desired !== undefined) {
        // A hidden transition cannot opportunistically extend an unchanged
        // permitted projection after the viewer's policy lease was refreshed.
        source.stamp.visibleUntil = source.stamp.projection !== projection || source.stamp.fingerprint === undefined || source.stamp.visibleUntil === undefined
          ? desired : Math.min(source.stamp.visibleUntil, desired);
      }
      source.stamp.projection = projection;
      const validUntil = entries.length ? source.stamp.visibleUntil! : source.stamp.idleUntil;
      const fingerprint = JSON.stringify([displayNames, additionalCount, own, validUntil]);
      source.stamp.visible = entries.length > 0; source.stamp.canPublish = own;
      accountFor(source);
      if (source.stamp.fingerprint === fingerprint) { counts.coalesced++; continue; }
      source.stamp.fingerprint = fingerprint;
      const value: RoomTypingChanged = { version: 1, roomId, subscriptionId: source.subscriptionId, revision: String(++source.stamp.revision), displayNames, additionalCount, canPublish: own, validUntil: Math.max(1, validUntil) };
      try { options.emit(source.socketId, "chat:room:typing-changed", value); counts.outgoing++; } catch { /* Optional activity cannot interrupt chat. */ }
    }
    arm();
  }
  function schedule(roomId: string) {
    if (stopped) return;
    if (pending.has(roomId)) counts.coalesced++;
    pending.add(roomId);
    if (coalesce !== undefined) return;
    coalesce = clock.setTimeout(() => {
      coalesce = undefined;
      for (const id of [...pending]) { pending.delete(id); publish(id); }
    }, roomTypingTiming.coalesceMs);
    if (typeof coalesce !== "number") coalesce.unref?.();
  }
  const invalidateView = (source: RoomTypingSource) => {
    const activity = activities.get(source.stamp); if (activity) remove(activity);
    source.stamp.fingerprint = undefined; source.stamp.idleUntil = undefined; source.stamp.floor = order + 1;
  };
  const reply = (callback: unknown, value: RoomTypingAcknowledgement) => { if (typeof callback === "function") { try { callback(value); } catch { /* Untrusted ack cannot disrupt chat. */ } } };
  return Object.freeze({
    updateRoom(roomId: string, snapshot: RoomOccupancySnapshot | null, observedAt: number) {
      if (stopped) return;
      if (!snapshot) { caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); }
      else {
        const blocks = new Map<string, Set<string>>();
        for (const [first, second] of snapshot.blockedPairs) { const a = blocks.get(first) ?? new Set<string>(), b = blocks.get(second) ?? new Set<string>(); a.add(second); b.add(first); blocks.set(first, a); blocks.set(second, b); }
        caches.set(roomId, { snapshot, until: observedAt + 45_000, blocks, members: new Map(snapshot.members.map(m => [m.userId, m])), grants: new Map(snapshot.grants.map(g => [key(g), g])) });
      }
      // Snapshot work is already coalesced and bounded by its authority owner.
      // Publish its initial/recovery confirmation in that same delivery turn.
      publish(roomId);
    },
    resynchronize(source: RoomTypingSource) { if (stopped) return; source.stamp.fingerprint = undefined; source.stamp.idleUntil = undefined; schedule(source.roomId); },
    start(socketId: string, input: unknown, callback?: unknown) {
      counts.incoming++;
      const reject = (value: RoomTypingAcknowledgement) => { counts.rejected++; reply(callback, value); };
      if (!isRoomTypingInput(input)) { reject({ ok: false, code: "INVALID_INPUT" }); return; }
      if (stopped || !options.isHealthy()) { reject({ ok: false, code: "UNAVAILABLE" }); return; }
      const source = options.source(socketId), cache = cacheFor(input.roomId);
      if (!source || source.roomId !== input.roomId || source.subscriptionId !== input.subscriptionId || !cache || !canPublish(source, cache)) { reject({ ok: false, code: "NOT_AVAILABLE" }); return; }
      let activity = activities.get(source.stamp);
      if (activity && source.stamp.acceptedAt !== undefined && now() - source.stamp.acceptedAt < roomTypingTiming.minAcceptedRefreshMs) {
        reject({ ok: false, code: "RATE_LIMITED", retryAfterMs: Math.max(1, Math.ceil(roomTypingTiming.minAcceptedRefreshMs - (now() - source.stamp.acceptedAt))) }); return;
      }
      if (!activity && activities.size >= maxSources) { reject({ ok: false, code: "UNAVAILABLE" }); return; }
      source.stamp.tokens = Math.min(4, (source.stamp.tokens ?? 4) + Math.max(0, now() - (source.stamp.tokenAt ?? now())) / roomTypingTiming.minAcceptedRefreshMs); source.stamp.tokenAt = now();
      const account = accountFor(source); account.tokens = Math.min(12, account.tokens + Math.max(0, now() - account.at) / 500); account.at = now();
      if (source.stamp.tokens < 1 || account.tokens < 1) { reject({ ok: false, code: "RATE_LIMITED", retryAfterMs: Math.max(1, Math.ceil(Math.max((1 - source.stamp.tokens) * roomTypingTiming.minAcceptedRefreshMs, (1 - account.tokens) * 500))) }); return; }
      source.stamp.tokens--; account.tokens--;
      source.stamp.acceptedAt = now();
      // The shared bulk grant is the canonical read/send/consent authority.
      // Its fixed renewal has a safety margin; a second individual 30-second
      // deadline would expire at the instant its ordinary lookup is queued.
      const grant = authority(source, cache)!;
      const until = Math.min(now() + roomTypingTiming.serverExpiryMs, source.sessionExpiresAt, source.expiresAt ?? Infinity, cache.until, grant.sessionExpiresAt, cache.snapshot.expiresAt ?? Infinity);
      if (!activity) { activity = { source, until, order: ++order }; activities.set(source.stamp, activity); const room = byRoom.get(source.roomId) ?? new Set<Activity>(); room.add(activity); byRoom.set(source.roomId, room); }
      else { activity.source = source; activity.until = until; activity.order = ++order; }
      expiries.set(activity, until); counts.accepted++; schedule(source.roomId); arm(); reply(callback, { ok: true });
    },
    stopSource(socketId: string, input: unknown) {
      counts.incoming++;
      if (!isRoomTypingInput(input)) { counts.rejected++; return; }
      const source = options.source(socketId);
      if (!source || source.roomId !== input.roomId || source.subscriptionId !== input.subscriptionId) return;
      const activity = source && activities.get(source.stamp);
      if (!activity) return;
      remove(activity); counts.accepted++; schedule(source.roomId); arm();
    },
    hide(source: RoomTypingSource) { if (stopped) return; invalidateView(source); schedule(source.roomId); arm(); },
    forget(source: RoomTypingSource) {
      if (stopped) return; invalidateView(source);
      const userId = views.get(source.stamp), account = userId === undefined ? undefined : accounts.get(userId);
      views.delete(source.stamp); account?.views.delete(source.stamp); if (account?.views.size === 0) accounts.delete(userId!);
      if (!options.sources(source.roomId).some(s => s.stamp !== source.stamp)) { caches.delete(source.roomId); pending.delete(source.roomId); }
      else schedule(source.roomId);
      arm();
    },
    invalidateUser(userId: string, roomIds: readonly string[]) {
      if (stopped) return;
      for (const roomId of roomIds) {
        const cache = caches.get(roomId);
        for (const [id, grant] of cache?.grants ?? []) if (grant.userId === userId) cache!.grants.delete(id);
        for (const source of options.sources(roomId)) if (source.userId === userId) invalidateView(source);
        schedule(roomId);
      }
      arm();
    },
    invalidateSession(sessionId: string, roomIds: readonly string[]) {
      if (stopped) return;
      for (const roomId of roomIds) {
        const cache = caches.get(roomId);
        for (const [id, grant] of cache?.grants ?? []) if (grant.sessionId === sessionId) cache!.grants.delete(id);
        for (const source of options.sources(roomId)) if (source.sessionId === sessionId) invalidateView(source);
        schedule(roomId);
      }
      arm();
    },
    invalidateRoom(roomId: string) { if (stopped) return; caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); schedule(roomId); arm(); },
    invalidateAll() { if (stopped) return; for (const roomId of new Set([...caches.keys(), ...byRoom.keys()])) { caches.delete(roomId); for (const source of options.sources(roomId)) invalidateView(source); schedule(roomId); } arm(); },
    getDiagnostics: () => Object.freeze({ ...counts, sources: activities.size, accountViews: views.size, accounts: accounts.size, rooms: caches.size, expiryEntries: expiries.size, timerCount: Number(timer !== undefined) + Number(coalesce !== undefined), pending: pending.size, active: 0 }),
    stop() { if (stopped) return; stopped = true; if (timer !== undefined) clock.clearTimeout(timer); if (coalesce !== undefined) clock.clearTimeout(coalesce); timer = coalesce = undefined; caches.clear(); activities.clear(); byRoom.clear(); views.clear(); accounts.clear(); pending.clear(); expiries.clear(); },
  });
}
