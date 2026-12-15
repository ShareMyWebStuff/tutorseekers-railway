import { createTestNotificationListener } from "./realtime-notification-helpers.js";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../realtime/src/server.js";
import type { RealtimeConfig } from "../realtime/src/config.js";
import type { Logger } from "../realtime/src/logger.js";
import type { ClientToServerEvents, ServerToClientEvents, SocketData } from "../shared/realtime/index.js";
import { allowedOrigin, loadTestRealtimeConfig, TestAuthenticationStore } from "./realtime-helpers.js";

// Test-only delivery supplements the closed production event contract.
export interface PrivateTestEvents extends ServerToClientEvents {
  "test:private": (payload: { value: string }) => void;
}
export type PrivateClient = Socket<PrivateTestEvents, ClientToServerEvents>;
export type ConnectionTestService = ReturnType<typeof createRealtimeServer<PrivateTestEvents>>;

export async function startConnectionHarness(t: TestContext, options: {
  store?: TestAuthenticationStore;
  config?: Partial<RealtimeConfig>;
  logger?: Logger;
  configure?: (service: ConnectionTestService) => void;
} = {}) {
  const store = options.store ?? new TestAuthenticationStore();
  const service = createRealtimeServer<PrivateTestEvents>({ ...loadTestRealtimeConfig(), port: 0, ...options.config }, options.logger, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close());
  options.configure?.(service);
  await service.listen();
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  function client(identity: Partial<SocketData> = {}, transport: "websocket" | "polling" = "websocket", auth?: Record<string, unknown>): PrivateClient {
    const connection: PrivateClient = io(url, {
      autoConnect: false,
      reconnection: false,
      timeout: 2_000,
      transports: [transport],
      upgrade: false,
      extraHeaders: { Origin: allowedOrigin },
      auth: auth ?? { ticket: store.issueTicket(identity) },
    });
    t.after(() => {
      connection.close();
      connection.removeAllListeners();
      connection.io.removeAllListeners();
    });
    return connection;
  }
  return { service, store, client, url };
}

export function connectClient(client: PrivateClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      client.off("connect", onConnect);
      client.off("connect_error", onError);
      if (error) reject(error); else resolve();
    };
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(new Error("Authenticated connection timed out")), 3_000);
    client.once("connect", onConnect);
    client.once("connect_error", onError);
    client.connect();
  });
}

export async function protocolBarrier(clients: readonly PrivateClient[]): Promise<void> {
  await Promise.all(clients.filter((client) => client.connected).map((client) => client.timeout(2_000).emitWithAck("system:ping")));
}

export async function waitFor(condition: () => boolean, message: string, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    assert(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function trustedSocket(service: ConnectionTestService, client: PrivateClient) {
  assert(client.id);
  const socket = service.io.sockets.sockets.get(client.id);
  assert(socket);
  return socket;
}
