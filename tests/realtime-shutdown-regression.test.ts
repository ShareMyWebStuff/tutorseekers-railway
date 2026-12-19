import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import { createConnection } from "node:net";
import { once } from "node:events";
import type { Socket as NetworkSocket } from "node:net";
import { test } from "node:test";
import { io } from "socket.io-client";
import { createRealtimeServer } from "../realtime/src/server.js";
import { createTestNotificationListener, TestNotificationListener } from "./realtime-notification-helpers.js";
import { allowedOrigin, connect, loadTestRealtimeConfig, TestAuthenticationStore, testTimeout } from "./realtime-helpers.js";

test("shutdown closes an accepted browser preconnect that has sent no HTTP request", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, shutdownTimeoutMs: 1_000, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close().catch(() => undefined));
  await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
  const accepted = once(service.httpServer, "connection", { signal: AbortSignal.timeout(2_000) });
  const client = createConnection({ host: "127.0.0.1", port: address.port });
  t.after(() => client.destroy());
  const errors: string[] = []; client.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? "unknown"); });
  const ended = new Promise<void>(resolve => client.once("close", () => resolve()));
  await once(client, "connect", { signal: AbortSignal.timeout(2_000) }); await accepted;
  assert.equal(service.io.engine.clientsCount, 0, "A TCP preconnect has not established an Engine.IO client.");
  const closing = service.close(); assert.equal(service.close(), closing);
  await closing; await ended;
  assert.equal(service.httpServer.listening, false); assert.equal(store.closeCount, 1);
  assert(errors.every(code => code === "ECONNRESET"));
});

test("shutdown closes a TCP peer whose partial HTTP headers have not admitted a request", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, shutdownTimeoutMs: 1_000, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close().catch(() => undefined));
  await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
  let requests = 0; service.httpServer.on("request", () => { requests++; });
  const accepted = once(service.httpServer, "connection", { signal: AbortSignal.timeout(2_000) });
  const client = createConnection({ host: "127.0.0.1", port: address.port }); t.after(() => client.destroy());
  const errors: string[] = []; client.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? "unknown"); });
  const ended = new Promise<void>(resolve => client.once("close", () => resolve()));
  await once(client, "connect", { signal: AbortSignal.timeout(2_000) });
  const [serverPeer] = await accepted as [NetworkSocket];
  const received = once(serverPeer, "data", { signal: AbortSignal.timeout(2_000) });
  client.write("GET /health HTTP/1.1\r\nHost: localhost\r\n"); await received;
  assert.equal(requests, 0, "An incomplete HTTP header block must not be treated as an admitted request.");
  const closing = service.close(); assert.equal(service.close(), closing);
  await closing; await ended;
  assert.equal(service.httpServer.listening, false); assert.equal(store.closeCount, 1);
  assert.equal(service.io.engine.clientsCount, 0); assert(errors.every(code => code === "ECONNRESET"));
});

test("shutdown closes incomplete second headers on a previously used keepalive TCP socket", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore(), agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, shutdownTimeoutMs: 1_000, notificationListenerFactory: createTestNotificationListener });
  t.after(async () => { agent.destroy(); await service.close().catch(() => undefined); });
  await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
  const accepted = once(service.httpServer, "connection", { signal: AbortSignal.timeout(2_000) });
  let requests = 0, client: NetworkSocket | undefined;
  service.httpServer.on("request", () => { requests++; });
  const body = await new Promise<string>((resolve, reject) => {
    const pending = request(`http://127.0.0.1:${address.port}/health`, { agent }, response => {
      assert.equal(response.statusCode, 200); response.setEncoding("utf8");
      let content = ""; response.on("data", chunk => { content += chunk; }); response.once("end", () => resolve(content));
    });
    pending.once("socket", socket => { client = socket; }); pending.once("error", reject); pending.end();
  });
  assert.equal(JSON.parse(body).status, "ok"); assert(client);
  const reusedClient = client;
  assert(Object.values(agent.freeSockets).some(sockets => sockets?.includes(reusedClient)), "The completed first response must return this exact TCP socket to keepalive.");
  const [serverPeer] = await accepted as [NetworkSocket];
  const errors: string[] = []; reusedClient.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? "unknown"); });
  const ended = new Promise<void>(resolve => reusedClient.once("close", () => resolve()));
  const received = once(serverPeer, "data", { signal: AbortSignal.timeout(2_000) });
  reusedClient.write("GET /health HTTP/1.1\r\nHost: localhost\r\n"); await received;
  assert.equal(requests, 1, "The second incomplete header block must not admit another request.");
  const closing = service.close(); assert.equal(service.close(), closing);
  await closing; await ended;
  assert.equal(store.closeCount, 1); assert.equal(service.httpServer.listening, false);
  assert.equal(service.io.engine.clientsCount, 0); assert(errors.every(code => code === "ECONNRESET"));
});

test("a TCP accept during held adapter shutdown is retired before adapter close completes", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, shutdownTimeoutMs: 1_000, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close().catch(() => undefined));
  await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
  let began!: () => void, release!: () => void;
  const adapterStarted = new Promise<void>(resolve => { began = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const adapter = service.io.sockets.adapter, originalClose = adapter.close.bind(adapter);
  t.mock.method(adapter, "close", async () => { began(); await gate; await originalClose(); });
  const closing = service.close(); assert.equal(service.close(), closing);
  let shutdownError: unknown;
  const finished = closing.catch(error => { shutdownError = error; });
  await adapterStarted;
  assert.equal(service.isShuttingDown, true); assert.equal(service.httpServer.listening, true);
  const accepted = once(service.httpServer, "connection", { signal: AbortSignal.timeout(2_000) });
  const client = createConnection({ host: "127.0.0.1", port: address.port }); t.after(() => client.destroy());
  const errors: string[] = []; client.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? "unknown"); });
  const ended = new Promise<void>(resolve => client.once("close", () => resolve()));
  try {
    await once(client, "connect", { signal: AbortSignal.timeout(2_000) });
    const [serverPeer] = await accepted as [NetworkSocket];
    assert.equal(serverPeer.destroyed, true, "A late TCP accept must be retired without waiting for the held adapter.");
    await ended;
  } finally { release(); await finished; }
  assert.equal(shutdownError, undefined); assert.equal(service.httpServer.listening, false);
  assert.equal(store.closeCount, 1); assert(errors.every(code => code === "ECONNRESET"));
});

test("shutdown closes active authenticated peers, idle keepalive and an upgraded peer without waiting for its close handshake", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, shutdownTimeoutMs: 1_000, notificationListenerFactory: createTestNotificationListener });
  const agent = new Agent({ keepAlive: true });
  t.after(async () => { agent.destroy(); await service.close(); });
  await service.listen(); const address = service.httpServer.address(); assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const peer = io(url, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: allowedOrigin }, auth: { ticket: store.issueTicket() } });
  t.after(() => { peer.disconnect(); peer.removeAllListeners(); });
  await connect(peer);
  await new Promise<void>((resolve, reject) => {
    const pending = request(`${url}/health`, { agent }, response => { response.resume(); response.once("end", resolve); });
    pending.once("error", reject); pending.end();
  });
  assert(Object.values(agent.freeSockets).some(sockets => sockets && sockets.length > 0));
  const upgrade = await new Promise<NetworkSocket>((resolve, reject) => {
    const pending = request(`${url}/socket.io/?EIO=4&transport=websocket`, { headers: { Origin: allowedOrigin, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    pending.once("error", reject);
    pending.once("upgrade", (response, socket) => { assert.equal(response.statusCode, 101); socket.resume(); resolve(socket); }); pending.end();
  });
  t.after(() => upgrade.destroy());
  const ended = new Promise<void>(resolve => upgrade.once("close", () => resolve()));
  // This upgraded client deliberately never sends a WebSocket close reply.
  const errors: string[] = []; upgrade.on("error", (error: NodeJS.ErrnoException) => { errors.push(error.code ?? "unknown"); });
  assert.equal(service.io.engine.clientsCount, 2);
  const closing = service.close(); assert.equal(service.close(), closing);
  await closing; await ended;
  assert.equal(service.httpServer.listening, false); assert.equal(service.io.engine.clientsCount, 0); assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal(store.closeCount, 1); assert(errors.every(code => code === "ECONNRESET")); await service.close();
});

test("a synchronous stop failure still closes independent resources and shares one rejected close promise", { timeout: testTimeout }, async t => {
  const visited: string[] = [], store = new TestAuthenticationStore();
  const originalClose = store.close.bind(store);
  store.close = async () => { visited.push("store"); await originalClose(); };
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, notificationListenerFactory(options) {
    const listener = new TestNotificationListener(options), stop = listener.stop.bind(listener);
    listener.stop = () => { visited.push("listener"); void stop(); throw new Error("Controlled synchronous listener failure."); };
    return listener;
  } });
  t.after(() => service.close().catch(() => undefined));
  for (const [name, resource] of [["dispatcher", service.notifications.dispatcher], ["rooms", service.rooms], ["connections", service.connections]] as const) {
    const stop = resource.stop.bind(resource);
    resource.stop = () => { visited.push(name); return stop(); };
  }
  await service.listen();
  const closing = service.close(); assert.equal(service.close(), closing);
  await assert.rejects(closing, /resource cleanup failed/);
  assert.deepEqual(visited, ["listener", "dispatcher", "rooms", "connections", "store"]);
  assert.equal(service.httpServer.listening, false); assert.equal(store.closeCount, 1);
  assert.equal(service.notifications.listener.isListening(), false);
  await assert.rejects(service.close(), /resource cleanup failed/);
  assert.equal(store.closeCount, 1);
});

test("close during pending startup is awaitable and leaves no listening server or cleanup schedules", { timeout: testTimeout }, async t => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close());
  const starting = service.listen(), closing = service.close();
  assert.equal(service.close(), closing);
  await Promise.all([starting, closing]);
  assert.equal(service.httpServer.listening, false); assert.equal(store.closeCount, 1);
  assert.equal(service.notifications.listener.isListening(), false);
  assert.equal(service.rooms.getOccupancyDiagnostics().timerCount, 0);
  await assert.rejects(service.listen(), /shutting-down/);
});

test("the deadline attempts later forced cleanup even when an earlier force step throws", { timeout: testTimeout }, async t => {
  const visited: string[] = [], store = new TestAuthenticationStore(); let finish: (() => void) | undefined;
  store.close = () => new Promise<void>(resolve => { finish = resolve; });
  const service = createRealtimeServer({ ...loadTestRealtimeConfig(), port: 0 }, undefined, {
    shutdownTimeoutMs: 30, store: Object.assign(store, { forceClose() { visited.push("store"); finish?.(); } }),
    notificationListenerFactory(options) {
      const listener = new TestNotificationListener(options);
      listener.forceStop = () => { visited.push("listener"); throw new Error("Controlled forced listener failure."); };
      return listener;
    },
  });
  t.after(() => service.close().catch(() => undefined));
  await service.listen(); await assert.rejects(service.close(), /time limit/);
  assert.deepEqual(visited, ["listener", "store"]); assert.equal(service.httpServer.listening, false);
});
