import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import { STORE_UNMOUNT_DELAY } from "nanostores";
import type { ServerToClientEvents } from "../shared/realtime";
import type { RoomTypingChanged, RoomTypingInput } from "../shared/realtime/room-typing-events";
import type { RoomSubscriptionInput } from "../shared/realtime/room-events";
import type { RoomOccupancyVisibility, RoomParticipantsInput } from "../shared/realtime/room-occupancy-events";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import type { RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Fictional typing study room", description: "Approved room", subject: "Maths", educationLevel: "GCSE", rules: "Be kind", visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 50, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const item = { id: "22222222-2222-4222-8222-222222222222", body: "An authorised explanation", displayName: "Approved participant", createdAt: "2026-12-18T10:00:00Z", isOwnMessage: false };
const userId = "fictional-typing-viewer", sessionId = "fictional-typing-session";
const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
let authFetch: () => Promise<Response>;

function trackNativeWork(t: TestContext) {
  const digest = crypto.subtle.digest.bind(crypto.subtle), pending = new Set<Promise<ArrayBuffer>>();
  t.mock.method(crypto.subtle, "digest", (...args: Parameters<SubtleCrypto["digest"]>) => {
    const work = digest(...args); pending.add(work); void work.then(() => pending.delete(work), () => pending.delete(work)); return work;
  });
  const turns = async () => { for (let count = 0; count < 35; count++) await Promise.resolve(); await new Promise<void>(resolve => setImmediate(resolve)); };
  return async () => { await turns(); while (pending.size) { await Promise.allSettled([...pending]); await turns(); } };
}

class Clock {
  now = Date.now(); serial = 0;
  readonly timers = new Map<ReturnType<typeof setTimeout>, { at: number; run(): void }>();
  constructor(private readonly flush: () => Promise<void>) {}
  install(t: TestContext) {
    t.mock.method(Date, "now", () => this.now);
    t.mock.method(globalThis, "setTimeout", ((run: () => void, delay = 0) => {
      const handle = { id: ++this.serial, ref() { return this; }, unref() { return this; } } as unknown as ReturnType<typeof setTimeout>;
      this.timers.set(handle, { at: this.now + Number(delay), run }); return handle;
    }) as typeof setTimeout);
    t.mock.method(globalThis, "clearTimeout", (handle: ReturnType<typeof setTimeout> | undefined) => { if (handle !== undefined) this.timers.delete(handle); });
  }
  async advance(milliseconds: number) {
    const until = this.now + milliseconds;
    for (let count = 0; count < 500; count++) {
      const first = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) { this.now = until; await act(this.flush); return; }
      this.now = first[1].at; this.timers.delete(first[0]); await act(async () => { first[1].run(); await this.flush(); });
    }
    throw new Error("Typing must not create an unbounded timer loop.");
  }
}

class Realtime implements RealtimeReactController<ServerToClientEvents> {
  private state = connectionState("connected", { connectedAt: 1 });
  private readonly listeners = new Set<() => void>();
  readonly events = new Map<string, Set<(value: unknown) => void>>();
  readonly active = new Set<string>(); readonly publications: { input: RoomTypingInput; active: boolean }[] = [];
  readonly people: RoomParticipantsInput[] = []; desired: RoomSubscriptionInput | null = null; revision = 0; canPublish = true; maximumSubscriptions = 0;
  start() {} stop() {} setAuthentication() {} reconnect() {} suspendForSignOut() {} async recoverAfterSignOutFailure() {}
  getSnapshot = () => this.state; getServerSnapshot = () => this.state; getScope = () => 1;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }; subscribeScope = () => () => undefined;
  subscribeEvent<Event extends keyof ServerToClientEvents & string>(event: Event, listener: (...args: Parameters<ServerToClientEvents[Event]>) => void) {
    const callback = (value: unknown) => listener(...[value] as Parameters<ServerToClientEvents[Event]>), values = this.events.get(event) ?? new Set();
    values.add(callback); this.events.set(event, values); return () => { values.delete(callback); };
  }
  async subscribeRoom(value: RoomSubscriptionInput) { this.desired = value; this.active.add(value.subscriptionId); this.maximumSubscriptions = Math.max(this.maximumSubscriptions, this.active.size); return { ok: true as const, ...value }; }
  unsubscribeRoom(value: RoomSubscriptionInput) { this.active.delete(value.subscriptionId); return true; }
  publishRoomTyping(input: RoomTypingInput, active: boolean) { this.publications.push({ input, active }); return this.state.isConnected; }
  publishRoomVisibility(value: RoomOccupancyVisibility) {
    if (value.visible) queueMicrotask(() => {
      this.emit("chat:room:occupancy", { version: 1, roomId: value.roomId, subscriptionId: value.subscriptionId, revision: "1", onlineCount: 2, sharing: true, validUntil: Date.now() + 45_000 });
      this.typing({ displayNames: [] });
    });
    return true;
  }
  async syncRoomVisibility(value: RoomOccupancyVisibility) { this.publishRoomVisibility(value); return { ok: true as const, ...value }; }
  async getRoomParticipants(value: RoomParticipantsInput) { this.people.push(value); return { ok: true as const, roomId: value.roomId, subscriptionId: value.subscriptionId, revision: value.revision, onlineCount: 2, participants: [{ participantId: "approved_participant_one", displayName: "Sarah", roomRole: "owner" as const, isSelf: false }, { participantId: "approved_participant_two", displayName: "James", roomRole: "member" as const, isSelf: false }], nextCursor: null, validUntil: Date.now() + 45_000 }; }
  emit(event: string, value: unknown) { for (const listener of this.events.get(event) ?? []) listener(value); }
  typing(extra: Partial<RoomTypingChanged> = {}) {
    assert(this.desired); const value: RoomTypingChanged = { version: 1, ...this.desired, revision: String(++this.revision), displayNames: ["Sarah"], additionalCount: 0, canPublish: this.canPublish, validUntil: Date.now() + 8_000, ...extra };
    this.emit("chat:room:typing-changed", value); return value;
  }
  disconnect() { this.state = connectionState("reconnecting"); for (const listener of this.listeners) listener(); }
  reconnectNow() { this.state = connectionState("connected", { connectedAt: 2 }); for (const listener of this.listeners) listener(); }
}

async function fixture(t: TestContext) {
  const flush = trackNativeWork(t), dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/typing/chat", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Document: dom.window.Document, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(dom.window, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query.includes("1280"), media: query, addEventListener() {}, removeEventListener() {} }) });
  const clock = new Clock(flush); clock.install(t);
  const authData = { user: { id: userId, name: "Fictional adult", email: "fictional@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fictional-typing-session", expiresAt: new Date(clock.now + 3_600_000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  let currentRoom = room, reads = 0, unmounted = false;
  const sends: { body: string; clientMessageId: string }[] = [];
  let send: () => Promise<Response> = async () => Response.json({ ok: true, result: { message: { ...item, id: crypto.randomUUID(), body: sends.at(-1)!.body, isOwnMessage: true }, idempotent: false } });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    if (String(input).includes("get-session")) return authFetch();
    if (String(input).endsWith("/unread")) return Response.json({ ok: true, unread: { roomId: room.id, count: "0", firstUnreadMessageId: null, firstUnreadCursor: null, readToken: null } });
    if (String(input).endsWith("/reconcile")) {
      reads++; const query = JSON.parse(String(options?.body)) as { ids: string[] };
      const page: RoomMessagePage = { room: currentRoom, items: [item], direction: "initial", olderCursor: null, newerCursor: "opaque-current", rangeBeforeCursor: "opaque-before", rangeAfterCursor: "opaque-current", hasMoreNewer: false, visibilityKey: "authorised-view" };
      return Response.json({ ok: true, result: { page, allowedIds: query.ids, reset: false } });
    }
    assert.equal(options?.method, "POST", "Typing never creates a new HTTP endpoint or request.");
    assert(String(input).endsWith("/messages")); sends.push(JSON.parse(String(options?.body))); return send();
  });
  const { authClient } = await import("../src/lib/auth-client"), atom = authClient.$store.atoms.session;
  atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const realtime = new Realtime(), { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace"), { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const unmount = async () => {
    if (!unmounted) {
      unmounted = true; await act(async () => { root.unmount(); await flush(); });
      // Better Auth's Nano Stores deliberately defer their own disposal. Run
      // that library-owned deadline on the controlled clock, without sleeping
      // or mistaking its pending callbacks for retained typing resources.
      await clock.advance(STORE_UNMOUNT_DELAY);
    }
  };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => { root.render(createElement(StrictMode, null, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: authData.session.expiresAt.getTime() } }, createElement(RoomChatWorkspace, { roomId: room.id, shell: { context: "original-opaque-context", departure: null }, scope, query: { tab: "my-rooms" } })))); await flush(); });
  await act(flush); await clock.advance(100);
  assert(dom.window.document.querySelector("textarea"), "The real workspace must finish its native session digest verification.");
  assert(realtime.desired);
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  const type = async (text: string, inputType = "insertText") => act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text); editor().dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, inputType })); await flush(); });
  const key = async (key: string, extra: KeyboardEventInit = {}) => act(async () => { editor().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })); await flush(); });
  const click = async (label: string) => act(async () => { const button = [...dom.window.document.querySelectorAll("button")].find(item => item.textContent === label || item.getAttribute("aria-label") === label); assert(button, `Missing ${label}`); button.click(); await flush(); });
  const indicator = () => dom.window.document.querySelector<HTMLElement>('[role="status"][aria-label="Room typing activity"]')!;
  return { dom, clock, realtime, sends, flush, editor, type, key, click, indicator, unmount, get reads() { return reads; }, send(value: typeof send) { send = value; }, readonlyRoom() { currentRoom = { ...room, canSend: false, readOnlyMessage: "Only the owner can post." }; }, async switchAccount() { await act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "replacement-account" } } }); await flush(); }); } };
}

test("real workspace publishes genuine paste/text changes but not focus, navigation keys, modifiers or whitespace", async t => {
  const f = await fixture(t), editor = f.editor();
  await act(async () => { editor.focus(); editor.click(); await f.flush(); });
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Shift", "Control", "Alt"]) await f.key(key);
  await f.type("   "); assert.equal(f.realtime.publications.length, 0);
  await f.type("A pasted explanation", "insertFromPaste"); assert.deepEqual(f.realtime.publications.map(x => x.active), [true]);
  await f.type("A pasted explanation"); assert.equal(f.realtime.publications.length, 1);
  await f.type(""); assert.deepEqual(f.realtime.publications.map(x => x.active), [true, false]);
  assert.equal(f.editor(), editor); assert.equal(f.realtime.maximumSubscriptions, 1);
  assert.deepEqual(Object.keys(f.realtime.publications[0].input), ["version", "roomId", "subscriptionId"]);
});

test("IME edits publish without sending composition Enter; a failed send stops typing and retains its exact draft", async t => {
  const f = await fixture(t), editor = f.editor();
  await act(async () => { editor.dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true })); await f.flush(); });
  assert.equal(f.realtime.publications.length, 0);
  await f.type("数学の質問", "insertCompositionText"); await f.key("Enter", { isComposing: true, keyCode: 229 });
  assert.equal(f.sends.length, 0); assert.deepEqual(f.realtime.publications.map(x => x.active), [true]);
  await act(async () => { editor.dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true })); await f.flush(); });
  f.send(async () => Response.json({ ok: false, error: { code: "UNAVAILABLE", message: "Temporarily unavailable" } }, { status: 503 }));
  await f.key("Enter"); assert.equal(f.sends.length, 1); assert.equal(f.sends[0].body, "数学の質問");
  assert.deepEqual(f.realtime.publications.map(x => x.active), [true, false]); assert.equal(f.editor().value, "数学の質問");
  await f.clock.advance(3_000); assert.equal(f.realtime.publications.length, 2, "Send failure must not automatically resume publication.");
  await f.type("数学の質問です"); assert.equal(f.realtime.publications.at(-1)?.active, true);
});

test("restoring rejected text never publishes typing until the next genuine replacement edit", async t => {
  const f = await fixture(t); let release!: (value: Response) => void;
  f.send(() => new Promise(resolve => { release = resolve; }));
  await f.type("Keep the original rejected explanation"); await f.click("Send message");
  await f.type("A newer independent draft");
  await act(async () => { release(Response.json({ ok: false, error: { code: "INVALID_INPUT", message: "Review this message" } }, { status: 400 })); await f.flush(); });
  assert.equal(f.editor().value, "A newer independent draft");
  await f.type(""); const published = f.realtime.publications.length;
  await f.click("Restore text"); assert.equal(f.editor().value, "Keep the original rejected explanation");
  assert.equal(f.realtime.publications.length, published); await f.clock.advance(1_000); assert.equal(f.realtime.publications.length, published);
  await f.type("The restored explanation, edited", "insertReplacementText"); assert.equal(f.realtime.publications.at(-1)?.active, true);
  assert.equal(f.realtime.publications.length, published + 1); assert.equal(f.sends.length, 1);
});

test("a composition-end-only content edit is accepted once without a synthetic keystroke or duplicate completion", async t => {
  const f = await fixture(t), editor = f.editor();
  await act(async () => {
    editor.dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    Object.getOwnPropertyDescriptor(f.dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "国際入力");
    editor.dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true }));
    await f.flush();
  });
  assert.equal(f.editor().value, "国際入力"); assert.deepEqual(f.realtime.publications.map(x => x.active), [true]);
  await act(async () => { editor.dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true })); await f.flush(); });
  assert.equal(f.realtime.publications.length, 1); assert.equal(f.sends.length, 0);
});

test("incoming summaries preserve editor, selection, focus, history position and request ownership", async t => {
  const f = await fixture(t); await f.type("Keep this draft"); const editor = f.editor(), reads = f.reads, pages = f.realtime.people.length;
  editor.focus(); editor.setSelectionRange(3, 7); const history = f.dom.window.document.querySelector<HTMLElement>('[aria-label="Room message history"]')!; history.scrollTop = 91;
  await act(async () => { f.realtime.typing({ displayNames: ["Sarah", "James"], additionalCount: 8 }); await f.flush(); });
  assert(f.indicator().textContent?.includes("Sarah, James and 8 others are typing…"));
  assert.equal(f.editor(), editor); assert.equal(editor.value, "Keep this draft"); assert.equal(editor.selectionStart, 3); assert.equal(editor.selectionEnd, 7);
  assert.equal(f.dom.window.document.activeElement, editor); assert.equal(history.scrollTop, 91); assert.equal(f.reads, reads); assert.equal(f.realtime.people.length, pages); assert.equal(f.realtime.maximumSubscriptions, 1);
  assert.equal(f.indicator().getAttribute("aria-live"), "polite"); assert.equal(f.indicator().querySelector(".typing-dots")?.getAttribute("aria-hidden"), "true");
  assert.equal(f.indicator().querySelectorAll(".typing-dots > span").length, 3);
  await f.clock.advance(250); const announced = f.indicator().querySelector(".sr-only")!.textContent;
  assert.equal(announced, "Sarah, James and 8 others are typing…");
  await act(async () => { f.realtime.typing({ displayNames: ["Sarah", "James"], additionalCount: 8 }); await f.flush(); });
  assert.equal(f.indicator().querySelector(".sr-only")!.textContent, announced); assert.equal(f.reads, reads);
});

test("own disabled consent stops publication while authorised incoming labels and message sending remain available", async t => {
  const f = await fixture(t); await f.type("Eligible to send independently");
  await act(async () => { f.realtime.canPublish = false; f.realtime.typing({ displayNames: ["Claire"] }); await f.flush(); });
  assert.deepEqual(f.realtime.publications.map(x => x.active), [true, false]); assert(f.indicator().textContent?.includes("Claire is typing…"));
  await f.type("Still allowed to send"); assert.equal(f.realtime.publications.length, 2);
  await f.click("Send message"); assert.equal(f.sends.length, 1); assert.equal(f.sends[0].body, "Still allowed to send"); assert.equal(f.realtime.publications.length, 2);
});

test("hidden tab clears activity immediately and reconnect never republishes the retained draft", async t => {
  const f = await fixture(t); await f.type("Retained across visibility");
  await act(async () => { f.realtime.typing(); Object.defineProperty(f.dom.window.document, "visibilityState", { configurable: true, value: "hidden" }); f.dom.window.document.dispatchEvent(new f.dom.window.Event("visibilitychange")); await f.flush(); });
  assert.equal(f.indicator().textContent, ""); assert.deepEqual(f.realtime.publications.map(x => x.active), [true, false]);
  await act(async () => { Object.defineProperty(f.dom.window.document, "visibilityState", { configurable: true, value: "visible" }); f.dom.window.document.dispatchEvent(new f.dom.window.Event("visibilitychange")); f.dom.window.dispatchEvent(new f.dom.window.Event("focus")); await f.flush(); });
  await f.clock.advance(100); assert.equal(f.editor().value, "Retained across visibility"); assert.equal(f.realtime.publications.length, 2);
  await act(async () => { f.realtime.disconnect(); await f.flush(); f.realtime.reconnectNow(); await f.flush(); });
  await f.clock.advance(100); assert.equal(f.editor().value, "Retained across visibility"); assert.equal(f.realtime.publications.length, 2);
  await f.type("Fresh genuine edit after reconnect"); assert.equal(f.realtime.publications.at(-1)?.active, true);
});

test("posting loss retains a read-only draft and removes own activity without hiding authorised incoming typing", async t => {
  const f = await fixture(t); await f.type("Retain my restricted draft");
  f.readonlyRoom();
  await act(async () => { f.realtime.emit("chat:room:access-changed", { version: 1, ...f.realtime.desired! }); await f.flush(); });
  await f.clock.advance(100);
  assert.equal(f.editor().value, "Retain my restricted draft"); assert.equal(f.editor().readOnly, true);
  assert.deepEqual(f.realtime.publications.map(x => x.active), [true, false]);
  await act(async () => { f.realtime.typing({ canPublish: false }); await f.flush(); });
  assert(f.indicator().textContent?.includes("Sarah is typing…"));
});

test("account invalidation rejects late old typing and final unmount leaves no typing timer or listener", async t => {
  const f = await fixture(t); await f.type("Protected draft");
  await act(async () => { f.realtime.typing(); await f.flush(); }); await f.clock.advance(250);
  await f.switchAccount();
  await act(async () => { f.realtime.typing({ revision: "999" }); await f.flush(); });
  assert.equal(f.indicator(), null); assert(!f.dom.serialize().includes("Protected draft")); assert(!f.dom.serialize().includes("Sarah is typing"));
  assert.equal(f.realtime.active.size, 0); await f.unmount();
  assert.equal(f.clock.timers.size, 0); assert.equal([...f.realtime.events.values()].reduce((n, listeners) => n + listeners.size, 0), 0);
});
