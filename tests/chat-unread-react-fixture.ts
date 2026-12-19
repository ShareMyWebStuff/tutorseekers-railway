import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";
import type { RoomUnreadState } from "../shared/chat-room-unread";

export const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Unread study room", description: null, subject: "Maths", educationLevel: "GCSE", rules: null, visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
export const item = (index: number, own = false): RoomChatMessage => ({ id: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`, body: `Message ${index}`, displayName: own ? "Reader" : "Peer", createdAt: "2026-12-19T08:00:00.000Z", isOwnMessage: own });
export const initialUnread = (count = "5", first = item(1).id): RoomUnreadState => ({ roomId: room.id, count, firstUnreadMessageId: count === "0" ? null : first, firstUnreadCursor: count === "0" ? null : "opaque-first-unread", readToken: "opaque-snapshot-boundary" });
export const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
let authFetch: () => Promise<Response>;

export async function fixture(t: TestContext, options: { items?: readonly RoomChatMessage[]; unread?: RoomUnreadState; hasMore?: boolean; observer?: boolean } = {}) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/room/chat", pretendToBeVisual: true });
  const callbacks = new Set<IntersectionObserverCallback>(), resizeCallbacks = new Set<ResizeObserverCallback>();
  class Observer {
    constructor(callback: IntersectionObserverCallback) { callbacks.add(callback); this.callback = callback; }
    private callback: IntersectionObserverCallback;
    observe() {} unobserve() {} takeRecords() { return []; }
    disconnect() { callbacks.delete(this.callback); }
  }
  class Resize {
    constructor(private callback: ResizeObserverCallback) { resizeCallbacks.add(callback); }
    observe() {} unobserve() {}
    disconnect() { resizeCallbacks.delete(this.callback); }
  }
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IntersectionObserver: options.observer === false ? undefined : Observer, ResizeObserver: Resize, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  let focused = true; Object.defineProperty(dom.window.document, "hasFocus", { configurable: true, value: () => focused });
  const userId = "unread-reader", sessionId = "unread-session";
  const authData = { user: { id: userId, name: "Reader", email: "unread-reader@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "unread-fixture-token", expiresAt: new Date(Date.now() + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  let items = options.items ?? Array.from({ length: 5 }, (_, index) => item(index + 1));
  let unread = options.unread ?? initialUnread();
  let page: RoomMessagePage = { direction: "newer", items, olderCursor: null, newerCursor: "opaque-after-loaded", rangeBeforeCursor: "opaque-before-loaded", rangeAfterCursor: "opaque-after-loaded", hasMoreNewer: options.hasMore ?? false, visibilityKey: "safe-policy", room };
  let pageReset = false, unreadReadCount = 0;
  let readUnread = async (): Promise<Response> => Response.json({ ok: true, unread });
  const readIds = new Set<string>();
  const queries: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [];
  let advance = async (body: Record<string, unknown>): Promise<Response> => {
    const remaining = "markAll" in body ? "0" : String(Math.max(0, BigInt(unread.count) > BigInt((body.ids as string[]).length) ? Number(BigInt(unread.count) - BigInt((body.ids as string[]).length)) : 0));
    if ("ids" in body) for (const id of body.ids as string[]) readIds.add(id);
    const next = "ids" in body ? items.find(message => !message.isOwnMessage && !readIds.has(message.id))?.id ?? item(99).id : item(99).id;
    unread = initialUnread(remaining, next); return Response.json({ ok: true, unread });
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return authFetch();
    if (url.endsWith("/unread")) {
      if (init?.method === "POST") { const body = JSON.parse(String(init.body)) as Record<string, unknown>; writes.push(body); return advance(body); }
      unreadReadCount++; return readUnread();
    }
    if (url.endsWith("/reconcile")) {
      const query = JSON.parse(String(init?.body)) as Record<string, unknown>; queries.push(query);
      return Response.json({ ok: true, result: { page, reset: pageReset, allowedIds: (query.ids as string[]).filter(id => items.some(message => message.id === id)) } });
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
  const rectangle = (top: number, height: number, left = 0, width = 600): DOMRect => ({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON() { return {}; } });
  let historyTop = 100, historyHeight = 200, historyLeft = 0, historyWidth = 600;
  Object.defineProperty(history, "getBoundingClientRect", { configurable: true, value: () => rectangle(historyTop, historyHeight, historyLeft, historyWidth) });
  Object.defineProperty(history, "clientHeight", { configurable: true, get: () => historyHeight });
  Object.defineProperty(history, "clientWidth", { configurable: true, get: () => historyWidth });
  Object.defineProperty(history, "offsetHeight", { configurable: true, get: () => historyHeight });
  Object.defineProperty(history, "scrollHeight", { configurable: true, get: () => items.length * 100 });
  const messageRects = new Map<string, () => DOMRect>();
  const applyMessageRects = () => [...history.querySelectorAll<HTMLElement>("article[data-message-id]")].forEach((element, index) => Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => messageRects.get(element.dataset.messageId!)?.() ?? rectangle(historyTop + index * 100 - history.scrollTop, 100, historyLeft, historyWidth) }));
  applyMessageRects();
  const frame = () => new Promise<void>(resolve => dom.window.requestAnimationFrame(() => resolve()));
  const observe = async () => { await act(async () => { applyMessageRects(); for (const callback of [...callbacks]) callback([], {} as IntersectionObserver); await frame(); await flush(); }); };
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(element => element.textContent === label)!;
  return { dom, history, queries, writes, observe, eventually, button, unmount, callbacks, resizeCallbacks, rectangle, frame,
    setFocused: (value: boolean) => { focused = value; }, setHistoryTop: (value: number) => { historyTop = value; },
    setHistoryRect: (value: { top?: number; height?: number; left?: number; width?: number }) => { historyTop = value.top ?? historyTop; historyHeight = value.height ?? historyHeight; historyLeft = value.left ?? historyLeft; historyWidth = value.width ?? historyWidth; },
    setMessageRect: (id: string, value: DOMRect | (() => DOMRect)) => { messageRects.set(id, typeof value === "function" ? value : () => value); applyMessageRects(); },
    setViewport: (width: number, height: number) => { Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: width }); Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: height }); },
    advance: (callback: typeof advance) => { advance = callback; }, setUnread: (value: RoomUnreadState) => { unread = value; },
    readUnread: (callback: typeof readUnread) => { readUnread = callback; }, unreadReadCount: () => unreadReadCount,
    setItems: (value: readonly RoomChatMessage[]) => { items = value; page = { ...page, items }; },
    setPage: (value: Partial<RoomMessagePage> & { reset?: boolean }) => { const { reset, ...changes } = value; page = { ...page, ...changes }; items = page.items; pageReset = reset ?? false; },
    loseAuthority: async () => { await act(async () => { atom.set({ ...atom.get(), data: null, error: null, isPending: false }); await flush(); }); },
  };
}
