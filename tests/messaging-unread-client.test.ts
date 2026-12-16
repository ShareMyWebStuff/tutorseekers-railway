import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { MessagingCapabilities, MessagingConversationSummary, MessagingConversationsResponse, MessagingFolder } from "../shared/messaging.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { useConversations } from "../src/hooks/messaging/use-conversations.js";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";
import { ConversationList } from "../src/components/messaging/conversation-list.js";

const capabilities: MessagingCapabilities = { canStart: true, mode: "adult", guardians: [], linkedStudents: [], message: null };
const noop = () => undefined;
let fixtureIdentity = BigInt("281474976710655");
// Equal timestamps use the repository's UUID-descending tie-break. Deterministic
// descending fixture IDs keep the read-state assertions independent of chance.
const summary = (unreadCount = "2", archived = false): MessagingConversationSummary => ({ id: `00000000-0000-4000-8000-${(fixtureIdentity--).toString(16).padStart(12, "0")}`, subject: "Fictional tutoring enquiry", conversationType: "direct", status: "active", participants: [{ userId: "tutor", name: "Fictional Tutor", role: "tutor", isCurrentUser: false }], preview: null, lastMessageAt: "2026-12-14T12:00:00Z", unreadCount, archived });
const page = (items: readonly MessagingConversationSummary[], nextCursor: string | null = null): MessagingConversationsResponse => ({ items: [...items], nextCursor, capabilities });
function deferred<Value>() {
  let resolve: (value: Value) => void = noop;
  const promise = new Promise<Value>((complete) => { resolve = complete; });
  return { promise, resolve };
}
async function flush() { for (let index = 0; index < 10; index++) await Promise.resolve(); }

async function fixture(t: TestContext, items: readonly MessagingConversationSummary[], initialFolder: MessagingFolder = "unread", nextCursor: string | null = null) {
  const selectedId = items[0]?.id ?? randomUUID();
  const url = `http://localhost:3000/messages?conversation=${selectedId}`;
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  type Options = Parameters<ReturnType<typeof createMessagingClient>["conversations"]>[0];
  const requests: Options[] = [];
  let respond: (options: Options) => Promise<MessagingConversationsResponse> = async () => page(items, nextCursor);
  const api = { ...createMessagingClient({ userId: "member", sessionId: "session" }), conversations: (options: Options) => { requests.push(options); return respond(options); } };
  let inbox!: ReturnType<typeof useConversations>;
  let drafts!: ReturnType<typeof useMessageDrafts>;
  function Probe({ folder, search }: { folder: MessagingFolder; search: string }) {
    inbox = useConversations(api, folder, search, noop);
    drafts = useMessageDrafts();
    return createElement("div", null,
      createElement(ConversationList, { items: inbox.items, selectedId, folder, search, onFolder: noop, onSearch: noop, onSelect: noop, onRefresh: inbox.refresh, loading: inbox.loading, loadingMore: inbox.loadingMore, nextCursor: inbox.nextCursor, onLoadMore: () => void inbox.loadMore(), error: inbox.error }),
      createElement("section", { "aria-label": "Selected conversation", "data-conversation": selectedId }, createElement("p", null, "Selected history stays open"), createElement("textarea", { "aria-label": "Write a reply", value: drafts.get(selectedId), onChange: noop })));
  }
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => { await unmount(); dom.window.close(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });
  const render = async (folder = initialFolder, search = "") => { await act(async () => { root.render(createElement(Probe, { folder, search })); await flush(); }); };
  await render();
  return { container, window: dom.window, selectedId, url, requests, render, unmount, get inbox() { return inbox; }, get drafts() { return drafts; }, respond: (handler: typeof respond) => { respond = handler; }, read: async (id: string, unreadCount: string, sequence = "4") => { await act(async () => { inbox.updateRead(id, unreadCount, sequence); }); } };
}

test("All keeps a fully read conversation and removes its unread badge", async (t) => {
  const item = summary(); const view = await fixture(t, [item], "all");
  await view.read(item.id, "0");
  assert.equal(view.inbox.items.length, 1);
  assert.equal(view.inbox.items[0].unreadCount, "0");
  assert.equal(view.container.querySelector('[aria-label="2 unread messages"]'), null);
});

test("Unread removes a conversation after authoritative zero without another HTTP request", async (t) => {
  const item = summary(); const view = await fixture(t, [item]);
  await view.read(item.id, "0");
  assert.deepEqual(view.inbox.items, []);
  assert.equal(view.requests.length, 1);
});

test("partially read conversations keep the exact authoritative unread count and badge", async (t) => {
  const item = summary("5"); const view = await fixture(t, [item]);
  await view.read(item.id, "2");
  assert.equal(view.inbox.items[0].unreadCount, "2");
  assert(view.container.querySelector('[aria-label="2 unread messages"]'));
});

test("Archived keeps personal archive membership when the unread count reaches zero", async (t) => {
  const item = summary("2", true); const view = await fixture(t, [item], "archived");
  await view.read(item.id, "0");
  assert.equal(view.inbox.items.length, 1);
  assert.equal(view.inbox.items[0].archived, true);
  assert.equal(view.inbox.items[0].unreadCount, "0");
});

test("the last unread row leaves a caught-up inbox while selected history, draft, URL and focus stay intact", async (t) => {
  const item = summary(); const view = await fixture(t, [item]);
  await act(async () => { view.drafts.set(item.id, "An unsent reply must stay here."); });
  const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a reply"]')!;
  composer.focus();
  await view.read(item.id, "0");
  assert(view.container.textContent?.includes("You're all caught up."));
  assert.equal(view.container.querySelector('[aria-label="Selected conversation"]')?.getAttribute("data-conversation"), item.id);
  assert.equal(view.container.querySelector("textarea"), composer);
  assert.equal(composer.value, "An unsent reply must stay here.");
  assert.equal(view.window.document.activeElement, composer);
  assert.equal(view.window.location.href, view.url);
});

test("reading one of three conversations removes only its row", async (t) => {
  const items = [summary("2"), summary("5"), summary("7")]; const view = await fixture(t, items);
  await view.read(items[1].id, "0");
  assert.deepEqual(view.inbox.items, [items[0], items[2]]);
});

for (const folder of ["all", "archived"] as const) {
  test(`a pending read callback uses current ${folder} membership after leaving Unread`, async (t) => {
    const item = summary("2", folder === "archived"); const view = await fixture(t, [item]);
    const completeRead = view.inbox.updateRead;
    await view.render(folder);
    await act(async () => { completeRead(item.id, "0", "4"); });
    assert.equal(view.inbox.items.length, 1);
    assert.equal(view.inbox.items[0].unreadCount, "0");
    assert.equal(view.inbox.items[0].archived, item.archived);
  });
}

test("an equal-cursor read acknowledgement repairs a stale All row after a read summary was cached in Unread", async (t) => {
  const item = summary("1"); const view = await fixture(t, [item]);
  const completeRead = view.inbox.updateRead;
  const draft = "Keep this authorized unsent reply across the inbox filter change.";
  await act(async () => { view.drafts.set(item.id, draft); });
  const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a reply"]')!;
  composer.focus(); composer.setSelectionRange(5, 15);
  await act(async () => {
    view.inbox.applySummary({ conversation: { ...item, unreadCount: "0", lastReadSequence: "4", readAccessGeneration: "0", canReply: true }, latestSequence: "4", matchesSearch: true }, view.inbox.key);
  });
  assert.equal(view.inbox.items.length, 0);
  // The current selected summary already learned the committed read. The
  // delayed All response is the older, authorized snapshot captured before it.
  view.respond(async () => page([item]));
  await view.render("all");
  assert.equal(view.inbox.items.length, 1);
  assert.equal(view.inbox.items[0].unreadCount, "1");
  assert(view.container.querySelector('[aria-label="1 unread messages"]'));
  const requests = view.requests.length;
  await act(async () => { completeRead(item.id, "0", "4"); });
  assert.equal(view.inbox.items.length, 1, "A read acknowledgement must retain the conversation in All.");
  assert.equal(view.inbox.items[0].unreadCount, "0", "The same authoritative cursor must repair the delayed stale All badge.");
  assert.equal(view.container.querySelector('[aria-label="1 unread messages"]'), null);
  assert.equal(view.requests.length, requests, "Applying the acknowledgement must not fetch the inbox again.");
  assert.equal(view.container.querySelector('[aria-label="Selected conversation"]')?.getAttribute("data-conversation"), item.id);
  assert.equal(view.container.querySelector("textarea"), composer);
  assert.equal(composer.value, draft);
  assert.equal(view.window.document.activeElement, composer);
  assert.equal(composer.selectionStart, 5); assert.equal(composer.selectionEnd, 15);
  assert.equal(view.window.location.href, view.url);
});

test("an equal-cursor acknowledgement after a filter change preserves a cached newer incoming unread message", async (t) => {
  const item = summary("1"); const view = await fixture(t, [item]);
  const completeRead = view.inbox.updateRead;
  const draft = "Keep my other authorized draft and the newly incoming unread message.";
  await act(async () => { view.drafts.set(item.id, draft); });
  const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a reply"]')!;
  composer.focus(); composer.setSelectionRange(3, 13);
  await act(async () => {
    view.inbox.applySummary({ conversation: { ...item, unreadCount: "0", lastReadSequence: "4", readAccessGeneration: "0", canReply: true }, latestSequence: "4", matchesSearch: true }, view.inbox.key);
  });
  const incoming = { ...item, unreadCount: "1", lastMessageAt: "2026-12-14T12:01:00Z", preview: { body: "A genuinely newer fictional incoming reply.", isOwn: false, createdAt: "2026-12-14T12:01:00Z" } };
  await act(async () => {
    view.inbox.applySummary({ conversation: { ...incoming, lastReadSequence: "4", readAccessGeneration: "0", canReply: true }, latestSequence: "5", matchesSearch: true }, view.inbox.key);
  });
  view.respond(async () => page([incoming]));
  await view.render("all");
  assert.equal(view.inbox.items[0].unreadCount, "1");
  const requests = view.requests.length;
  await act(async () => { completeRead(item.id, "0", "4"); });
  assert.equal(view.inbox.items.length, 1);
  assert.equal(view.inbox.items[0].unreadCount, "1", "An old read result must not erase a later incoming message at the same private read cursor.");
  assert.equal(view.inbox.items[0].preview?.body, incoming.preview.body);
  assert(view.container.querySelector('[aria-label="1 unread messages"]'));
  assert.equal(view.requests.length, requests);
  assert.equal(view.container.querySelector('[aria-label="Selected conversation"]')?.getAttribute("data-conversation"), item.id);
  assert.equal(view.container.querySelector("textarea"), composer);
  assert.equal(composer.value, draft);
  assert.equal(view.window.document.activeElement, composer);
  assert.equal(composer.selectionStart, 3); assert.equal(composer.selectionEnd, 13);
  assert.equal(view.window.location.href, view.url);
});

test("empty loaded unread results preserve the cursor and show continuation until the final page", async (t) => {
  const first = summary(); const second = summary("3"); const view = await fixture(t, [first], "unread", "page-two");
  view.respond(async (options) => { assert.equal(options.cursor, "page-two"); return page([second, second]); });
  await view.read(first.id, "0");
  assert.equal(view.inbox.nextCursor, "page-two");
  assert(!view.container.textContent?.includes("You're all caught up."));
  assert([...view.container.querySelectorAll("button")].some((button) => button.textContent === "Load more conversations"));
  await act(async () => { await view.inbox.loadMore(); });
  assert.deepEqual(view.inbox.items, [second]);
  await view.read(second.id, "0");
  assert(view.container.textContent?.includes("You're all caught up."));
});

for (const operation of ["refresh", "pagination"] as const) {
  test(`a stale in-flight ${operation} cannot reintroduce a conversation read after it started`, async (t) => {
    const item = summary(); const view = await fixture(t, [item], "unread", operation === "pagination" ? "more" : null);
    const pending = deferred<MessagingConversationsResponse>(); view.respond(() => pending.promise);
    let loading: Promise<void> | undefined;
    await act(async () => { if (operation === "refresh") view.inbox.refresh(); else loading = view.inbox.loadMore(); });
    await view.read(item.id, "0");
    await act(async () => { pending.resolve(page([item], "remaining")); await loading; await flush(); });
    assert.deepEqual(view.inbox.items, []);
    assert.equal(view.inbox.nextCursor, "remaining");
  });
}

test("a newer authoritative refresh can bring a previously read conversation back to Unread", async (t) => {
  const item = summary(); const view = await fixture(t, [item]);
  await view.read(item.id, "0");
  assert.equal(view.inbox.items.length, 0);
  view.respond(async () => page([{ ...item, unreadCount: "1" }]));
  await act(async () => { view.inbox.refresh(); await flush(); });
  assert.equal(view.inbox.items[0].unreadCount, "1");
});

test("read responses preserve bigint precision and ignore a lower cursor without touching another conversation", async (t) => {
  const first = summary(); const second = summary("8"); const view = await fixture(t, [first, second], "all");
  await view.read(first.id, "0", "9223372036854775807");
  await view.read(first.id, "9", "9223372036854775806");
  assert.deepEqual(view.inbox.items, [{ ...first, unreadCount: "0" }, second]);
});

test("a pre-read request for a newly chosen folder reconciles only the original conversation", async (t) => {
  const first = summary(); const second = summary("6"); const view = await fixture(t, [first, second]);
  const pending = deferred<MessagingConversationsResponse>(); view.respond(() => pending.promise);
  await view.render("all", "maths");
  await view.read(first.id, "0");
  await act(async () => { pending.resolve(page([first, second])); await flush(); });
  assert.deepEqual(view.inbox.items, [{ ...first, unreadCount: "0" }, second]);
});

test("access removal cannot be undone by a stale inbox page or an old read response", async (t) => {
  const item = summary(); const view = await fixture(t, [item], "all");
  const pending = deferred<MessagingConversationsResponse>(); view.respond(() => pending.promise);
  await act(async () => { view.inbox.refresh(); });
  await act(async () => { view.inbox.remove(item.id); });
  await view.read(item.id, "0");
  await act(async () => { pending.resolve(page([item])); await flush(); });
  assert.deepEqual(view.inbox.items, []);
});

test("filter cancellation and sign-out prevent obsolete list results from restoring private rows", async (t) => {
  const item = summary(); const view = await fixture(t, [item]);
  const obsolete = deferred<MessagingConversationsResponse>(); const current = deferred<MessagingConversationsResponse>();
  view.respond((options) => options.folder === "unread" ? obsolete.promise : current.promise);
  await act(async () => { view.inbox.refresh(); });
  await view.render("all");
  assert(view.requests[1].signal?.aborted);
  await act(async () => { obsolete.resolve(page([item])); await flush(); });
  assert.deepEqual(view.inbox.items, []);
  await view.unmount();
  await act(async () => { current.resolve(page([item])); await flush(); });
  assert.equal(view.container.textContent, "");
});

test("bounded change bookkeeping fences old inbox requests before forgetting read acknowledgements", async (t) => {
  const item = summary(); const view = await fixture(t, [item], "all", "remaining-page");
  const pending = deferred<MessagingConversationsResponse>(); view.respond(() => pending.promise);
  await act(async () => { view.inbox.refresh(); });
  await view.read(item.id, "0");
  await act(async () => { for (let index = 0; index < 300; index++) view.inbox.updateRead(randomUUID(), "0", "4"); });
  assert(view.requests[1].signal?.aborted, "A request needing forgotten reconciliation data must be cancelled");
  await act(async () => { pending.resolve(page([item])); await flush(); });
  assert.equal(view.inbox.items[0].unreadCount, "0");
  assert.equal(view.inbox.nextCursor, "remaining-page");
  assert.equal(view.inbox.loading, false);
});
