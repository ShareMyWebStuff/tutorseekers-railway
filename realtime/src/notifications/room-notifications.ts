import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { RoomNotificationTarget } from "./room-group-store";

/** Fixed-deadline batches preserve ordinary running work. Security changes
 * fence only their actual authority dependencies before dispatcher admission. */
export function createRoomNotificationPublisher(options: {
  connectedUsers(): readonly string[];
  sessionUser?(sessionId: string): string | undefined;
  recipients(messageIds: readonly string[], users: readonly string[]): Promise<readonly RoomNotificationTarget[]>;
  emit(userId: string, payload: RoomNotificationTarget["payload"], target: RoomNotificationTarget): unknown;
  reset(userId: string, roomId: string | null): void;
  onError(): void;
  delayMs?: number; now?: () => number; capacity?: number;
}) {
  const now = options.now ?? Date.now, capacity = options.capacity ?? 512;
  type Pending = { occurred: number; securitySerial: number };
  type Authority = { key: string; userId: string; roomId: string; ownerUserId: string | null; expires: number; messages: Map<string, ReadonlySet<string>> };
  const pending = new Map<string, Pending>(), seen = new Map<string, number>();
  const accountChanges = new Map<string, number>(), sessionChanges = new Map<string, number>();
  const roomChanges = new Map<string, number>(), membershipChanges = new Map<string, number>();
  const authorities = new Map<string, Authority>(), owners = new Map<string, Set<string>>(), viewers = new Map<string, Set<string>>(), rooms = new Map<string, Set<string>>();
  let securitySerial = 0, overflowSerial = 0;
  let active: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, dedupeTimer: ReturnType<typeof setTimeout> | undefined, authorityTimer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  type Fence = { all: boolean; users: Set<string>; rooms: Set<string>; memberships: Set<string>; messages: Set<string> };
  let fence: Fence | undefined;
  const invalidate = (kind: "users" | "rooms" | "memberships", key: string) => {
    if (!fence || fence[kind].has(key)) return;
    if (fence.users.size + fence.rooms.size + fence.memberships.size + fence.messages.size >= 512) fence.all = true;
    else fence[kind].add(key);
  };
  const counts = { accepted: 0, duplicates: 0, stale: 0, overflows: 0, batches: 0, completed: 0, abandoned: 0, emitted: 0, failures: 0, maximumPending: 0, maxSynchronousMs: 0, authorityEvictions: 0, maximumAuthorities: 0 };
  const addIndex = (index: Map<string, Set<string>>, id: string, key: string) => { const keys = index.get(id) ?? new Set<string>(); keys.add(key); index.set(id, keys); };
  const removeIndex = (index: Map<string, Set<string>>, id: string, key: string) => { const keys = index.get(id); keys?.delete(key); if (!keys?.size) index.delete(id); };
  const forget = (authority: Authority) => {
    authorities.delete(authority.key); removeIndex(viewers, authority.userId, authority.key); removeIndex(rooms, authority.roomId, authority.key);
    if (authority.ownerUserId) removeIndex(owners, authority.ownerUserId, authority.key);
  };
  const clearKnown = (userId: string, roomId: string | null) => {
    if (roomId === null) for (const key of [...viewers.get(userId) ?? []]) { const authority = authorities.get(key); if (authority) forget(authority); }
    else { const authority = authorities.get(JSON.stringify([userId, roomId])); if (authority) forget(authority); }
    if (!authorities.size && authorityTimer) { clearTimeout(authorityTimer); authorityTimer = undefined; }
  };
  const reset = (userId: string, roomId: string | null) => { options.reset(userId, roomId); clearKnown(userId, roomId); };
  const resetOwn = (userId: string, roomId: string | null) => { if (options.connectedUsers().includes(userId)) reset(userId, roomId); };
  const resetKnown = (keys: readonly string[]) => {
    const time = now();
    for (const key of keys) { const authority = authorities.get(key); if (!authority) continue;
      if (authority.expires > time) reset(authority.userId, authority.roomId); else forget(authority);
    }
  };
  const resetAll = () => { for (const userId of options.connectedUsers()) reset(userId, null); };
  function scheduleAuthorityExpiry() {
    if (authorityTimer || stopped || !authorities.size) return;
    let next = Infinity; for (const authority of authorities.values()) next = Math.min(next, authority.expires);
    authorityTimer = setTimeout(() => {
      authorityTimer = undefined; const time = now();
      for (const authority of authorities.values()) if (authority.expires <= time) forget(authority);
      scheduleAuthorityExpiry();
    }, Math.max(1, Math.min(30_000, next - now())));
    authorityTimer.unref?.();
  }
  const retainAuthority = (target: RoomNotificationTarget) => {
    const key = JSON.stringify([target.userId, target.payload.roomId]), previous = authorities.get(key);
    const contributions = previous && previous.expires > now() ? new Map(previous.messages) : new Map<string, ReadonlySet<string>>();
    if (!contributions.has(target.payload.messageId) && contributions.size >= 128) {
      reset(target.userId, target.payload.roomId); contributions.clear();
    }
    if (previous) forget(previous);
    if (authorities.size >= 4_096) {
      const oldest = authorities.values().next().value!;
      // Never forget the ability to withdraw a still-visible private card.
      if (oldest.expires > now()) reset(oldest.userId, oldest.roomId); else forget(oldest);
      counts.authorityEvictions++;
    }
    const authority: Authority = { key, userId: target.userId, roomId: target.payload.roomId,
      ownerUserId: target.ownerUserId ?? null, expires: Math.min(target.payload.authorityExpiresAt, now() + 30_000), messages: contributions };
    contributions.set(target.payload.messageId, new Set(target.sessionIds));
    authorities.set(key, authority); addIndex(viewers, authority.userId, key); addIndex(rooms, authority.roomId, key);
    if (authority.ownerUserId) addIndex(owners, authority.ownerUserId, key);
    counts.maximumAuthorities = Math.max(counts.maximumAuthorities, authorities.size); scheduleAuthorityExpiry();
    return authority;
  };
  const recordSecurityChange = (index: Map<string, number>, id: string) => {
    securitySerial++;
    if (!index.has(id) && accountChanges.size + sessionChanges.size + roomChanges.size + membershipChanges.size >= 512) {
      // A bounded overload fence drops older optional work conservatively.
      // It cannot admit a result after losing its security dependency marker.
      overflowSerial = securitySerial; accountChanges.clear(); sessionChanges.clear(); roomChanges.clear(); membershipChanges.clear();
    }
    index.set(id, securitySerial);
  };
  const releaseSecurityChanges = () => { if (!pending.size && !active && !fence) { accountChanges.clear(); sessionChanges.clear(); roomChanges.clear(); membershipChanges.clear(); securitySerial = overflowSerial = 0; } };
  function expireDedupe() {
    if (dedupeTimer || stopped || !seen.size) return;
    let next = Infinity; for (const until of seen.values()) next = Math.min(next, until);
    dedupeTimer = setTimeout(() => {
      dedupeTimer = undefined; for (const [id, until] of seen) if (until <= now()) seen.delete(id);
      expireDedupe();
    }, Math.max(1, next - now()));
    dedupeTimer.unref?.();
  }
  function schedule() {
    if (stopped || active || timer || !pending.size) return;
    timer = setTimeout(() => { timer = undefined; active = run().finally(() => { active = undefined; releaseSecurityChanges(); schedule(); }); }, options.delayMs ?? 30);
    timer.unref?.();
  }
  async function run() {
    const captured: Fence = { all: false, users: new Set(), rooms: new Set(), memberships: new Set(), messages: new Set() }; fence = captured;
    const users = options.connectedUsers(), entries = [...pending].slice(0, 32); for (const [id] of entries) pending.delete(id);
    const current = new Map(entries.filter(([, entry]) => now() - entry.occurred <= 10_000)), messages = [...current.keys()];
    counts.stale += entries.length - messages.length;
    if (!messages.length || !users.length) { fence = undefined; return; }
    counts.batches++;
    try {
      for (let offset = 0; offset < users.length && !stopped; offset += 1_000) {
        const targets = await options.recipients(messages, users.slice(offset, offset + 1_000));
        if (captured.all || stopped) { counts.abandoned++; return; }
        let batchStarted = performance.now();
        for (let i = 0; i < targets.length; i++) {
          if (captured.all || stopped) { counts.abandoned++; return; }
          const target = targets[i], entry = current.get(target.payload.messageId);
          const accountChanged = entry && ((accountChanges.get(target.userId) ?? 0) > entry.securitySerial
            || target.ownerUserId && (accountChanges.get(target.ownerUserId) ?? 0) > entry.securitySerial);
          if (entry && entry.securitySerial >= overflowSerial && !accountChanged && !captured.messages.has(target.payload.messageId)
            && (roomChanges.get(target.payload.roomId) ?? 0) <= entry.securitySerial
            && (membershipChanges.get(JSON.stringify([target.userId, target.payload.roomId])) ?? 0) <= entry.securitySerial
            && !captured.users.has(target.userId) && !captured.rooms.has(target.payload.roomId)
            && !captured.memberships.has(JSON.stringify([target.userId, target.payload.roomId]))
            && target.payload.expiresAt > now() && target.payload.authorityExpiresAt > now()) {
            const sessionIds = target.sessionIds.filter(id => (sessionChanges.get(id) ?? 0) <= entry.securitySerial);
            if (sessionIds.length) { const safe = sessionIds.length === target.sessionIds.length ? target : { ...target, sessionIds };
              const authority = retainAuthority(safe), result = options.emit(safe.userId, safe.payload, safe);
              const emitted: readonly string[] | undefined = Array.isArray(result) && result.every(id => typeof id === "string" && safe.sessionIds.includes(id)) ? result : undefined;
              if (emitted !== undefined && authorities.get(authority.key) === authority) {
                if (emitted.length) authority.messages.set(safe.payload.messageId, new Set(emitted));
                else { authority.messages.delete(safe.payload.messageId); if (!authority.messages.size) forget(authority); }
              }
              if (emitted === undefined || emitted.length) counts.emitted++;
            }
          }
          if (i % 50 === 49 || performance.now() - batchStarted >= 8) {
            counts.maxSynchronousMs = Math.max(counts.maxSynchronousMs, performance.now() - batchStarted); await setImmediate(); batchStarted = performance.now();
          }
        }
        counts.maxSynchronousMs = Math.max(counts.maxSynchronousMs, performance.now() - batchStarted);
      }
      counts.completed++;
    } catch { counts.failures++; options.onError(); }
    finally { if (fence === captured) fence = undefined; }
  }
  return {
    receive(event: DatabaseRealtimeEvent) {
      if (stopped) return;
      if (event.type === "chat.room.message_moderated") {
        // A commit may arrive while a pre-removal SELECT yields. Retire only
        // this message's captured/pending contribution; unrelated work lives.
        if (fence) { if (fence.messages.size >= 512) fence.all = true; else fence.messages.add(event.messageId); }
        pending.delete(event.messageId);
        if (seen.size >= 4_096) seen.delete(seen.keys().next().value!);
        seen.set(event.messageId, now() + 60_000); expireDedupe(); releaseSecurityChanges();
      } else if (event.type === "chat.room.message_created") {
        const time = now(), occurred = Date.parse(event.occurredAt);
        if (!Number.isFinite(occurred) || time - occurred > 10_000 || occurred > time + 1_000) { counts.stale++; return; }
        for (const [id, expires] of seen) if (expires <= time) seen.delete(id);
        if (seen.has(event.messageId)) { counts.duplicates++; return; }
        if (seen.size >= 4_096) seen.delete(seen.keys().next().value!);
        seen.set(event.messageId, time + 60_000); expireDedupe();
        if (pending.size >= capacity) { counts.overflows++; return; }
        pending.set(event.messageId, { occurred, securitySerial }); counts.accepted++; counts.maximumPending = Math.max(counts.maximumPending, pending.size); schedule();
      } else if (event.type === "chat.notifications.preference_changed" || event.type === "chat.room.membership_changed") {
        if (event.roomId === null) invalidate("users", event.userId); else invalidate("memberships", JSON.stringify([event.userId, event.roomId]));
        if (event.type === "chat.room.membership_changed") recordSecurityChange(membershipChanges, JSON.stringify([event.userId, event.roomId]));
        resetOwn(event.userId, event.roomId);
        releaseSecurityChanges();
      } else if (event.type === "chat.room.access_changed") {
        recordSecurityChange(roomChanges, event.roomId); invalidate("rooms", event.roomId); resetKnown([...rooms.get(event.roomId) ?? []]); releaseSecurityChanges();
      } else if (event.type === "chat.room.account_changed" || event.type === "user.access_changed") {
        recordSecurityChange(accountChanges, event.userId);
        const related = [...owners.get(event.userId) ?? []]; resetOwn(event.userId, null); resetKnown(related); releaseSecurityChanges();
      } else if (event.type === "session.revoked") {
        recordSecurityChange(sessionChanges, event.sessionId);
        const user = options.sessionUser?.(event.sessionId); if (user) resetOwn(user, null);
        releaseSecurityChanges();
      }
    },
    recover() { if (stopped) return; if (fence) fence.all = true; pending.clear(); resetAll(); releaseSecurityChanges(); },
    withdrawSessions(userId: string, roomId: string, messageId: string): readonly string[] {
      const authority = authorities.get(JSON.stringify([userId, roomId]));
      if (!authority || authority.expires <= now()) return [];
      const sessions = authority.messages.get(messageId); authority.messages.delete(messageId);
      if (!authority.messages.size) forget(authority);
      if (!authorities.size && authorityTimer) { clearTimeout(authorityTimer); authorityTimer = undefined; }
      return sessions ? [...sessions] : [];
    },
    diagnostics: () => ({ ...counts, pending: pending.size, retained: seen.size, authorities: authorities.size, ownerIndex: owners.size, viewerIndex: viewers.size, roomIndex: rooms.size, securityAccounts: accountChanges.size, securitySessions: sessionChanges.size, securityRooms: roomChanges.size, securityMemberships: membershipChanges.size,
      timer: !!timer, dedupeTimer: !!dedupeTimer, authorityTimer: !!authorityTimer, active: !!active, stopped }),
    async stop() {
      stopped = true; if (fence) fence.all = true;
      if (timer) clearTimeout(timer); timer = undefined; if (dedupeTimer) clearTimeout(dedupeTimer); dedupeTimer = undefined;
      if (authorityTimer) clearTimeout(authorityTimer); authorityTimer = undefined;
      pending.clear(); seen.clear(); authorities.clear(); viewers.clear(); owners.clear(); rooms.clear(); await active;
      accountChanges.clear(); sessionChanges.clear(); roomChanges.clear(); membershipChanges.clear(); securitySerial = overflowSerial = 0;
    },
  };
}
