import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageReconcileInput } from "../src/lib/chat-rooms/message-types";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import type { RoomSubscriptionAcknowledgement, RoomSubscriptionInput } from "../shared/realtime/room-events";
import type { ServerToClientEvents } from "../shared/realtime";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Authorised review room", description: "Protected room metadata", subject: "Maths", educationLevel: "GCSE", rules: "Be kind", visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const userId = "review-user", sessionId = "review-session";
const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
const flushMicrotasks = async () => { for (let count = 0; count < 35; count++) await Promise.resolve(); await new Promise<void>(resolve => setImmediate(resolve)); };
function trackDigestCompletion(t: TestContext, digest = crypto.subtle.digest.bind(crypto.subtle)) {
  const pending = new Set<Promise<ArrayBuffer>>();
  t.mock.method(crypto.subtle, "digest", (...args: Parameters<SubtleCrypto["digest"]>) => {
    const work = digest(...args); pending.add(work);
    void work.then(() => pending.delete(work), () => pending.delete(work));
    return work;
  });
  // Native WebCrypto completion is independent of how many JavaScript turns
  // have run. Await the real work; production still receives its original
  // promise, actual digest bytes and any rejection without alteration.
  return async () => {
    await flushMicrotasks();
    while (pending.size) { await Promise.allSettled([...pending]); await flushMicrotasks(); }
  };
}
let authFetch: () => Promise<Response>;
type Query = Omit<RoomMessageReconcileInput, "roomId" | "context">;

class Clock {
  constructor(private readonly flush: () => Promise<void>) {}
  time = Date.now(); serial = 0;
  readonly timers = new Map<ReturnType<typeof setTimeout>, { at: number; run: () => void }>();
  install(t: TestContext) {
    t.mock.method(Date, "now", () => this.time);
    t.mock.method(globalThis, "setTimeout", ((run: () => void, delay = 0) => {
      const handle = { id: ++this.serial, ref() { return this; }, unref() { return this; } } as unknown as ReturnType<typeof setTimeout>;
      this.timers.set(handle, { at: this.time + Number(delay), run }); return handle;
    }) as typeof setTimeout);
    t.mock.method(globalThis, "clearTimeout", (handle: ReturnType<typeof setTimeout> | undefined) => { if (handle !== undefined) this.timers.delete(handle); });
  }
  async advance(milliseconds: number) {
    const until = this.time + milliseconds;
    for (let count = 0; count < 500; count++) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) { this.time = until; await act(this.flush); return; }
      this.time = next[1].at; this.timers.delete(next[0]);
      await act(async () => { next[1].run(); await this.flush(); });
    }
    throw new Error("Automatic reconciliation must not spin through unbounded timers.");
  }
}

/** Only the existing provider's external connection port is controlled. The
 * workspace, realtime hook, coalescer, transport and message controller are real. */
class Realtime implements RealtimeReactController<ServerToClientEvents> {
  private state = connectionState("connected", { connectedAt: 1 });
  readonly events = new Map<string, Set<(value: unknown) => void>>();
  readonly requests: RoomSubscriptionInput[] = [];
  readonly pending = new Map<string, (value: RoomSubscriptionAcknowledgement | null) => void>();
  start() {} stop() {} setAuthentication() {}
  getSnapshot = () => this.state;
  getServerSnapshot = () => this.state;
  getScope = () => 1;
  subscribe = () => () => undefined;
  subscribeScope = () => () => undefined;
  subscribeEvent<Event extends keyof ServerToClientEvents & string>(name: Event, listener: (...args: Parameters<ServerToClientEvents[Event]>) => void) {
    const callback = (value: unknown) => listener(...[value] as Parameters<ServerToClientEvents[Event]>);
    const listeners = this.events.get(name) ?? new Set(); listeners.add(callback); this.events.set(name, listeners);
    return () => { listeners.delete(callback); };
  }
  subscribeRoom(value: RoomSubscriptionInput) { this.requests.push(value); return new Promise<RoomSubscriptionAcknowledgement | null>(resolve => { this.pending.set(value.subscriptionId, resolve); }); }
  unsubscribeRoom(value: RoomSubscriptionInput) { this.pending.get(value.subscriptionId)?.(null); this.pending.delete(value.subscriptionId); return true; }
  reconnect() {} suspendForSignOut() {} async recoverAfterSignOutFailure() {}
  acknowledge() { const value = this.requests.at(-1)!; assert(value); this.pending.get(value.subscriptionId)?.({ ok: true, ...value }); this.pending.delete(value.subscriptionId); }
  emit(name: string, extra: Record<string, unknown> = {}) { const value = this.requests.at(-1)!; assert(value); for (const listener of this.events.get(name) ?? []) listener({ version: 1, ...value, ...extra }); }
}

async function fixture(t: TestContext, initialRows = 0) {
  const flush = trackDigestCompletion(t);
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/review/chat" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const clock = new Clock(flush); clock.install(t);
  const authData = { user: { id: userId, name: "Review member", email: "fictional@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fictional-public-session", expiresAt: new Date(clock.time + 3_600_000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  const realtime = new Realtime(), rows: RoomChatMessage[] = [], queries: { at: number; query: Query; signal: AbortSignal | null | undefined }[] = [];
  const cursors = new Map<string, number>(); let token = 0, active = 0, maximum = 0, unmounted = false;
  const cursor = (position: number) => { const value = `opaque-checkpoint-${++token}`; cursors.set(value, position); return value; };
  const add = (count: number, own = false) => {
    const added: RoomChatMessage[] = [];
    for (let index = 0; index < count; index++) { const n = rows.length + 1; const row = { id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, body: `Authorised explanation ${n}`, displayName: "Approved participant", createdAt: "2026-12-18T10:00:00Z", isOwnMessage: own }; rows.push(row); added.push(row); }
    return added;
  };
  add(initialRows);
  const response = (query: Query) => {
    const before = query.before === undefined ? undefined : cursors.get(query.before), after = query.after === undefined ? undefined : cursors.get(query.after);
    const direction = before !== undefined ? "older" : after !== undefined ? "newer" : "initial";
    const available = rows.filter((_row, index) => (before === undefined || index + 1 < before) && (after === undefined || index + 1 > after));
    const items = direction === "newer" ? available.slice(0, query.limit) : available.slice(-(query.limit ?? 50));
    const first = items.length ? rows.indexOf(items[0]) + 1 : 0, last = items.length ? rows.indexOf(items.at(-1)!) + 1 : after ?? rows.length;
    const page: RoomMessagePage = { room, items, direction, visibilityKey: "current-visibility", olderCursor: direction !== "newer" && available.length > items.length ? cursor(first) : null,
      newerCursor: direction === "older" ? null : cursor(last), hasMoreNewer: direction === "newer" && available.length > items.length,
      rangeBeforeCursor: items.length ? cursor(first) : null, rangeAfterCursor: items.length ? cursor(last) : null };
    return Response.json({ ok: true, result: { page, allowedIds: query.ids.filter(id => rows.some(row => row.id === id)), reset: false } });
  };
  let reconcile: (query: Query) => Promise<Response> = async query => response(query);
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return authFetch();
    if (url.endsWith("/unread")) return Response.json({ ok: true, unread: { roomId: room.id, count: "0", firstUnreadMessageId: null, firstUnreadCursor: null, readToken: null } });
    if (url.endsWith("/reconcile")) {
      const query = JSON.parse(String(options?.body)) as Query; queries.push({ at: clock.time, query, signal: options?.signal }); active++; maximum = Math.max(maximum, active);
      try { return await reconcile(query); } finally { active--; }
    }
    assert.equal(options?.method, "POST", "The integrated production path must use combined reconciliation.");
    const submitted = JSON.parse(String(options?.body)) as { body: string }; const row = add(1, true)[0]; rows[rows.length - 1] = { ...row, body: submitted.body };
    return Response.json({ ok: true, result: { message: rows.at(-1), idempotent: false } });
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session;
  atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => { root.render(createElement(StrictMode, null, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: authData.session.expiresAt.getTime() } }, createElement(RoomChatWorkspace, { roomId: room.id, shell: { context: "original-opaque-context", departure: null }, scope, query: { tab: "my-rooms" } })))); await flush(); });
  await act(flush);
  assert(dom.window.document.querySelector("textarea"), "The actual authorised workspace must finish initial verification.");
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = async (text: string) => act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text); editor().dispatchEvent(new dom.window.Event("input", { bubbles: true })); await flush(); });
  const click = async (label: string) => act(async () => { const button = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label); assert(button, `Missing ${label}`); button.click(); await flush(); });
  const visibleIds = () => [...dom.window.document.querySelectorAll("article[data-message-id]")].map(node => node.getAttribute("data-message-id"));
  const readingPosition = () => {
    const element = dom.window.document.querySelector<HTMLElement>('[aria-label="Room message history"]')!;
    let top = 0;
    Object.defineProperties(element, { offsetHeight: { configurable: true, get: () => element.closest("[hidden]") ? 0 : 400 }, clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => visibleIds().length * 20 }, scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, element.scrollHeight - 400)); } } });
    const rectangle = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this === element) return new dom.window.DOMRect(0, 100, 600, 400);
      if (this.matches("article[data-message-id]")) return new dom.window.DOMRect(0, 100 + visibleIds().indexOf(this.getAttribute("data-message-id")) * 20 - top, 600, 20);
      return rectangle.call(this);
    };
    element.scrollTop = 0;
    return element;
  };
  return { dom, clock, realtime, rows, queries, add, response, type, click, visibleIds, unmount, readingPosition, flush, position: (value: string | undefined) => value === undefined ? undefined : cursors.get(value), get active() { return active; }, get maximum() { return maximum; }, reconcile: (value: typeof reconcile) => { reconcile = value; }, switchAccount: async () => act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "replacement-account" } } }); await flush(); }) };
}

test("fixture completion waits for actual SHA256 work even after JavaScript turns have settled", async t => {
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const flush = trackDigestCompletion(t, (...args: Parameters<SubtleCrypto["digest"]>) => {
    const work = digest(...args);
    return Promise.all([work, gate]).then(([bytes]) => bytes);
  });
  const actual = crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["chat-directory-v1", userId, sessionId])));
  let completed = false;
  const waiting = flush().then(() => { completed = true; });
  try {
    await flushMicrotasks();
    assert.equal(completed, false, "A pending native digest must hold the fixture completion barrier.");
  } finally { release(); }
  await waiting;
  assert.equal(completed, true);
  assert.equal(Buffer.from(await actual).toString("base64url"), scope, "The completion barrier must preserve the real session-scope digest.");
});

test("R11 queued Load older survives a live signal during a genuine five-second cooldown and displays all151 rows", async t => {
  const view = await fixture(t, 150), element = view.readingPosition();
  await act(async () => { element.scrollTop = 200; element.dispatchEvent(new view.dom.window.Event("scroll", { bubbles: true })); await view.flush(); });
  const anchorId = view.visibleIds()[10], anchor = () => view.dom.window.document.querySelector<HTMLElement>(`article[data-message-id="${anchorId}"]`)!;
  const originalTop = anchor().getBoundingClientRect().top;
  let limited = false;
  view.reconcile(async query => {
    if (!limited) { limited = true; return Response.json({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait before reading again." } }, { status: 429, headers: { "Retry-After": "5" } }); }
    return view.response(query);
  });
  await act(async () => { view.realtime.acknowledge(); await view.flush(); }); await view.clock.advance(100); assert(limited);
  const limitedAt = view.queries.at(-1)!.at, beforeRecovery = view.queries.length;
  await view.click("Load older messages"); view.add(1);
  await act(async () => { view.realtime.emit("chat:room:changed"); await view.flush(); });
  await view.clock.advance(4_999); assert.equal(view.queries.length, beforeRecovery, "The live signal must not bypass Retry-After.");
  await view.clock.advance(10_000);
  const recovered = view.queries.slice(beforeRecovery);
  assert(recovered.length > 0); assert(recovered[0].at >= limitedAt + 5_000);
  assert.equal(view.position(recovered[0].query.before), 101, "The first allowed request must retain the originally queued before101 navigation.");
  assert.equal(recovered[0].query.after, undefined);
  assert.deepEqual(view.visibleIds(), view.rows.map(row => row.id), "The explicit older page and single newer row must both appear without another signal.");
  assert.equal(view.visibleIds().length, 151); assert.equal(new Set(view.visibleIds()).size, 151);
  assert.equal(anchor().getBoundingClientRect().top, originalTop, "Recovery must preserve the original reading anchor.");
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

async function queuedOlderCooldown(t: TestContext, seed = 150, priorOlderPages = 0) {
  const view = await fixture(t, seed), element = view.readingPosition();
  for (let index = 0; index < priorOlderPages; index++) await view.click("Load older messages");
  await act(async () => { element.scrollTop = 200; element.dispatchEvent(new view.dom.window.Event("scroll", { bubbles: true })); await view.flush(); });
  const anchorId = view.visibleIds()[10], anchor = () => view.dom.window.document.querySelector<HTMLElement>(`article[data-message-id="${anchorId}"]`)!;
  const originalTop = anchor().getBoundingClientRect().top;
  let limited = false;
  view.reconcile(async query => {
    if (!limited) { limited = true; return Response.json({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait before reading again." } }, { status: 429, headers: { "Retry-After": "5" } }); }
    return view.response(query);
  });
  await act(async () => { view.realtime.acknowledge(); await view.flush(); }); await view.clock.advance(100); assert(limited);
  const limitedAt = view.queries.at(-1)!.at, beforeRecovery = view.queries.length;
  await view.click("Load older messages");
  return Object.assign(view, { element, anchorId, anchor, originalTop, limitedAt, beforeRecovery });
}

for (const signals of [0, 40]) {
  test(`R11 ${signals} incoming signals preserve queued older navigation and bounded automatic recovery`, async t => {
    const view = await queuedOlderCooldown(t); view.add(1); const queuedTimers = view.clock.timers.size;
    await act(async () => { for (let index = 0; index < signals; index++) view.realtime.emit("chat:room:changed"); await view.flush(); });
    assert(view.clock.timers.size <= queuedTimers + (signals ? 1 : 0), "Signals must share the existing cooldown/coalescer timers.");
    await view.clock.advance(4_999); assert.equal(view.queries.length, view.beforeRecovery);
    await view.clock.advance(15_000);
    const recovered = view.queries.slice(view.beforeRecovery);
    assert.equal(view.position(recovered[0]?.query.before), 101); assert.equal(recovered[0].query.after, undefined);
    assert(recovered[0].at >= view.limitedAt + 5_000);
    assert.deepEqual(view.visibleIds(), view.rows.map(row => row.id)); assert.equal(view.visibleIds().length, 151);
    assert.equal(view.anchor().getBoundingClientRect().top, view.originalTop);
    assert(recovered.length <= 3, "Live activity must be coalesced instead of issuing one request per signal.");
    assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
    const reads = view.queries.length; await view.clock.advance(60_000); assert.equal(view.queries.length, reads);
  });
}

test("R11 explicit Jump to latest supersedes queued older navigation despite further cooldown signals", async t => {
  const view = await queuedOlderCooldown(t); view.add(1);
  await view.click("Jump to latest");
  await act(async () => { for (let index = 0; index < 40; index++) view.realtime.emit("chat:room:changed"); await view.flush(); });
  await view.clock.advance(4_999); assert.equal(view.queries.length, view.beforeRecovery); await view.clock.advance(15_000);
  const recovered = view.queries.slice(view.beforeRecovery); assert(recovered.length > 0);
  assert(recovered.every(request => request.query.before === undefined), "Obsolete older navigation must not execute after a newer explicit Jump decision.");
  assert.equal(recovered[0].query.after, undefined); assert.deepEqual(view.visibleIds(), view.rows.slice(-50).map(row => row.id));
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

test("R11 confirmed revocation clears queued older and live activity before the cooldown expires", async t => {
  const view = await queuedOlderCooldown(t); await view.type("Protected draft during R11 cooldown"); view.add(1);
  await act(async () => { view.realtime.emit("chat:room:changed"); await view.flush(); });
  await view.clock.advance(1_000);
  await act(async () => { view.realtime.emit("chat:room:unavailable", { reason: "access" }); await view.flush(); });
  await view.clock.advance(60_000);
  assert.equal(view.queries.length, view.beforeRecovery); assert.equal(view.visibleIds().length, 0);
  assert(!view.dom.serialize().includes("Protected draft during R11 cooldown")); assert(!view.dom.serialize().includes("Authorised explanation"));
  assert.equal(view.dom.window.document.querySelector("textarea"), null);
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

test("R11 a full200-row reading window keeps its available anchor when queued older recovery and live backlog exceed retention", async t => {
  const view = await queuedOlderCooldown(t, 350, 2); assert.equal(view.visibleIds().length, 200); view.add(120);
  await act(async () => { for (let index = 0; index < 40; index++) view.realtime.emit("chat:room:changed"); await view.flush(); });
  await view.clock.advance(20_000);
  const recovered = view.queries.slice(view.beforeRecovery); assert.equal(view.position(recovered[0]?.query.before), 101);
  assert.equal(view.visibleIds().length, 200); assert(view.visibleIds().includes(view.anchorId));
  assert.equal(view.anchor().getBoundingClientRect().top, view.originalTop);
  assert.deepEqual(view.visibleIds(), view.rows.slice(0, 200).map(row => row.id));
  assert(view.dom.window.document.body.textContent?.includes("Jump to latest"));
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
  await view.click("Jump to latest"); await view.clock.advance(10_000);
  assert.deepEqual(view.visibleIds(), view.rows.slice(-50).map(row => row.id));
  assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

test("deferred final subscription ACK completes 120 rows after send-driven reconciliation without another hint", async t => {
  const view = await fixture(t);
  await view.type("A successful submitted explanation"); await view.click("Send message");
  const sentId = view.rows[0].id; assert.deepEqual(view.visibleIds(), [sentId]);
  const backlog = view.add(120);
  await act(async () => { view.realtime.acknowledge(); await view.flush(); });
  await view.clock.advance(20_000);
  assert.deepEqual(view.visibleIds(), [sentId, ...backlog.map(row => row.id)], "The sole subscription ACK must drain every deferred page, including the final20 rows.");
  assert.equal(view.maximum, 1); assert.equal(view.active, 0);
  assert.equal(view.clock.timers.size, 0, "Latest history must not leave a polling or continuation timer.");
});

for (const [count, signal] of [[100, "ack"], [101, "change"], [120, "change"], [350, "ack"], [350, "change"]] as const) {
  test(`actual workspace completes ${count} deferred rows after the final ${signal} and becomes idle`, async t => {
    const view = await fixture(t);
    if (signal === "change") {
      await act(async () => { view.realtime.acknowledge(); await view.flush(); });
      await view.clock.advance(2_200);
    }
    await view.type("A confirmed submission before deferred catch-up"); await view.click("Send message");
    view.add(count);
    await act(async () => { if (signal === "ack") view.realtime.acknowledge(); else view.realtime.emit("chat:room:changed"); await view.flush(); });
    await view.clock.advance(30_000);
    const actual = view.visibleIds();
    assert(actual.length > 0 && actual.length <= 200);
    assert.deepEqual(actual, view.rows.slice(-actual.length).map(row => row.id), "The retained window must be one ordered canonical suffix ending at the latest message.");
    assert.equal(new Set(actual).size, actual.length);
    if (count < 200) assert.equal(actual.length, count + 1);
    assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
    const reads = view.queries.length; await view.clock.advance(60_000); assert.equal(view.queries.length, reads, "Idle history must not poll without another signal.");
  });
}

test("a real typed429 during integrated deferred catch-up resumes the canonical checkpoint with no additional hint", async t => {
  const view = await fixture(t);
  await view.type("A successful explanation before cooldown"); await view.click("Send message");
  view.add(350); let limited = false;
  view.reconcile(async query => {
    if (!limited && view.visibleIds().length >= 101) { limited = true; return Response.json({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait before reading again." } }, { status: 429, headers: { "Retry-After": "5" } }); }
    return view.response(query);
  });
  await act(async () => { view.realtime.acknowledge(); await view.flush(); });
  await view.clock.advance(30_000);
  assert(limited);
  const actual = view.visibleIds(); assert(actual.length <= 200);
  assert.deepEqual(actual, view.rows.slice(-actual.length).map(row => row.id));
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

test("an actual older-history reader keeps its anchor and deliberately jumps to latest instead of automatic eviction", async t => {
  const view = await fixture(t, 150), element = view.readingPosition();
  await view.click("Load older messages");
  const retained = view.visibleIds(), top = element.scrollTop;
  assert.equal(retained.length, 150);
  view.add(350);
  await act(async () => { view.realtime.acknowledge(); await view.flush(); });
  await view.clock.advance(30_000);
  assert.deepEqual(view.visibleIds(), retained, "Incoming catch-up must not evict an explicitly older reading window.");
  assert.equal(element.scrollTop, top);
  assert(view.dom.window.document.body.textContent?.includes("Jump to latest"));
  assert.equal(view.clock.timers.size, 0);
  await view.click("Jump to latest");
  assert.deepEqual(view.visibleIds(), view.rows.slice(-50).map(row => row.id));
  assert.equal(view.maximum, 1); assert.equal(view.active, 0);
});

test("an older-history reader who scrolls back to the bottom drains a final350-row hint without another signal", async t => {
  const view = await fixture(t, 150), element = view.readingPosition();
  await act(async () => { view.realtime.acknowledge(); await view.flush(); }); await view.clock.advance(100);
  await view.click("Load older messages"); assert.equal(view.visibleIds().length, 150);
  // Real current DOM geometry supplies the hook's beforeApply decision. The
  // previous explicit older action must not permanently pin a bottom reader.
  await act(async () => {
    element.scrollTop = element.scrollHeight - element.clientHeight;
    element.dispatchEvent(new view.dom.window.Event("scroll", { bubbles: true })); await view.flush();
  });
  assert.equal(element.scrollHeight - element.clientHeight - element.scrollTop, 0);
  view.add(350);
  await act(async () => { view.realtime.emit("chat:room:changed"); await view.flush(); }); await view.clock.advance(30_000);
  const actual = view.visibleIds(); assert(actual.length > 0 && actual.length <= 200);
  assert.deepEqual(actual, view.rows.slice(-actual.length).map(row => row.id), "A reader back at the bottom must reach the final authorised message instead of remaining pinned to old history.");
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

test("a scroll-only reader preserves its full200-row anchor across blur,120 incoming rows and verified focus recovery", async t => {
  const view = await fixture(t);
  await view.type("A submitted explanation before reading history"); await view.click("Send message"); view.add(199);
  await act(async () => { view.realtime.acknowledge(); await view.flush(); }); await view.clock.advance(20_000);
  const retained = view.visibleIds(); assert.equal(retained.length, 200);
  const element = view.readingPosition();
  await act(async () => { element.scrollTop = 400; element.dispatchEvent(new view.dom.window.Event("scroll", { bubbles: true })); await view.flush(); });
  const anchorId = retained[20], anchor = () => view.dom.window.document.querySelector<HTMLElement>(`article[data-message-id="${anchorId}"]`)!;
  const before = { top: anchor().getBoundingClientRect().top, scrollTop: element.scrollTop };
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); await view.flush(); });
  assert.equal(element.offsetHeight, 0, "Hidden protected content must not supply fresh reading geometry.");
  view.add(120);
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await view.flush(); }); await view.clock.advance(30_000);
  assert.equal(view.dom.window.document.querySelector("textarea")?.closest("[hidden]"), null, "Verified focus must restore the authorised workspace.");
  assert.deepEqual(view.visibleIds(), retained, "A session verification must retain an older scroll-only reading window instead of evicting its anchor.");
  assert.equal(element.scrollTop, before.scrollTop); assert.equal(anchor().getBoundingClientRect().top, before.top);
  assert(view.dom.window.document.body.textContent?.includes("Jump to latest"));
  assert.equal(view.maximum, 1); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
  await view.click("Jump to latest"); await view.clock.advance(5_000); assert.deepEqual(view.visibleIds(), view.rows.slice(-50).map(row => row.id));
  assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

for (const ending of ["revocation", "account switch", "unmount"] as const) {
  test(`actual ${ending} cancels deferred continuation and clears every protected workspace copy`, async t => {
    const view = await fixture(t);
    await view.type("Protected draft during multi-page work"); await view.click("Send message");
    view.add(350);
    await act(async () => { view.realtime.acknowledge(); await view.flush(); });
    await view.clock.advance(2_100);
    assert(view.clock.timers.size > 0, "The cancellation must interrupt genuinely pending continuation.");
    const reads = view.queries.length;
    if (ending === "revocation") await act(async () => { view.realtime.emit("chat:room:unavailable", { reason: "access" }); await view.flush(); });
    else if (ending === "account switch") await view.switchAccount();
    else await view.unmount();
    await view.clock.advance(60_000);
    assert.equal(view.queries.length, reads); assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
    assert(!view.dom.serialize().includes("Protected draft during multi-page work")); assert(!view.dom.serialize().includes("Authorised explanation"));
    assert.equal(view.visibleIds().length, 0);
  });
}

test("signals received while the actual deferred request is held coalesce without losing final multi-page work", async t => {
  const view = await fixture(t);
  await view.type("A submission before held catch-up"); await view.click("Send message"); view.add(350);
  let release!: () => void, held = false;
  view.reconcile(query => {
    if (held) return Promise.resolve(view.response(query));
    held = true; const snapshot = view.response(query);
    return new Promise(resolve => { release = () => resolve(snapshot); });
  });
  await act(async () => { view.realtime.acknowledge(); await view.flush(); });
  await view.clock.advance(2_100); assert.equal(view.active, 1);
  await act(async () => { for (let index = 0; index < 40; index++) view.realtime.emit("chat:room:changed"); await view.flush(); });
  await view.clock.advance(1_000); assert.equal(view.active, 1); assert.equal(view.maximum, 1);
  await act(async () => { release(); await view.flush(); }); await view.clock.advance(30_000);
  const actual = view.visibleIds(); assert(actual.length <= 200);
  assert.deepEqual(actual, view.rows.slice(-actual.length).map(row => row.id));
  assert(view.queries.length <= 8, "The forty signals must not create one request per hint.");
  assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
});

for (const malformed of ["missing checkpoint", "fresh opaque token without canonical progress"] as const) {
  test(`integrated automatic catch-up stops safely on ${malformed}`, async t => {
    const view = await fixture(t);
    await view.type("A submission before malformed catch-up"); await view.click("Send message"); view.add(120);
    view.reconcile(async query => {
      const value = await view.response(query).json() as { result: { page: RoomMessagePage } };
      value.result.page = { ...value.result.page, hasMoreNewer: true,
        ...(malformed === "missing checkpoint" ? { newerCursor: null } : { items: [view.rows[0]], newerCursor: `fresh-opaque-${crypto.randomUUID()}` }) };
      return Response.json(value);
    });
    await act(async () => { view.realtime.acknowledge(); await view.flush(); }); await view.clock.advance(30_000);
    const reads = view.queries.length; assert.equal(view.active, 0); assert.equal(view.clock.timers.size, 0);
    assert(view.dom.window.document.body.textContent?.includes("couldn't check room access"));
    await view.clock.advance(60_000); assert.equal(view.queries.length, reads, "Malformed progress must not start a permanent retry loop.");
  });
}
