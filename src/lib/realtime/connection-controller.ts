import type { ServerToClientEvents } from "../../../shared/realtime";
import type { RealtimeClientConfig } from "./config";
import type { RealtimeConnectionState } from "./connection-state";
import type { RealtimeEventMap, RealtimeEventName, RealtimeSocketPort } from "./client";
import type { RealtimeSessionIdentity, RealtimeTicket } from "./ticket";
import { requestRealtimeTicket } from "./ticket";
import { createRealtimeSocket } from "./client";
import { isPresencePublication, type PresencePublication } from "./client";
import { connectionState } from "./connection-state";
import type { RealtimeStatus } from "./connection-state";
import { RealtimeClientError, socketErrorCode, type RealtimeClientErrorCode } from "./errors";
import { getRetryDelayMs } from "./retry";
import { isConversationTypingInput } from "../../../shared/realtime/typing-events";
import { isRoomSubscriptionInput, type RoomSubscriptionInput, type RoomSubscriptionAcknowledgement } from "../../../shared/realtime/room-events";
import { isRoomOccupancyVisibility, isRoomParticipantsInput, type RoomOccupancyVisibility, type RoomVisibilityAcknowledgement, type RoomParticipantsInput, type RoomParticipantsAcknowledgement } from "../../../shared/realtime/room-occupancy-events";
import { isRoomTypingInput, type RoomTypingInput } from "../../../shared/realtime/room-typing-events";

export type RealtimeAuthentication = { status: "loading" | "unauthenticated" } | { status: "error"; retryAfterMs?: number } | ({ status: "authenticated" } & RealtimeSessionIdentity);
export type RealtimeBrowserEvent = "online" | "offline" | "visible" | "pageshow" | "pagehide";
export type RealtimeEnvironment = { isOnline(): boolean; subscribe(event: RealtimeBrowserEvent, callback: () => void): () => void };
export type RealtimeTimer = number | ReturnType<typeof setTimeout>;
export type RealtimeClock = { now(): number; setTimeout(callback: () => void, delay: number): RealtimeTimer; clearTimeout(handle: RealtimeTimer): void };
export type RealtimeControllerOptions<Events extends RealtimeEventMap<Events>> = {
  configuration: RealtimeClientConfig;
  revalidateSession(signal: AbortSignal): Promise<RealtimeAuthentication>;
  requestTicket?(identity: RealtimeSessionIdentity, signal: AbortSignal): Promise<RealtimeTicket>;
  createSocket?(url: string): RealtimeSocketPort<Events>;
  environment?: RealtimeEnvironment;
  clock?: RealtimeClock;
  random?: () => number;
  diagnostic?(event: string): void;
};

export interface RealtimeController<Events extends RealtimeEventMap<Events> = ServerToClientEvents> {
  start(): void;
  stop(): void;
  dispose(): void;
  setAuthentication(authentication: RealtimeAuthentication): void;
  getSnapshot(): RealtimeConnectionState;
  getServerSnapshot(): RealtimeConnectionState;
  subscribe(callback: () => void): () => void;
  getScope(): number;
  subscribeScope(callback: () => void): () => void;
  subscribeEvent<Event extends RealtimeEventName<Events>>(event: Event, callback: (...args: Parameters<Events[Event]>) => void): () => void;
  reconnect(): void;
  suspendForSignOut(): void;
  recoverAfterSignOutFailure(): Promise<void>;
  publishTyping?(conversationId: string, isTyping: boolean): boolean;
  publishPresence?(value: PresencePublication): boolean;
  subscribeRoom?(value: RoomSubscriptionInput): Promise<RoomSubscriptionAcknowledgement | null>;
  unsubscribeRoom?(value: RoomSubscriptionInput): boolean;
  publishRoomVisibility?(value: RoomOccupancyVisibility): boolean;
  publishRoomTyping?(value: RoomTypingInput, isTyping: boolean): boolean;
  syncRoomVisibility?(value: RoomOccupancyVisibility): Promise<RoomVisibilityAcknowledgement | null>;
  getRoomParticipants?(value: RoomParticipantsInput): Promise<RoomParticipantsAcknowledgement | null>;
}

const maximumTimerDelay = 2_147_483_647;
const stableConnectionMs = 10_000;

export function createBrowserRealtimeEnvironment(): RealtimeEnvironment {
  return {
    isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    subscribe(event, callback) {
      if (typeof window === "undefined") return () => undefined;
      const target = event === "visible" ? document : window;
      const name = event === "visible" ? "visibilitychange" : event;
      const listener = () => { if (event !== "visible" || document.visibilityState === "visible") callback(); };
      target.addEventListener(name, listener);
      return () => target.removeEventListener(name, listener);
    },
  };
}

export function createRealtimeController<Events extends RealtimeEventMap<Events> = ServerToClientEvents>(options: RealtimeControllerOptions<Events>): RealtimeController<Events> {
  const clock: RealtimeClock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (handle) => clearTimeout(handle) };
  const requestTicket = options.requestTicket ?? requestRealtimeTicket;
  const socketFactory = options.createSocket ?? createRealtimeSocket<Events>;
  const random = options.random ?? Math.random;
  const listeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  type Subscription = { scope: number; bind(port: RealtimeSocketPort<Events>, generation: number): () => void; detach?: () => void };
  const subscriptions = new Set<Subscription>();
  const serverSnapshot = connectionState("idle");
  let state = options.configuration.url ? serverSnapshot : connectionState("disabled", { errorCode: "CONFIGURATION_INVALID" });
  let identity: RealtimeSessionIdentity | null = null;
  let active = false;
  let disposed = false;
  let suspended = false;
  let pageHidden = false;
  let authUnavailable = false;
  let hasConfirmedIdentity = false;
  let needsRevalidation = false;
  let blocked = false;
  let generation = 0;
  let scope = 0;
  let retryAttempt = 0;
  let invalidAttempts = 0;
  let connectedAt: number | null = null;
  let disconnectedAt: number | null = null;
  let stableAt: number | null = null;
  let nextRetryAt: number | null = null;
  let retryTimer: RealtimeTimer | undefined;
  let lifetimeTimer: RealtimeTimer | undefined;
  let environment: RealtimeEnvironment | undefined;
  let browserCleanups: (() => void)[] = [];
  let port: RealtimeSocketPort<Events> | null = null;
  let portCleanups: (() => void)[] = [];
  let attempt: { generation: number; abort: AbortController } | null = null;
  let cooldown: { userId: string; sessionId: string; until: number } | null = null;
  let queued = false;

  const sameIdentity = (first: Pick<RealtimeSessionIdentity, "userId" | "sessionId">, second: Pick<RealtimeSessionIdentity, "userId" | "sessionId">) => first.userId === second.userId && first.sessionId === second.sessionId;
  const validIdentity = (value: RealtimeAuthentication): value is { status: "authenticated" } & RealtimeSessionIdentity => value.status === "authenticated" &&
    typeof value.userId === "string" && value.userId.length > 0 && typeof value.sessionId === "string" && value.sessionId.length > 0 && Number.isFinite(value.expiresAt) && value.expiresAt > clock.now();
  const diagnostic = (event: string) => {
    options.diagnostic?.(event);
    if (!options.diagnostic && process.env.NODE_ENV === "development" && typeof window !== "undefined") console.debug("[realtime]", event);
  };
  const publish = (status: RealtimeStatus, errorCode: RealtimeClientErrorCode | null = null) => {
    if (!options.configuration.url) { status = "disabled"; errorCode = "CONFIGURATION_INVALID"; nextRetryAt = null; }
    const next = connectionState(status, { retryAttempt, connectedAt: status === "connected" ? connectedAt : null, lastDisconnectedAt: disconnectedAt, nextRetryAt, errorCode });
    if (Object.keys(next).every((key) => next[key as keyof RealtimeConnectionState] === state[key as keyof RealtimeConnectionState])) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const clearRetry = () => { if (retryTimer !== undefined) clock.clearTimeout(retryTimer); retryTimer = undefined; };
  const clearLifetime = () => { if (lifetimeTimer !== undefined) clock.clearTimeout(lifetimeTimer); lifetimeTimer = undefined; };
  const retireTransport = () => {
    const obsolete = port;
    port = null;
    for (const subscription of subscriptions) { subscription.detach?.(); subscription.detach = undefined; }
    for (const cleanup of portCleanups) cleanup();
    portCleanups = [];
    if (obsolete) {
      if (connectedAt !== null) disconnectedAt = clock.now();
      try { obsolete.clearAuth(); obsolete.close(); } catch { diagnostic("connection_cleanup_failed"); }
    }
    connectedAt = null;
    stableAt = null;
  };
  const cancelWork = () => {
    generation++;
    queued = false;
    attempt?.abort.abort();
    attempt = null;
    clearRetry();
    clearLifetime();
    retireTransport();
  };
  const changeScope = () => {
    for (const subscription of subscriptions) subscription.detach?.();
    subscriptions.clear();
    scope++;
    for (const listener of scopeListeners) listener();
  };
  const available = () => active && !disposed && !suspended && !pageHidden && options.configuration.url !== null;
  const online = () => environment?.isOnline() !== false;
  const current = (context: NonNullable<typeof attempt>) => available() && attempt === context && context.generation === generation && !context.abort.signal.aborted;
  const cooldownUntil = () => identity && cooldown && sameIdentity(identity, cooldown) ? cooldown.until : 0;

  const revalidate = (context: NonNullable<typeof attempt>): Promise<RealtimeAuthentication> => new Promise((resolve, reject) => {
    const request = new AbortController();
    let settled = false;
    const finish = (result?: RealtimeAuthentication) => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(timer);
      context.abort.signal.removeEventListener("abort", abort);
      if (result) resolve(result);
      else reject(new RealtimeClientError("AUTH_UNAVAILABLE"));
    };
    const abort = () => { request.abort(); finish(); };
    const timer = clock.setTimeout(abort, 5_000);
    context.abort.signal.addEventListener("abort", abort, { once: true });
    if (context.abort.signal.aborted) { abort(); return; }
    void Promise.resolve().then(() => options.revalidateSession(request.signal)).then((result) => finish(result), () => finish());
  });

  const scheduleLifetime = () => {
    clearLifetime();
    if (!available() || !identity) return;
    const deadline = stableAt === null ? identity.expiresAt : Math.min(stableAt, identity.expiresAt);
    lifetimeTimer = clock.setTimeout(() => {
      lifetimeTimer = undefined;
      if (!available() || !identity) return;
      if (identity.expiresAt <= clock.now()) {
        needsRevalidation = true;
        void refreshAuthentication();
      } else {
        if (stableAt !== null && stableAt <= clock.now() && port?.connected) {
          retryAttempt = 0;
          invalidAttempts = 0;
          stableAt = null;
          publish("connected");
        }
        scheduleLifetime();
      }
    }, Math.min(maximumTimerDelay, Math.max(1, deadline - clock.now())));
  };

  const setAuthentication = (authentication: RealtimeAuthentication) => {
    if (disposed) return;
    if (authentication.status === "loading") { if (!identity) publish("idle"); return; }
    if (authentication.status === "error") {
      authUnavailable = true;
      needsRevalidation = true;
      if (!port?.connected) { publish("unavailable", "AUTH_UNAVAILABLE"); if (hasConfirmedIdentity) ensureAttempt(); }
      return;
    }
    if (authentication.status === "unauthenticated") {
      const hadIdentity = identity !== null;
      cancelWork();
      identity = null;
      hasConfirmedIdentity = false;
      authUnavailable = false;
      needsRevalidation = false;
      suspended = false;
      blocked = false;
      nextRetryAt = null;
      retryAttempt = 0;
      if (hadIdentity) changeScope();
      publish("unauthenticated");
      return;
    }
    if (suspended) return;
    if (!validIdentity(authentication)) {
      authUnavailable = true;
      needsRevalidation = true;
      cancelWork();
      publish("authentication-required", "AUTH_REQUIRED");
      ensureAttempt();
      return;
    }
    authUnavailable = false;
    hasConfirmedIdentity = true;
    if (identity && sameIdentity(identity, authentication)) {
      identity = { userId: authentication.userId, sessionId: authentication.sessionId, expiresAt: authentication.expiresAt };
      scheduleLifetime();
      if (!port?.connected) ensureAttempt();
      return;
    }
    cancelWork();
    changeScope();
    identity = { userId: authentication.userId, sessionId: authentication.sessionId, expiresAt: authentication.expiresAt };
    if (cooldown && !sameIdentity(identity, cooldown)) cooldown = null;
    retryAttempt = 0;
    invalidAttempts = 0;
    disconnectedAt = null;
    nextRetryAt = null;
    blocked = false;
    needsRevalidation = false;
    publish(active ? "connecting" : "idle");
    scheduleLifetime();
    ensureAttempt();
  };

  const scheduleRetry = (code: RealtimeClientErrorCode, minimumDelay = 0) => {
    if (!available()) return;
    retryAttempt++;
    const wait = Math.max(getRetryDelayMs(retryAttempt, random), minimumDelay);
    nextRetryAt = Math.max(clock.now() + wait, cooldownUntil());
    if (!online()) { publish("offline", "NETWORK_ERROR"); return; }
    publish(code === "AUTH_UNAVAILABLE" ? "unavailable" : "reconnecting", code);
    diagnostic(code === "RATE_LIMITED" ? "rate_limited" : "reconnection_scheduled");
    ensureAttempt();
  };

  const applyRevalidation = (authentication: RealtimeAuthentication): boolean => {
    if (authentication.status === "unauthenticated") {
      setAuthentication(authentication);
      publish("authentication-required", "AUTH_REQUIRED");
      return false;
    }
    if (authentication.status === "error" && authentication.retryAfterMs !== undefined) {
      // Honour session endpoint backpressure as well as ticket backpressure.
      // A replacement ticket is useless until session verification can run.
      needsRevalidation = true;
      throw new RealtimeClientError("RATE_LIMITED", { retryAfterMs: authentication.retryAfterMs });
    }
    if (!validIdentity(authentication)) throw new RealtimeClientError("AUTH_UNAVAILABLE");
    if (!identity || !sameIdentity(identity, authentication)) {
      setAuthentication(authentication);
      return false;
    }
    identity = { userId: authentication.userId, sessionId: authentication.sessionId, expiresAt: authentication.expiresAt };
    needsRevalidation = false;
    authUnavailable = false;
    scheduleLifetime();
    return true;
  };

  async function refreshAuthentication(): Promise<void> {
    if (!available() || !online()) return;
    cancelWork();
    nextRetryAt = null;
    const context = { generation, abort: new AbortController() };
    attempt = context;
    publish("authentication-required", "AUTH_REQUIRED");
    try {
      const authentication = await revalidate(context);
      if (!current(context)) return;
      if (!applyRevalidation(authentication)) return;
      attempt = null;
      scheduleRetry("AUTH_REQUIRED");
    } catch (error) {
      if (!current(context)) return;
      if (error instanceof RealtimeClientError && error.code === "RATE_LIMITED") {
        failed(context, error.code, error.retryAfterMs);
        return;
      }
      attempt = null;
      authUnavailable = true;
      needsRevalidation = true;
      scheduleRetry("AUTH_UNAVAILABLE");
    }
  }

  const failed = (context: NonNullable<typeof attempt>, code: RealtimeClientErrorCode, retryAfterMs: number | null = null) => {
    if (!current(context)) return;
    cancelWork();
    if (retryAfterMs !== null && identity) cooldown = { userId: identity.userId, sessionId: identity.sessionId, until: clock.now() + Math.max(0, retryAfterMs) };
    if (code === "FORBIDDEN") { blocked = true; nextRetryAt = null; publish("unavailable", code); return; }
    if (code === "AUTH_INVALID") invalidAttempts++;
    // A verification following three invalid sockets may itself be
    // throttled. Never recursively re-enter it before the server deadline.
    if (code === "AUTH_REQUIRED" || code === "SESSION_REVOKED" || (code === "AUTH_INVALID" && invalidAttempts >= 3)) {
      needsRevalidation = true;
      void refreshAuthentication();
      return;
    }
    scheduleRetry(code, retryAfterMs ?? 0);
  };

  async function connect(): Promise<void> {
    if (!available() || !online() || attempt || port?.connected || blocked || (!identity && !(authUnavailable && hasConfirmedIdentity))) return;
    const context = { generation: ++generation, abort: new AbortController() };
    attempt = context;
    nextRetryAt = null;
    publish(retryAttempt > 0 ? "reconnecting" : "connecting");
    diagnostic("connection_initialising");
    try {
      if (needsRevalidation || !identity || identity.expiresAt <= clock.now()) {
        const authentication = await revalidate(context);
        if (!current(context) || !applyRevalidation(authentication)) return;
      }
      if (!identity) return;
      const expected = identity;
      const ticket = await requestTicket(expected, context.abort.signal);
      if (!current(context)) return;
      // The cookie may have changed in another tab while this request ran.
      const authentication = await revalidate(context);
      if (!current(context) || !applyRevalidation(authentication)) return;
      if (!identity || !sameIdentity(identity, expected) || ticket.expiresAt <= clock.now()) throw new RealtimeClientError("AUTH_INVALID");
      const socket = socketFactory(options.configuration.url!);
      port = socket;
      portCleanups = [
        socket.onConnect(() => {
          socket.clearAuth();
          if (!current(context) || port !== socket || !identity || identity.expiresAt <= clock.now()) { socket.close(); return; }
          attempt = null;
          connectedAt = clock.now();
          stableAt = connectedAt + stableConnectionMs;
          nextRetryAt = null;
          publish("connected");
          for (const subscription of subscriptions) if (subscription.scope === scope) subscription.detach = subscription.bind(socket, context.generation);
          scheduleLifetime();
          diagnostic("connected");
        }),
        socket.onConnectError((error) => { socket.clearAuth(); failed(context, socketErrorCode(error)); }),
        socket.onDisconnect((reason) => {
          if (port !== socket || context.generation !== generation || !available()) return;
          diagnostic("disconnected");
          cancelWork();
          if (reason === "io server disconnect") { needsRevalidation = true; void refreshAuthentication(); }
          else scheduleRetry("NETWORK_ERROR");
        }),
      ];
      socket.connect(ticket.ticket);
    } catch (error) {
      if (!current(context)) return;
      const failure = error instanceof RealtimeClientError ? error : new RealtimeClientError("AUTH_UNAVAILABLE");
      failed(context, failure.code, failure.retryAfterMs);
    }
  }

  function ensureAttempt(): void {
    if (!available() || attempt || port?.connected || blocked || (!identity && !(authUnavailable && hasConfirmedIdentity))) return;
    if (!online()) { publish("offline", "NETWORK_ERROR"); return; }
    const delay = Math.max(nextRetryAt ?? 0, cooldownUntil()) - clock.now();
    if (delay > 0) {
      if (retryTimer !== undefined) return;
      nextRetryAt = clock.now() + delay;
      retryTimer = clock.setTimeout(() => { retryTimer = undefined; ensureAttempt(); }, Math.min(maximumTimerDelay, delay));
      return;
    }
    if (queued) return;
    queued = true;
    const expectedGeneration = generation;
    queueMicrotask(() => {
      if (generation !== expectedGeneration) return;
      queued = false;
      void connect();
    });
  }

  const resume = () => {
    if (!available() || port?.connected || attempt) return;
    needsRevalidation = true;
    ensureAttempt();
  };

  return {
    start() {
      if (active || disposed) return;
      active = true;
      pageHidden = false;
      environment = options.environment ?? createBrowserRealtimeEnvironment();
      browserCleanups = [
        environment.subscribe("offline", () => { if (!available()) return; cancelWork(); needsRevalidation = true; publish("offline", "NETWORK_ERROR"); }),
        environment.subscribe("online", resume), environment.subscribe("visible", resume),
        environment.subscribe("pagehide", () => { pageHidden = true; cancelWork(); publish("idle"); }),
        environment.subscribe("pageshow", () => { pageHidden = false; resume(); }),
      ];
      if (!options.configuration.url) { publish("disabled", "CONFIGURATION_INVALID"); diagnostic("configuration_invalid"); return; }
      scheduleLifetime();
      ensureAttempt();
    },
    stop() {
      if (!active) return;
      active = false;
      cancelWork();
      for (const cleanup of browserCleanups) cleanup();
      browserCleanups = [];
      environment = undefined;
      publish(options.configuration.url ? "idle" : "disabled", options.configuration.errorCode);
      diagnostic("provider_cleanup");
    },
    dispose() {
      this.stop();
      disposed = true;
      changeScope();
      identity = null;
      cooldown = null;
      listeners.clear();
      scopeListeners.clear();
    },
    setAuthentication,
    getSnapshot: () => state,
    getServerSnapshot: () => serverSnapshot,
    subscribe(callback) { listeners.add(callback); return () => { listeners.delete(callback); }; },
    getScope: () => scope,
    subscribeScope(callback) { scopeListeners.add(callback); return () => { scopeListeners.delete(callback); }; },
    publishTyping(conversationId, isTyping) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected ||
          typeof isTyping !== "boolean" || !isConversationTypingInput({ version: 1, conversationId })) return false;
      try { return port.publishTyping?.(conversationId, isTyping) === true; }
      catch { return false; }
    },
    publishPresence(value) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isPresencePublication(value)) return false;
      try { return port.publishPresence?.(value) === true; } catch { return false; }
    },
    async subscribeRoom(value) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isRoomSubscriptionInput(value)) return null;
      const owner = port, expectedScope = scope, expectedGeneration = generation;
      try {
        const result = await owner.subscribeRoom?.(value);
        if (port !== owner || scope !== expectedScope || generation !== expectedGeneration || !available() || !owner.connected || state.status !== "connected") return null;
        return result ?? null;
      } catch { return null; }
    },
    unsubscribeRoom(value) {
      if (!available() || !online() || state.status !== "connected" || !port?.connected || !isRoomSubscriptionInput(value)) return false;
      try { return port.unsubscribeRoom?.(value) === true; } catch { return false; }
    },
    publishRoomVisibility(value) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isRoomOccupancyVisibility(value)) return false;
      try { return port.publishRoomVisibility?.(value) === true; } catch { return false; }
    },
    publishRoomTyping(value, isTyping) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isRoomTypingInput(value) || typeof isTyping !== "boolean") return false;
      try { return port.publishRoomTyping?.(value, isTyping) === true; } catch { return false; }
    },
    async syncRoomVisibility(value) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isRoomOccupancyVisibility(value)) return null;
      const owner = port, expectedScope = scope, expectedGeneration = generation;
      try {
        const result = await owner.syncRoomVisibility?.(value);
        if (port !== owner || scope !== expectedScope || generation !== expectedGeneration || !available() || !identity || identity.expiresAt <= clock.now() || !owner.connected || state.status !== "connected") return null;
        return result ?? null;
      } catch { return null; }
    },
    async getRoomParticipants(value) {
      if (!available() || !online() || !identity || identity.expiresAt <= clock.now() || state.status !== "connected" || !port?.connected || !isRoomParticipantsInput(value)) return null;
      const owner = port, expectedScope = scope, expectedGeneration = generation;
      try {
        const result = await owner.getRoomParticipants?.(value);
        if (port !== owner || scope !== expectedScope || generation !== expectedGeneration || !available() || !owner.connected || state.status !== "connected") return null;
        return result ?? null;
      } catch { return null; }
    },
    subscribeEvent(event, callback) {
      const subscription: Subscription = {
        scope,
        bind(socket, socketGeneration) {
          return socket.onEvent(event, (...args) => {
            if (active && !suspended && !pageHidden && port === socket && generation === socketGeneration && subscription.scope === scope &&
                state.status === "connected" && identity && identity.expiresAt > clock.now()) callback(...args);
          });
        },
      };
      subscriptions.add(subscription);
      if (port?.connected && state.status === "connected") subscription.detach = subscription.bind(port, generation);
      return () => { subscription.detach?.(); subscriptions.delete(subscription); };
    },
    reconnect() {
      if (!available() || port?.connected || attempt) return;
      blocked = false;
      ensureAttempt();
    },
    suspendForSignOut() {
      suspended = true;
      cancelWork();
      identity = null;
      changeScope();
      nextRetryAt = null;
      retryAttempt = 0;
      publish("unauthenticated");
      diagnostic("authentication_suspended");
    },
    async recoverAfterSignOutFailure() {
      if (!active || disposed) return;
      suspended = false;
      authUnavailable = true;
      needsRevalidation = true;
      await refreshAuthentication();
    },
  };
}
