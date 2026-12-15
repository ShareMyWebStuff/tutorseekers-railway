import type { MessagingUnreadResponse } from "../../../../shared/messaging";
import type { MessagingClientIdentity } from "./api";
import { isAbort, MessagingClientError } from "./errors";
import { isUnreadResponse } from "./unread-count";

export type UnreadCountStatus = "idle" | "loading" | "ready" | "refreshing" | "unavailable";
export type UnreadCountState = Readonly<{ unreadMessages: string | null; unreadConversations: string | null; status: UnreadCountStatus; lastUpdatedAt: number | null }>;
export type UnreadRefreshReason = "event" | "local-read" | "connected" | "online" | "visible" | "manual";
type Timer = ReturnType<typeof setTimeout> | number;
export type UnreadCountClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
type Options = { load(identity: MessagingClientIdentity, signal: AbortSignal): Promise<MessagingUnreadResponse>; onAuthenticationRequired?(identity: MessagingClientIdentity, resume: () => void): void; clock?: UnreadCountClock; random?(): number; isOnline?(): boolean };

const empty: UnreadCountState = Object.freeze({ unreadMessages: null, unreadConversations: null, status: "idle", lastUpdatedAt: null });
const maximumTimer = 2_147_483_647;
const debounce = 200;
const maximumWait = 1_000;
const minimumInterval = 1_000;
const staleAfter = 30_000;

export function createUnreadCountController(options: Options) {
  const clock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const listeners = new Set<() => void>();
  const random = options.random ?? Math.random;
  let state = empty;
  let identity: MessagingClientIdentity | null = null;
  let active = false;
  let generation = 0;
  let request: AbortController | null = null;
  let timer: Timer | undefined;
  let timerAt: number | null = null;
  let dirty = false;
  let dirtySince: number | null = null;
  let lastStartedAt = -Infinity;
  let lastSuccessAt: number | null = null;
  let retryAt = 0;
  let retries = 0;
  let exhausted = false;
  let blocked: "unauthorized" | "forbidden" | null = null;
  let authenticationNotified = false;

  const publish = (next: UnreadCountState) => {
    if (state.unreadMessages === next.unreadMessages && state.unreadConversations === next.unreadConversations && state.status === next.status && state.lastUpdatedAt === next.lastUpdatedAt) return;
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; timerAt = null; };
  const clearWork = () => { generation++; request?.abort(); request = null; clearTimer(); dirty = false; dirtySince = null; retryAt = 0; retries = 0; exhausted = false; };
  const online = () => options.isOnline?.() ?? (typeof navigator === "undefined" || navigator.onLine !== false);

  const schedule = (at: number) => {
    if (!active || !identity || request || blocked || !online()) return;
    if (timerAt === at) return;
    clearTimer(); timerAt = at;
    timer = clock.setTimeout(() => { timer = undefined; timerAt = null; if (clock.now() < at) schedule(at); else void run(); }, Math.min(maximumTimer, Math.max(0, at - clock.now())));
  };
  const scheduleDirty = () => {
    if (!dirty || request || blocked || exhausted) return;
    const now = clock.now();
    schedule(Math.max(retryAt, lastStartedAt + minimumInterval, Math.min(now + debounce, (dirtySince ?? now) + maximumWait)));
  };
  async function run() {
    if (!active || !identity || request || blocked || !dirty || !online()) return;
    const owner = identity;
    const expected = generation;
    const abort = new AbortController();
    request = abort; dirty = false; dirtySince = null; lastStartedAt = clock.now();
    publish({ ...state, status: state.unreadMessages === null ? "loading" : "refreshing" });
    try {
      const response = await options.load(owner, abort.signal);
      if (!active || generation !== expected || abort.signal.aborted || request !== abort) return;
      if (!isUnreadResponse(response)) throw new MessagingClientError(503);
      lastSuccessAt = clock.now(); retryAt = 0; retries = 0; exhausted = false;
      const changed = state.unreadMessages !== response.unreadMessages || state.unreadConversations !== response.unreadConversations;
      publish({ ...response, status: "ready", lastUpdatedAt: changed || state.lastUpdatedAt === null ? lastSuccessAt : state.lastUpdatedAt });
    } catch (error) {
      if (!active || generation !== expected || abort.signal.aborted || request !== abort || isAbort(error)) return;
      if (error instanceof MessagingClientError && (error.status === 401 || error.status === 403 || error.status === 404)) {
        blocked = error.status === 401 ? "unauthorized" : "forbidden";
        dirty = false; dirtySince = null; clearTimer();
        publish({ ...empty, status: "unavailable" });
        if (error.status === 401 && !authenticationNotified) { authenticationNotified = true; options.onAuthenticationRequired?.(owner, resumeAfterAuthentication); }
      } else {
        publish({ ...state, status: "unavailable" });
        if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, clock.now() + error.retryAfterMs);
        if (++retries <= 3) {
          const sample = random();
          const jitter = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
          const delay = Math.round(1_000 * 2 ** (retries - 1) * (0.75 + jitter * 0.5));
          retryAt = Math.max(retryAt, clock.now() + delay);
          dirty = true;
        } else { exhausted = true; dirty = false; dirtySince = null; }
      }
    } finally {
      if (request === abort) { request = null; scheduleDirty(); }
    }
  }
  const invalidate = (reason: UnreadRefreshReason = "manual") => {
    if (!active || !identity || blocked === "unauthorized") return;
    if (reason === "visible" && blocked === null && !exhausted && lastSuccessAt !== null && clock.now() - lastSuccessAt < staleAfter) return;
    if (exhausted || blocked === "forbidden") { blocked = null; exhausted = false; retries = 0; }
    if (blocked || exhausted) return;
    dirty = true; dirtySince ??= clock.now(); scheduleDirty();
  };
  function resumeAfterAuthentication() { if (!active || !identity || blocked !== "unauthorized") return; blocked = null; exhausted = false; retries = 0; dirty = true; dirtySince ??= clock.now(); scheduleDirty(); }
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => empty,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start() { if (active) return; active = true; if (identity) invalidate(); },
    stop() { active = false; clearWork(); identity = null; blocked = null; authenticationNotified = false; lastSuccessAt = null; lastStartedAt = -Infinity; publish(empty); },
    setIdentity(next: MessagingClientIdentity | null) {
      if (identity?.userId === next?.userId && identity?.sessionId === next?.sessionId) return;
      clearWork(); identity = next; blocked = null; authenticationNotified = false; lastSuccessAt = null; lastStartedAt = -Infinity; publish(empty);
      if (next) invalidate();
    },
    resumeAfterAuthentication,
    invalidate,
    disconnected() { lastSuccessAt = null; invalidate("connected"); },
    offline() { request?.abort(); request = null; clearTimer(); if (identity) { dirty = true; dirtySince = null; publish({ ...state, status: "unavailable" }); } },
  };
}

export type UnreadCountController = ReturnType<typeof createUnreadCountController>;
