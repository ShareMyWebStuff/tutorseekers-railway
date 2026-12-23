import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomChatController, RoomChatRequestError, type ChatTransport } from "../src/components/chat-messages/controller";
import { roomMessageDate, RoomMessageHistory } from "../src/components/chat-messages/message-history";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "room", name: "Learning", description: null, subject: "Maths", educationLevel: "GCSE", rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: true, canManage: false };
const message = (n: number, own = false): RoomChatMessage => ({ id: `message-${n}`, body: `Body ${n}`, createdAt: "2026-12-17T10:00:00.000Z", displayName: own ? "Approved member" : "Safe tutor", isOwnMessage: own });
const page = (from: number, to: number, direction: RoomMessagePage["direction"] = "initial", extra: Partial<RoomMessagePage> = {}): RoomMessagePage => ({ direction, items: Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => message(from + index)), olderCursor: from > 1 ? `before-${from}` : null, newerCursor: `after-${to}`, rangeBeforeCursor: to >= from ? `before-${from}` : null, rangeAfterCursor: to >= from ? `after-${to}` : null, hasMoreNewer: false, room, visibilityKey: "blocks-1", ...extra });
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test("opening unread history uses its opaque lower anchor and keeps older history reachable", async () => {
  const queries: { before?: string; after?: string }[] = [];
  const controller = createRoomChatController({ context: "original", departure: null }, {
    read: async query => { queries.push(query); return query.before ? page(1, 50, "older") : page(51, 100, "newer", { olderCursor: null, hasMoreNewer: true }); },
    authority: async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1" }), send: async () => ({ message: message(400, true), idempotent: false }),
  });
  await controller.unread("opaque-immediately-before-first-unread");
  assert.deepEqual(queries, [{ after: "opaque-immediately-before-first-unread" }]);
  assert.equal(controller.getSnapshot().messages[0].id, "message-51");
  assert.equal(controller.getSnapshot().olderCursor, "before-51");
  assert.equal(controller.getSnapshot().hasMoreNewer, true);
  await controller.older(); assert.deepEqual(queries[1], { before: "before-51" });
  assert.equal(controller.getSnapshot().messages[0].id, "message-1"); controller.stop();
});

test("unread anchoring does not automatically drain a larger backlog before explicit navigation", async () => {
  const queries: unknown[] = [];
  const controller = createRoomChatController({ context: "original", departure: null }, {
    read: async query => { queries.push(query); return page(1, 50, "newer", { hasMoreNewer: true }); },
    authority: async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1" }), send: async () => ({ message: message(400, true), idempotent: false }),
  });
  await controller.unread("opaque-unread-start");
  assert.equal(queries.length, 1); assert.equal(controller.getSnapshot().messages.length, 50);
  assert.equal(controller.getSnapshot().hasMoreNewer, true); controller.stop();
});

function fixture(initial = page(51, 100)) {
  const reads: { before?: string; after?: string }[] = [], attempts: { id: string; body: string }[] = [];
  let read: ChatTransport["read"] = async () => page(1, 0, "newer");
  let authority: ChatTransport["authority"] = async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1" });
  let send: ChatTransport["send"] = async () => ({ message: message(102, true), idempotent: false });
  let number = 0;
  const controller = createRoomChatController({ context: "opaque-original", departure: null, room, page: initial }, {
    read: (query, signal) => { reads.push(query); return read(query, signal); }, authority: (ids, signal) => authority(ids, signal),
    send: (attempt, signal) => { attempts.push(attempt); return send(attempt, signal); },
  }, () => `logical-${++number}`);
  return { controller, reads, attempts, read: (value: typeof read) => { read = value; }, authority: (value: typeof authority) => { authority = value; }, send: (value: typeof send) => { send = value; } };
}

test("own acknowledgement 102 never skips unfetched peer 101 or duplicates its canonical message", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Hello");
  view.read(async query => { assert.equal(query.after, "after-100"); return page(101, 102, "newer", { items: [message(101), message(102, true)] }); });
  await view.controller.send();
  assert.deepEqual(view.controller.getSnapshot().messages.slice(-3).map(item => item.id), ["message-100", "message-101", "message-102"]);
  assert.equal(view.controller.getSnapshot().ownMessages.length, 0);
  assert.equal(view.controller.getSnapshot().newerCursor, "after-102");
});

test("whole-block clipping rewinds the newest frontier and keeps evicted history reachable", async () => {
  const view = fixture(page(251, 300)); await view.controller.verify();
  for (const [from, to] of [[201, 250], [151, 200], [101, 150], [51, 100]]) {
    view.read(async () => page(from, to, "older")); await view.controller.older();
    assert(view.controller.getSnapshot().messages.length <= 200);
  }
  const clipped = view.controller.getSnapshot();
  assert.equal(clipped.messages[0].id, "message-51"); assert.equal(clipped.messages.at(-1)?.id, "message-250");
  assert.equal(clipped.newerCursor, "after-250"); assert.equal(clipped.hasMoreNewer, true);
  view.read(async query => { assert.equal(query.after, "after-250"); return page(251, 300, "newer"); });
  await view.controller.refresh();
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-300");
  assert.equal(view.controller.getSnapshot().olderCursor, "before-101");
});

test("live retrieval leaves the composer ready and keeps drafts typed during an incoming fetch", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Typing before live update");
  const incoming = deferred<RoomMessagePage>(); view.read(() => incoming.promise);
  const operation = view.controller.reconcileLive(); await Promise.resolve();
  assert.equal(view.controller.getSnapshot().access, "ready"); assert.equal(view.controller.getSnapshot().historyLoading, false);
  view.controller.setDraft("Typing continues while incoming history loads");
  incoming.resolve(page(101, 103, "newer")); await operation;
  assert.equal(view.controller.getSnapshot().draft, "Typing continues while incoming history loads");
  assert.deepEqual(view.controller.getSnapshot().messages.slice(-3).map(item => item.id), ["message-101", "message-102", "message-103"]);
});

test("live bursts preserve a reader's full bounded window until Jump to latest is deliberate", async () => {
  const view = fixture(page(1, 200)); await view.controller.verify();
  view.read(async query => { assert.equal(query.after, "after-200"); return page(201, 250, "newer"); });
  await view.controller.reconcileLive(true);
  assert.equal(view.controller.getSnapshot().messages[0].id, "message-1");
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-200");
  assert.equal(view.controller.getSnapshot().newerCursor, "after-200"); assert.equal(view.controller.getSnapshot().livePending, true);
  await view.controller.reconcileLive(true); assert.equal(view.reads.length, 1);
  view.read(async query => { assert.deepEqual(query, {}); return page(251, 300); });
  await view.controller.latest(); assert.equal(view.controller.getSnapshot().livePending, false);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-300");
});

test("lost successful response retries the same logical UUID and preserves newly typed text", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Original");
  view.send(async () => { throw new TypeError("lost response"); }); await view.controller.send();
  assert.equal(view.controller.getSnapshot().draft, "Original");
  const original = view.attempts[0];
  view.controller.setDraft("Newer text"); const held = deferred<Awaited<ReturnType<ChatTransport["send"]>>>();
  view.send(() => held.promise); const retry = view.controller.retry(original.id);
  assert.equal(view.controller.getSnapshot().sending, true); view.controller.setDraft("Even newer text");
  await view.controller.send(); assert.equal(view.attempts.length, 2);
  view.read(async query => { assert.equal(query.after, "after-100"); return page(101, 102, "newer", { items: [message(101), message(102, true)] }); });
  held.resolve({ message: message(102, true), idempotent: true }); await retry;
  assert.deepEqual(view.attempts[1], original); assert.equal(view.controller.getSnapshot().draft, "Even newer text");
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-102");
  assert.equal(view.controller.getSnapshot().ownMessages.length, 0);
  view.read(async () => page(103, 103, "newer", { items: [message(103, true)] }));
  view.send(async () => ({ message: message(103, true), idempotent: false })); await view.controller.send();
  assert.notEqual(view.attempts[2].id, original.id);
});

test("conceal aborts and fences a delayed history response without blocking a fresh verification", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Keep safely");
  const old = deferred<RoomMessagePage>(); let oldSignal: AbortSignal | undefined;
  view.read((_query, signal) => { oldSignal = signal; return old.promise; }); const pending = view.controller.refresh();
  await Promise.resolve(); view.controller.conceal(); assert.equal(oldSignal?.aborted, true);
  await view.controller.verify(); assert.equal(view.controller.getSnapshot().access, "ready");
  old.resolve(page(101, 102, "newer")); await pending;
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-100");
  assert.equal(view.controller.getSnapshot().draft, "Keep safely");
});

test("retrying an evicted saved message never appends its idempotent acknowledgement below newer history", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Message 102 whose response was lost");
  view.send(async () => { throw new TypeError("lost successful response"); }); await view.controller.send();
  const original = view.attempts[0];
  // Move forward far enough that the saved102 is outside the bounded window.
  for (const [from, to] of [[101, 150], [151, 200], [201, 250], [251, 300], [301, 350]]) {
    view.read(async () => page(from, to, "newer")); await view.controller.refresh();
  }
  assert(!view.controller.getSnapshot().messages.some(item => item.id === "message-102"));
  view.read(async query => { assert.equal(query.after, "after-350"); return page(351, 350, "newer"); });
  view.send(async () => ({ message: message(102, true), idempotent: true }));
  await view.controller.retry(original.id);
  assert.equal(view.controller.getSnapshot().ownMessages.length, 0);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-350");
  assert(!view.controller.getSnapshot().messages.some(item => item.id === "message-102"));
  assert.equal(view.controller.getSnapshot().failed.length, 0);
});

test("concealed ambiguous send retains original UUID and stale completions cannot unmask or clear a newer send", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Unconfirmed");
  const old = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => old.promise);
  const pending = view.controller.send(); view.controller.conceal();
  assert.equal(view.controller.getSnapshot().failed[0].id, view.attempts[0].id);
  await view.controller.verify(); const current = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => current.promise);
  const retry = view.controller.retry(view.attempts[0].id);
  old.resolve({ message: message(102, true), idempotent: false }); await pending;
  assert.equal(view.controller.getSnapshot().sending, true); assert.equal(view.controller.getSnapshot().ownMessages.length, 0);
  current.resolve({ message: message(102, true), idempotent: true }); await retry;
  assert.equal(view.attempts[0].id, view.attempts[1].id);
});

test("temporary checks retain draft; changed block policy resets history before unmask; confirmed loss clears everything", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Preserve draft");
  view.authority(async () => { throw new RoomChatRequestError(503); }); await view.controller.verify();
  assert.equal(view.controller.getSnapshot().access, "temporary"); assert.equal(view.controller.getSnapshot().draft, "Preserve draft");
  const replacement = deferred<RoomMessagePage>();
  view.authority(async () => ({ allowedIds: [], room, visibilityKey: "blocks-2" })); view.read(() => replacement.promise);
  const checking = view.controller.verify(); await Promise.resolve();
  assert.equal(view.controller.getSnapshot().access, "checking"); assert.equal(view.controller.getSnapshot().messages.length, 0);
  replacement.resolve(page(95, 100, "initial", { visibilityKey: "blocks-2" })); await checking;
  assert.equal(view.controller.getSnapshot().draft, "Preserve draft");
  view.authority(async () => { throw new RoomChatRequestError(409, "CONFLICT"); }); await view.controller.verify();
  assert.equal(view.controller.getSnapshot().access, "denied");
  assert.deepEqual([view.controller.getSnapshot().room, view.controller.getSnapshot().draft, view.controller.getSnapshot().messages.length, view.controller.getSnapshot().failed.length], [null, "", 0, 0]);
});

test("posting denial preserves readable history and switches to authoritative read-only state", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Keep");
  view.send(async () => { throw new RoomChatRequestError(403, "POSTING_FORBIDDEN"); });
  view.authority(async ids => ({ allowedIds: ids, room: { ...room, canSend: false, readOnlyMessage: "Only the room owner can post messages." }, visibilityKey: "blocks-1" }));
  await view.controller.send(); assert.equal(view.controller.getSnapshot().access, "ready");
  assert.equal(view.controller.getSnapshot().room?.canSend, false); assert.equal(view.controller.getSnapshot().messages.length, 50);
  await view.controller.send(); assert.equal(view.attempts.length, 1);
});

test("confirmed acknowledgement is not retained as unknown when a later history check is concealed", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Already saved");
  const history = deferred<RoomMessagePage>(); view.read(() => history.promise);
  const operation = view.controller.send();
  for (let step = 0; step < 5; step++) await Promise.resolve();
  view.controller.conceal();
  assert.equal(view.controller.getSnapshot().failed.length, 0);
  history.resolve(page(101, 102, "newer")); await operation;
});

test("confirmed rate limits do not consume unknown message allowance", async () => {
  const view = fixture(); await view.controller.verify();
  view.send(async () => { throw new RoomChatRequestError(429, "RATE_LIMITED"); });
  view.controller.setDraft("Keep editable"); await view.controller.send();
  assert.equal(view.controller.getSnapshot().failed.length, 0);
  assert.equal(view.controller.getSnapshot().draft, "Keep editable");
  view.controller.stop();
});

test("an oversized seed recovers with an initial read instead of exchanging opaque cursor kinds", async () => {
  const before = Buffer.from(JSON.stringify({ kind: "before", position: "first" })).toString("base64url");
  const after = Buffer.from(JSON.stringify({ kind: "after", position: "last" })).toString("base64url");
  const view = fixture(page(1, 200, "initial", { rangeBeforeCursor: before, rangeAfterCursor: after }));
  await view.controller.verify(); view.controller.setDraft("Own acknowledgement");
  view.send(async () => ({ message: message(201, true), idempotent: false }));
  const history = deferred<RoomMessagePage>(); view.read(query => { assert.deepEqual(query, {}); return history.promise; });
  const operation = view.controller.send();
  for (let step = 0; step < 6; step++) await Promise.resolve();
  const state = view.controller.getSnapshot();
  assert(state.messages.length + state.ownMessages.length <= 200);
  assert.equal(state.ownMessages[0]?.id, "message-201");
  assert.equal(state.olderCursor, null); assert.equal(state.newerCursor, null);
  history.resolve(page(152, 201)); await operation; view.controller.stop();
});

test("a failed visibility reset must reload its initial window even if the block key returns to its earlier value", async () => {
  for (const resetDuringPage of [false, true]) {
    const view = fixture(); await view.controller.verify(); view.controller.setDraft("Keep this draft");
    view.authority(async ids => ({ allowedIds: ids, room, visibilityKey: resetDuringPage ? "blocks-1" : "blocks-2" }));
    let reads = 0;
    view.read(async () => {
      if (resetDuringPage && reads++ === 0) return page(101, 102, "newer", { visibilityKey: "blocks-2" });
      throw new RoomChatRequestError(503);
    });
    if (resetDuringPage) await view.controller.refresh(); else await view.controller.verify();
    assert.equal(view.controller.getSnapshot().access, "temporary");
    assert.equal(view.controller.getSnapshot().messages.length, 0);
    view.authority(async ids => ({ allowedIds: ids, room, visibilityKey: "blocks-1" }));
    view.read(async query => { assert.deepEqual(query, {}); return page(75, 124, "initial"); });
    await view.controller.verify();
    assert.equal(view.controller.getSnapshot().access, "ready");
    assert.equal(view.controller.getSnapshot().messages[0].id, "message-75");
    assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-124");
    assert.equal(view.controller.getSnapshot().newerCursor, "after-124");
    assert.equal(view.controller.getSnapshot().draft, "Keep this draft");
  }
});

test("browser-zone calendar labels handle midnight and DST rather than subtracting 24 hours", () => {
  assert.equal(roomMessageDate("2026-03-29T11:00:00Z", { now: Date.parse("2026-03-29T23:15:00Z"), timeZone: "Europe/London" }), "Yesterday");
  assert.equal(roomMessageDate("2026-12-16T23:15:00Z", { now: Date.parse("2026-12-17T02:00:00Z"), timeZone: "America/New_York" }), "Today");
  assert.equal(roomMessageDate("2026-12-16T23:15:00Z", null), "16 December 2026");
  const html = renderToStaticMarkup(createElement(RoomMessageHistory, { messages: [{ ...message(1), body: "<script>plain</script>\nnext" }, message(2, true)], clock: null }));
  assert.match(html, /&lt;script&gt;plain&lt;\/script&gt;/); assert(!html.includes("<script>"));
  assert.match(html, /data-own="true"/); assert.match(html, /data-own="false"/); assert.match(html, /UTC/);
});

test("a day of messages shares formatters while retaining distinct accessible timestamps", () => {
  const original = Intl.DateTimeFormat;
  let calls = 0;
  Intl.DateTimeFormat = new Proxy(original, {
    construct(target, args) { calls++; return Reflect.construct(target, args); },
  });
  try {
    const messages = Array.from({ length: 50 }, (_, i) => ({
      ...message(i + 1), createdAt: new Date(Date.UTC(2026, 11, 17, 10, i)).toISOString(),
    }));
    const html = renderToStaticMarkup(createElement(RoomMessageHistory, { messages, clock: null }));
    assert(calls < 10, "Date formatter construction must stay independent of rows within a day");
    assert.equal(html.match(/<time /g)?.length, messages.length);
    assert.match(html, /aria-label="[^"]*10:49:00/);
    assert.match(html, />10:00 UTC<|>10:00<!-- --> UTC</);
  } finally {
    Intl.DateTimeFormat = original;
  }
});

for (const result of ["success", 429, 503, "offline"] as const) {
  test("A to B to C retires delayed history and reconciliation on " + result, async () => {
    const a = fixture(), b = fixture(page(10, 15)), c = fixture(page(40, 45));
    const pending = [];
    const held = deferred<RoomMessagePage>();
    for (const visit of [a, b]) {
      await visit.controller.verify();
      visit.controller.setDraft("Visit only");
      let signal: AbortSignal | undefined;
      visit.read((_query, owner) => { signal = owner; return held.promise; });
      pending.push(visit === a ? visit.controller.older() : visit.controller.reconcileLive());
      await Promise.resolve();
      assert(signal);
      visit.controller.stop();
      assert(signal.aborted);
      assert.equal(visit.controller.getSnapshot().draft, "");
    }
    await c.controller.verify();
    const final = c.controller.getSnapshot();
    const previous = [a, b].map(v => v.controller.getSnapshot());
    if (result === "success") held.resolve(page(1, 9, "older"));
    else held.reject(result === "offline" ? new TypeError("offline") : new RoomChatRequestError(result));
    await Promise.all(pending);
    for (const [index, visit] of [a, b].entries()) assert.equal(visit.controller.getSnapshot(), previous[index]);
    assert.equal(c.controller.getSnapshot(), final);
    assert.deepEqual(final.messages.map(m => m.id), page(40, 45).items.map(m => m.id));
    assert.equal(final.draft, "");
    c.controller.stop();
  });
}
