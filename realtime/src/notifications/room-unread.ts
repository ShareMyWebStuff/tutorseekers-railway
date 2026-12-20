import { setImmediate } from "node:timers/promises";
import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";

export type RoomUnreadTargets = Readonly<{ userId: string; reset: boolean }>;
export type RoomUnreadBatch = Readonly<{ messages: readonly string[]; rooms: readonly string[]; users: readonly string[] }>;

/** Capture before the ordinary room dispatcher coalesces messages: a hidden
 * last author must not erase an earlier visible author's invalidation. One
 * bounded batch query replaces per-message/per-recipient database work. */
export function createRoomUnreadInvalidator(options: {
  connectedUsers(): readonly string[];
  recipients(batch: RoomUnreadBatch, users: readonly string[]): Promise<readonly RoomUnreadTargets[]>;
  emit(userId: string, reset: boolean): void;
  onError(): void;
  delayMs?: number;
  capacity?: number;
}) {
  const messages = new Set<string>(), rooms = new Set<string>(), users = new Set<string>();
  const capacity = options.capacity ?? 512;
  let timer: ReturnType<typeof setTimeout> | undefined, active: Promise<void> | undefined;
  let stopped = false, recovery = false;
  const counters = { batches: 0, emitted: 0, overflows: 0, failures: 0, maximumPending: 0 };
  const schedule = () => {
    if (stopped || active || timer || !recovery && !messages.size && !rooms.size && !users.size) return;
    timer = setTimeout(() => { timer = undefined; active = run().finally(() => { active = undefined; schedule(); }); }, options.delayMs ?? 40);
    timer.unref?.();
  };
  async function run() {
    const snapshot = options.connectedUsers();
    const batch = { messages: [...messages], rooms: [...rooms], users: [...users] }, reset = recovery;
    messages.clear(); rooms.clear(); users.clear(); recovery = false;
    try {
      counters.batches++;
      if (reset) {
        // Queue overload/listener recovery withdraws possibly stale private
        // state. No activity-specific metadata accompanies this recovery hint.
        for (let i = 0; i < snapshot.length && !stopped; i++) {
          options.emit(snapshot[i], true); counters.emitted++;
          if (i % 100 === 99) await setImmediate();
        }
      } else if (snapshot.length) {
        // Bounded connected-user slices avoid oversized parameter arrays.
        for (let offset = 0; offset < snapshot.length && !stopped; offset += 1_000) {
          const targets = await options.recipients(batch, snapshot.slice(offset, offset + 1_000));
          for (let i = 0; i < targets.length && !stopped; i++) {
            options.emit(targets[i].userId, targets[i].reset); counters.emitted++;
            if (i % 100 === 99) await setImmediate();
          }
        }
      }
    } catch {
      counters.failures++; options.onError();
      // A failed targeting query must not strand a confirmed withdrawal. One
      // generic recovery bit clears stale private snapshots without further
      // database work, and coalesces any signals already waiting behind it.
      if (!stopped) { recovery = true; messages.clear(); rooms.clear(); users.clear(); }
    }
  }
  const add = (set: Set<string>, value: string) => {
    if (stopped || recovery) return;
    if (!set.has(value) && messages.size + rooms.size + users.size >= capacity) {
      counters.overflows++; recovery = true; messages.clear(); rooms.clear(); users.clear();
    } else set.add(value);
    counters.maximumPending = Math.max(counters.maximumPending, messages.size + rooms.size + users.size);
    schedule();
  };
  return {
    /** Only validated database events reach this path. Other members' changes
     * neither change this viewer's unread authority nor require a frame. An
     * unknown/legacy room event still follows the conservative reset path. */
    receive(event: DatabaseRealtimeEvent) {
      if (stopped) return;
      if (event.type === "chat.room.message_created" || event.type === "chat.room.message_moderated") add(messages, event.messageId);
      else if (event.type === "chat.room.access_changed") add(rooms, event.roomId);
      else if (event.type === "chat.room.membership_changed") options.emit(event.userId, true);
      else if (event.type === "chat.room.account_changed" || event.type === "user.access_changed") { options.emit(event.userId, true); add(users, event.userId); }
      else if (event.type === "chat.room.read_changed") options.emit(event.userId, false);
    },
    message: (id: string) => add(messages, id),
    room: (id: string) => add(rooms, id),
    user: (id: string) => add(users, id),
    ownRead(userId: string) { if (!stopped) options.emit(userId, false); },
    withdraw(userId: string) { if (!stopped) options.emit(userId, true); },
    recover() { if (stopped) return; recovery = true; messages.clear(); rooms.clear(); users.clear(); schedule(); },
    diagnostics: () => ({ ...counters, pending: messages.size + rooms.size + users.size, timer: !!timer, active: !!active, recovery, stopped }),
    async stop() { stopped = true; if (timer) clearTimeout(timer); timer = undefined; messages.clear(); rooms.clear(); users.clear(); recovery = false; await active; },
  };
}
