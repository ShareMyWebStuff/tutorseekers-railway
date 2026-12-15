import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { ServerToClientEvents, UnreadCountChanged } from "../shared/realtime/index.js";
import type { MessagingUnreadResponse } from "../shared/messaging.js";
import type { MessagingClientIdentity } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { UnreadCountBoundary, useUnreadMessageCount } from "../src/components/messaging/unread-count-bindings.js";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";
import { unreadBadge } from "../src/lib/messaging/client/unread-count.js";

const member = { userId: "fixture-member", sessionId: "fixture-session" };
const counts = (unreadMessages: string): MessagingUnreadResponse => ({ unreadMessages, unreadConversations: "1" });
const noop = () => undefined;
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((complete) => { resolve = complete; }); return { promise, resolve }; }
async function flush() { for (let index = 0; index < 16; index++) await Promise.resolve(); }

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/dashboard" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let state = connectionState("disabled"); const listeners = new Set<() => void>(); const events = new Set<(payload: UnreadCountChanged) => void>();
  const realtime: RealtimeReactController<ServerToClientEvents> = {
    start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined,
    getSnapshot: () => state, getServerSnapshot: () => connectionState("idle"), subscribe: (callback) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    getScope: () => 0, subscribeScope: () => noop,
    subscribeEvent: (name, callback) => { if (name !== "message:unread-count-changed") return noop; const listener = callback as (payload: UnreadCountChanged) => void; events.add(listener); return () => { events.delete(listener); }; },
  };
  const calls: { identity: MessagingClientIdentity; signal: AbortSignal }[] = [];
  let owner: MessagingClientIdentity | null = null;
  let load: (identity: MessagingClientIdentity, signal: AbortSignal) => Promise<MessagingUnreadResponse> = async () => counts("7");
  let confirmations = 0;
  let confirm: (signal: AbortSignal) => Promise<MessagingClientIdentity | null> = async () => owner;
  const requestCounts = (identity: MessagingClientIdentity, signal: AbortSignal) => { calls.push({ identity, signal }); return load(identity, signal); };
  const confirmSession = (signal: AbortSignal) => { confirmations++; return confirm(signal); };
  const sync = async (_identity: MessagingClientIdentity, cursor: string | undefined) => ({ version: 1 as const, nextCursor: "fixture-current", hasMore: false, requiresFullSync: cursor === undefined, changes: [] });
  function Consumer({ name }: { name: string }) {
    const value = useUnreadMessageCount();
    return createElement("div", null, createElement("a", { href: "/messages", "aria-label": unreadBadge(value.unreadMessages).label, "data-consumer": name }, value.unreadMessages ?? "unknown"), createElement("button", { onClick: value.refresh }, "Local read"));
  }
  const render = async (identity: MessagingClientIdentity | null, route = "dashboard", strict = false) => {
    owner = identity;
    const children = createElement("main", null, createElement(Consumer, { name: "navbar" }), createElement(Consumer, { name: "dashboard" }), createElement("textarea", { "aria-label": "Persistent form", defaultValue: "" }), createElement("p", null, route));
    const boundary = createElement(UnreadCountBoundary, { identity, load: requestCounts, confirmSession, sync }, children);
    const tree = createElement(RealtimeControllerProvider, { controller: realtime, authentication: identity ? { status: "authenticated", ...identity, expiresAt: 9_000_000 } : { status: "unauthenticated" } }, boundary);
    await act(async () => { root.render(strict ? createElement(StrictMode, null, tree) : tree); await flush(); });
  };
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return { container, window: dom.window, calls, events, render, unmount, get confirmations() { return confirmations; }, load: (handler: typeof load) => { load = handler; }, confirm: (handler: typeof confirm) => { confirm = handler; }, tick: async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); await flush(); }); }, emit: async () => { await act(async () => { for (const listener of events) listener({ version: 1 }); }); }, connected: async (connected: boolean) => { await act(async () => { state = connectionState(connected ? "connected" : "reconnecting", { connectedAt: connected ? Date.now() : null }); for (const listener of listeners) listener(); }); } };
}

test("anonymous scopes make no requests and multiple authenticated consumers share one stable count", async (t) => {
  const view = await fixture(t); await view.render(null); await act(async () => { for (let index = 0; index < 50; index++) publishLocalAuthInvalidation("revalidate"); }); await view.tick(5000); assert.equal(view.calls.length, 0); assert.equal(view.events.size, 0); assert.equal(view.confirmations, 0);
  await view.render(member); await view.tick(200); assert.equal(view.calls.length, 1); assert.equal(view.container.querySelectorAll('a[aria-label="Messages, 7 unread messages"]').length, 2);
  await view.render({ ...member }, "lessons"); await view.tick(5000); assert.equal(view.calls.length, 1); assert.equal(view.events.size, 1);
});

test("Strict Mode keeps one event subscription and local/realtime bursts share the same coalescer", async (t) => {
  const view = await fixture(t); let count = "7"; view.load(async () => counts(count));
  await view.render(member, "dashboard", true); await view.tick(200); assert.equal(view.calls.length, 1); assert.equal(view.events.size, 1);
  count = "2";
  await act(async () => { for (let index = 0; index < 1000; index++) for (const listener of view.events) listener({ version: 1 }); view.container.querySelector("button")!.click(); });
  await view.tick(1000); assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector('a[data-consumer="navbar"]')?.textContent, "2"); await view.unmount(); assert.equal(view.events.size, 0);
});

test("invalidations during the active shared request produce one trailing authoritative refresh", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingUnreadResponse>(); view.load(async () => view.calls.length === 1 ? pending.promise : counts("3"));
  await view.render(member); await view.tick(200); await view.emit(); assert.equal(view.calls.length, 1);
  await act(async () => { pending.resolve(counts("8")); await flush(); }); await view.tick(1000); assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector("a")?.textContent, "3");
});

test("account switching clears the rendered former count and rejects late ignored-abort responses", async (t) => {
  const view = await fixture(t); const old = deferred<MessagingUnreadResponse>(); view.load(async (identity) => identity.userId === member.userId ? old.promise : counts("2"));
  await view.render(member); await view.tick(200); await view.render({ userId: "other-member", sessionId: "other-session" }); assert(view.calls[0].signal.aborted); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
  await view.tick(200); await act(async () => { old.resolve(counts("99")); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "2");
});

test("local and cross-tab auth suspension clear synchronously while failed signout preserves child form state", async (t) => {
  const view = await fixture(t); await view.render(member); await view.tick(200);
  const form = view.container.querySelector("textarea")!; form.value = "Do not remount this unrelated form";
  const fresh = deferred<MessagingClientIdentity | null>(); view.confirm(() => fresh.promise);
  await act(async () => { publishLocalAuthInvalidation("suspend"); });
  assert.equal(view.container.querySelector("a")?.textContent, "unknown"); assert.equal(view.events.size, 0); assert.equal(view.container.querySelector("textarea"), form);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); }); assert.equal(view.calls.length, 1);
  await act(async () => { fresh.resolve(member); await flush(); }); await view.tick(200); assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector("a")?.textContent, "7"); assert.equal(form.value, "Do not remount this unrelated form");
});

test("401 confirms the existing session once while403 clears without signing the application out", async (t) => {
  const view = await fixture(t); view.load(async () => { throw new MessagingClientError(401); }); await view.render(member); await view.tick(200); await view.tick(1000); await view.tick(10_000);
  assert.equal(view.confirmations, 1); assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
  view.load(async () => { throw new MessagingClientError(403); }); await view.render({ userId: "restricted-member", sessionId: "restricted-session" }); await view.tick(200); assert.equal(view.confirmations, 1); assert.equal(view.container.querySelector("textarea")?.value, ""); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
});

test("realtime reconnection and offline recovery retrieve current totals without page navigation", async (t) => {
  const view = await fixture(t); let count = "7"; view.load(async () => counts(count)); await view.render(member); await view.tick(200);
  count = "9"; await view.connected(true); await view.tick(1000); assert.equal(view.container.querySelector("a")?.textContent, "9");
  Object.defineProperty(view.window.navigator, "onLine", { configurable: true, value: false }); await act(async () => view.window.dispatchEvent(new view.window.Event("offline")));
  count = "4"; Object.defineProperty(view.window.navigator, "onLine", { configurable: true, value: true }); await act(async () => view.window.dispatchEvent(new view.window.Event("online"))); await view.tick(1000); assert.equal(view.container.querySelector("a")?.textContent, "4"); assert.equal(view.window.location.pathname, "/dashboard");
});

test("disposal aborts active requests and removes event owners and retry work", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingUnreadResponse>(); view.load(() => pending.promise); await view.render(member); await view.tick(200); await view.unmount(); assert(view.calls[0].signal.aborted); assert.equal(view.events.size, 0); pending.resolve(counts("99")); await view.tick(60_000); assert.equal(view.container.textContent, ""); assert.equal(view.calls.length, 1);
});

test("a delayed authentication confirmation cannot restore the previous account after switching", async (t) => {
  const view = await fixture(t); view.load(async (identity) => counts(identity.userId === member.userId ? "7" : "2")); await view.render(member); await view.tick(200);
  const old = deferred<MessagingClientIdentity | null>(); view.confirm(() => old.promise);
  await act(async () => { publishLocalAuthInvalidation("suspend"); publishLocalAuthInvalidation("revalidate"); });
  await view.render({ userId: "other-member", sessionId: "other-session" }); await view.tick(200);
  await act(async () => { old.resolve(member); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "2");
});

test("routine same-session signals preserve the confirmed count without another authentication request", async (t) => {
  const view = await fixture(t); await view.render(member); await view.tick(200);
  const next = deferred<MessagingUnreadResponse>(); view.load(() => next.promise);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); }); await view.tick(1000);
  assert.equal(view.container.querySelector("a")?.textContent, "7"); assert.equal(view.calls.length, 2);
  assert.equal(view.confirmations, 0);
  await act(async () => { next.resolve(counts("3")); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "3");
});

test("routine signals during an in-flight401 confirmation preserve its pending resume callback", async (t) => {
  const view = await fixture(t); const fresh = deferred<MessagingClientIdentity | null>(); view.confirm(() => fresh.promise);
  view.load(async () => { if (view.calls.length === 1) throw new MessagingClientError(401); return counts("7"); });
  await view.render(member); await view.tick(200); assert.equal(view.confirmations, 1);
  await act(async () => { for (let index = 0; index < 50; index++) publishLocalAuthInvalidation("revalidate"); }); assert.equal(view.confirmations, 1);
  await act(async () => { fresh.resolve(member); await flush(); }); await view.tick(1000);
  assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector("a")?.textContent, "7");
});
