import type { RoomNotificationEvent } from "../../../../shared/realtime/room-notification-events";
import type { NotificationPresentationClock } from "./notification-presentation";

/** A short foreground ownership handoff, never an offline notification queue.
 * Ordinary events share the original deadline and cannot retain older work. */
export function createNotificationHandoff(clock: NotificationPresentationClock = { now: () => globalThis.performance.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>) }, onOverflow?: () => void) {
  const events = new Map<string, RoomNotificationEvent>();
  let timer: unknown = null, deadline = Infinity, generation = 0;
  const clear = (roomId?: string | null) => {
    if (roomId === undefined || roomId === null) events.clear();
    else for (const [id, event] of events) if (event.roomId === roomId) events.delete(id);
    if (!events.size) { generation++; if (timer !== null) clock.clearTimeout(timer); timer = null; deadline = Infinity; }
  };
  return Object.freeze({
    push(event: RoomNotificationEvent) {
      if (clock.now() >= deadline) clear();
      const key = `${event.roomId}:${event.messageId}`;
      if (events.has(key)) return true;
      if (events.size >= 32) { onOverflow?.(); return false; }
      events.set(key, event);
      if (timer === null) { deadline = clock.now() + 1000; const current = generation; timer = clock.setTimeout(() => { if (current === generation) clear(); }, 1000); }
      return true;
    },
    drain() { const values = clock.now() < deadline ? [...events.values()] : []; clear(); return values; },
    clear,
    withdraw(roomId: string, messageId: string) { events.delete(`${roomId}:${messageId}`); if (!events.size) clear(); },
    diagnostics: () => ({ pending: events.size, timer: timer === null ? 0 : 1, deadline }),
  });
}
