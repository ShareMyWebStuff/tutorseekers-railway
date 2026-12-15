import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingCapabilities, MessagingConversation, MessagingConversationSummaryResponse, MessagingConversationsResponse, MessagingFolder, MessagingMessage, MessagingPage } from "../shared/messaging.js";
import type { ServerToClientEvents } from "../shared/realtime/index.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { boundConversationPage, conversationBoundary, orderConversations } from "../src/lib/messaging/client/live-state.js";
import { useConversations } from "../src/hooks/messaging/use-conversations.js";
import { useConversation } from "../src/hooks/messaging/use-conversation.js";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";
import { useMessagingRealtime } from "../src/hooks/messaging/use-messaging-realtime.js";
import { RealtimeControllerProvider, type RealtimeReactController } from "../src/components/realtime/realtime-bindings.js";
import { connectionState } from "../src/lib/realtime/connection-state.js";

const caps: MessagingCapabilities = { canStart: true, mode: "adult", linkedStudents: [], guardians: [], message: null };
const noop = () => undefined;
type MessagingClientDraftAccess = ReturnType<typeof createMessagingClient>["draftAccess"];
const conversation = (id = randomUUID()): MessagingConversation => ({ id, subject: "Fictional tutoring enquiry", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: "2026-12-15T12:00:00.000000Z", unreadCount: "0", archived: false, canReply: true, readAccessGeneration: "0", lastReadSequence: "0" });
const message = (id: string, sequence: string | number, own = false): MessagingMessage => ({ id: randomUUID(), conversationId: id, sequence: String(sequence), body: `Fictional message ${sequence}`, createdAt: "2026-12-15T12:00:00.000000Z", sender: { userId: own ? "member" : "tutor", name: "Fictional member", role: own ? "student" : "tutor", isCurrentUser: own } });
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((done) => { resolve = done; }); return { promise, resolve }; }
async function flush() { for (let index = 0; index < 60; index++) await Promise.resolve(); }

async function fixture(t: TestContext, count = 3, initialFolder: MessagingFolder = "all", holdInitialList?: Promise<MessagingConversationsResponse>, holdInitialHistory?: Promise<MessagingPage<MessagingMessage>>, validateDrafts = false) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client"); const root = createRoot(dom.window.document.getElementById("root")!); const container = dom.window.document.getElementById("root")!;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const first = conversation(); const records = new Map<string, MessagingConversation>([[first.id, first]]); const messages = new Map<string, MessagingMessage[]>([[first.id, Array.from({ length: count }, (_, index) => message(first.id, index + 1))]]);
  const historyCalls: { id: string; afterSequence?: string; beforeSequence?: string; signal?: AbortSignal }[] = []; const summaryCalls: { id: string; search: string; signal?: AbortSignal }[] = []; const listCalls: { folder: MessagingFolder; search: string; signal?: AbortSignal; cursor?: string }[] = [];
  type MessageOptions = Parameters<ReturnType<typeof createMessagingClient>["messages"]>[1];
  let getMessages = async (id: string, options: MessageOptions = {}): Promise<MessagingPage<MessagingMessage>> => { const source = (messages.get(id) ?? []).filter((item) => options.afterSequence === undefined || BigInt(item.sequence) > BigInt(options.afterSequence)).filter((item) => options.beforeSequence === undefined || BigInt(item.sequence) < BigInt(options.beforeSequence)); const rows = options.afterSequence === undefined ? source.slice(-50) : source.slice(0, 50); return { items: rows, nextCursor: source.length > 50 ? (options.afterSequence === undefined ? rows[0].sequence : rows.at(-1)!.sequence) : null }; };
  let getList = async (options: { folder: MessagingFolder; search: string }): Promise<MessagingConversationsResponse> => ({ items: [...records.values()].filter((item) => options.folder === "archived" ? item.archived : !item.archived && (options.folder !== "unread" || item.unreadCount !== "0")).filter((item) => !options.search || item.subject.includes(options.search)), nextCursor: null, capabilities: caps });
  let getSummary = async (id: string, search: string): Promise<MessagingConversationSummaryResponse> => ({ conversation: records.get(id)!, matchesSearch: !search || records.get(id)!.subject.includes(search), latestSequence: messages.get(id)?.at(-1)?.sequence ?? "0" });
  const draftAccessCalls: { ids: readonly string[]; signal?: AbortSignal }[] = [];
  let getDraftAccess: MessagingClientDraftAccess = async (ids) => ({ items: ids.map((id) => ({ conversationId: id, canRead: records.has(id), readAccessGeneration: records.get(id)?.readAccessGeneration ?? null })) });
  const api = { ...createMessagingClient({ userId: "member", sessionId: "session" }), draftAccess: (ids: readonly string[], signal?: AbortSignal) => { draftAccessCalls.push({ ids, signal }); return getDraftAccess(ids, signal); }, conversation: async (id: string) => ({ conversation: records.get(id)! }), messages: (id: string, options: MessageOptions = {}) => { historyCalls.push({ id, ...options }); return historyCalls.length === 1 && holdInitialHistory ? holdInitialHistory : getMessages(id, options); }, conversations: (options: { folder: MessagingFolder; search: string; signal?: AbortSignal; cursor?: string }) => { listCalls.push(options); return listCalls.length === 1 && holdInitialList ? holdInitialList : getList(options); }, summary: (id: string, options: { search: string; signal?: AbortSignal }) => { summaryCalls.push({ id, ...options }); return getSummary(id, options.search); } };
  let state = connectionState("disabled"); const listeners = new Set<() => void>(); const events = new Map<string, Set<(payload: unknown) => void>>();
  const realtime: RealtimeReactController<ServerToClientEvents> = { start: noop, stop: noop, setAuthentication: noop, reconnect: noop, suspendForSignOut: noop, recoverAfterSignOutFailure: async () => undefined, getSnapshot: () => state, getServerSnapshot: () => state, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getScope: () => 0, subscribeScope: () => noop, subscribeEvent: (name, callback) => { const current = events.get(name) ?? new Set(); const listener = callback as (payload: unknown) => void; current.add(listener); events.set(name, current); return () => { current.delete(listener); }; } };
  let inbox!: ReturnType<typeof useConversations>; let history!: ReturnType<typeof useConversation>; let drafts!: ReturnType<typeof useMessageDrafts>; let coordinator!: ReturnType<typeof useMessagingRealtime>; const lost: string[] = []; const errors: unknown[] = [];
  const lostAccess = (id: string) => { lost.push(id); drafts.clear(id); inbox.remove(id); history.revoke(id); };
  const realtimeError = (error: unknown) => { errors.push(error); if (error instanceof MessagingClientError && error.status === 401) { drafts.clear(); inbox.invalidate(error); history.revoke(history.conversation!.id); } };
  function Probe({ id, folder, search }: { id: string | null; folder: MessagingFolder; search: string }) {
    drafts = useMessageDrafts(); inbox = useConversations(api, folder, search, noop); history = useConversation(api, id, noop, lostAccess); coordinator = useMessagingRealtime({ api, selectedId: id, inbox, history, ...(validateDrafts ? { drafts } : {}), onError: realtimeError, onLostAccess: lostAccess });
    return createElement("div", null, createElement("output", { "data-inbox": true }, inbox.items.map((item) => item.id).join(",")), createElement("ol", null, (coordinator.historyAccessMasked ? [] : history.messages).map((item) => createElement("li", { key: item.id, "data-id": item.id, "data-sequence": item.sequence }, item.body))), createElement("textarea", { key: id, "aria-label": "Draft", readOnly: validateDrafts && coordinator.pendingDraftAccess, value: id && !coordinator.pendingDraftAccess ? drafts.get(id) : "", onChange: noop }));
  }
  const render = async (id: string | null = first.id, folder = initialFolder, search = "") => { await act(async () => { root.render(createElement(RealtimeControllerProvider, { controller: realtime, authentication: { status: "authenticated", userId: "member", sessionId: "session", expiresAt: 9_000_000 } }, createElement(Probe, { id, folder, search }))); await flush(); }); };
  let mounted = true; const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await render();
  return { first, records, messages, api, draftAccessCalls, setDraftAccess: (handler: typeof getDraftAccess) => { getDraftAccess = handler; }, historyCalls, summaryCalls, listCalls, lost, errors, container, window: dom.window, render, unmount, get inbox() { return inbox; }, get history() { return history; }, get drafts() { return drafts; }, get coordinator() { return coordinator; }, setMessages: (handler: typeof getMessages) => { getMessages = handler; }, setList: (handler: typeof getList) => { getList = handler; }, setSummary: (handler: typeof getSummary) => { getSummary = handler; }, tick: async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); await flush(); }); }, emit: async (name: string, payload: unknown) => { await act(async () => { for (const listener of events.get(name) ?? []) listener(payload); await flush(); }); }, connect: async (connected: boolean) => { await act(async () => { state = connectionState(connected ? "connected" : "reconnecting", { connectedAt: connected ? Date.now() : null }); for (const listener of listeners) listener(); await flush(); }); } };
}

test("HTTP-first own replies do not advance the loaded boundary past missing incoming messages", async (t) => {
  const view = await fixture(t); const incoming = [4, 5, 6].map((sequence) => message(view.first.id, sequence)); const own = message(view.first.id, 7, true); view.messages.get(view.first.id)!.push(...incoming, own);
  await act(async () => { view.history.append(own); }); assert.equal(view.history.boundary, "3");
  await act(async () => { await view.history.reconcile("7"); });
  assert.equal(view.historyCalls.at(-1)?.afterSequence, "3"); assert.equal(view.history.boundary, "7"); assert.deepEqual(view.history.messages.map((item) => item.sequence), ["1", "2", "3", "4", "5", "6", "7"]); assert.equal(new Set(view.history.messages.map((item) => item.id)).size, 7);
});

test("socket-first and repeated out-of-order events merge persisted UUIDs exactly once", async (t) => {
  const view = await fixture(t); const added = [4, 5, 6, 7].map((sequence) => message(view.first.id, sequence, sequence === 7)); view.messages.get(view.first.id)!.push(...added);
  for (const sequence of [7, 4, 6, 7, 5]) await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: added.find((item) => item.sequence === String(sequence))!.id, sequence: String(sequence) });
  await view.tick(150); assert.equal(view.summaryCalls.length, 1); assert.equal(view.historyCalls.filter((call) => call.afterSequence !== undefined).length, 1);
  await act(async () => { view.history.append(added.at(-1)!); }); assert.equal(view.history.messages.length, 7); assert.deepEqual(view.history.messages.map((item) => item.sequence), ["1", "2", "3", "4", "5", "6", "7"]);
});

test("known missing ranges continue in bounded cycles until following-latest reaches the target", async (t) => {
  const view = await fixture(t, 1); view.messages.get(view.first.id)!.push(...Array.from({ length: 200 }, (_, index) => message(view.first.id, index + 2)));
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: view.messages.get(view.first.id)!.at(-1)!.id, sequence: "201" }); await view.tick(150);
  assert.equal(view.history.boundary, "151"); assert.equal(view.historyCalls.filter((call) => call.afterSequence).length, 3);
  await view.tick(1000); assert.equal(view.history.boundary, "201"); assert.equal(view.history.messages.length, 201); assert.equal(view.history.hasNewer, false); const calls = view.historyCalls.length; await view.tick(60_000); assert.equal(view.historyCalls.length, calls);
});

test("live work waits for older pagination and never runs a second history request concurrently", async (t) => {
  const view = await fixture(t, 100); const older = deferred<MessagingPage<MessagingMessage>>(); const existing = [...view.messages.get(view.first.id)!];
  view.setMessages(async (_id, options = {}) => options.beforeSequence ? older.promise : { items: existing.filter((item) => BigInt(item.sequence) > BigInt(options.afterSequence ?? "100")), nextCursor: null });
  let paging!: Promise<void>; await act(async () => { paging = view.history.loadPage(); });
  const incoming = message(view.first.id, 101); existing.push(incoming); view.messages.get(view.first.id)!.push(incoming);
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "101" }); await view.tick(150);
  assert.equal(view.historyCalls.filter((call) => call.afterSequence).length, 0);
  await act(async () => { older.resolve({ items: existing.slice(0, 50), nextCursor: null }); await paging; await flush(); });
  assert.equal(view.history.boundary, "101"); assert.equal(view.history.messages.length, 101);
});

test("an incoming event during initial history loading waits and catches up from the returned contiguous boundary", async (t) => {
  const initial = deferred<MessagingPage<MessagingMessage>>(); const view = await fixture(t, 3, "all", undefined, initial.promise); const old = [...view.messages.get(view.first.id)!];
  const incoming = message(view.first.id, 4); view.messages.get(view.first.id)!.push(incoming);
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" }); await view.tick(150); assert.equal(view.historyCalls.length, 1);
  await act(async () => { initial.resolve({ items: old, nextCursor: null }); await flush(); });
  assert.equal(view.history.boundary, "4"); assert.equal(view.historyCalls[1].afterSequence, "3"); assert.equal(view.history.messages.length, 4);
});

test("an HTTP send concurrent with an old refresh snapshot retains its UUID until missing predecessors load", async (t) => {
  const view = await fixture(t); const old = [...view.messages.get(view.first.id)!]; const initial = deferred<MessagingPage<MessagingMessage>>();
  view.setMessages(async (_id, options = {}) => options.afterSequence === undefined ? initial.promise : { items: view.messages.get(view.first.id)!.filter((item) => BigInt(item.sequence) > BigInt(options.afterSequence!)), nextCursor: null });
  await act(async () => { view.history.refresh(); });
  const own = message(view.first.id, 7, true); view.messages.get(view.first.id)!.push(message(view.first.id, 4), message(view.first.id, 5), message(view.first.id, 6), own); await act(async () => { view.history.append(own); });
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: own.id, sequence: "7" }); await view.tick(150);
  await act(async () => { initial.resolve({ items: old, nextCursor: null }); await flush(); });
  assert.deepEqual(view.history.messages.map((item) => item.sequence), ["1", "2", "3", "4", "5", "6", "7"]); assert.equal(view.history.messages.filter((item) => item.id === own.id).length, 1); assert.equal(view.history.boundary, "7");
});

test("protected older windows remain intact and explicit latest navigation preserves unloaded read gaps", async (t) => {
  const view = await fixture(t, 350);
  for (let page = 0; page < 6; page++) await act(async () => { await view.history.loadPage(); });
  assert.equal(view.history.messages.length, 300); assert.equal(view.history.messages[0].sequence, "1"); assert.equal(view.history.boundary, "300");
  view.history.setFollowingLatest(false); const incoming = message(view.first.id, 351); view.messages.get(view.first.id)!.push(incoming); const before = view.historyCalls.length;
  await act(async () => { assert.equal(await view.history.reconcile("351"), false); });
  assert.equal(view.historyCalls.length, before); assert.equal(view.history.messages[0].sequence, "1"); assert.equal(view.history.messages.at(-1)?.sequence, "300"); assert.equal(view.history.hasNewer, true);
  await act(async () => { await view.history.jumpToLatest(); }); assert.equal(view.history.messages.at(-1)?.sequence, "351"); assert.equal(view.history.messages.length, 50); assert.equal(view.history.readReady, false); assert.equal(view.history.nextCursor, "302");
});

test("a selected-conversation change aborts live history and obsolete results cannot replace another conversation", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingPage<MessagingMessage>>(); view.setMessages(async (_id, options = {}) => options.afterSequence ? pending.promise : { items: [], nextCursor: null });
  let refresh!: Promise<boolean | void>; await act(async () => { refresh = view.history.reconcile("4").catch(noop); });
  const call = view.historyCalls.at(-1)!; const other = conversation(); view.records.set(other.id, other); view.messages.set(other.id, []); await view.render(other.id); assert(call.signal?.aborted);
  await act(async () => { pending.resolve({ items: [message(view.first.id, 4)], nextCursor: null }); await refresh; await flush(); }); assert.equal(view.history.conversation?.id, other.id); assert.deepEqual(view.history.messages, []);
});

test("own read metadata, personal archives and drafts synchronize independently of selection and focus", async (t) => {
  const view = await fixture(t, 4, "unread"); view.records.set(view.first.id, { ...view.first, unreadCount: "2" }); await act(async () => { view.inbox.refresh(); await flush(); });
  await act(async () => { view.drafts.set(view.first.id, "Keep my multiline\nreply draft"); }); const composer = view.container.querySelector("textarea")!; composer.focus(); composer.setSelectionRange(3, 8);
  view.records.set(view.first.id, { ...view.first, lastReadSequence: "4", unreadCount: "0" });
  await view.emit("conversation:read-position-changed", { version: 1, conversationId: view.first.id, sequence: "4" }); await view.tick(150);
  assert.deepEqual(view.inbox.items, []); assert.equal(view.history.conversation?.lastReadSequence, "4"); assert.equal(view.container.querySelector("textarea"), composer); assert.equal(composer.value, "Keep my multiline\nreply draft"); assert.equal(view.window.document.activeElement, composer); assert.equal(composer.selectionStart, 3); assert.equal(composer.selectionEnd, 8);
  view.records.set(view.first.id, { ...view.first, archived: true, lastReadSequence: "4" }); await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(1000); assert.equal(view.history.conversation?.archived, true); assert.equal(composer.value, "Keep my multiline\nreply draft");
});

test("summary insertion, SQL timestamp ordering and authoritative search matches survive stale inbox snapshots", async (t) => {
  const list = deferred<MessagingConversationsResponse>(); const view = await fixture(t, 3, "all", list.promise);
  const newest = { ...conversation(), subject: "A new conversation", lastMessageAt: "2026-12-15T12:00:00.000002Z" }; view.records.set(newest.id, newest); view.messages.set(newest.id, [message(newest.id, 1)]);
  await act(async () => { await view.inbox.reconcileConversation(newest.id); });
  const boundary = conversationBoundary(view.first);
  await act(async () => { list.resolve({ items: [view.first], nextCursor: boundary, capabilities: caps }); await flush(); });
  assert.deepEqual(view.inbox.items.map((item) => item.id), [newest.id, view.first.id]); assert.equal(view.inbox.nextCursor, boundary);
  const later = { ...view.first, lastMessageAt: "2026-12-15T12:00:00.000003Z" }; view.records.set(later.id, later); await act(async () => { await view.inbox.reconcileConversation(later.id); }); assert.equal(view.inbox.items[0].id, later.id);
  await view.render(view.first.id, "all", "nonmatching"); view.setSummary(async (id) => ({ conversation: view.records.get(id)!, matchesSearch: false, latestSequence: "3" })); await act(async () => { await view.inbox.reconcileConversation(later.id); }); assert.deepEqual(view.inbox.items, []);
});

test("confirmed summary access loss clears the selected private history and draft", async (t) => {
  const view = await fixture(t); await act(async () => { view.drafts.set(view.first.id, "Private unsent draft"); }); view.setSummary(async () => { throw new MessagingClientError(404); });
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []); assert.deepEqual(view.inbox.items, []); assert.equal(view.drafts.get(view.first.id), ""); assert(view.lost.includes(view.first.id));
});

test("an older inbox response cannot undo a live preview replacement or its chronological position", async (t) => {
  const view = await fixture(t); const other = { ...conversation(), lastMessageAt: "2026-12-15T12:00:00.000002Z" }; view.records.set(other.id, other); view.messages.set(other.id, []);
  await act(async () => { view.inbox.refresh(); await flush(); });
  const pending = deferred<MessagingConversationsResponse>(); view.setList(() => pending.promise); await act(async () => { view.inbox.refresh(); });
  const current = { ...view.first, lastMessageAt: "2026-12-15T12:00:00.000003Z", preview: { body: "Current persisted preview", isOwn: false, createdAt: "2026-12-15T12:00:00.000003Z" } }; view.records.set(current.id, current);
  await act(async () => { await view.inbox.reconcileConversation(current.id); });
  await act(async () => { pending.resolve({ items: [other, view.first], nextCursor: null, capabilities: caps }); await flush(); });
  assert.equal(view.inbox.items[0].id, current.id); assert.equal(view.inbox.items[0].preview?.body, "Current persisted preview");
});

test("a delayed equal-cursor read acknowledgement cannot erase newer incoming unread metadata", async (t) => {
  const view = await fixture(t); await act(async () => { view.history.updateRead({ lastReadSequence: "3", unreadCount: "0" }); view.inbox.updateRead(view.first.id, "0", "3"); });
  const incoming = message(view.first.id, 4); view.messages.get(view.first.id)!.push(incoming); view.records.set(view.first.id, { ...view.first, lastReadSequence: "3", unreadCount: "1" });
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" }); await view.tick(150);
  await act(async () => { view.history.updateRead({ lastReadSequence: "3", unreadCount: "0" }); view.inbox.updateRead(view.first.id, "0", "3"); });
  assert.equal(view.history.conversation?.unreadCount, "1"); assert.equal(view.inbox.items[0].unreadCount, "1");
});

test("a later history refresh cannot replace a higher committed read cursor with an older snapshot", async (t) => {
  const view = await fixture(t, 10); await act(async () => { view.history.updateRead({ lastReadSequence: "10", unreadCount: "0" }); }); view.records.set(view.first.id, { ...view.first, lastReadSequence: "5", unreadCount: "5" });
  await act(async () => { await view.history.jumpToLatest(); }); assert.equal(view.history.conversation?.lastReadSequence, "10"); assert.equal(view.history.conversation?.unreadCount, "0");
});

test("a held summary for an old search cannot insert private rows into a new filtered result", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingConversationSummaryResponse>(); view.setSummary(() => pending.promise);
  let request!: Promise<unknown>; await act(async () => { request = view.inbox.reconcileConversation(view.first.id).catch(noop); }); const owned = view.summaryCalls.at(-1)!;
  await view.render(view.first.id, "all", "no match"); assert(owned.signal?.aborted);
  await act(async () => { pending.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await request; await flush(); }); assert.deepEqual(view.inbox.items, []);
});

test("a newer authorized restoration outranks an earlier removal when an old inbox snapshot arrives", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingConversationsResponse>(); view.setList(() => pending.promise);
  await act(async () => { view.inbox.refresh(); }); await act(async () => { view.inbox.remove(view.first.id); });
  const restored = { ...view.first, archived: false, preview: { body: "A new authorized reply restored this conversation", isOwn: false, createdAt: "2026-12-15T12:00:01.000000Z" }, lastMessageAt: "2026-12-15T12:00:01.000000Z" }; view.records.set(restored.id, restored); view.messages.get(restored.id)!.push(message(restored.id, 4));
  await act(async () => { await view.inbox.reconcileConversation(restored.id); });
  await act(async () => { pending.resolve({ items: [view.first], nextCursor: null, capabilities: caps }); await flush(); });
  assert.equal(view.inbox.items.length, 1); assert.equal(view.inbox.items[0].preview?.body, restored.preview.body);
});

test("a newer access removal still outranks an earlier summary when an old inbox snapshot arrives", async (t) => {
  const view = await fixture(t); const pending = deferred<MessagingConversationsResponse>(); view.setList(() => pending.promise);
  await act(async () => { view.inbox.refresh(); }); await act(async () => { await view.inbox.reconcileConversation(view.first.id); });
  await act(async () => { view.inbox.remove(view.first.id); });
  await act(async () => { pending.resolve({ items: [view.first], nextCursor: null, capabilities: caps }); await flush(); });
  assert.deepEqual(view.inbox.items, []);
});

test("reconnection reconciles current list and selected incremental history while invalid payloads do nothing", async (t) => {
  const view = await fixture(t); const before = view.summaryCalls.length; await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: randomUUID(), sequence: "01" }); await view.tick(1000); assert.equal(view.summaryCalls.length, before);
  const incoming = message(view.first.id, 4); view.messages.get(view.first.id)!.push(incoming); await view.connect(true); await view.tick(150);
  assert.equal(view.history.messages.at(-1)?.sequence, "4"); assert(view.listCalls.length > 1); assert.equal(view.historyCalls.at(-1)?.afterSequence, "3");
});

test("inbox ordering preserves microseconds, UUID ties and a bounded page with access to older results", () => {
  const first = { ...conversation("00000000-0000-0000-0000-000000000001"), lastMessageAt: "2026-12-15T12:00:00.000001Z" }; const second = { ...conversation("00000000-0000-0000-0000-000000000002"), lastMessageAt: "2026-12-15T12:00:00.000002Z" }; assert.deepEqual(orderConversations([first, second]).map((item) => item.id), [second.id, first.id]);
  assert.deepEqual(orderConversations([first, { ...second, lastMessageAt: first.lastMessageAt }]).map((item) => item.id), [second.id, first.id], "Equal PostgreSQL timestamps use UUID descending rather than insertion order.");
  const rows = Array.from({ length: 350 }, () => conversation()); const ordered = orderConversations(rows); const bounded = boundConversationPage(rows); assert.equal(bounded.length, 300); assert.deepEqual(bounded.map((item) => item.id), ordered.slice(-300).map((item) => item.id), "An older window is contiguous and keeps its adjacent edge.");
});

test("selected reconciliation survives inbox search changes without losing history or composer state", async (t) => {
  const view = await fixture(t); const held = deferred<MessagingConversationSummaryResponse>();
  await act(async () => { view.drafts.set(view.first.id, "Keep this focused draft"); });
  const composer = view.container.querySelector("textarea")!; composer.focus(); composer.setSelectionRange(4, 11);
  const incoming = message(view.first.id, 4); view.messages.get(view.first.id)!.push(incoming);
  view.setSummary((_id, search) => search === "" ? held.promise : Promise.resolve({ conversation: view.first, matchesSearch: false, latestSequence: "4" }));
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" }); await view.tick(150);
  const selected = view.summaryCalls.find((call) => call.search === "")!;
  await view.render(view.first.id, "all", "unrelated search");
  assert.equal(selected.signal?.aborted, false, "An inbox filter must not cancel selected permission/history work.");
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "4" }); await flush(); });
  await view.tick(1000);
  assert.equal(view.history.boundary, "4"); assert.deepEqual(view.inbox.items, []);
  assert.equal(view.container.querySelector("textarea"), composer); assert.equal(composer.value, "Keep this focused draft");
  assert.equal(view.window.document.activeElement, composer); assert.equal(composer.selectionStart, 4); assert.equal(composer.selectionEnd, 11);
});

test("selected permission denial still clears private data after folder and search changes", async (t) => {
  const view = await fixture(t); const held = deferred<void>();
  await act(async () => { view.drafts.set(view.first.id, "Private unsent composition"); });
  view.setSummary(async () => { await held.promise; throw new MessagingClientError(404); });
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  await view.render(view.first.id, "archived", "changed filter");
  await act(async () => { held.resolve(); await flush(); });
  assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []);
  assert.equal(view.drafts.get(view.first.id), ""); assert(view.lost.includes(view.first.id));
});

test("obsolete selected adapters cannot block another selected conversation or restore old permission metadata", async (t) => {
  const view = await fixture(t); const held = deferred<MessagingConversationSummaryResponse>();
  const other = conversation(); view.records.set(other.id, other); view.messages.set(other.id, [message(other.id, 1)]);
  view.setSummary(async (id) => id === view.first.id ? held.promise : { conversation: other, matchesSearch: true, latestSequence: view.messages.get(other.id)!.at(-1)!.sequence });
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  const obsolete = view.summaryCalls[0]; await view.render(other.id);
  const incoming = message(other.id, 2); view.messages.get(other.id)!.push(incoming);
  await view.emit("message:created", { version: 1, conversationId: other.id, messageId: incoming.id, sequence: "2" }); await view.tick(1000);
  assert.equal(obsolete.signal?.aborted, true); assert.equal(view.history.boundary, "2", "An abort-ignoring old adapter must not block current selected work.");
  await act(async () => { held.resolve({ conversation: { ...view.first, canReply: false }, matchesSearch: true, latestSequence: "3" }); await flush(); });
  assert.equal(view.history.conversation?.id, other.id); assert.equal(view.history.conversation?.canReply, true);
  assert.deepEqual(view.history.messages.map((item) => item.sequence), ["1", "2"]);
});

test("selected catch-up already loading history survives unrelated inbox key changes", async (t) => {
  const view = await fixture(t); const held = deferred<MessagingPage<MessagingMessage>>(); const incoming = message(view.first.id, 4);
  view.messages.get(view.first.id)!.push(incoming);
  view.setMessages(async (_id, options = {}) => options.afterSequence ? held.promise : { items: [], nextCursor: null });
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" }); await view.tick(150);
  const live = view.historyCalls.at(-1)!; assert.equal(live.afterSequence, "3");
  await view.render(view.first.id, "archived", "a different filter"); assert.equal(live.signal?.aborted, false);
  await act(async () => { held.resolve({ items: [incoming], nextCursor: null }); await flush(); });
  assert.equal(view.history.boundary, "4"); assert.deepEqual(view.history.messages.map((item) => item.sequence), ["1", "2", "3", "4"]);
});

test("a successful selected summary started before confirmed history denial cannot restore private previews", async (t) => {
  const view = await fixture(t, 100); const held = deferred<MessagingConversationSummaryResponse>();
  view.setSummary(() => held.promise);
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  view.setMessages(async () => { throw new MessagingClientError(404); });
  await act(async () => { await view.history.loadPage(); await flush(); }); assert.equal(view.history.unavailable, true);
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "100" }); await flush(); });
  assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []); assert.deepEqual(view.inbox.items, []);
});

test("account workspace disposal cancels selected ownership and fences late authentication failures", async (t) => {
  const view = await fixture(t); const held = deferred<void>();
  view.setSummary(async () => { await held.promise; throw new MessagingClientError(401); });
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  const selected = view.summaryCalls[0]; await view.unmount(); assert.equal(selected.signal?.aborted, true);
  await act(async () => { held.resolve(); await flush(); }); await view.tick(60_000);
  assert.equal(view.summaryCalls.length, 1); assert.deepEqual(view.lost, []); assert.deepEqual(view.errors, []); assert.equal(view.container.childNodes.length, 0);
});

test("current selected-summary401 reaches the owning authentication suspension handler", async (t) => {
  const view = await fixture(t); await act(async () => { view.drafts.set(view.first.id, "Private draft before expiry"); });
  view.setSummary(async () => { throw new MessagingClientError(401); });
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  assert.equal((view.errors[0] as MessagingClientError | undefined)?.status, 401);
  assert.equal(view.history.unavailable, true); assert.deepEqual(view.inbox.items, []); assert.equal(view.drafts.get(view.first.id), "");
});

test("a selected summary held before local archive acknowledgement cannot reinsert its old inbox row", async (t) => {
  const view = await fixture(t); const held = deferred<MessagingConversationSummaryResponse>(); view.setSummary(() => held.promise);
  await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  view.records.set(view.first.id, { ...view.first, archived: true }); await act(async () => { view.inbox.remove(view.first.id); });
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await flush(); });
  assert.deepEqual(view.inbox.items, []);
  view.setSummary(async () => ({ conversation: view.first, matchesSearch: true, latestSequence: "3" }));
  await act(async () => { await view.inbox.reconcileConversation(view.first.id); }); assert.equal((view.inbox.items as readonly { id: string }[])[0]?.id, view.first.id, "A genuinely fresh authorized restoration remains possible.");
});

test("fresh write-denial permission checks supersede old selected results and preserve readable drafts", async (t) => {
  const view = await fixture(t); const held = deferred<MessagingConversationSummaryResponse>();
  await act(async () => { view.drafts.set(view.first.id, "Keep the blocked reply draft"); });
  const composer = view.container.querySelector("textarea")!; composer.focus(); composer.setSelectionRange(3, 8);
  view.setSummary(() => held.promise); await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(150);
  const old = view.summaryCalls[0]; const readonly = { ...view.first, canReply: false };
  view.setSummary(async () => ({ conversation: readonly, matchesSearch: true, latestSequence: "3" }));
  await act(async () => { await view.coordinator.refreshConversationPermissions(view.first.id); });
  assert.equal(old.signal?.aborted, true); assert.equal(view.history.conversation?.canReply, false); assert.equal(view.history.messages.length, 3);
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await flush(); });
  assert.equal(view.history.conversation?.canReply, false); assert.equal(composer.value, "Keep the blocked reply draft");
  assert.equal(view.window.document.activeElement, composer); assert.equal(composer.selectionStart, 3); assert.equal(composer.selectionEnd, 8);
});

test("permission checks clear only confirmed read loss and preserve content on temporary errors", async (t) => {
  const view = await fixture(t); await act(async () => { view.drafts.set(view.first.id, "Retain until read loss is confirmed"); });
  view.setSummary(async () => { throw new MessagingClientError(503); });
  await act(async () => { await assert.rejects(view.coordinator.refreshConversationPermissions(view.first.id), (error: unknown) => error instanceof MessagingClientError && error.status === 503); });
  assert.equal(view.history.messages.length, 3); assert.equal(view.drafts.get(view.first.id), "Retain until read loss is confirmed"); assert.deepEqual(view.lost, []);
  view.setSummary(async () => { throw new MessagingClientError(404); });
  await act(async () => { await assert.rejects(view.coordinator.refreshConversationPermissions(view.first.id), (error: unknown) => error instanceof MessagingClientError && error.status === 404); });
  assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []); assert.equal(view.drafts.get(view.first.id), "");
});

test("pending permission refreshes share one request with realtime work and retain required history catch-up", async (t) => {
  const view = await fixture(t); const old = deferred<MessagingConversationSummaryResponse>(); const fresh = deferred<MessagingConversationSummaryResponse>(); let calls = 0;
  const incoming = message(view.first.id, 4); view.messages.get(view.first.id)!.push(incoming);
  view.setSummary(() => ++calls === 1 ? old.promise : fresh.promise);
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" }); await view.tick(150);
  let first!: Promise<void>; let repeated!: Promise<void>;
  await act(async () => { first = view.coordinator.refreshConversationPermissions(view.first.id); repeated = view.coordinator.refreshConversationPermissions(view.first.id); await flush(); });
  for (let index = 0; index < 10; index++) await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: incoming.id, sequence: "4" });
  await view.tick(5000); assert.equal(calls, 2, "The superseded request plus one shared fresh request are the only selected GETs while permission checking is pending.");
  assert.equal(view.summaryCalls[0].signal?.aborted, true); assert.equal(view.summaryCalls[1].signal?.aborted, false);
  await act(async () => { fresh.resolve({ conversation: { ...view.first, canReply: false }, matchesSearch: true, latestSequence: "4" }); await Promise.all([first, repeated]); await flush(); });
  assert.equal(view.history.boundary, "4"); assert.equal(view.history.conversation?.canReply, false); assert.equal(view.historyCalls.filter((item) => item.afterSequence).length, 1);
  await act(async () => { old.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await flush(); });
  await view.tick(1000); assert.equal(view.history.conversation?.canReply, false); assert.equal(view.historyCalls.filter((item) => item.afterSequence).length, 1);
  const settled = calls; await view.tick(60_000); assert.equal(calls, settled);
});

test("workspace access changes discard an unselected draft and preserve other authorized drafts", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  const other = conversation(); const third = conversation(); view.records.set(other.id, other); view.records.set(third.id, third);
  await act(async () => { view.drafts.set(view.first.id, "Private A", "0"); view.drafts.set(third.id, "Private C", "0"); });
  await view.render(other.id); await act(async () => view.drafts.set(other.id, "Authorized B", "0"));
  view.records.delete(view.first.id);
  await view.emit("conversation:changed", { version: 1, conversationId: null });
  assert.equal(view.drafts.isPending(view.first.id), true); assert.equal(view.drafts.get(other.id), "");
  await view.tick(150);
  assert.equal(view.drafts.ids().includes(view.first.id), false);
  assert(view.drafts.get(other.id) === "Authorized B"); assert(view.drafts.get(third.id) === "Private C");
  assert.equal(view.history.conversation?.id, other.id); assert.deepEqual(view.lost, [view.first.id]);
  assert.equal(view.draftAccessCalls.length, 1); assert.equal(view.draftAccessCalls[0].ids.length, 3);
  view.records.set(view.first.id, { ...view.first, readAccessGeneration: "1" }); await view.render(view.first.id);
  assert.equal(view.drafts.get(view.first.id), ""); await view.render(other.id); assert(view.drafts.get(other.id) === "Authorized B");
});

test("targeted draft checks do not depend on search, archive folders, or loaded rows", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const other = conversation(); view.records.set(other.id, other);
  await act(async () => { view.drafts.set(view.first.id, "Retained outside the current inbox", "0"); view.drafts.set(other.id, "Keep B", "0"); });
  await view.render(other.id, "archived", "Excluded search"); assert.equal(view.draftAccessCalls.length, 0); assert.equal(view.inbox.items.length, 0);
  view.records.delete(view.first.id); await view.emit("conversation:changed", { version: 1, conversationId: view.first.id });
  assert.equal(view.drafts.isPending(other.id), false); await view.tick(150);
  assert.deepEqual(view.draftAccessCalls.map((call) => call.ids), [[view.first.id]]);
  assert.equal(view.drafts.ids().includes(view.first.id), false); assert(view.drafts.get(other.id) === "Keep B"); assert.equal(view.history.conversation?.id, other.id);
});

test("reply-only blocks and closure preserve draft content and submission identity", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  await act(async () => view.drafts.set(view.first.id, "Authorized historical draft", "0"));
  const original = view.drafts.submission(view.first.id).clientMessageId;
  for (const status of ["active", "closed", "active"] as const) {
    view.records.set(view.first.id, { ...view.first, status, canReply: status !== "active" });
    await view.emit("conversation:changed", { version: 1, conversationId: view.first.id }); await view.tick(1000);
    assert(view.drafts.get(view.first.id) === "Authorized historical draft"); assert.equal(view.drafts.submission(view.first.id).clientMessageId, original);
  }
  assert.deepEqual(view.lost, []);
});

test("temporary draft permission errors preserve protected drafts and respect rate-limit recovery", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  await act(async () => view.drafts.set(view.first.id, "Preserve through temporary failures", "0")); const key = view.drafts.submission(view.first.id).clientMessageId;
  let calls = 0; view.setDraftAccess(async (ids) => { if (++calls === 1) throw new MessagingClientError(503); if (calls === 2) throw new MessagingClientError(429, 5000); return { items: ids.map((id) => ({ conversationId: id, canRead: true, readAccessGeneration: "0" })) }; });
  await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150);
  assert.equal(view.drafts.isPending(view.first.id), true); assert.equal(view.drafts.get(view.first.id), ""); assert.throws(() => view.drafts.submission(view.first.id), { name: "AbortError" });
  await view.tick(1000); assert.equal(calls, 2); await view.tick(4999); assert.equal(calls, 2); await view.tick(1);
  assert.equal(calls, 3); assert(view.drafts.get(view.first.id) === "Preserve through temporary failures"); assert.equal(view.drafts.submission(view.first.id).clientMessageId, key);
  await view.tick(60_000); assert.equal(calls, 3);
});

test("a delayed successful draft check cannot undo a newer revocation", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const other = conversation(); view.records.set(other.id, other);
  await act(async () => view.drafts.set(view.first.id, "Discard after the authoritative denial", "0")); await view.render(other.id);
  const held = deferred<Awaited<ReturnType<MessagingClientDraftAccess>>>(); let calls = 0;
  view.setDraftAccess(async (ids) => ++calls === 1 ? held.promise : { items: ids.map((id) => ({ conversationId: id, canRead: false, readAccessGeneration: null })) });
  await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150);
  view.records.delete(view.first.id); await view.emit("conversation:changed", { version: 1, conversationId: null });
  await act(async () => { held.resolve({ items: [{ conversationId: view.first.id, canRead: true, readAccessGeneration: "0" }] }); await flush(); });
  assert.equal(view.drafts.get(view.first.id), ""); assert.equal(view.drafts.isPending(view.first.id), true);
  await view.tick(1000); assert.equal(view.drafts.ids().includes(view.first.id), false);
  view.records.set(view.first.id, { ...view.first, readAccessGeneration: "1" }); await view.render(view.first.id); assert.equal(view.drafts.get(view.first.id), "");
});

test("rapid and disconnected revocation restoration is detected without clearing unrelated authorized drafts", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const other = conversation(); view.records.set(other.id, other);
  await act(async () => { view.drafts.set(view.first.id, "Old generation draft", "0"); view.drafts.set(other.id, "Unrelated authorized draft", "0"); });
  const original = view.drafts.submission(view.first.id).clientMessageId; await view.render(other.id);
  view.records.set(view.first.id, { ...view.first, readAccessGeneration: "2" });
  await view.connect(true); await view.tick(150);
  assert.equal(view.drafts.ids().includes(view.first.id), false); assert(view.drafts.get(other.id) === "Unrelated authorized draft");
  await view.render(view.first.id); assert.equal(view.drafts.get(view.first.id), "");
  await act(async () => view.drafts.set(view.first.id, "Newly composed authorized draft", "2"));
  assert.notEqual(view.drafts.submission(view.first.id).clientMessageId, original);
  await view.connect(false); await view.tick(1000); assert(view.drafts.get(view.first.id) === "Newly composed authorized draft");
  await view.connect(true); await view.tick(1000); assert(view.drafts.get(view.first.id) === "Newly composed authorized draft");
});

test("ordinary messages, read positions and filters do not revalidate all retained drafts", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  await act(async () => view.drafts.set(view.first.id, "Keep without redundant checks", "0"));
  await view.emit("message:created", { version: 1, conversationId: view.first.id, messageId: randomUUID(), sequence: "3" });
  await view.emit("conversation:read-position-changed", { version: 1, conversationId: view.first.id, sequence: "3" }); await view.tick(150);
  await view.render(view.first.id, "archived", "Different search"); await view.tick(1000);
  assert.equal(view.draftAccessCalls.length, 0); assert(view.drafts.get(view.first.id) === "Keep without redundant checks");
});

test("an empty selected composer remains protected until a fresh authoritative summary completes", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  const held = deferred<MessagingConversationSummaryResponse>(); view.setSummary(async () => held.promise);
  await view.emit("conversation:changed", { version: 1, conversationId: null });
  assert.equal(view.coordinator.pendingDraftAccess, true); await view.tick(150);
  assert.equal(view.draftAccessCalls.length, 0, "An empty draft map must not create a permission batch.");
  assert.equal(view.coordinator.pendingDraftAccess, true);
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await flush(); });
  assert.equal(view.coordinator.pendingDraftAccess, false);
});

test("a superseded selected permission summary cannot release a newer draft gate", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const held = deferred<MessagingConversationSummaryResponse>(); let calls = 0;
  view.setSummary(async () => ++calls === 1 ? held.promise : { conversation: view.records.get(view.first.id)!, matchesSearch: true, latestSequence: "3" });
  await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150);
  view.records.set(view.first.id, { ...view.first, readAccessGeneration: "1" });
  await view.emit("conversation:changed", { version: 1, conversationId: null });
  await act(async () => { held.resolve({ conversation: view.first, matchesSearch: true, latestSequence: "3" }); await flush(); });
  assert.equal(view.coordinator.pendingDraftAccess, true); await view.tick(1000);
  assert.equal(view.coordinator.pendingDraftAccess, false); assert.equal(view.history.conversation?.readAccessGeneration, "1");
  await act(async () => view.history.applyConversation(view.first, "3"));
  assert.equal(view.history.conversation?.readAccessGeneration, "1", "Older metadata cannot move the known read generation backwards.");
});

test("draft429 cannot delay authoritative selected denial, other messages, or reset its own retry deadline", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const other = conversation(); view.records.set(other.id, other);
  await act(async () => { view.drafts.set(view.first.id, "Discard the revoked draft", "0"); view.drafts.set(other.id, "Keep the authorized other draft", "0"); });
  let batches = 0; view.setDraftAccess(async (ids) => { if (++batches === 1) throw new MessagingClientError(429, 15_000); return { items: ids.map((id) => ({ conversationId: id, canRead: view.records.has(id), readAccessGeneration: view.records.get(id)?.readAccessGeneration ?? null })) }; });
  view.setSummary(async (id) => { const item = view.records.get(id); if (!item) throw new MessagingClientError(404); return { conversation: item, matchesSearch: true, latestSequence: view.messages.get(id)?.at(-1)?.sequence ?? "0" }; });
  view.records.delete(view.first.id); await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150);
  assert.equal(view.summaryCalls.filter((call) => call.id === view.first.id).length, 1); assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []);
  assert.equal(view.drafts.ids().includes(view.first.id), false); assert.equal(batches, 1);
  await view.render(other.id); view.messages.set(other.id, [message(other.id, "1")]);
  await view.emit("message:created", { version: 1, conversationId: other.id, messageId: view.messages.get(other.id)![0].id, sequence: "1" }); await view.tick(1000);
  assert.equal(view.history.boundary, "1"); assert.equal(batches, 1); assert.equal(view.drafts.get(other.id), "");
  await view.tick(13_999); assert.equal(batches, 1); await view.tick(1); assert.equal(batches, 2);
  assert(view.drafts.get(other.id) === "Keep the authorized other draft"); assert.equal(view.drafts.get(view.first.id), "");
});

test("a held draft response cannot block selected revocation or restore erased state after denial", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true); const other = conversation(); view.records.set(other.id, other);
  await act(async () => { view.drafts.set(view.first.id, "Never restore after denial", "0"); view.drafts.set(other.id, "Still authorized", "0"); });
  const held = deferred<Awaited<ReturnType<MessagingClientDraftAccess>>>(); let calls = 0;
  view.setDraftAccess(async (ids) => ++calls === 1 ? held.promise : { items: ids.map((id) => ({ conversationId: id, canRead: view.records.has(id), readAccessGeneration: view.records.get(id)?.readAccessGeneration ?? null })) });
  view.setSummary(async (id) => { const item = view.records.get(id); if (!item) throw new MessagingClientError(404); return { conversation: item, matchesSearch: true, latestSequence: "3" }; });
  await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150); assert.equal(calls, 1);
  view.records.delete(view.first.id); await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(1000);
  assert.equal(calls, 1); assert.equal(view.history.unavailable, true); assert.deepEqual(view.history.messages, []); assert.equal(view.drafts.ids().includes(view.first.id), false);
  await act(async () => { held.resolve({ items: [view.first.id, other.id].map((id) => ({ conversationId: id, canRead: true, readAccessGeneration: "0" })) }); await flush(); });
  await view.tick(1000); assert.equal(view.drafts.get(view.first.id), ""); assert(view.drafts.get(other.id) === "Still authorized");
});

test("selected validation failures protect history without deleting authorized memory and manual recovery releases it", async (t) => {
  const view = await fixture(t, 3, "all", undefined, undefined, true);
  await act(async () => view.drafts.set(view.first.id, "Preserve the authorized draft", "0"));
  let calls = 0; view.setSummary(async () => { calls++; throw new MessagingClientError(503); });
  await view.emit("conversation:changed", { version: 1, conversationId: null }); await view.tick(150);
  assert.equal(view.coordinator.historyAccessMasked, true); assert.equal(view.history.messages.length, 3); assert.equal(view.container.querySelectorAll("[data-id]").length, 0);
  assert.equal(view.container.querySelector("textarea")!.value, ""); assert.equal(view.lost.length, 0);
  await view.tick(1000); await view.tick(2000); await view.tick(4000); assert.equal(calls, 4);
  await view.tick(60_000); assert.equal(calls, 4); assert.equal(view.history.messages.length, 3);
  view.setSummary(async () => ({ conversation: view.first, matchesSearch: true, latestSequence: "3" }));
  await act(async () => view.coordinator.reconcile()); await view.tick(150);
  assert.equal(view.coordinator.historyAccessMasked, false); assert.equal(view.container.querySelectorAll("[data-id]").length, 3);
  assert(view.container.querySelector("textarea")!.value === "Preserve the authorized draft"); assert.equal(view.lost.length, 0);
});
