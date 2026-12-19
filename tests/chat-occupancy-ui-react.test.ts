import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import type { ServerToClientEvents } from "../shared/realtime";
import type { RoomSubscriptionInput } from "../shared/realtime/room-events";
import type { RoomOccupancySummary, RoomOccupancyVisibility, RoomParticipant, RoomParticipantsAcknowledgement, RoomParticipantsInput } from "../shared/realtime/room-occupancy-events";
import type { RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "11111111-1111-4111-8111-111111111111", name: "Occupancy study room", description: "Protected description", subject: "Maths", educationLevel: "GCSE", rules: "Be kind", visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: false, canManage: false };
const item = { id: "22222222-2222-4222-8222-222222222222", body: "Permitted message history", displayName: "Approved sender", createdAt: "2026-12-17T10:00:00Z", isOwnMessage: false };
const page: RoomMessagePage = { room, items: [item], direction: "initial", visibilityKey: "safe-view", olderCursor: null, newerCursor: "opaque-after", rangeBeforeCursor: "opaque-before", rangeAfterCursor: "opaque-after", hasMoreNewer: false };
const userId = "occupancy-test-user", sessionId = "occupancy-test-session";
const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", userId, sessionId])).digest("base64url");
const people: readonly RoomParticipant[] = [{ participantId: "approved_owner_participant", displayName: "Approved Tutor", roomRole: "owner", isSelf: false }, { participantId: "approved_other_participant", displayName: "Approved Member", roomRole: "member", isSelf: false }];
const flush = async () => { for (let count = 0; count < 30; count++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 15)); };
let authFetch: () => Promise<Response>;

class Realtime implements RealtimeReactController<ServerToClientEvents> {
  private state = connectionState("connected", { connectedAt: 1 });
  readonly events = new Map<string, Set<(value: unknown) => void>>();
  readonly active = new Set<string>(); readonly publications: RoomOccupancyVisibility[] = []; readonly requests: RoomParticipantsInput[] = [];
  desired: RoomSubscriptionInput | null = null; maximumSubscriptions = 0; activePages = 0; maximumPages = 0;
  current: Omit<RoomOccupancySummary, "version" | "roomId" | "subscriptionId"> = { revision: "1", onlineCount: 2, sharing: false, validUntil: Date.now() + 45_000 };
  response: (input: RoomParticipantsInput) => Promise<RoomParticipantsAcknowledgement | null> = async input => ({ ok: true, roomId: input.roomId, subscriptionId: input.subscriptionId, revision: input.revision, onlineCount: this.current.onlineCount, participants: people, nextCursor: null, validUntil: this.current.validUntil });
  start() {} stop() {} setAuthentication() {} reconnect() {} suspendForSignOut() {} async recoverAfterSignOutFailure() {}
  getSnapshot = () => this.state; getServerSnapshot = () => this.state; getScope = () => 1;
  subscribe = () => () => undefined; subscribeScope = () => () => undefined;
  subscribeEvent<Event extends keyof ServerToClientEvents & string>(name: Event, listener: (...args: Parameters<ServerToClientEvents[Event]>) => void) {
    const callback = (value: unknown) => listener(...[value] as Parameters<ServerToClientEvents[Event]>);
    const values = this.events.get(name) ?? new Set(); values.add(callback); this.events.set(name, values); return () => { values.delete(callback); };
  }
  async subscribeRoom(value: RoomSubscriptionInput) { this.desired = value; this.active.add(value.subscriptionId); this.maximumSubscriptions = Math.max(this.maximumSubscriptions, this.active.size); return { ok: true as const, ...value }; }
  unsubscribeRoom(value: RoomSubscriptionInput) { this.active.delete(value.subscriptionId); return true; }
  publishRoomVisibility(value: RoomOccupancyVisibility) { this.publications.push(value); if (value.visible) { this.current = { ...this.current, validUntil: Date.now() + 45_000 }; queueMicrotask(() => this.summary()); } return true; }
  async syncRoomVisibility(value: RoomOccupancyVisibility) { this.publishRoomVisibility(value); return { ok: true as const, ...value }; }
  async getRoomParticipants(value: RoomParticipantsInput) { this.requests.push(value); this.activePages++; this.maximumPages = Math.max(this.maximumPages, this.activePages); try { return await this.response(value); } finally { this.activePages--; } }
  emit(name: string, value: unknown) { for (const listener of this.events.get(name) ?? []) listener(value); }
  summary(extra: Partial<RoomOccupancySummary> = {}) { if (this.desired) this.emit("chat:room:occupancy", { version: 1, ...this.desired, ...this.current, ...extra }); }
}

async function fixture(t: TestContext, desktop = true) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/chat-rooms/occupancy/chat", pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement, Element: dom.window.Element, Document: dom.window.Document, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(dom.window, "matchMedia", { configurable: true, value: (query: string) => ({ matches: desktop && query.includes("1280"), media: query, addEventListener() {}, removeEventListener() {} }) });
  const authData = { user: { id: userId, name: "Fictional member", email: "fictional@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fictional-session", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(authData);
  let reads = 0, unmounted = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    if (String(input).includes("get-session")) return authFetch();
    if (String(input).endsWith("/unread")) return Response.json({ ok: true, unread: { roomId: room.id, count: "0", firstUnreadMessageId: null, firstUnreadCursor: null, readToken: null } });
    assert(String(input).endsWith("/reconcile"), "Occupancy must not create another HTTP message endpoint."); reads++;
    const query = JSON.parse(String(options?.body)) as { ids: string[] };
    return Response.json({ ok: true, result: { page, allowedIds: query.ids, reset: false } });
  });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session; atom.set({ ...atom.get(), data: authData, error: null, isPending: false, isRefetching: false });
  const realtime = new Realtime();
  const { RoomChatWorkspace } = await import("../src/components/chat-messages/workspace"); const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } });
  await act(async () => { root.render(createElement(StrictMode, null, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: authData.session.expiresAt.getTime() } }, createElement(RoomChatWorkspace, { roomId: room.id, shell: { context: "original-opaque-context", departure: null }, scope, query: { tab: "my-rooms" } })))); await flush(); });
  for (let index = 0; index < 40 && !dom.window.document.querySelector("textarea"); index++) await act(flush);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); await flush(); });
  assert(dom.window.document.querySelector("textarea"));
  const editor = () => dom.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
  const button = (label: string) => [...dom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === label || value.getAttribute("aria-label") === label)!;
  const click = async (label: string) => act(async () => { assert(button(label), `Missing ${label}`); button(label).click(); await flush(); });
  const type = async (text: string) => act(async () => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(editor(), text); editor().dispatchEvent(new dom.window.Event("input", { bubbles: true })); await flush(); });
  return { dom, realtime, editor, button, click, type, unmount, get reads() { return reads; }, async switchAccount() { await act(async () => { atom.set({ ...atom.get(), data: { ...authData, user: { ...authData.user, id: "different-account" } } }); await flush(); }); } };
}

test("actual desktop workspace shares one room source and preserves drafts while occupancy updates avoid message history", async t => {
  const view = await fixture(t); await view.type("Keep this current draft"); const editor = view.editor(), reads = view.reads;
  await view.click("2 online"); assert(view.dom.window.document.querySelector("aside"));
  assert(view.dom.window.document.body.textContent?.includes("Approved Tutor")); assert(view.dom.window.document.body.textContent?.includes("Owner"));
  assert(view.dom.window.document.body.textContent?.includes("You’re not sharing your presence"));
  assert.equal(view.dom.window.document.querySelector('a[href="/account#privacy-settings"]')?.textContent, "Privacy settings");
  await act(async () => { view.realtime.current = { ...view.realtime.current, revision: "2", onlineCount: 1 }; view.realtime.response = async input => ({ ok: true, roomId: input.roomId, subscriptionId: input.subscriptionId, revision: input.revision, onlineCount: 1, participants: [people[0]], nextCursor: null, validUntil: Date.now() + 45_000 }); view.realtime.summary(); await flush(); });
  assert.equal(view.reads, reads); assert.equal(view.realtime.maximumSubscriptions, 1); assert.equal(view.realtime.maximumPages, 1);
  assert.equal(view.editor(), editor); assert.equal(editor.value, "Keep this current draft");
  assert(!view.dom.window.document.body.textContent?.includes("Approved Member"));
  await view.click("Close people online"); assert.equal(view.editor(), editor); assert.equal(editor.value, "Keep this current draft");
  assert.equal(view.dom.window.document.querySelector("aside"), null); assert(!view.dom.window.document.body.textContent?.includes("Approved Tutor"));
  const requests = view.realtime.requests.length;
  for (let index = 0; index < 6; index++) { await view.click("1 online"); assert(view.dom.window.document.body.textContent?.includes("Approved Tutor")); await view.click("Close people online"); }
  assert.equal(view.realtime.requests.length, requests, "Responsive panel toggles should reuse the same current authorised page.");
  assert.equal(view.editor(), editor); assert.equal(editor.value, "Keep this current draft");
});

test("temporary occupancy failure conceals the roster and count while authorised message drafts remain usable", async t => {
  const view = await fixture(t); await view.type("An independent occupancy failure must retain this draft"); await view.click("2 online"); const reads = view.reads;
  await act(async () => { view.realtime.emit("chat:room:occupancy-unavailable", { version: 1, ...view.realtime.desired! }); await flush(); });
  assert(!view.dom.window.document.body.textContent?.includes("Approved Tutor")); assert(!view.dom.window.document.body.textContent?.includes("0 online"));
  assert(view.dom.window.document.body.textContent?.includes("Online information is temporarily unavailable")); assert.equal(view.editor().value, "An independent occupancy failure must retain this draft"); assert.equal(view.reads, reads);
});

test("mobile participant dialog supports Escape and restores its trigger without remounting the composer", async t => {
  const view = await fixture(t, false); await view.type("Mobile retained text"); const editor = view.editor(), trigger = view.button("2 online"); trigger.focus();
  await view.click("2 online"); const dialog = view.dom.window.document.querySelector('[role="dialog"]'); assert(dialog);
  assert(dialog.contains(view.dom.window.document.activeElement));
  await act(async () => { view.dom.window.document.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush(); });
  assert.equal(view.dom.window.document.querySelector('[role="dialog"]'), null); assert.equal(view.dom.window.document.activeElement, trigger);
  assert.equal(view.editor(), editor); assert.equal(editor.value, "Mobile retained text");
});

test("account changes remove protected occupancy portals and discard a held prior-account participant response", async t => {
  const view = await fixture(t, false); let release!: (value: RoomParticipantsAcknowledgement) => void;
  view.realtime.response = () => new Promise(resolve => { release = resolve; }); await view.click("2 online"); const request = view.realtime.requests.at(-1)!;
  await view.switchAccount(); await act(async () => { release({ ok: true, roomId: request.roomId, subscriptionId: request.subscriptionId, revision: request.revision, onlineCount: 2, participants: people, nextCursor: null, validUntil: Date.now() + 45_000 }); await flush(); });
  assert.equal(view.dom.window.document.querySelector('[role="dialog"]'), null); assert(!view.dom.serialize().includes("Approved Tutor")); assert(!view.dom.serialize().includes(item.body));
  assert.equal(view.realtime.active.size, 0); assert.equal(view.realtime.activePages, 0);
});

test("visibility publishes false and conceals participants, then recovers on the same authorised subscription", async t => {
  const view = await fixture(t); await view.type("A draft across occupancy visibility changes"); await view.click("2 online"); const editor = view.editor(), subscription = view.realtime.desired!.subscriptionId;
  await act(async () => { Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "hidden" }); view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); await flush(); });
  assert.equal(view.realtime.publications.at(-1)?.visible, false); assert(!view.dom.serialize().includes("Approved Tutor"));
  const requests = view.realtime.requests.length;
  await act(async () => { view.realtime.summary(); await flush(); }); assert.equal(view.realtime.requests.length, requests);
  await act(async () => { Object.defineProperty(view.dom.window.document, "visibilityState", { configurable: true, value: "visible" }); view.dom.window.document.dispatchEvent(new view.dom.window.Event("visibilitychange")); view.dom.window.dispatchEvent(new view.dom.window.Event("focus")); await flush(); });
  for (let index = 0; index < 20 && !view.button("2 online"); index++) await act(flush);
  assert(view.button("2 online")); assert.equal(view.realtime.desired?.subscriptionId, subscription); assert.equal(view.realtime.maximumSubscriptions, 1);
  assert.equal(view.editor(), editor); assert.equal(editor.value, "A draft across occupancy visibility changes");
});

test("consent withdrawal shows an authorised zero without fetching a roster and opted-in self is identified privately", async t => {
  const view = await fixture(t); await view.click("2 online"); const reads = view.reads, pages = view.realtime.requests.length;
  await act(async () => { view.realtime.current = { ...view.realtime.current, revision: "2", onlineCount: 0 }; view.realtime.summary(); await flush(); });
  assert(view.button("0 online")); assert.equal(view.realtime.requests.length, pages); assert(!view.dom.serialize().includes("Approved Tutor"));
  assert(view.dom.window.document.body.textContent?.includes("No one is currently sharing their presence"));
  await act(async () => {
    view.realtime.current = { ...view.realtime.current, revision: "3", onlineCount: 1, sharing: true };
    view.realtime.response = async input => ({ ok: true, roomId: input.roomId, subscriptionId: input.subscriptionId, revision: input.revision, onlineCount: 1, participants: [{ ...people[1], isSelf: true }], nextCursor: null, validUntil: Date.now() + 45_000 });
    view.realtime.summary(); await flush();
  });
  assert(view.dom.window.document.body.textContent?.includes("You’re the only person currently sharing")); assert(view.dom.window.document.body.textContent?.includes("(You)"));
  assert(!view.dom.window.document.body.textContent?.includes("You’re not sharing")); assert.equal(view.reads, reads);
});
