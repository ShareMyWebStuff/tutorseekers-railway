import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { act, createElement, StrictMode, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import type { MessagingCapabilities, MessagingConversation, MessagingMessage, MessagingPage } from "../shared/messaging.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError, safeErrorMessage } from "../src/lib/messaging/client/errors.js";
import { contiguousDisplayedSequence } from "../src/lib/messaging/client/read-progress.js";
import { useRequestScope } from "../src/hooks/messaging/use-request-scope.js";
import { useMessageDrafts } from "../src/hooks/messaging/use-message-drafts.js";
import { useConversation } from "../src/hooks/messaging/use-conversation.js";
import { useConversations } from "../src/hooks/messaging/use-conversations.js";

const identity = { userId: "member", sessionId: "session" };
const capabilities: MessagingCapabilities = { canStart: true, mode: "adult", linkedStudents: [], guardians: [], message: null };
function deferred<Value>() {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<Value>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}
function conversation(id = randomUUID(), subject = "A tutoring enquiry"): MessagingConversation {
  return { id, subject, conversationType: "direct", status: "active", participants: [{ userId: "tutor", name: "Fictional Tutor", role: "tutor", isCurrentUser: false }],
    preview: null, lastMessageAt: "2026-12-14T12:00:00.000000Z", unreadCount: "2", archived: false, canReply: true, readAccessGeneration: "0", lastReadSequence: "0" };
}
function message(conversationId: string, sequence = "1"): MessagingMessage {
  return { id: randomUUID(), conversationId, sequence, body: "A fictional tutoring reply", createdAt: "2026-12-14T12:00:00.000000Z", sender: { userId: "member", name: "Fictional Member", role: "student", isCurrentUser: true } };
}
function incomingMessage(conversationId: string, sequence: string): MessagingMessage {
  const own = message(conversationId, sequence);
  return { ...own, sender: { ...own.sender, userId: "tutor", role: "tutor", isCurrentUser: false } };
}
async function flush() { for (let index = 0; index < 8; index++) await Promise.resolve(); }

test("a displayed own reply cannot skip unloaded incoming history", () => {
  const id = randomUUID();
  const history = [incomingMessage(id, "1"), message(id, "3")];
  assert.equal(contiguousDisplayedSequence(history, "0", new Set(["1", "3"]), true), "1");
  assert.equal(contiguousDisplayedSequence([message(id, "51")], "0", new Set(["51"]), true), "0");
});

test("only visible incoming messages advance the contiguous read cursor", () => {
  const id = randomUUID();
  const history = [message(id, "1"), incomingMessage(id, "2"), incomingMessage(id, "3"), message(id, "4")];
  assert.equal(contiguousDisplayedSequence(history, "0", new Set(["3"]), true), "1");
  assert.equal(contiguousDisplayedSequence(history, "0", new Set(["2"]), true), "2");
  assert.equal(contiguousDisplayedSequence(history, "0", new Set(["2", "3"]), true), "4");
});

test("read progress preserves exact canonical 64-bit sequences beyond Number precision", () => {
  const id = randomUUID();
  const history = [incomingMessage(id, "9223372036854775806"), message(id, "9223372036854775807")];
  assert.equal(contiguousDisplayedSequence(history, "9223372036854775805", new Set(["9223372036854775806"]), true), "9223372036854775807");
  assert.equal(contiguousDisplayedSequence(history, "9223372036854775805", new Set(), true), "9223372036854775805");
});

test("read progress remains unchanged before readiness or without a new displayed sequence", () => {
  const id = randomUUID();
  assert.equal(contiguousDisplayedSequence([incomingMessage(id, "8")], "7", new Set(["8"]), false), "7");
  assert.equal(contiguousDisplayedSequence([], "7", new Set(["8"]), true), "7");
  assert.equal(contiguousDisplayedSequence([message(id, "6"), incomingMessage(id, "7")], "7", new Set(), true), "7");
});

async function domFixture(t: TestContext) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost:3000/messages" });
  const globals = { window: dom.window, self: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => root.unmount()); } };
  t.after(async () => {
    await unmount(); dom.window.close();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  return { container, window: dom.window, unmount, render: async (children: ReactNode) => { await act(async () => root.render(children)); } };
}

test("messaging fetches use same-origin/no-store, identity hints and encoded private search headers", async (t) => {
  const calls: { url: string; options: RequestInit }[] = [];
  const item = conversation();
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options: RequestInit = {}) => {
    calls.push({ url: String(url), options });
    return Response.json({ items: [], nextCursor: null, capabilities });
  });
  const api = createMessagingClient(identity);
  const term = "π × r² tutoring %";
  await api.conversations({ folder: "unread", search: term });
  await api.recipients({ search: term, guardianUserId: "guardian", studentUserId: "student" });
  for (const call of calls) {
    assert.equal(call.options.credentials, "same-origin");
    assert.equal(call.options.cache, "no-store");
    const headers = new Headers(call.options.headers);
    assert.equal(headers.get("X-Messaging-Expected-User"), identity.userId);
    assert.equal(headers.get("X-Messaging-Expected-Session"), identity.sessionId);
    assert.equal(headers.get("X-Messaging-Search"), encodeURIComponent(term));
    assert.doesNotMatch(call.url, /tutoring|%CF%80|search=|q=/);
    assert.equal(call.options.body, undefined);
  }
  assert(calls[0].url.includes("folder=unread"));
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, options: RequestInit = {}) => {
    calls.push({ url: String(url), options }); return Response.json({ message: message(item.id), idempotent: false });
  });
  const body = "A fictional private draft with 3 < 5";
  const key = randomUUID();
  await api.send(item.id, { body, clientMessageId: key });
  const submission = calls.at(-1)!;
  assert.equal(submission.options.method, "POST");
  assert.deepEqual(JSON.parse(String(submission.options.body)), { body, clientMessageId: key });
  assert(!submission.url.includes(body));
  assert.equal(new Headers(submission.options.headers).get("Content-Type"), "application/json");
});

test("malformed private responses yield sanitized errors without logging their contents", async (t) => {
  const privateValue = "fictional-private-invalid-response";
  const logger = t.mock.method(console, "error", () => undefined);
  t.mock.method(globalThis, "fetch", async () => Response.json({ conversation: { subject: privateValue, lastReadSequence: "unsafe" } }));
  const api = createMessagingClient(identity);
  await assert.rejects(api.conversation(randomUUID()), (error: unknown) => error instanceof MessagingClientError && !error.message.includes(privateValue));
  assert(!safeErrorMessage(new Error(privateValue)).includes(privateValue));
  assert.equal(logger.mock.callCount(), 0);
});

for (const phase of ["fetch", "body"] as const) {
  test(`the complete ${phase} operation is bounded even when its adapter ignores cancellation`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const response = deferred<Response>();
    const body = deferred<unknown>();
    const bodyStarted = deferred<void>();
    let signal: AbortSignal | undefined;
    const late = Response.json({ items: [], nextCursor: null, capabilities });
    if (phase === "body") Object.defineProperty(late, "json", { value: () => { bodyStarted.resolve(); return body.promise; } });
    t.mock.method(globalThis, "fetch", async (_url: unknown, options?: RequestInit) => { signal = options?.signal ?? undefined; return phase === "fetch" ? response.promise : late; });
    const pending = createMessagingClient(identity).conversations({ folder: "all", search: "" });
    const rejected = assert.rejects(pending, (error: unknown) => error instanceof MessagingClientError && error.status === 503);
    if (phase === "body") await bodyStarted.promise;
    t.mock.timers.tick(12_000);
    await rejected;
    assert(signal?.aborted);
    response.resolve(late); body.resolve({ items: [], nextCursor: null, capabilities });
    await flush();
  });
}

test("explicit cancellation settles promptly and late success cannot restore a cancelled request", async (t) => {
  const response = deferred<Response>();
  const abort = new AbortController();
  let internalSignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, options?: RequestInit) => { internalSignal = options?.signal ?? undefined; return response.promise; });
  const pending = createMessagingClient(identity).conversations({ folder: "all", search: "", signal: abort.signal });
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
  abort.abort();
  await rejected;
  assert(internalSignal?.aborted);
  response.resolve(Response.json({ items: [], nextCursor: null, capabilities }));
  await flush();
});

test("Retry-After delays are preserved rather than shortened by the messaging client", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429, headers: { "Retry-After": "600" } }));
  await assert.rejects(createMessagingClient(identity).conversations({ folder: "all", search: "" }), (error: unknown) => error instanceof MessagingClientError && error.retryAfterMs >= 600_000);
});

test("recipient Retry-After blocks HTTP until its exact deadline without blocking browsing or retrying automatically", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = Date.parse("2026-12-14T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    calls.push(String(url));
    return calls.length === 1 ? new Response(null, { status: 429, headers: { "Retry-After": "600" } }) : Response.json({ items: [], nextCursor: null, capabilities });
  });
  const api = createMessagingClient(identity);
  const recipients = () => api.recipients({ search: "Rowan" });
  await assert.rejects(recipients(), (error: unknown) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs === 600_000);
  now += 1_000; t.mock.timers.tick(1_000);
  await assert.rejects(recipients(), (error: unknown) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs === 599_000);
  assert.equal(calls.length, 1);
  await api.conversations({ folder: "all", search: "" });
  assert.equal(calls.length, 2, "Recipient limits must not suppress an unrelated authorized browse action");
  now += 598_999; t.mock.timers.tick(598_999);
  await assert.rejects(recipients(), (error: unknown) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs === 1);
  assert.equal(calls.length, 2);
  now += 1; t.mock.timers.tick(1); await flush();
  assert.equal(calls.length, 2, "Expiry must not trigger an automatic request");
  await recipients();
  assert.equal(calls.length, 3);
  assert(calls[2].includes("recipients?"));
});

test("request ownership cancels obsolete generations and unmounted Strict Mode owners", async (t) => {
  const dom = await domFixture(t);
  let scope: ReturnType<typeof useRequestScope> | undefined;
  function Probe() { scope = useRequestScope(); return null; }
  await dom.render(createElement(StrictMode, null, createElement(Probe)));
  assert(scope);
  const old = deferred<string>();
  const current = deferred<string>();
  const signals: AbortSignal[] = [];
  const previous = scope.request("conversation", (signal) => { signals.push(signal); return old.promise; });
  const previousRejected = assert.rejects(previous, (error: unknown) => error instanceof Error && error.name === "AbortError");
  const fresh = scope.request("conversation", (signal) => { signals.push(signal); return current.promise; });
  assert(signals[0].aborted);
  assert.equal(signals[1].aborted, false);
  current.resolve("current");
  assert.equal(await fresh, "current");
  old.resolve("obsolete");
  await previousRejected;
  const late = deferred<string>();
  const unmounted = scope.request("history", (signal) => { signals.push(signal); return late.promise; });
  const unmountedRejected = assert.rejects(unmounted, (error: unknown) => error instanceof Error && error.name === "AbortError");
  await dom.unmount();
  assert(signals.at(-1)?.aborted);
  late.resolve("late");
  await unmountedRejected;
});

test("reply drafts stay per conversation, bounded, memory-only and retain logical retry keys", async (t) => {
  const dom = await domFixture(t);
  const storage = t.mock.method(dom.window.Storage.prototype, "setItem");
  let drafts: ReturnType<typeof useMessageDrafts> | undefined;
  function Probe() { drafts = useMessageDrafts(); return null; }
  await dom.render(createElement(Probe));
  assert(drafts);
  await act(async () => { drafts!.set("a", "A fictional draft"); drafts!.set("b", "Another fictional draft"); });
  const original = drafts.submission("a");
  assert.equal(drafts.submission("a").clientMessageId, original.clientMessageId);
  assert.equal(drafts.get("b"), "Another fictional draft");
  await act(async () => { drafts!.set("a", "An intentionally changed draft"); });
  assert.notEqual(drafts.submission("a").clientMessageId, original.clientMessageId);
  await act(async () => { for (let index = 0; index < 21; index++) drafts!.set(`conversation-${index}`, `Fictional draft ${index}`); });
  assert.equal(drafts.get("a"), "");
  assert.equal(drafts.get("conversation-0"), "");
  assert.equal(drafts.get("conversation-20"), "Fictional draft 20");
  assert.equal(storage.mock.callCount(), 0);
  const obsolete = drafts;
  await dom.unmount();
  assert.equal(obsolete.get("conversation-20"), "", "Unmount/account scope disposal must erase retained draft content");
});

test("conversation B cannot be replaced by a late response or read update from conversation A", async (t) => {
  const dom = await domFixture(t);
  const a = conversation(randomUUID(), "Conversation A");
  const b = conversation(randomUUID(), "Conversation B");
  const aDetail = deferred<{ conversation: MessagingConversation }>();
  const bDetail = deferred<{ conversation: MessagingConversation }>();
  const aHistory = deferred<MessagingPage<MessagingMessage>>();
  const bHistory = deferred<MessagingPage<MessagingMessage>>();
  const api = { ...createMessagingClient(identity), conversation: (id: string) => id === a.id ? aDetail.promise : bDetail.promise,
    messages: (id: string) => id === a.id ? aHistory.promise : bHistory.promise };
  let view: ReturnType<typeof useConversation> | undefined;
  const errors: unknown[] = [];
  const onError = (error: unknown) => { errors.push(error); };
  const onLostAccess = () => undefined;
  function Probe({ id }: { id: string }) { view = useConversation(api, id, onError, onLostAccess); return createElement("output", null, view.conversation?.subject ?? "Loading"); }
  await dom.render(createElement(Probe, { id: a.id }));
  assert(view);
  const oldRead = view.updateRead;
  await dom.render(createElement(Probe, { id: b.id }));
  await act(async () => { bDetail.resolve({ conversation: b }); bHistory.resolve({ items: [message(b.id)], nextCursor: null }); await flush(); });
  assert.equal(dom.container.textContent, "Conversation B");
  await act(async () => { aDetail.resolve({ conversation: a }); aHistory.resolve({ items: [message(a.id)], nextCursor: null }); oldRead({ lastReadSequence: "30", unreadCount: "0" }); await flush(); });
  assert.equal(dom.container.textContent, "Conversation B");
  assert.equal(view.conversation?.id, b.id);
  assert.equal(view.conversation?.lastReadSequence, "0");
  assert.equal(errors.length, 0);
});

test("out-of-order read acknowledgements never move the displayed read cursor backwards", async (t) => {
  const dom = await domFixture(t);
  const item = conversation();
  const api = { ...createMessagingClient(identity), conversation: async () => ({ conversation: item }), messages: async () => ({ items: [message(item.id)], nextCursor: null }) };
  let view: ReturnType<typeof useConversation> | undefined;
  const onError = () => undefined;
  function Probe() { view = useConversation(api, item.id, onError, onError); return createElement("output", null, view.conversation?.lastReadSequence ?? "Loading"); }
  await dom.render(createElement(Probe));
  await act(flush);
  assert(view?.conversation);
  await act(async () => { view!.updateRead({ lastReadSequence: "10", unreadCount: "0" }); });
  await act(async () => { view!.updateRead({ lastReadSequence: "5", unreadCount: "5" }); });
  assert.equal(view.conversation.lastReadSequence, "10");
  assert.equal(view.conversation.unreadCount, "0");
  assert.equal(dom.container.textContent, "10");
});

for (const status of [403, 404]) {
  for (const operation of ["refresh", "next page"] as const) {
    test(`a ${status} ${operation} denial erases private inbox rows, capabilities and pagination`, async (t) => {
      const dom = await domFixture(t);
      const privateSubject = "A fictional private inbox subject";
      const item = conversation(randomUUID(), privateSubject);
      let requests = 0;
      let invalidations = 0;
      const errors: unknown[] = [];
      const onError = (error: unknown) => { errors.push(error); };
      const onUnavailable = () => { invalidations++; };
      const api = { ...createMessagingClient(identity), conversations: async () => {
        if (++requests > 1) throw new MessagingClientError(status);
        return { items: [item], nextCursor: "fictional-continuation", capabilities };
      } };
      let inbox: ReturnType<typeof useConversations> | undefined;
      function Probe() {
        inbox = useConversations(api, "all", "", onError, onUnavailable);
        return createElement("output", null, inbox.items.map((entry) => entry.subject).join(", "));
      }
      await dom.render(createElement(Probe));
      await act(flush);
      assert(inbox);
      assert.equal(inbox.items.length, 1);
      assert.equal(dom.container.textContent, privateSubject);
      assert(inbox.capabilities);
      await act(async () => {
        if (operation === "refresh") inbox!.refresh();
        else await inbox!.loadMore();
      });
      await act(flush);
      assert.equal(requests, 2);
      assert.deepEqual(inbox.items, []);
      assert.equal(inbox.capabilities, null);
      assert.equal(inbox.nextCursor, null);
      assert.equal(dom.container.textContent, "");
      assert.equal(invalidations, 1, "Access loss must invalidate the owning selection and drafts");
      assert.equal(errors.length, 1);
    });
  }
}

test("external access invalidation erases inbox state and ignores late list results throughout recovery", async (t) => {
  const dom = await domFixture(t);
  const stale = conversation(randomUUID(), "A fictional former private conversation");
  const current = conversation(randomUUID(), "A newly authorized fictional conversation");
  const oldRequest = deferred<{ items: readonly MessagingConversation[]; nextCursor: string | null; capabilities: MessagingCapabilities }>();
  const newRequest = deferred<{ items: readonly MessagingConversation[]; nextCursor: string | null; capabilities: MessagingCapabilities }>();
  const signals: AbortSignal[] = [];
  let requests = 0;
  const api = { ...createMessagingClient(identity), conversations: (options: { signal?: AbortSignal }) => {
    if (options.signal) signals.push(options.signal);
    requests++;
    return requests === 1 ? Promise.resolve({ items: [stale], nextCursor: "former-cursor", capabilities }) : requests === 2 ? oldRequest.promise : newRequest.promise;
  } };
  const noop = () => undefined;
  let inbox: ReturnType<typeof useConversations> | undefined;
  function Probe() { inbox = useConversations(api, "all", "", noop, noop); return createElement("output", null, inbox.items.map((item) => item.subject).join(", ")); }
  await dom.render(createElement(Probe));
  await act(flush);
  assert(inbox);
  assert.equal(dom.container.textContent, stale.subject);
  await act(async () => { inbox!.refresh(); });
  assert.equal(requests, 2);
  await act(async () => { inbox!.invalidate(); });
  assert(signals[1].aborted);
  assert.deepEqual(inbox.items, []);
  assert.equal(inbox.capabilities, null);
  assert.equal(inbox.nextCursor, null);
  await act(async () => { oldRequest.resolve({ items: [stale], nextCursor: "obsolete-cursor", capabilities }); await flush(); });
  assert.equal(dom.container.textContent, "");
  assert.deepEqual(inbox.items, []);
  await act(async () => { inbox!.refresh(); });
  assert.equal(requests, 3);
  assert.equal(inbox.loading, true);
  assert.equal(dom.container.textContent, "", "Explicit recovery must remain empty until authoritative data arrives");
  assert.equal(inbox.capabilities, null);
  await act(async () => { newRequest.resolve({ items: [current], nextCursor: null, capabilities }); await flush(); });
  assert.equal(dom.container.textContent, current.subject);
  assert.equal(inbox.items.length, 1);
});

test("an already fulfilled list cannot repopulate private state after external invalidation", async (t) => {
  const dom = await domFixture(t);
  const stale = conversation(randomUUID(), "A fictional fulfilled private conversation");
  const result = deferred<{ items: readonly MessagingConversation[]; nextCursor: string | null; capabilities: MessagingCapabilities }>();
  const api = { ...createMessagingClient(identity), conversations: () => result.promise };
  const noop = () => undefined;
  let inbox: ReturnType<typeof useConversations> | undefined;
  function Probe() { inbox = useConversations(api, "all", "", noop, noop); return createElement("output", null, inbox.items.map((item) => item.subject).join(", ")); }
  await dom.render(createElement(Probe));
  assert(inbox);
  await act(async () => {
    result.resolve({ items: [stale], nextCursor: "obsolete-cursor", capabilities });
    await Promise.resolve();
    inbox!.invalidate();
    await flush();
  });
  assert.equal(dom.container.textContent, "");
  assert.deepEqual(inbox.items, []);
  assert.equal(inbox.capabilities, null);
  assert.equal(inbox.nextCursor, null);
});

test("initial eligibility unavailability explains the state while later access loss erases an available inbox", async (t) => {
  const dom = await domFixture(t);
  const item = conversation();
  const unavailable: MessagingCapabilities = { canStart: false, mode: "unavailable", linkedStudents: [], guardians: [], message: "Messaging is not yet available for this account." };
  let requests = 0;
  let invalidations = 0;
  const onError = () => undefined;
  const onUnavailable = () => { invalidations++; };
  const api = { ...createMessagingClient(identity), conversations: async () => ++requests === 2
    ? { items: [item], nextCursor: "fictional-continuation", capabilities }
    : { items: [], nextCursor: null, capabilities: unavailable } };
  let inbox: ReturnType<typeof useConversations> | undefined;
  function Probe() { inbox = useConversations(api, "all", "", onError, onUnavailable); return createElement("output", null, inbox.items.map((entry) => entry.subject).join(", ")); }
  await dom.render(createElement(Probe));
  await act(flush);
  assert(inbox);
  assert.equal(inbox.capabilities?.mode, "unavailable");
  assert.equal(inbox.capabilities.message, unavailable.message);
  assert.equal(invalidations, 0, "An initially ineligible account needs an explanation rather than repeated access-loss recovery");
  await act(async () => { inbox!.refresh(); });
  await act(flush);
  assert.equal(inbox.items.length, 1);
  assert.equal(dom.container.textContent, item.subject);
  await act(async () => { await inbox!.loadMore(); });
  assert.equal(invalidations, 1);
  assert.equal(inbox.capabilities, null);
  assert.equal(inbox.nextCursor, null);
  assert.deepEqual(inbox.items, []);
  assert.equal(dom.container.textContent, "");
});
