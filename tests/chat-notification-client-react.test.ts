import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import { STORE_UNMOUNT_DELAY } from "nanostores";
import type { ServerToClientEvents } from "../shared/realtime";
import type { GroupNotificationPreferences } from "../shared/chat-room-notification-preferences";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation";
import { isRoomNotificationEvent, type RoomNotificationEvent } from "../shared/realtime/room-notification-events";
import type { SafeguardingAlertSummary } from "../shared/chat-safeguarding-alerts";

const alertSummary: SafeguardingAlertSummary = { outstanding: "35", urgent: "0", unassigned: "10", urgentUnassigned: "0", highUnassigned: "0", longRunning: "0", attention: "0", reminderStatus: "enabled", nextReminderAt: null, asOf: "2026-12-20T12:00:00Z", change: "a".repeat(32) };

const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
const noop = () => undefined;
function notificationEvent(values: Partial<Omit<RoomNotificationEvent, "issuedAt" | "expiresAt" | "authorityExpiresAt">> = {}): RoomNotificationEvent {
  const issuedAt = Date.now();
  const event: RoomNotificationEvent = { version: 1, roomId: "11111111-1111-4111-8111-111111111111", messageId: "22222222-2222-4222-8222-222222222222", sequence: "1", roomName: null, sound: false, ...values, issuedAt, expiresAt: issuedAt + 6000, authorityExpiresAt: issuedAt + 30000 };
  assert(isRoomNotificationEvent(event), "The React fixture must deliver the same strictly valid timestamp contract as the production publisher.");
  return event;
}
async function fixture(t: TestContext, strict = false, conversation?: { roomId: string; latest: boolean }, delayOwnership = false, administrator = false) {
  const dom = new JSDOM("<html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/account", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  let focused = true;
  Object.defineProperty(dom.window.document, "hasFocus", { configurable: true, value: () => focused });
  let now = Date.now(), serial = 0;
  const timers = new Map<number, { at: number; callback(): void }>();
  t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms = 0) => { const id = ++serial; timers.set(id, { at: now + ms, callback }); return id; }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout);
  const channels = new Set<{ name: string }>();
  class Channel {
    private listeners = new Set<(event: { data: unknown }) => void>();
    constructor(readonly name: string) { channels.add(this); }
    addEventListener(_name: string, listener: (event: { data: unknown }) => void) { this.listeners.add(listener); }
    removeEventListener(_name: string, listener: (event: { data: unknown }) => void) { this.listeners.delete(listener); }
    postMessage() {} close() { channels.delete(this); this.listeners.clear(); }
    deliver(data: unknown) { for (const listener of this.listeners) listener({ data }); }
  }
  previous.set("BroadcastChannel", Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel"));
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, writable: true, value: Channel });
  let grant: (() => void) | null = null, deferredOwnership = delayOwnership;
  Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: { request: async (_name: string, _options: object, callback: (lock: object) => Promise<void>) => {
    if (deferredOwnership) await new Promise<void>(resolve => { grant = resolve; });
    return callback({});
  } } });
  const userId = "fictional-notification-reader", sessionId = "fictional-notification-session";
  const data = { user: { id: userId, role: administrator ? "admin" : "student", name: "Reader", email: "notifications@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fictional", expiresAt: new Date(now + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  if (administrator) { t.mock.method(performance, "now", () => now); t.mock.method(Date, "now", () => now); }
  let summaryResponse = async () => Response.json({ ok: true, summary: alertSummary });
  let stored: GroupNotificationPreferences = { enabled: true, sound: false, content: "generic", revision: "0", serverNow: new Date(now).toISOString() };
  const requests: { path: string; method: string; signal: AbortSignal | null | undefined; body?: unknown }[] = [];
  let fetchResponse = async (init?: RequestInit) => { if (init?.method === "PATCH") { const body = JSON.parse(String(init.body)); stored = { ...stored, ...body, revision: String(BigInt(stored.revision) + BigInt(1)) }; } return Response.json({ ok: true, preferences: stored }); };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => { const path = String(input); if (path.includes("get-session")) return Response.json(data); requests.push({ path, method: init?.method ?? "GET", signal: init?.signal, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) }); return path.includes("/moderation/safeguarding") ? summaryResponse() : fetchResponse(init); });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session; atom.set({ ...atom.get(), data, error: null, isPending: false, isRefetching: false });
  const { GroupNotificationsProvider, GroupNotificationViewport, useActiveNotificationRoom } = await import("../src/components/chat-notifications/notification-provider");
  const { GroupNotificationSettings } = await import("../src/components/chat-notifications/notification-settings");
  const listeners = new Set<() => void>(), events = new Map<string, Set<(event: unknown) => void>>();
  const state = connectionState("connected", { connectedAt: now });
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => state, getServerSnapshot: () => state, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getScope: () => 0, subscribeScope: () => noop, subscribeEvent: (name, listener) => { const list = events.get(name) ?? new Set(); events.set(name, list); const callback = listener as (event: unknown) => void; list.add(callback); return () => { list.delete(callback); }; } };
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!), container = dom.window.document.getElementById("root")!;
  const { useSafeguardingAlerts } = await import("../src/components/chat-notifications/safeguarding-alerts");
  function SummaryProbe() { const state = useSafeguardingAlerts(); return createElement("output", { "data-safeguarding-summary": true }, state.summary?.outstanding ?? state.access); }
  function ActiveConversation() { useActiveNotificationRoom(conversation!.roomId, true, conversation!.latest); return null; }
  const tree = createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: now + 3600000 } }, createElement(GroupNotificationsProvider, null, createElement(GroupNotificationViewport), administrator ? createElement(SummaryProbe) : null, administrator ? createElement(SummaryProbe) : null, createElement(GroupNotificationSettings, { accountUserId: userId, accountSessionId: sessionId }), createElement("textarea", { "aria-label": "Unrelated draft" }), conversation ? createElement(ActiveConversation) : null));
  await act(async () => { root.render(strict ? createElement(StrictMode, null, tree) : tree); await flush(); });
  const tick = async (ms: number) => { await act(async () => { const end = now + ms; for (;;) { const next = [...timers].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; timers.delete(next[0]); now = next[1].at; next[1].callback(); await flush(); } now = end; await flush(); }); };
  await tick(100);
  let unmounted = false; const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  const button = (text: string) => [...container.querySelectorAll("button")].find(button => button.textContent === text)!;
  const checkbox = (text: string) => [...container.querySelectorAll("label")].find(label => label.textContent === text)!.querySelector<HTMLInputElement>("input")!;
  const click = async (element: HTMLElement) => { await act(async () => { element.click(); await flush(); }); };
  const emit = async (name: string, value: unknown) => { if (name === "chat:notification") assert(isRoomNotificationEvent(value), "Do not silently treat malformed fixture events as an eligibility or audio failure."); await act(async () => { for (const listener of events.get(name) ?? []) listener(value); await flush(); }); };
  return { container, button, checkbox, click, emit, tick, requests, timers, events, channels, listeners, unmount, stored: () => stored, summaryResponse: (callback: typeof summaryResponse) => { summaryResponse = callback; }, response: (callback: typeof fetchResponse) => { fetchResponse = callback; }, atom,
    grantOwnership: async () => { await act(async () => { deferredOwnership = false; grant?.(); grant = null; await flush(); }); },
    peerClaim: async (event: { roomId: string; messageId: string }) => { await act(async () => { for (const channel of channels) if (channel.name.startsWith("tutorseekers:group-notifications:")) (channel as Channel).deliver({ version: 1, type: "seen", ids: [`${event.roomId}:${event.messageId}`] }); await flush(); }); },
    foreground: async (value: boolean) => { await act(async () => { focused = value; Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" }); window.dispatchEvent(new Event(value ? "focus" : "blur")); document.dispatchEvent(new Event("visibilitychange")); await flush(); }); },
    accountSwitch: async () => { await act(async () => { atom.set({ ...atom.get(), data: { ...data, user: { ...data.user, id: "another-fictional-account" }, session: { ...data.session, id: "another-fictional-session", userId: "another-fictional-account" } }, error: null, isPending: false, isRefetching: false }); await flush(); }); },
    authError: async (status: number) => { await act(async () => { atom.set({ ...atom.get(), data: undefined, error: { status, statusText: "Temporary", message: "Temporary" }, isPending: false }); await flush(); }); },
    recover: async () => { await act(async () => { atom.set({ ...atom.get(), data, error: null, isPending: false, isRefetching: false }); await flush(); }); },
  };
}
test("notification fixture expiry bounds use one clock sample even while milliseconds advance", t => {
  let now = 1797680000000, samples = 0;
  t.mock.method(Date, "now", () => { samples++; return now++; });
  const event = notificationEvent(); assert.equal(samples, 1); assert.equal(event.expiresAt - event.issuedAt, 6000); assert.equal(event.authorityExpiresAt - event.issuedAt, 30000); assert(isRoomNotificationEvent(event));
});

test("safeguarding shares the existing notification owner under StrictMode and multiple subscribers", async t => {
  const f = await fixture(t, true, undefined, false, true);
  assert.equal(f.requests.filter(request => request.path.includes("/moderation/safeguarding")).length, 1);
  assert.deepEqual([...f.container.querySelectorAll("[data-safeguarding-summary]")].map(element => element.textContent), ["35", "35"]);
  assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
  f.summaryResponse(async () => Response.json({ ok: true, summary: { ...alertSummary, change: "b".repeat(32) } }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  assert.match(f.container.querySelector('[aria-label="Safeguarding notifications"]')?.textContent ?? "", /Safeguarding investigations have changed/);
  await f.click(f.button("Dismiss safeguarding notification"));
  for (let i = 0; i < 20; i++) await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
  assert.equal(f.requests.filter(request => request.path.includes("/moderation/safeguarding")).length, 3);
  await f.foreground(false); assert(!f.container.textContent?.includes("35"));
  await f.foreground(true); await f.tick(100); assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
  await f.unmount(); assert.equal(f.events.get("chat:moderation-changed")?.size ?? 0, 0);
});

test("administrator summary uncertainty and account replacement fence late protected notifications", async t => {
  const f = await fixture(t, true, undefined, false, true); let resolve!: (value: Response) => void;
  f.summaryResponse(() => new Promise(yes => { resolve = yes; }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  await f.accountSwitch(); assert(!f.container.textContent?.includes("35"));
  resolve(Response.json({ ok: true, summary: { ...alertSummary, outstanding: "999", change: "f".repeat(32) } })); await act(flush);
  assert(!f.container.textContent?.includes("999")); assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
  await f.authError(503); assert(!f.container.textContent?.includes("35"));
});

test("safeguarding session expiry clears counts and focus cannot renew an expired owner", async t => {
  const f = await fixture(t, true, undefined, false, true); assert(f.container.textContent?.includes("35"));
  await f.tick(3600000); assert(!f.container.textContent?.includes("35"));
  await f.foreground(true); await f.tick(100); assert(!f.container.textContent?.includes("35"));
  assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
});

test("R33 actual notification presentation withdraws obsolete urgency before the throttle expires", async t => {
  const f = await fixture(t, true, undefined, false, true);
  f.summaryResponse(async () => Response.json({ ok: true, summary: { ...alertSummary, urgent: "1", change: "b".repeat(32) } }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  assert.match(f.container.querySelector('[aria-label="Safeguarding notifications"]')?.textContent ?? "", /Urgent/);
  f.summaryResponse(async () => Response.json({ ok: true, summary: { ...alertSummary, outstanding: "34", change: "c".repeat(32) } }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(500);
  assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
});

test("combined C: replacing an urgent owner during a scheduled retry clears the old card and timer", async t => {
  const f = await fixture(t, true, undefined, false, true);
  f.summaryResponse(async () => Response.json({ ok: true, summary: { ...alertSummary, urgent: "1", change: "b".repeat(32) } }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  assert.match(f.container.querySelector('[aria-label="Safeguarding notifications"]')?.textContent ?? "", /Urgent/);
  f.summaryResponse(async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } }));
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.tick(100);
  const before = f.requests.filter(request => request.path.includes("/moderation/safeguarding")).length;
  f.summaryResponse(async () => Response.json({ ok: true, summary: { ...alertSummary, outstanding: "2", unassigned: "2", change: "c".repeat(32) } }));
  await f.accountSwitch(); await f.tick(5100);
  assert.equal(f.container.querySelector('[aria-label="Safeguarding notifications"]'), null);
  assert.deepEqual([...f.container.querySelectorAll("[data-safeguarding-summary]")].map(element => element.textContent), ["2", "2"]);
  assert.equal(f.requests.filter(request => request.path.includes("/moderation/safeguarding")).length, before + 1);
});
test("global controls have safe defaults and save independently of unread state", async t => {
  const f = await fixture(t); assert(f.checkbox("Group chat in-app notifications").checked); assert(!f.checkbox("Group chat notification sounds").checked);
  await f.click(f.checkbox("Group chat in-app notifications")); await f.click(f.button("Save group notification preferences")); assert.equal(f.stored().enabled, false); assert.match(f.container.textContent!, /Group notification preferences saved/); assert(f.requests.every(request => request.path.includes("notifications/preferences")));
});
test("temporary save/load failure preserves unsaved notification choices", async t => {
  const f = await fixture(t); await f.click(f.checkbox("Group chat notification sounds")); f.response(async () => Response.json({}, { status: 503 })); await f.click(f.button("Save group notification preferences")); assert(f.checkbox("Group chat notification sounds").checked); assert.match(f.container.textContent!, /unsaved choices are kept/); await f.click(f.button("Refresh preferences")); assert(f.checkbox("Group chat notification sounds").checked);
});
test("a concurrent conflict requires explicit refresh without overwriting the draft", async t => {
  const f = await fixture(t); await f.click(f.checkbox("Group chat notification sounds")); f.response(async () => Response.json({}, { status: 409 })); await f.click(f.button("Save group notification preferences")); assert(f.checkbox("Group chat notification sounds").checked); assert(f.button("Save group notification preferences").disabled); f.response(async () => Response.json({ ok: true, preferences: { enabled: false, sound: false, content: "generic", revision: "2", serverNow: new Date().toISOString() } })); await f.click(f.button("Refresh preferences")); assert(f.checkbox("Group chat notification sounds").checked); assert(!f.button("Save group notification preferences").disabled);
});
test("temporary authentication uncertainty keeps the same form and chat draft mounted", async t => {
  const f = await fixture(t); await f.click(f.checkbox("Group chat notification sounds")); const editor = f.container.querySelector("textarea")!; editor.value = "Keep my unsent draft"; const control = f.checkbox("Group chat notification sounds"); await f.authError(503); assert.equal(f.container.querySelector("textarea"), editor); assert.equal(editor.value, "Keep my unsent draft"); assert.equal(f.checkbox("Group chat notification sounds"), control); assert(control.checked); await f.recover(); await f.tick(100); assert.equal(f.container.querySelector("textarea"), editor); assert(control.checked);
});
test("security reset retires a queued response without restoring old presentation", async t => {
  const f = await fixture(t); const event = notificationEvent({ roomName: "Study room" });
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1); await f.emit("chat:notifications-reset", { version: 1, roomId: event.roomId }); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0); await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
});
test("a failed sign-out conceals then restores the same unsaved preference draft", async t => {
  const f = await fixture(t); const control = f.checkbox("Group chat notification sounds"); await f.click(control);
  await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); });
  assert(f.container.querySelector("fieldset")!.hidden); assert(f.container.querySelector("fieldset")!.hasAttribute("inert")); assert(f.button("Save group notification preferences").disabled);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); });
  assert.equal(f.checkbox("Group chat notification sounds"), control); assert(control.checked); assert(!f.container.querySelector("fieldset")!.hidden); assert(!f.button("Save group notification preferences").disabled);
});
test("own membership resets preserve the clock and accept fresh authorised messages during preference refresh", async t => {
  const f = await fixture(t);
  let resolve!: (response: Response) => void;
  f.response(() => new Promise<Response>(done => { resolve = done; }));
  await f.emit("chat:notifications-reset", { version: 1, roomId: null }); await f.tick(100);
  assert(f.requests.at(-1)?.signal && !f.requests.at(-1)!.signal!.aborted);
  const event = notificationEvent({ messageId: "22222222-2222-4222-8222-222222222223", sequence: "2" });
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1);
  await f.emit("chat:unread-changed", { version: 1, reset: true }); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1);
  await f.emit("chat:notifications-reset", { version: 1, roomId: event.roomId }); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
  assert(f.requests.at(-1)!.signal!.aborted);
  await act(async () => { resolve(Response.json({ ok: true, preferences: { ...f.stored(), enabled: false } })); await flush(); });
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
});
test("account replacement clears old cards and captured late callbacks cannot restore them", async t => {
  const f = await fixture(t), event = notificationEvent({ messageId: "22222222-2222-4222-8222-222222222225", sequence: "5", roomName: "Old account room" });
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1);
  const oldCallbacks = [...f.events.get("chat:notification")!], editor = f.container.querySelector("textarea")!;
  await f.accountSwitch(); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0); assert.notEqual(f.container.querySelector("textarea"), editor);
  await act(async () => { for (const callback of oldCallbacks) callback({ ...event, messageId: "22222222-2222-4222-8222-222222222226", sequence: "6" }); await flush(); });
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0); assert(!f.container.textContent!.includes("Old account room"));
});
test("reading older history in the same authorised room suppresses alerts and preserves draft/read state", async t => {
  const roomId = "11111111-1111-4111-8111-111111111111", f = await fixture(t, false, { roomId, latest: false });
  const editor = f.container.querySelector("textarea")!; editor.value = "Keep this older-history draft"; const before = f.requests.length;
  await f.emit("chat:notification", notificationEvent({ roomId, messageId: "22222222-2222-4222-8222-222222222227", sequence: "7", roomName: "Older history room", sound: true }));
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0); assert.equal(f.container.querySelector("textarea"), editor); assert.equal(editor.value, "Keep this older-history draft"); assert.equal(f.requests.length, before); assert(!f.requests.some(request => /\/unread|\/read/.test(request.path)));
});
function handoffEvent(index = 1) { return notificationEvent({ messageId: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`, sequence: String(index), roomName: "Handoff room" }); }
test("a foreground notification arriving before the actual ownership grant presents immediately after handoff", async t => {
  const f = await fixture(t, false, undefined, true), event = handoffEvent();
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
  await f.tick(249); await f.grantOwnership(); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1);
  await f.emit("chat:notification", event); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1);
});
test("a peer's already processed event cannot present again after ownership handoff", async t => {
  const f = await fixture(t, false, undefined, true), event = handoffEvent();
  await f.emit("chat:notification", event); await f.peerClaim(event); await f.grantOwnership(); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
});
for (const cause of ["hidden", "authority", "expiry", "logout"] as const) test(`${cause} retires a pending foreground handoff without restoring it on a later grant`, async t => {
  const f = await fixture(t, false, undefined, true), event = handoffEvent(); await f.emit("chat:notification", event);
  if (cause === "hidden") await f.foreground(false);
  else if (cause === "authority") await f.emit("chat:notifications-reset", { version: 1, roomId: event.roomId });
  else if (cause === "expiry") await f.tick(1000);
  else await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); });
  await f.grantOwnership(); if (cause === "hidden") await f.foreground(true);
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
});
test("unmount cancels the foreground handoff timer and late grant callbacks", async t => {
  const f = await fixture(t, false, undefined, true); await f.emit("chat:notification", handoffEvent()); await f.unmount(); await f.grantOwnership(); await f.tick(STORE_UNMOUNT_DELAY);
  assert.equal(f.timers.size, 0); assert.equal(f.container.textContent, ""); assert.equal([...f.channels].filter(channel => channel.name.startsWith("tutorseekers:group-notifications:")).length, 0);
});
test("an opted-in notification constructs and starts its audio graph after the browser context is running", async t => {
  const f = await fixture(t); let starts = 0, frequency = 0, initialGain = 0, stoppedAt = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  class BrowserAudioContext {
    state = "running"; currentTime = 1; destination = {};
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createOscillator() { return { frequency: { value: 0 }, connect() {}, disconnect() {}, onended: null as (() => void) | null, start() { starts++; frequency = this.frequency.value; }, stop(at: number) { stoppedAt = at; } }; }
    createGain() { return { gain: { setValueAtTime(value: number) { initialGain = value; }, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
  }
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: BrowserAudioContext });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "AudioContext", previous); else Reflect.deleteProperty(globalThis, "AudioContext"); });
  await act(async () => { window.dispatchEvent(new Event("pointerdown")); await flush(); });
  await f.emit("chat:notification", notificationEvent({ messageId: "22222222-2222-4222-8222-222222222228", sequence: "8", sound: true }));
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1); assert.equal(starts, 1); assert(frequency > 0); assert(initialGain > 0 && initialGain < 0.1); assert(stoppedAt > 1 && stoppedAt <= 2);
  await f.emit("chat:notification", notificationEvent({ roomId: "11111111-1111-4111-8111-111111111112", messageId: "22222222-2222-4222-8222-222222222231", sequence: "11", sound: true }));
  assert.equal(starts, 1, "A second eligible room cannot schedule another sound inside ten seconds.");
});
test("an alert before audio unlock cannot consume the later playable notification's sound allowance", async t => {
  const f = await fixture(t); let starts = 0, contextsCreated = 0, resumes = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  class BrowserAudioContext {
    constructor() { contextsCreated++; }
    state = "running"; currentTime = 1; destination = {};
    async resume() { resumes++; this.state = "running"; }
    async close() { this.state = "closed"; }
    createOscillator() { return { frequency: { value: 0 }, connect() {}, disconnect() {}, onended: null as (() => void) | null, start() { starts++; }, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
  }
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: BrowserAudioContext });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "AudioContext", previous); else Reflect.deleteProperty(globalThis, "AudioContext"); });
  const event = notificationEvent({ messageId: "22222222-2222-4222-8222-222222222229", sequence: "9", sound: true });
  await f.emit("chat:notification", event); assert.equal(starts, 0); assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1, "The first pre-unlock event must actually pass notification eligibility.");
  await act(async () => { window.dispatchEvent(new Event("pointerdown")); await flush(); });
  assert.equal(contextsCreated, 1, "The eligible user gesture must create the notification AudioContext."); assert.equal(resumes, 1); assert.equal(document.visibilityState, "visible"); assert(document.hasFocus());
  await f.emit("chat:notification", { ...event, roomId: "11111111-1111-4111-8111-111111111112", messageId: "22222222-2222-4222-8222-222222222230", sequence: "10" });
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 2, "The post-unlock event must actually pass current notification eligibility.");
  assert.equal(starts, 1);
});
for (const failure of ["createGain", "start"] as const) test(`optional audio ${failure} failure releases every partially created graph node`, async t => {
  const f = await fixture(t), nodes = new Set<string>(); let disconnects = 0, attempts = 0;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  class FailingAudioContext {
    state = "running"; currentTime = 1; destination = {};
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createOscillator() { attempts++; nodes.add("oscillator"); return { frequency: { value: 0 }, connect() {}, disconnect() { disconnects++; nodes.delete("oscillator"); }, onended: null as (() => void) | null, start() { if (failure === "start") throw new DOMException("Device unavailable", "InvalidStateError"); }, stop() { if (failure === "createGain") throw new DOMException("Not started", "InvalidStateError"); } }; }
    createGain() { if (failure === "createGain") throw new DOMException("Device unavailable", "InvalidStateError"); nodes.add("gain"); return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() { disconnects++; nodes.delete("gain"); } }; }
  }
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: FailingAudioContext });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "AudioContext", previous); else Reflect.deleteProperty(globalThis, "AudioContext"); });
  await act(async () => { window.dispatchEvent(new Event("pointerdown")); await flush(); });
  const event = notificationEvent({ messageId: "22222222-2222-4222-8222-222222222232", sequence: "12", sound: true });
  await f.emit("chat:notification", event);
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 1); assert.equal(attempts, 1); assert.equal(nodes.size, 0); assert.equal(disconnects, failure === "createGain" ? 1 : 2);
  await f.emit("chat:notification", { ...event, roomId: "11111111-1111-4111-8111-111111111112", messageId: "22222222-2222-4222-8222-222222222233", sequence: "13" });
  assert.equal(attempts, 1, "A failed device cannot create unbounded graph retries within the shared ten-second budget."); assert.equal(nodes.size, 0);
});
test("StrictMode and logout/unmount release all timers, channels and event subscriptions", async t => {
  const f = await fixture(t, true);
  assert.equal(f.events.get("chat:notification")?.size, 1);
  assert.equal([...f.channels].filter(channel => channel.name.startsWith("tutorseekers:group-notifications:")).length, 1, JSON.stringify([...f.channels].map(channel => channel.name)));
  await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); });
  assert.equal(f.container.querySelectorAll("[data-group-notification]").length, 0);
  await f.unmount(); await f.tick(STORE_UNMOUNT_DELAY);
  assert.equal(f.timers.size, 0, JSON.stringify([...f.timers.values()].map(timer => ({ at: timer.at, callback: String(timer.callback).slice(0, 200) }))));
  assert.equal([...f.channels].filter(channel => channel.name.startsWith("tutorseekers:group-notifications:")).length, 0);
  assert.equal(f.listeners.size, 0);
  assert([...f.events.values()].every(list => list.size === 0));
});
