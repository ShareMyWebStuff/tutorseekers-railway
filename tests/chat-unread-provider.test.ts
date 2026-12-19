import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import type { RoomUnreadSummary } from "../shared/chat-room-unread";
import type { RoomUnreadChangedEvent } from "../shared/realtime/room-unread-events";
import type { ServerToClientEvents } from "../shared/realtime";
import type { RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { RealtimeControllerProvider } from "../src/components/realtime/realtime-bindings";
import { connectionState, type RealtimeConnectionState } from "../src/lib/realtime/connection-state";
import { groupUnreadBadge, UnreadSummaryError, type UnreadSummaryClock } from "../src/lib/chat-rooms/client/unread-summary";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation";

const member = JSON.stringify(["fictional-reader", "fictional-session"]), noop = () => undefined;
const summary = (total = "7"): RoomUnreadSummary => ({ total, unreadRooms: total === "0" ? "0" : "1", rooms: [] });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/dashboard", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let key = 0, now = 0;
  const timers = new Map<number, { at: number; fn(): void }>(), intervals = new Map<number, () => void>();
  const clock: UnreadSummaryClock = { setTimeout(fn, ms) { const id = ++key; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout(id) { timers.delete(id as number); } };
  t.mock.method(globalThis, "setInterval", ((fn: () => void) => { const id = ++key; intervals.set(id, fn); return id; }) as unknown as typeof setInterval);
  t.mock.method(globalThis, "clearInterval", ((id: number) => { intervals.delete(id); }) as unknown as typeof clearInterval);
  const { ChatUnreadBoundary, useChatUnread } = await import("../src/components/chat-unread/unread-provider");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!), container = dom.window.document.getElementById("root")!;
  let state = connectionState("disabled"), owner: string | null = null;
  const listeners = new Set<() => void>(), events = new Set<(value: RoomUnreadChangedEvent) => void>();
  const realtime: RealtimeReactController<ServerToClientEvents> = {
    start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined,
    getSnapshot: () => state, getServerSnapshot: () => connectionState("idle"), subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    getScope: () => 0, subscribeScope: () => noop,
    subscribeEvent: (name, fn) => { if (name !== "chat:unread-changed") return noop; const callback = fn as (event: RoomUnreadChangedEvent) => void; events.add(callback); return () => { events.delete(callback); }; },
  };
  const calls: { owner: string | null; rooms: readonly string[]; signal: AbortSignal }[] = [];
  let load: (owner: string | null, signal: AbortSignal) => Promise<RoomUnreadSummary> = async () => summary();
  const requestLoad = (rooms: readonly string[], signal: AbortSignal) => { calls.push({ owner, rooms, signal }); return load(owner, signal); };
  function Consumer({ name }: { name: string }) {
    const value = useChatUnread();
    return createElement("div", null,
      createElement("a", { href: "/chat-rooms", "aria-label": groupUnreadBadge(value.total).label, "data-consumer": name }, value.total ?? "unknown"),
      createElement("button", { onClick: value.refresh, "data-read-refresh": name }, "Read visible messages"));
  }
  const render = async (next: string | null, strict = false, content?: ReactNode) => {
    owner = next;
    const boundary = createElement(ChatUnreadBoundary, { owner, load: requestLoad, clock },
      createElement("main", null, createElement(Consumer, { name: "navbar" }), createElement(Consumer, { name: "directory" }), createElement("textarea", { "aria-label": "Unrelated draft", defaultValue: "" }), content));
    const identity = next ? JSON.parse(next) as [string, string] : null;
    const tree = createElement(RealtimeControllerProvider, { controller: realtime, authentication: identity ? { status: "authenticated", userId: identity[0], sessionId: identity[1], expiresAt: Date.now() + 3_600_000 } : { status: "unauthenticated" } }, boundary);
    await act(async () => { root.render(strict ? createElement(StrictMode, null, tree) : tree); await flush(); });
  };
  const tick = async (ms: number) => {
    await act(async () => {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn(); await flush();
      }
      now = end; await flush();
    });
  };
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  return { container, render, tick, unmount, calls, timers, intervals, events, listeners,
    load: (handler: typeof load) => { load = handler; },
    emit: async (reset = false) => { await act(async () => { for (const callback of events) callback({ version: 1, reset }); await flush(); }); },
    realtime: async (next: RealtimeConnectionState) => { await act(async () => { state = next; for (const listener of listeners) listener(); await flush(); }); },
  };
}

test("anonymous providers do not query; same-owner consumers share one count and stable form", async t => {
  const view = await fixture(t); await view.render(null); await view.tick(1000); assert.equal(view.calls.length, 0);
  await view.render(member); await view.tick(200); assert.equal(view.calls.length, 1); assert.equal(view.container.querySelectorAll('a[aria-label="Chat Rooms, 7 unread group messages"]').length, 2);
  const editor = view.container.querySelector("textarea")!; editor.value = "Keep this form";
  await view.render(member); await view.tick(1000); assert.equal(view.container.querySelector("textarea"), editor); assert.equal(editor.value, "Keep this form"); assert.equal(view.calls.length, 1);
});
test("known realtime authentication loss clears cached-session badges immediately without clearing on network failure", async t => {
  const view = await fixture(t); await view.render(member); await view.tick(200);
  await view.realtime(connectionState("reconnecting", { errorCode: "NETWORK_ERROR" })); assert.equal(view.container.querySelector("a")?.textContent, "7");
  await view.realtime(connectionState("authentication-required", { errorCode: "AUTH_REQUIRED" })); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
  await view.tick(1000); assert.equal(view.calls.length, 1);
  view.load(async () => summary("3")); await view.realtime(connectionState("connected", { connectedAt: Date.now() })); await view.tick(200);
  assert.equal(view.container.querySelector("a")?.textContent, "3");
});
test("security invalidations and auth suspension fence ignored-abort responses without remounting the form", async t => {
  const view = await fixture(t); await view.render(member); await view.tick(200);
  const editor = view.container.querySelector("textarea")!; editor.value = "Persistent local draft";
  const pending = deferred<RoomUnreadSummary>(); view.load(() => pending.promise); await view.emit(); await view.tick(200);
  await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); });
  assert(view.calls.at(-1)!.signal.aborted); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
  await act(async () => { pending.resolve(summary("99")); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "unknown");
  assert.equal(view.container.querySelector("textarea"), editor); assert.equal(editor.value, "Persistent local draft");
  view.load(async () => summary("2")); await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); }); await view.tick(200);
  assert.equal(view.container.querySelector("a")?.textContent, "2"); assert.equal(editor.value, "Persistent local draft");
});
test("account and session replacement clear rendered state and retire previous request owners", async t => {
  const view = await fixture(t), old = deferred<RoomUnreadSummary>(); view.load(async owner => owner === member ? old.promise : summary("2"));
  await view.render(member); await view.tick(200);
  await view.render(JSON.stringify(["other-reader", "other-session"])); assert.equal(view.container.querySelector("a")?.textContent, "unknown"); assert(view.calls[0].signal.aborted);
  await view.tick(200); await act(async () => { old.resolve(summary("99")); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "2");
  await view.render(JSON.stringify(["other-reader", "renewed-session"])); assert.equal(view.container.querySelector("a")?.textContent, "unknown"); await view.tick(200); assert.equal(view.container.querySelector("a")?.textContent, "2");
});
test("temporary unread request failures preserve valid counts and recover without a false zero", async t => {
  const view = await fixture(t); await view.render(member); await view.tick(200);
  view.load(async () => { throw new UnreadSummaryError(503); }); await view.emit(); await view.tick(200); assert.equal(view.container.querySelector("a")?.textContent, "7");
  view.load(async () => summary("5")); await view.tick(1000); assert.equal(view.container.querySelector("a")?.textContent, "5");
});
test("StrictMode owns one event listener and integrity timer; unmount aborts work and releases all resources", async t => {
  const view = await fixture(t); await view.render(member, true); await view.tick(200);
  assert.equal(view.calls.length, 1); assert.equal(view.events.size, 1); assert.equal(view.intervals.size, 1);
  const pending = deferred<RoomUnreadSummary>(); view.load(() => pending.promise); await view.emit(); await view.tick(200);
  await view.unmount(); assert(view.calls.at(-1)!.signal.aborted); assert.equal(view.events.size, 0); assert.equal(view.listeners.size, 0); assert.equal(view.intervals.size, 0); assert.equal(view.timers.size, 0);
  await act(async () => { pending.resolve(summary("99")); await flush(); }); await view.tick(70_000); assert.equal(view.container.textContent, ""); assert.equal(view.calls.length, 2);
});
test("same-owner routine auth signals keep the stable form and reconcile through one pending request", async t => {
  const view = await fixture(t); await view.render(member); await view.tick(200); const editor = view.container.querySelector("textarea")!; editor.value = "Unrelated text";
  const pending = deferred<RoomUnreadSummary>(); view.load(() => pending.promise);
  await act(async () => { for (let i = 0; i < 30; i++) publishLocalAuthInvalidation("revalidate"); await flush(); }); await view.tick(200);
  assert.equal(view.calls.length, 2); assert.equal(view.container.querySelector("a")?.textContent, "7");
  assert.equal(view.container.querySelector("textarea"), editor); assert.equal(editor.value, "Unrelated text");
  await act(async () => { pending.resolve(summary("4")); await flush(); }); assert.equal(view.container.querySelector("a")?.textContent, "4");
});
test("the owned integrity interval recovers a missed final hint while authenticated transport remains healthy", async t => {
  const view = await fixture(t); let authoritative = "7";
  view.load(async () => summary(authoritative)); await view.render(member); await view.tick(200);
  await view.realtime(connectionState("connected", { connectedAt: 1_000_000 })); await view.tick(200);
  const before = view.calls.length;
  assert.equal(view.container.querySelector("a")?.textContent, "7"); assert.equal(view.intervals.size, 1); assert.equal(view.events.size, 1);
  authoritative = "13";
  // No Socket.IO invalidation, reconnect, focus change or user action occurs.
  // Invoke the callback actually registered with the provider's bounded native
  // integrity interval, then advance only its ordinary coalescing deadline.
  await act(async () => { for (const callback of view.intervals.values()) callback(); await flush(); });
  await view.tick(200);
  assert.equal(view.calls.length, before + 1); assert.equal(view.container.querySelector("a")?.textContent, "13");
  assert.equal(view.intervals.size, 1); assert.equal(view.events.size, 1);
  await view.unmount(); assert.equal(view.intervals.size, 0); assert.equal(view.events.size, 0); assert.equal(view.timers.size, 0);
});
test("sustained successful local-read refreshes preserve slow global work and make progress before activity becomes quiet", async t => {
  const view = await fixture(t); view.load(async () => summary("20")); await view.render(member); await view.tick(200);
  let active = 0, maximum = 0;
  const pending: { signal: AbortSignal; result: ReturnType<typeof deferred<RoomUnreadSummary>> }[] = [];
  view.load(async (owner, signal) => {
    assert.equal(owner, member); maximum = Math.max(maximum, ++active);
    const result = deferred<RoomUnreadSummary>(); pending.push({ signal, result });
    try { return await result.promise; } finally { active--; }
  });
  const localRead = async () => { await act(async () => { view.container.querySelector<HTMLButtonElement>('button[data-read-refresh="navbar"]')!.click(); await flush(); }); };
  for (let turn = 0; turn < 20; turn++) {
    await localRead(); await view.tick(100);
    if (turn === 6) {
      assert.equal(pending.length, 1); assert.equal(pending[0].signal.aborted, false);
      assert.equal(view.container.querySelector("a")?.textContent, "20", "An ordinary read must retain the previous valid aggregate.");
      await act(async () => { pending[0].result.resolve(summary("14")); await flush(); });
      assert.equal(view.container.querySelector("a")?.textContent, "14", "A useful slow response must publish during continuous local reads.");
    }
    if (turn === 13) {
      assert.equal(pending.length, 2); assert.equal(pending[1].signal.aborted, false);
      await act(async () => { pending[1].result.resolve(summary("7")); await flush(); });
      assert.equal(view.container.querySelector("a")?.textContent, "7");
    }
  }
  assert.equal(maximum, 1); assert.equal(pending.length, 3, "Many local reads retain only one bounded follow-up per completed operation.");
  assert(pending.every(value => !value.signal.aborted));
  view.load(async () => summary("0"));
  await act(async () => { pending[2].result.resolve(summary("0")); await flush(); }); await view.tick(200);
  assert.equal(view.container.querySelector("a")?.textContent, "0");
  await view.unmount(); assert.equal(view.events.size, 0); assert.equal(view.intervals.size, 0); assert.equal(view.timers.size, 0);
});
test("unread room navigation batches card interests and requires current authority before revealing archived titles", async t => {
  const view = await fixture(t), allowed = "55555555-5555-4555-8555-555555555555", hidden = "66666666-6666-4666-8666-666666666666";
  const { UnreadRoomList } = await import("../src/components/chat-unread/unread-room-list");
  view.load(async () => ({ total: "105", unreadRooms: "1", rooms: [{ roomId: allowed, count: "105" }] }));
  const page = { items: [{ roomId: allowed, name: "Archived unread classroom", status: "archived" as const, count: "105" }, { roomId: hidden, name: "Formerly readable private name", status: "active" as const, count: "1" }], nextCursor: "v1.opaque-next-page" };
  await view.render(member, false, createElement(UnreadRoomList, { page, hasCursor: false }));
  assert(!view.container.textContent?.includes(page.items[0].name)); assert(!view.container.textContent?.includes(page.items[1].name));
  await view.tick(200); assert.equal(view.calls.length, 1); assert.deepEqual(view.calls[0].rooms, [allowed, hidden]);
  assert(view.container.textContent?.includes("Archived unread classroom")); assert(view.container.textContent?.includes("Archived · read only")); assert(!view.container.textContent?.includes("Formerly readable private name"));
  assert.equal(view.container.querySelector(`a[aria-label="Open Archived unread classroom chat"]`)?.getAttribute("href"), `/chat-rooms/${allowed}/chat`);
  assert(view.container.querySelector('[aria-label="105 unread messages"]')); assert(view.container.textContent?.includes("99+"));
  await view.emit(true); assert(!view.container.textContent?.includes("Archived unread classroom"));
  await view.unmount(); assert.equal(view.events.size, 0); assert.equal(view.timers.size, 0); assert.equal(view.intervals.size, 0);
});
