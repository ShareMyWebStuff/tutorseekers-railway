import assert from "node:assert/strict";
import { test } from "node:test";
import { clientFixture, deferred, flushWork, randomTicket } from "./realtime-client-helpers.js";
import type { RealtimeTicket } from "../src/lib/realtime/ticket.js";
import type { RealtimeAuthentication } from "../src/lib/realtime/connection-controller.js";

test("anonymous, unresolved and initially failed authentication never request realtime tickets", async (t) => {
  const { controller, requests, sockets } = clientFixture(t);
  controller.start();
  controller.setAuthentication({ status: "loading" });
  await flushWork();
  controller.setAuthentication({ status: "error" });
  await flushWork();
  controller.setAuthentication({ status: "unauthenticated" });
  await flushWork();
  assert.equal(requests.length, 0);
  assert.equal(sockets.length, 0);
  assert.equal(controller.getSnapshot().status, "unauthenticated");
});

test("a confirmed session establishes one connection and equivalent session refreshes preserve it", async (t) => {
  const fixture = clientFixture(t);
  const socket = await fixture.connect();
  const scope = fixture.controller.getScope();
  fixture.authenticate();
  fixture.authenticate({ userId: "member-a", sessionId: "session-a", expiresAt: fixture.clock.now() + 7_200_000 });
  fixture.controller.setAuthentication({ status: "loading" });
  fixture.controller.setAuthentication({ status: "error" });
  await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.sockets.length, 1);
  assert.equal(socket.closeCount, 0);
  assert.equal(fixture.controller.getScope(), scope);
  assert.equal(fixture.controller.getSnapshot().isConnected, true);
  assert.equal(socket.authTicket, undefined, "a completed connection does not retain its ticket");
});

test("Strict Mode setup-cleanup-setup leaves one current connection and disposal releases resources", async (t) => {
  const fixture = clientFixture(t);
  fixture.controller.start(); fixture.authenticate(); fixture.controller.stop();
  fixture.controller.start(); fixture.authenticate();
  await flushWork();
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.requests.filter((request) => !request.signal.aborted).length, 1);
  fixture.sockets[0].succeed();
  fixture.controller.dispose();
  assert.equal(fixture.sockets[0].connected, false);
  assert.equal(fixture.sockets[0].listenerCount, 0);
  assert.equal(fixture.environment.listenerCount, 0);
  assert.equal(fixture.clock.timerCount, 0);
});

test("an aborted old-account ticket response cannot create or revive a connection", async (t) => {
  const first = deferred<RealtimeTicket>();
  const fixture = clientFixture(t, { requestTicket: async (identity) => identity.userId === "member-a" ? first.promise : { ticket: randomTicket(), expiresAt: 1_800_000_060_000 } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.requests.length, 1);
  fixture.authenticate({ userId: "member-b", sessionId: "session-b" }); await flushWork();
  assert.equal(fixture.requests[0].signal.aborted, true);
  assert.equal(fixture.sockets.length, 1);
  fixture.sockets[0].succeed();
  first.resolve({ ticket: randomTicket(), expiresAt: fixture.clock.now() + 60_000 }); await flushWork();
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.controller.getSnapshot().isConnected, true);
  assert.equal(fixture.requests[1].identity.userId, "member-b");
});

test("sign-out cancels pending tickets and late connection notifications cannot resume delivery", async (t) => {
  const ticket = deferred<RealtimeTicket>();
  const fixture = clientFixture(t, { requestTicket: () => ticket.promise });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  fixture.controller.suspendForSignOut();
  assert.equal(fixture.requests[0].signal.aborted, true);
  ticket.resolve({ ticket: randomTicket(), expiresAt: fixture.clock.now() + 60_000 }); await flushWork();
  assert.equal(fixture.sockets.length, 0);
  assert.equal(fixture.controller.getSnapshot().isConnected, false);
  await fixture.clock.advance(60_000);
  assert.equal(fixture.requests.length, 1);
});

test("changing a session closes the old transport before replacement delivery is enabled", async (t) => {
  const fixture = clientFixture(t);
  const old = await fixture.connect();
  const values: string[] = [];
  fixture.controller.subscribeEvent("test:notice", (payload) => values.push(payload.value));
  fixture.authenticate({ userId: "member-a", sessionId: "other-session" }); await flushWork();
  assert.equal(old.connected, false);
  assert.equal(old.listenerCount, 0);
  old.succeed(); old.notice("obsolete");
  assert.equal(values.length, 0);
  assert.equal(fixture.sockets.length, 2);
  fixture.sockets[1].succeed();
  fixture.controller.subscribeEvent("test:notice", (payload) => values.push(payload.value));
  fixture.sockets[1].notice("current");
  assert.deepEqual(values, ["current"]);
  assert.notEqual(fixture.requests[0].ticket, fixture.requests[1].ticket);
});

test("notifications queued before old-account cleanup cannot affect a replacement connection", async (t) => {
  const fixture = clientFixture(t);
  const old = await fixture.connect();
  const received: string[] = [];
  fixture.controller.subscribeEvent("test:notice", (payload) => received.push(payload.value));
  const deliverObsolete = old.queuedNotifications("obsolete-account");
  fixture.authenticate({ userId: "member-b", sessionId: "session-b" }); await flushWork();
  fixture.sockets[1].succeed();
  fixture.controller.subscribeEvent("test:notice", (payload) => received.push(payload.value));
  const validationsBefore = fixture.revalidations.length;
  deliverObsolete(); await flushWork();
  fixture.sockets[1].notice("current-account");
  assert.deepEqual(received, ["current-account"]);
  assert.equal(fixture.controller.getSnapshot().status, "connected");
  assert.equal(fixture.revalidations.length, validationsBefore);
  assert.equal(fixture.requests.length, 2);
  assert.equal(old.connected, false);
});

test("a late old-account session revalidation cannot replace the current identity or connection", async (t) => {
  const obsolete = deferred<RealtimeAuthentication>();
  let validations = 0;
  const fixture = clientFixture(t, { revalidateSession: async () => ++validations === 1 ? obsolete.promise : {
    status: "authenticated", userId: "member-b", sessionId: "session-b", expiresAt: 1_800_003_600_000,
  } });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.sockets.length, 0);
  fixture.authenticate({ userId: "member-b", sessionId: "session-b" }); await flushWork();
  assert.equal(fixture.sockets.length, 1);
  fixture.sockets[0].succeed();
  obsolete.resolve({ status: "authenticated", userId: "member-a", sessionId: "session-a", expiresAt: fixture.clock.now() + 3_600_000 });
  await flushWork();
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.sockets[0].connected, true);
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.requests[1].identity.userId, "member-b");
  assert.equal(fixture.controller.getSnapshot().status, "connected");
});

test("disabled public configuration prevents networking without throwing during lifecycle setup", async (t) => {
  const fixture = clientFixture(t, { enabled: false });
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  fixture.controller.reconnect(); await fixture.clock.advance(60_000);
  assert.equal(fixture.controller.getSnapshot().status, "disabled");
  assert.equal(fixture.requests.length, 0);
  assert.equal(fixture.sockets.length, 0);
});

test("separate browser-tab controllers own independent connections", async (t) => {
  const first = clientFixture(t), second = clientFixture(t);
  const a = await first.connect(), b = await second.connect();
  assert.notEqual(a, b);
  first.controller.suspendForSignOut();
  assert.equal(a.connected, false);
  assert.equal(b.connected, true);
  second.controller.setAuthentication({ status: "unauthenticated" });
  assert.equal(b.connected, false);
});

test("offline/page lifecycle pauses retries while visibility does not replace a healthy socket", async (t) => {
  const fixture = clientFixture(t);
  const first = await fixture.connect();
  fixture.environment.emit("visible"); fixture.environment.emit("pageshow"); await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert.equal(first.connected, true);
  fixture.environment.emit("offline"); await flushWork();
  assert.equal(fixture.controller.getSnapshot().status, "offline");
  assert.equal(fixture.controller.getSnapshot().isConnected, false);
  await fixture.clock.advance(60_000);
  assert.equal(fixture.requests.length, 1);
  fixture.environment.emit("online"); await flushWork();
  assert.equal(fixture.sockets.length, 2);
  fixture.sockets[1].succeed();
  fixture.environment.emit("pagehide");
  assert.equal(fixture.sockets[1].connected, false);
  fixture.environment.emit("pageshow"); await flushWork();
  assert.equal(fixture.sockets.length, 3);
  fixture.sockets[2].succeed();
  assert.equal(fixture.controller.getSnapshot().isConnected, true);
});

test("a known session expiry stops delivery and does not create an unauthenticated reconnect loop", async (t) => {
  const fixture = clientFixture(t);
  fixture.controller.start(); fixture.authenticate({ userId: "member-a", sessionId: "session-a", expiresAt: fixture.clock.now() + 500 }); await flushWork();
  fixture.sockets[0].succeed();
  fixture.setAuthoritative({ status: "unauthenticated" });
  await fixture.clock.advance(500);
  assert.equal(fixture.sockets[0].connected, false);
  assert.equal(fixture.controller.getSnapshot().isConnected, false);
  const requests = fixture.requests.length;
  await fixture.clock.advance(120_000);
  assert.equal(fixture.requests.length, requests);
});

test("short-lived successful connections retain backoff until a stable connection resets it", async (t) => {
  const fixture = clientFixture(t);
  const first = await fixture.connect();
  first.serverDisconnect(); await flushWork();
  const firstDelay = fixture.controller.getSnapshot().nextRetryAt! - fixture.clock.now();
  assert(firstDelay >= 500);
  await fixture.clock.advance(firstDelay); fixture.sockets[1].succeed();
  fixture.sockets[1].serverDisconnect(); await flushWork();
  const secondDelay = fixture.controller.getSnapshot().nextRetryAt! - fixture.clock.now();
  assert(secondDelay > firstDelay, "rapid connect/disconnect cycles must not reset the backoff");
  await fixture.clock.advance(secondDelay); fixture.sockets[2].succeed();
  await fixture.clock.advance(10_000);
  fixture.sockets[2].serverDisconnect(); await flushWork();
  assert.equal(fixture.controller.getSnapshot().nextRetryAt! - fixture.clock.now(), firstDelay);
});

test("concurrent manual reconnect triggers create only one current ticket attempt", async (t) => {
  const pending = deferred<RealtimeTicket>();
  const fixture = clientFixture(t, { requestTicket: () => pending.promise });
  fixture.controller.start(); fixture.authenticate();
  for (let count = 0; count < 12; count++) fixture.controller.reconnect();
  await flushWork();
  assert.equal(fixture.requests.length, 1);
  fixture.controller.dispose();
  pending.resolve({ ticket: randomTicket(), expiresAt: fixture.clock.now() + 60_000 }); await flushWork();
  assert.equal(fixture.sockets.length, 0);
  assert.equal(fixture.clock.timerCount, 0);
});

test("an initially offline authenticated tab waits for connectivity and validates before connecting", async (t) => {
  const fixture = clientFixture(t);
  fixture.environment.online = false;
  fixture.controller.start(); fixture.authenticate(); await flushWork();
  assert.equal(fixture.controller.getSnapshot().status, "offline");
  assert.equal(fixture.requests.length, 0);
  fixture.controller.reconnect(); await fixture.clock.advance(60_000);
  assert.equal(fixture.requests.length, 0);
  fixture.environment.emit("online"); await flushWork();
  assert.equal(fixture.requests.length, 1);
  assert(fixture.revalidations.length >= 1);
  assert.equal(fixture.sockets.length, 1);
});

test("disposing a scheduled retry cancels every timer and prevents all lifecycle triggers from restarting it", async (t) => {
  const fixture = clientFixture(t);
  const socket = await fixture.connect();
  socket.serverDisconnect(); await flushWork();
  assert(fixture.clock.timerCount > 0);
  fixture.controller.dispose();
  fixture.controller.start(); fixture.controller.reconnect(); fixture.authenticate();
  fixture.environment.emit("online"); fixture.environment.emit("pageshow");
  await fixture.clock.advance(120_000);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.environment.listenerCount, 0);
  assert.equal(fixture.clock.timerCount, 0);
  assert.equal(socket.listenerCount, 0);
});
