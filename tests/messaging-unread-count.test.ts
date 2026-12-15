import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createUnreadCountController, type UnreadCountClock } from "../src/lib/messaging/client/unread-count-controller.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { isUnreadCount, unreadBadge } from "../src/lib/messaging/client/unread-count.js";
import { UnreadMessageBadge } from "../src/components/messaging/unread-message-badge.js";
import type { MessagingUnreadResponse } from "../shared/messaging.js";

const identity = { userId: "fixture-member", sessionId: "fixture-session" };
const counts = (unreadMessages = "7", unreadConversations = "3"): MessagingUnreadResponse => ({ unreadMessages, unreadConversations });
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((complete) => { resolve = complete; }); return { promise, resolve }; }
async function flush() { for (let index = 0; index < 12; index++) await Promise.resolve(); }
function fakeClock() {
  let now = 1_000_000; let nextId = 0;
  const timers = new Map<number, { at: number; callback(): void }>();
  const clock: UnreadCountClock = { now: () => now, setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { at: now + delay, callback }); return id; }, clearTimeout(timer) { timers.delete(Number(timer)); } };
  return { clock, timers, async tick(milliseconds: number) { const target = now + milliseconds; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].callback(); await flush(); } now = target; await flush(); } };
}

test("unread API preserves identity/no-store/cancellation and validates exact canonical int64 DTOs", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: unknown, options: RequestInit) => {
    calls++; assert.equal(url, "/api/messaging/unread-count"); assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin");
    const headers = new Headers(options.headers); assert.equal(headers.get("X-Messaging-Expected-User"), identity.userId); assert.equal(headers.get("X-Messaging-Expected-Session"), identity.sessionId); assert(options.signal);
    return Response.json(counts("9223372036854775807", "9007199254740993"));
  });
  assert.deepEqual(await createMessagingClient(identity).getUnreadCounts(), counts("9223372036854775807", "9007199254740993"));
  assert.equal(calls, 1);
  for (const malformed of [null, [], {}, counts("-1"), counts("01"), counts("1.5"), counts("9223372036854775808"), { ...counts(), extra: 1 }, { unreadMessages: 7, unreadConversations: "1" }]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(malformed));
    await assert.rejects(createMessagingClient(identity).getUnreadCounts(), (error: unknown) => error instanceof MessagingClientError && error.status === 503);
  }
  const abort = new AbortController(); abort.abort();
  await assert.rejects(createMessagingClient(identity).getUnreadCounts(abort.signal), { name: "AbortError" });
});

for (const [count, text, label] of [[null, "…", "Messages, unread count unavailable"], ["0", "0", "Messages, no unread messages"], ["1", "1", "Messages, 1 unread message"], ["2", "2", "Messages, 2 unread messages"], ["99", "99", "Messages, 99 unread messages"], ["100", "99+", "Messages, 100 unread messages"], ["1000", "99+", "Messages, 1000 unread messages"], ["9007199254740993", "99+", "Messages, 9007199254740993 unread messages"], ["01", "…", "Messages, unread count unavailable"], ["9223372036854775808", "…", "Messages, unread count unavailable"]] as const) {
  test(`badge presentation safely formats ${count ?? "unknown"}`, () => {
    assert.equal(unreadBadge(count).text, text); assert.equal(unreadBadge(count).label, label);
    const html = renderToStaticMarkup(createElement(UnreadMessageBadge, { count }));
    assert(html.includes(text)); assert(html.includes('aria-hidden="true"')); assert(html.includes("w-7"));
  });
}

test("count validation rejects non-canonical, negative, fractional and overflowing values", () => {
  for (const value of ["", "-0", "-1", "+1", "1e3", " 1", "1 ", "1.0", "00", 1, null, "9223372036854775808"]) assert.equal(isUnreadCount(value), false);
  for (const value of ["0", "1", "9007199254740993", "9223372036854775807"]) assert(isUnreadCount(value));
});

test("anonymous owners never fetch, initial auth coalesces and ordinary identity refresh is stable", async () => {
  const time = fakeClock(); let calls = 0;
  const controller = createUnreadCountController({ clock: time.clock, load: async () => { calls++; return counts(); } });
  controller.start(); controller.invalidate(); await time.tick(10_000); assert.equal(calls, 0);
  controller.setIdentity(identity); await time.tick(199); assert.equal(calls, 0); await time.tick(1); assert.equal(calls, 1);
  assert.equal(controller.getSnapshot().unreadMessages, "7"); controller.setIdentity({ ...identity }); await time.tick(60_000); assert.equal(calls, 1); assert.equal(time.timers.size, 0); controller.stop();
});

test("1000 invalidations keep one active request and one bounded trailing refresh", async () => {
  const time = fakeClock(); const pending = deferred<MessagingUnreadResponse>(); let calls = 0; let active = 0; let maximum = 0;
  const controller = createUnreadCountController({ clock: time.clock, load: async () => { calls++; active++; maximum = Math.max(maximum, active); try { return calls === 1 ? await pending.promise : counts("10"); } finally { active--; } } });
  controller.start(); controller.setIdentity(identity); await time.tick(200);
  for (let index = 0; index < 1000; index++) controller.invalidate("event");
  await time.tick(2_000); assert.equal(calls, 1); pending.resolve(counts("8")); await flush(); await time.tick(200);
  assert.equal(calls, 2); assert.equal(maximum, 1); assert.equal(controller.getSnapshot().unreadMessages, "10"); await time.tick(60_000); assert.equal(calls, 2); assert.equal(time.timers.size, 0); controller.stop();
});

test("continuous events cannot postpone counts past max wait and successful requests stay one second apart", async () => {
  const time = fakeClock(); const starts: number[] = [];
  const controller = createUnreadCountController({ clock: time.clock, load: async () => { starts.push(time.clock.now()); return counts(); } });
  controller.start(); controller.setIdentity(identity);
  for (let index = 0; index < 100; index++) { controller.invalidate("event"); await time.tick(100); }
  assert(starts.length >= 9 && starts.length <= 10); for (let index = 1; index < starts.length; index++) assert(starts[index] - starts[index - 1] >= 1000); controller.stop(); assert.equal(time.timers.size, 0);
});

test("stale identity and signed-out responses cannot restore private counts", async () => {
  const time = fakeClock(); const old = deferred<MessagingUnreadResponse>(); const signals: AbortSignal[] = [];
  const controller = createUnreadCountController({ clock: time.clock, load: async (owner, signal) => { signals.push(signal); return owner.userId === identity.userId ? old.promise : counts("2"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(200);
  controller.setIdentity({ userId: "other-member", sessionId: "other-session" }); assert(signals[0].aborted); assert.equal(controller.getSnapshot().unreadMessages, null);
  await time.tick(200); assert.equal(controller.getSnapshot().unreadMessages, "2"); old.resolve(counts("99")); await flush(); assert.equal(controller.getSnapshot().unreadMessages, "2"); controller.stop(); assert.equal(controller.getSnapshot().unreadMessages, null); assert.equal(time.timers.size, 0);
});

test("429 respects long Retry-After despite bursts and does not conflate counts with zero", async () => {
  const time = fakeClock(); let calls = 0;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { if (++calls === 1) return counts("5"); if (calls === 2) throw new MessagingClientError(429, 600_000); return counts("3"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(200); controller.invalidate("event"); await time.tick(1000); assert.equal(calls, 2); assert.equal(controller.getSnapshot().unreadMessages, "5");
  for (let index = 0; index < 100; index++) controller.invalidate("event"); await time.tick(599_999); assert.equal(calls, 2); await time.tick(1); assert.equal(calls, 3); assert.equal(controller.getSnapshot().unreadMessages, "3"); controller.stop();
});

test("temporary failure preserves a confirmed count and finite retries stop until recovery", async () => {
  const time = fakeClock(); let calls = 0; let failing = false;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { calls++; if (failing) throw new MessagingClientError(503); return counts("4"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(200); failing = true; controller.invalidate("event"); await time.tick(60_000);
  assert.equal(calls, 5); assert.equal(controller.getSnapshot().unreadMessages, "4"); assert.equal(controller.getSnapshot().status, "unavailable"); assert.equal(time.timers.size, 0);
  await time.tick(60_000); assert.equal(calls, 5); failing = false; controller.invalidate("online"); await time.tick(200); assert.equal(calls, 6); assert.equal(controller.getSnapshot().status, "ready"); controller.stop();
});

test("a successful local read restarts exhausted count recovery without requiring realtime", async () => {
  const time = fakeClock(); let calls = 0; let failing = false;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { calls++; if (failing) throw new MessagingClientError(503); return counts("2"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(200); failing = true; controller.invalidate("event"); await time.tick(60_000); assert.equal(calls, 5);
  failing = false; controller.invalidate("local-read"); await time.tick(200); assert.equal(calls, 6); assert.equal(controller.getSnapshot().status, "ready"); controller.stop();
});

test("local and connection work during an existing retry cycle cannot reset its finite budget", async () => {
  const time = fakeClock(); let calls = 0; let failing = false;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { calls++; if (failing) throw new MessagingClientError(503); return counts("2"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(200); failing = true; controller.invalidate("event"); await time.tick(1000);
  for (let index = 0; index < 50; index++) { controller.invalidate(index % 2 ? "local-read" : "connected"); await time.tick(100); }
  await time.tick(60_000); assert.equal(calls, 5); assert.equal(time.timers.size, 0); controller.stop();
});

test("a new realtime invalidation restarts a finite exhausted cycle without automatic polling", async () => {
  const time = fakeClock(); let calls = 0; let failing = true;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { calls++; if (failing) throw new MessagingClientError(503); return counts("6"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(60_000); assert.equal(calls, 4); assert.equal(time.timers.size, 0);
  await time.tick(60_000); assert.equal(calls, 4); failing = false; controller.invalidate("event"); await time.tick(200); assert.equal(calls, 5); assert.equal(controller.getSnapshot().unreadMessages, "6"); assert.equal(time.timers.size, 0); controller.stop();
});

test("the final429 deadline survives retry exhaustion and newly received external work", async () => {
  const time = fakeClock(); let calls = 0;
  const controller = createUnreadCountController({ clock: time.clock, random: () => 0.5, load: async () => { calls++; if (calls <= 4) throw new MessagingClientError(429, 10_000); return counts("1"); } });
  controller.start(); controller.setIdentity(identity); await time.tick(30_200); assert.equal(calls, 4); assert.equal(time.timers.size, 0);
  controller.invalidate("event"); await time.tick(9_999); assert.equal(calls, 4); await time.tick(1); assert.equal(calls, 5); assert.equal(controller.getSnapshot().unreadMessages, "1"); controller.stop();
});

for (const status of [401, 403, 404]) {
  test(`${status} clears counts without an authentication retry loop`, async () => {
    const time = fakeClock(); let calls = 0; let revalidations = 0;
    const controller = createUnreadCountController({ clock: time.clock, load: async () => { if (++calls === 1) return counts(); throw new MessagingClientError(status); }, onAuthenticationRequired: (_owner, resume) => { revalidations++; resume(); } });
    controller.start(); controller.setIdentity(identity); await time.tick(200); controller.invalidate("event"); await time.tick(60_000);
    assert.equal(controller.getSnapshot().unreadMessages, null); assert.equal(revalidations, status === 401 ? 1 : 0); assert.equal(calls, status === 401 ? 3 : 2); assert.equal(time.timers.size, 0); controller.stop();
  });
}

test("reconnection, online and stale visibility reconcile without recurring polling", async () => {
  const time = fakeClock(); let calls = 0; let online = true;
  const controller = createUnreadCountController({ clock: time.clock, isOnline: () => online, load: async () => counts(String(++calls)) });
  controller.start(); controller.setIdentity(identity); await time.tick(200); controller.invalidate("visible"); await time.tick(1000); assert.equal(calls, 1);
  controller.disconnected(); controller.invalidate("connected"); await time.tick(200); assert.equal(calls, 2);
  online = false; controller.offline(); controller.invalidate("event"); await time.tick(60_000); assert.equal(calls, 2);
  online = true; controller.invalidate("online"); await time.tick(200); assert.equal(calls, 3); await time.tick(30_000); controller.invalidate("visible"); await time.tick(200); assert.equal(calls, 4); assert.equal(time.timers.size, 0); controller.stop();
});

for (const status of [403, 404]) {
  test(`a connected member's disconnect reconciles current access and clears a ${status} count`, async () => {
    const time = fakeClock(); let calls = 0;
    const controller = createUnreadCountController({ clock: time.clock, load: async () => { if (++calls === 1) return counts("8"); throw new MessagingClientError(status); } });
    controller.start(); controller.setIdentity(identity); await time.tick(200); controller.disconnected(); await time.tick(1000);
    assert.equal(calls, 2); assert.equal(controller.getSnapshot().unreadMessages, null); assert.equal(time.timers.size, 0); controller.stop();
  });
}

test("a transient disconnect retains the confirmed count while its single reconciliation is pending", async () => {
  const time = fakeClock(); let calls = 0; const pending = deferred<MessagingUnreadResponse>();
  const controller = createUnreadCountController({ clock: time.clock, load: async () => ++calls === 1 ? counts("5") : pending.promise });
  controller.start(); controller.setIdentity(identity); await time.tick(200); controller.disconnected(); await time.tick(1000);
  assert.equal(calls, 2); assert.equal(controller.getSnapshot().unreadMessages, "5"); pending.resolve(counts("5")); await flush(); assert.equal(controller.getSnapshot().status, "ready"); await time.tick(60_000); assert.equal(calls, 2); controller.stop();
});
