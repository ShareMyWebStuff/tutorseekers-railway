import { createTestNotificationListener } from "./realtime-notification-helpers.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect as connectTCP } from "node:net";
import { test } from "node:test";
import { createRealtimeServer } from "../realtime/src/server.js";
import { connect, createClient, disconnected, loadTestRealtimeConfig, startHarness, TestAuthenticationStore, testTimeout } from "./realtime-helpers.js";

test("constructing a realtime server does not start listening or register process signal handlers", { timeout: testTimeout }, async (t) => {
  const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close());
  assert.equal(service.httpServer.listening, false);
  assert.equal(process.listenerCount("SIGINT"), before.SIGINT);
  assert.equal(process.listenerCount("SIGTERM"), before.SIGTERM);
  await service.close();
  assert.equal(service.httpServer.listening, false);
  assert.equal(store.closeCount, 1);
});

test("realtime starts on all interfaces and releases its port on close", { timeout: testTimeout }, async (t) => {
  const { service, config, port } = await startHarness(t);
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  assert.equal(address.address, "0.0.0.0");
  await service.close();
  assert.equal(service.httpServer.listening, false);
  const replacement = createRealtimeServer({ ...config, port }, undefined, { store: new TestAuthenticationStore(), notificationListenerFactory: createTestNotificationListener });
  t.after(() => replacement.close());
  await replacement.listen();
  assert.equal(replacement.httpServer.listening, true);
});

test("port conflicts reject startup cleanly", { timeout: testTimeout }, async (t) => {
  const { config, port } = await startHarness(t);
  const store = new TestAuthenticationStore();
  const conflicting = createRealtimeServer({ ...config, port }, undefined, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => conflicting.close());
  await assert.rejects(conflicting.listen(), { code: "EADDRINUSE" });
  assert.equal(conflicting.httpServer.listening, false);
  assert.equal(store.closed, true);
  assert.equal(store.closeCount, 1);
});

test("shutdown is idempotent and closes active WebSocket and polling clients", { timeout: testTimeout }, async (t) => {
  const { service, store, url } = await startHarness(t);
  const clients = [createClient(t, url, "websocket"), createClient(t, url, "polling")];
  await Promise.all(clients.map(connect));
  assert.equal(service.io.sockets.sockets.size, 2);
  const disconnects = clients.map(disconnected);
  await Promise.all([service.close(), service.close()]);
  await Promise.all(disconnects);
  await service.close();
  assert.equal(service.isShuttingDown, true);
  assert.equal(service.httpServer.listening, false);
  assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal(service.io.engine.clientsCount, 0);
  assert(clients.every((client) => !client.connected));
  assert.equal(store.closeCount, 1);
  assert.equal(store.closed, true);
});

test("shutdown force-closes a stalled HTTP response within its time limit", { timeout: testTimeout }, async (t) => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { shutdownTimeoutMs: 30, store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close().catch(() => undefined));
  await service.listen();
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  // Simulate a future HTTP handler that never finishes its response. Normal
  // health responses end immediately and cannot exercise the shutdown bound.
  // Preserve the production routing/lifecycle observers. Hold only this real
  // completed HTTP request's response, rather than removing those observers
  // and making an admitted request look like an idle browser preconnect.
  service.httpServer.prependListener("request", (request, response) => {
    if (request.url === "/stalled") t.mock.method(response, "end", () => response);
  });
  const requestStarted = once(service.httpServer, "request", { signal: AbortSignal.timeout(2_000) });
  const port = address.port;
  const socket = connectTCP({ host: "127.0.0.1", port });
  t.after(() => socket.destroy());
  await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
  socket.on("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "ECONNRESET"));
  socket.write("GET /stalled HTTP/1.1\r\nHost: localhost\r\n\r\n");
  await requestStarted;
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const started = Date.now();
  await assert.rejects(service.close(), /time limit/);
  await closed;
  assert(Date.now() - started < 2_000);
  assert.equal(service.httpServer.listening, false);
});

test("the global shutdown deadline also terminates stalled database resources", { timeout: testTimeout }, async (t) => {
  const store = new TestAuthenticationStore();
  let forced = false;
  let completeClose: () => void = () => undefined;
  store.close = () => new Promise<void>((resolve) => { completeClose = resolve; });
  const databaseStore = Object.assign(store, {
    forceClose() { forced = true; completeClose(); },
  });
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store: databaseStore, shutdownTimeoutMs: 30, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close().catch(() => undefined));
  await service.listen();
  await assert.rejects(service.close(), /time limit/);
  assert.equal(forced, true);
  assert.equal(service.httpServer.listening, false);
});
