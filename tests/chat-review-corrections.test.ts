import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomChatController, RoomChatRequestError, type ChatTransport, type RoomChatClock } from "../src/components/chat-messages/controller";
import { createRoomLiveRefresh } from "../src/components/chat-messages/live-refresh";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage, RoomMessageReconciliation } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "room", name: "Room", description: null, subject: null, educationLevel: null, rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: true, canManage: false };
const message = (n: number, own = false): RoomChatMessage => ({ id: `message-${n}`, body: `Body ${n}`, createdAt: new Date(Date.UTC(2026, 11, 18, 10, 0, n)).toISOString(), displayName: "Member", isOwnMessage: own });
const position = (token?: string | null) => Number(token?.split(":")[1] ?? 0);
const page = (items: readonly RoomChatMessage[], extra: Partial<RoomMessagePage> = {}): RoomMessagePage => ({ room, items, direction: "newer", visibilityKey: "one", olderCursor: null, newerCursor: `after:${items.length ? Number(items.at(-1)!.id.split("-")[1]) : 0}:seed`, rangeBeforeCursor: items.length ? `before:${items[0].id.split("-")[1]}:seed` : null, rangeAfterCursor: items.length ? `after:${items.at(-1)!.id.split("-")[1]}:seed` : null, hasMoreNewer: false, ...extra });
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
class Clock implements RoomChatClock {
  time = 0; serial = 0;
  readonly timers = new Map<ReturnType<typeof setTimeout>, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.serial as unknown as ReturnType<typeof setTimeout>; this.timers.set(id, { at: this.time + delay, callback }); return id; };
  clearTimeout = (id: ReturnType<typeof setTimeout>) => { this.timers.delete(id); };
  async advance(milliseconds: number) {
    const until = this.time + milliseconds;
    for (let count = 0; count < 1_000; count++) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) { this.time = until; await flush(); return; }
      this.time = next[1].at; this.timers.delete(next[0]); next[1].callback(); await flush();
    }
    throw new Error("Automatic reconciliation must not spin.");
  }
}
function fixture(initial = page([]), fallback = false) {
  const clock = new Clock(), rows: RoomChatMessage[] = [...initial.items];
  const queries: Parameters<NonNullable<ChatTransport["reconcile"]>>[0][] = [], attempts: { id: string; body: string }[] = [];
  let serial = 0, uuid = 0, active = 0, maximumActive = 0;
  const normal: NonNullable<ChatTransport["reconcile"]> = async query => {
    const after = position(query.after), before = query.before ? position(query.before) : null;
    const candidates = before === null ? rows.filter(row => Number(row.id.split("-")[1]) > after) : rows.filter(row => Number(row.id.split("-")[1]) < before);
    const items = before === null ? candidates.slice(0, query.limit ?? 100) : candidates.slice(-(query.limit ?? 100));
    const frontier = items.length ? Number(items.at(-1)!.id.split("-")[1]) : after;
    const first = items.length ? Number(items[0].id.split("-")[1]) : before;
    serial++;
    return { page: page(items, { direction: before === null ? "newer" : "older", newerCursor: `after:${frontier}:${serial}`, olderCursor: first && first > 1 ? `before:${first}:${serial}` : null, rangeBeforeCursor: first ? `before:${first}:${serial}` : null, rangeAfterCursor: items.length ? `after:${frontier}:${serial}` : null, hasMoreNewer: before === null && candidates.length > items.length }), allowedIds: query.ids, reset: false };
  };
  let reconcile = normal;
  let authority: ChatTransport["authority"] = async ids => ({ room, visibilityKey: "one", allowedIds: ids });
  let send: ChatTransport["send"] = async () => { const saved = message(Math.max(0, ...rows.map(row => Number(row.id.split("-")[1]))) + 1, true); rows.push(saved); return { message: saved, idempotent: false }; };
  const invoke: NonNullable<ChatTransport["reconcile"]> = async (query, signal) => {
    queries.push(query); active++; maximumActive = Math.max(maximumActive, active);
    try { return await reconcile(query, signal); } finally { active--; }
  };
  const controller = createRoomChatController({ context: "original-admission", departure: null, room, page: initial }, {
    ...(fallback ? {} : { reconcile: invoke }),
    read: async (query, signal) => (await invoke({ ids: [], ...query }, signal)).page,
    authority: (ids, signal) => authority(ids, signal),
    send: (attempt, signal) => { attempts.push(attempt); return send(attempt, signal); },
  }, () => `logical-${++uuid}`, clock);
  return { controller, clock, rows, queries, attempts, normal, active: () => active, maximumActive: () => maximumActive,
    reconcile(value: typeof reconcile) { reconcile = value; }, authority(value: typeof authority) { authority = value; }, send(value: typeof send) { send = value; } };
}
const rejected = (controller: ReturnType<typeof createRoomChatController>) => controller.getSnapshot().rejected;
const visible = (controller: ReturnType<typeof createRoomChatController>) => [...controller.getSnapshot().messages, ...controller.getSnapshot().ownMessages].map(row => row.id);

test("R08 baseline: delayed typed 429 preserves rejected text alongside a newer draft", async () => {
  const view = fixture(); await view.controller.verify();
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("First message"); const operation = view.controller.send(); view.controller.setDraft("Second message");
  reply.reject(new RoomChatRequestError(429, "RATE_LIMITED", 1_000)); await operation;
  try {
    assert.equal(view.controller.getSnapshot().draft, "Second message");
    assert.deepEqual(rejected(view.controller).map(item => item.body), ["First message"]);
    assert.deepEqual(view.controller.getSnapshot().failed, []);
  } finally { view.controller.stop(); }
});

test("R09 baseline: one deferred final subscription signal drains all 120 messages after ACK reconciliation", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Persisted first"); await view.controller.send();
  for (let n = 2; n <= 121; n++) view.rows.push(message(n));
  const refresh = createRoomLiveRefresh(async () => { await view.controller.reconcileLive(); return view.controller.getSnapshot().hasMoreNewer; }, view.clock);
  refresh.signal(); await view.clock.advance(15_000);
  try {
    assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-121");
    assert.equal(view.controller.getSnapshot().hasMoreNewer, false);
    assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
  } finally { refresh.stop(); view.controller.stop(); }
});

test("R10 baseline: an earlier allowed-id snapshot cannot remove a later ACK during following 429 cooldown", async () => {
  const view = fixture(); await view.controller.verify();
  const held = deferred<RoomMessageReconciliation>(); let calls = 0;
  view.reconcile(async (query, signal) => { calls++; if (calls === 1) return held.promise; if (calls === 2) throw new RoomChatRequestError(429, "RATE_LIMITED", 5_000); return view.normal(query, signal); });
  const history = view.controller.reconcileLive(); await flush();
  view.controller.setDraft("Saved while earlier history waits"); const send = view.controller.send(); await flush();
  assert.deepEqual(visible(view.controller), ["message-1"]);
  held.resolve({ page: page([]), allowedIds: [], reset: false }); await history; await send; await view.clock.advance(2_100);
  try { assert.deepEqual(visible(view.controller), ["message-1"]); }
  finally { view.controller.stop(); }
});

for (const [status, code, kind] of [[429, "SPAM_BURST", "rate-limit"], [429, "SPAM_DUPLICATE", "rate-limit"], [400, "CONTENT_LINKS", "validation"], [400, "CONTENT_CONTACT", "validation"], [400, "CONTENT_PHRASE", "validation"], [429, "RATE_LIMITED", "rate-limit"], [400, "INVALID_INPUT", "validation"], [413, "PAYLOAD_TOO_LARGE", "validation"], [409, "IDEMPOTENCY_CONFLICT", "conflict"], [403, "POSTING_FORBIDDEN", "posting-restricted"]] as const) {
  test(`R08 delayed ${status} ${code} preserves both bodies without an unknown-send entry`, async () => {
    const view = fixture(page([message(1)])); await view.controller.verify();
    const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
    if (status === 403) view.reconcile(async (query, signal) => {
      const result = await view.normal(query, signal);
      return { ...result, page: { ...result.page, room: { ...room, canSend: false, readOnlyMessage: "Only the owner can post." } } };
    });
    view.controller.setDraft("Rejected original"); const operation = view.controller.send(); view.controller.setDraft("Newer editable text");
    reply.reject(new RoomChatRequestError(status, code, 1_000)); await operation;
    try {
      assert.equal(view.controller.getSnapshot().draft, "Newer editable text");
      assert.deepEqual(rejected(view.controller).map(item => item.body), ["Rejected original"]);
      assert.equal(view.controller.getSnapshot().rejected[0]?.kind, kind);
      assert.deepEqual(view.controller.getSnapshot().failed, []);
      assert.equal(view.controller.getSnapshot().access, "ready");
      if (status === 403) { assert.equal(view.controller.getSnapshot().room?.canSend, false); assert.deepEqual(visible(view.controller), ["message-1"]); }
      await view.clock.advance(30_000); assert.equal(view.attempts.length, 1);
    } finally { view.controller.stop(); }
  });
}

test("TS-CHAT-019 duplicate cooldown applies to equivalent text while edited content can be sent", async () => {
  const view = fixture(); await view.controller.verify();
  view.send(async () => { throw new RoomChatRequestError(429, "SPAM_DUPLICATE", 5000); });
  view.controller.setDraft("A repeated fictional lesson"); await view.controller.send(); assert.equal(view.attempts.length, 1);
  view.controller.setDraft("A different valid contribution"); assert.equal(view.controller.getSnapshot().sendCooldownUntil, null);
  view.controller.setDraft("Ａ repeated   fictional lesson"); await view.controller.send(); assert.equal(view.attempts.length, 1);
  view.controller.setDraft("A different valid contribution"); view.send(async () => ({ message: message(1, true), idempotent: false }));
  await view.controller.send(); assert.equal(view.attempts.length, 2); await view.clock.advance(6000); assert.equal(view.attempts.length, 2); view.controller.stop();
});

test("R08 recovery refuses to overwrite a newer draft, restores safely after clearing, and allocates a new send UUID", async () => {
  const view = fixture(); await view.controller.verify();
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("Conflict body"); const operation = view.controller.send(); view.controller.setDraft("Keep this newer draft");
  reply.reject(new RoomChatRequestError(409, "IDEMPOTENCY_CONFLICT")); await operation;
  const original = view.attempts[0], recovery = rejected(view.controller)[0]; assert(recovery);
  assert.equal(view.controller.restoreRejected(recovery.id), false);
  assert.equal(view.controller.getSnapshot().draft, "Keep this newer draft"); assert.equal(rejected(view.controller).length, 1);
  view.controller.setDraft(""); assert.equal(view.controller.restoreRejected(recovery.id), true);
  assert.equal(view.controller.getSnapshot().draft, "Conflict body"); assert.deepEqual(rejected(view.controller), []);
  assert.equal(view.attempts.length, 1);
  view.send(async () => ({ message: message(1, true), idempotent: false })); await view.controller.send();
  assert.equal(view.attempts[1].body, original.body); assert.notEqual(view.attempts[1].id, original.id); view.controller.stop();
});

test("R08 an empty current editor recovers a delayed rejection in place without creating a duplicate recovery copy", async () => {
  const view = fixture(); await view.controller.verify();
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("Recover into empty editor"); const operation = view.controller.send(); view.controller.setDraft("");
  reply.reject(new RoomChatRequestError(400, "INVALID_INPUT")); await operation;
  assert.equal(view.controller.getSnapshot().draft, "Recover into empty editor"); assert.deepEqual(rejected(view.controller), []);
  assert.deepEqual(view.controller.getSnapshot().failed, []); view.controller.stop();
});

test("R08 rejected storage blocks before its bound and explicit dismissal leaves persisted content unchanged", async () => {
  const view = fixture(page([message(1)])); await view.controller.verify();
  for (let n = 1; n <= 5; n++) {
    const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
    view.controller.setDraft(`Rejected ${n}`); const operation = view.controller.send(); view.controller.setDraft(`Newer ${n}`);
    reply.reject(new RoomChatRequestError(400, "INVALID_INPUT")); await operation;
  }
  const bodies = rejected(view.controller).map(item => item.body);
  assert.deepEqual(bodies, Array.from({ length: 5 }, (_, index) => `Rejected ${index + 1}`));
  view.controller.setDraft("Sixth fresh submission"); await view.controller.send();
  assert.equal(view.attempts.length, 5); assert.deepEqual(rejected(view.controller).map(item => item.body), bodies);
  assert.match(view.controller.getSnapshot().error, /recover|dismiss|restore/i); assert.deepEqual(view.controller.getSnapshot().failed, []);
  const before = visible(view.controller); view.controller.dismissRejected(rejected(view.controller)[0].id);
  assert.equal(rejected(view.controller).length, 4); assert.deepEqual(visible(view.controller), before);
  assert.equal(view.controller.getSnapshot().draft, "Sixth fresh submission");
  view.send(async () => { throw new RoomChatRequestError(400, "INVALID_INPUT"); }); await view.controller.send();
  assert.equal(view.attempts.length, 6); assert.equal(rejected(view.controller).length, 4); view.controller.stop();
});

test("R08 temporary checks retain rejected copies and confirmed access loss clears every authored copy and timer", async () => {
  const view = fixture(); await view.controller.verify();
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("Protected rejected copy"); const operation = view.controller.send(); view.controller.setDraft("Protected current draft");
  reply.reject(new RoomChatRequestError(429, "RATE_LIMITED", 5_000)); await operation;
  view.controller.conceal(); view.controller.temporary();
  assert.equal(rejected(view.controller)[0]?.body, "Protected rejected copy");
  assert.equal(view.controller.getSnapshot().draft, "Protected current draft");
  view.controller.deny(); await view.clock.advance(30_000);
  assert.deepEqual(rejected(view.controller), []); assert.deepEqual(view.controller.getSnapshot().failed, []);
  assert.equal(view.controller.getSnapshot().draft, ""); assert.deepEqual(visible(view.controller), []);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
});

test("R08 unknown outcomes keep the exact original body and UUID and do not enter rejected storage", async () => {
  const view = fixture(); await view.controller.verify();
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("Unknown persisted outcome"); const operation = view.controller.send(); view.controller.setDraft("New draft after unknown send");
  reply.reject(new RoomChatRequestError(503)); await operation;
  const original = view.attempts[0];
  assert.deepEqual(view.controller.getSnapshot().failed, [original]); assert.deepEqual(rejected(view.controller), []);
  view.rows.push(message(1, true)); view.send(async () => ({ message: message(1, true), idempotent: true }));
  await view.controller.retry(original.id);
  assert.deepEqual(view.attempts[1], original); assert.deepEqual(view.controller.getSnapshot().failed, []);
  assert.equal(view.controller.getSnapshot().draft, "New draft after unknown send"); view.controller.stop();
});

test("R08 an unknown retry stays available at the separate rejected-storage bound without duplicating or replacing text", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Original unknown body");
  view.send(async () => { throw new TypeError("Lost response"); }); await view.controller.send();
  const original = view.attempts[0];
  for (let n = 1; n <= 5; n++) {
    const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
    view.controller.setDraft(`Rejected separately ${n}`); const operation = view.controller.send(); view.controller.setDraft(`Latest draft ${n}`);
    reply.reject(new RoomChatRequestError(400, "INVALID_INPUT")); await operation;
  }
  assert.equal(rejected(view.controller).length, 5); assert.deepEqual(view.controller.getSnapshot().failed, [original]);
  await view.controller.send(); assert.equal(view.attempts.length, 6);
  view.send(async () => { throw new RoomChatRequestError(400, "INVALID_INPUT"); }); await view.controller.retry(original.id);
  assert.deepEqual(view.attempts.at(-1), original); assert.equal(view.attempts.length, 7);
  assert.deepEqual(view.controller.getSnapshot().failed, [original]); assert.equal(rejected(view.controller).length, 5);
  assert.equal(view.controller.getSnapshot().draft, "Latest draft 5");
  view.controller.dismissRejected(rejected(view.controller)[0].id);
  const reply = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => reply.promise);
  view.controller.setDraft("Another pending rejection"); const operation = view.controller.send(); view.controller.setDraft("Another newer draft");
  view.controller.dismissRejected(rejected(view.controller)[0].id);
  reply.reject(new RoomChatRequestError(400, "INVALID_INPUT")); await operation;
  assert.equal(rejected(view.controller).length, 4);
  assert(rejected(view.controller).some(item => item.body === "Another pending rejection"));
  assert.deepEqual(view.controller.getSnapshot().failed, [original]); view.controller.stop();
});

for (const backlog of [100, 101, 120, 350]) {
  test(`R09 final deferred signal completes ${backlog} outstanding messages with bounded ordered retention`, async () => {
    const view = fixture(); await view.controller.verify(); view.controller.setDraft("ACK sets automatic pacing"); await view.controller.send();
    for (let n = 2; n <= backlog + 1; n++) view.rows.push(message(n));
    const refresh = createRoomLiveRefresh(async () => { await view.controller.reconcileLive(); return view.controller.getSnapshot().hasMoreNewer; }, view.clock);
    refresh.signal(); await view.clock.advance(30_000);
    try {
      const state = view.controller.getSnapshot(); assert.equal(state.messages.at(-1)?.id, `message-${backlog + 1}`);
      assert(state.messages.length <= 200); assert.equal(state.hasMoreNewer, false); assert.deepEqual(state.ownMessages, []);
      assert.deepEqual(state.messages.map(row => row.id), view.rows.slice(-state.messages.length).map(row => row.id));
      assert(view.queries.every(query => query.ids.length <= 200 && (query.limit ?? 100) <= 100));
      assert.equal(view.maximumActive(), 1); assert.equal(view.active(), 0); assert.equal(view.clock.timers.size, 0);
    } finally { refresh.stop(); view.controller.stop(); }
  });
}

test("R09 deferred ACK reconciliation alone drains 350 messages without a socket hint", async () => {
  const view = fixture(); await view.controller.verify(); await view.controller.reconcileLive();
  for (let n = 1; n <= 350; n++) view.rows.push(message(n));
  view.controller.setDraft("Own ACK does not become the read frontier"); await view.controller.send();
  await view.clock.advance(30_000);
  const state = view.controller.getSnapshot(); assert.equal(state.messages.at(-1)?.id, "message-351");
  assert.equal(state.hasMoreNewer, false); assert(state.messages.length <= 200);
  assert.deepEqual(state.messages.map(row => row.id), view.rows.slice(-state.messages.length).map(row => row.id));
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); view.controller.stop();
});

test("R09 a mid-retrieval 429 resumes the canonical checkpoint and final-page work after coalesced hints", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("First ACK"); await view.controller.send();
  for (let n = 2; n <= 121; n++) view.rows.push(message(n));
  let limited = false;
  view.reconcile(async (query, signal) => { if (position(query.after) === 101 && !limited) { limited = true; throw new RoomChatRequestError(429, "RATE_LIMITED", 4_000); } return view.normal(query, signal); });
  await view.controller.reconcileLive(); await view.clock.advance(4_200);
  assert(limited); const requestsDuringCooldown = view.queries.length;
  for (let n = 0; n < 100; n++) await view.controller.reconcileLive();
  await view.clock.advance(3_999); assert.equal(view.queries.length, requestsDuringCooldown);
  await view.clock.advance(1); await view.clock.advance(10_000);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-121");
  assert.equal(view.controller.getSnapshot().hasMoreNewer, false);
  assert.equal(view.queries.filter(query => position(query.after) === 101).length, 2);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); view.controller.stop();
});

for (const queued of ["older", "initial"] as const) {
  test(`R09 an explicit queued ${queued} request survives a held automatic response returning 429`, async () => {
    const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
    view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
    for (let n = 251; n <= 600; n++) view.rows.push(message(n));
    const held = deferred<RoomMessageReconciliation>(); let calls = 0;
    view.reconcile(async (query, signal) => {
      calls++; if (calls === 1) return held.promise;
      if (!query.before && !query.after) return { page: page(view.rows.slice(-50), { direction: "initial" }), allowedIds: query.ids, reset: false };
      return view.normal(query, signal);
    });
    const automatic = view.controller.reconcileLive(); await flush();
    const manual = queued === "older" ? view.controller.older() : view.controller.latest();
    held.reject(new RoomChatRequestError(429, "RATE_LIMITED", 5_000)); await automatic; await manual;
    const count = view.queries.length;
    assert.equal(view.active(), 0); assert.equal(view.clock.timers.size, 1);
    await view.clock.advance(4_999); assert.equal(view.queries.length, count);
    await view.clock.advance(1);
    const first = view.queries[count]!;
    const recovered = view.queries.slice(count);
    assert(recovered.length <= 2, "Navigation and its coalesced newer follow-up stay bounded.");
    if (recovered[1]) {
      assert.equal(recovered[1].before, undefined);
      assert.equal(position(recovered[1].after), queued === "older" ? 250 : 600);
    }
    if (queued === "older") {
      assert.equal(position(first.before), 201); assert.equal(first.after, undefined);
      assert.equal(view.controller.getSnapshot().messages[0]?.id, "message-101");
      assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-250");
      await view.controller.reconcileLive(); await view.clock.advance(30_000);
      assert.equal(view.controller.getSnapshot().messages[0]?.id, "message-101");
      assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-250");
      assert.equal(view.controller.getSnapshot().livePending, true);
    } else {
      assert.equal(first.before, undefined); assert.equal(first.after, undefined); assert.equal(first.limit, 50);
      assert.equal(view.controller.getSnapshot().messages[0]?.id, "message-551");
      assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-600");
      await view.clock.advance(30_000);
      assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-600");
    }
    assert.equal(view.controller.getSnapshot().access, "ready"); assert.equal(view.clock.timers.size, 0);
    assert.equal(view.active(), 0); assert.equal(view.maximumActive(), 1); view.controller.stop();
  });
}

test("R09 a deliberately retained older history anchor stops automatic eviction and keeps Jump to latest available", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 151)), { olderCursor: "before:151:seed" }));
  view.rows.unshift(...Array.from({ length: 150 }, (_, index) => message(index + 1))); await view.controller.verify();
  await view.controller.older(); await view.controller.older();
  assert.equal(view.controller.getSnapshot().messages[0]?.id, "message-1"); assert.equal(view.controller.getSnapshot().messages.length, 200);
  for (let n = 201; n <= 550; n++) view.rows.push(message(n));
  await view.controller.reconcileLive(true, () => true); await view.clock.advance(30_000);
  const state = view.controller.getSnapshot();
  assert.equal(state.messages[0]?.id, "message-1"); assert.equal(state.messages.at(-1)?.id, "message-200");
  assert.equal(position(state.newerCursor), 200); assert.equal(state.livePending, true);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); view.controller.stop();
});

test("R09 a sparse older-history window appends an incoming message when its anchor fits within the retention bound", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 13)), { olderCursor: "before:13:seed" }));
  view.rows.unshift(...Array.from({ length: 12 }, (_, index) => message(index + 1))); await view.controller.verify();
  await view.controller.older();
  const older = view.controller.getSnapshot().messages;
  assert.equal(older.length, 62); assert.equal(older[0]?.id, "message-1");
  view.rows.push(message(63)); const before = view.queries.length;
  await view.controller.reconcileLive(); await view.clock.advance(30_000);
  const state = view.controller.getSnapshot();
  assert.deepEqual(state.messages.slice(0, 62), older);
  assert.equal(state.messages.at(-1)?.id, "message-63"); assert.equal(state.messages.at(-1)?.body, "Body 63");
  assert.equal(position(state.newerCursor), 63); assert.equal(state.livePending, false);
  assert.equal(view.queries.length, before + 1); assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
  assert.equal(view.maximumActive(), 1); view.controller.stop();
});

test("R09 explicit Load older during scheduled catch-up retains its anchor without a later signal undoing it", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
  view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
  for (let n = 251; n <= 600; n++) view.rows.push(message(n));
  await view.controller.reconcileLive(); assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-350");
  assert.equal(view.clock.timers.size, 1); await view.controller.older();
  const anchor = view.controller.getSnapshot().messages[0]?.id;
  assert.equal(anchor, "message-101");
  await view.controller.reconcileLive(); await view.clock.advance(30_000);
  assert.equal(view.controller.getSnapshot().messages[0]?.id, anchor);
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-250");
  assert.equal(view.controller.getSnapshot().livePending, true); assert.equal(view.clock.timers.size, 0);
  view.controller.stop();
});

test("R09 a foreground conceal and verification preserve an older reading window until explicit Jump to latest", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 151)), { olderCursor: "before:151:seed" }));
  view.rows.unshift(...Array.from({ length: 150 }, (_, index) => message(index + 1))); await view.controller.verify();
  await view.controller.older(); await view.controller.older();
  const olderIds = view.controller.getSnapshot().messages.map(row => row.id);
  for (let n = 201; n <= 550; n++) view.rows.push(message(n));
  view.reconcile(async (query, signal) => query.before || query.after ? view.normal(query, signal)
    : { page: page(view.rows.slice(-50), { direction: "initial" }), allowedIds: query.ids, reset: false });
  view.controller.conceal(); await view.controller.verify(); await view.clock.advance(30_000);
  assert.equal(view.controller.getSnapshot().access, "ready");
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), olderIds);
  assert.equal(position(view.controller.getSnapshot().newerCursor), 200);
  assert.equal(view.controller.getSnapshot().livePending, true); assert.equal(view.clock.timers.size, 0);
  await view.controller.latest();
  assert.equal(view.controller.getSnapshot().messages.at(-1)?.id, "message-550");
  assert.equal(view.controller.getSnapshot().livePending, false); assert.equal(view.clock.timers.size, 0);
  view.controller.stop();
});

for (const invalid of ["missing cursor", "fresh opaque cursor without logical progress"] as const) {
  test(`R09 ${invalid} terminates automatic retrieval without spinning`, async () => {
    const view = fixture(page([message(1)])); await view.controller.verify(); await view.controller.reconcileLive();
    let serial = 0;
    view.reconcile(async query => ({ page: page(invalid === "missing cursor" ? [] : [message(1)], { hasMoreNewer: true, newerCursor: invalid === "missing cursor" ? null : `after:1:fresh-${++serial}` }), allowedIds: query.ids, reset: false }));
    const before = view.queries.length; await view.controller.reconcileLive(); await view.clock.advance(60_000);
    assert(view.queries.length - before <= 2); assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
    assert.deepEqual(visible(view.controller), ["message-1"]); view.controller.stop();
  });
}

test("R09 adversarial fresh identifiers and opaque cursors cannot create a permanent automatic loop", async () => {
  const view = fixture(page([message(1)])); await view.controller.verify(); await view.controller.reconcileLive();
  let serial = 0;
  view.reconcile(async query => ({ page: page([message(1_000 + ++serial)], { hasMoreNewer: true, newerCursor: `after:${1_000 + serial}:fresh-${serial}` }), allowedIds: query.ids, reset: false }));
  const before = view.queries.length; await view.controller.reconcileLive();
  for (let n = 0; n < 20; n++) { await view.clock.advance(1_000); await view.controller.reconcileLive(); }
  await view.clock.advance(200_000);
  assert(view.queries.length - before <= 64, "External hints during the same drain cannot restart its bounded page allowance.");
  assert(view.queries.length - before >= 4); assert.equal(view.controller.getSnapshot().access, "temporary");
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
  view.reconcile(view.normal); await view.controller.refresh(); assert.equal(view.controller.getSnapshot().access, "ready");
  assert.equal(view.clock.timers.size, 0); view.controller.stop();
});

test("R09 fallback automatic catch-up also pauses visibly at the bounded page allowance", async () => {
  const view = fixture(page([message(1)]), true); await view.controller.verify(); await view.controller.reconcileLive();
  let serial = 0;
  view.reconcile(async query => ({ page: page([message(1_000 + ++serial)], { hasMoreNewer: true, newerCursor: `after:${1_000 + serial}:fresh-${serial}` }), allowedIds: query.ids, reset: false }));
  const before = view.queries.length; await view.controller.reconcileLive(); await view.clock.advance(200_000);
  assert(view.queries.length - before <= 64); assert.equal(view.controller.getSnapshot().access, "temporary");
  assert.match(view.controller.getSnapshot().error, /bounded|paused|catch-up/i);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); view.controller.stop();
});

for (const cancel of ["deny", "stop", "conceal"] as const) {
  test(`R09 ${cancel} fences and cancels scheduled automatic continuation`, async () => {
    const view = fixture(); await view.controller.verify(); await view.controller.reconcileLive();
    for (let n = 1; n <= 350; n++) view.rows.push(message(n));
    await view.controller.reconcileLive(); assert.equal(view.clock.timers.size, 1);
    const count = view.queries.length; view.controller[cancel](); await view.clock.advance(60_000);
    assert.equal(view.queries.length, count); assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
    if (cancel !== "conceal") assert.deepEqual(visible(view.controller), []);
    else assert.equal(view.controller.getSnapshot().access, "checking");
    view.controller.stop();
  });
}

test("R09 revocation aborts an active continuation and fences its eventual successful response", async () => {
  const view = fixture(); await view.controller.verify(); await view.controller.reconcileLive();
  for (let n = 1; n <= 350; n++) view.rows.push(message(n));
  const held = deferred<RoomMessageReconciliation>(); let signal: AbortSignal | undefined;
  view.reconcile((_query, input) => { signal = input; return held.promise; });
  await view.controller.reconcileLive(); await view.clock.advance(2_100);
  assert.equal(view.active(), 1); view.controller.deny(); assert.equal(signal?.aborted, true);
  held.resolve({ page: page(view.rows.slice(0, 100), { hasMoreNewer: true }), allowedIds: [], reset: false }); await flush(); await view.clock.advance(60_000);
  assert.deepEqual(visible(view.controller), []); assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
});

test("R10 multiple later ACKs survive an earlier snapshot and cooldown, then deduplicate around an intervening peer", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 51)))); await view.controller.verify();
  const held = deferred<RoomMessageReconciliation>(); let calls = 0;
  view.reconcile(async (query, signal) => { calls++; if (calls === 1) return held.promise; if (calls === 2) throw new RoomChatRequestError(429, "RATE_LIMITED", 5_000); return view.normal(query, signal); });
  const history = view.controller.reconcileLive(); await flush(); const originalIds = view.queries.at(-1)!.ids;
  view.rows.push(message(101));
  view.controller.setDraft("Own 102"); const first = view.controller.send(); await flush();
  view.controller.setDraft("Own 103"); const second = view.controller.send(); await flush();
  assert.deepEqual(view.controller.getSnapshot().ownMessages.map(row => row.id), ["message-102", "message-103"]);
  held.resolve({ page: page([], { newerCursor: "after:100:earlier" }), allowedIds: originalIds, reset: false });
  await history; await first; await second; await view.clock.advance(2_100);
  assert.deepEqual(view.controller.getSnapshot().ownMessages.map(row => row.id), ["message-102", "message-103"]);
  assert.equal(position(view.controller.getSnapshot().newerCursor), 100);
  await view.clock.advance(5_000);
  const state = view.controller.getSnapshot();
  assert.deepEqual(state.messages.slice(-3).map(row => row.id), ["message-101", "message-102", "message-103"]);
  assert.deepEqual(state.ownMessages, []); assert.equal(new Set(visible(view.controller)).size, visible(view.controller).length);
  assert.equal(position(state.newerCursor), 103); assert.equal(view.maximumActive(), 1); assert.equal(view.clock.timers.size, 0);
  view.controller.stop();
});

test("R10 a later visibility decision explicitly covering an own ACK can remove it", async () => {
  const view = fixture(); await view.controller.verify();
  const held = deferred<RoomMessageReconciliation>(); let calls = 0;
  view.reconcile(async query => {
    calls++; if (calls === 1) return held.promise;
    assert(query.ids.includes("message-1")); return { page: page([]), allowedIds: [], reset: false };
  });
  const history = view.controller.reconcileLive(); view.controller.setDraft("Own ACK is later evaluated"); const send = view.controller.send(); await flush();
  held.resolve({ page: page([]), allowedIds: [], reset: false }); await history; await send;
  assert.deepEqual(visible(view.controller), ["message-1"]);
  await view.clock.advance(2_100); assert.deepEqual(visible(view.controller), []);
  assert.equal(view.clock.timers.size, 0); view.controller.stop();
});

for (const accessChange of ["visibility reset", "confirmed denial"] as const) {
  test(`R10 ${accessChange} overrides provisional ACK protection`, async () => {
    const view = fixture(); await view.controller.verify(); const held = deferred<RoomMessageReconciliation>();
    view.reconcile(() => held.promise);
    const history = view.controller.reconcileLive(); view.controller.setDraft("New own message"); const send = view.controller.send(); await flush();
    assert.deepEqual(visible(view.controller), ["message-1"]);
    if (accessChange === "visibility reset") held.resolve({ page: page([], { direction: "initial", visibilityKey: "new-security-context" }), allowedIds: [], reset: true });
    else held.reject(new RoomChatRequestError(404, "NOT_AVAILABLE"));
    await history; await send; await view.clock.advance(10_000);
    assert.deepEqual(visible(view.controller), []);
    assert.equal(view.controller.getSnapshot().access, accessChange === "visibility reset" ? "ready" : "denied");
    assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); view.controller.stop();
  });
}

test("R10 fallback authority snapshots protect only later same-context ACKs until canonical retrieval", async () => {
  const view = fixture(page([]), true); await view.controller.verify();
  const held = deferred<Awaited<ReturnType<ChatTransport["authority"]>>>(); let authorities = 0, reads = 0;
  view.authority(async ids => { authorities++; return authorities === 1 ? held.promise : { room, visibilityKey: "one", allowedIds: ids }; });
  view.reconcile(async (query, signal) => {
    reads++; if (reads === 1) return { page: page([]), allowedIds: [], reset: false };
    if (reads === 2) throw new RoomChatRequestError(429, "RATE_LIMITED", 5_000);
    return view.normal(query, signal);
  });
  const history = view.controller.reconcileLive(); await flush();
  view.controller.setDraft("Fallback ACK"); const send = view.controller.send(); await flush();
  held.resolve({ room, visibilityKey: "one", allowedIds: [] }); await history; await send;
  assert.deepEqual(visible(view.controller), ["message-1"]);
  await view.clock.advance(2_100); assert.deepEqual(visible(view.controller), ["message-1"]);
  await view.clock.advance(5_000);
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), ["message-1"]); assert.deepEqual(view.controller.getSnapshot().ownMessages, []);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.maximumActive(), 1); view.controller.stop();
});

test("R10 fallback changed visibility never preserves an ACK across a required initial reset", async () => {
  const view = fixture(page([]), true); await view.controller.verify();
  const held = deferred<Awaited<ReturnType<ChatTransport["authority"]>>>();
  view.authority(() => held.promise);
  view.reconcile(async query => {
    assert.equal(query.before, undefined); assert.equal(query.after, undefined);
    return { page: page([], { direction: "initial", visibilityKey: "new-security-context" }), allowedIds: [], reset: false };
  });
  const history = view.controller.reconcileLive(); view.controller.setDraft("Own before fallback reset"); const send = view.controller.send(); await flush();
  held.resolve({ room, visibilityKey: "new-security-context", allowedIds: [] }); await history; await send;
  assert.deepEqual(visible(view.controller), []); view.controller.stop(); assert.equal(view.clock.timers.size, 0);
});

test("R10 fallback visibility explicitly covering an ACK can reject it after the earlier snapshot retains it", async () => {
  const view = fixture(page([]), true); await view.controller.verify();
  const held = deferred<Awaited<ReturnType<ChatTransport["authority"]>>>(); let authorities = 0;
  view.authority(async ids => {
    authorities++; if (authorities === 1) return held.promise;
    assert(ids.includes("message-1")); return { room, visibilityKey: "one", allowedIds: [] };
  });
  view.reconcile(async () => ({ page: page([]), allowedIds: [], reset: false }));
  const history = view.controller.reconcileLive(); view.controller.setDraft("Fallback evaluated ACK"); const send = view.controller.send(); await flush();
  held.resolve({ room, visibilityKey: "one", allowedIds: [] }); await history; await send;
  assert.deepEqual(visible(view.controller), ["message-1"]);
  await view.clock.advance(2_100); assert.deepEqual(visible(view.controller), []);
  assert.equal(view.clock.timers.size, 0); view.controller.stop();
});

test("R10 an unexpected changed fingerprint cannot retain a late ACK behind a partial history response", async () => {
  const view = fixture(); await view.controller.verify(); const held = deferred<RoomMessageReconciliation>();
  view.reconcile(() => held.promise);
  const history = view.controller.reconcileLive(); view.controller.setDraft("Late ACK before invalid reset"); const send = view.controller.send(); await flush();
  assert.deepEqual(visible(view.controller), ["message-1"]);
  held.resolve({ page: page([], { visibilityKey: "changed", direction: "newer" }), allowedIds: [], reset: false });
  await history; await send;
  assert.deepEqual(visible(view.controller), []); assert.equal(view.controller.getSnapshot().access, "temporary");
  assert.equal(view.clock.timers.size, 0); view.controller.stop();
});

test("R11-A an automatic cooldown signal preserves queued older navigation and its subsequent incoming message", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
  view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
  const held = deferred<RoomMessageReconciliation>(); let calls = 0;
  view.reconcile(async (query, signal) => { calls++; return calls === 1 ? held.promise : view.normal(query, signal); });
  const automatic = view.controller.reconcileLive(); await flush(); const older = view.controller.older();
  held.reject(new RoomChatRequestError(429, "RATE_LIMITED", 5_000)); await automatic; await older;
  view.rows.push(message(251)); await view.controller.reconcileLive();
  const count = view.queries.length;
  try {
    assert.equal(view.clock.timers.size, 1); await view.clock.advance(4_999); assert.equal(view.queries.length, count);
    await view.clock.advance(1);
    const first = view.queries[count]; assert(first);
    assert.equal(position(first.before), 201); assert.equal(first.after, undefined);
    await view.clock.advance(20_000);
    assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 151 }, (_, index) => `message-${index + 101}`));
    assert.equal(view.maximumActive(), 1); assert.equal(view.active(), 0); assert.equal(view.clock.timers.size, 0);
  } finally { view.controller.stop(); }
});

async function r11Cooldown(view: ReturnType<typeof fixture>) {
  const held = deferred<RoomMessageReconciliation>(); let calls = 0;
  view.reconcile(async (query, signal) => {
    calls++; if (calls === 1) return held.promise;
    if (!query.before && !query.after) return { page: page(view.rows.slice(-50), { direction: "initial" }), allowedIds: query.ids, reset: false };
    return view.normal(query, signal);
  });
  const automatic = view.controller.reconcileLive(); await flush(); const older = view.controller.older();
  held.reject(new RoomChatRequestError(429, "RATE_LIMITED", 5_000)); await automatic; await older;
}

test("R11-C forty cooldown signals coalesce behind older navigation and finish all 151 messages without another signal", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 101)), { olderCursor: "before:101:seed" }));
  view.rows.unshift(...Array.from({ length: 100 }, (_, index) => message(index + 1))); await view.controller.verify();
  await r11Cooldown(view); view.rows.push(message(151));
  const before = view.queries.length;
  for (let n = 0; n < 40; n++) await view.controller.reconcileLive();
  assert.equal(view.queries.length, before); assert.equal(view.clock.timers.size, 1);
  await view.clock.advance(4_999); assert.equal(view.queries.length, before);
  await view.clock.advance(1); await view.clock.advance(30_000);
  assert.equal(position(view.queries[before]?.before), 101); assert.equal(view.queries[before]?.after, undefined);
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 151 }, (_, index) => `message-${index + 1}`));
  assert.equal(view.queries.length, before + 2); assert.equal(view.maximumActive(), 1);
  assert.equal(view.active(), 0); assert.equal(view.clock.timers.size, 0);
  const idleCount = view.queries.length; await view.clock.advance(60_000); assert.equal(view.queries.length, idleCount);
  view.controller.stop();
});

test("R11-D an explicit Jump to latest replaces queued older navigation despite further automatic cooldown activity", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
  view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
  await r11Cooldown(view);
  for (let n = 251; n <= 260; n++) view.rows.push(message(n));
  await view.clock.advance(1_000);
  for (let n = 0; n < 10; n++) await view.controller.reconcileLive();
  await view.controller.latest();
  for (let n = 0; n < 30; n++) await view.controller.reconcileLive();
  const before = view.queries.length;
  assert.equal(view.clock.timers.size, 1); await view.clock.advance(3_999); assert.equal(view.queries.length, before);
  await view.clock.advance(1); await view.clock.advance(30_000);
  const first = view.queries[before]; assert(first);
  assert.equal(first.before, undefined); assert.equal(first.after, undefined); assert.equal(first.limit, 50);
  assert(view.queries.slice(before).every(query => !query.before));
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 50 }, (_, index) => `message-${index + 211}`));
  assert.equal(view.controller.getSnapshot().livePending, false); assert.equal(view.clock.timers.size, 0);
  assert.equal(view.maximumActive(), 1); assert.equal(view.active(), 0); view.controller.stop();
});

test("R11-E confirmed denial cancels older and coalesced newer recovery and clears all protected authored copies", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
  view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
  view.controller.setDraft("Unknown protected body"); view.send(async () => { throw new TypeError("Uncertain persistence"); }); await view.controller.send();
  const rejection = deferred<Awaited<ReturnType<ChatTransport["send"]>>>(); view.send(() => rejection.promise);
  view.controller.setDraft("Rejected protected body"); const submitted = view.controller.send(); view.controller.setDraft("New protected draft");
  rejection.reject(new RoomChatRequestError(400, "INVALID_INPUT")); await submitted;
  assert.equal(view.controller.getSnapshot().failed.length, 1); assert.equal(rejected(view.controller).length, 1);
  await r11Cooldown(view); view.rows.push(message(251)); await view.controller.reconcileLive();
  const callbacks = [...view.clock.timers.values()].map(timer => timer.callback), before = view.queries.length;
  assert.equal(callbacks.length, 1); view.controller.deny(); await view.clock.advance(60_000);
  for (const callback of callbacks) callback(); await view.controller.reconcileLive(); await flush();
  assert.equal(view.queries.length, before); assert.equal(view.controller.getSnapshot().access, "denied");
  assert.deepEqual(visible(view.controller), []); assert.equal(view.controller.getSnapshot().draft, "");
  assert.deepEqual(view.controller.getSnapshot().failed, []); assert.deepEqual(rejected(view.controller), []);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0);
});

test("R11-F an older recovery at the 200-message boundary preserves its anchor until an explicit latest request", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 501)), { olderCursor: "before:501:seed" }));
  view.rows.unshift(...Array.from({ length: 500 }, (_, index) => message(index + 1))); await view.controller.verify();
  await view.controller.older(); await view.controller.older();
  assert.equal(view.controller.getSnapshot().messages.length, 200); assert.equal(view.controller.getSnapshot().messages[0]?.id, "message-301");
  await r11Cooldown(view);
  for (let n = 551; n <= 900; n++) view.rows.push(message(n));
  const before = view.queries.length;
  for (let n = 0; n < 40; n++) await view.controller.reconcileLive();
  await view.clock.advance(30_000);
  assert.equal(position(view.queries[before]?.before), 301); assert.equal(view.queries[before]?.after, undefined);
  const retained = view.controller.getSnapshot();
  assert.deepEqual(retained.messages.map(row => row.id), Array.from({ length: 200 }, (_, index) => `message-${index + 201}`));
  assert.equal(position(retained.newerCursor), 400); assert.equal(retained.livePending, true);
  assert.equal(view.queries.length, before + 2); assert.equal(view.clock.timers.size, 0);
  await view.controller.latest();
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 50 }, (_, index) => `message-${index + 851}`));
  assert.equal(view.controller.getSnapshot().livePending, false); assert.equal(view.clock.timers.size, 0);
  assert.equal(view.maximumActive(), 1); assert.equal(view.active(), 0); view.controller.stop();
});

test("R11-G disposal cancels the single cooldown timer and stale dirty callbacks cannot restart the workspace", async () => {
  const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
  view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
  await r11Cooldown(view); view.rows.push(message(251));
  for (let n = 0; n < 40; n++) await view.controller.reconcileLive();
  const callbacks = [...view.clock.timers.values()].map(timer => timer.callback), before = view.queries.length;
  assert.equal(callbacks.length, 1); view.controller.stop(); await view.clock.advance(60_000);
  for (const callback of callbacks) callback(); await view.controller.reconcileLive(); await flush();
  assert.equal(view.queries.length, before); assert.deepEqual(visible(view.controller), []);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.active(), 0); assert.equal(view.maximumActive(), 1);
});

for (const later of ["older", "refresh"] as const) {
  test(`R11 a failed earlier explicit operation cannot replace a later queued ${later} decision`, async () => {
    const view = fixture(page(Array.from({ length: 50 }, (_, index) => message(index + 201)), { olderCursor: "before:201:seed" }));
    view.rows.unshift(...Array.from({ length: 200 }, (_, index) => message(index + 1))); await view.controller.verify();
    const held = deferred<RoomMessageReconciliation>(); let calls = 0;
    view.reconcile(async (query, signal) => { calls++; return calls === 1 ? held.promise : view.normal(query, signal); });
    const active = later === "older" ? view.controller.refresh() : view.controller.older(); await flush();
    const manual = later === "older" ? view.controller.older() : view.controller.refresh();
    held.reject(new RoomChatRequestError(429, "RATE_LIMITED", 5_000)); await active; await manual;
    view.rows.push(message(251)); const before = view.queries.length;
    assert.equal(view.clock.timers.size, 1); await view.clock.advance(4_999); assert.equal(view.queries.length, before);
    await view.clock.advance(1); await view.clock.advance(30_000);
    const recovered = view.queries.slice(before); assert(recovered[0]);
    if (later === "older") {
      assert.equal(position(recovered[0].before), 201); assert.equal(recovered[0].after, undefined);
      assert.equal(recovered.length, 2); assert.equal(recovered[1].before, undefined); assert.equal(position(recovered[1].after), 250);
      assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 151 }, (_, index) => `message-${index + 101}`));
    } else {
      assert.equal(recovered.length, 1); assert.equal(recovered[0].before, undefined); assert.equal(position(recovered[0].after), 250);
      assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), Array.from({ length: 51 }, (_, index) => `message-${index + 201}`));
    }
    assert.equal(view.controller.getSnapshot().access, "ready"); assert.equal(view.maximumActive(), 1);
    assert.equal(view.active(), 0); assert.equal(view.clock.timers.size, 0); view.controller.stop();
  });
}
