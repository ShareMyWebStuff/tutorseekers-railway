import { createTestNotificationListener } from "./realtime-notification-helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import { createRealtimeController, type RealtimeAuthentication } from "../src/lib/realtime/connection-controller.js";
import type { RealtimeSocketPort } from "../src/lib/realtime/client.js";
import type { ClientToServerEvents } from "../shared/realtime/index.js";
import { createRealtimeServer } from "../realtime/src/server.js";
import { getSessionRoom, getUserRoom } from "../realtime/src/connections/rooms.js";
import { allowedOrigin, loadTestRealtimeConfig, TestAuthenticationStore } from "./realtime-helpers.js";
import { waitFor } from "./realtime-connections-helpers.js";
import { FakeEnvironment, type BrowserTestEvents } from "./realtime-client-helpers.js";

type TestSocket = Socket<BrowserTestEvents, ClientToServerEvents>;

// Node supplies the Origin that a browser adds itself. Authentication still uses
// the real server's one-use ticket middleware and trusted session store contract.
function nodeSocketPort(socket: TestSocket): RealtimeSocketPort<BrowserTestEvents> {
  return {
    get connected() { return socket.connected; },
    connect(ticket) { socket.auth = { ticket }; socket.connect(); },
    clearAuth() { socket.auth = {}; },
    close() { socket.auth = {}; socket.disconnect(); socket.removeAllListeners(); socket.io.removeAllListeners(); },
    onConnect(callback) { socket.on("connect", callback); return () => { socket.off("connect", callback); }; },
    onDisconnect(callback) { socket.on("disconnect", callback); return () => { socket.off("disconnect", callback); }; },
    onConnectError(callback) { socket.on("connect_error", callback); return () => { socket.off("connect_error", callback); }; },
    onEvent(event, callback) {
      const listener = callback as Parameters<typeof socket.on<typeof event>>[1];
      socket.on(event, listener);
      return () => { socket.off(event, listener); };
    },
    ping: () => socket.timeout(2_000).emitWithAck("system:ping"),
  };
}

test("the browser controller reconnects to a real authenticated Socket.IO server with fresh tickets and isolated account delivery", { timeout: 12_000 }, async (t) => {
  const store = new TestAuthenticationStore();
  const service = createRealtimeServer<BrowserTestEvents>({ ...loadTestRealtimeConfig(), port: 0 }, undefined, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close());
  await service.listen();
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const environment = new FakeEnvironment();
  const sockets: TestSocket[] = [];
  const ports: RealtimeSocketPort<BrowserTestEvents>[] = [];
  const tickets: string[] = [];
  let authentication: RealtimeAuthentication = { status: "authenticated", userId: "browser-member-a", sessionId: "browser-session-a", expiresAt: Date.now() + 120_000 };
  const controller = createRealtimeController<BrowserTestEvents>({
    configuration: { url, errorCode: null }, environment, random: () => 0,
    async revalidateSession() { return authentication; },
    async requestTicket(identity) {
      const ticket = store.issueTicket({ userId: identity.userId, sessionId: identity.sessionId, sessionExpiresAt: identity.expiresAt });
      tickets.push(ticket);
      return { ticket, expiresAt: Date.now() + 60_000 };
    },
    createSocket() {
      const socket: TestSocket = io(url, {
        autoConnect: false, reconnection: false, forceNew: true, multiplex: false,
        transports: ["polling", "websocket"], upgrade: true, timeout: 2_000,
        extraHeaders: { Origin: allowedOrigin },
      });
      const port = nodeSocketPort(socket);
      sockets.push(socket); ports.push(port);
      return port;
    },
  });
  t.after(() => controller.dispose());
  controller.start(); controller.setAuthentication(authentication);
  await waitFor(() => controller.getSnapshot().isConnected, "The controller did not authenticate to the real Socket.IO server");
  assert.equal(tickets.length, 1);
  assert.equal(sockets.length, 1);
  const initialId = sockets[0].id;
  assert(initialId);
  const initialServerSocket = service.io.sockets.sockets.get(initialId);
  assert(initialServerSocket);
  assert.equal(initialServerSocket.data.userId, "browser-member-a");
  assert(initialServerSocket.rooms.has(getUserRoom("browser-member-a")));
  assert(initialServerSocket.rooms.has(getSessionRoom("browser-session-a")));
  assert.deepEqual(sockets[0].auth, {});
  const ping = await ports[0].ping();
  assert.equal(ping.success, true);
  assert.equal(typeof ping.timestamp, "number");
  assert.deepEqual(Object.keys(ping).sort(), ["success", "timestamp"]);

  const received: string[] = [];
  controller.subscribeEvent("test:notice", (payload) => received.push(payload.value));
  service.connections.emitToUser("browser-member-a", "test:notice", { value: "before-interruption" });
  await waitFor(() => received.length === 1, "The controller did not deliver its authenticated private event");
  initialServerSocket.conn.close();
  await waitFor(() => sockets.length === 2 && controller.getSnapshot().isConnected, "The interrupted transport did not reconnect using a fresh ticket", 4_000);
  assert.equal(tickets.length, 2);
  assert.notEqual(tickets[0], tickets[1]);
  assert.notEqual(sockets[1].id, initialId);
  assert.equal(sockets[0].connected, false);
  assert.equal(service.connections.getUserConnectionCount("browser-member-a"), 1);
  service.connections.emitToSession("browser-session-a", "test:notice", { value: "after-interruption" });
  await waitFor(() => received.length === 2, "The subscription did not survive a legitimate transport reconnection");

  const replacedServerSocket = service.io.sockets.sockets.get(sockets[1].id!);
  assert(replacedServerSocket);
  authentication = { status: "authenticated", userId: "browser-member-b", sessionId: "browser-session-b", expiresAt: Date.now() + 120_000 };
  controller.setAuthentication(authentication);
  assert.equal(sockets[1].connected, false, "Account replacement must immediately disconnect its obsolete client transport.");
  await waitFor(() => sockets.length === 3 && controller.getSnapshot().isConnected, "The replacement account did not connect");
  controller.subscribeEvent("test:notice", (payload) => received.push(payload.value));
  // Separate sockets can finish their server handshakes in either order.
  // Observe the obsolete transport closing before checking its remote indexes.
  await waitFor(() => replacedServerSocket.disconnected, "The server did not finish the replaced account's transport disconnection");
  assert.equal(service.connections.getUserConnectionCount("browser-member-a"), 0);
  assert.equal(service.connections.getSessionConnectionCount("browser-session-a"), 0);
  assert.equal(service.connections.getUserConnectionCount("browser-member-b"), 1);
  assert.equal(service.connections.emitToUser("browser-member-a", "test:notice", { value: "obsolete-account" }), 0);
  service.connections.emitToUser("browser-member-b", "test:notice", { value: "new-account" });
  await waitFor(() => received.length === 3, "The replacement account did not receive its own private event");
  assert.deepEqual(received, ["before-interruption", "after-interruption", "new-account"]);
  assert.equal(new Set(tickets).size, tickets.length);

  controller.suspendForSignOut();
  authentication = { status: "unauthenticated" };
  controller.setAuthentication(authentication);
  await waitFor(() => service.io.sockets.sockets.size === 0, "Sign-out did not close the authenticated server connection");
  const requestsAtSignOut = tickets.length;
  controller.reconnect(); environment.emit("online"); environment.emit("visible");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(tickets.length, requestsAtSignOut);
  assert.equal(controller.getSnapshot().isConnected, false);
  controller.dispose();
  assert.equal(environment.listenerCount, 0);
  for (const socket of sockets) assert.equal(socket.connected, false);
});
