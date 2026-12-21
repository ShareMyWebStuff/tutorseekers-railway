import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement, Fragment, StrictMode } from "react";
import { JSDOM } from "jsdom";
import type { ServerToClientEvents } from "../shared/realtime";
import type { RoomModerationCaseDetail, RoomModerationEvidence, RoomModerationQueue, RoomModerationQueueInput } from "../shared/chat-room-moderation";
import { createSafeguardingController, type SafeguardingClock, type SafeguardingController } from "../src/lib/chat-rooms/client/safeguarding-controller";
import type { SafeguardingAlertSummary } from "../shared/chat-safeguarding-alerts";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings";
import { connectionState } from "../src/lib/realtime/connection-state";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation";

const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const timestamp = "2026-12-19T12:00:00.000Z";
const initialDetail: RoomModerationCaseDetail = { case: { id: id(1), roomId: id(2), messageId: id(3), roomName: "Fictional study room", category: "harassment", priority: "normal", status: "open", protected: false, reportCount: "1", assigneeIdentityId: null, assigneeName: null, revision: "1", createdAt: timestamp, updatedAt: timestamp, resolvedAt: null }, actions: [], removed: false, moderationRevision: "0", capabilities: { inspect: true, reporterDetails: true, actions: ["remove", "restore", "escalate", "note"] } };
const originalMessage = { id: id(3), body: "Protected <script>original</script> message", displayName: "Fictional author", createdAt: timestamp, isOwnMessage: false };
const initialEvidence: RoomModerationEvidence = { caseId: id(1), revision: "1", message: { id: id(3), body: originalMessage.body, authorLabel: "Fictional author", createdAt: timestamp, removed: false }, actions: [], nextCursor: null };
const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
let authFetch: () => Promise<Response>;

async function fixture(t: TestContext, mode: "report" | "detail" | "queue" = "detail", reporterPermission = true, paginationRecovered = false, reminderHarness?: { controller: SafeguardingController; query: RoomModerationQueueInput; controlled?: boolean; initialQueue?(): Promise<Response>; initialSummary?(): Promise<Response>; waitForQueue?: boolean }) {
  let virtualNow = 0;
  if (reminderHarness?.controlled) { t.mock.timers.enable({ apis: ["setTimeout"] }); t.mock.method(performance, "now", () => virtualNow); }
  const advance = async (ms: number) => { assert(reminderHarness?.controlled); await act(async () => { virtualNow += ms; t.mock.timers.tick(ms); await flush(); }); };
  const dom = new JSDOM("<html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/admin/chat-rooms/reports", pretendToBeVisual: true });
  if (paginationRecovered) dom.window.history.replaceState(null, "", "?view=safeguarding&cursor=STALE");
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLSelectElement: dom.window.HTMLSelectElement, Element: dom.window.Element, DocumentFragment: dom.window.DocumentFragment, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  let focused = true; Object.defineProperty(dom.window.document, "hasFocus", { configurable: true, value: () => focused });
  const userId = "fictional-investigator", sessionId = "fictional-session";
  const data = { user: { id: userId, role: reminderHarness?.controlled ? "admin" : undefined, name: "Investigator", email: "moderation@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }, session: { id: sessionId, userId, token: "fictional-token", expiresAt: new Date(Date.now() + 3600000), createdAt: new Date(), updatedAt: new Date() } };
  authFetch = async () => Response.json(data);
  const requests: { path: string; method: string; body: Record<string, unknown> | null; signal: AbortSignal | null | undefined }[] = [];
  const queue: RoomModerationQueue = { items: [{ ...initialDetail.case, protected: true, priority: "urgent", status: "under_review" }], total: "35", outstanding: "35", nextCursor: "v1." + "x".repeat(80), safeguarding: { outstanding: "35", unassigned: "12", urgent: "9", underReview: "7", oldestCreatedAt: timestamp, asOf: "2026-12-20T16:00:00.000Z" } };
  let queueValue: RoomModerationQueue = reminderHarness ? { ...queue, items: [], total: "0", nextCursor: null } : queue;
  let summaryResponse = reminderHarness?.initialSummary ?? (async () => Response.json({ ok: true, summary: reminderHarness?.controller.getSnapshot().summary }));
  let detail = { ...initialDetail, capabilities: { ...initialDetail.capabilities, reporterDetails: reporterPermission } };
  let respond = async (path: string, init?: RequestInit): Promise<Response> => {
    if (mode === "queue" && new URL(path, "http://localhost:3000").pathname === "/api/chat-rooms/moderation/cases") return reminderHarness?.initialQueue ? reminderHarness.initialQueue() : Response.json({ ok: true, queue: queueValue });
    if (path.endsWith("/inspect")) return Response.json({ ok: true, evidence: initialEvidence });
    if (path.endsWith("/reporter-details")) return Response.json({ ok: true, reporterDetails: { caseId: id(1), revision: "1", reports: [{ id: id(9), category: "harassment", information: "Private reporter explanation", reporterIdentityId: id(10), reporterLabel: "Protected reporter", createdAt: timestamp }], nextCursor: null } });
    if (path.endsWith("/reports")) return Response.json({ ok: true, report: { id: id(9), createdAt: timestamp, idempotent: false } });
    if (path.endsWith("/actions")) return Response.json({ ok: true, detail: { ...detail, case: { ...detail.case, revision: "2" } }, withdrawn: false });
    if (init?.method === "GET" || !init?.method) return Response.json({ ok: true, detail });
    throw new Error(`Unexpected request ${path}`);
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => { const path = String(input); if (path.includes("get-session")) return authFetch(); requests.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null, signal: init?.signal }); return path.includes("/moderation/safeguarding") ? summaryResponse() : respond(path, init); });
  const { authClient } = await import("../src/lib/auth-client");
  const atom = authClient.$store.atoms.session; atom.set({ ...atom.get(), data, error: null, isPending: false, isRefetching: false });
  const events = new Map<string, Set<(event: unknown) => void>>(), listeners = new Set<() => void>();
  let state = connectionState("connected", { connectedAt: 1 });
  const noop = () => undefined;
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => state, getServerSnapshot: () => state, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getScope: () => 0, subscribeScope: () => noop, subscribeEvent(name, listener) { const set = events.get(name) ?? new Set(); events.set(name, set); const receive = listener as (event: unknown) => void; set.add(receive); return () => { set.delete(receive); }; } };
  const { ModerationWorkspace } = await import("../src/components/chat-moderation/workspace");
  const { SafeguardingContext, SafeguardingNotificationViewport } = await import("../src/components/chat-notifications/safeguarding-alerts");
  const { MessageReportAction } = await import("../src/components/chat-moderation/report-message");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!); let unmounted = false, currentMessage = originalMessage, ready = true;
  const pauses: boolean[] = [];
  const reporting = (_messageId: string, active: boolean) => { pauses.push(active); };
  const render = () => root.render(createElement(StrictMode, null, createElement(SafeguardingContext.Provider, { value: reminderHarness?.controller ?? null }, createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId, sessionId, expiresAt: data.session.expiresAt.getTime() } }, mode !== "report" ? createElement(Fragment, null, reminderHarness ? createElement(SafeguardingNotificationViewport) : null, createElement(ModerationWorkspace, { userId, sessionId, ...(mode === "detail" ? { caseId: id(1) } : { query: reminderHarness?.query ?? { view: "safeguarding" } }), administrator: true, paginationRecovered })) : createElement(MessageReportAction, { roomId: id(2), roomName: "Fictional study room", message: currentMessage, ready, context: "original-context", userId, sessionId, reporting })))));
  await act(async () => { render(); await flush(); });
  const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => { root.unmount(); await flush(); }); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
  const initialRecoveryNotice = dom.window.document.body.textContent?.includes("The investigation list has changed.") === true;
  const document = dom.window.document;
  const eventually = async (check: () => boolean) => { const end = Date.now() + 3000; let turns = 0; while (!check() && Date.now() < end && turns++ < 300) { if (reminderHarness?.controlled) await advance(10); else await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); await flush(); }); } assert(check(), document.body.textContent ?? "UI did not become ready"); };
  if (mode === "queue" && reminderHarness?.waitForQueue !== false) await eventually(() => !!document.querySelector('[aria-label="Safeguarding summary"]'));
  if (mode === "detail") await eventually(() => !!document.querySelector("[data-case-id]"));
  const button = (label: string) => [...document.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label)!;
  const field = (label: string) => [...document.querySelectorAll("label")].find(element => element.querySelector("span")?.textContent === label)!.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input,textarea,select")!;
  const click = async (element: HTMLElement) => { assert(element, "Expected an interactive control"); await act(async () => { element.click(); await flush(); }); };
  const type = async (element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => { await act(async () => { const prototype = element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : element instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value); element.dispatchEvent(new dom.window.Event(element instanceof dom.window.HTMLSelectElement ? "change" : "input", { bubbles: true })); await flush(); }); };
  const emit = async (name: keyof ServerToClientEvents, value: unknown) => { await act(async () => { for (const listener of events.get(name) ?? []) listener(value); await flush(); }); };
  const openReport = async () => { await act(async () => { button("Message actions").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); await flush(); }); await eventually(() => !!document.querySelector('[role="menuitem"]')); await click(document.querySelector('[role="menuitem"]')!); await eventually(() => !!document.querySelector('[role="dialog"]')); };
  return { dom, document, initialRecoveryNotice, atom, data, requests, pauses, events, listeners, button, field, click, type, emit, openReport, eventually, unmount, advance,
    queue(value: RoomModerationQueue = queue) { queueValue = value; },
    summaryResponse(value: typeof summaryResponse) { summaryResponse = value; },
    async navigateQuery(value: RoomModerationQueueInput) { assert(reminderHarness); reminderHarness.query = value; await act(async () => { render(); await flush(); }); },
    response: (value: typeof respond) => { respond = value; }, detail: (value: RoomModerationCaseDetail) => { detail = value; },
    message: async (value: typeof originalMessage, available = true) => { currentMessage = value; ready = available; await act(async () => { render(); await flush(); }); },
    connection: async (connected: boolean) => { await act(async () => { state = connected ? connectionState("connected", { connectedAt: 2 }) : connectionState("reconnecting"); for (const listener of listeners) listener(); await flush(); }); },
    auth: async (kind: "uncertain" | "logout" | "switch" | "recover") => { await act(async () => { atom.set({ ...atom.get(), data: kind === "logout" || kind === "uncertain" ? undefined : kind === "switch" ? { ...data, user: { ...data.user, id: "other-account" } } : data, error: kind === "uncertain" ? { status: 503, statusText: "Temporary", message: "Temporary" } : null, isPending: false, isRefetching: false }); await flush(); }); },
    foreground: async (value: boolean) => { await act(async () => { focused = value; Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" }); dom.window.dispatchEvent(new dom.window.Event(value ? "focus" : "blur")); await flush(); }); },
  };
}

test("reported-message evidence and reporter details require separate explicit audited controls", async t => {
  const f = await fixture(t);
  assert(!f.document.body.textContent!.includes(originalMessage.body)); assert(!f.document.body.textContent!.includes("Private reporter explanation"));
  assert.equal(f.requests.filter(request => request.method === "POST").length, 0);
  await f.type(f.field("Inspection reason"), "Investigating a specific report"); await f.click(f.button("Inspect reported message"));
  assert.equal(f.document.querySelector('[aria-label="Protected message evidence"]')?.textContent?.includes(originalMessage.body), true);
  assert.equal(f.document.querySelector("script"), null); assert.equal(f.document.querySelector('[aria-label="Protected reporter details"]'), null);
  await f.type(f.field("Reporter inspection reason"), "Authorised platform investigation"); await f.click(f.button("Inspect reporter details"));
  assert(f.document.body.textContent!.includes("Private reporter explanation")); assert.equal(f.requests.filter(request => request.path.endsWith("/inspect")).length, 1); assert.equal(f.requests.filter(request => request.path.endsWith("/reporter-details")).length, 1);
  await f.unmount(); assert.equal([...f.events.values()].reduce((count, listeners) => count + listeners.size, 0), 0); assert.equal(f.listeners.size, 0);
});

test("room investigators without reporter permission have no reporter control or automatic identity request", async t => {
  const f = await fixture(t, "detail", false); assert.equal(f.button("Inspect reporter details"), undefined);
  await f.type(f.field("Inspection reason"), "Room target review"); await f.click(f.button("Inspect reported message")); assert(f.document.body.textContent!.includes(originalMessage.body)); assert(f.requests.every(request => !request.path.endsWith("/reporter-details")));
});

for (const cause of ["reset", "disconnect", "logout", "switch", "uncertain", "hidden"] as const) test(`${cause} clears protected page metadata and ignores a held evidence response`, async t => {
  const f = await fixture(t), held = deferred<Response>();
  f.response(async path => path.endsWith("/inspect") ? held.promise : Response.json({ ok: true, detail: initialDetail }));
  await f.type(f.field("Inspection reason"), "Target review"); await f.click(f.button("Inspect reported message"));
  const pending = f.requests.find(request => request.path.endsWith("/inspect"))!;
  if (cause === "reset") await f.emit("chat:moderation-changed", { version: 1, reset: true });
  else if (cause === "disconnect") await f.connection(false);
  else if (cause === "hidden") await f.foreground(false);
  else await f.auth(cause);
  assert.equal(f.document.querySelector("[data-case-id]"), null); assert.equal(f.document.querySelector('[aria-label="Protected message evidence"]'), null); assert.equal(pending.signal?.aborted, true);
  await act(async () => { held.resolve(Response.json({ ok: true, evidence: initialEvidence })); await flush(); }); assert(!f.document.body.textContent!.includes(originalMessage.body));
});

test("ordinary metadata churn preserves explicit evidence and a changed revision blocks stale confirmation", async t => {
  const f = await fixture(t); await f.type(f.field("Inspection reason"), "Review target"); await f.click(f.button("Inspect reported message"));
  await f.click(f.button("Remove message")); await f.type(f.field("Moderation reason"), "Reason before another investigator acts");
  f.detail({ ...initialDetail, case: { ...initialDetail.case, revision: "2" } }); await f.emit("chat:moderation-changed", { version: 1, reset: false });
  await f.eventually(() => f.button("Confirm removal").disabled);
  assert(f.document.body.textContent!.includes(originalMessage.body)); assert(f.document.body.textContent!.includes("This case changed")); assert.equal(f.requests.filter(request => request.path.endsWith("/actions")).length, 0);
});

for (const cause of ["disconnect", "uncertain", "hidden"] as const) test(`manual refresh cannot bypass ${cause} concealment`, async t => {
  const f = await fixture(t); t.mock.timers.enable({ apis: ["setTimeout"] });
  if (cause === "disconnect") await f.connection(false);
  else if (cause === "hidden") await f.foreground(false); else await f.auth("uncertain");
  const requests = f.requests.length; await f.click(f.button("Refresh reports"));
  await act(async () => { t.mock.timers.tick(100); await flush(); });
  assert.equal(f.requests.length, requests, "Refresh must wait for current authentication, realtime and foreground authority.");
  assert.equal(f.document.querySelector("[data-case-id]"), null);
});

test("report dialog pauses read observation, validates Other and safely retries the same report", async t => {
  const f = await fixture(t, "report"); await f.openReport(); assert.equal(f.pauses.at(-1), true);
  assert.equal(f.field("Report category").getAttribute("aria-label"), "Report category");
  assert(f.document.body.textContent!.includes(originalMessage.body)); assert.equal(f.document.querySelector("script"), null);
  await f.type(f.field("Report category"), "other"); await f.click(f.button("Submit report")); assert(f.document.body.textContent!.includes("Add some information")); assert.equal(f.requests.length, 0);
  await f.type(f.field("Additional information"), "Private fictional explanation"); f.response(async () => Response.json({}, { status: 503 })); await f.click(f.button("Submit report"));
  const original = f.requests[0].body!; assert.equal(f.field("Additional information").value, "Private fictional explanation");
  f.response(async () => Response.json({ ok: true, report: { id: id(9), createdAt: timestamp, idempotent: true } })); await f.click(f.button("Submit report"));
  assert.deepEqual(f.requests[1].body, original); assert.equal(f.pauses.at(-1), true); assert(f.document.body.textContent!.includes("Your report has been received"));
  assert(!f.document.body.textContent!.includes("Private fictional explanation")); await f.click(f.button("Close report")); assert.equal(f.pauses.at(-1), false);
});

test("Escape restores the exact report trigger after Radix completes its unmount autofocus lifecycle", async t => {
  const f = await fixture(t, "report"), trigger = f.button("Message actions"); await f.openReport();
  await act(async () => { f.field("Report category").focus(); f.document.activeElement!.dispatchEvent(new f.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await flush(); });
  await f.eventually(() => f.document.querySelector('[role="dialog"]') === null);
  await f.eventually(() => f.document.activeElement === trigger);
  assert.equal(f.pauses.at(-1), false);
});

test("report form preserves unsaved information during temporary suspension but removes obsolete target preview", async t => {
  const f = await fixture(t, "report"); await f.openReport(); await f.type(f.field("Additional information"), "Keep report draft");
  await f.message(originalMessage, false); assert.equal(f.document.querySelector('[role="dialog"]'), null);
  await f.message(originalMessage, true); assert.equal(f.field("Additional information").value, "Keep report draft");
  await f.message({ ...originalMessage, body: "This message has been removed by a moderator.", removed: true } as typeof originalMessage);
  assert.equal(f.document.querySelector('[role="dialog"]'), null); assert(!f.document.body.textContent!.includes(originalMessage.body)); assert.equal(f.pauses.at(-1), false);
});

test("local signout concealment fences report submission and recovery keeps the same unsaved information", async t => {
  const f = await fixture(t, "report"); await f.openReport(); await f.type(f.field("Additional information"), "Unsaved details");
  await act(async () => { publishLocalAuthInvalidation("suspend"); await flush(); }); assert.equal(f.document.querySelector('[role="dialog"]'), null);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); }); assert.equal(f.field("Additional information").value, "Unsaved details"); assert.equal(f.requests.length, 0);
});

for (const status of [401, 403, 404]) test(`confirmed report ${status} denial cannot be undone by a generic auth recovery signal`, async t => {
  const f = await fixture(t, "report"); await f.openReport(); await f.type(f.field("Report category"), "other"); await f.type(f.field("Additional information"), "Private draft to clear after denial");
  f.response(async () => Response.json({}, { status })); await f.click(f.button("Submit report"));
  assert.equal(f.document.querySelector('[role="dialog"]'), null); assert.equal(f.button("Message actions").disabled, true);
  await act(async () => { publishLocalAuthInvalidation("revalidate"); await flush(); });
  assert.equal(f.button("Message actions").disabled, true, "The same rejected target must remain denied for this owner; only a fresh authorised lifecycle can create another form.");
  assert(!f.document.body.textContent!.includes("Private draft to clear after denial")); assert.equal(f.requests.length, 1);
});

test("report conflict preserves the draft and explains how to recheck current conversation access", async t => {
  const f = await fixture(t, "report"); await f.openReport();
  await f.type(f.field("Report category"), "other"); await f.type(f.field("Additional information"), "Preserve these unsent report details");
  const location = f.dom.window.location.href; f.response(async () => Response.json({}, { status: 409 }));
  await f.click(f.button("Submit report"));
  assert.equal(f.field("Additional information").value, "Preserve these unsent report details"); assert.equal(f.field("Report category").value, "other");
  const alert = f.document.querySelector('[role="alert"]')?.textContent ?? "";
  assert.match(alert, /Room access or this report has changed/); assert.match(alert, /Your details are kept here/); assert.match(alert, /Reopen the conversation to check current access before trying again/);
  assert.equal(f.requests.length, 1); assert.equal(f.dom.window.location.href, location); assert.equal(f.document.querySelectorAll('[role="dialog"]').length, 1);
});


test("safeguarding cards are accessible; draft edits do not rewrite applied pagination or return context", async t => {
  const f = await fixture(t, "queue"), summary = f.document.querySelector('[aria-label="Safeguarding summary"]'); assert(summary);
  assert.match(summary.textContent!, /Counts overlap/); assert.match(summary.textContent!, /1 day, 4 hours/);
  assert.equal(summary.querySelectorAll("button").length, 4);
  const next = () => f.document.querySelector<HTMLAnchorElement>('a[href*="cursor="]')!;
  const review = () => [...f.document.querySelectorAll<HTMLAnchorElement>("a")].find(link => link.textContent === "Review case")!;
  await f.type(f.field("Report priority"), "urgent"); assert(!next().href.includes("priority=urgent"));
  assert(review().href.includes("view=safeguarding")); assert(!review().href.includes("cursor="));
  await f.click(f.button("Apply report filters")); await f.eventually(() => f.requests.some(request => request.path.includes("priority=urgent")) && !!f.document.querySelector('[aria-label="Safeguarding summary"]'));
  assert(next().href.includes("priority=urgent")); assert(f.dom.window.location.search.includes("priority=urgent"));
  const assignment = f.field("Assignment"); assert.equal(assignment.tagName, "SELECT");
  const urgent = [...f.document.querySelectorAll<HTMLButtonElement>('[aria-label="Safeguarding summary"] button')].find(button => button.textContent?.includes("Urgent outstanding"))!;
  await f.click(urgent); await f.eventually(() => f.requests.some(request => new URL(request.path, "http://localhost:3000").searchParams.get("status") === "outstanding") && !!f.document.querySelector('[aria-label="Safeguarding summary"]'));
  const applied = new URL(f.requests.at(-1)!.path, "http://localhost:3000").searchParams;
  assert.equal(applied.get("priority"), "urgent"); assert.equal(applied.get("assignment"), "all"); assert.equal(applied.get("sort"), "priority");
  assert(f.requests.every(request => !request.path.includes("/inspect") && !request.path.includes("/reporter-details")));
});
test("safeguarding reset and account switching conceal cards and fence late summary responses", async t => {
  const f = await fixture(t, "queue"), held = deferred<Response>(); f.response(async () => held.promise);
  await f.emit("chat:moderation-changed", { version: 1, reset: true });
  assert.equal(f.document.querySelector('[aria-label="Safeguarding summary"]'), null);
  await f.auth("switch"); held.resolve(Response.json({ ok: true, queue: { items: [], total: "999", outstanding: "999", nextCursor: null, safeguarding: { outstanding: "999", unassigned: "999", urgent: "999", underReview: "999", oldestCreatedAt: null, asOf: timestamp } } }));
  await act(flush); assert.equal(f.document.querySelector('[aria-label="Safeguarding summary"]'), null); assert(!f.document.body.textContent?.includes("999"));
});

test("server recovery notice survives initial loading, corrects the URL and clears on subsequent interaction", async t => {
  const f = await fixture(t, "queue", true, true);
  assert.equal(f.initialRecoveryNotice, true);
  const notice = [...f.document.querySelectorAll('[role="status"]')].find(element => element.textContent?.includes("The investigation list has changed."));
  assert(notice); assert(!notice.textContent?.includes("STALE"));
  assert.equal(f.dom.window.location.search, "?view=safeguarding");
  assert.equal(f.requests.filter(request => request.path.includes("/moderation/cases")).length, 1);
  await f.click(f.button("Apply report filters"));
  assert(!f.document.body.textContent?.includes("The investigation list has changed."));
  await f.eventually(() => !!f.document.querySelector('[aria-label="Safeguarding summary"]'));
  await f.click(f.button("Refresh reports"));
  assert(!f.document.body.textContent?.includes("The investigation list has changed."));
});

function reminderFixture() {
  let now = 0, serial = 0, calls = 0;
  const timers = new Map<number, { at: number; work(): void }>();
  let summary: SafeguardingAlertSummary = { outstanding: "35", urgent: "2", unassigned: "10", urgentUnassigned: "0", highUnassigned: "0", longRunning: "0", attention: "0", reminderStatus: "enabled", asOf: "2026-12-20T12:00:00Z", nextReminderAt: "2026-12-20T12:00:01Z", change: "a".repeat(32) };
  let respond: () => Promise<SafeguardingAlertSummary> = async () => summary;
  const clock: SafeguardingClock = { now: () => now, setTimeout(work, delay) { const id = ++serial; timers.set(id, { at: now + delay, work }); return id; }, clearTimeout(id) { timers.delete(id as number); } };
  const controller = createSafeguardingController({ clock, load: async () => { calls++; return respond(); }, claim: () => true });
  const advance = async (ms: number) => { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.work(); } await flush(); };
  return { controller, calls: () => calls, timers, summary(value: Partial<SafeguardingAlertSummary>) { summary = { ...summary, ...value }; }, advance,
    response(value: typeof respond) { respond = value; }, current: () => summary,
    async start() { controller.start(); controller.recover(); await advance(100); } };
}

function eligibleReminderQueue(priority: "high" | "urgent" = "high"): RoomModerationQueue {
  return { items: [{ ...initialDetail.case, protected: true, priority, status: "under_review" }], total: "1", outstanding: "35", nextCursor: null, safeguarding: { outstanding: "35", unassigned: "12", urgent: "9", underReview: "7", oldestCreatedAt: timestamp, asOf: "2026-12-20T12:00:05Z" } };
}

test("CHAT-R35 initial summary recovery reconciles an already loaded reminder-filtered queue", async t => {
  const s = reminderFixture();
  s.response(async () => { throw new MessagingClientError(429, 5000); });
  await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" } });
  assert.equal(f.requests.length, 1); assert.equal(s.controller.getSnapshot().access, "temporary");
  assert.match(f.document.body.textContent!, /No safeguarding cases match/);
  f.queue(eligibleReminderQueue()); s.summary({ urgent: "9", unassigned: "12", highUnassigned: "1", attention: "1", nextReminderAt: null, asOf: "2026-12-20T12:00:05Z" });
  s.response(async () => s.current());
  await act(async () => { await s.advance(4999); }); assert.equal(s.calls(), 1); assert.equal(f.requests.length, 1);
  await act(async () => { await s.advance(1); });
  await f.eventually(() => !!f.document.querySelector("[data-moderation-case]"));
  assert.equal(f.requests.length, 2); assert.equal(s.controller.getSnapshot().summary?.attention, "1");
  assert(!f.document.body.textContent!.includes("No safeguarding cases match"));
  assert.equal(s.controller.getSnapshot().notification, null, "Recovery remains a silent notification baseline");
  await act(async () => { await s.advance(60000); }); assert.equal(f.requests.length, 2); assert.equal(s.timers.size, 0);
});

for (const [reminder, category, status] of [["attention", "highUnassigned", 503], ["urgent_unassigned", "urgentUnassigned", 429], ["high_unassigned", "highUnassigned", 502], ["long_running", "longRunning", 0]] as const) test(`R35 ${reminder} initial recovery preserves the complete applied query`, async t => {
  const s = reminderFixture(); s.response(async () => { throw status ? new MessagingClientError(status, 1000) : new TypeError("Network interrupted"); });
  await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const priority = reminder === "urgent_unassigned" ? "urgent" : "high";
  const query = { view: "safeguarding", reminder, assignment: "unassigned", priority, category: "harassment", status: "under_review", sort: "oldest" } as const;
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query, controlled: true });
  assert.equal(f.requests.length, 1); f.queue(eligibleReminderQueue(priority));
  s.summary({ [category]: "1", attention: "1", nextReminderAt: null }); s.response(async () => s.current());
  await act(async () => { await s.advance(1000); }); await f.advance(100);
  assert(f.document.querySelector("[data-moderation-case]")); assert.equal(f.requests.length, 2);
  const applied = new URL(f.requests[1].path, "http://localhost:3000").searchParams;
  for (const [key, value] of Object.entries(query)) assert.equal(applied.get(key), value);
  await act(async () => { s.controller.invalidate(); s.controller.invalidate(); await s.advance(100); }); await f.advance(60000);
  assert.equal(f.requests.length, 2, "Identical reads and StrictMode renders cannot replay recovery");
  assert.equal(s.controller.getSnapshot().notification, null);
});

test("R35 a held initial queue and coincident realtime hint coalesce one recovery follow-up", async t => {
  const s = reminderFixture(); s.response(async () => { throw new MessagingClientError(429, 1000); }); await s.start();
  t.after(async () => { await act(async () => s.controller.stop()); });
  const held = deferred<Response>(); let reads = 0;
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" }, controlled: true, waitForQueue: false,
    initialQueue: async () => ++reads === 1 ? held.promise : Response.json({ ok: true, queue: eligibleReminderQueue() }) });
  await f.advance(100); assert.equal(f.requests.length, 1);
  await f.emit("chat:moderation-changed", { version: 1, reset: false });
  s.summary({ attention: "1", highUnassigned: "1", nextReminderAt: null }); s.response(async () => s.current());
  await act(async () => { await s.advance(1000); });
  held.resolve(Response.json({ ok: true, queue: { ...eligibleReminderQueue(), items: [], total: "0" } })); await act(flush);
  assert(!f.document.body.textContent!.includes("No safeguarding cases match"), "The obsolete empty response must not be published");
  await f.advance(100); assert(f.document.querySelector("[data-moderation-case]")); assert.equal(f.requests.length, 2);
  await f.advance(60000); assert.equal(f.requests.length, 2);
});

test("R35 independent summary and queue cooldowns remain enforced after initial recovery", async t => {
  const s = reminderFixture(); s.response(async () => { throw new MessagingClientError(429, 5000); }); await s.start();
  t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" }, controlled: true, waitForQueue: false,
    initialQueue: async () => Response.json({}, { status: 429, headers: { "Retry-After": "8" } }) });
  await f.advance(100); assert.equal(f.requests.length, 1);
  f.response(async () => Response.json({ ok: true, queue: eligibleReminderQueue() }));
  s.summary({ highUnassigned: "1", attention: "1", nextReminderAt: null }); s.response(async () => s.current());
  await f.advance(5000); await act(async () => { await s.advance(5000); });
  await f.advance(2999); assert.equal(f.requests.length, 1); await f.advance(1);
  assert.equal(f.requests.length, 2); assert(f.document.querySelector("[data-moderation-case]"));
});

for (const recovered of [false, true]) test(`R35 ${recovered ? "already recovered" : "ordinary initial"} summary avoids duplicate requests for a newly mounted queue`, async t => {
  const s = reminderFixture(); s.summary({ attention: "1", highUnassigned: "1", nextReminderAt: null });
  if (recovered) { s.response(async () => { throw new MessagingClientError(503); }); await s.start(); s.response(async () => s.current()); await s.advance(1000); }
  else await s.start();
  t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" }, controlled: true, initialQueue: async () => Response.json({ ok: true, queue: eligibleReminderQueue() }) });
  assert(f.document.querySelector("[data-moderation-case]")); await f.advance(60000); assert.equal(f.requests.length, 1);
});

for (const next of ["changed", "removed", "ordinary"] as const) test(`R35 ${next} query during initial recovery binds only its own initial request`, async t => {
  const s = reminderFixture(); s.response(async () => { throw new MessagingClientError(503); }); await s.start();
  t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" }, controlled: true });
  if (next === "ordinary") await f.navigateQuery({});
  else await f.navigateQuery({ view: "safeguarding", ...(next === "changed" ? { reminder: "high_unassigned", priority: "high" } : {}) });
  s.summary({ highUnassigned: "1", attention: "1", nextReminderAt: null }); s.response(async () => s.current());
  // The replacement queue begins after recovery and must use its initial read.
  await act(async () => { await s.advance(1000); }); await f.advance(100);
  const expected = 2;
  assert.equal(f.requests.length, expected); await f.advance(60000); assert.equal(f.requests.length, expected);
});

test("R35 actual room-scoped summary recovery reconciles only its complete room query", async t => {
  const s = reminderFixture(); s.summary({ nextReminderAt: null }); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const query = { view: "safeguarding", reminder: "high_unassigned", roomId: id(2), assignment: "unassigned", priority: "high", category: "harassment", status: "under_review", sort: "oldest" } as const;
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query, controlled: true,
    initialSummary: async () => Response.json({}, { status: 429, headers: { "Retry-After": "5" } }) });
  await f.eventually(() => f.document.body.textContent!.includes("reminder information is temporarily unavailable"));
  f.queue(eligibleReminderQueue()); f.summaryResponse(async () => Response.json({ ok: true, summary: { ...s.current(), highUnassigned: "1", attention: "1" } }));
  await f.advance(4999); assert.equal(f.requests.filter(r => r.path.includes("/moderation/safeguarding")).length, 1);
  await f.advance(1); await f.advance(100); assert(f.document.querySelector("[data-moderation-case]"));
  const queues = f.requests.filter(r => r.path.includes("/moderation/cases")); assert.equal(queues.length, 2);
  for (const [key, value] of Object.entries(query)) assert.equal(new URL(queues[1].path, "http://localhost:3000").searchParams.get(key), value);
  await f.advance(60000); assert.equal(f.requests.length, 4);
});

for (const end of ["switch", "logout", "unmount", "denial", "scope"] as const) test(`R35 ${end} retires an actual scoped initial recovery even when transport ignores cancellation`, async t => {
  const s = reminderFixture(); s.summary({ nextReminderAt: null }); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention", roomId: id(2) }, controlled: true,
    initialSummary: async () => Response.json({}, { status: 503 }) });
  await f.eventually(() => f.document.body.textContent!.includes("reminder information is temporarily unavailable"));
  const held = deferred<Response>(); f.summaryResponse(async () => held.promise); await f.advance(1000);
  const queues = () => f.requests.filter(r => r.path.includes("/moderation/cases")); assert.equal(queues().length, 1);
  if (end === "switch" || end === "logout") await f.auth(end);
  else if (end === "unmount") await f.unmount();
  else if (end === "scope") {
    f.summaryResponse(async () => Response.json({ ok: true, summary: s.current() }));
    await f.navigateQuery({ view: "safeguarding", reminder: "attention", roomId: id(20) }); await f.advance(100);
  } else { f.response(async () => Response.json({}, { status: 403 })); await f.emit("chat:moderation-changed", { version: 1, reset: true }); }
  held.resolve(end === "denial" ? Response.json({}, { status: 403 }) : Response.json({ ok: true, summary: { ...s.current(), attention: "999", highUnassigned: "999", outstanding: "999", unassigned: "999" } }));
  await act(flush); await f.advance(100);
  if (end === "denial") {
    // The security reset retired the older request; the current read confirms denial.
    await f.advance(100);
  }
  assert(!f.document.body.textContent!.includes("999")); assert.equal(f.document.querySelector("[data-moderation-case]"), null);
  assert.equal(queues().length, end === "scope" || end === "denial" ? 2 : 1);
});

test("CHAT-R32 a deadline alone reconciles an initially empty actual reminder workspace", async t => {
  const s = reminderFixture(); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" } });
  assert.match(f.document.body.textContent!, /No safeguarding cases match the selected filters/); assert.equal(f.requests.length, 1);
  f.queue(); s.summary({ highUnassigned: "1", attention: "1", nextReminderAt: null, asOf: "2026-12-20T12:00:01Z" });
  await act(async () => { await s.advance(1000); }); assert.equal(s.calls(), 2);
  await f.eventually(() => !!f.document.querySelector(`[data-moderation-case="${id(1)}"]`));
  assert.equal(f.requests.length, 2); assert(!f.document.body.textContent!.includes("No safeguarding cases match the selected filters"));
});

for (const [reminder, category] of [["urgent_unassigned", "urgentUnassigned"], ["high_unassigned", "highUnassigned"], ["long_running", "longRunning"]] as const) test(`R32 ${reminder} deadline reconciles the applied filters once`, async t => {
  const s = reminderFixture(); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const query = { view: "safeguarding", reminder, assignment: "unassigned", priority: "urgent", category: "harassment", status: "under_review", sort: "oldest" } as const;
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query }); assert.equal(f.requests.length, 1);
  f.queue(); s.summary({ [category]: "1", attention: "1", nextReminderAt: null });
  await act(async () => { await s.advance(1000); }); await f.eventually(() => !!f.document.querySelector("[data-moderation-case]"));
  const applied = new URL(f.requests.at(-1)!.path, "http://localhost:3000").searchParams;
  for (const [key, value] of Object.entries(query)) assert.equal(applied.get(key), value);
  assert.equal(f.requests.length, 2);
  await act(async () => { s.controller.invalidate(); await s.advance(100); });
  assert.equal(f.requests.length, 2, "Identical summary responses must not loop into queue requests");
});

test("R32 scoped deadline uses the actual summary API and controlled timer without a realtime event", async t => {
  const s = reminderFixture(); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const query = { view: "safeguarding", reminder: "attention", roomId: id(2), assignment: "unassigned", priority: "urgent", category: "harassment", status: "under_review", sort: "priority" } as const;
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query, controlled: true });
  await f.eventually(() => f.document.querySelector('[aria-label="Safeguarding attention"]')?.textContent?.includes("0 distinct") === true);
  assert.equal(f.requests.filter(request => request.path.includes("/moderation/cases")).length, 1);
  assert(f.requests.some(request => request.path.includes(`/moderation/safeguarding?roomId=${id(2)}`)));
  f.queue(); s.summary({ attention: "1", highUnassigned: "1", nextReminderAt: null });
  await f.advance(1000); await f.eventually(() => !!f.document.querySelector("[data-moderation-case]"));
  const queues = f.requests.filter(request => request.path.includes("/moderation/cases")); assert.equal(queues.length, 2);
  const params = new URL(queues.at(-1)!.path, "http://localhost:3000").searchParams;
  for (const [key, value] of Object.entries(query)) assert.equal(params.get(key), value);
  await f.advance(5000); assert.equal(f.requests.filter(request => request.path.includes("/moderation/cases")).length, 2);
});

test("R32 unchanged attention totals with changed categories still reconcile, while ordinary queues stay unaffected", async t => {
  const s = reminderFixture(); s.summary({ attention: "1", highUnassigned: "1" }); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "long_running" } });
  f.queue(); s.summary({ highUnassigned: "0", longRunning: "1", nextReminderAt: null });
  await act(async () => { await s.advance(1000); }); await f.eventually(() => !!f.document.querySelector("[data-moderation-case]")); assert.equal(f.requests.length, 2);
  await f.click(f.button("Clear reminder filter")); await f.eventually(() => f.requests.length === 3 && !!f.document.querySelector("[data-moderation-case]"));
  s.summary({ attention: "2", longRunning: "2", change: "b".repeat(32) }); await act(async () => { s.controller.invalidate(); await s.advance(100); });
  assert.equal(f.requests.length, 3, "Unfiltered moderation must not acquire summary-driven requests");
});

for (const end of ["switch", "unmount", "denial"] as const) test(`R32 ${end} retires a deferred deadline queue reconciliation`, async t => {
  const s = reminderFixture(); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" } });
  const held = deferred<Response>(); f.response(async () => end === "denial" ? Response.json({}, { status: 403 }) : held.promise);
  s.summary({ attention: "1", highUnassigned: "1", nextReminderAt: null }); await act(async () => { await s.advance(1000); });
  await f.eventually(() => f.requests.length === 2);
  assert(!f.document.body.textContent!.includes("No safeguarding cases match the selected filters"), "Obsolete empty results must be concealed during reconciliation");
  if (end === "switch") await f.auth("switch"); else if (end === "unmount") await f.unmount();
  held.resolve(Response.json({ ok: true, queue: { items: [], total: "999", outstanding: "999", nextCursor: null } })); await act(flush);
  assert(!f.document.body.textContent!.includes("999")); assert.equal(f.document.querySelector("[data-moderation-case]"), null);
});

test("combined A: deadline 429 defers manual recovery, withdraws urgency and reconciles actual reminder rows", async t => {
  const s = reminderFixture(); s.summary({ urgent: "0" }); await s.start();
  s.summary({ urgent: "1", change: "b".repeat(32) }); s.controller.invalidate(); await s.advance(100);
  t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" } });
  assert.match(f.document.querySelector('[aria-label="Safeguarding notifications"]')?.textContent ?? "", /Urgent/);
  s.response(async () => { throw new MessagingClientError(429, 5000); });
  await act(async () => { await s.advance(1000); }); const summaryCalls = s.calls();
  await act(async () => { s.controller.refresh(); await s.advance(100); }); assert.equal(s.calls(), summaryCalls); assert.equal(f.requests.length, 1);
  s.summary({ urgent: "0", outstanding: "34", attention: "1", highUnassigned: "1", change: "c".repeat(32), nextReminderAt: null }); s.response(async () => s.current());
  f.queue(); await act(async () => { await s.advance(4900); }); await f.eventually(() => !!f.document.querySelector("[data-moderation-case]"));
  assert.equal(s.calls(), summaryCalls + 1); assert.equal(f.requests.length, 2);
  assert(!f.document.querySelector('[aria-label="Safeguarding notifications"]')?.textContent?.includes("Urgent"));
});

test("combined B: a changed reminder filter owns the result after a held read and coincident realtime/deadline hints", async t => {
  const s = reminderFixture(); await s.start(); t.after(async () => { await act(async () => s.controller.stop()); });
  const f = await fixture(t, "queue", true, false, { controller: s.controller, query: { view: "safeguarding", reminder: "attention" } });
  const held = deferred<Response>(); f.response(async () => held.promise);
  await f.emit("chat:moderation-changed", { version: 1, reset: false }); await f.eventually(() => f.requests.length === 2);
  s.summary({ attention: "1", highUnassigned: "1", nextReminderAt: null }); await act(async () => { await s.advance(1000); });
  f.response(async () => Response.json({ ok: true, queue: { items: [{ ...initialDetail.case, protected: true, priority: "high" }], total: "1", outstanding: "35", nextCursor: null, safeguarding: { outstanding: "35", unassigned: "10", urgent: "2", underReview: "0", oldestCreatedAt: timestamp, asOf: timestamp } } }));
  await f.navigateQuery({ view: "safeguarding", reminder: "attention", priority: "high" });
  await f.eventually(() => !!f.document.querySelector("[data-moderation-case]"));
  held.resolve(Response.json({ ok: true, queue: { items: [], total: "999", outstanding: "999", nextCursor: null } })); await act(flush);
  assert(!f.document.body.textContent!.includes("999")); assert.equal(f.requests.length, 3);
  const query = new URL(f.requests.at(-1)!.path, "http://localhost:3000").searchParams;
  assert.equal(query.get("reminder"), "attention"); assert.equal(query.get("priority"), "high");
});
