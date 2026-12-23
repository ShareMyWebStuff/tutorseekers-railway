import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeTicketHandler } from "../src/lib/realtime-ticket-handler.js";
import { expectedSessionHeader, expectedUserHeader } from "../shared/realtime/ticket-format.js";
import { sessionRetryAfterMs } from "../src/lib/realtime/retry.js";
import { RealtimeClientError } from "../src/lib/realtime/errors.js";
import { clientFixture, deferred, flushWork, randomTicket } from "./realtime-client-helpers.js";
import type { RealtimeAuthentication } from "../src/lib/realtime/connection-controller.js";

const origin = "http://localhost:3000";
const trustedIdentity = { userId: "authoritative-user", sessionId: "authoritative-session" };

function ticketHandler() {
  const issued: typeof trustedIdentity[] = [];
  const handler = createRealtimeTicketHandler({
    trustedOrigins: [origin],
    getSession: async () => ({ session: { id: trustedIdentity.sessionId, expiresAt: new Date(Date.now() + 3_600_000) }, user: { id: trustedIdentity.userId } }),
    issueTicket: async (identity) => { issued.push(identity); return { kind: "issued", ticket: "non-secret-test-response", expiresAt: new Date(Date.now() + 60_000) }; },
  });
  return { handler, issued };
}

function request(headers: Record<string, string>) {
  return new Request(`${origin}/api/realtime/ticket`, { method: "POST", headers: { Origin: origin, ...headers } });
}

test("matching browser identity hints preserve Better Auth's authoritative ticket identity", async () => {
  const { handler, issued } = ticketHandler();
  const response = await handler(request({ [expectedUserHeader]: trustedIdentity.userId, [expectedSessionHeader]: trustedIdentity.sessionId }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(issued, [trustedIdentity]);
});

for (const [label, headers] of [
  ["a different account", { [expectedUserHeader]: "previous-account", [expectedSessionHeader]: trustedIdentity.sessionId }],
  ["a different session", { [expectedUserHeader]: trustedIdentity.userId, [expectedSessionHeader]: "previous-session" }],
  ["only a user hint", { [expectedUserHeader]: trustedIdentity.userId }],
  ["only a session hint", { [expectedSessionHeader]: trustedIdentity.sessionId }],
] as const) {
  test(`ticket issuance rejects ${label} without issuing an authentication ticket`, async () => {
    const { handler, issued } = ticketHandler();
    const response = await handler(request(headers));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(issued, []);
    assert.doesNotMatch(await response.text(), /authoritative|previous-account|previous-session/);
  });
}

test("identity hints cannot authenticate an anonymous request or bypass origin validation", async () => {
  let issuances = 0;
  const handler = createRealtimeTicketHandler({ trustedOrigins: [origin], getSession: async () => null, issueTicket: async () => { issuances++; return { kind: "invalid" }; } });
  assert.equal((await handler(request({ [expectedUserHeader]: "forged", [expectedSessionHeader]: "forged" }))).status, 401);
  assert.equal((await handler(request({ Origin: "https://untrusted.example", [expectedUserHeader]: "forged", [expectedSessionHeader]: "forged" }))).status, 403);
  assert.equal(issuances, 0);
});

test("HTTP 401 revalidates authoritative authentication and stops a confirmed anonymous retry loop", async (t) => {
  const fixture = clientFixture(t, { requestTicket: async () => { throw new RealtimeClientError("AUTH_REQUIRED"); }, revalidateSession: async () => ({ status: "unauthenticated" }) });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert(fixture.revalidations.length >= 1);
  assert.equal(fixture.sockets.length, 0);
  await fixture.clock.advance(300_000);
  fixture.controller.reconnect(); await flushWork();
  assert.equal(fixture.requests.length, 1);
});

test("HTTP 401 with a still-valid session uses backoff instead of an immediate ticket loop", async (t) => {
  const fixture = clientFixture(t, { requestTicket: async () => { throw new RealtimeClientError("AUTH_REQUIRED"); } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert(fixture.revalidations.length >= 1);
  assert((fixture.controller.getSnapshot().nextRetryAt ?? 0) >= fixture.clock.now() + 500);
  await fixture.clock.advance(499);
  assert.equal(fixture.requests.length, 1);
});

test("HTTP 403 stops automatic retries without signing the member out", async (t) => {
  const fixture = clientFixture(t, { requestTicket: async () => { throw new RealtimeClientError("FORBIDDEN"); } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.controller.getSnapshot().errorCode, "FORBIDDEN");
  assert.equal(fixture.revalidations.length, 0);
  await fixture.clock.advance(300_000);
  assert.equal(fixture.requests.length, 1);
});

test("server Retry-After applies to automatic and manual reconnection", async (t) => {
  let attempts = 0;
  const fixture = clientFixture(t, { requestTicket: async () => {
    if (++attempts === 1) throw new RealtimeClientError("RATE_LIMITED", { retryAfterMs: 60_000 });
    return { ticket: randomTicket(), expiresAt: 1_800_000_120_000 };
  } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  const permittedAt = fixture.clock.now() + 60_000;
  assert((fixture.controller.getSnapshot().nextRetryAt ?? 0) >= permittedAt);
  for (let count = 0; count < 8; count++) fixture.controller.reconnect();
  await fixture.clock.advance(59_999);
  assert.equal(fixture.requests.length, 1);
  fixture.controller.reconnect(); await flushWork();
  assert.equal(fixture.requests.length, 1);
  await fixture.clock.advance(1);
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.sockets.length, 1);
});

test("failed sign-out revalidation preserves a rate limit for the same authenticated session", async (t) => {
  const fixture = clientFixture(t, { requestTicket: async () => { throw new RealtimeClientError("RATE_LIMITED", { retryAfterMs: 60_000 }); } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  fixture.controller.suspendForSignOut();
  await fixture.controller.recoverAfterSignOutFailure(); await flushWork();
  fixture.controller.reconnect();
  await fixture.clock.advance(59_999);
  assert.equal(fixture.requests.length, 1);
});

test("connectivity and page restoration cannot bypass an existing ticket rate limit", async (t) => {
  const fixture = clientFixture(t, { requestTicket: async () => { throw new RealtimeClientError("RATE_LIMITED", { retryAfterMs: 60_000 }); } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  fixture.environment.emit("offline"); fixture.environment.emit("online");
  fixture.environment.emit("pagehide"); fixture.environment.emit("pageshow");
  fixture.controller.reconnect(); await fixture.clock.advance(59_999);
  assert.equal(fixture.requests.length, 1);
  await fixture.clock.advance(1);
  assert.equal(fixture.requests.length, 2);
});

test("transient ticket failures back off and obtain a new ticket on recovery", async (t) => {
  let calls = 0;
  const fixture = clientFixture(t, { requestTicket: async () => {
    if (++calls === 1) throw new RealtimeClientError("AUTH_UNAVAILABLE");
    return { ticket: randomTicket(), expiresAt: 1_800_000_060_000 };
  } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.sockets.length, 0);
  assert.equal(fixture.requests.length, 1);
  await fixture.clock.advance(500);
  assert.equal(fixture.sockets.length, 1);
  fixture.sockets[0].succeed();
  assert.equal(fixture.controller.getSnapshot().status, "connected");
});

test("post-ticket session revalidation prevents cross-account response races", async (t) => {
  const validation = deferred<RealtimeAuthentication>();
  const fixture = clientFixture(t, { revalidateSession: () => validation.promise });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.sockets.length, 0, "namespace authentication must wait for current browser identity");
  validation.resolve({ status: "authenticated", userId: "member-b", sessionId: "session-b", expiresAt: fixture.clock.now() + 3_600_000 });
  await flushWork();
  assert.equal(fixture.sockets.filter((socket) => socket.tickets.includes(fixture.requests[0].ticket!)).length, 0);
  assert(fixture.requests.slice(1).every((request) => request.identity.userId === "member-b"));
});

test("a generic server disconnect revalidates rather than assuming that the member signed out", async (t) => {
  const fixture = clientFixture(t);
  const socket = await fixture.connect();
  const before = fixture.revalidations.length;
  socket.serverDisconnect("io server disconnect"); await flushWork();
  assert(fixture.revalidations.length > before);
  assert.equal(fixture.controller.getSnapshot().isConnected, false);
  await fixture.clock.advance(500);
  assert.equal(fixture.sockets.length, 2);
  assert.equal(fixture.requests.length, 2, "Server disconnection must request a fresh single-use ticket.");
  assert.notEqual(fixture.sockets[0].tickets[0], fixture.sockets[1].tickets[0], "A disconnected socket's ticket must never be reused.");
  fixture.sockets[1].succeed();
  assert.equal(fixture.controller.getSnapshot().isConnected, true);
});

test("server revocation followed by confirmed anonymous authentication prevents reconnect", async (t) => {
  const fixture = clientFixture(t);
  const socket = await fixture.connect();
  fixture.setAuthoritative({ status: "unauthenticated" });
  socket.serverDisconnect("io server disconnect"); await flushWork();
  await fixture.clock.advance(300_000);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.controller.getSnapshot().isConnected, false);
});

test("a forced slow-transport close obtains a fresh ticket before recovering the same authenticated scope", async (t) => {
  const fixture = clientFixture(t), socket = await fixture.connect();
  socket.serverDisconnect("transport close"); await flushWork();
  await fixture.clock.advance(500);
  assert.equal(fixture.sockets.length, 2); assert.equal(fixture.requests.length, 2);
  assert.notEqual(fixture.sockets[0].tickets[0], fixture.sockets[1].tickets[0]);
  fixture.sockets[1].succeed();
  assert.equal(fixture.controller.getSnapshot().isConnected, true);
  assert.equal(fixture.requests[1].identity.userId, fixture.requests[0].identity.userId);
});

test("repeated invalid socket authentication revalidates the session and never reuses an old ticket", async (t) => {
  const fixture = clientFixture(t);
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  for (let attempt = 0; attempt < 3; attempt++) {
    const validations = fixture.revalidations.length;
    fixture.sockets[attempt].fail({ data: { code: "AUTH_INVALID" }, message: "private exception" });
    await flushWork();
    if (attempt === 2) assert(fixture.revalidations.length > validations, "repeated failures must trigger an authoritative session check");
    else await fixture.clock.advance(fixture.controller.getSnapshot().nextRetryAt! - fixture.clock.now());
  }
  assert.equal(new Set(fixture.requests.map((request) => request.ticket)).size, fixture.requests.length);
  assert(fixture.sockets.every((socket) => socket.authTicket === undefined));
  assert.equal(JSON.stringify(fixture.controller.getSnapshot()).includes("private exception"), false);
});

test("rate-limited post-ticket verification gates replacement tickets and repeats both checks", async t => {
  let checks = 0;
  const f = clientFixture(t, { revalidateSession: async (): Promise<RealtimeAuthentication> => ++checks === 1
    ? { status: "error", retryAfterMs: 8000 }
    : { status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: f.clock.now()+3_600_000 } });
  f.controller.start(); f.authenticate(); await flushWork();
  f.controller.reconnect();
  await f.clock.advance(7999);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sockets.length, 0);
  await f.clock.advance(1); await flushWork();
  assert.equal(f.requests.length, 2);
  assert.equal(checks, 3);
  assert.equal(f.sockets.length, 1);
});

test("sign-out during session backoff retires the old navigation's connection attempt", async t => {
  const f = clientFixture(t, { revalidateSession: async () => ({status:"error", retryAfterMs:8000}) });
  f.controller.start(); f.authenticate(); await flushWork();
  f.controller.suspendForSignOut();
  await f.clock.advance(10000);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sockets.length, 0);
});

for (const transition of ["account change", "sign-out", "expiry"] as const) {
  test("room acknowledgement cannot cross " + transition, async t => {
    const f = clientFixture(t);
    const socket = await f.connect();
    const request = { roomId: crypto.randomUUID(), subscriptionId: crypto.randomUUID() };
    const held = deferred<typeof request & { ok: true }>();
    let sent = 0;
    Object.assign(socket, { subscribeRoom: () => { sent++; return held.promise; } });
    assert(f.controller.subscribeRoom);
    const response = f.controller.subscribeRoom(request);
    assert.equal(sent, 1);
    if (transition === "account change") f.authenticate({ userId: "member-b", sessionId: "session-b" });
    else if (transition === "sign-out") f.controller.suspendForSignOut();
    else await f.clock.advance(3_600_001);
    held.resolve({ ok: true, ...request });
    assert.equal(await response, null);
    assert.equal(socket.connected, false);
  });
}

test("an invalid socket streak cannot trigger immediate verification through a session cooldown", async t => {
  let checks = 0;
  const f = clientFixture(t, { revalidateSession: async (): Promise<RealtimeAuthentication> => {
    checks++;
    if (checks === 4) return { status: "error", retryAfterMs: 10_000 };
    return { status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: f.clock.now() + 60_000 };
  } });
  f.controller.start();
  f.authenticate();
  await flushWork();
  for (let i = 0; i < 3; i++) {
    f.sockets[i].fail({ data: { code: "AUTH_INVALID" } });
    await flushWork();
    if (i < 2) await f.clock.advance(f.controller.getSnapshot().nextRetryAt! - f.clock.now());
  }
  f.environment.emit("visible");
  f.controller.reconnect();
  await f.clock.advance(9999);
  assert.equal(checks, 4);
  assert.equal(f.requests.length, 3);
  await f.clock.advance(1);
  assert.equal(checks, 6);
  assert.equal(f.requests.length, 4);
});

test("concurrent resume events join their own pending connection check and never another identity", async t => {
  const one = deferred<RealtimeAuthentication>(), two = deferred<RealtimeAuthentication>();
  const first = clientFixture(t, { revalidateSession: () => one.promise });
  const second = clientFixture(t, { revalidateSession: () => two.promise });
  const other = { userId: "member-b", sessionId: "session-b" };
  first.controller.start(); first.authenticate();
  second.controller.start(); second.authenticate(other);
  await flushWork();
  for (const f of [first, second]) {
    f.environment.emit("visible");
    f.environment.emit("online");
    f.controller.reconnect();
    assert.equal(f.revalidations.length, 1);
  }
  first.controller.suspendForSignOut();
  assert(first.revalidations[0].aborted);
  assert(!second.revalidations[0].aborted);
  two.resolve({ status: "authenticated", ...other, expiresAt: second.clock.now() + 3_600_000 });
  one.resolve({ status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: first.clock.now() + 3_600_000 });
  await flushWork();
  assert.equal(first.sockets.length, 0);
  assert.equal(second.sockets.length, 1);
  assert.equal(first.clock.timerCount, 0);
});

for (const failure of ["network", "503", "timeout"] as const) {
  test("post-ticket " + failure + " releases ownership and allows independent recovery", async t => {
    let count = 0;
    const f = clientFixture(t, { revalidateSession: async (): Promise<RealtimeAuthentication> => {
      if (++count === 1) {
        if (failure === "network") throw new TypeError("network");
        if (failure === "timeout") return new Promise(() => {});
        return { status: "error" };
      }
      return { status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: f.clock.now() + 3_600_000 };
    } });
    f.controller.start(); f.authenticate();
    await flushWork();
    if (failure === "timeout") {
      await f.clock.advance(5000);
      assert(f.revalidations[0].aborted);
    }
    assert.equal(f.sockets.length, 0);
    await f.clock.advance(f.controller.getSnapshot().nextRetryAt! - f.clock.now());
    assert.equal(f.sockets.length, 1);
    assert.equal(f.requests.length, 2);
    f.controller.dispose();
    assert.equal(f.clock.timerCount, 0);
  });
}

test("session throttling recognises both server headers and respects the standard one first", () => {
  const deadline = (headers: HeadersInit, status = 429) => sessionRetryAfterMs(new Response(null, { status, headers }));
  assert.equal(deadline({"X-Retry-After": "10"}), 10000);
  assert.equal(deadline({"Retry-After": "6", "X-Retry-After": "2"}), 6000);
  assert.equal(deadline({"Retry-After":"10"},503),undefined);
});
