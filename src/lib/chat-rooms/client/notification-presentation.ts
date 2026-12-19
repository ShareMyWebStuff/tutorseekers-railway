import type { RoomNotificationEvent } from "../../../../shared/realtime/room-notification-events";

export type GroupNotificationCard = Readonly<{ id: string; roomId: string | null; roomName: string | null; count: number | null; announcement: string }>;
export type NotificationPresentationClock = Readonly<{ now(): number; setTimeout(callback: () => void, delay: number): unknown; clearTimeout(timer: unknown): void }>;
type Entry = { card: GroupNotificationCard; deadline: number; authorityDeadline: number; remaining: number | null };
type Pending = { roomId: string | null; roomName: string | null; count: number | null; sound: boolean; authorityDeadline: number };
const clock: NotificationPresentationClock = { now: () => globalThis.performance.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>) };
const empty: readonly GroupNotificationCard[] = Object.freeze([]);
export const notificationPresentationLimits = Object.freeze({ visible: 3, pending: 32, retained: 1024, rooms: 128, lifetimeMs: 6000, soundIntervalMs: 10000, roomIntervalMs: 10000, dedupeMs: 60000 });

/** A fixed-deadline, bounded presentation queue. It never calculates unread
 * counts, advances cursors, fetches history, or owns a transport connection. */
export function createGroupNotificationPresentation(options: { clock?: NotificationPresentationClock; sound?: () => boolean | void } = {}) {
  const time = options.clock ?? clock;
  const listeners = new Set<() => void>(), visible = new Map<string, Entry>(), pending = new Map<string, Pending>();
  const seen = new Map<string, number>(), sequences = new Map<string, bigint>(), cooldowns = new Map<string, number>();
  let snapshot = empty, timer: unknown = null, wakeupAt = Infinity, disposed = false, serial = 0, lastSound = -Infinity, exactCounts = true;
  let accepted = 0, duplicate = 0, aggregated = 0, suppressed = 0, presented = 0, maximumPending = 0;
  const key = (roomId: string | null) => roomId ?? "summary";
  const trim = <V>(map: Map<string, V>, maximum: number) => { while (map.size > maximum) map.delete(map.keys().next().value!); };
  const publish = () => { snapshot = Object.freeze([...visible.values()].map(entry => entry.card)); for (const listener of listeners) listener(); };
  const invalidateExactCounts = () => {
    if (disposed || !exactCounts) return;
    exactCounts = false;
    for (const entry of visible.values()) entry.card = { ...entry.card, count: null };
    for (const item of pending.values()) item.count = null;
    publish();
  };
  const prune = () => { for (const [id, until] of seen) if (until <= time.now()) seen.delete(id); for (const [id, until] of cooldowns) if (until <= time.now()) cooldowns.delete(id); };
  const show = (item: Pending) => {
    const id = `group-notification-${++serial}`, announcement = item.roomName ? `New messages in ${item.roomName}.` : "You have new messages in a chat room.";
    visible.set(key(item.roomId), { card: { id, roomId: item.roomId, roomName: item.roomName, count: item.count, announcement }, deadline: time.now() + notificationPresentationLimits.lifetimeMs, authorityDeadline: item.authorityDeadline, remaining: null });
    cooldowns.set(key(item.roomId), time.now() + notificationPresentationLimits.roomIntervalMs); trim(cooldowns, notificationPresentationLimits.rooms);
    presented++;
    if (item.sound && time.now() - lastSound >= notificationPresentationLimits.soundIntervalMs) {
      try { if (options.sound?.() !== false) lastSound = time.now(); } catch { /* Optional audio never affects delivery. */ }
    }
  };
  const promote = () => {
    for (const [id, item] of pending) {
      if (item.authorityDeadline <= time.now()) { pending.delete(id); continue; }
      if (visible.size >= notificationPresentationLimits.visible) break;
      if ((cooldowns.get(id) ?? 0) > time.now()) continue;
      pending.delete(id); show(item);
    }
  };
  const schedule = () => {
    if (disposed) return;
    let next = Infinity;
    for (const entry of visible.values()) next = Math.min(next, entry.authorityDeadline, entry.remaining === null ? entry.deadline : Infinity);
    if (visible.size < notificationPresentationLimits.visible) for (const id of pending.keys()) next = Math.min(next, Math.max(time.now(), cooldowns.get(id) ?? time.now()));
    // Preserve a running callback when ordinary input has not moved the next
    // deadline earlier. Replacing a due callback on every staggered event can
    // starve it even though the calculated deadline itself is fixed.
    if (timer !== null && Number.isFinite(next) && wakeupAt <= next) return;
    if (timer !== null) time.clearTimeout(timer);
    timer = null; wakeupAt = Infinity;
    if (Number.isFinite(next)) { wakeupAt = next; timer = time.setTimeout(tick, Math.max(0, next - time.now())); }
  };
  const tick = () => { timer = null; wakeupAt = Infinity; if (disposed) return; for (const [id, entry] of visible) if (entry.authorityDeadline <= time.now() || entry.remaining === null && entry.deadline <= time.now()) visible.delete(id); prune(); promote(); publish(); schedule(); };
  const clear = (roomId?: string | null) => {
    if (roomId === undefined || roomId === null) { visible.clear(); pending.clear(); }
    else { visible.delete(roomId); pending.delete(roomId); visible.delete("summary"); pending.delete("summary"); }
    promote(); publish(); schedule();
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => empty,
    receive(event: RoomNotificationEvent, serverNow = options.clock ? time.now() : Date.now()) {
      if (disposed || event.expiresAt <= serverNow || event.authorityExpiresAt <= serverNow) { suppressed++; return false; }
      prune();
      const id = `${event.roomId}:${event.messageId}`, sequence = BigInt(event.sequence);
      if (seen.has(id)) { duplicate++; return false; }
      if (seen.size >= notificationPresentationLimits.retained) invalidateExactCounts();
      seen.set(id, time.now() + notificationPresentationLimits.dedupeMs); trim(seen, notificationPresentationLimits.retained);
      sequences.set(event.roomId, sequence > (sequences.get(event.roomId) ?? BigInt(0)) ? sequence : sequences.get(event.roomId)!); trim(sequences, notificationPresentationLimits.rooms); accepted++;
      const existing = visible.get(event.roomId), authorityDeadline = time.now() + Math.max(0, event.authorityExpiresAt - Math.max(event.issuedAt, serverNow));
      if (existing) { existing.card = { ...existing.card, count: existing.card.count === null ? null : existing.card.count + 1 }; existing.authorityDeadline = Math.min(existing.authorityDeadline, authorityDeadline); aggregated++; }
      else {
        const queued = pending.get(event.roomId);
        if (queued) { if (queued.count !== null) queued.count++; queued.sound ||= event.sound; queued.authorityDeadline = Math.min(queued.authorityDeadline, authorityDeadline); aggregated++; }
        else if (visible.size < notificationPresentationLimits.visible && (cooldowns.get(event.roomId) ?? 0) <= time.now()) show({ roomId: event.roomId, roomName: event.roomName, count: exactCounts ? 1 : null, sound: event.sound, authorityDeadline });
        else if (pending.size < notificationPresentationLimits.pending - 1) pending.set(event.roomId, { roomId: event.roomId, roomName: event.roomName, count: exactCounts ? 1 : null, sound: event.sound, authorityDeadline });
        else {
          // Overflow contains no room list or unverifiable numeric unread total.
          const overflow = pending.get("summary");
          if (overflow) overflow.authorityDeadline = Math.min(overflow.authorityDeadline, authorityDeadline);
          else pending.set("summary", { roomId: null, roomName: null, count: null, sound: false, authorityDeadline });
          aggregated++;
        }
      }
      maximumPending = Math.max(maximumPending, pending.size); publish(); schedule(); return true;
    },
    dismiss(id: string) { for (const [room, entry] of visible) if (entry.card.id === id) visible.delete(room); promote(); publish(); schedule(); },
    pause(id: string) { for (const entry of visible.values()) if (entry.card.id === id && entry.remaining === null) entry.remaining = Math.max(0, entry.deadline - time.now()); schedule(); },
    resume(id: string) { for (const entry of visible.values()) if (entry.card.id === id && entry.remaining !== null) { entry.deadline = time.now() + entry.remaining; entry.remaining = null; } schedule(); },
    clear,
    invalidateExactCounts,
    reset() { clear(); seen.clear(); sequences.clear(); cooldowns.clear(); exactCounts = true; lastSound = -Infinity; },
    dispose() { if (disposed) return; disposed = true; if (timer !== null) time.clearTimeout(timer); timer = null; wakeupAt = Infinity; visible.clear(); pending.clear(); seen.clear(); sequences.clear(); cooldowns.clear(); snapshot = empty; listeners.clear(); },
    diagnostics: () => ({ accepted, duplicate, aggregated, suppressed, presented, visible: visible.size, pending: pending.size, retained: seen.size, rooms: sequences.size, timer: timer === null ? 0 : 1, listeners: listeners.size, maximumPending, disposed }),
  });
}

export type GroupNotificationPresentation = ReturnType<typeof createGroupNotificationPresentation>;
