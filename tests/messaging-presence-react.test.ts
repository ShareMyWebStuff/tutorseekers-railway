import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import { createPresenceClientController } from "../src/lib/presence/client/controller.js";
import type { PresencePublication } from "../src/lib/realtime/client.js";
import type { RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import { ManualClock } from "./realtime-client-helpers.js";
import type { MessagingConversationSummary } from "../shared/messaging.js";

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/account" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  const { PresenceControllerProvider } = await import("../src/components/presence/presence-provider.js");
  const { PresenceIndicator } = await import("../src/components/presence/presence-indicator.js");
  const { PrivacySettings } = await import("../src/components/presence/privacy-settings.js");
  const { RealtimeControllerProvider } = await import("../src/components/realtime/realtime-bindings.js");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const clock = new ManualClock(); const sent: PresencePublication[] = [];
  const controller = createPresenceClientController({ userId: "me", sessionId: "fictional-session" }, (value) => { sent.push(value); return true; }, { clock });
  controller.start(); controller.connect(true); controller.visibility(true);
  const connected = connectionState("connected");
  const realtime: RealtimeReactController<ServerToClientEvents> = { start() {}, stop() {}, setAuthentication() {}, getSnapshot: () => connected, getServerSnapshot: () => connected, subscribe: () => () => undefined, getScope: () => 1, subscribeScope: () => () => undefined, subscribeEvent: () => () => undefined, reconnect() {}, suspendForSignOut() {}, recoverAfterSignOutFailure: async () => undefined };
  const render = async (content: ReactNode) => { await act(async () => root.render(createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId: "me", sessionId: "fictional-session", expiresAt: Date.now() + 3_600_000 } }, createElement(PresenceControllerProvider, { controller }, content)))); };
  t.after(async () => { await act(async () => root.unmount()); controller.dispose(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return { dom, controller, clock, sent, render, PrivacySettings, PresenceIndicator,
    checkbox: () => dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!,
    privacy: () => render(createElement(PrivacySettings, { accountUserId: "me" })),
    click: async (node: HTMLElement) => { await act(async () => node.click()); },
  };
}

test("account Privacy has an accessible default-off saved state and one authoritative GET", async (t) => {
  const f = await fixture(t); let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({ eligible: true, shareOnlinePresence: false, version: "0" }); });
  await f.privacy(); assert.equal(calls, 1); assert.equal(f.checkbox().checked, false); assert.equal(f.checkbox().disabled, false);
  assert.match(f.dom.window.document.querySelector("h2")!.textContent!, /Privacy/);
  assert.match(f.checkbox().closest("label")!.textContent!, /Show when I’m online/);
  assert(f.checkbox().getAttribute("aria-describedby")?.includes("presence-privacy-help"));
  assert.match(f.dom.window.document.body.textContent!, /Presence sharing is disabled/);
});

test("room presence consent previews the approved label and changes only its own saved flag", async t => {
  const f = await fixture(t);
  let saved = { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: false, version: "2" };
  const writes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-Account-Privacy-Version"), "4");
    if (init.method === "PATCH") { const input = JSON.parse(String(init.body)); writes.push(input); saved = { ...saved, ...input, version: "3" }; }
    return Response.json(saved);
  });
  await f.render(createElement(f.PrivacySettings, { accountUserId: "me", accountDisplayName: "  E\u0301lodie   Tutor  " }));
  const controls = [...f.dom.window.document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(controls.length, 4); assert.equal(controls[2].checked, false); assert.equal(controls[2].disabled, false);
  assert.equal(controls[3].checked, false); assert.equal(controls[3].disabled, true, "Legacy room visibility consent must not enable the new typing disclosure.");
  assert.match(controls[2].closest("label")!.textContent!, /Show when I’m online in chat rooms/);
  assert.equal(controls[2].getAttribute("aria-describedby"), "room-presence-help room-presence-name room-presence-state");
  assert.match(f.dom.window.document.getElementById("room-presence-name")!.textContent!, /chat display name “Élodie Tutor” and room role/);
  assert(f.dom.window.document.getElementById("privacy-settings"));
  await f.click(controls[2]);
  assert.deepEqual(writes, [{ shareRoomPresence: true, version: "2" }]);
  assert.equal(controls[0].checked, true); assert.equal(controls[1].checked, true); assert.equal(controls[2].checked, true);
  assert.match(f.dom.window.document.body.textContent!, /Room presence sharing is enabled/);
});

test("room typing requires its own explicit opt-in and preserves every independent privacy setting", async t => {
  const f = await fixture(t);
  let saved = { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: false, shareRoomTyping: false, version: "2" };
  const writes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-Account-Privacy-Version"), "4");
    if (init.method === "PATCH") { const input = JSON.parse(String(init.body)); writes.push(input); saved = { ...saved, ...input, version: String(BigInt(saved.version) + BigInt(1)) }; }
    return Response.json(saved);
  });
  await f.privacy();
  const controls = [...f.dom.window.document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const typing = controls[3];
  assert.match(typing.closest("label")!.textContent!, /Show when I’m typing in chat rooms/);
  assert.equal(typing.getAttribute("aria-describedby"), "room-typing-help room-typing-dependency room-typing-state");
  assert.equal(typing.checked, false); assert.equal(typing.disabled, true);
  assert.match(f.dom.window.document.getElementById("room-typing-help")!.textContent!, /message content is never shared until you send it/);
  await f.click(typing); assert.equal(writes.length, 0);
  await f.click(controls[2]);
  assert.equal(typing.checked, false); assert.equal(typing.disabled, false, "Existing room visibility enables a choice, not typing consent itself.");
  await f.click(typing);
  assert.deepEqual(writes, [{ shareRoomPresence: true, version: "2" }, { shareRoomTyping: true, version: "3" }]);
  assert(typing.checked); assert(controls[0].checked && controls[1].checked && controls[2].checked);
  await f.click(typing); assert(!typing.checked); assert(controls[2].checked, "Typing opt-out must leave room presence enabled.");
  await f.click(typing); assert(typing.checked);
  await f.click(controls[2]); assert(!controls[2].checked); assert(typing.checked, "Presence withdrawal preserves the independent saved typing choice but prevents its use.");
  assert.match(f.dom.window.document.getElementById("room-typing-state")!.textContent!, /Room typing is inactive/);
  await f.click(typing); assert(!typing.checked, "A saved typing choice can still be withdrawn while presence is disabled.");
});

test("legacy, unconfirmed and ineligible privacy states never opt into room typing", async t => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ eligible: false, shareOnlinePresence: false, sendReadReceipts: false, shareRoomPresence: false, shareRoomTyping: false, version: "0" }));
  await f.privacy();
  const typing = [...f.dom.window.document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][3];
  assert.equal(typing.checked, false); assert.equal(typing.disabled, true);
  assert.match(f.dom.window.document.getElementById("room-typing-state")!.textContent!, /eligible adult accounts/);
});

test("room consent never previews a contact-bearing account name as a participant label", async t => {
  const f = await fixture(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ eligible: true, shareOnlinePresence: false, sendReadReceipts: false, shareRoomPresence: false, version: "0" }));
  await f.render(createElement(f.PrivacySettings, { accountUserId: "me", accountDisplayName: "private@example.test" }));
  const preview = f.dom.window.document.getElementById("room-presence-name")!.textContent!;
  assert.match(preview, /chat display name “Room member”/); assert(!preview.includes("private@example.test"));
});

test("ineligible accounts get a disabled control with an adult eligibility explanation", async (t) => {
  const f = await fixture(t); let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({ eligible: false, shareOnlinePresence: false, version: "0" }); });
  await f.privacy(); assert(f.checkbox().disabled); assert.equal(f.checkbox().checked, false);
  assert.match(f.dom.window.document.body.textContent!, /only available to eligible adult accounts/);
  await f.click(f.checkbox()); assert.equal(calls, 1);
});

test("saving is confirmed before changing the saved checkbox, and duplicate toggles cannot duplicate PATCH", async (t) => {
  const f = await fixture(t); let finish!: (value: Response) => void; const held = new Promise<Response>((resolve) => { finish = resolve; }); let writes = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => { if (options.method === "PATCH") { writes++; assert.deepEqual(JSON.parse(options.body as string), { shareOnlinePresence: true, version: "0" }); return held; } return Response.json({ eligible: true, shareOnlinePresence: false, version: "0" }); });
  await f.privacy(); await f.click(f.checkbox()); assert(f.checkbox().disabled); assert.equal(f.checkbox().checked, false);
  assert.match(f.dom.window.document.body.textContent!, /Saving privacy setting/);
  await f.click(f.checkbox()); assert.equal(writes, 1);
  await act(async () => finish(Response.json({ eligible: true, shareOnlinePresence: true, version: "1" })));
  assert.equal(f.checkbox().checked, true); assert.equal(f.checkbox().disabled, false); assert.match(f.dom.window.document.body.textContent!, /Privacy setting saved/);
});

test("a409 refreshes authoritative state and requires an explicit new choice instead of retrying an old opt-in", async (t) => {
  const f = await fixture(t); let reads = 0; let writes = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => { if (options.method === "PATCH") { writes++; return new Response(null, { status: 409 }); } reads++; return Response.json({ eligible: true, shareOnlinePresence: reads === 2, version: reads === 2 ? "1" : "0" }); });
  await f.privacy(); await f.click(f.checkbox());
  assert.equal(writes, 1); assert.equal(reads, 2); assert.equal(f.checkbox().checked, true);
  assert.match(f.dom.window.document.querySelector('[role="alert"]')!.textContent!, /changed.*try again/);
  assert.equal(f.dom.window.document.body.textContent!.includes("Privacy setting saved."), false);
});

test("a held old GET cannot re-enable sharing after a newer private opt-out confirmation", async (t) => {
  const f = await fixture(t); let finish!: (value: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => { finish = resolve; }));
  await f.privacy();
  await act(async () => f.controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: false, preferenceVersion: "2" }));
  await act(async () => finish(Response.json({ eligible: true, shareOnlinePresence: true, version: "1" })));
  assert.equal(f.checkbox().checked, false); assert.equal(f.controller.getPreference()?.version, "2");
  assert.equal(f.controller.isSharing(), false);
});

test("network saving errors preserve the last confirmed value and explicit refresh can recover", async (t) => {
  const f = await fixture(t); let fails = true;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => options.method === "PATCH" && fails ? new Response(null, { status: 503 }) : Response.json({ eligible: true, shareOnlinePresence: true, version: "1" }));
  await f.privacy(); assert.equal(f.controller.isSharing(), true); await f.click(f.checkbox());
  assert.equal(f.checkbox().checked, true); assert.equal(f.controller.isSharing(), false);
  assert.match(f.dom.window.document.querySelector('[role="alert"]')!.textContent!, /couldn’t save/);
  fails = false; await f.click(f.dom.window.document.querySelector('[role="alert"] button') as HTMLElement);
  assert.equal(f.controller.isSharing(), true);
});

test("unknown or withdrawn presence renders no misleading Offline dot and does not announce transitions", async (t) => {
  const f = await fixture(t); const id = randomUUID(), subscriptionId = randomUUID();
  await f.render(createElement(f.PresenceIndicator, { conversationId: id, participantId: "tutor", name: "Fictional Tutor", overlay: true }));
  assert.equal(f.dom.window.document.querySelectorAll("[data-presence-status]").length, 0);
  f.controller.watch({}, [id]); await act(async () => f.clock.advance(200));
  const request = f.sent.find((value) => value.event === "presence:subscribe"); assert(request && request.event === "presence:subscribe");
  assert.notEqual(request.payload.subscriptionId, subscriptionId);
  await act(async () => f.controller.receive({ version: 1, subscriptionId: request.payload.subscriptionId, sequence: "1", conversations: [{ conversationId: id, participantIds: ["tutor"] }], participants: [{ participantId: "tutor", status: "online" }] }));
  const indicator = f.dom.window.document.querySelector('[data-presence-status="online"]')!;
  assert.equal(indicator.getAttribute("aria-label"), "Fictional Tutor: Online"); assert.equal(indicator.getAttribute("tabindex"), null); assert.equal(indicator.hasAttribute("aria-live"), false);
  await act(async () => f.controller.receive({ version: 1, subscriptionId: request.payload.subscriptionId, sequence: "2", participantIds: ["tutor"] }));
  assert.equal(f.dom.window.document.querySelectorAll("[data-presence-status]").length, 0);
});

test("presence transitions preserve the same focused editor and caret, ignoring synthetic activity events", async (t) => {
  const f = await fixture(t); const id = randomUUID();
  await f.render(createElement("div", null, createElement(f.PresenceIndicator, { conversationId: id, participantId: "tutor", name: "Fictional Tutor" }), createElement("textarea", { defaultValue: "An authorised fictional working draft", "aria-label": "Fictional reply" })));
  f.controller.watch({}, [id]); await act(async () => f.clock.advance(200));
  const request = f.sent.find((value) => value.event === "presence:subscribe"); assert(request && request.event === "presence:subscribe");
  const editor = f.dom.window.document.querySelector("textarea")!; editor.focus(); editor.setSelectionRange(4, 15);
  await act(async () => f.controller.receive({ version: 1, subscriptionId: request.payload.subscriptionId, sequence: "1", conversations: [{ conversationId: id, participantIds: ["tutor"] }], participants: [{ participantId: "tutor", status: "away" }] }));
  assert.equal(f.dom.window.document.querySelector("textarea"), editor); assert.equal(f.dom.window.document.activeElement, editor); assert.deepEqual([editor.selectionStart, editor.selectionEnd], [4, 15]);
  await act(async () => f.controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" }));
  const count = f.sent.length;
  await act(async () => f.dom.window.document.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "a", bubbles: true })));
  assert.equal(f.sent.length, count);
});

test("expired own authority leaves the saved preference visible but editing disabled until a fresh confirmation", async (t) => {
  const f = await fixture(t); t.mock.method(globalThis, "fetch", async () => Response.json({ eligible: true, shareOnlinePresence: true, version: "1" }));
  await f.privacy(); assert.equal(f.checkbox().checked, true);
  await act(async () => f.clock.advance(120_000)); assert.equal(f.checkbox().checked, true); assert.equal(f.checkbox().disabled, true);
  assert.match(f.dom.window.document.body.textContent!, /confirm availability/);
  await f.click(f.dom.window.document.querySelector("button")!); assert.equal(f.checkbox().disabled, false);
});

test("a late successful preference request cannot restore old account state after synchronous suspension", async (t) => {
  const f = await fixture(t); let finish!: (value: Response) => void;
  t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => { finish = resolve; }));
  await f.privacy(); await act(async () => f.controller.suspend());
  await act(async () => finish(Response.json({ eligible: true, shareOnlinePresence: true, version: "9" })));
  assert.equal(f.controller.getPreference(), null); assert.equal(f.dom.window.document.querySelector('input[type="checkbox"]'), null);
  assert.equal(f.controller.isSharing(), false); assert.equal(f.sent.filter((value) => value.event === "presence:activity").length, 0);
});

test("visible inbox subscriptions stay bounded, prioritise selection and fence queued observer callbacks after filtering", async (t) => {
  const f = await fixture(t);
  const { ConversationList } = await import("../src/components/messaging/conversation-list.js");
  const { useConversationPresence } = await import("../src/hooks/messaging/use-conversation-presence.js");
  const observers: { targets: Set<Element>; callback: IntersectionObserverCallback }[] = [];
  class Observer {
    readonly targets = new Set<Element>();
    constructor(readonly callback: IntersectionObserverCallback) { observers.push(this); }
    observe(node: Element) { this.targets.add(node); }
    unobserve(node: Element) { this.targets.delete(node); }
    disconnect() { this.targets.clear(); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: Observer });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "IntersectionObserver", previous); else Reflect.deleteProperty(globalThis, "IntersectionObserver"); });
  t.mock.method(f.dom.window.HTMLElement.prototype, "getBoundingClientRect", function (this: HTMLElement) { const index = Number(this.dataset.row ?? "0"); return new f.dom.window.DOMRect(0, this.dataset.conversationId ? index * 100 : 0, 400, this.getAttribute("aria-label") === "Conversation list" ? 600 : 100); });
  const make = (): MessagingConversationSummary => ({ id: randomUUID(), subject: "A fictional bounded inbox row", conversationType: "direct", status: "active", participants: [{ userId: "me", name: "You", role: "student", isCurrentUser: true }, { userId: randomUUID(), name: "Fictional Tutor", role: "tutor", isCurrentUser: false }], preview: null, lastMessageAt: null, unreadCount: "0", archived: false });
  let items = Array.from({ length: 300 }, make); const selectedId = items.at(-1)!.id;
  function Inbox() { const onVisiblePresence = useConversationPresence(selectedId); return createElement(ConversationList, { items, selectedId, folder: "all", search: "", onFolder() {}, onSearch() {}, onSelect() {}, onRefresh() {}, loading: false, loadingMore: false, nextCursor: null, onLoadMore() {}, error: null, onVisiblePresence }); }
  await f.render(createElement(Inbox));
  const old = observers[0]; const captured = [...old.targets].slice(0, 60);
  await act(async () => old.callback(captured.map((target) => ({ target, isIntersecting: true })) as IntersectionObserverEntry[], old as unknown as IntersectionObserver));
  await act(async () => f.clock.advance(200));
  let commands = f.sent.filter((value) => value.event === "presence:subscribe");
  assert.equal(commands.length, 1); assert.equal(commands[0].payload.conversationIds.length, 50); assert.equal(commands[0].payload.conversationIds[0], selectedId);
  const replacement = Array.from({ length: 3 }, make); items = replacement;
  await f.render(createElement(Inbox));
  await act(async () => old.callback(captured.map((target) => ({ target, isIntersecting: true })) as IntersectionObserverEntry[], old as unknown as IntersectionObserver));
  await act(async () => f.clock.advance(1_000)); commands = f.sent.filter((value) => value.event === "presence:subscribe");
  assert.deepEqual(new Set(commands.at(-1)!.payload.conversationIds), new Set([selectedId, ...replacement.map((item) => item.id)]));
  await f.render(null); await act(async () => f.clock.advance(1_000)); commands = f.sent.filter((value) => value.event === "presence:subscribe");
  assert.deepEqual(commands.at(-1)!.payload.conversationIds, []);
});
