import { createTestNotificationListener } from "./realtime-notification-helpers.js";
import assert from "node:assert/strict";
import { request } from "node:http";
import type { TestContext } from "node:test";
import { io, type Socket } from "socket.io-client";
import { loadRealtimeConfig } from "../realtime/src/config.js";
import type { RealtimeConfig } from "../realtime/src/config.js";
import { createRealtimeServer } from "../realtime/src/server.js";
import type { AuthenticationStore } from "../realtime/src/auth/store.js";
import type { ClientToServerEvents, ServerToClientEvents, SocketData } from "../shared/realtime/index.js";
import { createRealtimeTicket } from "../shared/server/realtime-ticket.js";

export const allowedOrigin = "http://localhost:3000";
export const testTimeout = 8_000;
export type TestClient = Socket<ServerToClientEvents, ClientToServerEvents>;
export const testDatabaseUrl = "postgresql://test:test@127.0.0.1:5432/realtime_unit_test";

export function loadTestRealtimeConfig(environment: Readonly<Record<string, string | undefined>> = {}) {
  return loadRealtimeConfig({ DATABASE_URL: testDatabaseUrl, REALTIME_LOG_LEVEL: "error", ...environment });
}

// Explicit dependency injection keeps unit tests independent of a database.
// Production has no setting or code path that bypasses ticket authentication.
export class TestAuthenticationStore implements AuthenticationStore {
  readonly sessions = new Map<string, SocketData>();
  readonly tickets = new Map<string, SocketData>();
  available = true;
  closed = false;
  closeCount = 0;
  readinessCount = 0;
  validationCount = 0;
  cleanupCount = 0;

  issueTicket(overrides: Partial<SocketData> = {}): string {
    const now = Date.now();
    const identity: SocketData = {
      userId: "trusted-user", sessionId: "trusted-session", role: "tutor",
      sessionExpiresAt: now + 60_000, authenticatedAt: now, ...overrides,
    };
    this.sessions.set(identity.sessionId, { ...identity });
    const generated = createRealtimeTicket();
    this.tickets.set(generated.ticketHash, identity);
    return generated.ticket;
  }

  async consumeTicket(ticketHash: string): Promise<SocketData | null> {
    if (!this.available || this.closed) throw new Error("Test authentication database unavailable.");
    const identity = this.tickets.get(ticketHash);
    this.tickets.delete(ticketHash);
    return identity ? { ...identity, authenticatedAt: Date.now() } : null;
  }

  async validateSessions(ids: readonly string[]): Promise<ReadonlyMap<string, SocketData>> {
    this.validationCount++;
    if (!this.available || this.closed) throw new Error("Test authentication database unavailable.");
    return new Map(ids.flatMap((id) => {
      const identity = this.sessions.get(id);
      return identity ? [[id, { ...identity }] as const] : [];
    }));
  }

  async cleanupExpiredTickets(): Promise<void> { this.cleanupCount++; }
  async readiness(): Promise<boolean> { this.readinessCount++; return this.available && !this.closed; }
  async close(): Promise<void> { this.closeCount++; this.closed = true; this.tickets.clear(); this.sessions.clear(); }
}

const harnessStores = new Map<string, TestAuthenticationStore>();

export async function startHarness(t: TestContext, options: { store?: TestAuthenticationStore; config?: Partial<RealtimeConfig> } = {}) {
  const store = options.store ?? new TestAuthenticationStore();
  const config = { ...loadTestRealtimeConfig(), port: 0, ...options.config };
  const service = createRealtimeServer(config, undefined, { store, notificationListenerFactory: createTestNotificationListener });
  t.after(() => service.close());
  await service.listen();
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  harnessStores.set(url, store);
  t.after(() => { harnessStores.delete(url); });
  return { service, config, store, url, port: address.port };
}

export function createClient(t: TestContext, url: string, transport: "websocket" | "polling" = "websocket", origin: string | null = allowedOrigin, upgrade = false): TestClient {
  const store = harnessStores.get(url);
  assert(store, "Create clients only against their explicitly injected test authentication store.");
  const client: TestClient = io(url, {
    autoConnect: false,
    reconnection: false,
    timeout: 2_000,
    transports: upgrade ? ["polling", "websocket"] : [transport],
    upgrade,
    auth: { ticket: store.issueTicket() },
    ...(origin === null ? {} : { extraHeaders: { Origin: origin } }),
  });
  t.after(() => {
    client.disconnect();
    client.removeAllListeners();
    client.io.removeAllListeners();
  });
  return client;
}

export function connect(client: TestClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      client.off("connect", onConnect);
      client.off("connect_error", onError);
    };
    const onConnect = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Client connection timed out")); }, 3_000);
    client.once("connect", onConnect);
    client.once("connect_error", onError);
    client.connect();
  });
}

export function disconnected(client: TestClient): Promise<string> {
  return new Promise((resolve, reject) => {
    const onDisconnect = (reason: string) => { clearTimeout(timer); resolve(reason); };
    const timer = setTimeout(() => {
      client.off("disconnect", onDisconnect);
      reject(new Error("Client disconnection timed out"));
    }, 3_000);
    client.once("disconnect", onDisconnect);
  });
}

// Send a real WebSocket upgrade request without an extra WebSocket dependency.
// A successful upgrade is also closed so a failed assertion cannot leak a socket.
export function upgradeStatus(url: string, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      headers: {
        Origin: origin,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    req.setTimeout(2_000, () => req.destroy(new Error("Upgrade request timed out")));
    req.once("error", reject);
    req.once("response", (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    req.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.end();
  });
}
