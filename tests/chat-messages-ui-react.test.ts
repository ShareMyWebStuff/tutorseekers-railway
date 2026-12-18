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

async function fixture(t: TestContext, realtime?: RealtimeReactController<ServerToClientEvents>) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/room/chat" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const authData = { user: { id: userId, name: "Safe member", email: "fixture@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fixture-public-session", expiresAt: new Date(Date.now() + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  const sends: { body: string; clientMessageId: string }[] = [];
  let getPage: () => Promise<Response> = async () => Response.json({ ok: true, page });
  let authority: () => Promise<Response> = async () => Response.json({ ok: true, result: { room, allowedIds: [item.id], visibilityKey: "policy-one" } });
  let send: () => Promise<Response> = async () => Response.json({ ok: true, result: { message: { ...item, id: crypto.randomUUID(), isOwnMessage: true }, idempotent: false } });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    if (url.includes("get-session")) return Response.json(authData);
    if (url.endsWith("/authority")) return authority();
    if (options?.method === "POST") { sends.push(JSON.parse(String(options.body))); return send(); }
    return getPage();
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session;
  atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const component = () => {
    const workspace = createElement(RoomChatWorkspace, { roomId: room.id, shell, scope, query: { tab: "my-rooms", q: "Maths" } });
    return createElement(StrictMode, null, realtime ? createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: authData.session.expiresAt.getTime() } }, workspace) : workspace);
  };
  const initialMarkup = renderToString(component());
  assert(!initialMarkup.includes(room.name)); assert(!initialMarkup.includes(item.body)); assert(!initialMarkup.includes(room.description!));
  await act(async () => { root.render(component()); await flush(); });
  await act(flush);
  t.after(async () => { await act(async () => { root.unmount(); await flush(); }); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const button = (label: string) => [...dom.window.document.querySelectorAll("button")].find(value => value.textContent === label)!;
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = async (text: string) => { await act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text); editor().dispatchEvent(new dom.window.Event("input", { bubbles: true })); }); };
  const key = async (options: KeyboardEventInit) => { await act(async () => { editor().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options })); await flush(); }); };
  return { dom, sends, editor, type, key, button, authority: (value: typeof authority) => { authority = value; }, send: (value: typeof send) => { send = value; }, page: (value: typeof getPage) => { getPage = value; }, switchAccount: async () => { await act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "new-account" } } }); await flush(); }); } };
}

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
