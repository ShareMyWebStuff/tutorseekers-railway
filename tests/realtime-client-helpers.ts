import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { PingAcknowledgement } from "../shared/realtime/index.js";
import type { TestContext } from "node:test";
import type { RealtimeSocketPort } from "../src/lib/realtime/client.js";
import { createRealtimeController, type RealtimeAuthentication, type RealtimeBrowserEvent, type RealtimeEnvironment, type RealtimeTimer } from "../src/lib/realtime/connection-controller.js";
import type { RealtimeSessionIdentity, RealtimeTicket } from "../src/lib/realtime/ticket.js";

export interface BrowserTestEvents {
  "test:notice": (payload: { value: string }) => void;
}

export async function flushWork(): Promise<void> {
  for (let count = 0; count < 12; count++) await Promise.resolve();
}

export function deferred<Value>() {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<Value>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

export function randomTicket(): string {
  return randomBytes(32).toString("base64url");
}

export class ManualClock {
  private current = 1_800_000_000_000;
  private sequence = 0;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  now = () => this.current;
  setTimeout = (callback: () => void, delay: number): number => {
    const handle = ++this.sequence;
    this.timers.set(handle, { at: this.current + Math.max(0, delay), callback });
    return handle;
  };
  clearTimeout = (handle: RealtimeTimer): void => { if (typeof handle === "number") this.timers.delete(handle); };
  get timerCount(): number { return this.timers.size; }

  async advance(milliseconds: number): Promise<void> {
    assert(milliseconds >= 0, "Controlled clocks advance monotonically.");
    const target = this.current + milliseconds;
    let callbacks = 0;
    for (;;) {
      await flushWork();
      const next = [...this.timers].filter(([, timer]) => timer.at <= target).sort((first, second) => first[1].at - second[1].at || first[0] - second[0])[0];
      if (!next) break;
      assert(++callbacks < 1_000, "The controller must not schedule an unbounded retry loop.");
      this.current = Math.max(this.current, next[1].at);
      this.timers.delete(next[0]);
      next[1].callback();
    }
    this.current = target;
    await flushWork();
  }
}

export class FakeSocketPort implements RealtimeSocketPort<BrowserTestEvents> {
  connected = false;
  readonly tickets: string[] = [];
  authTicket: string | undefined;
  closeCount = 0;
  private readonly connects = new Set<() => void>();
  private readonly disconnects = new Set<(reason: string) => void>();
  private readonly errors = new Set<(error: unknown) => void>();
  private readonly notices = new Set<(payload: { value: string }) => void>();

  connect(ticket: string): void { this.authTicket = ticket; this.tickets.push(ticket); }
  clearAuth(): void { this.authTicket = undefined; }
  close(): void {
    this.closeCount++;
    this.clearAuth();
    if (this.connected) this.serverDisconnect("io client disconnect");
  }
  onConnect(callback: () => void): () => void { this.connects.add(callback); return () => { this.connects.delete(callback); }; }
  onDisconnect(callback: (reason: string) => void): () => void { this.disconnects.add(callback); return () => { this.disconnects.delete(callback); }; }
  onConnectError(callback: (error: unknown) => void): () => void { this.errors.add(callback); return () => { this.errors.delete(callback); }; }
  onEvent<Event extends keyof BrowserTestEvents & string>(_event: Event, callback: (...args: Parameters<BrowserTestEvents[Event]>) => void): () => void {
    const listener = callback as (payload: { value: string }) => void;
    this.notices.add(listener);
    return () => { this.notices.delete(listener); };
  }
  async ping(): Promise<PingAcknowledgement> { return { success: true, timestamp: Date.now() }; }

  succeed(): void { this.connected = true; for (const listener of [...this.connects]) listener(); }
  fail(error: unknown): void { this.connected = false; for (const listener of [...this.errors]) listener(error); }
  serverDisconnect(reason = "transport close"): void { this.connected = false; for (const listener of [...this.disconnects]) listener(reason); }
  notice(value: string): void { for (const listener of [...this.notices]) listener({ value }); }
  queuedNotifications(value: string): () => void {
    const connects = [...this.connects], disconnects = [...this.disconnects], errors = [...this.errors], notices = [...this.notices];
    return () => {
      this.connected = true;
      for (const listener of connects) listener();
      for (const listener of errors) listener({ data: { code: "AUTH_INVALID" } });
      for (const listener of disconnects) listener("io server disconnect");
      for (const listener of notices) listener({ value });
    };
  }
  get listenerCount(): number { return this.connects.size + this.disconnects.size + this.errors.size + this.notices.size; }
}

export class FakeEnvironment implements RealtimeEnvironment {
  online = true;
  private readonly listeners = new Map<RealtimeBrowserEvent, Set<() => void>>();
  isOnline = () => this.online;
  subscribe(event: RealtimeBrowserEvent, listener: () => void): () => void {
    const listeners = this.listeners.get(event) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => { listeners.delete(listener); if (listeners.size === 0) this.listeners.delete(event); };
  }
  emit(event: RealtimeBrowserEvent): void {
    if (event === "online") this.online = true;
    if (event === "offline") this.online = false;
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }
  get listenerCount(): number { return [...this.listeners.values()].reduce((count, listeners) => count + listeners.size, 0); }
}

export function clientFixture(t: TestContext, options: {
  requestTicket?: (identity: RealtimeSessionIdentity, signal: AbortSignal) => Promise<RealtimeTicket>;
  revalidateSession?: (signal: AbortSignal) => Promise<RealtimeAuthentication>;
  enabled?: boolean;
  environment?: FakeEnvironment;
} = {}) {
  const clock = new ManualClock();
  const environment = options.environment ?? new FakeEnvironment();
  let authoritative: RealtimeAuthentication = { status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: clock.now() + 3_600_000 };
  const sockets: FakeSocketPort[] = [];
  const requests: { identity: RealtimeSessionIdentity; signal: AbortSignal; ticket?: string }[] = [];
  const revalidations: AbortSignal[] = [];
  const controller = createRealtimeController<BrowserTestEvents>({
    configuration: options.enabled === false ? { url: null, errorCode: "CONFIGURATION_INVALID" } : { url: "http://localhost:3001", errorCode: null },
    clock,
    environment,
    random: () => 0,
    createSocket() { const socket = new FakeSocketPort(); sockets.push(socket); return socket; },
    async requestTicket(identity, signal) {
      const request = { identity, signal } as { identity: RealtimeSessionIdentity; signal: AbortSignal; ticket?: string };
      requests.push(request);
      const result = options.requestTicket ? await options.requestTicket(identity, signal) : { ticket: randomTicket(), expiresAt: clock.now() + 60_000 };
      request.ticket = result.ticket;
      return result;
    },
    async revalidateSession(signal) { revalidations.push(signal); return options.revalidateSession ? options.revalidateSession(signal) : authoritative; },
  });
  t.after(() => controller.dispose());
  const authenticate = (identity?: { userId: string; sessionId: string; expiresAt?: number }) => {
    authoritative = { status: "authenticated", userId: identity?.userId ?? "member-a", sessionId: identity?.sessionId ?? "session-a", expiresAt: identity?.expiresAt ?? clock.now() + 3_600_000 };
    controller.setAuthentication(authoritative);
  };
  return {
    clock, environment, sockets, requests, revalidations, controller, authenticate,
    setAuthoritative(authentication: RealtimeAuthentication) { authoritative = authentication; },
    async connect() {
      controller.start(); authenticate(); await flushWork();
      assert.equal(sockets.length, 1);
      sockets[0].succeed(); await flushWork();
      assert.equal(controller.getSnapshot().status, "connected");
      return sockets[0];
    },
  };
}
