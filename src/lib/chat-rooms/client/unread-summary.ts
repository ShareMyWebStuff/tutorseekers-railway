import type { RoomUnreadSummary } from "../../../../shared/chat-room-unread";

const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,39})$/.test(value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isRoomUnreadSummary(value: unknown): value is RoomUnreadSummary {
  if (!value || typeof value !== "object" || !("total" in value) || !("unreadRooms" in value) || !("rooms" in value)
    || !decimal(value.total) || !decimal(value.unreadRooms) || !Array.isArray(value.rooms) || value.rooms.length > 100) return false;
  const seen = new Set<string>();
  return value.rooms.every((room: unknown) => {
    if (!room || typeof room !== "object" || !("roomId" in room) || !("count" in room)
      || typeof room.roomId !== "string" || !uuid.test(room.roomId) || !decimal(room.count) || seen.has(room.roomId)) return false;
    seen.add(room.roomId); return true;
  });
}
export function groupUnreadBadge(count: string | null) {
  const positive = count !== null && decimal(count) && BigInt(count) > BigInt(0);
  return { positive, text: positive ? BigInt(count!) > BigInt(99) ? "99+" : count : "",
    label: count === null ? "Chat Rooms, checking unread messages" : `Chat Rooms, ${count} unread group messages` };
}

export class UnreadSummaryError extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0) { super("Unread summary unavailable"); }
}
type Timer = ReturnType<typeof setTimeout> | number;
export type UnreadSummaryClock = { setTimeout(fn: () => void, ms: number): Timer; clearTimeout(timer: Timer): void };
export type UnreadSummaryState = Readonly<{ total: string | null; unreadRooms: string | null; rooms: RoomUnreadSummary["rooms"]; status: "idle" | "loading" | "ready" | "refreshing" | "unavailable" }>;
const empty: UnreadSummaryState = Object.freeze({ total: null, unreadRooms: null, rooms: [], status: "idle" });

/** One physical request and one non-resetting follow-up timer. Ordinary hints
 * cannot abort useful work or extend its deadline. A security reset fences and
 * conceals the old snapshot immediately; it never turns an error into zero. */
export function createUnreadSummaryController(options: {
  load(rooms: readonly string[], signal: AbortSignal): Promise<RoomUnreadSummary>;
  clock?: UnreadSummaryClock;
  isOnline?(): boolean;
}) {
  const clock = options.clock ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer) };
  const subscribers = new Set<() => void>(), interests = new Map<string, number>();
  let state = empty, running = false, suspended = false, exhausted = false, dirty = false, generation = 0, retries = 0;
  let timer: Timer | undefined, deadline: Timer | undefined, request: AbortController | undefined;
  const online = () => options.isOnline?.() ?? (typeof navigator === "undefined" || navigator.onLine !== false);
  const publish = (next: UnreadSummaryState) => {
    if (JSON.stringify(state) === JSON.stringify(next)) return;
    state = Object.freeze(next); for (const subscriber of subscribers) subscriber();
  };
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const schedule = (delay = 200) => {
    if (!running || suspended || exhausted || request || timer !== undefined || !dirty || !online()) return;
    timer = clock.setTimeout(() => { timer = undefined; void run(); }, delay);
  };
  async function run() {
    if (!running || suspended || request || !dirty || !online()) return;
    const abort = new AbortController(), expected = generation;
    request = abort; dirty = false;
    publish({ ...state, status: state.total === null ? "loading" : "refreshing" });
    deadline = clock.setTimeout(() => abort.abort(), 12_000);
    let retryDelay = 200;
    try {
      const result = await options.load([...interests.keys()].slice(0, 100), abort.signal);
      if (!running || suspended || expected !== generation) return;
      if (abort.signal.aborted) throw new UnreadSummaryError(503);
      if (!isRoomUnreadSummary(result)) throw new UnreadSummaryError(503);
      retries = 0;
      publish({ ...result, rooms: result.rooms.map(room => Object.freeze({ ...room })), status: "ready" });
    } catch (error) {
      if (!running || suspended || expected !== generation) return;
      if (error instanceof UnreadSummaryError && [401, 403, 404].includes(error.status)) {
        suspended = true; dirty = false; generation++; publish({ ...empty, status: "unavailable" });
      } else {
        publish({ ...state, status: "unavailable" });
        if (++retries <= 3) {
          dirty = true;
          retryDelay = Math.max(1_000 * 2 ** (retries - 1), error instanceof UnreadSummaryError ? Math.min(120_000, error.retryAfterMs) : 0);
        } else { exhausted = true; dirty = false; }
      }
    } finally {
      if (deadline !== undefined) clock.clearTimeout(deadline); deadline = undefined;
      if (request === abort) request = undefined;
      schedule(retryDelay);
    }
  }
  const invalidate = (reset = false) => {
    if (!running || suspended) return;
    if (reset) { generation++; request?.abort(); publish({ ...empty, status: "loading" }); }
    if (exhausted) return;
    dirty = true; schedule();
  };
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => empty,
    subscribe(fn: () => void) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    start() { if (running) return; running = true; suspended = false; exhausted = false; retries = 0; invalidate(); },
    stop() {
      running = false; suspended = true; generation++; dirty = false; request?.abort(); clearTimer();
      if (deadline !== undefined) clock.clearTimeout(deadline); deadline = undefined;
      interests.clear();
      publish(empty);
    },
    suspend() { suspended = true; generation++; dirty = false; request?.abort(); clearTimer(); publish(empty); },
    recover() { if (!running) return; suspended = false; exhausted = false; retries = 0; invalidate(); },
    invalidate,
    watch(roomId: string) {
      if (!uuid.test(roomId) || !interests.has(roomId) && interests.size >= 100) return () => undefined;
      interests.set(roomId, (interests.get(roomId) ?? 0) + 1); invalidate();
      return () => { const count = interests.get(roomId) ?? 0; if (count <= 1) interests.delete(roomId); else interests.set(roomId, count - 1); };
    },
    diagnostics: () => ({ timer: timer !== undefined, deadline: deadline !== undefined, request: request !== undefined, interests: interests.size, dirty, running }),
  };
}
export type UnreadSummaryController = ReturnType<typeof createUnreadSummaryController>;
