import assert from "node:assert/strict";
import { test } from "node:test";
import type { PingAcknowledgement } from "../shared/realtime/index.js";
import { getSessionRoom, getUserRoom } from "../realtime/src/connections/rooms.js";
import { allowedOrigin, connect, createClient, disconnected, startHarness, testTimeout, upgradeStatus } from "./realtime-helpers.js";

for (const transport of ["websocket", "polling"] as const) {
  test(`an allowed ${transport} client connects and receives a typed harmless ping acknowledgement`, { timeout: testTimeout }, async (t) => {
    const { url } = await startHarness(t);
    const client = createClient(t, url, transport);
    await connect(client);
    const before = Date.now();
    const acknowledgement: PingAcknowledgement = await client.timeout(2_000).emitWithAck("system:ping");
    assert.deepEqual(Object.keys(acknowledgement).sort(), ["success", "timestamp"]);
    assert.equal(acknowledgement.success, true);
    assert.equal(typeof acknowledgement.timestamp, "number");
    assert(acknowledgement.timestamp >= before && acknowledgement.timestamp <= Date.now());
  });

  for (const origin of ["https://untrusted.example", "http://localhost:3000.untrusted.example", "null", undefined]) {
    test(`${transport} rejects ${origin === undefined ? "missing Origin" : origin}`, { timeout: testTimeout }, async (t) => {
      const { service, url } = await startHarness(t);
      const client = createClient(t, url, transport, origin ?? null);
      await assert.rejects(connect(client));
      assert.equal(client.connected, false);
      assert.equal(service.io.sockets.sockets.size, 0);
    });
  }
}

test("origin checks cover polling requests after the initial handshake", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  const client = createClient(t, url, "polling");
  await connect(client);
  const session = client.io.engine.id;
  assert(session);
  const response = await fetch(`${url}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(session)}`, {
    method: "POST",
    headers: { Origin: "https://untrusted.example", "Content-Type": "text/plain;charset=UTF-8" },
    body: "2",
    signal: AbortSignal.timeout(2_000),
  });
  assert([400, 403].includes(response.status), `Expected origin rejection, got ${response.status}`);
  await response.text();
  assert.equal((await client.timeout(2_000).emitWithAck("system:ping")).success, true);
});

test("an allowed polling client can upgrade to WebSocket", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  const client = createClient(t, url, "polling", allowedOrigin, true);
  await connect(client);
  const engine = client.io.engine;
  if (engine.transport.name !== "websocket") {
    await new Promise<void>((resolve, reject) => {
      const onUpgrade = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        engine.off("upgrade", onUpgrade);
        reject(new Error("Polling client did not upgrade to WebSocket"));
      }, 3_000);
      engine.once("upgrade", onUpgrade);
    });
  }
  assert.equal(engine.transport.name, "websocket");
  assert.equal((await client.timeout(2_000).emitWithAck("system:ping")).success, true);
});

test("WebSocket upgrades cannot bypass the origin check with an existing polling session", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  const client = createClient(t, url, "polling");
  await connect(client);
  const session = client.io.engine.id;
  assert(session);
  const status = await upgradeStatus(`${url}/socket.io/?EIO=4&transport=websocket&sid=${encodeURIComponent(session)}`, "https://untrusted.example");
  assert([400, 403].includes(status), `Expected origin rejection, got ${status}`);
  assert.equal((await client.timeout(2_000).emitWithAck("system:ping")).success, true);
});

test("multiple clients remain independent and disconnecting releases rooms and connections", { timeout: testTimeout }, async (t) => {
  const { service, url } = await startHarness(t);
  const first = createClient(t, url);
  const second = createClient(t, url);
  await Promise.all([connect(first), connect(second)]);
  assert.notEqual(first.id, second.id);
  assert.equal(service.io.sockets.sockets.size, 2);
  const firstId = first.id;
  assert(firstId);
  const serverDisconnect = new Promise<void>((resolve) => {
    const socket = service.io.sockets.sockets.get(firstId);
    assert(socket);
    socket.conn.once("close", () => resolve());
  });
  first.disconnect();
  await serverDisconnect;
  assert.equal(service.io.sockets.sockets.has(firstId), false);
  assert.equal(service.io.sockets.adapter.rooms.has(firstId), false);
  assert.equal(service.io.engine.clientsCount, 1);
  assert.equal(second.connected, true);
  assert.equal((await second.timeout(2_000).emitWithAck("system:ping")).success, true);
});

test("untrusted clients cannot assign identity, join application rooms or broadcast private events", { timeout: testTimeout }, async (t) => {
  const { service, url } = await startHarness(t);
  const attacker = createClient(t, url);
  attacker.auth = { ...attacker.auth, userId: "victim-account", sessionId: "victim-session", role: "admin" };
  const observer = createClient(t, url);
  await Promise.all([connect(attacker), connect(observer)]);
  const events: string[] = [];
  observer.onAny((event: string) => events.push(event));

  // Deliberately bypass the TypeScript contract to model a hostile client.
  const payload = { room: "user:victim-account", userId: "victim-account", role: "admin", content: "private-payload" };
  for (const event of ["join", "join-room", "room:join", "subscribe", "broadcast", "message:created", "notification:created"]) {
    Reflect.apply(attacker.emit, attacker, [event, payload]);
  }
  // A ping acts as a protocol ordering barrier for the attacker's preceding packets.
  await attacker.timeout(2_000).emitWithAck("system:ping");
  await observer.timeout(2_000).emitWithAck("system:ping");
  assert.deepEqual(events, []);
  assert(attacker.id);
  const serverSocket = service.io.sockets.sockets.get(attacker.id);
  assert(serverSocket);
  assert.deepEqual(new Set(serverSocket.rooms), new Set([attacker.id, getUserRoom("trusted-user"), getSessionRoom("trusted-session")]));
  assert.deepEqual(Object.keys(serverSocket.data).sort(), ["userId", "sessionId", "role", "sessionExpiresAt", "authenticatedAt"].sort());
  assert.equal(serverSocket.data.userId, "trusted-user");
  assert.equal(serverSocket.data.sessionId, "trusted-session");
  assert.equal(serverSocket.data.role, "tutor");
  assert(Number.isFinite(serverSocket.data.sessionExpiresAt));
  assert(Number.isFinite(serverSocket.data.authenticatedAt));
  assert.deepEqual(serverSocket.handshake.auth, {});
  assert.equal(service.io.sockets.adapter.rooms.has(payload.room), false);
});

test("a malformed ping cannot crash the service or reveal private data", { timeout: testTimeout }, async (t) => {
  const { url } = await startHarness(t);
  const client = createClient(t, url);
  await connect(client);
  Reflect.apply(client.emit, client, ["system:ping", { userId: "victim", role: "admin" }]);
  const acknowledgement = await client.timeout(2_000).emitWithAck("system:ping");
  assert.deepEqual(Object.keys(acknowledgement).sort(), ["success", "timestamp"]);
});

for (const transport of ["websocket", "polling"] as const) {
  test(`${transport} rejects payloads larger than the connectivity service's 16 KiB limit`, { timeout: testTimeout }, async (t) => {
    const { url } = await startHarness(t);
    const oversized = createClient(t, url, transport);
    const observer = createClient(t, url);
    await Promise.all([connect(oversized), connect(observer)]);
    const closed = disconnected(oversized);
    Reflect.apply(oversized.emit, oversized, ["system:ping", "x".repeat(17 * 1024)]);
    await closed;
    assert.equal(oversized.connected, false);
    assert.equal((await observer.timeout(2_000).emitWithAck("system:ping")).success, true);
  });
}

test("Socket.IO polling responds with the configured CORS origin and credentials policy", { timeout: testTimeout }, async (t) => {
  const { service, url } = await startHarness(t);
  const response = await fetch(`${url}/socket.io/?EIO=4&transport=polling`, {
    headers: { Origin: allowedOrigin },
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), allowedOrigin);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  const handshake = await response.text();
  assert(handshake.startsWith("0"));
  // The incomplete Engine.IO handshake is closed by normal server cleanup.
  await service.close();
});
