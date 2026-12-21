import type { RoomNotificationEvent } from "../../../../shared/realtime/room-notification-events";

export type GroupNotificationCard = Readonly<{ id: string; roomId: string | null; roomName: string | null; count: number | null; announcement: string }>;
export type NotificationPresentationClock = Readonly<{ now(): number; setTimeout(callback: () => void, delay: number): unknown; clearTimeout(timer: unknown): void }>;
type Contribution = { contributions: Map<string,boolean>; incomplete: boolean; cohort: number };
type Entry = Contribution & { card: GroupNotificationCard; deadline: number; authorityDeadline: number; remaining: number | null };
type Pending = Contribution & { roomId: string | null; roomName: string | null; count: number | null; sound: boolean; authorityDeadline: number };
const clock: NotificationPresentationClock = { now: () => globalThis.performance.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>) };
const empty: readonly GroupNotificationCard[] = Object.freeze([]);
export const notificationPresentationLimits = Object.freeze({ visible: 3, pending: 32, retained: 1024, rooms: 128, contributions: 128, lifetimeMs: 6000, soundIntervalMs: 10000, roomIntervalMs: 10000, dedupeMs: 60000 });

/** A fixed-deadline, bounded presentation queue. It never calculates unread
 * counts, advances cursors, fetches history, or owns a transport connection. */
export function createGroupNotificationPresentation(options: { clock?: NotificationPresentationClock; sound?: () => boolean | void } = {}) {
  const time = options.clock ?? clock;
  const listeners = new Set<() => void>(), visible = new Map<string, Entry>(), pending = new Map<string, Pending>();
  const seen = new Map<string, { until: number; cohort: number | null; withdrawn?: true }>(), sequences = new Map<string, bigint>(), cooldowns = new Map<string, number>();
  const withdrawn = new Map<string, number>();
  let snapshot = empty, timer: unknown = null, wakeupAt = Infinity, disposed = false, serial = 0, cohortSerial = 0, lastSound = -Infinity, exactCounts = true, uncertainUntil = -Infinity;
  let accepted = 0, duplicate = 0, aggregated = 0, suppressed = 0, presented = 0, maximumPending = 0;
  const key = (roomId: string | null) => roomId ?? "summary";
  const trim = <V>(map: Map<string, V>, maximum: number) => { while (map.size > maximum) map.delete(map.keys().next().value!); };
  const publish = () => { snapshot = Object.freeze([...visible.values()].map(entry => {
    // Keep the ordinary card as the baseline. Derive the wording from the
    // surviving contributions after every aggregation or withdrawal.
    if(entry.incomplete || ![...entry.contributions.values()].includes(true))return entry.card;
    return {...entry.card,announcement:entry.card.roomName
      ? "You were mentioned in "+entry.card.roomName+"."
      : "Someone mentioned you in a chat room."};
  })); for (const listener of listeners) listener(); };
  const invalidateExactCounts = () => {
    if (disposed || !exactCounts) return;
    exactCounts = false;
    for (const entry of visible.values()) entry.card = { ...entry.card, count: null };
    for (const item of pending.values()) item.count = null;
    publish();
  };
  const prune = () => { for (const [id, item] of seen) if (item.until <= time.now()) seen.delete(id); for (const [id, until] of cooldowns) if (until <= time.now()) cooldowns.delete(id); for (const [id, until] of withdrawn) if (until <= time.now()) withdrawn.delete(id); };
  const track = (item: Contribution, id: string, mention:boolean) => {
    if (item.contributions.size >= notificationPresentationLimits.contributions) item.incomplete = true;
    else item.contributions.set(id,mention);
    return !item.incomplete;
  };
  const show = (item: Pending) => {
    const id = `group-notification-${++serial}`, announcement = item.roomName ? `New messages in ${item.roomName}.` : "You have new messages in a chat room.";
    visible.set(key(item.roomId), { card: { id, roomId: item.roomId, roomName: item.roomName, count: item.count, announcement }, deadline: time.now() + notificationPresentationLimits.lifetimeMs, authorityDeadline: item.authorityDeadline, remaining: null, contributions: item.contributions, incomplete: item.incomplete, cohort: item.cohort });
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
      if (withdrawn.has(id) || time.now() < uncertainUntil) { suppressed++; return false; }
      if (seen.has(id)) { duplicate++; return false; }
      if (seen.size >= notificationPresentationLimits.retained) invalidateExactCounts();
      const receipt = { until: time.now() + notificationPresentationLimits.dedupeMs, cohort: null as number | null };
      seen.set(id, receipt); trim(seen, notificationPresentationLimits.retained);
      sequences.set(event.roomId, sequence > (sequences.get(event.roomId) ?? BigInt(0)) ? sequence : sequences.get(event.roomId)!); trim(sequences, notificationPresentationLimits.rooms); accepted++;
      const existing = visible.get(event.roomId), authorityDeadline = time.now() + Math.max(0, event.authorityExpiresAt - Math.max(event.issuedAt, serverNow));
      if (existing) { track(existing, id,event.kind==="mention"); receipt.cohort = existing.cohort; existing.card = { ...existing.card, count: existing.card.count === null ? null : existing.card.count + 1 }; existing.authorityDeadline = Math.min(existing.authorityDeadline, authorityDeadline); aggregated++; }
      else {
        const queued = pending.get(event.roomId);
        if (queued) { track(queued, id,event.kind==="mention"); receipt.cohort = queued.cohort; if (queued.count !== null) queued.count++; queued.sound ||= event.sound; queued.authorityDeadline = Math.min(queued.authorityDeadline, authorityDeadline); aggregated++; }
        else if (visible.size < notificationPresentationLimits.visible && (cooldowns.get(event.roomId) ?? 0) <= time.now()) { receipt.cohort = ++cohortSerial; show({ roomId: event.roomId, roomName: event.roomName, count: exactCounts ? 1 : null, sound: event.sound, authorityDeadline, contributions: new Map([[id,event.kind==="mention"]]), incomplete: false, cohort: receipt.cohort }); }
        else if (pending.size < notificationPresentationLimits.pending - 1) { receipt.cohort = ++cohortSerial; pending.set(event.roomId, { roomId: event.roomId, roomName: event.roomName, count: exactCounts ? 1 : null, sound: event.sound, authorityDeadline, contributions: new Map([[id,event.kind==="mention"]]), incomplete: false, cohort: receipt.cohort }); }
        else {
          // Overflow contains no room list or unverifiable numeric unread total.
          const overflow = pending.get("summary");
          if (overflow) { track(overflow, id,event.kind==="mention"); receipt.cohort = overflow.cohort; overflow.authorityDeadline = Math.min(overflow.authorityDeadline, authorityDeadline); }
          else { receipt.cohort = ++cohortSerial; pending.set("summary", { roomId: null, roomName: null, count: null, sound: false, authorityDeadline, contributions: new Map([[id,event.kind==="mention"]]), incomplete: false, cohort: receipt.cohort }); }
          aggregated++;
        }
      }
      maximumPending = Math.max(maximumPending, pending.size); publish(); schedule(); return true;
    },
    dismiss(id: string) { for (const [room, entry] of visible) if (entry.card.id === id) visible.delete(room); promote(); publish(); schedule(); },
    pause(id: string) { for (const entry of visible.values()) if (entry.card.id === id && entry.remaining === null) entry.remaining = Math.max(0, entry.deadline - time.now()); schedule(); },
    resume(id: string) { for (const entry of visible.values()) if (entry.card.id === id && entry.remaining !== null) { entry.deadline = time.now() + entry.remaining; entry.remaining = null; } schedule(); },
    clear,
    withdraw(roomId: string, messageId: string) {
      if (disposed) return;
      prune(); const id = `${roomId}:${messageId}`;
      const receipt = seen.get(id);
      if (receipt?.withdrawn || withdrawn.has(id)) return;
      if (withdrawn.size >= notificationPresentationLimits.retained && !withdrawn.has(id)) {
        // At overload, do not forget a still-live withdrawal and accept an old
        // frame as new. Optional presentation pauses for its finite ingress life.
        uncertainUntil = time.now() + notificationPresentationLimits.lifetimeMs; withdrawn.clear();
      }
      withdrawn.set(id, time.now() + notificationPresentationLimits.lifetimeMs);
      seen.set(id, { until: time.now() + notificationPresentationLimits.dedupeMs, cohort: receipt?.cohort ?? null, withdrawn: true }); trim(seen, notificationPresentationLimits.retained);
      // Reuse the bounded dedupe receipt's scalar cohort to identify later
      // contributions without duplicating another message-ID collection.
      for (const [room, entry] of visible) if (entry.contributions.delete(id) || receipt?.cohort === entry.cohort) {
        if (entry.card.count === 1 || !entry.contributions.size && (entry.card.count === null || !entry.incomplete)) visible.delete(room);
        else entry.card = { ...entry.card, count: entry.card.count === null ? null : entry.card.count - 1 };
      } else if (entry.incomplete && !receipt?.cohort && (room === roomId || room === "summary")) visible.delete(room);
      for (const [room, item] of pending) if (item.contributions.delete(id) || receipt?.cohort === item.cohort) {
        if (item.count === 1 || !item.contributions.size && (item.count === null || !item.incomplete)) pending.delete(room);
        else item.count = item.count === null ? null : item.count - 1;
      } else if (item.incomplete && !receipt?.cohort && (room === roomId || room === "summary")) pending.delete(room);
      promote(); publish(); schedule();
    },
    invalidateExactCounts,
    reset() { clear(); seen.clear(); sequences.clear(); cooldowns.clear(); withdrawn.clear(); uncertainUntil = -Infinity; exactCounts = true; lastSound = -Infinity; },
    dispose() { if (disposed) return; disposed = true; if (timer !== null) time.clearTimeout(timer); timer = null; wakeupAt = Infinity; visible.clear(); pending.clear(); seen.clear(); withdrawn.clear(); sequences.clear(); cooldowns.clear(); snapshot = empty; listeners.clear(); },
    diagnostics: () => ({ accepted, duplicate, aggregated, suppressed, presented, visible: visible.size, pending: pending.size, retained: seen.size, withdrawals: withdrawn.size, contributions: [...visible.values(), ...pending.values()].reduce((total, item) => total + item.contributions.size, 0), rooms: sequences.size, timer: timer === null ? 0 : 1, listeners: listeners.size, maximumPending, disposed }),
  });
}

export type GroupNotificationPresentation = ReturnType<typeof createGroupNotificationPresentation>;
