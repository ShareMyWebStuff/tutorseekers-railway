import type { RoomUnreadState } from "../../../shared/chat-room-unread";
import type { RoomChatMessage } from "@/lib/chat-rooms/message-types";
import { RoomChatRequestError, type RoomChatClock } from "./controller";
import { roomRetryAfterMs } from "./retry-after";

export type RoomUnreadTransport = Readonly<{
  read(signal: AbortSignal): Promise<RoomUnreadState>;
  advance(input: Readonly<{ ids: readonly string[] }> | Readonly<{ markAll: string }>, signal: AbortSignal): Promise<RoomUnreadState>;
}>;
export type RoomUnreadClientState = Readonly<{
  unread: RoomUnreadState | null; busy: boolean; error: string; denied: boolean; writes: number;
}>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
const nullable = (value: unknown): value is string | null => value === null || typeof value === "string" && value.length > 0 && value.length <= 4096;
const errorCodes: Readonly<Record<number, readonly string[]>> = {
  400: ["INVALID_INPUT"], 401: ["AUTHENTICATION_REQUIRED"], 403: ["FORBIDDEN"], 404: ["NOT_AVAILABLE"],
  409: ["CONFLICT"], 413: ["PAYLOAD_TOO_LARGE"], 429: ["RATE_LIMITED"], 503: ["UNAVAILABLE"],
};
function validUnread(value: unknown, roomId: string): value is RoomUnreadState {
  return record(value) && value.roomId === roomId && decimal(value.count) && nullable(value.firstUnreadMessageId)
    && nullable(value.firstUnreadCursor) && nullable(value.readToken)
    && (value.readContext === undefined || typeof value.readContext === "string" && /^[A-Za-z0-9._-]{16,4096}$/.test(value.readContext))
    && (value.count === "0" ? value.firstUnreadMessageId === null && value.firstUnreadCursor === null : value.firstUnreadMessageId !== null && value.firstUnreadCursor !== null);
}
export function createRoomUnreadTransport(roomId: string, context: string): RoomUnreadTransport {
  let readContext = context;
  const request = async (signal: AbortSignal, input?: Readonly<{ ids: readonly string[] }> | Readonly<{ markAll: string }>) => {
    const response = await fetch(`/api/chat-rooms/${roomId}/unread`, {
      method: input ? "POST" : "GET", cache: "no-store", credentials: "same-origin",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { "X-Chat-Context": input ? readContext : context, ...(input ? { "Content-Type": "application/json" } : {}) },
      ...(input ? { body: JSON.stringify(input) } : {}),
    });
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new RoomChatRequestError(503); }
    if (!response.ok) {
      if (record(payload) && payload.ok === false && record(payload.error) && typeof payload.error.code === "string"
        && errorCodes[response.status]?.includes(payload.error.code) && typeof payload.error.message === "string" && payload.error.message.length <= 2_000) {
        throw new RoomChatRequestError(response.status, payload.error.code, roomRetryAfterMs(response.headers.get("Retry-After")));
      }
      throw new RoomChatRequestError(503);
    }
    if (!record(payload) || payload.ok !== true || !validUnread(payload.unread, roomId)) throw new RoomChatRequestError(503);
    // A current authorised GET can renew the exact mutation generation while
    // the original history context continues to bind this same admission.
    // This token never crosses account/room/session scopes or browser storage.
    if (payload.unread.readContext !== undefined) readContext = payload.unread.readContext;
    return payload.unread;
  };
  return { read: signal => request(signal), advance: (input, signal) => request(signal, input) };
}

/** The first not-yet-read eligible peer is an essential lower fence. A latest
 * page, a send ACK or a later intersecting bubble cannot bridge an unseen gap.
 * PostgreSQL independently checks the same coverage against current policy. */
export function visibleRoomUnreadPrefix(messages: readonly RoomChatMessage[], firstUnreadId: string | null, seen: ReadonlySet<string>): readonly string[] {
  if (!firstUnreadId) return [];
  const first = messages.findIndex(message => message.id === firstUnreadId && !message.isOwnMessage && !message.removed);
  if (first < 0) return [];
  const ids: string[] = [];
  for (const message of messages.slice(first)) {
    if (message.isOwnMessage || message.removed) continue;
    if (!seen.has(message.id)) break;
    ids.push(message.id);
    if (ids.length === 100) break;
  }
  return ids;
}

const defaultClock: RoomChatClock = {
  now: () => Date.now(), setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer),
};

/** One physical request, one refresh bit and one bounded observed prefix. New
 * activity never replaces running work or moves an already scheduled deadline.
 * There is no persistent browser storage and no unload-dependent write. */
export function createRoomUnreadController(transport: RoomUnreadTransport, clock: RoomChatClock = defaultClock) {
  let state: RoomUnreadClientState = { unread: null, busy: false, error: "", denied: false, writes: 0 };
  let epoch = 0, stopped = false, paused = false, pendingRefresh = false, pendingIds: readonly string[] | null = null;
  type LoadOperation = { promise: Promise<RoomUnreadState | null>; resolve(value: RoomUnreadState | null): void };
  type MarkAllOperation = { token: string; promise: Promise<boolean>; resolve(value: boolean): void };
  let loadOperation: LoadOperation | null = null, pendingMarkAll: MarkAllOperation | null = null, activeMarkAll: MarkAllOperation | null = null;
  let due = 0, refreshDue = 0, readRetries = 0, writeRetries = 0, active: Promise<void> | null = null, abort: AbortController | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  let inflightIds: readonly string[] | null = null;
  let canAdvanceObserved: () => boolean = () => true;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<RoomUnreadClientState>) => { if (!stopped) { state = { ...state, ...patch }; for (const listener of listeners) listener(); } };
  const clearTimer = () => { if (timer !== null) clock.clearTimeout(timer); timer = null; };
  const current = (generation: number) => !stopped && !paused && !state.denied && generation === epoch;
  const schedule = () => {
    if (stopped || paused || state.denied || active || timer !== null || !pendingIds && !pendingRefresh && !pendingMarkAll) return;
    const earliest = pendingMarkAll ? clock.now() : Math.min(pendingIds ? due : Infinity, pendingRefresh ? refreshDue : Infinity);
    timer = clock.setTimeout(() => { timer = null; void drive(); }, Math.max(0, earliest - clock.now()));
  };
  const finishLoad = (operation: LoadOperation | null, value: RoomUnreadState | null) => {
    operation?.resolve(value);
    if (loadOperation === operation) loadOperation = null;
  };
  const drive = (): Promise<void> => {
    if (active) return active;
    if (stopped || paused || state.denied) return Promise.resolve();
    if (pendingIds && !canAdvanceObserved()) pendingIds = null;
    if (!pendingMarkAll && !(pendingRefresh && clock.now() >= refreshDue) && !(pendingIds && clock.now() >= due)) { schedule(); return Promise.resolve(); }
    // Each physical slot owns exactly one request. Later invalidations remain
    // one scheduled follow-up, rather than extending the promise awaited by
    // initial history or an explicit mark-all action until traffic goes quiet.
    const generation = epoch, snapshot = pendingMarkAll;
    const explicitReadDue = loadOperation !== null && pendingRefresh && clock.now() >= refreshDue;
    const ids = snapshot || explicitReadDue ? null : pendingIds && clock.now() >= due ? pendingIds : null;
    const write = snapshot !== null || ids !== null, loading = write ? null : loadOperation;
    if (snapshot) pendingMarkAll = null;
    else if (ids) pendingIds = null;
    else pendingRefresh = false;
    inflightIds = ids; activeMarkAll = snapshot;
    const request = new AbortController(); abort = request;
    publish({ busy: true, error: "" });
    let completeLoad: (() => void) | null = null, markAllResult: boolean | null = null;
    const work = async () => {
      try {
        const unread = write ? await transport.advance(snapshot ? { markAll: snapshot.token } : { ids: ids! }, request.signal) : await transport.read(request.signal);
        if (!current(generation) || request.signal.aborted) return;
        if (write) writeRetries = 0; else readRetries = 0;
        publish({ unread, writes: state.writes + (write ? 1 : 0), error: "" });
        if (!write) completeLoad = () => finishLoad(loading, unread);
        if (snapshot) markAllResult = true;
      } catch (error) {
        if (!current(generation) || request.signal.aborted) return;
        if (error instanceof RoomChatRequestError && [401, 403, 404].includes(error.status)) {
          pendingRefresh = false; pendingIds = null; pendingMarkAll?.resolve(false); pendingMarkAll = null; clearTimer();
          completeLoad = () => finishLoad(loadOperation, null);
          publish({ unread: null, denied: true, error: "" });
        } else {
          // A changed gap/admission must obtain current state before another
          // observed prefix is considered. Never infer a zero from failure.
          const conflict = error instanceof RoomChatRequestError && [400, 409].includes(error.status);
          publish({ error: conflict ? "Unread messages changed. Go to unread messages to continue safely." : "We couldn't confirm your read position. Your unread messages will be checked again." });
          const retries = write ? writeRetries : readRetries;
          const retryDelay = error instanceof RoomChatRequestError && error.status === 429 ? Math.max(500, error.retryAfterMs) : 1_000 * 2 ** retries;
          if (ids && !conflict && writeRetries < 3) {
            pendingIds ??= ids; due = clock.now() + retryDelay; writeRetries++;
          }
          if (!write) {
            if (!conflict && readRetries < 3) { pendingRefresh = true; refreshDue = clock.now() + retryDelay; readRetries++; }
            else { pendingRefresh = false; completeLoad = () => finishLoad(loadOperation, null); }
          } else if (conflict) { pendingRefresh = true; refreshDue = 0; }
        }
        if (snapshot) markAllResult = false;
      } finally { if (abort === request) abort = null; inflightIds = null; if (activeMarkAll === snapshot) activeMarkAll = null; }
    };
    const promise = work().finally(() => {
      if (active === promise) { active = null; publish({ busy: false }); schedule(); }
      completeLoad?.();
      if (markAllResult !== null) snapshot?.resolve(markAllResult);
    });
    active = promise;
    return promise;
  };
  const invalidate = (clear: boolean) => {
    epoch++; paused = true; abort?.abort(); pendingRefresh = false; pendingIds = null;
    pendingMarkAll?.resolve(false); pendingMarkAll = null; activeMarkAll?.resolve(false); finishLoad(loadOperation, null);
    clearTimer(); readRetries = 0; writeRetries = 0;
    publish({ busy: !!active, ...(clear ? { unread: null, error: "" } : {}) });
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => state,
    load(): Promise<RoomUnreadState | null> {
      if (stopped || state.denied) return Promise.resolve(null);
      if (loadOperation) { pendingRefresh = true; refreshDue = 0; schedule(); return loadOperation.promise; }
      let resolve!: LoadOperation["resolve"];
      const promise = new Promise<RoomUnreadState | null>(complete => { resolve = complete; });
      loadOperation = { promise, resolve };
      paused = false; pendingRefresh = true; refreshDue = 0; readRetries = 0; clearTimer();
      void drive();
      return promise;
    },
    observe(ids: readonly string[]) {
      if (stopped || paused || state.denied || !ids.length) return;
      const next = [...new Set(ids)].slice(0, 100);
      if (!pendingIds && inflightIds && inflightIds.length === next.length && inflightIds.every((id, index) => id === next[index])) return;
      if (pendingIds && pendingIds.length === next.length && pendingIds.every((id, index) => id === next[index])) return;
      if (!pendingIds) due = clock.now() + 500;
      pendingIds = next;
      schedule();
    },
    signal() {
      if (stopped || paused || state.denied) return;
      if (!pendingRefresh) refreshDue = clock.now() + 250;
      pendingRefresh = true;
      schedule();
    },
    setReadEligibility(check: () => boolean) { canAdvanceObserved = check; },
    cancelObserved() { pendingIds = null; clearTimer(); schedule(); },
    markAll(token: string): Promise<boolean> {
      if (stopped || paused || state.denied || !token || pendingMarkAll) return Promise.resolve(false);
      let resolve!: MarkAllOperation["resolve"];
      const promise = new Promise<boolean>(complete => { resolve = complete; });
      const operation: MarkAllOperation = { token, promise, resolve };
      pendingMarkAll = operation; pendingIds = null; clearTimer();
      void drive();
      return promise;
    },
    pause() { invalidate(false); },
    clear() { invalidate(true); },
    stop() { invalidate(true); stopped = true; listeners.clear(); },
  });
}
export type RoomUnreadController = ReturnType<typeof createRoomUnreadController>;
