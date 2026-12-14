import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { Server } from "socket.io";
import { io as createClient, type Socket } from "socket.io-client";
import { generateRealtimeTicket, hashRealtimeTicket } from "../shared/server/realtime-ticket.js";
import { roleLabels, type AccountRole } from "../shared/account-roles.js";
import type { ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData, RealtimeAuthErrorCode } from "../shared/realtime/index.js";
import { createSocketAuthenticator } from "../realtime/src/auth/authenticate-socket.js";
import type { AuthenticationStore } from "../realtime/src/auth/store.js";
import type { Logger } from "../realtime/src/logger.js";

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const identity = (role: AccountRole = "tutor"): SocketData => ({
  userId: "trusted-member", sessionId: "trusted-session", role,
  sessionExpiresAt: Date.now() + 60_000, authenticatedAt: Date.now(),
});
type TestClient = Socket<ServerToClientEvents, ClientToServerEvents>;

async function harness(t: TestContext, consume?: AuthenticationStore["consumeTicket"], authTimeoutMs = 1_000) {
  const tickets = new Map<string, SocketData>();
  const queries: string[] = [];
  const store: AuthenticationStore = {
    consumeTicket: consume ?? (async (hash) => {
      queries.push(hash);
      const member = tickets.get(hash) ?? null;
      tickets.delete(hash);
      return member;
    }),
    async validateSessions() { return new Map(); },
    async cleanupExpiredTickets() {}, async readiness() { return true; }, async close() {},
  };
  const http = createServer();
  const server = new Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>(http);
  const authenticator = createSocketAuthenticator(store, { authTimeoutMs, isShuttingDown: () => false, logger });
  server.use(authenticator.middleware);
  const clients: TestClient[] = [];
  t.after(async () => {
    for (const client of clients) client.disconnect();
    await authenticator.stop();
    await new Promise<void>((resolve, reject) => {
      void server.close((error?: Error) => error ? reject(error) : resolve());
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert(address && typeof address === "object");
  const client = (auth: Record<string, unknown> = {}, query?: Record<string, string>, transport: "websocket" | "polling" = "websocket") => {
    const socket: TestClient = createClient(`http://127.0.0.1:${address.port}`, {
      autoConnect: false, reconnection: false, timeout: 2_000,
      transports: [transport], auth, ...(query ? { query } : {}),
    });
    clients.push(socket);
    return socket;
  };
  const issue = (member = identity()) => {
    const ticket = generateRealtimeTicket();
    tickets.set(hashRealtimeTicket(ticket), member);
    return ticket;
  };
  return { server, authenticator, client, issue, tickets, queries };
}

function connect(client: TestClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => { client.off("connect", success); client.off("connect_error", failure); };
    const success = () => { done(); resolve(); };
    const failure = (error: Error) => { done(); reject(error); };
    client.once("connect", success);
    client.once("connect_error", failure);
    client.connect();
  });
}

async function rejection(client: TestClient, code: RealtimeAuthErrorCode) {
  await assert.rejects(connect(client), (error: unknown) => {
    assert(error instanceof Error);
    assert("data" in error);
    assert.deepEqual(error.data, { code });
    assert.doesNotMatch(error.message, /password|postgres|trusted-member|trusted-session/);
    return true;
  });
  assert.equal(client.connected, false);
}

for (const role of Object.keys(roleLabels) as AccountRole[]) {
  test(`socket authentication assigns trusted ${role} identity and removes all handshake credentials`, { timeout: 5_000 }, async (t) => {
    const fixture = await harness(t);
    const expected = identity(role);
    const ticket = fixture.issue(expected);
    const client = fixture.client({ ticket, userId: "victim", role: "admin", sessionId: "victim-session", arbitrarySecret: "untrusted" });
    await connect(client);
    assert(client.id);
    const connected = fixture.server.sockets.sockets.get(client.id);
    assert(connected);
    assert.deepEqual(connected.data, expected);
    assert.deepEqual(Object.keys(connected.data).sort(), ["authenticatedAt", "role", "sessionExpiresAt", "sessionId", "userId"]);
    assert.deepEqual(connected.handshake.auth, {});
    assert.equal(fixture.queries.length, 1);
    assert.equal(fixture.queries[0], hashRealtimeTicket(ticket));
    assert.equal(fixture.tickets.size, 0);
  });
}

for (const [name, value, code] of [
  ["missing", undefined, "AUTH_REQUIRED"], ["empty", "", "AUTH_INVALID"],
  ["wrong type", 42, "AUTH_INVALID"], ["object", { value: "token" }, "AUTH_INVALID"],
  ["wrong length", "short", "AUTH_INVALID"], ["base64 rather than base64url", "+".repeat(43), "AUTH_INVALID"],
  ["noncanonical encoding", "_".repeat(43), "AUTH_INVALID"],
] as const) {
  test(`socket authentication rejects a ${name} ticket before querying PostgreSQL`, { timeout: 5_000 }, async (t) => {
    const fixture = await harness(t);
    await rejection(fixture.client(value === undefined ? {} : { ticket: value }), code);
    assert.equal(fixture.queries.length, 0);
    assert.equal(fixture.server.sockets.sockets.size, 0);
  });
}

test("unknown and previously consumed tickets share the same generic rejection", { timeout: 5_000 }, async (t) => {
  const fixture = await harness(t);
  await rejection(fixture.client({ ticket: generateRealtimeTicket() }), "AUTH_INVALID");
  const ticket = fixture.issue();
  await connect(fixture.client({ ticket }));
  await rejection(fixture.client({ ticket }), "AUTH_INVALID");
  assert.equal(fixture.server.sockets.sockets.size, 1);
});

test("URL tickets are rejected even when a valid auth ticket is also supplied", { timeout: 5_000 }, async (t) => {
  const fixture = await harness(t);
  const ticket = fixture.issue();
  await rejection(fixture.client({ ticket }, { ticket }), "AUTH_INVALID");
  assert.equal(fixture.queries.length, 0);
  assert.equal(fixture.tickets.size, 1);
});

for (const transport of ["websocket", "polling"] as const) {
  test(`database failures reject ${transport} authentication with a generic availability code`, { timeout: 5_000 }, async (t) => {
    const fixture = await harness(t, async () => { throw new Error("postgres://private-password@internal-db invalid session trusted-session"); });
    await rejection(fixture.client({ ticket: generateRealtimeTicket() }, undefined, transport), "AUTH_UNAVAILABLE");
    assert.equal(fixture.server.sockets.sockets.size, 0);
  });
}

test("authentication timeout cannot be undone by a late successful database response", { timeout: 5_000 }, async (t) => {
  let finishQuery: (value: SocketData) => void = () => {};
  const result = new Promise<SocketData>((resolve) => { finishQuery = resolve; });
  const fixture = await harness(t, () => result, 25);
  let connected = 0;
  fixture.server.on("connection", () => { connected++; });
  await rejection(fixture.client({ ticket: generateRealtimeTicket() }), "AUTH_UNAVAILABLE");
  finishQuery(identity());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(connected, 0);
  assert.equal(fixture.server.sockets.sockets.size, 0);
});

test("stopping authentication rejects pending attempts and discards late identities", { timeout: 5_000 }, async (t) => {
  let signalStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  let finishQuery: (value: SocketData) => void = () => {};
  const result = new Promise<SocketData>((resolve) => { finishQuery = resolve; });
  const fixture = await harness(t, () => { signalStarted(); return result; });
  const rejected = rejection(fixture.client({ ticket: generateRealtimeTicket() }), "AUTH_UNAVAILABLE");
  await started;
  await fixture.authenticator.stop();
  await rejected;
  finishQuery(identity());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fixture.server.sockets.sockets.size, 0);
});

test("an identity whose verified session lifetime elapsed cannot connect", { timeout: 5_000 }, async (t) => {
  const fixture = await harness(t);
  const ticket = fixture.issue({ ...identity(), sessionExpiresAt: Date.now() - 1 });
  await rejection(fixture.client({ ticket }), "AUTH_INVALID");
});
