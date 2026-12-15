import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingConversationSummary, MessagingConversationsResponse, MessagingFolder } from "../shared/messaging.js";
import { readMessagingConversationCursor } from "../shared/messaging-cursor.js";
import { boundConversationPage, compareConversationPosition, conversationBoundary, belongsToFolder, orderConversations } from "../src/lib/messaging/client/live-state.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { useConversations } from "../src/hooks/messaging/use-conversations.js";
import { createMessagingApi } from "../src/lib/messaging/api.js";

const rows = (count: number): MessagingConversationSummary[] => Array.from({ length: count }, (_, index) => ({
  id: `00000000-0000-4000-8000-${(100_000 - index).toString(16).padStart(12, "0")}`,
  subject: "Synthetic pagination enquiry", conversationType: "direct", status: "active", participants: [], preview: null,
  lastMessageAt: "2026-12-15T12:00:00.123456Z", unreadCount: "1", archived: false,
}));

test("an older-page window evicts only its newer edge instead of silently dropping middle conversations", () => {
  const all = rows(330);
  const retained = boundConversationPage(all);
  assert.equal(retained.length, 300);
  assert.deepEqual(retained.map((item) => item.id), all.slice(30).map((item) => item.id));
  assert.deepEqual(boundConversationPage([...all, ...all.slice(40, 70)]).map((item) => item.id), retained.map((item) => item.id));
});

test("invalid paging directions and inclusive seeks are rejected before database authentication", async () => {
  let authenticated = false;
  const api = createMessagingApi({ getService: async () => { authenticated = true; throw new Error("Unexpected database access"); }, trustedOrigins: () => ["http://localhost:3000"] });
  for (const query of ["direction=newer", "direction=sideways", "inclusive=true", "inclusive=unknown"]) {
    const response = await api.conversations(new Request("http://localhost:3000/api/messaging/conversations?" + query));
    assert.equal(response.status, 400);
  }
  assert.equal(authenticated, false);
});

async function flush() { for (let index = 0; index < 40; index++) await Promise.resolve(); }
async function fixture(t: TestContext, initial: readonly MessagingConversationSummary[], initialFolder: MessagingFolder = "all") {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previousGlobals = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client"); const root = createRoot(dom.window.document.getElementById("root")!);
  type Options = Parameters<ReturnType<typeof createMessagingClient>["conversations"]>[0];
  let data = [...initial]; const requests: Options[] = []; let active = 0; let peak = 0;
  const serve = (options: Options): MessagingConversationsResponse => {
    const eligible = orderConversations(data.filter((item) => belongsToFolder(item, options.folder) && item.subject.toLowerCase().includes(options.search.toLowerCase())));
    const anchor = readMessagingConversationCursor(options.cursor ?? null);
    const newer = options.direction === "newer";
    const candidates = anchor ? eligible.filter((item) => { const comparison = compareConversationPosition(item, anchor); return newer ? options.inclusive ? comparison <= 0 : comparison < 0 : options.inclusive ? comparison >= 0 : comparison > 0; }) : eligible;
    const limit = options.limit ?? 30;
    const items = newer ? candidates.slice(-limit) : candidates.slice(0, limit);
    const more = candidates.length > limit;
    return { items, nextCursor: (newer ? !!anchor : more) ? conversationBoundary(items.at(-1)) : null,
      previousCursor: (newer ? more : !!anchor) ? conversationBoundary(items[0]) : null,
      capabilities: { canStart: true, mode: "adult", guardians: [], linkedStudents: [], message: null } };
  };
  let intercept: ((options: Options, response: MessagingConversationsResponse) => Promise<MessagingConversationsResponse>) | null = null;
  const api = { ...createMessagingClient({ userId: "fixture-member", sessionId: "fixture-session" }), conversations: async (options: Options) => {
    requests.push(options); active++; peak = Math.max(peak, active);
    try { const response = serve(options); return intercept ? await intercept(options, response) : response; }
    finally { active--; }
  } };
  let inbox!: ReturnType<typeof useConversations>;
  // Stable error callback is part of the hook contract, as in the workspace.
  const noError = () => undefined;
  function StableProbe({ folder, search }: { folder: MessagingFolder; search: string }) { inbox = useConversations(api, folder, search, noError); return null; }
  const render = async (folder = initialFolder, search = "") => { await act(async () => { root.render(createElement(StableProbe, { folder, search })); await flush(); }); };
  t.after(async () => { await act(async () => root.unmount()); dom.window.close(); for (const [key, descriptor] of previousGlobals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  await render();
  return { get inbox() { return inbox; }, requests, get peak() { return peak; }, render, setData: (next: readonly MessagingConversationSummary[]) => { data = [...next]; }, intercept: (handler: typeof intercept) => { intercept = handler; },
    older: async () => { await act(async () => { await inbox.loadMore(); await flush(); }); },
    newer: async () => { await act(async () => { await inbox.loadNewer(); await flush(); }); },
    refresh: async () => { await act(async () => { inbox.refresh(); await flush(); }); },
    apply: async (item: MessagingConversationSummary, matchesSearch = true) => { await act(async () => { inbox.applySummary({ conversation: { ...item, canReply: true, readAccessGeneration: "0", lastReadSequence: "0" }, latestSequence: "2", matchesSearch }, inbox.key); }); },
  };
}

function assertWindow(items: readonly MessagingConversationSummary[], all: readonly MessagingConversationSummary[]) {
  assert(items.length <= 300);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  const order = orderConversations(all);
  const positions = items.map((item) => order.findIndex((candidate) => candidate.id === item.id));
  assert(positions.every((position) => position >= 0));
  for (let index = 1; index < positions.length; index++) assert.equal(positions[index], positions[index - 1] + 1, "A retained window discarded a middle record.");
}

for (const size of [330, 1000]) test(size + " tied-timestamp conversations remain reachable forwards and backwards with at most300 retained rows", async (t) => {
  const all = rows(size); const view = await fixture(t, all);
  const forward = new Set(view.inbox.items.map((item) => item.id)); let requests = 0;
  while (view.inbox.nextCursor) {
    assert(requests++ < Math.ceil(size / 30) + 1, "Older pagination did not terminate."); await view.older(); assertWindow(view.inbox.items, all); for (const item of view.inbox.items) forward.add(item.id);
  }
  assert.equal(forward.size, size); assert.deepEqual([...forward].sort(), all.map((item) => item.id).sort());
  const backwards = new Set(view.inbox.items.map((item) => item.id)); requests = 0;
  while (view.inbox.previousCursor) {
    assert(requests++ < Math.ceil(size / 30) + 1, "Newer pagination did not terminate."); await view.newer(); assertWindow(view.inbox.items, all); for (const item of view.inbox.items) backwards.add(item.id);
  }
  assert.equal(backwards.size, size); assert.deepEqual(view.inbox.items.map((item) => item.id), all.slice(0, 300).map((item) => item.id));
  assert.equal(view.peak, 1);
});

test("a live promotion outside an older window is reachable through its newer cursor without resetting that window", async (t) => {
  const all = rows(1000); const view = await fixture(t, all);
  for (let index = 0; index < 10; index++) await view.older();
  const first = view.inbox.items[0].id; const promoted = { ...all[150], lastMessageAt: "2026-12-15T13:00:00.000001Z" };
  const updated = all.map((item) => item.id === promoted.id ? promoted : item); view.setData(updated); await view.apply(promoted);
  assert.equal(view.inbox.items[0].id, first); assert(!view.inbox.items.some((item) => item.id === promoted.id)); assertWindow(view.inbox.items, updated);
  let pages = 0; while (view.inbox.previousCursor) { assert(pages++ < 40); await view.newer(); assertWindow(view.inbox.items, updated); }
  assert.equal(view.inbox.items[0].id, promoted.id);
});

test("refresh revalidates the current older window in bounded pages instead of jumping to newest", async (t) => {
  const all = rows(1000); const view = await fixture(t, all);
  for (let index = 0; index < 12; index++) await view.older();
  const before = view.inbox.items.map((item) => item.id); const requests = view.requests.length;
  await view.refresh();
  assert.deepEqual(view.inbox.items.map((item) => item.id), before);
  assert(view.requests.length - requests <= 3); assert(view.requests.slice(requests).every((options) => (options.limit ?? 30) <= 100));
  assert.equal(view.requests[requests].inclusive, true); assertWindow(view.inbox.items, all);
});

for (const completion of ["refresh-first", "page-first"] as const) test("a refresh supersedes an outstanding page without creating a gap: " + completion, async (t) => {
  const all = rows(330); const view = await fixture(t, all);
  for (let index = 0; index < 9; index++) await view.older();
  assert.equal(view.inbox.items.length, 300);
  let releasePage!: (response: MessagingConversationsResponse) => void;
  let releaseRefresh!: (response: MessagingConversationsResponse) => void;
  const pageGate = new Promise<MessagingConversationsResponse>((resolve) => { releasePage = resolve; });
  const refreshGate = new Promise<MessagingConversationsResponse>((resolve) => { releaseRefresh = resolve; });
  let savedPage!: MessagingConversationsResponse; let savedRefresh!: MessagingConversationsResponse;
  let heldRefresh = false;
  view.intercept(async (options, response) => {
    if (options.cursor && options.limit === undefined) { savedPage = response; return pageGate; }
    if (completion === "page-first" && !heldRefresh) { heldRefresh = true; savedRefresh = response; return refreshGate; }
    return response;
  });
  let pending!: Promise<void>; await act(async () => { pending = view.inbox.loadMore(); await flush(); });
  const added = { ...all[0], id: "00000000-0000-4000-8000-0000000186a1", lastMessageAt: "2026-12-15T13:00:00.000001Z" };
  const updated = [added, ...all]; view.setData(updated);
  await view.refresh();
  if (completion === "page-first") {
    const before = view.inbox.items.map((item) => item.id);
    await act(async () => { releasePage(savedPage); await pending; await flush(); });
    assert.deepEqual(view.inbox.items.map((item) => item.id), before, "A page superseded by the pending refresh changed its window.");
    await act(async () => { releaseRefresh(savedRefresh); await flush(); });
  } else await act(async () => { releasePage(savedPage); await pending; await flush(); });
  assertWindow(view.inbox.items, updated);
  assert.deepEqual(view.inbox.items.map((item) => item.id), updated.slice(0, 300).map((item) => item.id));
  view.intercept(null);
  const reached = new Set(view.inbox.items.map((item) => item.id));
  let pages = 0;
  while (view.inbox.nextCursor) { assert(pages++ < 4); await view.older(); assertWindow(view.inbox.items, updated); for (const item of view.inbox.items) reached.add(item.id); }
  assert.equal(reached.size, 331, "The row beside the replaced cursor must remain reachable.");
});

for (const direction of ["older", "newer"] as const) test("a live insertion cannot drop the boundary of an outstanding " + direction + " page", async (t) => {
  const all = rows(330).map((item, index) => ({ ...item, lastMessageAt: new Date(Date.UTC(2026, 11, 15, 12) - index * 1000).toISOString() }));
  const view = await fixture(t, all);
  for (let index = 0; index < (direction === "older" ? 9 : 10); index++) await view.older();
  let release!: (response: MessagingConversationsResponse) => void;
  const gate = new Promise<MessagingConversationsResponse>((resolve) => { release = resolve; });
  let saved!: MessagingConversationsResponse;
  view.intercept(async (_options, response) => { saved = response; return gate; });
  let pending!: Promise<void>; await act(async () => { pending = direction === "older" ? view.inbox.loadMore() : view.inbox.loadNewer(); await flush(); });
  const added = { ...all[0], id: "00000000-0000-4000-8000-0000000186a1", lastMessageAt: direction === "older" ? "2026-12-15T13:00:00.000001Z" : new Date(Date.UTC(2026, 11, 15, 12) - 149_500).toISOString() };
  const updated = orderConversations([added, ...all]); view.setData(updated); await view.apply(added);
  await act(async () => { release(saved); await pending; await flush(); });
  assertWindow(view.inbox.items, updated);
  view.intercept(null);
  const reached = new Set(view.inbox.items.map((item) => item.id)); let pages = 0;
  while (direction === "older" ? view.inbox.previousCursor : view.inbox.nextCursor) {
    assert(pages++ < 4); if (direction === "older") await view.newer(); else await view.older();
    assertWindow(view.inbox.items, updated); for (const item of view.inbox.items) reached.add(item.id);
  }
  assert.equal(reached.size, 331);
});

test("a cancelled page settling after refresh cannot release the current page's concurrency guard", async (t) => {
  const all = rows(330); const view = await fixture(t, all);
  const held: { response: MessagingConversationsResponse; release: (response: MessagingConversationsResponse) => void }[] = [];
  view.intercept(async (options, response) => {
    if (options.limit !== undefined) return response;
    return new Promise<MessagingConversationsResponse>((release) => { held.push({ response, release }); });
  });
  let obsolete!: Promise<void>; let current!: Promise<void>;
  await act(async () => { obsolete = view.inbox.loadMore(); await flush(); });
  await view.refresh();
  await act(async () => { current = view.inbox.loadMore(); await flush(); });
  assert.equal(held.length, 2);
  await act(async () => { held[0].release(held[0].response); await obsolete; await flush(); });
  const requests = view.requests.length;
  await act(async () => { await view.inbox.loadMore(); await flush(); });
  assert.equal(view.requests.length, requests, "An obsolete page must not allow another page beside the active one.");
  await act(async () => { held[1].release(held[1].response); await current; await flush(); });
  assertWindow(view.inbox.items, all); assert.equal(view.inbox.items.length, 60); assert.equal(view.inbox.loadingMore, false);
});

test("archived and unread folder changes retain complete reversible pagination", async (t) => {
  const all = rows(1000).map((item, index) => ({ ...item, archived: index % 2 === 0, unreadCount: index % 3 === 0 ? "0" : "1" }));
  const view = await fixture(t, all, "archived");
  for (const folder of ["archived", "unread", "all"] as const) {
    await view.render(folder); const eligible = all.filter((item) => belongsToFolder(item, folder)); const seen = new Set(view.inbox.items.map((item) => item.id)); let pages = 0;
    while (view.inbox.nextCursor) { assert(pages++ < 40); await view.older(); assertWindow(view.inbox.items, eligible); for (const item of view.inbox.items) seen.add(item.id); }
    assert.equal(seen.size, eligible.length);
  }
});

test("an obsolete older-page response cannot append to a different search", async (t) => {
  const all = rows(330).map((item, index) => ({ ...item, subject: index < 300 ? "Maths enquiry" : "Physics enquiry" }));
  const view = await fixture(t, all); let release!: (value: MessagingConversationsResponse) => void;
  const gate = new Promise<MessagingConversationsResponse>((resolve) => { release = resolve; }); let saved!: MessagingConversationsResponse;
  view.intercept(async (options, response) => { if (options.cursor && options.search === "") { saved = response; return gate; } return response; });
  let pending!: Promise<void>; await act(async () => { pending = view.inbox.loadMore(); await flush(); });
  await view.render("all", "Physics");
  await act(async () => { release(saved); await pending; await flush(); });
  assert.deepEqual(view.inbox.items.map((item) => item.id), all.slice(300).map((item) => item.id));
  assert.equal(view.inbox.previousCursor, null); assert.equal(view.inbox.nextCursor, null);
});

test("marker eviction fences a selected summary whose newer read marker is no longer retained", async (t) => {
  const all = rows(330); const view = await fixture(t, all, "unread");
  const version = view.inbox.getProjectionVersion(); const key = view.inbox.key;
  await act(async () => { for (let index = 0; index <= 301; index++) view.inbox.updateRead(all[index].id, "0", "1"); });
  let accepted = true;
  await act(async () => { accepted = view.inbox.applySummary({ conversation: { ...all[0], canReply: true, readAccessGeneration: "0", lastReadSequence: "0" }, matchesSearch: true, latestSequence: "1" }, key, version); });
  assert.equal(accepted, false); assert(!view.inbox.items.some((item) => item.id === all[0].id));
});

test("access removal discards cached private summary DTOs while preserving read fences and fresh authorized restoration", async (t) => {
  const all = rows(30); const view = await fixture(t, all);
  let revoked = false;
  const privateConversation = { ...all[0], canReply: true, readAccessGeneration: "0", get lastReadSequence() { assert.equal(revoked, false, "A revoked private summary was retained and reused."); return "0"; } };
  await act(async () => { view.inbox.applySummary({ conversation: privateConversation, matchesSearch: true, latestSequence: "2" }, view.inbox.key); view.inbox.remove(all[0].id); });
  revoked = true;
  await act(async () => view.inbox.updateRead(all[0].id, "0", "2"));
  assert(!view.inbox.items.some((item) => item.id === all[0].id));
  let accepted = false;
  await act(async () => { accepted = view.inbox.applySummary({ conversation: { ...all[0], subject: "Fresh authorized summary", canReply: true, readAccessGeneration: "0", lastReadSequence: "0" }, matchesSearch: true, latestSequence: "2" }, view.inbox.key); });
  assert.equal(accepted, true);
  assert.equal(view.inbox.items.find((item) => item.id === all[0].id)?.subject, "Fresh authorized summary");
  assert.equal(view.inbox.items.find((item) => item.id === all[0].id)?.unreadCount, "0");
});

test("explicit inbox invalidation fences independent summaries started before cached state was cleared", async (t) => {
  const all = rows(30); const view = await fixture(t, all);
  const version = view.inbox.getProjectionVersion(); const key = view.inbox.key;
  await act(async () => view.inbox.invalidate());
  let accepted = true;
  await act(async () => { accepted = view.inbox.applySummary({ conversation: { ...all[0], canReply: true, readAccessGeneration: "0", lastReadSequence: "0" }, matchesSearch: true, latestSequence: "1" }, key, version); });
  assert.equal(accepted, false); assert.equal(view.inbox.items.length, 0);
});
