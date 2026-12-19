import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";
import type { RoomUnreadState } from "../shared/chat-room-unread";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Unread study room", description: null, subject: "Maths", educationLevel: "GCSE", rules: null, visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const item = (index: number, own = false): RoomChatMessage => ({ id: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`, body: `Message ${index}`, displayName: own ? "Reader" : "Peer", createdAt: "2026-12-19T08:00:00.000Z", isOwnMessage: own });
const initialUnread = (count = "5", first = item(1).id): RoomUnreadState => ({ roomId: room.id, count, firstUnreadMessageId: count === "0" ? null : first, firstUnreadCursor: count === "0" ? null : "opaque-first-unread", readToken: "opaque-snapshot-boundary" });
const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
let authFetch: () => Promise<Response>;

async function fixture(t: TestContext, options: { items?: readonly RoomChatMessage[]; unread?: RoomUnreadState; hasMore?: boolean; observer?: boolean } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/room/chat", pretendToBeVisual: true });
  const callbacks = new Set<IntersectionObserverCallback>();
  class Observer {
    constructor(callback: IntersectionObserverCallback) { callbacks.add(callback); this.callback = callback; }
    private callback: IntersectionObserverCallback;
    observe() {} unobserve() {} takeRecords() { return []; }
    disconnect() { callbacks.delete(this.callback); }
  }
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IntersectionObserver: options.observer === false ? undefined : Observer, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  let focused = true; Object.defineProperty(dom.window.document, "hasFocus", { configurable: true, value: () => focused });
  const userId = "unread-reader", sessionId = "unread-session";
  const authData = { user: { id: userId, name: "Reader", email: "unread-reader@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "unread-fixture-token", expiresAt: new Date(Date.now() + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  const items = options.items ?? Array.from({ length: 5 }, (_, index) => item(index + 1));
  let unread = options.unread ?? initialUnread();
  const page: RoomMessagePage = { direction: "newer", items, olderCursor: null, newerCursor: "opaque-after-loaded", rangeBeforeCursor: "opaque-before-loaded", rangeAfterCursor: "opaque-after-loaded", hasMoreNewer: options.hasMore ?? false, visibilityKey: "safe-policy", room };
  const queries: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [];
  let advance = async (body: Record<string, unknown>): Promise<Response> => {
    const remaining = "markAll" in body ? "0" : String(Math.max(0, BigInt(unread.count) > BigInt((body.ids as string[]).length) ? Number(BigInt(unread.count) - BigInt((body.ids as string[]).length)) : 0));
    const next = "ids" in body ? items.find(message => !message.isOwnMessage && !(body.ids as string[]).includes(message.id))?.id ?? item(99).id : item(99).id;
    unread = initialUnread(remaining, next); return Response.json({ ok: true, unread });
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return authFetch();
    if (url.endsWith("/unread")) {
      if (init?.method === "POST") { const body = JSON.parse(String(init.body)) as Record<string, unknown>; writes.push(body); return advance(body); }
      return Response.json({ ok: true, unread });
    }
    if (url.endsWith("/reconcile")) {
      const query = JSON.parse(String(init?.body)) as Record<string, unknown>; queries.push(query);
      return Response.json({ ok: true, result: { page, reset: false, allowedIds: (query.ids as string[]).filter(id => items.some(message => message.id === id)) } });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session; atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!); let unmounted = false;
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
  await act(async () => { root.render(createElement(StrictMode, null, createElement(RoomChatWorkspace, { roomId: room.id, shell: { context: "opaque-unread-context", departure: null }, scope, query: { tab: "my-rooms" } }))); await flush(); });
  const eventually = async (check: () => boolean, timeout = 3000) => {
    const end = Date.now() + timeout;
    while (!check() && Date.now() < end) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); await flush(); });
    assert(check(), `Expected unread UI condition: ${dom.window.document.body.textContent}`);
  };
  await eventually(() => !!dom.window.document.querySelector("textarea"));
  const history = dom.window.document.querySelector<HTMLDivElement>('[aria-label="Room message history"]')!;
  const rectangle = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON() { return {}; } });
  let historyTop = 100;
  Object.defineProperty(history, "getBoundingClientRect", { configurable: true, value: () => rectangle(historyTop, 200) });
  Object.defineProperty(history, "clientHeight", { configurable: true, value: 200 }); Object.defineProperty(history, "scrollHeight", { configurable: true, value: items.length * 100 });
  [...history.querySelectorAll<HTMLElement>("article[data-message-id]")].forEach((element, index) => Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => rectangle(historyTop + index * 100 - history.scrollTop, 100) }));
  const observe = async () => { await act(async () => { for (const callback of [...callbacks]) callback([], {} as IntersectionObserver); await flush(); }); };
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(element => element.textContent === label)!;
  return { dom, history, queries, writes, observe, eventually, button, unmount, callbacks, setFocused: (value: boolean) => { focused = value; }, setHistoryTop: (value: number) => { historyTop = value; }, advance: (callback: typeof advance) => { advance = callback; }, setUnread: (value: RoomUnreadState) => { unread = value; } };
}

test("opening a large backlog anchors the original unread page without draining it or marking a mount as read", async t => {
  const view = await fixture(t, { items: Array.from({ length: 50 }, (_, index) => item(index + 1)), unread: initialUnread("350"), hasMore: true });
  assert.equal(view.queries.length, 1); assert.equal(view.queries[0].after, "opaque-first-unread");
  assert.equal(view.queries[0].limit, 50); assert.equal(view.dom.window.document.querySelectorAll("article[data-message-id]").length, 50);
  assert(view.dom.window.document.querySelector('[role="separator"][aria-label="New messages"]'));
  await view.observe(); assert.equal(view.writes.length, 0);
  assert(view.button("Go to unread messages")); assert(view.button("Load newer messages"));
  await view.unmount(); assert.equal(view.callbacks.size, 0);
});

test("only an active focused visible conversation can advance the actual rendered peer prefix", async t => {
  const view = await fixture(t);
  view.setFocused(false); view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  view.setFocused(true); view.history.scrollTop = 200; await view.observe(); assert.equal(view.writes.length, 0, "Later visible peers cannot skip unseen first peers");
  view.history.scrollTop = 0; await view.observe();
  await view.eventually(() => view.writes.length === 1);
  assert.deepEqual(view.writes[0], { ids: [item(1).id, item(2).id, item(3).id, item(4).id] });
  // Earlier observations from this same focused session can contribute only
  // after the missing earlier prefix was genuinely presented.
  assert.equal(view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes("1 unread message"), true);
});

test("a latest page cannot auto-read an earlier unloaded eligible message", async t => {
  const view = await fixture(t, { items: [item(80), item(81)], unread: initialUnread("81") });
  view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  assert.equal(view.queries[0].after, "opaque-first-unread");
});

test("mark all uses the agreed snapshot and leaves a concurrently arriving message unread", async t => {
  const view = await fixture(t, { observer: false });
  view.advance(async body => { assert.deepEqual(body, { markAll: "opaque-snapshot-boundary" }); return Response.json({ ok: true, unread: initialUnread("1", item(6).id) }); });
  await act(async () => { view.button("Mark all as read").click(); await flush(); });
  await view.eventually(() => view.writes.length === 1 && !!view.dom.window.document.querySelector('[aria-label="Room unread messages"]')?.textContent?.includes("1 unread message"));
  assert.match(view.dom.window.document.body.textContent!, /Newer messages stay unread/);
});

test("hiding the document retires scheduled observations while preserving the draft", async t => {
  const view = await fixture(t);
  const editor = view.dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(view.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Draft remains private"); editor.dispatchEvent(new view.dom.window.Event("input", { bubbles: true })); view.history.focus(); await flush(); });
  await view.observe();
  await act(async () => { Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" }); view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); await flush(); });
  assert.equal(view.writes.length, 0); assert(editor.closest("[hidden][inert]")); assert.equal(editor.value, "Draft remains private");
  await view.unmount(); assert.equal(view.callbacks.size, 0);
});

test("history outside the browser viewport or under a hidden ancestor cannot produce read evidence", async t => {
  const view = await fixture(t);
  view.setHistoryTop(view.dom.window.innerHeight + 50); view.history.focus(); await view.observe(); assert.equal(view.writes.length, 0);
  view.setHistoryTop(-300); await view.observe(); assert.equal(view.writes.length, 0);
  view.setHistoryTop(100); const protectedContent = view.history.closest("section")!.parentElement!;
  protectedContent.style.opacity = "0"; await view.observe(); assert.equal(view.writes.length, 0);
  protectedContent.style.opacity = "1"; protectedContent.style.visibility = "hidden"; await view.observe(); assert.equal(view.writes.length, 0);
  protectedContent.style.visibility = "visible"; await view.observe();
  await view.eventually(() => view.writes.length === 1); assert.deepEqual(view.writes[0], { ids: [item(1).id, item(2).id] });
});

test("moving focus outside the active workspace cancels a pending visible read", async t => {
  const view = await fixture(t);
  view.history.focus(); await view.observe();
  const outside = view.dom.window.document.createElement("button"); outside.textContent = "Elsewhere"; view.dom.window.document.body.append(outside);
  await act(async () => { outside.focus(); await flush(); });
  assert.equal(view.writes.length, 0);
  view.history.scrollTop = 200; await act(async () => { view.history.focus(); await flush(); }); await view.observe();
  assert.equal(view.writes.length, 0, "Earlier visible observations were retired at conversation focus loss");
});
