import assert from "node:assert/strict";
import { test } from "node:test";
import { getSessionRoom, getUserRoom } from "../realtime/src/connections/rooms.js";
import { connectClient, protocolBarrier, startConnectionHarness, trustedSocket, waitFor, type ConnectionTestService } from "./realtime-connections-helpers.js";

const timeout = 8_000;

// This function is never executed. Type checking must reject unrestricted event
// forwarding and payloads outside the test-only contract.
export function privateDeliveryTypeContract(manager: ConnectionTestService["connections"]): void {
  // @ts-expect-error An event outside the declared contract cannot be forwarded.
  manager.emitToUser("member", "arbitrary:event", { value: "secret" });
  // @ts-expect-error The private event's payload is checked at compile time.
  manager.emitToSession("session", "test:private", { value: 123 });
}

test("private user delivery reaches each authorized tab/device once and no other user", { timeout }, async (t) => {
  const { service, store, client } = await startConnectionHarness(t);
  const clients = [
    client({ userId: "member-a", sessionId: "a-desktop" }),
    client({ userId: "member-a", sessionId: "a-desktop" }, "polling"),
    client({ userId: "member-a", sessionId: "a-mobile" }),
    client({ userId: "member-b", sessionId: "b-desktop" }),
    client({ userId: "member-b", sessionId: "b-mobile" }),
    client({ userId: "member-c", sessionId: "c-device" }),
  ];
  const received = clients.map(() => [] as string[]);
  clients.forEach((connection, index) => connection.on("test:private", (payload) => {
    assert.deepEqual(Object.keys(payload), ["value"], "Private delivery must not append room names or identity metadata");
    received[index].push(payload.value);
  }));
  await Promise.all(clients.map(connectClient));
  const validationCount = store.validationCount;
  assert.equal(service.connections.emitToUser("member-a", "test:private", { value: "only-a" }), 3);
  await protocolBarrier(clients);
  assert.deepEqual(received, [["only-a"], ["only-a"], ["only-a"], [], [], []]);
  assert.equal(store.validationCount, validationCount, "Targeted delivery/counts must not query PostgreSQL for each socket");
});

test("private session delivery reaches shared desktop tabs and preserves the mobile session", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const clients = [
    client({ userId: "member", sessionId: "desktop" }),
    client({ userId: "member", sessionId: "desktop" }, "polling"),
    client({ userId: "member", sessionId: "mobile" }),
    client({ userId: "other", sessionId: "other-session" }),
  ];
  const received = clients.map(() => [] as string[]);
  clients.forEach((connection, index) => connection.on("test:private", (payload) => received[index].push(payload.value)));
  await Promise.all(clients.map(connectClient));
  assert.equal(service.connections.emitToSession("desktop", "test:private", { value: "desktop-only" }), 2);
  await protocolBarrier(clients);
  assert.deepEqual(received, [["desktop-only"], ["desktop-only"], [], []]);
});

test("missing and fully disconnected targets are safe and do not create event buffers or rooms", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const former = client({ userId: "former", sessionId: "former-session" });
  const unrelated = client({ userId: "other", sessionId: "other-session" });
  const received: string[] = [];
  unrelated.on("test:private", (payload) => received.push(payload.value));
  await Promise.all([former, unrelated].map(connectClient));
  service.connections.disconnectUser("former");
  await waitFor(() => !former.connected, "Former recipient did not disconnect");
  const roomCount = service.io.sockets.adapter.rooms.size;
  for (let index = 0; index < 100; index++) {
    assert.equal(service.connections.emitToUser("former", "test:private", { value: "discarded" }), 0);
    assert.equal(service.connections.emitToSession("missing-session", "test:private", { value: "discarded" }), 0);
  }
  await protocolBarrier([unrelated]);
  assert.deepEqual(received, []);
  assert.equal(service.io.sockets.adapter.rooms.size, roomCount);
  assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom("former")), false);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("missing-session")), false);
});

test("targeted delivery and counts use adapter membership without scanning unrelated sockets", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const target = client({ userId: "target", sessionId: "target-session" });
  const others = Array.from({ length: 8 }, (_, index) => client({ userId: `other-${index}`, sessionId: `other-session-${index}` }));
  const received: string[] = [];
  target.on("test:private", (payload) => received.push(payload.value));
  await Promise.all([target, ...others].map(connectClient));
  const sockets = service.io.sockets.sockets;
  const original = { values: sockets.values, entries: sockets.entries, forEach: sockets.forEach, iterator: sockets[Symbol.iterator] };
  const forbiddenScan = (): never => { throw new Error("A targeted operation scanned the complete Socket.IO socket map"); };
  sockets.values = forbiddenScan;
  sockets.entries = forbiddenScan;
  sockets.forEach = forbiddenScan;
  sockets[Symbol.iterator] = forbiddenScan;
  try {
    assert.equal(service.connections.getUserConnectionCount("target"), 1);
    assert.equal(service.connections.getSessionConnectionCount("target-session"), 1);
    assert.equal(service.connections.emitToUser("target", "test:private", { value: "targeted" }), 1);
    assert.equal(service.connections.emitToSession("missing", "test:private", { value: "absent" }), 0);
  } finally {
    sockets.values = original.values;
    sockets.entries = original.entries;
    sockets.forEach = original.forEach;
    sockets[Symbol.iterator] = original.iterator;
  }
  await protocolBarrier([target, ...others]);
  assert.deepEqual(received, ["targeted"]);
});

test("delivery rejects a socket beyond its verified deadline even before its expiry timer fires", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const expired = client({ userId: "member", sessionId: "expired-session" });
  const valid = client({ userId: "member", sessionId: "valid-session" });
  const expiredReceived: string[] = [];
  const validReceived: string[] = [];
  expired.on("test:private", (payload) => expiredReceived.push(payload.value));
  valid.on("test:private", (payload) => validReceived.push(payload.value));
  await Promise.all([expired, valid].map(connectClient));
  const socket = trustedSocket(service, expired);
  // Simulate a delayed timer with trusted internal test access; the monitor's
  // scheduled heap entry still points to the original future deadline.
  socket.data.sessionExpiresAt = Date.now() - 1;
  assert.equal(service.connections.emitToUser("member", "test:private", { value: "valid-only" }), 1);
  await waitFor(() => !expired.connected, "Expired recipient was not cleaned up");
  await protocolBarrier([valid]);
  assert.deepEqual(expiredReceived, []);
  assert.deepEqual(validReceived, ["valid-only"]);
  assert.equal(service.connections.getSessionConnectionCount("expired-session"), 0);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("expired-session")), false);
});

test("changed trusted identity cannot redirect an initialized connection into another user's delivery", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const changed = client({ userId: "original", sessionId: "original-session" });
  const victim = client({ userId: "victim", sessionId: "victim-session" });
  const received: string[] = [];
  changed.on("test:private", (payload) => received.push(payload.value));
  await Promise.all([changed, victim].map(connectClient));
  trustedSocket(service, changed).data.userId = "victim";
  assert.equal(service.connections.emitToUser("original", "test:private", { value: "blocked" }), 0);
  await waitFor(() => !changed.connected, "Mutated identity remained initialized");
  assert.equal(service.connections.emitToUser("victim", "test:private", { value: "victim-only" }), 1);
  await protocolBarrier([victim]);
  assert.deepEqual(received, []);
});

test("private delivery is unavailable immediately when shutdown or targeted disconnection begins", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const connection = client({ userId: "member", sessionId: "session" });
  const received: string[] = [];
  connection.on("test:private", (payload) => received.push(payload.value));
  await connectClient(connection);
  assert.equal(service.connections.disconnectSession("session"), 1);
  assert.equal(service.connections.emitToSession("session", "test:private", { value: "too-late" }), 0);
  await waitFor(() => !connection.connected, "Disconnected session remained connected");
  const closing = service.close();
  assert.equal(service.connections.emitToUser("member", "test:private", { value: "shutdown" }), 0);
  await closing;
  assert.deepEqual(received, []);
});
