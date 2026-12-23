import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";
import { betterAuth } from "better-auth";
import { io, type Socket } from "socket.io-client";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import type { MessagingConversationsResponse, MessagingMessage, MessagingPage, MessagingSendResponse, MessagingUnreadResponse, MessagingCreateResponse } from "../../shared/messaging.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging.js";
import { isMessagingDeliveryResponse, isMessagingReceiptWitness, isMessagingReceiptsResponse, messagingReceiptsHeader, type MessagingReceiptWitness, type MessagingReceiptsResponse } from "../../shared/messaging-receipts.js";
import { isMessagingSyncResponse, messagingSyncCursorHeader, messagingSyncVersionHeader, type MessagingSyncResponse } from "../../shared/messaging-sync.js";
import { expectedSessionHeader, expectedUserHeader } from "../../shared/realtime/ticket-format.js";
import { isMessageCreatedEvent, isConversationTypingChanged, isPresenceSnapshot, isPresenceChanged, isPresenceRemoved, isConversationReceiptsChanged, isConversationReadPositionChangedEvent, type ClientToServerEvents, type ServerToClientEvents, type MessageCreatedEvent } from "../../shared/realtime/index.js";

export type PerformanceOperation = "auth.http" | "auth.prepared" | "auth.session" | "page.messages" | "ticket" | "socket.connect" | "socket.reconnect" | "messages.send" | "messages.history" | "messages.list" | "messages.unread" | "messages.read" | "messages.delivery" | "messages.receipts" | "messages.sync" | "http.other";
export type PerformanceObservation = Readonly<{ operation: PerformanceOperation; durationMs: number; status: number; outcome: "ok" | "rate_limited" | "unexpected" | "cancelled" }>;
export class PerformanceClientError extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0, readonly category: "http" | "validation" | "capacity" | "cancelled" = "http", readonly timedOut = false) { super(`Performance client ${category} failure (${status}).`); this.name = "PerformanceClientError"; }
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const decimal = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
function origin(value: string | URL) { const url = new URL(value); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("An explicit application origin is required."); return url; }
function bounded(value: number, minimum: number, maximum: number) { if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid performance client bound."); return value; }
export function performanceRetryAfter(value: string | null, now = Date.now()): number { if (!value) return 1000; const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now; return Math.max(100, Math.min(3_600_000, Number.isFinite(delay) ? delay : 1000)); }
async function abortable<Result>(operation: Promise<Result>, signal: AbortSignal): Promise<Result> {
  if (signal.aborted) throw new PerformanceClientError(0, 0, "cancelled");
  let cancel!: () => void;
  try { return await Promise.race([operation, new Promise<never>((_resolve, reject) => { cancel = () => reject(new PerformanceClientError(0, 0, "cancelled")); signal.addEventListener("abort", cancel, { once: true }); })]); }
  finally { signal.removeEventListener("abort", cancel); }
}

/** A private per-session jar; cookie values never enter results or exceptions. */
export class PerformanceCookieJar {
  private readonly values = new Map<string, string>();
  accept(headers: Headers) {
    for (const raw of headers.getSetCookie()) {
      if (raw.length > 16_384 || /[\r\n]/.test(raw)) throw new PerformanceClientError(502, 0, "validation");
      const pieces = raw.split(";"), first = pieces[0], equal = first.indexOf("=");
      if (equal < 1) throw new PerformanceClientError(502, 0, "validation");
      const name = first.slice(0, equal), value = first.slice(equal + 1);
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\s;,]/.test(value)) throw new PerformanceClientError(502, 0, "validation");
      const deleted = value === "" || pieces.some(part => /^\s*max-age\s*=\s*0\s*$/i.test(part)) || pieces.some(part => /^\s*expires\s*=/i.test(part) && Date.parse(part.slice(part.indexOf("=") + 1)) <= Date.now());
      if (deleted) this.values.delete(name); else this.values.set(name, value);
      if (this.values.size > 32) throw new PerformanceClientError(502, 0, "capacity");
    }
  }
  header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join("; "); }
  clear() { this.values.clear(); }
  get size() { return this.values.size; }
}

export type PreparedAuthentication = Readonly<{ response: Response; userId: string; sessionId: string }>;
export type OwnedBetterAuthPreparer = Readonly<{ mode: "local-owned-server-api"; prepare(email: string, password: string, expectedUserId: string): Promise<PreparedAuthentication> }>;
/** Optional credential-verified preparation, NEVER HTTP-login throughput evidence.
 * The caller must prove ownership of its already isolated database and web child.
 * No sessions/tickets are fabricated and no application rate limiter is changed. */
export function createOwnedBetterAuthPreparer(options: Readonly<{ pool: Pool; baseURL: string; secret: string; assertLocalOwned(): Promise<void> }>): OwnedBetterAuthPreparer {
  const base = origin(options.baseURL);
  if (base.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) || options.secret.length < 32 || process.env.NODE_ENV === "production" || Object.keys(process.env).some(key => key.startsWith("RAILWAY_") && process.env[key])) throw new Error("Prepared authentication requires the explicitly owned local test environment.");
  const auth = betterAuth(createAuthOptions({ database: options.pool, baseURL: base.origin, secret: options.secret }));
  return { mode: "local-owned-server-api", async prepare(email, password, expectedUserId) {
    await options.assertLocalOwned();
    let response: Response;
    try { response = await auth.api.signInEmail({ body: { email, password }, asResponse: true }); }
    catch { throw new PerformanceClientError(503); }
    if (!response.ok) throw new PerformanceClientError(response.status, performanceRetryAfter(response.headers.get("retry-after")));
    const jar = new PerformanceCookieJar(); jar.accept(response.headers);
    const session = await auth.api.getSession({ headers: new Headers({ Cookie: jar.header() }), query: { disableCookieCache: true } });
    if (!session || session.user.id !== expectedUserId || !session.session.id) throw new PerformanceClientError(401, 0, "validation");
    return { response, userId: session.user.id, sessionId: session.session.id };
  } };
}

export type PerformanceClientOptions = Readonly<{
  baseUrl: string | URL; userId: string; email: string; password: string;
  allowedConversationIds: readonly string[]; observe?(value: PerformanceObservation): void;
  signal?: AbortSignal; timeoutMs?: number; maxInFlight?: number; maxRetainedEvents?: number;
  fetch?: typeof fetch;
  onRealtime?(event: Readonly<{ kind: "message" | "typing" | "receipt" | "presence"; receivedAt: number; conversationId?: string; participantId?: string; isTyping?: boolean }>): void;
}>;
type Session = { jar: PerformanceCookieJar; sessionId?: string };
export type ObservedMessage = MessageCreatedEvent & Readonly<{ receivedAt: number }>;
function validMessage(value: unknown, conversationId?: string): value is MessagingMessage {
  return object(value) && uuid(value.id) && uuid(value.conversationId) && (!conversationId || value.conversationId === conversationId) && decimal(value.sequence) && value.sequence !== "0" && typeof value.body === "string" && typeof value.createdAt === "string" && object(value.sender) && typeof value.sender.isCurrentUser === "boolean";
}
function buildClient(options: PerformanceClientOptions, session: Session) {
  const base = origin(options.baseUrl), transport = options.fetch ?? fetch;
  const timeoutMs = bounded(options.timeoutMs ?? 15_000, 100, 120_000), maxInFlight = bounded(options.maxInFlight ?? 4, 1, 32), maximum = bounded(options.maxRetainedEvents ?? 300, 1, 10_000);
  const allowed = new Set(options.allowedConversationIds); if (allowed.size > 10000 || [...allowed].some(id => !uuid(id))) throw new Error("Invalid authorized conversation sample.");
  const lifetime = new AbortController(), requests = new Set<AbortController>(), messages = new Map<string, ObservedMessage>();
  const waiters = new Set<{ id: string; resolve(value: ObservedMessage): void; reject(): void; timer: ReturnType<typeof setTimeout>; cleanup(): void }>();
  const receiptEvents = new Map<string, number>();
  const readPositionEvents = new Map<string, number>();
  let socket: Socket<ServerToClientEvents, ClientToServerEvents> | undefined, closed = false, syncCursor: string | undefined;
  let presenceSubscription: string | undefined;
  const counters = { requests: 0, rateLimited: 0, unexpectedFailures: 0, activeRequests: 0, maximumActiveRequests: 0, tickets: 0, connections: 0, disconnects: 0, received: 0, duplicates: 0, evicted: 0, unauthorized: 0, invalidEvents: 0, receipts: 0, readPositions: 0, unreadInvalidations: 0, typing: 0, presenceSnapshots: 0, presenceChanges: 0, reconnectAttempts: 0, authMode: "none" as "none" | "http-credentials" | "preauthenticated-server-api" };
  const observe = (operation: PerformanceOperation, began: number, status: number, outcome: PerformanceObservation["outcome"]) => options.observe?.({ operation, durationMs: performance.now() - began, status, outcome });
  async function request(path: string, input: Readonly<{ method?: string; body?: unknown; headers?: Readonly<Record<string, string>>; operation?: PerformanceOperation; html?: boolean; validate?(value: unknown): boolean }> = {}) {
    if (closed || lifetime.signal.aborted || options.signal?.aborted) throw new PerformanceClientError(0, 0, "cancelled");
    if (!path.startsWith("/") || path.startsWith("//") || new URL(path, base).origin !== base.origin || path.includes("#")) throw new Error("Only same-origin application paths are permitted.");
    if (requests.size >= maxInFlight) throw new PerformanceClientError(0, 0, "capacity");
    const controller = new AbortController(); requests.add(controller); counters.activeRequests++; counters.maximumActiveRequests = Math.max(counters.maximumActiveRequests, counters.activeRequests);
    const operation = input.operation ?? "http.other", began = performance.now(); let status = 0;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = new Headers(input.headers); headers.set("Origin", base.origin); headers.set("Sec-Fetch-Site", "same-origin");
    if (session.jar.size) headers.set("Cookie", session.jar.header());
    if (session.sessionId && (path.startsWith("/api/messaging/") || path.startsWith("/api/notifications/") || path.startsWith("/api/account/"))) { headers.set(messagingExpectedUserHeader, options.userId); headers.set(messagingExpectedSessionHeader, session.sessionId); }
    if (input.body !== undefined) headers.set("Content-Type", "application/json");
    try {
      counters.requests++;
      const signal = AbortSignal.any([controller.signal, lifetime.signal, ...(options.signal ? [options.signal] : [])]);
      const response = await abortable(transport(new URL(path, base), { method: input.method ?? "GET", headers, ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }), signal, redirect: "manual" }), signal); status = response.status;
      session.jar.accept(response.headers);
      if (!response.ok) { await response.body?.cancel(); throw new PerformanceClientError(status, status === 429 ? performanceRetryAfter(response.headers.get("retry-after")) : 0); }
      const chunks: Uint8Array[] = []; let bytes = 0;
      const reader = response.body?.getReader();
      if (reader) for (;;) { const item = await abortable(reader.read(), signal); if (item.done) break; bytes += item.value.byteLength; if (bytes > 2_097_152) { await reader.cancel(); throw new PerformanceClientError(502, 0, "capacity"); } chunks.push(item.value); }
      const text = Buffer.concat(chunks).toString("utf8");
      let value: unknown;
      if (!input.html) { try { value = JSON.parse(text); } catch { throw new PerformanceClientError(502, 0, "validation"); } }
      if (input.validate && !input.validate(value)) throw new PerformanceClientError(502, 0, "validation");
      const cursor = response.headers.get("X-Messaging-Sync-Cursor"); if (cursor) { if (!/^[A-Za-z0-9_.-]{1,2048}$/.test(cursor)) throw new PerformanceClientError(502, 0, "validation"); syncCursor = cursor; }
      observe(operation, began, status, "ok"); return { value, headers: response.headers, bytes };
    } catch (error) {
      const callerCancelled = lifetime.signal.aborted || options.signal?.aborted;
      const failure = controller.signal.aborted && !callerCancelled ? new PerformanceClientError(0, 0, "http", true) : error instanceof PerformanceClientError ? error : new PerformanceClientError(0, 0, callerCancelled ? "cancelled" : "http");
      if (failure.status === 429) counters.rateLimited++; else if (failure.category !== "cancelled") counters.unexpectedFailures++;
      observe(operation, began, status, failure.status === 429 ? "rate_limited" : failure.category === "cancelled" ? "cancelled" : "unexpected"); throw failure;
    } finally { clearTimeout(timer); requests.delete(controller); counters.activeRequests--; }
  }
  async function json<Result>(path: string, input: Parameters<typeof request>[1], validate: (value: unknown) => value is Result): Promise<Result> {
    const { value } = await request(path, { ...input, validate }); return value as Result;
  }
  const receiptHeaders = { [messagingReceiptsHeader]: "1", [messagingSyncVersionHeader]: "2" };
  async function authenticateHttp(input: Readonly<{ maxWaitMs?: number; maxAttempts?: number }> = {}) {
    const deadline = performance.now() + bounded(input.maxWaitMs ?? 60_000, 0, 3_600_000), attempts = bounded(input.maxAttempts ?? 8, 1, 1000);
    for (let index = 0; ; index++) {
      try { await json("/api/auth/sign-in/email", { method: "POST", body: { email: options.email, password: options.password }, operation: "auth.http" }, (value): value is { user: { id: string } } => object(value) && object(value.user) && value.user.id === options.userId); break; }
      catch (error) { if (!(error instanceof PerformanceClientError) || error.status !== 429 || index + 1 >= attempts || performance.now() + error.retryAfterMs > deadline) throw error; await pause(error.retryAfterMs, undefined, { signal: AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]) }); }
    }
    const value = await json("/api/auth/get-session?disableCookieCache=true", { operation: "auth.session" }, (value): value is { user: { id: string }; session: { id: string } } => object(value) && object(value.user) && value.user.id === options.userId && object(value.session) && typeof value.session.id === "string");
    session.sessionId = value.session.id; counters.authMode = "http-credentials";
  }
  async function authenticatePrepared(preparer: OwnedBetterAuthPreparer) {
    const began = performance.now();
    const value = await preparer.prepare(options.email, options.password, options.userId);
    if (value.userId !== options.userId || !value.sessionId) throw new PerformanceClientError(401, 0, "validation");
    session.jar.accept(value.response.headers); session.sessionId = value.sessionId; counters.authMode = "preauthenticated-server-api"; observe("auth.prepared", began, 200, "ok");
  }
  function disconnect() { if (socket) { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); socket = undefined; } }
  async function connect(realtimeUrl: string | URL) {
    disconnect(); const target = origin(realtimeUrl); if (!session.sessionId) throw new PerformanceClientError(401);
    const ticket = await json("/api/realtime/ticket", { method: "POST", headers: { [expectedUserHeader]: options.userId, [expectedSessionHeader]: session.sessionId }, operation: "ticket" }, (value): value is { ticket: string; expiresAt: string } => object(value) && typeof value.ticket === "string" && value.ticket.length <= 512 && typeof value.expiresAt === "string"); counters.tickets++;
    const began = performance.now();
    const current = socket = io(target.origin, { autoConnect: false, reconnection: false, timeout: timeoutMs, transports: ["websocket"], extraHeaders: { Origin: base.origin }, auth: { ticket: ticket.ticket } });
    current.on("message:created", value => {
      if (!isMessageCreatedEvent(value)) { counters.invalidEvents++; return; }
      if (!allowed.has(value.conversationId)) { counters.unauthorized++; return; }
      counters.received++; if (messages.has(value.messageId)) { counters.duplicates++; return; }
      const event = { ...value, receivedAt: performance.now() }; messages.set(value.messageId, event);
      options.onRealtime?.({ kind: "message", receivedAt: event.receivedAt, conversationId: event.conversationId });
      if (messages.size > maximum) { messages.delete(messages.keys().next().value!); counters.evicted++; }
      for (const waiter of [...waiters]) if (waiter.id === value.messageId) { waiter.cleanup(); waiters.delete(waiter); waiter.resolve(event); }
    });
    current.on("conversation:receipts-changed", value => { if (!isConversationReceiptsChanged(value)) counters.invalidEvents++; else if (value.conversationId && !allowed.has(value.conversationId)) counters.unauthorized++; else { counters.receipts++; if (value.conversationId) receiptEvents.set(value.conversationId, (receiptEvents.get(value.conversationId) ?? 0) + 1); options.onRealtime?.({ kind: "receipt", receivedAt: performance.now(), ...(value.conversationId ? { conversationId: value.conversationId } : {}) }); } });
    current.on("conversation:read-position-changed", value => { if (!isConversationReadPositionChangedEvent(value)) counters.invalidEvents++; else if (!allowed.has(value.conversationId)) counters.unauthorized++; else { counters.readPositions++; readPositionEvents.set(value.conversationId, (readPositionEvents.get(value.conversationId) ?? 0) + 1); } });
    current.on("message:unread-count-changed", value => { if (!object(value) || value.version !== 1 || Object.keys(value).length !== 1) counters.invalidEvents++; else counters.unreadInvalidations++; });
    current.on("conversation:typing-changed", value => { if (!isConversationTypingChanged(value)) counters.invalidEvents++; else if (!allowed.has(value.conversationId)) counters.unauthorized++; else { counters.typing++; options.onRealtime?.({ kind: "typing", receivedAt: performance.now(), conversationId: value.conversationId, participantId: value.participantId, isTyping: value.isTyping }); } });
    current.on("presence:snapshot", value => { if (!isPresenceSnapshot(value)) counters.invalidEvents++; else if (value.conversations.some(item => !allowed.has(item.conversationId))) counters.unauthorized++; else { counters.presenceSnapshots++; options.onRealtime?.({ kind: "presence", receivedAt: performance.now() }); } });
    current.on("presence:changed", value => { if (!isPresenceChanged(value)) counters.invalidEvents++; else { counters.presenceChanges++; options.onRealtime?.({ kind: "presence", receivedAt: performance.now(), participantId: value.participantId }); } });
    current.on("presence:removed", value => { if (!isPresenceRemoved(value)) counters.invalidEvents++; else counters.presenceChanges++; });
    current.on("disconnect", () => counters.disconnects++);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => done(new PerformanceClientError(0)), timeoutMs);
      const abort = () => done(new PerformanceClientError(0, 0, "cancelled"));
      const connected = () => done(), failed = () => done(new PerformanceClientError(401));
      const done = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); current.off("connect", connected); current.off("connect_error", failed); lifetime.signal.removeEventListener("abort", abort); options.signal?.removeEventListener("abort", abort); if (error) { disconnect(); observe("socket.connect", began, 0, "unexpected"); reject(error); } else { counters.connections++; observe("socket.connect", began, 200, "ok"); resolve(); } };
      lifetime.signal.addEventListener("abort", abort, { once: true }); options.signal?.addEventListener("abort", abort, { once: true }); current.once("connect", connected); current.once("connect_error", failed); if (lifetime.signal.aborted || options.signal?.aborted) abort(); else current.connect();
    });
  }
  return {
    userId: options.userId, authenticateHttp, authenticatePrepared, connect, disconnect,
    identity: () => session.sessionId ? { userId: options.userId, sessionId: session.sessionId } : null,
    requestJson: json,
    roomSocket() {
      if (!socket?.connected) throw new PerformanceClientError(0);
      return socket;
    },
    expectConversation(id: string) { if (!uuid(id) || !allowed.has(id) && allowed.size >= 10000) throw new Error("Expected conversation sample exceeds its bound."); allowed.add(id); },
    receiptEvents: (id: string) => receiptEvents.get(id) ?? 0,
    readPositionEvents: (id: string) => readPositionEvents.get(id) ?? 0,
    async reconnect(realtimeUrl: string | URL, input: Readonly<{ maxAttempts?: number; initialDelayMs?: number; maxElapsedMs?: number; random?: () => number }> = {}) {
      const attempts = bounded(input.maxAttempts ?? 3, 1, 5), delay = bounded(input.initialDelayMs ?? 250, 1, 5000), began = performance.now(), deadline = began + bounded(input.maxElapsedMs ?? 45000, 100, 120000);
      let admissionDelay = 0;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt) await pause(Math.max(admissionDelay, Math.min(5000, delay * 2 ** (attempt - 1)) + Math.floor(250 * Math.max(0, Math.min(1, (input.random ?? Math.random)())))), undefined, { signal: AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]) });
        counters.reconnectAttempts++;
        try { await connect(realtimeUrl); observe("socket.reconnect", began, 200, "ok"); return; }
        catch (error) { if (lifetime.signal.aborted || options.signal?.aborted) throw error; admissionDelay = error instanceof PerformanceClientError && error.status === 429 ? error.retryAfterMs : 0; if (attempt + 1 === attempts || performance.now() + Math.max(admissionDelay, delay * 2 ** attempt) >= deadline) { observe("socket.reconnect", began, 0, "unexpected"); throw error; } }
      }
    },
    createConversation: (tutorUserId: string) => json("/api/messaging/conversations", { method: "POST", body: { tutorUserId, subject: "Synthetic hot recipient load conversation", initialMessage: "Synthetic authorized performance setup enquiry.", clientMessageId: randomUUID() } }, (value): value is MessagingCreateResponse => object(value) && object(value.conversation) && uuid(value.conversation.id) && validMessage(value.message, value.conversation.id) && typeof value.idempotent === "boolean"),
    async openMessages() { await request("/messages", { operation: "page.messages", html: true }); },
    conversations: (cursor?: string) => json(`/api/messaging/conversations?folder=all&limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: receiptHeaders, operation: "messages.list" }, (value): value is MessagingConversationsResponse => object(value) && Array.isArray(value.items) && value.items.length <= 30 && value.items.every(item => object(item) && uuid(item.id) && decimal(item.unreadCount)) && (value.nextCursor === null || typeof value.nextCursor === "string")),
    history: (id: string, beforeSequence?: string) => json(`/api/messaging/conversations/${encodeURIComponent(id)}/messages?limit=50${beforeSequence ? `&beforeSequence=${encodeURIComponent(beforeSequence)}` : ""}`, { headers: receiptHeaders, operation: "messages.history" }, (value): value is MessagingPage<MessagingMessage> => object(value) && Array.isArray(value.items) && value.items.length <= 50 && value.items.every(item => validMessage(item, id)) && (value.nextCursor === null || typeof value.nextCursor === "string") && (value.receiptProof === undefined || isMessagingReceiptWitness(value.receiptProof))),
    send: (id: string, body: string, clientMessageId = randomUUID()) => json(`/api/messaging/conversations/${encodeURIComponent(id)}/messages`, { method: "POST", body: { body, clientMessageId }, headers: receiptHeaders, operation: "messages.send" }, (value): value is MessagingSendResponse => object(value) && validMessage(value.message, id) && typeof value.idempotent === "boolean"),
    unread: () => json("/api/messaging/unread-count", { operation: "messages.unread" }, (value): value is MessagingUnreadResponse => object(value) && decimal(value.unreadMessages) && decimal(value.unreadConversations)),
    read: (id: string, sequence: string, proofs: readonly MessagingReceiptWitness[] = []) => json(`/api/messaging/conversations/${encodeURIComponent(id)}/read`, { method: "PATCH", headers: receiptHeaders, body: { sequence, ...(proofs.length ? { proofs } : {}) }, operation: "messages.read" }, (value): value is { lastReadSequence: string; unreadCount: string } => object(value) && decimal(value.lastReadSequence) && decimal(value.unreadCount)),
    delivery: (id: string, proofs: readonly MessagingReceiptWitness[]) => json(`/api/messaging/conversations/${encodeURIComponent(id)}/delivery`, { method: "PATCH", body: { proofs }, headers: receiptHeaders, operation: "messages.delivery" }, isMessagingDeliveryResponse),
    receipts: (conversationIds: readonly string[]) => json("/api/messaging/receipts", { method: "POST", body: { conversationIds }, headers: receiptHeaders, operation: "messages.receipts" }, isMessagingReceiptsResponse),
    async sync(): Promise<MessagingSyncResponse> { const result = await json("/api/messaging/sync", { headers: { ...receiptHeaders, ...(syncCursor ? { [messagingSyncCursorHeader]: syncCursor } : {}) }, operation: "messages.sync" }, isMessagingSyncResponse); syncCursor = result.nextCursor; return result; },
    async signOut() { await request("/api/auth/sign-out", { method: "POST" }); session.jar.clear(); session.sessionId = undefined; disconnect(); },
    forkTab: () => buildClient(options, session),
    typing(id: string, active: boolean) { socket?.emit(active ? "conversation:typing-start" : "conversation:typing-stop", { version: 1, conversationId: id }); },
    subscribePresence(ids: readonly string[]) { if (ids.length > 50 || ids.some(id => !allowed.has(id))) throw new Error("Invalid presence sample."); presenceSubscription = randomUUID(); socket?.emit("presence:subscribe", { version: 1, subscriptionId: presenceSubscription, conversationIds: ids }); socket?.emit("presence:visibility", { version: 1, visible: true }); return presenceSubscription; },
    presenceActivity() { socket?.emit("presence:activity", { version: 1 }); },
    hasReceived: (conversationId: string, messageId: string) => messages.get(messageId)?.conversationId === conversationId,
    receivedMessages: () => [...messages.values()],
    async waitForMessage(id: string, waitMs = timeoutMs): Promise<ObservedMessage> { const known = messages.get(id); if (known) return known; if (waiters.size >= maximum) throw new PerformanceClientError(0, 0, "capacity"); return new Promise((resolve, reject) => {
      const abort = () => { waiter.cleanup(); waiters.delete(waiter); reject(new PerformanceClientError(0, 0, "cancelled")); };
      const waiter = { id, resolve, reject: () => reject(new PerformanceClientError(0)), timer: setTimeout(() => { waiter.cleanup(); waiters.delete(waiter); reject(new PerformanceClientError(0)); }, bounded(waitMs, 1, 120_000)), cleanup() { clearTimeout(waiter.timer); lifetime.signal.removeEventListener("abort", abort); options.signal?.removeEventListener("abort", abort); } };
      waiters.add(waiter); lifetime.signal.addEventListener("abort", abort, { once: true }); options.signal?.addEventListener("abort", abort, { once: true }); if (lifetime.signal.aborted || options.signal?.aborted) abort();
    }); },
    diagnostics: () => ({ ...counters, connected: socket?.connected === true, retainedEvents: messages.size, pendingWaiters: waiters.size, authenticated: !!session.sessionId, closed }),
    close() { if (closed) return; closed = true; lifetime.abort(); for (const request of requests) request.abort(); disconnect(); for (const waiter of waiters) { waiter.cleanup(); waiter.reject(); } waiters.clear(); messages.clear(); receiptEvents.clear(); readPositionEvents.clear(); },
  };
}
export function createPerformanceClient(options: PerformanceClientOptions) { return buildClient(options, { jar: new PerformanceCookieJar() }); }
export type PerformanceClient = ReturnType<typeof createPerformanceClient>;
export type { MessagingReceiptsResponse };
