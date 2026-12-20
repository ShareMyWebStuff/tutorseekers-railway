import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { RoomMessagePage, RoomChatRoom } from "../src/lib/chat-rooms/message-types";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { createRealtimeController } from "../src/lib/realtime/connection-controller";
import type { RealtimeSocketPort } from "../src/lib/realtime/client";
import type { ServerToClientEvents } from "../shared/realtime";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Private approved study", description: "Protected description", subject: "Maths", educationLevel: "GCSE", rules: "Be kind", visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const item = { id: "22222222-2222-4222-8222-222222222222", body: "Protected <script>plain</script> history", displayName: "Approved sender", createdAt: "2026-12-17T10:00:00.000Z", isOwnMessage: false };
const page: RoomMessagePage = { direction: "initial", items: [item], olderCursor: "opaque-before", newerCursor: "opaque-after", rangeBeforeCursor: "opaque-before", rangeAfterCursor: "opaque-after", hasMoreNewer: false, visibilityKey: "policy-one", room };
const userId = "public-user", sessionId = "public-session";
const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
const shell = { context: "opaque-original-room-context", departure: null };
const flush = async () => { for (let count = 0; count < 30; count++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 10)); };
// Better Auth captures fetch when its singleton is first imported. Route its
// auth request through the current fixture rather than an earlier test's DOM.
let authFetch: () => Promise<Response>;

async function fixture(t: TestContext, realtime?: RealtimeReactController<ServerToClientEvents>) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/room/chat" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const authData = { user: { id: userId, name: "Safe member", email: "fixture@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fixture-public-session", expiresAt: new Date(Date.now() + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  const sends: { body: string; clientMessageId: string }[] = [];
  let sessionChecks = 0, historyReads = 0, unmounted = false;
  let getSession: () => Promise<Response> = async () => Response.json(authData);
  authFetch = () => { sessionChecks++; return getSession(); };
  let getPage: () => Promise<Response> = async () => Response.json({ ok: true, page });
  let authority: () => Promise<Response> = async () => Response.json({ ok: true, result: { room, allowedIds: [item.id], visibilityKey: "policy-one" } });
  let send: () => Promise<Response> = async () => Response.json({ ok: true, result: { message: { ...item, id: crypto.randomUUID(), isOwnMessage: true }, idempotent: false } });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return authFetch();
    if (url.endsWith("/unread")) return Response.json({ ok: true, unread: { roomId: room.id, count: "0", firstUnreadMessageId: null, firstUnreadCursor: null, readToken: null } });
    if (url.endsWith("/reconcile")) {
      historyReads++;
      const permission = await authority();
      if (!permission.ok) return permission;
      const allowed = await permission.json();
      const response = await getPage();
      if (!response.ok) return response;
      const payload = await response.json();
      const requested = JSON.parse(String(options?.body)).ids as string[];
      return Response.json({ ok: true, result: { page: payload.page, allowedIds: allowed.result.allowedIds.filter((id: string) => requested.includes(id)), reset: false } });
    }
    if (url.endsWith("/authority")) return authority();
    if (options?.method === "POST") { sends.push(JSON.parse(String(options.body))); return send(); }
    historyReads++; return getPage();
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session;
  atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const component = () => {
    const workspace = createElement(RoomChatWorkspace, { roomId: room.id, shell, scope, query: { tab: "my-rooms", q: "Maths" } });
    return createElement(StrictMode, null, realtime ? createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: authData.session.expiresAt.getTime() } }, workspace) : workspace);
  };
  const initialMarkup = renderToString(component());
  assert(!initialMarkup.includes(room.name)); assert(!initialMarkup.includes(item.body)); assert(!initialMarkup.includes(room.description!));
  await act(async () => { root.render(component()); await flush(); });
  await act(flush);
  for (let turn = 0; turn < 100 && !dom.window.document.querySelector("textarea"); turn++) await act(flush);
  assert(dom.window.document.querySelector("textarea"), `Workspace did not become ready: ${dom.window.document.body.textContent}`);
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(value => value.textContent === label)!;
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = async (text: string) => { await act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text); editor().dispatchEvent(new dom.window.Event("input", { bubbles: true })); }); };
  const key = async (options: KeyboardEventInit) => { await act(async () => { editor().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options })); await flush(); }); };
  return { dom, sends, editor, type, key, button, authData, unmount, get sessionChecks() { return sessionChecks; }, get historyReads() { return historyReads; }, session: (value: typeof getSession) => { getSession = value; }, authority: (value: typeof authority) => { authority = value; }, send: (value: typeof send) => { send = value; }, page: (value: typeof getPage) => { getPage = value; }, switchAccount: async () => { await act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "new-account" } } }); await flush(); }); } };
}

test("rapid blur and focus queues the latest verification while the obsolete request is held", async t => {
  const view = await fixture(t); await view.type("Draft across rapid switching");
  let release!: (value: Response) => void;
  let calls = 0, active = 0, maximum = 0;
  view.session(async () => {
    active++; maximum = Math.max(maximum, active);
    try { return ++calls === 1 ? await new Promise<Response>(resolve => { release = resolve; }) : Response.json(view.authData); }
    finally { active--; }
  });
  const cycle = async () => act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  await cycle(); await cycle();
  assert.equal(calls, 1); assert(view.editor().closest("[hidden][inert]"));
  await act(async () => { release(Response.json(view.authData)); await flush(); }); await act(flush);
  assert.equal(calls, 2); assert.equal(maximum, 1);
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, room.name);
  assert.equal(view.editor().closest("[hidden]"), null);
  assert.equal(view.editor().value, "Draft across rapid switching");
});

test("an account switch retires both delayed and queued session verification", async t => {
  const view = await fixture(t); await view.type("Previous account draft");
  let release!: (value: Response) => void;
  view.session(() => new Promise(resolve => { release = resolve; }));
  const checks = view.sessionChecks;
  await act(async () => {
    view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus"));
    await flush();
    view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus"));
    await flush();
  });
  await view.switchAccount();
  await act(async () => { release(Response.json(view.authData)); await flush(); });
  assert.equal(view.sessionChecks, checks + 1);
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, "Room chat unavailable");
  assert(!view.dom.serialize().includes("Previous account draft")); assert(!view.dom.serialize().includes(item.body));
});

test("unmount cancels delayed verification and its pending latest request", async t => {
  const view = await fixture(t);
  let release!: (value: Response) => void;
  view.session(() => new Promise(resolve => { release = resolve; }));
  await act(async () => {
    view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus"));
    await flush();
    view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus"));
    await flush();
  });
  const checks = view.sessionChecks, reads = view.historyReads;
  await view.unmount();
  await act(async () => { release(Response.json(view.authData)); await flush(); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  assert.equal(view.sessionChecks, checks); assert.equal(view.historyReads, reads);
  assert.equal(view.dom.window.document.getElementById("root")?.childElementCount, 0);
});

test("a hidden document cannot restore a delayed response and visible BFCache recovery verifies afresh", async t => {
  const view = await fixture(t); await view.type("Retained while hidden");
  let release!: (value: Response) => void, calls = 0;
  view.session(async () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : Response.json(view.authData));
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  await act(async () => {
    Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" });
    view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange"));
    release(Response.json(view.authData)); await flush();
  });
  assert.equal(calls, 1); assert(view.editor().closest("[hidden][inert]"));
  assert.equal(view.editor().value, "Retained while hidden");
  await act(async () => {
    Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "visible" });
    view.dom.window.dispatchEvent(new view.dom.window.PageTransitionEvent("pageshow", { persisted: true })); await flush();
  }); await act(flush);
  assert.equal(calls, 2); assert.equal(view.editor().closest("[hidden]"), null);
  assert.equal(view.editor().value, "Retained while hidden");
});

test("local authoritative auth suspension cannot be undone by a delayed verification or focus", async t => {
  const view = await fixture(t); await view.type("Suspended account draft");
  let release!: (value: Response) => void;
  view.session(() => new Promise(resolve => { release = resolve; }));
  await act(async () => { view.dom.window.dispatchEvent(new view.dom.window.Event("blur")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  const { publishLocalAuthInvalidation } = await import("../src/components/realtime/auth-invalidation");
  const checks = view.sessionChecks;
  await act(async () => { publishLocalAuthInvalidation("suspend"); release(Response.json(view.authData)); await flush(); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  assert.equal(view.sessionChecks, checks); assert.equal(view.editor(), null);
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, "Room chat unavailable");
  assert(!view.dom.serialize().includes("Suspended account draft"));
});

test("actual workspace keeps private content out of SSR, respects IME/Shift Enter and retains text typed during send", async t => {
  const view = await fixture(t);
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, room.name);
  assert.equal(view.dom.window.document.querySelector("script"), null);
  assert.equal(view.dom.window.document.querySelector('article[data-own="false"]')?.textContent?.includes(item.body), true);
  await view.type("First logical text");
  await view.key({ shiftKey: true }); await view.key({ isComposing: true });
  assert.equal(view.sends.length, 0);
  let complete!: (response: Response) => void;
  view.send(() => new Promise(resolve => { complete = resolve; }));
  await view.key({}); assert.equal(view.sends.length, 1);
  assert.equal(view.button("Sending…").disabled, true); assert.equal(view.editor().disabled, false);
  await view.type("New draft while pending");
  await act(async () => { complete(Response.json({ ok: true, result: { message: { ...item, id: crypto.randomUUID(), body: "First logical text", isOwnMessage: true }, idempotent: false } })); await flush(); });
  assert.equal(view.editor().value, "New draft while pending");
  assert.equal(view.sends[0].body, "First logical text");
  assert.match(view.dom.window.document.body.textContent!, /Membership capacity/);
});

test("temporary verification preserves a mounted inert draft and confirmed account loss removes every protected DOM copy", async t => {
  const view = await fixture(t); await view.type("Private draft");
  const originalEditor = view.editor();
  view.authority(async () => Response.json({ ok: false, error: { code: "UNAVAILABLE" } }, { status: 503 }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert.equal(view.editor(), originalEditor); assert.equal(originalEditor.value, "Private draft");
  assert(originalEditor.closest("[hidden][inert]"));
  await view.switchAccount();
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, "Room chat unavailable");
  const fullDom = view.dom.serialize();
  for (const protectedValue of [room.name, room.description!, item.body, "Private draft"]) assert(!fullDom.includes(protectedValue));
  assert.equal(view.editor(), null);
});

test("the workspace explains and dismisses unknown attempts without deleting saved messages or the draft", async t => {
  const view = await fixture(t); await view.type("Possibly persisted message");
  view.send(async () => { throw new TypeError("Controlled transport disconnect after send"); });
  await view.key({});
  const group = view.dom.window.document.querySelector('[role="group"][aria-label="Unconfirmed messages"]');
  assert(group); assert.match(group.textContent!, /may already have been saved/);
  assert.equal(group.getAttribute("aria-describedby"), "room-unconfirmed-help");
  assert.equal(view.editor().value, "Possibly persisted message");
  await act(async () => { view.button("Dismiss reminder").click(); await flush(); });
  assert.equal(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]'), null);
  assert.match(view.dom.window.document.body.textContent!, /does not delete any saved message/);
  assert.equal(view.editor().value, "Possibly persisted message");
  assert.equal(view.sends.length, 1);
});

test("send cooldown keeps the editor available and never submits retained text when its timer ends", async t => {
  const view = await fixture(t); await view.type("Retained rate-limited text");
  view.send(async () => Response.json({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait before sending again." } }, { status: 429, headers: { "Retry-After": "1" } }));
  await view.key({});
  assert.equal(view.button("Send message").disabled, true); assert.equal(view.editor().disabled, false);
  assert.equal(view.dom.window.document.querySelector('[aria-label="Unconfirmed messages"]'), null);
  assert.match(view.dom.window.document.body.textContent!, /choose Send message when sending becomes available/);
  await view.type("A different draft during cooldown"); await view.key({});
  assert.equal(view.sends.length, 1);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_050)); await flush(); });
  assert.equal(view.button("Send message").disabled, false); assert.equal(view.sends.length, 1);
  assert.equal(view.editor().value, "A different draft during cooldown");
});

test("manual history refresh updates relative dates after browser-local midnight without a timer", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-17T18:00:00Z") });
  const view = await fixture(t);
  assert(view.dom.window.document.body.textContent?.includes("Today"));
  t.mock.timers.setTime(Date.parse("2026-12-18T18:00:00Z"));
  view.page(async () => Response.json({ ok: true, page: { ...page, direction: "newer", items: [] } }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert(view.dom.window.document.body.textContent?.includes("Yesterday"));
});

test("actual workspace stays mounted across the real shared controller's authenticated connection and room catch-up", async t => {
  let connected = false, subscriptions = 0;
  const connectedListeners = new Set<() => void>();
  const port: RealtimeSocketPort = {
    get connected() { return connected; },
    connect() { connected = true; queueMicrotask(() => { for (const listener of connectedListeners) listener(); }); },
    clearAuth() {}, close() { connected = false; connectedListeners.clear(); },
    onConnect(callback) { connectedListeners.add(callback); return () => { connectedListeners.delete(callback); }; },
    onConnectError() { return () => undefined; }, onDisconnect() { return () => undefined; }, onEvent() { return () => undefined; },
    async ping() { return { success: true, timestamp: Date.now() }; },
    async subscribeRoom(value) { subscriptions++; return { ok: true, ...value }; }, unsubscribeRoom() { return true; },
  };
  const controller = createRealtimeController({ configuration: { url: "http://localhost:3001", errorCode: null }, createSocket: () => port,
    environment: { isOnline: () => true, subscribe: () => () => undefined },
    async requestTicket() { return { ticket: "test-only-in-memory-ticket", expiresAt: Date.now() + 60000 }; },
    async revalidateSession() { return { status: "authenticated", userId, sessionId, expiresAt: Date.now() + 3600000 }; },
  });
  t.after(async () => { await act(async () => controller.dispose()); });
  const view = await fixture(t, controller);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 140)); await flush(); });
  assert.equal(controller.getSnapshot().isConnected, true); assert.equal(subscriptions, 1);
  assert.equal(view.dom.window.document.querySelector("h1")?.textContent, room.name);
  assert(view.dom.window.document.body.textContent?.includes("Live updates connected"));
});

test("posting mute keeps readable messages and the draft while disabling keyboard sends and retries; unmute never sends automatically", async t => {
  const view = await fixture(t); await view.type("Preserved posting draft"); view.send(async () => { throw new TypeError("Controlled uncertain delivery"); }); await view.key({});
  assert.equal(view.sends.length, 1);
  const mutedRoom = { ...room, canSend: false, postingMute: { muted: true, expiresAt: null, serverNow: "2026-12-20T12:00:00.000Z" } };
  view.authority(async () => Response.json({ ok: true, result: { room: mutedRoom, allowedIds: [item.id], visibilityKey: page.visibilityKey } }));
  const incoming = { ...item, id: "33333333-3333-4333-8333-333333333333", body: "Incoming while posting muted" };
  view.page(async () => Response.json({ ok: true, page: { ...page, room: mutedRoom, direction: "newer", items: [incoming] } }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert.equal(view.editor().id, "room-readonly-draft"); assert.equal(view.editor().readOnly, true); assert.equal(view.editor().value, "Preserved posting draft");
  assert.equal(view.button("Retry message").disabled, true); assert.equal(view.dom.window.document.querySelector("#room-message"), null);
  assert(view.dom.window.document.body.textContent?.includes(item.body)); assert(view.dom.window.document.body.textContent?.includes(incoming.body));
  assert.match(view.dom.window.document.querySelector("[data-room-posting-status]")?.textContent ?? "", /You can still read messages/); await view.key({}); assert.equal(view.sends.length, 1);
  const allowed = { ...room, postingMute: { muted: false, expiresAt: null, serverNow: "2026-12-20T12:01:00.000Z" } };
  view.authority(async () => Response.json({ ok: true, result: { room: allowed, allowedIds: [item.id, incoming.id], visibilityKey: page.visibilityKey } }));
  view.page(async () => Response.json({ ok: true, page: { ...page, room: allowed, direction: "newer", items: [] } }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert.equal(view.editor().id, "room-message"); assert.equal(view.editor().value, "Preserved posting draft"); assert.equal(view.sends.length, 1);
  assert.match(view.dom.window.document.querySelector("[data-room-posting-status]")?.textContent ?? "", /Posting is available/);
});

test("authoritative posting expiry without a navigation capture preserves the reader's viewport", async t => {
  const view = await fixture(t); await view.type("Draft retained at the reader's position");
  const history = view.dom.window.document.querySelector<HTMLElement>('[aria-label="Room message history"]')!;
  Object.defineProperties(history, { offsetHeight: { configurable: true, value: 300 }, clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, value: 3000 } });
  history.getBoundingClientRect = () => ({ top: 100, bottom: 400, height: 300, left: 0, right: 500, width: 500, x: 0, y: 100, toJSON: () => ({}) });
  const article = history.querySelector<HTMLElement>("article[data-message-id]")!;
  article.getBoundingClientRect = () => ({ top: 100 - history.scrollTop, bottom: 300 - history.scrollTop, height: 200, left: 0, right: 500, width: 500, x: 0, y: 100 - history.scrollTop, toJSON: () => ({}) });
  history.scrollTop = 80;
  const serverNow = "2026-12-20T12:00:00.000Z";
  let current: RoomChatRoom = { ...room, canSend: false, postingMute: { muted: true, expiresAt: "2026-12-20T12:00:00.500Z", serverNow } };
  view.authority(async () => Response.json({ ok: true, result: { room: current, allowedIds: [item.id], visibilityKey: page.visibilityKey } }));
  view.page(async () => Response.json({ ok: true, page: { ...page, room: current, direction: "newer", items: [] } }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert.equal(view.editor().id, "room-readonly-draft"); assert.equal(history.scrollTop, 80);
  current = { ...room, postingMute: { muted: false, expiresAt: null, serverNow: "2026-12-20T12:00:01.000Z" } };
  const reads = view.historyReads;
  await act(async () => { for (let turn = 0; turn < 100 && !view.dom.window.document.querySelector("#room-message"); turn++) await flush(); });
  assert(view.historyReads > reads, "Expiry must perform an authoritative request."); assert.equal(view.editor().id, "room-message");
  assert.equal(history.scrollTop, 80, "A permission-only update must not be treated as initial navigation to the bottom.");
  assert.equal(view.editor().value, "Draft retained at the reader's position"); assert.equal(view.sends.length, 0);
});
test("posting layout changes preserve the article position relative to the history viewport", async t => {
  const view = await fixture(t); await view.type("Retained layout draft");
  const history = view.dom.window.document.querySelector<HTMLElement>('[aria-label="Room message history"]')!;
  Object.defineProperties(history, { offsetHeight: { configurable: true, value: 300 }, clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, value: 3000 } });
  const top = () => view.dom.window.document.querySelector("[data-room-posting-status]") ? 140 : 100;
  history.getBoundingClientRect = () => ({ top: top(), bottom: top() + 300, height: 300, left: 0, right: 500, width: 500, x: 0, y: top(), toJSON: () => ({}) });
  const article = history.querySelector<HTMLElement>("article[data-message-id]")!;
  article.getBoundingClientRect = () => ({ top: top() - history.scrollTop, bottom: top() + 200 - history.scrollTop, height: 200, left: 0, right: 500, width: 500, x: 0, y: top() - history.scrollTop, toJSON: () => ({}) });
  history.scrollTop = 80;
  const beforeOffset = article.getBoundingClientRect().top - history.getBoundingClientRect().top;
  const muted = { ...room, canSend: false, postingMute: { muted: true, expiresAt: null, serverNow: "2026-12-20T12:00:00.000Z" } };
  view.authority(async () => Response.json({ ok: true, result: { room: muted, allowedIds: [item.id], visibilityKey: page.visibilityKey } }));
  view.page(async () => Response.json({ ok: true, page: { ...page, room: muted, direction: "newer", items: [] } }));
  await act(async () => { view.button("Refresh messages").click(); await flush(); });
  assert.equal(article.getBoundingClientRect().top - history.getBoundingClientRect().top, beforeOffset, "Moving the history container must not move the reader's relative article anchor.");
  assert.equal(history.scrollTop, 80);
});
