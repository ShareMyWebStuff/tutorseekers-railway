import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomChatController, RoomChatRequestError, type ChatTransport, type RoomChatClock } from "../src/components/chat-messages/controller";
import { createRoomLiveRefresh } from "../src/components/chat-messages/live-refresh";
import { roomRetryAfterMs, roomRetryFallbackMs } from "../src/components/chat-messages/retry-after";
import { createRoomChatTransport } from "../src/components/chat-messages/transport";
import type { RoomChatMessage, RoomChatRoom, RoomMessagePage } from "../src/lib/chat-rooms/message-types";

const room: RoomChatRoom = { id: "room", name: "Room", description: null, subject: null, educationLevel: null, rules: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30, canSend: true, readOnlyMessage: null, canLeave: true, canManage: false };
const message = (n: number): RoomChatMessage => ({ id: `message-${n}`, body: `Body ${n}`, createdAt: "2026-12-18T10:00:00Z", displayName: "Member", isOwnMessage: false });
const page = (items: readonly RoomChatMessage[], extra: Partial<RoomMessagePage> = {}): RoomMessagePage => ({ room, items, direction: "newer", visibilityKey: "one", olderCursor: null, newerCursor: `after-${items.at(-1)?.id.split("-").at(-1) ?? 0}`, rangeBeforeCursor: null, rangeAfterCursor: null, hasMoreNewer: false, ...extra });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Clock implements RoomChatClock {
  time = 0; serial = 0;
  readonly timers = new Map<ReturnType<typeof setTimeout>, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => {
    const id = ++this.serial as unknown as ReturnType<typeof setTimeout>;
    this.timers.set(id, { at: this.time + delay, callback }); return id;
  };
  clearTimeout = (id: ReturnType<typeof setTimeout>) => { this.timers.delete(id); };
  async advance(milliseconds: number) {
    const until = this.time + milliseconds;
    for (let count = 0; count < 10_000; count++) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) { this.time = until; await flush(); return; }
      this.time = next[1].at; this.timers.delete(next[0]); next[1].callback(); await flush();
    }
    throw new Error("A bounded scheduler must not spin.");
  }
}
function fixture(clock = new Clock()) {
  const rows: RoomChatMessage[] = [];
  const starts: number[] = [], attempts: { id: string; body: string }[] = [];
  let number = 0;
  let reconcile: NonNullable<ChatTransport["reconcile"]> = async query => {
    starts.push(clock.now());
    const after = Number(query.after?.split("-").at(-1) ?? 0);
    const items = rows.filter(row => Number(row.id.split("-").at(-1)) > after).slice(0, 100);
    return { page: page(items, { newerCursor: `after-${items.at(-1)?.id.split("-").at(-1) ?? after}`, hasMoreNewer: rows.some(row => Number(row.id.split("-").at(-1)) > (items.length ? Number(items.at(-1)!.id.split("-").at(-1)) : after)) }), allowedIds: query.ids, reset: false };
  };
  const normalReconcile = reconcile;
  let send: ChatTransport["send"] = async () => ({ message: message(999), idempotent: false });
  const controller = createRoomChatController({ context: "original-context", departure: null, room, page: page([]) }, {
    read: async () => { throw new Error("Production reconciliation must not use a second history request."); },
    authority: async () => { throw new Error("Production reconciliation must not use a second authority request."); },
    reconcile: (query, signal) => reconcile(query, signal),
    send: (attempt, signal) => { attempts.push(attempt); return send(attempt, signal); },
  }, () => `logical-${++number}`, clock);
  return { clock, controller, rows, starts, attempts, normalReconcile,
    reconcile(value: typeof reconcile) { reconcile = value; }, send(value: typeof send) { send = value; } };
}

test("Retry-After accepts delay seconds and HTTP dates with bounded malformed fallback", () => {
  const now = Date.parse("2026-12-18T10:00:00Z");
  assert.equal(roomRetryAfterMs("46", now), 46_000);
  assert.equal(roomRetryAfterMs("Fri, 18 Dec 2026 10:00:12 GMT", now), 12_000);
  for (const value of [null, "", "oops", "-4", "1e300"]) assert.equal(roomRetryAfterMs(value, now), roomRetryFallbackMs);
  assert.equal(roomRetryAfterMs("9999999999", now), 300_000);
  assert.equal(roomRetryAfterMs("0", now), 1_000);
});

test("combined transport preserves original context and parses a genuine 429 Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  try {
    let received = false;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "/api/chat-rooms/room/messages/reconcile");
      assert.equal((init?.headers as Record<string, string>)["X-Chat-Context"], "original-context");
      assert.equal(init?.method, "POST"); assert.equal(init?.cache, "no-store");
      assert.deepEqual(JSON.parse(String(init?.body)), { ids: ["one"], after: "frontier", limit: 100, visibilityKey: "one" });
      received = true;
      return new Response(JSON.stringify({ ok: false, error: { code: "RATE_LIMITED", message: "Please wait." } }), { status: 429, headers: { "Retry-After": "46" } });
    };
    const transport = createRoomChatTransport("room", "original-context");
    await assert.rejects(transport.reconcile!({ ids: ["one"], after: "frontier", limit: 100, visibilityKey: "one" }, new AbortController().signal), error => error instanceof RoomChatRequestError && error.status === 429 && error.retryAfterMs === 46_000);
    assert(received);
  } finally { globalThis.fetch = originalFetch; }
});

test("malformed rejection contracts remain unknown sends and retries retain the exact original UUID and body", async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    () => new Response("gateway throttle", { status: 429, headers: { "Retry-After": "46" } }),
    () => Response.json({ ok: false, error: { code: "RATE_LIMITED" } }, { status: 429 }),
    () => Response.json({ ok: false, error: { code: "UNRECOGNIZED", message: "proxy" } }, { status: 429 }),
    () => new Response("gateway validation", { status: 400 }),
    () => Response.json({ ok: false, error: { code: "UNRECOGNIZED", message: "proxy" } }, { status: 403 }),
  ];
  try {
    for (const reject of cases) {
      let rejected = false;
      const attempts: unknown[] = [];
      globalThis.fetch = async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/reconcile")) return Response.json({ ok: true, result: { page: page([]), allowedIds: body.ids, reset: false } });
        attempts.push(body);
        if (!rejected) { rejected = true; return reject(); }
        return Response.json({ ok: true, result: { message: message(1), idempotent: true } });
      };
      const controller = createRoomChatController({ context: "original-context", departure: null, room, page: page([]) }, createRoomChatTransport("room", "original-context"), () => "original-uuid", new Clock());
      await controller.verify(); controller.setDraft("Exact unknown body"); await controller.send();
      assert.equal(controller.getSnapshot().sendFailure, "infrastructure");
      assert.equal(controller.getSnapshot().access, "ready"); assert.equal(controller.getSnapshot().failed.length, 1);
      assert.equal(controller.getSnapshot().sendCooldownUntil, null);
      await controller.retry(controller.getSnapshot().failed[0].id);
      assert.deepEqual(attempts, [{ body: "Exact unknown body", clientMessageId: "original-uuid" }, { body: "Exact unknown body", clientMessageId: "original-uuid" }]);
      assert.deepEqual(controller.getSnapshot().failed, []); controller.stop();
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("reconciliation transport rejects allowed identifiers outside the exact requested visible set", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ ok: true, result: { page: page([]), allowedIds: ["not-requested"], reset: false } });
    await assert.rejects(createRoomChatTransport("room", "context").reconcile!({ ids: ["requested"], after: "frontier" }, new AbortController().signal), error => error instanceof RoomChatRequestError && error.status === 503);
  } finally { globalThis.fetch = originalFetch; }
});

test("two tabs catch 120 separately timed hints with bounded shared read demand and final ordered content", async () => {
  const clock = new Clock(), first = fixture(clock), second = fixture(clock);
  // Both tabs use one server-authoritative fixture and the default 120/minute budget.
  const sharedStarts: number[] = [];
  for (const view of [first, second]) view.reconcile(async (query, signal) => {
    const recent = sharedStarts.filter(at => at > clock.now() - 60_000);
    if (recent.length >= 120) throw new RoomChatRequestError(429, "RATE_LIMITED", 1_000);
    sharedStarts.push(clock.now());
    return first.normalReconcile(query, signal);
  });
  await first.controller.verify(); await second.controller.verify();
  const refreshes = [first, second].map(view => createRoomLiveRefresh(async () => {
    await view.controller.reconcileLive(); return view.controller.getSnapshot().hasMoreNewer;
  }, clock));
  for (let n = 1; n <= 120; n++) {
    first.rows.push(message(n)); for (const refresh of refreshes) refresh.signal(); await clock.advance(500);
  }
  await clock.advance(5_000);
  for (const view of [first, second]) assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), first.rows.map(row => row.id));
  assert(sharedStarts.length <= 62, `Expected paced requests, got ${sharedStarts.length}.`);
  for (const refresh of refreshes) refresh.stop(); for (const view of [first, second]) view.controller.stop();
  assert.equal(clock.timers.size, 0);
});

test("hundreds of hints during an active request retain only one paced final reconciliation", async () => {
  const view = fixture(); await view.controller.verify();
  let release!: () => void, calls = 0, running = 0, maximum = 0;
  const held = new Promise<void>(done => { release = done; });
  view.reconcile(async (query, signal) => {
    calls++; running++; maximum = Math.max(maximum, running);
    try { if (calls === 1) await held; return await view.normalReconcile(query, signal); }
    finally { running--; }
  });
  view.rows.push(message(1)); const operation = view.controller.reconcileLive();
  const hints = Array.from({ length: 250 }, () => view.controller.reconcileLive());
  assert.equal(calls, 1); assert.equal(view.clock.timers.size, 0);
  view.rows.push(message(2)); release(); await operation; await Promise.all(hints);
  assert.equal(calls, 1); assert.equal(view.clock.timers.size, 1);
  await view.clock.advance(2_100);
  assert.equal(calls, 2); assert.equal(maximum, 1); assert.equal(view.clock.timers.size, 0);
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), ["message-1", "message-2"]);
  view.controller.stop();
});

test("R55 live growth preserves reaction authority but a visibility reset with identical IDs retires it", async () => {
  const view = fixture();
  view.rows.push(message(1));
  await view.controller.verify();
  const before = view.controller.getSnapshot().historyAuthority;
  view.rows.push(message(2));
  await view.controller.reconcileLive();
  assert.equal(view.controller.getSnapshot().historyAuthority, before);
  view.reconcile(async query => ({
    page: page(view.rows, { direction: "initial", visibilityKey: "changed" }), allowedIds: query.ids, reset: true,
  }));
  await view.clock.advance(2100);
  await view.controller.reconcileLive();
  assert.deepEqual(view.controller.getSnapshot().messages, view.rows);
  assert.equal(view.controller.getSnapshot().historyAuthority, before + 1);
  view.controller.stop();
});

test("initial shell and visibility reset each use one consistent reconciliation without a second read", async () => {
  const clock = new Clock(); let calls = 0;
  const controller = createRoomChatController({ context: "original-context", departure: null }, {
    read: async () => { throw new Error("Unexpected legacy read."); },
    authority: async () => { throw new Error("Unexpected legacy authority request."); },
    send: async () => { throw new Error("Unexpected send."); },
    reconcile: async query => {
      calls++;
      if (calls === 1) { assert.equal(query.limit, 50); assert.equal(query.visibilityKey, undefined); }
      else { assert.equal(query.limit, 100); assert.equal(query.visibilityKey, "one"); }
      return { page: page([message(calls)], { direction: "initial", visibilityKey: calls === 1 ? "one" : "changed" }), allowedIds: [], reset: calls > 1 };
    },
  }, () => "logical", clock);
  await controller.verify(); assert.equal(calls, 1);
  controller.setDraft("Retain through visibility reset");
  await controller.reconcileLive(); assert.equal(calls, 2);
  assert.deepEqual(controller.getSnapshot().messages.map(row => row.id), ["message-2"]);
  assert.equal(controller.getSnapshot().draft, "Retain through visibility reset"); controller.stop();
});

test("429 coalesces cooldown hints, catches multiple pages automatically, and retains draft and order", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Still writing");
  let limited = true;
  view.reconcile(async (query, signal) => { if (limited) { limited = false; throw new RoomChatRequestError(429, "RATE_LIMITED", 3_000); } return view.normalReconcile(query, signal); });
  await view.controller.reconcileLive();
  for (let n = 1; n <= 125; n++) view.rows.push(message(n));
  for (let n = 0; n < 250; n++) await view.controller.reconcileLive();
  assert.equal(view.clock.timers.size, 1); assert.equal(view.controller.getSnapshot().access, "ready");
  await view.clock.advance(2_999); assert.equal(view.controller.getSnapshot().messages.length, 0);
  await view.clock.advance(1); assert.equal(view.controller.getSnapshot().messages.length, 100);
  await view.clock.advance(2_100);
  assert.deepEqual(view.controller.getSnapshot().messages.map(row => row.id), view.rows.map(row => row.id));
  assert.equal(view.controller.getSnapshot().draft, "Still writing");
  view.controller.stop(); assert.equal(view.clock.timers.size, 0);
});

test("permission invalidation masks during cooldown and confirmed revocation cancels every recovery", async () => {
  const view = fixture(); view.rows.push(message(1)); await view.controller.verify(); view.controller.setDraft("Private draft");
  view.reconcile(async () => { throw new RoomChatRequestError(429, "RATE_LIMITED", 3_000); });
  await view.controller.reconcileLive(); view.controller.conceal(); await view.controller.verify();
  assert.equal(view.controller.getSnapshot().access, "checking");
  view.controller.deny(); await view.clock.advance(10_000);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.controller.getSnapshot().access, "denied");
  assert.deepEqual(view.controller.getSnapshot().messages, []); assert.equal(view.controller.getSnapshot().draft, "");
});

test("five rejected sends retain editable text without filling unknown allowance or sending on cooldown expiry", async () => {
  const view = fixture(); await view.controller.verify();
  view.send(async () => { throw new RoomChatRequestError(429, "RATE_LIMITED", 1_000); });
  for (let n = 0; n < 5; n++) {
    view.controller.setDraft(`Draft ${n}`); await view.controller.send();
    assert.equal(view.controller.getSnapshot().failed.length, 0);
    assert.equal(view.controller.getSnapshot().sendFailure, "rate-limit");
    await view.controller.send(); assert.equal(view.attempts.length, n + 1);
    await view.clock.advance(1_000); assert.equal(view.attempts.length, n + 1);
  }
  assert.equal(view.controller.getSnapshot().draft, "Draft 4");
  view.send(async () => ({ message: message(6), idempotent: false })); await view.controller.send();
  assert.equal(view.attempts.length, 6); assert.equal(view.controller.getSnapshot().failed.length, 0);
  assert.equal(view.controller.getSnapshot().draft, ""); view.controller.stop();
});

test("unknown infrastructure retries original UUID and dismissal releases bounded memory without deleting a message", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Unknown saved outcome");
  view.send(async () => { throw new RoomChatRequestError(503); }); await view.controller.send();
  const original = view.attempts[0]; assert.equal(view.controller.getSnapshot().sendFailure, "infrastructure");
  await view.controller.retry(original.id); assert.deepEqual(view.attempts[1], original);
  view.controller.setDraft("A newer draft"); view.controller.dismissFailed(original.id);
  assert.deepEqual(view.controller.getSnapshot().failed, []);
  assert.equal(view.controller.getSnapshot().draft, "A newer draft");
  assert.match(view.controller.getSnapshot().notice, /may already have been saved/);
  view.controller.stop();
});

test("trusted validation and idempotency conflict responses remain editable and outside unknown queue", async () => {
  for (const [status, code, kind] of [[400, "INVALID_INPUT", "validation"], [409, "IDEMPOTENCY_CONFLICT", "conflict"]] as const) {
    const view = fixture(); await view.controller.verify(); view.controller.setDraft("Review this text");
    view.send(async () => { throw new RoomChatRequestError(status, code); }); await view.controller.send();
    assert.equal(view.controller.getSnapshot().sendFailure, kind);
    assert.equal(view.controller.getSnapshot().draft, "Review this text"); assert.deepEqual(view.controller.getSnapshot().failed, []);
    view.controller.stop();
  }
});

test("confirmed ACK followed by history failure stays confirmed and preserves a newer draft", async () => {
  const view = fixture(); await view.controller.verify(); view.controller.setDraft("Submitted");
  let resolve!: (value: Awaited<ReturnType<ChatTransport["send"]>>) => void;
  view.send(() => new Promise(done => { resolve = done; }));
  const operation = view.controller.send(); view.controller.setDraft("Newer draft");
  view.reconcile(async () => { throw new RoomChatRequestError(503); });
  resolve({ message: message(1), idempotent: false }); await operation;
  view.controller.conceal();
  assert.equal(view.controller.getSnapshot().failed.length, 0); assert.equal(view.controller.getSnapshot().draft, "Newer draft");
  view.controller.stop();
});
