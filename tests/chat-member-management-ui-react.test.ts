import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { ManagedMemberActionResult, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage } from "../shared/chat-room-member-management";
import { postingMuteDurations, type ManagedPostingMuteReview, type ManagedPostingMuteResult } from "../shared/chat-room-posting-mutes";
import type { ServerToClientEvents } from "../shared/realtime";
import { DirectorySessionActionsContext } from "../src/components/chat-directory/membership-context";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";

const roomId = "11111111-1111-4111-8111-111111111111", ref = `v1.${"a".repeat(100)}`, timestamp = "2026-12-19T12:00:00.000Z";
const page: ManagedMemberPage = { room: { id: roomId, name: "Fictional managed room", status: "active", maxMembers: 1000, authority: "room_owner" }, summary: { total: 1, active: 1, left: 0, restricted: 0, removed: 0, banned: 0 }, items: [{ memberRef: ref, displayName: "Approved fictional member", roomRole: "member", membershipStatus: "active", joinedAt: timestamp }], nextCursor: null };
const detail: ManagedMemberDetail = { ...page.items[0], leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [] };
const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };

type ResponseHandler = (path: string, init?: RequestInit) => Promise<Response>;
async function fixture(t: TestContext, initialResponse?: ResponseHandler) {
  const dom = new JSDOM("<html><body><div id='root'></div></body></html>", { url: `http://localhost:3000/chat-rooms/${roomId}/members/manage`, pretendToBeVisual: true });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLSelectElement: dom.window.HTMLSelectElement, Element: dom.window.Element, DocumentFragment: dom.window.DocumentFragment, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" }); Object.defineProperty(dom.window.document, "hasFocus", { configurable: true, value: () => true });
  const requests: { path: string; init?: RequestInit }[] = [];
  let respond: ResponseHandler = initialResponse ?? (async path => Response.json(path.endsWith("/actions") ? { ok: true, review: { detail, actions: [], reasonCodes: [] } } : path.includes(`/manage/${encodeURIComponent(ref)}`) ? { ok: true, detail } : { ok: true, page }));
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => { const path = String(input); requests.push({ path, init }); return respond(path, init); });
  const events = new Map<string, Set<(value: unknown) => void>>(), listeners = new Set<() => void>(), noop = () => undefined;
  let connection = connectionState("connected", { connectedAt: 1 }), allowed = true, scope = "original-scope", ownedRoomId = roomId;
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => connection, getServerSnapshot: () => connection, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getScope: () => 0, subscribeScope: () => noop, subscribeEvent(name, listener) { const set = events.get(name) ?? new Set(); events.set(name, set); const receive = listener as (value: unknown) => void; set.add(receive); return () => { set.delete(receive); }; } };
  const { MemberManagementWorkspace } = await import("../src/components/chat-member-management/workspace"), { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!); let unmounted = false;
  const render = () => root.render(createElement(StrictMode, null, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId: "fictional-manager", sessionId: "fictional-session", expiresAt: Date.now() + 3600000 } }, createElement(DirectorySessionActionsContext.Provider, { value: { ready: allowed, canAct: () => allowed, clearProtectedRoom: noop, announce: noop, notice: "", membershipChanged: false } }, createElement(MemberManagementWorkspace, { scope, roomId: ownedRoomId, query: { roomId: ownedRoomId }, href: `/chat-rooms/${ownedRoomId}/members/manage`, backHref: `/chat-rooms/${ownedRoomId}/chat`, backLabel: "Back to room chat" })))));
  await act(async () => { render(); await flush(); });
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  const document = dom.window.document;
  const button = (label: string) => [...document.querySelectorAll("button")].find(element => element.textContent?.startsWith(label))!;
  const field = (label: string) => document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  const click = async (element: HTMLElement) => { assert(element); await act(async () => { element.click(); await flush(); }); };
  const type = async (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => { await act(async () => { const prototype = element instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value); element.dispatchEvent(new dom.window.Event(element instanceof dom.window.HTMLSelectElement ? "change" : "input", { bubbles: true })); await flush(); }); };
  return { dom, document, requests, events, listeners, button, field, click, type, unmount,
    response: (next: typeof respond) => { respond = next; },
    auth: async (next: boolean, nextScope = scope) => { allowed = next; scope = nextScope; await act(async () => { render(); await flush(); }); },
    room: async (next: string) => { ownedRoomId = next; dom.reconfigure({ url: `http://localhost:3000/chat-rooms/${next}/members/manage` }); await act(async () => { render(); await flush(); }); },
    focus: async (focused: boolean) => { Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused }); await act(async () => { dom.window.dispatchEvent(new dom.window.Event(focused ? "focus" : "blur")); await flush(); }); },
    emit: async (name: keyof ServerToClientEvents, value: unknown) => { await act(async () => { for (const listener of events.get(name) ?? []) listener(value); await flush(); }); },
    disconnect: async () => { await act(async () => { connection = connectionState("reconnecting"); for (const listener of listeners) listener(); await flush(); }); },
  };
}

test("typing a member search does not issue requests; explicit filters preserve state through a detail dialog", async t => {
  const f = await fixture(t); const initial = f.requests.length;
  await f.type(f.field("Search members"), "Fictional"); await f.type(f.field("Membership status"), "active"); assert.equal(f.requests.length, initial);
  await f.click(f.button("Apply filters")); assert.equal(f.requests.length, initial + 1);
  assert.equal(new URL(f.requests.at(-1)!.path, "http://localhost").searchParams.get("search"), "Fictional"); assert.equal(f.dom.window.location.search.includes("status=active"), true);
  await f.click(f.button("View details")); assert(f.document.querySelector('[role="dialog"]')); assert(f.document.querySelector('[role="dialog"]')!.textContent!.includes(detail.displayName));
  await f.click(f.button("Close member details")); assert.equal(f.field("Search members").value, "Fictional"); assert.equal(f.field("Membership status").value, "active");
  assert(f.requests.every(request => request.init?.method === "GET"));
});

for (const cause of ["account", "reset", "disconnect"] as const) test(`${cause} conceals mounted rows and the detail portal before a held response returns`, async t => {
  const f = await fixture(t), held = deferred<Response>();
  f.response(async path => path.includes(`/manage/${encodeURIComponent(ref)}`) ? held.promise : Response.json({}, { status: 403 }));
  await f.click(f.button("View details")); assert(f.document.querySelector('[role="dialog"]'));
  if (cause === "account") await f.auth(false);
  else if (cause === "disconnect") await f.disconnect();
  else await f.emit("chat:unread-changed", { version: 1, reset: true });
  assert.equal(f.document.querySelector("[data-member-ref]"), null); assert.equal(f.document.querySelector('[role="dialog"]'), null); assert.equal(f.requests.find(request => request.path.includes(`/manage/${encodeURIComponent(ref)}`))!.init?.signal?.aborted, true);
  await act(async () => { held.resolve(Response.json({ ok: true, detail })); await flush(); }); assert(!f.document.body.textContent!.includes(detail.displayName));
  await f.unmount(); assert.equal(f.listeners.size, 0); assert.equal([...f.events.values()].reduce((sum, set) => sum + set.size, 0), 0);
});

test("an account-bound scope replacement never reuses the previous account page", async t => {
  const f = await fixture(t); assert(f.document.body.textContent!.includes(detail.displayName));
  const held = deferred<Response>(); f.response(() => held.promise);
  await f.auth(true, "different-account-scope"); assert.equal(f.document.querySelector("[data-member-ref]"), null);
  assert.equal(new Headers(f.requests.at(-1)!.init?.headers).get("X-Chat-Member-Management-Scope"), "different-account-scope");
  await act(async () => { held.resolve(Response.json({ ok: true, page: { ...page, items: [] } })); await flush(); }); assert(!f.document.body.textContent!.includes(detail.displayName));
});

const removal = { action: "remove" as const, token: `v1.${"c".repeat(100)}`, restoresMembership: false, remainingRestrictions: true };
const actionReview: ManagedMemberActionReview = { detail, actions: [removal], reasonCodes: ["harassment", "other"] };
async function openRemoval(f: Awaited<ReturnType<typeof fixture>>) {
  await f.click(f.button("View details")); await f.click(f.button("Remove member"));
  assert(f.document.querySelector('[role="dialog"]')?.textContent?.includes("Remove member?"));
}
async function fillRemoval(f: Awaited<ReturnType<typeof fixture>>, notes = "Protected explanation") {
  await f.type(f.field("Moderation reason"), "other"); await f.type(f.field("Additional information"), notes);
  await f.click(f.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
}
test("membership confirmation requires a reason, Other information and explicit confirmation; cancellation sends no mutation", async t => {
  const f = await fixture(t); f.response(async path => Response.json(path.endsWith("/actions") ? { ok: true, review: actionReview } : { ok: true, page }));
  await openRemoval(f); assert.equal(f.button("Remove member").disabled, true);
  await f.type(f.field("Moderation reason"), "other"); await f.click(f.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  assert.equal(f.button("Remove member").disabled, true);
  await f.type(f.field("Additional information"), "Required protected explanation"); assert.equal(f.button("Remove member").disabled, false);
  await f.click(f.button("Cancel moderation")); assert.equal(f.document.querySelector('[aria-label="Additional information"]'), null);
  assert(f.document.activeElement === f.button("Remove member")); assert.equal(f.requests.filter(request => request.init?.method === "POST").length, 0);
});
test("temporary action failure retains the form and operation reference while successful explicit retry refreshes details", async t => {
  const f = await fixture(t); let writes = 0;
  const updated = { ...detail, memberRef: `v1.${"b".repeat(100)}`, membershipStatus: "removed" as const, effectiveRestrictionStatus: "removed" as const };
  const result: ManagedMemberActionResult = { detail: updated, review: { ...actionReview, detail: updated, actions: [] }, idempotent: true, outcome: "removed", remainingRestrictions: true };
  f.response(async (path, init) => {
    if (init?.method === "POST") { writes++; return writes === 1 ? Response.json({}, { status: 503 }) : Response.json({ ok: true, result }); }
    return Response.json(path.endsWith("/actions") ? { ok: true, review: actionReview } : { ok: true, page });
  });
  await openRemoval(f); await fillRemoval(f); await f.click(f.button("Remove member"));
  assert.equal(f.field("Additional information").value, "Protected explanation"); assert(f.document.querySelector('[role="alert"]')?.textContent?.includes("retained"));
  await f.click(f.button("Remove member")); assert.equal(writes, 2);
  const payloads = f.requests.filter(request => request.init?.method === "POST").map(request => JSON.parse(String(request.init?.body)));
  assert.equal(payloads[0].clientActionId, payloads[1].clientActionId); assert.equal(f.document.querySelector('[aria-label="Additional information"]'), null);
  assert(f.document.querySelector('[role="dialog"]')?.textContent?.includes("Removed")); assert(!f.document.body.textContent?.includes("Protected explanation"));
});
test("security reset clears protected action notes and an already pending confirmation result cannot restore them", async t => {
  const f = await fixture(t), held = deferred<Response>(); let withdrawn = false;
  f.response(async (path, init) => init?.method === "POST" ? held.promise : withdrawn ? Response.json({}, { status: 403 }) : Response.json(path.endsWith("/actions") ? { ok: true, review: actionReview } : { ok: true, page }));
  await openRemoval(f); await fillRemoval(f, "Private moderation note"); await f.click(f.button("Remove member"));
  assert.equal(f.button("Cancel moderation").disabled, true); withdrawn = true;
  await f.emit("chat:unread-changed", { version: 1, reset: true }); assert.equal(f.document.querySelector('[role="dialog"]'), null);
  const pending = f.requests.find(request => request.init?.method === "POST"); assert.equal(pending?.init?.signal?.aborted, true);
  await act(async () => { held.resolve(Response.json({ ok: true, result: { detail, review: actionReview, idempotent: false, outcome: "removed", remainingRestrictions: true } })); await flush(); });
  assert.equal(f.document.querySelector('[role="dialog"]'), null); assert(!f.document.body.textContent?.includes("Private moderation note"));
});

const postingCapability = { action: "mute" as const, token: `v1.${"p".repeat(100)}` };
const postingReview: ManagedPostingMuteReview = { detail, postingMute: { muted: false, expiresAt: null, serverNow: timestamp }, layers: [], higherAuthorityMute: false, actions: [postingCapability], reasonCodes: ["harassment", "other"], durations: postingMuteDurations };
async function openPosting(f: Awaited<ReturnType<typeof fixture>>) {
  await f.click(f.button("Refresh members")); await f.click(f.button("View details")); await f.click(f.button("Mute posting"));
  assert(f.document.querySelector('[role="dialog"]')?.textContent?.includes("Mute posting?"));
}
test("posting dialog requires duration, reason and confirmation and restores focus on cancellation", async t => {
  const f = await fixture(t);
  f.response(async path => Response.json(path.endsWith("/posting-mutes") ? { ok: true, review: postingReview }
    : path.endsWith("/actions") ? { ok: true, review: { detail, actions: [], reasonCodes: [] } }
      : { ok: true, page: { ...page, room: { ...page.room, postingMutesEnabled: true } } }));
  await openPosting(f); assert.equal(f.button("Mute posting").disabled, true); assert.equal(f.field("Mute duration").querySelectorAll("option").length, 7);
  await f.type(f.field("Moderation reason"), "other"); await f.click(f.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!); assert.equal(f.button("Mute posting").disabled, true);
  await f.type(f.field("Additional information"), "Required explanation"); assert.equal(f.button("Mute posting").disabled, false);
  await f.click(f.button("Cancel posting action")); assert.equal(f.field("Additional information"), null); assert(f.document.activeElement === f.button("Mute posting"));
  assert.equal(f.requests.filter(request => request.init?.method === "POST").length, 0);
});
test("posting temporary failure retains one operation and successful retry clears protected notes", async t => {
  const f = await fixture(t); let writes = 0;
  const muted = { muted: true, expiresAt: null, serverNow: timestamp }, updated = { ...detail, postingMute: muted };
  const result: ManagedPostingMuteResult = { detail: updated, review: { ...postingReview, detail: updated, postingMute: muted, actions: [] }, idempotent: true, outcome: "muted" };
  f.response(async (path, init) => init?.method === "POST" ? ++writes === 1 ? Response.json({}, { status: 503 }) : Response.json({ ok: true, result })
    : Response.json(path.endsWith("/posting-mutes") ? { ok: true, review: postingReview } : path.endsWith("/actions") ? { ok: true, review: { detail, actions: [], reasonCodes: [] } }
      : { ok: true, page: { ...page, room: { ...page.room, postingMutesEnabled: true } } }));
  await openPosting(f); await f.type(f.field("Mute duration"), "indefinite"); await f.type(f.field("Moderation reason"), "other"); await f.type(f.field("Additional information"), "Protected posting explanation"); await f.click(f.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await f.click(f.button("Mute posting")); assert.equal(f.field("Additional information").value, "Protected posting explanation"); await f.click(f.button("Mute posting"));
  assert.equal(writes, 2); const inputs = f.requests.filter(request => request.init?.method === "POST").map(request => JSON.parse(String(request.init?.body)));
  assert.equal(inputs[0].clientActionId, inputs[1].clientActionId); assert.equal(inputs[0].duration, "indefinite"); assert(!f.document.body.textContent?.includes("Protected posting explanation")); assert.match(f.document.body.textContent!, /Muted indefinitely/);
});

test("R25 initial rate limit remains a temporary state through blur/focus and displays loading only for the recovery request", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const f = await fixture(t, async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } })), initial = f.requests.length;
  assert.match(f.document.querySelector('[role="alert"]')!.textContent!, /rate limited/);
  assert.doesNotMatch(f.document.body.textContent!, /Loading current member information/);
  const held = deferred<Response>(); f.response(() => held.promise);
  await act(async () => { t.mock.timers.tick(1000); await flush(); }); await f.focus(false);
  assert.equal(f.document.querySelector("[data-member-ref]"), null); await f.focus(true); await f.focus(true);
  assert.equal(f.requests.length, initial); assert.match(f.document.querySelector('[role="alert"]')!.textContent!, /rate limited/);
  assert.doesNotMatch(f.document.body.textContent!, /Loading current member information|Use Refresh members to try again/);
  await act(async () => { t.mock.timers.tick(3999); await flush(); }); assert.equal(f.requests.length, initial);
  await act(async () => { t.mock.timers.tick(1); await flush(); }); assert.equal(f.requests.length, initial + 1);
  assert.match(f.document.body.textContent!, /Loading current member information/);
  await act(async () => { held.resolve(Response.json({ ok: true, page })); await flush(); });
  assert(f.document.querySelector("[data-member-ref]")); assert.doesNotMatch(f.document.body.textContent!, /Loading current member information|rate limited/);
  await f.unmount(); const finished = f.requests.length;
  await act(async () => { t.mock.timers.tick(300000); await flush(); }); assert.equal(f.requests.length, finished);
  assert.equal(f.listeners.size, 0); assert.equal([...f.events.values()].reduce((sum, set) => sum + set.size, 0), 0);
});

test("R25 detail rate limit followed by filters clears old rows, totals, pagination and portal before recovering the latest URL query", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const f = await fixture(t, async () => Response.json({ ok: true, page: { ...page, nextCursor: "next-page" } }));
  assert(f.document.querySelector('[aria-label="Member pages"]')); assert(f.document.querySelector('[aria-label="Filtered visible membership summary"]'));
  f.response(async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } }));
  await f.click(f.button("View details")); assert(f.document.querySelector('[role="dialog"]'));
  assert.match(f.document.querySelector('[role="dialog"] [role="status"]')!.textContent!, /rate limited.*retried automatically/);
  await f.click(f.button("Close member details"));
  const before = f.requests.length; await f.type(f.field("Membership status"), "banned"); await f.click(f.button("Apply filters"));
  await f.type(f.field("Search members"), "Latest banned"); await f.click(f.button("Apply filters"));
  assert.equal(f.requests.length, before); assert.equal(f.document.querySelector("[data-member-ref]"), null);
  assert.equal(f.document.querySelector('[aria-label="Filtered visible membership summary"]'), null); assert.equal(f.document.querySelector('[aria-label="Member pages"]'), null);
  assert.equal(f.document.querySelector('[role="dialog"]'), null); assert.equal(f.button("Remove member"), undefined);
  assert(!f.document.body.textContent!.includes(detail.displayName)); assert.match(f.document.querySelector('[role="alert"]')!.textContent!, /rate limited/);
  assert.equal(f.dom.window.location.search, "?status=banned&search=Latest+banned");
  const held = deferred<Response>(); f.response(() => held.promise);
  await act(async () => { t.mock.timers.tick(5000); await flush(); }); assert.equal(f.requests.length, before + 1);
  const query = new URL(f.requests.at(-1)!.path, "http://localhost").searchParams;
  assert.equal(query.get("status"), "banned"); assert.equal(query.get("search"), "Latest banned"); assert.equal(query.has("cursor"), false);
  const latest: ManagedMemberPage = { ...page, summary: { ...page.summary, active: 0, banned: 1 }, items: [{ ...page.items[0], memberRef: `v1.${"b".repeat(100)}`, displayName: "Latest banned member", membershipStatus: "banned" }] };
  await act(async () => { held.resolve(Response.json({ ok: true, page: latest })); await flush(); });
  assert(f.document.body.textContent!.includes("Latest banned member")); assert(!f.document.body.textContent!.includes(detail.displayName));
  assert.equal(f.field("Membership status").value, "banned"); assert.equal(f.field("Search members").value, "Latest banned");
  assert.equal(f.dom.window.location.search, "?status=banned&search=Latest+banned");
});

for (const owner of ["account", "room"] as const) test(`R25 ${owner} owner replacement cancels the old recovery timer and cannot restore its members`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const timeouts = t.mock.method(globalThis, "setTimeout"), clears = t.mock.method(globalThis, "clearTimeout");
  const f = await fixture(t); assert(f.document.body.textContent!.includes(detail.displayName));
  f.response(async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } })); await f.click(f.button("Refresh members"));
  const oldTimer = timeouts.mock.calls.findLast(call => call.arguments[1] === 5000)?.result; assert(oldTimer);
  const nextRoomId = owner === "room" ? "22222222-2222-4222-8222-222222222222" : roomId, held = deferred<Response>(); f.response(() => held.promise);
  if (owner === "account") await f.auth(true, "replacement-account-scope"); else await f.room(nextRoomId);
  assert(clears.mock.calls.some(call => call.arguments[0] === oldTimer)); assert.equal(f.document.querySelector("[data-member-ref]"), null); assert.equal(f.document.querySelector('[role="dialog"]'), null);
  const owned = f.requests.length;
  assert.equal(new Headers(f.requests.at(-1)!.init?.headers).get("X-Chat-Member-Management-Scope"), owner === "account" ? "replacement-account-scope" : "original-scope");
  assert(f.requests.at(-1)!.path.startsWith(`/api/chat-rooms/${nextRoomId}/members/manage`));
  await act(async () => { t.mock.timers.tick(10000); await flush(); }); assert.equal(f.requests.length, owned);
  await act(async () => { held.resolve(Response.json({ ok: true, page: { ...page, room: { ...page.room, id: nextRoomId }, items: [] } })); await flush(); });
  assert(!f.document.body.textContent!.includes(detail.displayName)); assert.match(f.document.body.textContent!, /No members match/);
  await f.unmount(); await act(async () => { t.mock.timers.tick(300000); await flush(); }); assert.equal(f.requests.length, owned);
  assert.equal(f.listeners.size, 0); assert.equal([...f.events.values()].reduce((sum, set) => sum + set.size, 0), 0);
});

test("R25 exhausted automatic recovery accurately offers a working manual refresh without another focus-triggered request", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const f = await fixture(t, async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } })), initial = f.requests.length;
  for (let n = 0; n < 2; n++) await act(async () => { t.mock.timers.tick(5000); await flush(); });
  assert.equal(f.requests.length, initial + 2); assert.match(f.document.querySelector('[role="alert"]')!.textContent!, /Refresh members/);
  assert.doesNotMatch(f.document.body.textContent!, /retried automatically|Loading current member information/); assert.equal(f.button("Refresh members").disabled, false);
  await f.focus(false); await f.focus(true); await f.focus(true);
  await act(async () => { t.mock.timers.tick(10000); await flush(); }); assert.equal(f.requests.length, initial + 2);
  assert.doesNotMatch(f.document.body.textContent!, /retried automatically|Loading current member information/);
  f.response(async () => Response.json({ ok: true, page })); await f.click(f.button("Refresh members"));
  assert.equal(f.requests.length, initial + 3); assert(f.document.querySelector("[data-member-ref]")); assert.equal(f.document.querySelector('[role="alert"]'), null);
});

test("a filter submit during a pending moderation write leaves the applied URL and member owner unchanged", async t => {
  const f = await fixture(t), held = deferred<Response>();
  f.response(async (path, init) => init?.method === "POST" ? held.promise : Response.json(path.endsWith("/actions") ? { ok: true, review: actionReview } : { ok: true, page }));
  await openRemoval(f); await fillRemoval(f); await f.click(f.button("Remove member"));
  assert.equal(f.button("Apply filters").disabled, true); const before = f.requests.length, url = f.dom.window.location.href;
  await f.type(f.field("Membership status"), "banned");
  await act(async () => { f.document.querySelector('form[aria-label="Member filters"]')!.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true })); await flush(); });
  assert.equal(f.dom.window.location.href, url); assert.equal(f.requests.length, before); assert(f.document.querySelector('[role="dialog"]')?.textContent?.includes("Remove member?"));
  assert.equal(f.field("Additional information").value, "Protected explanation"); assert.equal(f.requests.filter(request => request.init?.method === "POST").length, 1);
  await f.unmount(); assert.equal(f.requests.find(request => request.init?.method === "POST")!.init?.signal?.aborted, true);
  await act(async () => { held.resolve(Response.json({}, { status: 503 })); await flush(); }); assert.equal(f.document.querySelector('[role="dialog"]'), null);
});

for (const operation of ["removal", "posting mute"] as const) for (const arrival of ["before", "after"] as const) test(`R26 successful ${operation} keeps the dashboard current when the stale recovery read arrives ${arrival} its fresh replacement`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const noMute = { muted: false, expiresAt: null, serverNow: timestamp }, muted = { muted: true, expiresAt: null, serverNow: timestamp };
  const original: ManagedMemberPage = operation === "removal" ? { ...page, nextCursor: "previous-page" } : { ...page, nextCursor: "previous-page", room: { ...page.room, postingMutesEnabled: true }, items: [{ ...page.items[0], postingMute: noMute }] };
  const changedDetail: ManagedMemberDetail = operation === "removal" ? { ...detail, membershipStatus: "removed", effectiveRestrictionStatus: "removed" } : { ...detail, postingMute: muted };
  const membershipResult: ManagedMemberActionResult = { detail: changedDetail, review: { ...actionReview, detail: changedDetail, actions: [] }, idempotent: false, outcome: "removed", remainingRestrictions: true };
  const beforePosting: ManagedPostingMuteReview = { ...postingReview, detail: { ...detail, postingMute: noMute } };
  const postingResult: ManagedPostingMuteResult = { detail: changedDetail, review: { ...beforePosting, detail: changedDetail, postingMute: muted, actions: [] }, idempotent: false, outcome: "muted" };
  const current: ManagedMemberPage = operation === "removal" ? { ...page, items: [], summary: { ...page.summary, total: 0, active: 0 } }
    : { ...original, nextCursor: null, items: [{ ...original.items[0], postingMute: muted }] };
  const f = await fixture(t, async () => Response.json({ ok: true, page: original }));
  await f.type(f.field("Membership status"), "active"); await f.click(f.button("Apply filters"));
  const oldRead = deferred<Response>(), freshRead = deferred<Response>(); let writes = 0, reads = 0;
  f.response(async (path, init) => {
    if (init?.method === "POST") return ++writes === 1 ? Response.json({}, { status: 429, headers: { "Retry-After": "5" } }) : Response.json({ ok: true, result: operation === "removal" ? membershipResult : postingResult });
    if (path.endsWith("/posting-mutes")) return Response.json({ ok: true, review: beforePosting });
    if (path.endsWith("/actions")) return Response.json({ ok: true, review: operation === "removal" ? actionReview : { detail: beforePosting.detail, actions: [], reasonCodes: [] } });
    reads++; return reads === 1 ? oldRead.promise : freshRead.promise;
  });
  const action = operation === "removal" ? "Remove member" : "Mute posting";
  await f.click(f.button("View details")); await f.click(f.button(action));
  if (operation === "posting mute") await f.type(f.field("Mute duration"), "indefinite");
  await fillRemoval(f, "Retained ordering explanation"); await f.click(f.button(action));
  assert.equal(writes, 1); assert.equal(f.field("Additional information").value, "Retained ordering explanation");
  const firstWrite = JSON.parse(String(f.requests.find(request => request.init?.method === "POST")!.init?.body));
  await act(async () => { t.mock.timers.tick(5000); await flush(); }); assert.equal(reads, 1); assert.equal(writes, 1);
  const notice = operation === "removal" ? "Member removed." : "Posting mute applied.";
  const snapshots: { rows: string[]; summary: string | null; pagination: boolean }[] = []; let successful = false;
  const capture = () => {
    if (f.document.body.textContent!.includes(notice)) successful = true;
    if (successful) snapshots.push({ rows: [...f.document.querySelectorAll("[data-member-ref]")].map(row => row.textContent ?? ""), summary: f.document.querySelector('[aria-label="Filtered visible membership summary"]')?.textContent ?? null, pagination: !!f.document.querySelector('[aria-label="Member pages"]') });
  };
  const observer = new f.dom.window.MutationObserver(capture); observer.observe(f.document.body, { childList: true, subtree: true, characterData: true }); t.after(() => observer.disconnect());
  await f.click(f.button(action)); capture(); assert.equal(writes, 2); assert.equal(successful, true);
  assert.equal(f.document.querySelector('[aria-label="Additional information"]'), null);
  if (arrival === "before") { await act(async () => { oldRead.resolve(Response.json({ ok: true, page: original })); await flush(); }); capture(); }
  assert.equal(reads, 2); assert(f.document.body.textContent!.includes(notice));
  await act(async () => { freshRead.resolve(Response.json({ ok: true, page: current })); await flush(); }); capture();
  if (arrival === "after") { await act(async () => { oldRead.resolve(Response.json({ ok: true, page: original })); await flush(); }); capture(); }
  for (const snapshot of snapshots) {
    assert.equal(snapshot.pagination, false, "Obsolete pagination must not return after moderation.");
    if (operation === "removal") { assert.deepEqual(snapshot.rows, [], "A committed post-removal view must not restore the old active member."); assert(snapshot.summary === null || snapshot.summary.includes("Matching members0"), "Obsolete matching totals must not return after removal."); }
    else assert(snapshot.rows.every(row => !row.includes("No active mute")), "A committed post-mute view must not restore the old unmuted row.");
  }
  assert.equal(f.field("Membership status").value, "active"); assert.equal(f.dom.window.location.search, "?status=active"); assert(f.document.body.textContent!.includes(notice));
  if (operation === "removal") {
    assert.equal(f.document.querySelector("[data-member-ref]"), null); assert.match(f.document.body.textContent!, /0 members match these filters/);
    assert.match(f.document.querySelector('[role="dialog"]')!.textContent!, /Removed/);
  } else {
    assert([...f.document.querySelectorAll("[data-member-ref]")].every(row => row.textContent!.includes("Muted indefinitely")));
    assert.doesNotMatch(f.document.querySelector('[role="dialog"]')!.textContent!, /No active mute/); assert.match(f.document.querySelector('[role="dialog"]')!.textContent!, /Muted indefinitely/);
  }
  const posts = f.requests.filter(request => request.init?.method === "POST").map(request => JSON.parse(String(request.init?.body)));
  assert.equal(posts[1].clientActionId, firstWrite.clientActionId); assert.equal(posts[1].notes, firstWrite.notes);
  const settled = f.requests.length; await act(async () => { t.mock.timers.tick(60000); await flush(); });
  assert.equal(f.requests.length, settled); assert.equal(writes, 2); assert.equal(reads, 2); assert(f.document.body.textContent!.includes(notice));
  observer.disconnect(); await f.unmount(); assert.equal(f.listeners.size, 0); assert.equal([...f.events.values()].reduce((sum, set) => sum + set.size, 0), 0);
});

test("R26 account scope replacement conceals a recovery read and an explicitly retried mutation before either old result arrives", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(timestamp) });
  t.mock.method(performance, "now", () => Date.now());
  const f = await fixture(t), oldRead = deferred<Response>(), oldMutation = deferred<Response>(); let writes = 0;
  const replacement: ManagedMemberPage = { ...page, items: [], summary: { ...page.summary, total: 0, active: 0 } };
  f.response(async (path, init) => {
    if (new Headers(init?.headers).get("X-Chat-Member-Management-Scope") === "replacement-after-mutation") return Response.json({ ok: true, page: replacement });
    if (init?.method === "POST") return ++writes === 1 ? Response.json({}, { status: 429, headers: { "Retry-After": "5" } }) : oldMutation.promise;
    return path.endsWith("/actions") ? Response.json({ ok: true, review: actionReview }) : oldRead.promise;
  });
  await openRemoval(f); await fillRemoval(f, "Previous account private explanation"); await f.click(f.button("Remove member"));
  await act(async () => { t.mock.timers.tick(5000); await flush(); }); await f.click(f.button("Remove member")); assert.equal(writes, 2);
  const pendingRead = f.requests.findLast(request => request.init?.method === "GET")!, pendingWrite = f.requests.findLast(request => request.init?.method === "POST")!;
  await f.auth(true, "replacement-after-mutation"); assert.equal(pendingRead.init?.signal?.aborted, true); assert.equal(pendingWrite.init?.signal?.aborted, true);
  assert.equal(f.document.querySelector('[role="dialog"]'), null); assert.equal(f.document.querySelector("[data-member-ref]"), null);
  const snapshots: string[] = [], observer = new f.dom.window.MutationObserver(() => snapshots.push(f.document.body.textContent ?? ""));
  observer.observe(f.document.body, { childList: true, subtree: true, characterData: true }); t.after(() => observer.disconnect());
  const removed: ManagedMemberDetail = { ...detail, membershipStatus: "removed", effectiveRestrictionStatus: "removed" };
  const result: ManagedMemberActionResult = { detail: removed, review: { ...actionReview, detail: removed, actions: [] }, idempotent: false, outcome: "removed", remainingRestrictions: true };
  const replacementRequests = f.requests.length;
  await act(async () => { oldRead.resolve(Response.json({ ok: true, page })); oldMutation.resolve(Response.json({ ok: true, result })); await flush(); });
  await act(async () => { t.mock.timers.tick(60000); await flush(); }); snapshots.push(f.document.body.textContent ?? "");
  assert.equal(f.requests.length, replacementRequests); assert.equal(writes, 2); assert.equal(f.document.querySelector('[role="dialog"]'), null); assert.equal(f.document.querySelector("[data-member-ref]"), null);
  for (const text of snapshots) { assert(!text.includes(detail.displayName)); assert(!text.includes("Previous account private explanation")); assert(!text.includes("Member removed.")); }
  assert.match(f.document.body.textContent!, /0 members match these filters/);
  observer.disconnect(); await f.unmount(); assert.equal(f.listeners.size, 0); assert.equal([...f.events.values()].reduce((sum, set) => sum + set.size, 0), 0);
});
