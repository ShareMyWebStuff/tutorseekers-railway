import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode, useLayoutEffect } from "react";
import { JSDOM } from "jsdom";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { RealtimeControllerProvider, useTypingPublisher, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import type { RealtimeAuthentication } from "../src/lib/realtime/connection-controller.js";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";
import { useConversationTyping } from "../src/hooks/messaging/use-conversation-typing.js";
import { TypingIndicator } from "../src/components/messaging/typing-indicator.js";

const initial = connectionState("idle");
const participants = [{ userId: "alex", name: "Alex Morgan", isCurrentUser: false }, { userId: "sarah", name: "Sarah Ellis", isCurrentUser: false }, { userId: "me", name: "My Account", isCurrentUser: true }];
class Controller implements RealtimeReactController<ServerToClientEvents> {
  private snapshot = connectionState("connected");
  private scope = 0;
  private readonly subscribers = new Set<() => void>();
  private readonly scopes = new Set<() => void>();
  private readonly events = new Map<string, Set<(payload: unknown) => void>>();
  readonly sent: [string, boolean][] = [];
  readonly order: string[] = [];
  start() {}
  stop() {}
  setAuthentication(value: RealtimeAuthentication) { void value; }
  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => initial;
  subscribe = (listener: () => void) => { this.subscribers.add(listener); return () => { this.subscribers.delete(listener); }; };
  getScope = () => this.scope;
  subscribeScope = (listener: () => void) => { this.scopes.add(listener); return () => { this.scopes.delete(listener); }; };
  subscribeEvent<Event extends keyof ServerToClientEvents>(event: Event, listener: (...args: Parameters<ServerToClientEvents[Event]>) => void) {
    const handler = (payload: unknown) => listener(...[payload] as Parameters<ServerToClientEvents[Event]>);
    const listeners = this.events.get(event) ?? new Set(); listeners.add(handler); this.events.set(event, listeners);
    return () => { listeners.delete(handler); };
  }
  publishTyping(id: string, active: boolean) { if (!this.snapshot.isConnected) return false; this.sent.push([id, active]); this.order.push(active ? "start" : "stop"); return true; }
  emit(event: keyof ServerToClientEvents, payload: unknown) { for (const handler of this.events.get(event) ?? []) handler(payload); }
  capture(event: keyof ServerToClientEvents) { return [...this.events.get(event) ?? []]; }
  connected(value: boolean) { this.snapshot = connectionState(value ? "connected" : "reconnecting"); for (const listener of this.subscribers) listener(); }
  advanceScope() { this.scope++; for (const listener of this.scopes) listener(); }
  reconnect() { this.connected(true); }
  suspendForSignOut() { this.connected(false); }
  async recoverAfterSignOutFailure() { this.connected(true); }
}

async function fixture(t: TestContext, strict = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let visibility = "visible";
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => visibility });
  const { ReplyComposer } = await import("../src/components/messaging/reply-composer.js");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const controller = new Controller();
  const authentication: RealtimeAuthentication = { status: "authenticated", userId: "me", sessionId: "fictional-session", expiresAt: Date.now() + 3_600_000 };
  const props = { owner: {}, id: randomUUID() as string | null, permitted: true, body: "", pending: false, sending: false, acceptsChanges: true };
  let mounted = true;
  let failSend = false;
  let inputEvents = 0;
  let currentPublisher: (id: string, active: boolean) => boolean = () => false;
  function Harness() {
    const publisher = useTypingPublisher();
    useLayoutEffect(() => { currentPublisher = publisher; }, [publisher]);
    const typing = useConversationTyping({ owner: props.owner, conversationId: props.id, participants, permitted: props.permitted });
    return createElement("div", null,
      createElement(TypingIndicator, { wording: typing.wording }),
      createElement(ReplyComposer, {
        body: props.body, pendingAccess: props.pending, sending: props.sending, error: null,
        onChange(value: string) { if (props.acceptsChanges) { props.body = value; root.render(build()); } },
        onTypingInput(hasText: boolean) { inputEvents++; typing.input(hasText); }, onStopTyping: typing.stop,
        async onSend() { typing.stop(); controller.order.push("send"); if (failSend) throw new Error("A fictional failed write"); },
      }));
  }
  const build = () => {
    const element = createElement(RealtimeControllerProvider, { controller, authentication }, createElement(Harness));
    return strict ? createElement(StrictMode, null, element) : element;
  };
  const render = async (patch: Partial<typeof props> = {}) => { Object.assign(props, patch); await act(async () => root.render(build())); };
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => {
    await unmount(); dom.window.close();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  const input = () => dom.window.document.querySelector("textarea")!;
  const change = async (value: string) => { await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  }); };
  const emit = async (participantId: string, sequence = "1", isTyping = true, id = props.id) => { await act(async () => controller.emit("conversation:typing-changed", { version: 1, conversationId: id, participantId, sequence, isTyping })); };
  await render();
  return { props, controller, input, change, emit, render, unmount, dom,
    get inputEvents() { return inputEvents; },
    get publisher() { return currentPublisher; },
    set failSend(value: boolean) { failSend = value; },
    status: () => dom.window.document.querySelector('[aria-label="Typing activity"]')!,
    tick: async (ms: number) => { await act(async () => t.mock.timers.tick(ms)); },
    visibility: async (value: string) => { visibility = value; await act(async () => dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"))); },
  };
}

test("restored drafts, focus, navigation and unchanged input never generate typing activity", async (t) => {
  const f = await fixture(t); await f.render({ body: "Restored authorised draft" });
  f.input().focus();
  await act(async () => { f.input().dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true })); });
  await f.change("Restored authorised draft");
  assert.equal(f.inputEvents, 0); assert.deepEqual(f.controller.sent, []);
  await f.tick(10_000); assert.deepEqual(f.controller.sent, []);
});

test("real textarea value changes publish booleans only, including paste/replacement/deletion and empty whitespace", async (t) => {
  const f = await fixture(t); await f.change("Fictional pasted text");
  assert.deepEqual(f.controller.sent, [[f.props.id, true]]);
  await f.change("Fictional pasted tex"); assert.equal(f.inputEvents, 2);
  await f.change(" \n\t "); assert.deepEqual(f.controller.sent, [[f.props.id, true], [f.props.id, false]]);
  assert.equal(JSON.stringify(f.controller.sent).includes("Fictional"), false);
});

test("IME composition changes count as activity while composition alone and duplicate completion do not", async (t) => {
  const f = await fixture(t);
  await act(async () => f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true })));
  assert.equal(f.inputEvents, 0);
  await f.change("数学");
  await act(async () => f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true })));
  assert.equal(f.inputEvents, 1); assert.equal(f.controller.sent.length, 1);
});

test("a real paste rejected by a controlled parent can be entered identically after authorization recovers", async (t) => {
  const f = await fixture(t); const body = "A fictional paste retried after a temporary permission check.";
  await f.render({ acceptsChanges: false }); await f.change(body);
  assert.equal(f.input().value, ""); assert.equal(f.props.body, ""); assert.equal(f.inputEvents, 1);
  await f.render({ acceptsChanges: true }); await f.change(body);
  assert.equal(f.input().value, body); assert.equal(f.props.body, body); assert.equal(f.inputEvents, 2);
});

test("composition-end-only input can repeat a previously rejected value without duplicating reported IME changes", async (t) => {
  const f = await fixture(t); const body = "数学の質問";
  await f.render({ acceptsChanges: false }); await f.change(body); assert.equal(f.input().value, "");
  await f.render({ acceptsChanges: true });
  await act(async () => {
    f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    Object.getOwnPropertyDescriptor(f.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(f.input(), body);
    f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true }));
  });
  assert.equal(f.input().value, body); assert.equal(f.props.body, body); assert.equal(f.inputEvents, 2);
  await act(async () => f.input().dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true })));
  assert.equal(f.inputEvents, 2);
});

test("submission stops before the HTTP callback and a failed write never restarts a retained draft", async (t) => {
  const f = await fixture(t); await f.change("Keep this failed draft"); f.failSend = true;
  await act(async () => f.dom.window.document.querySelector("form")!.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.deepEqual(f.controller.order, ["start", "stop", "send"]);
  assert.equal(f.input().value, "Keep this failed draft");
  await f.tick(30_000); assert.equal(f.controller.sent.length, 2);
  await f.change("Keep this failed draft!"); assert.equal(f.controller.sent.length, 3);
});

test("selected-conversation changes stop the old publisher and reject late old-conversation notifications", async (t) => {
  const f = await fixture(t); const previousId = f.props.id;
  await f.change("A retained draft"); await f.emit("alex");
  assert.equal(f.status().textContent, "Alex Morgan is typing");
  await f.render({ id: randomUUID(), body: "B restored draft" });
  assert.deepEqual(f.controller.sent, [[previousId, true], [previousId, false]]);
  await f.emit("alex", "2", true, previousId); assert.equal(f.status().textContent, "");
  assert.equal(f.input().value, "B restored draft");
});

test("hidden tabs and disconnects clear activity, while visibility and reconnection alone do not restore it", async (t) => {
  const f = await fixture(t); await f.change("Preserved local text"); await f.emit("alex");
  await f.visibility("hidden"); assert.equal(f.status().textContent, "");
  assert.equal(f.controller.sent.at(-1)?.[1], false);
  await f.visibility("visible"); assert.equal(f.controller.sent.length, 2);
  await f.change("Preserved local text!"); await f.emit("alex", "3");
  await act(async () => f.controller.connected(false)); assert.equal(f.status().textContent, "");
  await act(async () => f.controller.connected(true)); assert.equal(f.status().textContent, "");
  assert.equal(f.input().value, "Preserved local text!");
  await f.tick(30_000); assert.equal(f.controller.sent.filter(([, active]) => active).length, 2);
});

test("permission hints latch suppression until a completed authority check and synchronous signout cannot be reopened by visibility", async (t) => {
  const f = await fixture(t); await f.change("Private draft"); await f.emit("alex");
  await act(async () => f.controller.emit("conversation:changed", { version: 1, conversationId: f.props.id }));
  assert.equal(f.status().textContent, ""); await f.visibility("visible");
  await f.emit("alex", "2"); await f.change("Private draft!"); assert.equal(f.controller.sent.length, 2);
  await f.render({ permitted: false, pending: true, body: "" });
  await f.render({ permitted: true, pending: false, body: "Private draft!" });
  assert.equal(f.controller.sent.length, 2);
  await f.change("Private draft!!"); assert.equal(f.controller.sent.length, 3);
  await act(async () => publishLocalAuthInvalidation("suspend"));
  await f.visibility("visible"); await f.change("Private draft!!!");
  assert.equal(f.controller.sent.length, 4);
});

test("account owner replacement clears indicators and preserved text never starts activity for the new owner", async (t) => {
  const f = await fixture(t); await f.change("Old account draft"); await f.emit("alex");
  await f.render({ owner: {}, body: "" });
  assert.equal(f.status().textContent, ""); assert.equal(f.input().value, "");
  assert.equal(f.controller.sent.at(-1)?.[1], false);
  await f.tick(30_000); assert.equal(f.controller.sent.length, 2);
});

test("a publisher captured by an old authentication scope cannot publish through the new current account port", async (t) => {
  const f = await fixture(t); const obsoletePublisher = f.publisher;
  assert.equal(obsoletePublisher(f.props.id!, true), true);
  await act(async () => f.controller.advanceScope());
  const before = f.controller.sent.length;
  assert.equal(obsoletePublisher(f.props.id!, false), false);
  assert.equal(f.controller.sent.length, before);
  assert.equal(f.publisher(f.props.id!, true), true);
});

test("typing refreshes preserve the same editor, focus, caret and live-status DOM without repeated announcements", async (t) => {
  const f = await fixture(t); await f.change("A fictional draft with a selected range");
  const editor = f.input(); editor.focus(); editor.setSelectionRange(4, 15);
  await f.emit("alex"); const status = f.status();
  let mutations = 0;
  const observer = new f.dom.window.MutationObserver((records) => { mutations += records.length; }); observer.observe(status, { subtree: true, characterData: true, childList: true });
  await f.emit("alex", "2"); await f.emit("alex", "2"); await f.render();
  assert.equal(mutations, 0); assert.equal(f.input(), editor); assert.equal(f.dom.window.document.activeElement, editor);
  assert.deepEqual([editor.selectionStart, editor.selectionEnd], [4, 15]);
  assert.equal(status.getAttribute("role"), "status"); assert.equal(status.getAttribute("aria-live"), "polite"); assert.equal(status.getAttribute("aria-atomic"), "true");
  assert.equal(status.querySelector('[aria-hidden="true"]')?.children.length, 3);
  assert.equal(status.hasAttribute("tabindex"), false); observer.disconnect();
});

test("StrictMode mounting, unmounting and pending-authority masks never generate programmatic starts", async (t) => {
  const f = await fixture(t, true); await f.render({ body: "Restored under StrictMode" });
  assert.equal(f.controller.sent.length, 0);
  await f.change("Restored under StrictMode!"); await f.emit("alex");
  await f.render({ permitted: false, pending: true, body: "" });
  assert.equal(f.status().textContent, ""); assert.equal(f.input().readOnly, true);
  await f.unmount(); await f.tick(30_000); assert.deepEqual(f.controller.sent.map(([, active]) => active), [true, false]);
});

test("reduced motion uses static decorative dots and the status reserves the same 24-pixel row", () => {
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.typing-dots\s*>\s*span\s*\{\s*animation:\s*none/);
  const component = readFileSync(new URL("../src/components/messaging/typing-indicator.tsx", import.meta.url), "utf8");
  assert.match(component, /h-6 min-h-6 shrink-0/);
});
