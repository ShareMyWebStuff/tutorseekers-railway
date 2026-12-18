import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import type { Socket as NetworkSocket } from "node:net";
import { test } from "node:test";
import { io } from "socket.io-client";
import { createRealtimeServer } from "../realtime/src/server.js";
import { createTestNotificationListener, TestNotificationListener } from "./realtime-notification-helpers.js";
import { allowedOrigin, connect, loadTestRealtimeConfig, TestAuthenticationStore, testTimeout } from "./realtime-helpers.js";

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
