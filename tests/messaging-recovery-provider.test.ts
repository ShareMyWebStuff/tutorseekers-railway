import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingConversation, MessagingConversationSummaryResponse, MessagingMessage } from "../shared/messaging.js";
import type { MessagingSyncResponse } from "../shared/messaging-sync.js";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { createMessagingClient, type MessagingClientIdentity } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { UnreadCountBoundary, useUnreadMessageCount } from "../src/components/messaging/unread-count-bindings.js";
import { useMessagingRecovery } from "../src/components/messaging/recovery-bindings.js";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";
import { useConversations } from "../src/hooks/messaging/use-conversations.js";
import { useConversation } from "../src/hooks/messaging/use-conversation.js";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";
import { useMessagingRealtime } from "../src/hooks/messaging/use-messaging-realtime.js";
import { publishLocalAuthInvalidation } from "../src/components/realtime/auth-invalidation.js";

const id = "00000000-0000-4000-8000-000000000001";
const member = { userId: "member", sessionId: "session" };
const noop = () => undefined;
async function flush() { for (let index = 0; index < 80; index++) await Promise.resolve(); }
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((done) => { resolve = done; }); return { promise, resolve }; }
const empty = (nextCursor: string): MessagingSyncResponse => ({ version: 1, nextCursor, hasMore: false, requiresFullSync: false, changes: [] });
const head = (nextCursor = "v0"): MessagingSyncResponse => ({ ...empty(nextCursor), requiresFullSync: true });
const caps = { canStart: true, mode: "adult" as const, linkedStudents: [], guardians: [], message: null };
const conversation = (): MessagingConversation => ({ id, subject: "Fictional recovery enquiry", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: "2026-12-15T10:00:00.000Z", unreadCount: "0", archived: false, canReply: true, lastReadSequence: "0", readAccessGeneration: "0" });
const message = (sequence: number): MessagingMessage => ({ id: `00000000-0000-4000-9000-${String(sequence).padStart(12, "0")}`, conversationId: id, sequence: String(sequence), body: `Fictional recovery message ${sequence}`, createdAt: "2026-12-15T10:00:00.000Z", sender: { userId: "tutor", name: "Fictional tutor", role: "tutor", isCurrentUser: false } });

async function fixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/dashboard" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])); for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client"); const container = dom.window.document.getElementById("root")!; const root = createRoot(container);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const record = { ...conversation() }; const messages = [message(1)]; let version = 0;
  const syncCalls: { cursor?: string; signal: AbortSignal; owner: MessagingClientIdentity }[] = []; const calls: string[] = [];
  let sync = async (_owner: MessagingClientIdentity, cursor: string | undefined, signal: AbortSignal): Promise<MessagingSyncResponse> => {
    assert.equal(signal.aborted, false);
    return cursor === undefined ? head(`v${version}`) : cursor === `v${version}` ? empty(cursor) : { ...empty(`v${version}`), changes: [{ type: "conversation.changed", conversationId: id }] };
  };
  let summary = async (): Promise<MessagingConversationSummaryResponse> => ({ conversation: { ...record }, matchesSearch: true, latestSequence: messages.at(-1)!.sequence });
  let detail = async () => ({ conversation: { ...record } });
  let list = async () => ({ items: [{ ...record }], nextCursor: null, capabilities: caps });
  const api = { ...createMessagingClient(member), conversation: async () => { calls.push("detail"); return detail(); }, messages: async (_id: string, options: { afterSequence?: string; beforeSequence?: string; signal?: AbortSignal } = {}) => { calls.push(options.afterSequence === undefined ? "latest" : "after:" + options.afterSequence); const eligible = messages.filter((item) => options.afterSequence === undefined || BigInt(item.sequence) > BigInt(options.afterSequence)).filter((item) => options.beforeSequence === undefined || BigInt(item.sequence) < BigInt(options.beforeSequence)); const items = options.afterSequence === undefined ? eligible.slice(-50) : eligible.slice(0, 50); return { items, nextCursor: eligible.length > 50 ? options.afterSequence === undefined ? items[0].sequence : items.at(-1)!.sequence : null }; }, summary: async () => { calls.push("summary"); return summary(); }, conversations: async () => { calls.push("list"); return list(); }, draftAccess: async (ids: readonly string[]) => { calls.push("drafts"); return { items: ids.map((conversationId) => ({ conversationId, canRead: true, readAccessGeneration: record.readAccessGeneration })) }; } };
  const state = connectionState("disabled"); const events = new Map<string, Set<(payload: unknown) => void>>();
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => state, getServerSnapshot: () => state, subscribe: () => noop, getScope: () => 0, subscribeScope: () => noop, subscribeEvent: (name, callback) => { const listeners = events.get(name) ?? new Set(); const listener = callback as (payload: unknown) => void; listeners.add(listener); events.set(name, listeners); return () => { listeners.delete(listener); }; } };
  let inbox!: ReturnType<typeof useConversations>; let history!: ReturnType<typeof useConversation>; let drafts!: ReturnType<typeof useMessageDrafts>; let recovery!: ReturnType<typeof useMessagingRecovery>; let coordinator!: ReturnType<typeof useMessagingRealtime>;
  let recoveries = 0;
  const lost = (conversationId: string) => { drafts.clear(conversationId); inbox.remove(conversationId); history.revoke(conversationId); };
  const unavailable = () => { drafts.clear(); inbox.invalidate(); history.revoke(id); };
  function Navbar() { const value = useUnreadMessageCount(); return createElement("output", { "data-count": true }, value.unreadMessages ?? "unknown"); }
  function Workspace() {
    recovery = useMessagingRecovery(); drafts = useMessageDrafts(); inbox = useConversations(api, "all", "", noop, noop, recovery.boundaryReady); history = useConversation(api, id, noop, lost, recovery.boundaryReady); coordinator = useMessagingRealtime({ api, selectedId: id, inbox, history, drafts, onError: noop, onLostAccess: lost, onUnavailable: unavailable, onRecovered: () => { recoveries++; } });
    const pending = coordinator.pendingDraftAccess || drafts.isPending(id);
    return createElement("div", null, createElement("output", { "data-status": true }, recovery.status), createElement("ol", null, (coordinator.historyAccessMasked ? [] : history.messages).map((item) => createElement("li", { key: item.id }, item.body))), createElement("textarea", { "aria-label": "Draft", readOnly: pending, value: pending ? "" : drafts.get(id, history.conversation?.readAccessGeneration), onChange: noop }));
  }
  const load = async () => { calls.push("count"); return { unreadMessages: record.unreadCount, unreadConversations: record.unreadCount === "0" ? "0" : "1" }; };
  const synchronize = (owner: MessagingClientIdentity, cursor: string | undefined, signal: AbortSignal) => { syncCalls.push({ cursor, signal, owner }); return sync(owner, cursor, signal); };
  let confirmation = async (): Promise<MessagingClientIdentity | null> => member;
  const confirmSession = () => confirmation();
  const render = async (showWorkspace = true, identity: MessagingClientIdentity | null = member) => { await act(async () => { root.render(createElement(RealtimeControllerProvider, { controller: realtime, authentication: identity ? { status: "authenticated", ...identity, expiresAt: 9_000_000 } : { status: "unauthenticated" } }, createElement(UnreadCountBoundary, { identity, load, sync: synchronize, confirmSession }, createElement(Navbar), showWorkspace && createElement(Workspace, { key: JSON.stringify(identity) })))); await flush(); }); };
  const tick = async (milliseconds: number) => { await act(async () => { t.mock.timers.tick(milliseconds); await flush(); }); };
  const settle = async () => { for (let index = 0; index < 10; index++) await tick(250); };
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  return { api, calls, syncCalls, record, messages, container, window: dom.window, render, tick, settle, confirm: (handler: typeof confirmation) => { confirmation = handler; }, sync: (handler: typeof sync) => { sync = handler; }, summary: (handler: typeof summary) => { summary = handler; }, detail: (handler: typeof detail) => { detail = handler; }, list: (handler: typeof list) => { list = handler; }, commit(count = 1) { for (let index = 0; index < count; index++) messages.push(message(messages.length + 1)); version++; record.unreadCount = String(count); }, get recoveries() { return recoveries; }, get recovery() { return recovery; }, get inbox() { return inbox; }, get history() { return history; }, get drafts() { return drafts; }, emit: async (name: string, payload: unknown) => { await act(async () => { for (const listener of events.get(name) ?? []) listener(payload); await flush(); }); } };
}

test("real provider gates count, inbox, metadata and history HTTP behind the initial boundary", async (t) => {
  const view = await fixture(t); const boundary = deferred<MessagingSyncResponse>(); view.sync(async (_owner, cursor) => cursor === undefined ? boundary.promise : empty("v0")); await view.render(); await view.tick(5000); assert.equal(view.syncCalls.length, 1); assert.equal(view.calls.length, 0); assert.equal(view.container.querySelector("[data-count]")?.textContent, "unknown");
  await act(async () => { boundary.resolve(head()); await flush(); }); await view.settle(); assert(view.calls.includes("count")); assert(view.calls.includes("list")); assert(view.calls.includes("latest")); assert.equal(view.container.querySelectorAll("li").length, 1); assert.equal(view.syncCalls[1].cursor, "v0");
});

test("real workspace page acknowledgement waits for held selected metadata and preserves draft ownership and focus", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); await act(async () => { view.drafts.set(id, "An authorized multiline\ndraft", "0"); }); const input = view.container.querySelector("textarea")!; input.focus(); input.setSelectionRange(4, 10); view.commit(); const held = deferred<MessagingConversationSummaryResponse>(); view.summary(() => held.promise);
  const baseline = view.syncCalls.length; await act(async () => view.recovery.refresh()); await view.settle(); assert.equal(view.syncCalls.length, baseline + 1); assert.equal(view.syncCalls.at(-1)?.cursor, "v0"); assert.equal(view.history.messages.length, 1);
  await act(async () => { held.resolve({ conversation: { ...view.record }, matchesSearch: true, latestSequence: "2" }); await flush(); }); await view.settle(); assert.equal(view.history.messages.length, 2); assert.equal(view.syncCalls.at(-1)?.cursor, "v1"); assert.equal(view.drafts.get(id), "An authorized multiline\ndraft"); assert.equal(view.container.querySelector("textarea"), input); assert.equal(view.window.document.activeElement, input);
});

test("Dashboard recovery updates the shared badge with Messages closed, then a late workspace loads current state", async (t) => {
  const view = await fixture(t); await view.render(false); await view.settle(); assert.equal(view.calls.filter((call) => call === "list").length, 0); view.commit(5); await view.tick(90_000); await view.settle(); assert.equal(view.container.querySelector("[data-count]")?.textContent, "5"); assert.equal(view.calls.filter((call) => call === "list").length, 0);
  await view.render(); await view.settle(); assert.equal(view.history.messages.length, 6); assert.equal(view.inbox.items[0].unreadCount, "5");
});

test("a failed late workspace snapshot retries without a later business signal", async (t) => {
  const view = await fixture(t); await view.render(false); await view.settle(); let failures = 0; view.list(async () => { if (++failures === 1) throw new MessagingClientError(503); return { items: [{ ...view.record }], nextCursor: null, capabilities: caps }; }); await view.render(); await view.settle(); assert(failures >= 2); assert.equal(view.inbox.items.length, 1); assert.equal(view.container.querySelector("[data-status]")?.textContent, "idle");
});

test("a late workspace full snapshot repairs a commit made during it before reporting complete", async (t) => {
  const view = await fixture(t); await view.render(false); await view.settle(); let requests = 0; let committed = false;
  view.list(async () => { const snapshot = { items: [{ ...view.record }], nextCursor: null, capabilities: caps }; if (++requests >= 2 && !committed) { committed = true; view.commit(); } return snapshot; }); await view.render(); await view.settle();
  assert(committed); assert(view.syncCalls.some((call) => call.cursor === "v1"), "The commit during full snapshot did not produce a post-snapshot recovery checkpoint"); assert.equal(view.history.boundary, "2"); assert.equal(view.container.querySelector("[data-status]")?.textContent, "idle");
});

test("late workspace initial history failure is retried and clears its snapshot error without a new signal", async (t) => {
  const view = await fixture(t); await view.render(false); await view.settle(); let details = 0; view.detail(async () => { if (++details === 1) throw new MessagingClientError(503); return { conversation: { ...view.record } }; }); await view.render(); await view.settle(); await view.tick(90_000); await view.settle(); assert(details >= 2, "The failed initial history snapshot was never retried"); assert.equal(view.history.error, null); assert.equal(view.history.messages.length, 1);
});

test("full recovery cannot acknowledge an inbox snapshot started before its fresh boundary", async (t) => {
  const view = await fixture(t); const other = { ...view.record, id: "00000000-0000-4000-8000-000000000002" }; view.list(async () => ({ items: [{ ...view.record }, { ...other }], nextCursor: null, capabilities: caps })); await view.render(); await view.settle(); const stale = { items: [{ ...view.record }, { ...other }], nextCursor: null, capabilities: caps }; const held = deferred<typeof stale>(); let requests = 0;
  view.list(async () => ++requests === 1 ? held.promise : { items: [{ ...view.record }, { ...other }], nextCursor: null, capabilities: caps }); await act(async () => { view.inbox.refresh(); await flush(); }); assert.equal(requests, 1); other.unreadCount = "5"; view.sync(async (_owner, cursor) => cursor === "v0" ? head("new-boundary") : empty("new-boundary")); await act(async () => view.recovery.refresh()); await view.tick(1000); await act(async () => { held.resolve(stale); await flush(); }); await view.settle(); assert.equal(view.inbox.items.find((item) => item.id === other.id)?.unreadCount, "5"); assert(requests >= 2);
});

test("large recovery resets only the following latest window and retains first-unread navigation", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); view.commit(1000); await act(async () => view.recovery.refresh()); await view.settle(); assert.equal(view.history.messages.length, 50); assert.equal(view.history.boundary, "1001"); assert.equal(view.history.readReady, false); assert.equal(view.history.nextCursor, "952"); assert.equal(view.calls.filter((call) => call.startsWith("after:")).length, 0);
});

test("older readers retain their bounded loaded history during a large recovery", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); view.history.setFollowingLatest(false); view.commit(1000); await act(async () => view.recovery.refresh()); await view.settle(); assert(view.history.messages.length <= 300); assert.equal(view.history.messages[0].sequence, "1"); assert.equal(view.history.hasNewer, true); assert.equal(view.record.lastReadSequence, "0");
});

test("ordinary contiguous realtime messages do not start a durable HTTP cycle", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); const baseline = view.syncCalls.length; view.commit(3); for (const message of view.messages.slice(1)) await view.emit("message:created", { version: 1, conversationId: id, messageId: message.id, sequence: message.sequence }); await view.settle(); assert.equal(view.syncCalls.length, baseline); assert.equal(view.history.messages.length, 4);
});

test("a held recovery history page cannot delay a newly invalidated selected read permission", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); const held = deferred<{ items: MessagingMessage[]; nextCursor: null }>(); const original = view.api.messages; t.mock.method(view.api, "messages", async (conversationId: string, options: Parameters<typeof original>[1] = {}) => options.afterSequence ? held.promise : original(conversationId, options)); view.commit(); await act(async () => view.recovery.refresh()); await view.settle(); assert(view.calls.includes("summary"));
  view.summary(async () => { throw new MessagingClientError(404); }); await view.emit("conversation:changed", { version: 1, conversationId: id }); await view.settle(); const deniedBeforeOldHistory = view.history.unavailable; await act(async () => { held.resolve({ items: [message(2)], nextCursor: null }); await flush(); }); await view.settle(); assert.equal(deniedBeforeOldHistory, true); assert.equal(view.history.messages.length, 0);
});

test("actor-wide recovery denial clears unselected cached rows and retained draft metadata", async (t) => {
  const view = await fixture(t); const other = { ...view.record, id: "00000000-0000-4000-8000-000000000002" }; view.list(async () => ({ items: [{ ...view.record }, other], nextCursor: null, capabilities: caps })); await view.render(); await view.settle(); assert.equal(view.inbox.items.length, 2); await act(async () => view.drafts.set(other.id, "Previously authorized retained draft", "0"));
  view.sync(async () => { throw new MessagingClientError(404); }); view.summary(async () => { throw new MessagingClientError(404); }); view.list(async () => { throw new MessagingClientError(404); }); await act(async () => view.recovery.refresh()); await view.settle(); assert.equal(view.inbox.items.length, 0); assert.deepEqual(view.drafts.ids(), []);
});

test("recovery401 clears messaging cache while a fresh authentication proof remains unresolved", async (t) => {
  const view = await fixture(t); const other = { ...view.record, id: "00000000-0000-4000-8000-000000000002" }; view.list(async () => ({ items: [{ ...view.record }, other], nextCursor: null, capabilities: caps })); await view.render(); await view.settle(); await act(async () => view.drafts.set(other.id, "Private unselected draft", "0")); const authentication = deferred<MessagingClientIdentity | null>(); view.confirm(() => authentication.promise); view.sync(async () => { throw new MessagingClientError(401); }); view.summary(async () => { throw new MessagingClientError(401); }); view.list(async () => { throw new MessagingClientError(401); }); await act(async () => view.recovery.refresh()); await view.settle(); const retainedRows = view.inbox.items.length; const retainedDrafts = view.drafts.ids().length; await act(async () => { authentication.resolve(member); await flush(); }); assert.equal(retainedRows, 0); assert.equal(retainedDrafts, 0);
});

test("automatic authorized restoration releases the generic denied view only after a fresh full snapshot", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); await act(async () => view.drafts.set(id, "Must remain discarded", "0")); view.sync(async () => { throw new MessagingClientError(404); }); view.list(async () => { throw new MessagingClientError(404); }); view.summary(async () => { throw new MessagingClientError(404); }); await act(async () => view.recovery.refresh()); await view.settle(); assert.equal(view.inbox.items.length, 0); const before = view.recoveries;
  const held = deferred<{ items: MessagingConversation[]; nextCursor: null; capabilities: typeof caps }>(); view.list(() => held.promise); view.summary(async () => ({ conversation: { ...view.record }, matchesSearch: true, latestSequence: "1" })); view.sync(async (_owner, cursor) => cursor === "restored-boundary" ? empty("restored-boundary") : head("restored-boundary")); await view.tick(90_000); await view.settle(); assert.equal(view.recoveries, before); assert.equal(view.drafts.get(id), ""); await act(async () => { held.resolve({ items: [{ ...view.record }], nextCursor: null, capabilities: caps }); await flush(); }); await view.settle(); assert(view.recoveries > before); assert.equal(view.inbox.items.length, 1); assert.deepEqual(view.drafts.ids(), []);
});

test("account switching establishes a new cursor and ignores the previous account's held recovery page", async (t) => {
  const view = await fixture(t); await view.render(false); await view.settle(); const held = deferred<MessagingSyncResponse>(); view.sync(async (owner, cursor) => owner.userId === "second" ? cursor === undefined ? head("second-boundary") : empty("second-current") : held.promise); await view.render(); await view.tick(1000); const old = view.syncCalls.at(-1)!; await view.render(false, { userId: "second", sessionId: "second-session" }); await view.settle(); assert(old.signal.aborted); await act(async () => { held.resolve({ ...empty("first-private-checkpoint"), changes: [{ type: "conversation.changed", conversationId: id }] }); await flush(); }); await view.settle(); const second = view.syncCalls.filter((call) => call.owner.userId === "second"); assert.equal(second[0].cursor, undefined); assert(!second.some((call) => call.cursor === "first-private-checkpoint")); assert.equal(view.container.querySelectorAll("li").length, 0);
});

test("signout aborts an active recovery and late successful old pages cannot restore private bodies", async (t) => {
  const view = await fixture(t); await view.render(); await view.settle(); const held = deferred<MessagingSyncResponse>(); view.sync(async () => held.promise); await act(async () => view.recovery.refresh()); await view.tick(1000); const pending = view.syncCalls.at(-1)!; await act(async () => publishLocalAuthInvalidation("suspend")); assert(pending.signal.aborted); assert.equal(view.container.querySelector("[data-count]")?.textContent, "unknown"); await view.render(false, null); await act(async () => { held.resolve({ ...empty("old-private-checkpoint"), changes: [{ type: "conversation.changed", conversationId: id }] }); await flush(); }); await view.settle(); assert.equal(view.container.querySelectorAll("li").length, 0); assert.equal(view.container.querySelector("[data-count]")?.textContent, "unknown");
});
