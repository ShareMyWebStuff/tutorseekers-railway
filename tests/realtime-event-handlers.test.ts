import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { Adapter } from "socket.io-adapter";
import { createSessionMonitor } from "../realtime/src/auth/session-monitor";
import type { AuthenticationStore } from "../realtime/src/auth/store";
import type { Logger } from "../realtime/src/logger";
import { createDatabaseEventHandlers } from "../realtime/src/notifications/handlers";
import type { SocketData } from "../shared/realtime";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher";
import { connectClient, protocolBarrier, startConnectionHarness, trustedSocket, waitFor } from "./realtime-connections-helpers";

const timeout = 8_000;
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
function sessionEvent(sessionId: string) {
  const event = createDatabaseRealtimeEvent({ type: "session.revoked", sessionId });
  assert(event.type === "session.revoked");
  return event;
}
function userEvent(userId: string) {
  const event = createDatabaseRealtimeEvent({ type: "user.access_changed", userId });
  assert(event.type === "user.access_changed");
  return event;
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((accept) => { resolve = accept; });
  return { promise, resolve };
}

class MemberSocket extends EventEmitter {
  connected = true;
  constructor(public data: SocketData) { super(); }
  disconnect() { this.connected = false; this.emit("disconnect"); return this; }
}

function monitorFixture(t: TestContext) {
  const identities = new Map<string, SocketData>();
  const calls: string[][] = [];
  const store: AuthenticationStore = {
    async consumeTicket() { return null; },
    async validateSessions(ids) {
      calls.push([...ids]);
      return new Map(ids.flatMap((id) => identities.has(id) ? [[id, { ...identities.get(id)! }] as const] : []));
    },
    async cleanupExpiredTickets() {}, async readiness() { return true; }, async close() {},
  };
  const monitor = createSessionMonitor(store, { intervalMs: 60_000, logger });
  t.after(() => monitor.stop());
  const add = (sessionId: string, userId = "member-a") => {
    const data: SocketData = { sessionId, userId, role: "tutor", authenticatedAt: Date.now(), sessionExpiresAt: Date.now() + 60_000 };
    identities.set(sessionId, { ...data });
    const socket = new MemberSocket(data);
    monitor.add(socket);
    return socket;
  };
  return { monitor, identities, store, calls, add };
}

test("trusted invalidation handlers isolate one session's tabs from the same user's other device and unrelated users", { timeout }, async (t) => {
  const { service, client, store } = await startConnectionHarness(t);
  const desktop = [client({ userId: "member-a", sessionId: "a-desktop" }), client({ userId: "member-a", sessionId: "a-desktop" })];
  const mobile = client({ userId: "member-a", sessionId: "a-mobile" });
  const peers = [client({ userId: "member-b", sessionId: "b-desktop" }), client({ userId: "member-c", sessionId: "c-mobile" })];
  await Promise.all([...desktop, mobile, ...peers].map(connectClient));
  const handlers = createDatabaseEventHandlers(service.connections);
  const ids: string[][] = [];
  const validate = store.validateSessions.bind(store);
  store.validateSessions = (sessionIds) => { ids.push([...sessionIds]); return validate(sessionIds); };
  await handlers["session.revoked"](sessionEvent("a-desktop"));
  await protocolBarrier([...desktop, mobile, ...peers]);
  assert(desktop.every((connection) => connection.connected), "A fabricated signal must not revoke valid database sessions");
  assert.deepEqual(ids, [["a-desktop"]]);
  store.sessions.delete("a-desktop");
  await handlers["session.revoked"](sessionEvent("a-desktop"));
  await waitFor(() => desktop.every((connection) => !connection.connected), "Revoked desktop tabs stayed connected");
  assert(mobile.connected && peers.every((connection) => connection.connected));
  assert.equal(service.connections.getUserConnectionCount("member-a"), 1);
  store.sessions.delete("a-mobile");
  await handlers["user.access_changed"](userEvent("member-a"));
  await waitFor(() => !mobile.connected, "User restriction did not remove remaining device");
  await handlers["session.revoked"](sessionEvent("a-desktop"));
  await handlers["user.access_changed"](userEvent("member-a"));
  assert(peers.every((connection) => connection.connected));
  await protocolBarrier(peers);
});

test("account invalidation compares authoritative roles and preserves current unaffected connections", { timeout }, async (t) => {
  const { service, client, store } = await startConnectionHarness(t);
  const stale = client({ userId: "member-a", sessionId: "a-old", role: "tutor" });
  const current = client({ userId: "member-a", sessionId: "a-current", role: "student" });
  const other = client({ userId: "member-b", sessionId: "b-session" });
  await Promise.all([stale, current, other].map(connectClient));
  const staleIdentity = trustedSocket(service, stale).data;
  store.sessions.set("a-old", { ...store.sessions.get("a-old")!, role: "student" });
  const handlers = createDatabaseEventHandlers(service.connections);
  await handlers["user.access_changed"](userEvent("member-a"));
  await waitFor(() => !stale.connected, "Outdated role remained connected");
  assert.equal(staleIdentity.role, "tutor", "Notification must invalidate rather than silently assign privileges");
  assert(current.connected && other.connected);
  await handlers["user.access_changed"](userEvent("member-a"));
  await protocolBarrier([current, other]);
  assert(current.connected && other.connected, "A harmless stale signal must retain currently valid identities");
});

test("unknown user/session signals avoid database work even when unrelated members are connected", { timeout }, async (t) => {
  const { service, client, store } = await startConnectionHarness(t);
  const connection = client();
  await connectClient(connection);
  const before = store.validationCount;
  const handlers = createDatabaseEventHandlers(service.connections);
  await handlers["session.revoked"](sessionEvent("unknown-session"));
  await handlers["user.access_changed"](userEvent("unknown-user"));
  assert.equal(store.validationCount, before);
  await protocolBarrier([connection]);
});

test("a second invalidation received during an earlier database check requires a fresh authoritative query", async (t) => {
  const { monitor, store, identities, add } = monitorFixture(t);
  const first = add("shared");
  const second = add("shared");
  const mobile = add("mobile");
  const old = new Map([["shared", { ...identities.get("shared")! }]]);
  const previous = deferred<ReadonlyMap<string, SocketData>>();
  let calls = 0;
  store.validateSessions = async (ids) => {
    calls++;
    assert.deepEqual(ids, ["shared"]);
    if (calls === 1) return previous.promise;
    return new Map();
  };
  const firstCheck = monitor.revalidateSession("shared");
  const secondCheck = monitor.revalidateSession("shared");
  assert.equal(firstCheck, secondCheck, "One running sweep owns the queued follow-up pass");
  previous.resolve(old);
  await secondCheck;
  assert.equal(calls, 2);
  assert.equal(first.connected, false);
  assert.equal(second.connected, false);
  assert.equal(mobile.connected, true);
});

test("listener recovery reconciliation enqueues a full fresh pass behind an older targeted query", async (t) => {
  const { monitor, store, identities, add } = monitorFixture(t);
  const a = add("a-session");
  const b = add("b-session", "member-b");
  const old = deferred<ReadonlyMap<string, SocketData>>();
  const batches: string[][] = [];
  store.validateSessions = async (ids) => {
    batches.push([...ids]);
    return batches.length === 1 ? old.promise : new Map(ids.flatMap((id) => identities.has(id) ? [[id, identities.get(id)!] as const] : []));
  };
  const pending = monitor.revalidateSession("a-session");
  identities.delete("b-session");
  const reconciled = monitor.reconcile();
  old.resolve(new Map([["a-session", identities.get("a-session")!]]));
  await Promise.all([pending, reconciled]);
  assert.deepEqual(batches, [["a-session"], ["a-session", "b-session"]]);
  assert.equal(a.connected, true);
  assert.equal(b.connected, false);
});

test("an invalidation queued as the last validation batch completes is drained before the shared sweep settles", async (t) => {
  const { monitor, store, identities, add } = monitorFixture(t);
  const socket = add("session");
  const response = new Map([["session", { ...identities.get("session")! }]]);
  const get = response.get.bind(response);
  let queued = false;
  response.get = (id) => {
    if (!queued) {
      queued = true;
      // Reproduce a transport callback already queued while the async sweep's
      // final batch finishes, before its Promise finalizer releases ownership.
      queueMicrotask(() => { void monitor.revalidateSession("session"); });
    }
    return get(id);
  };
  let calls = 0;
  store.validateSessions = async () => ++calls === 1 ? response : new Map();
  await monitor.revalidateSession("session");
  assert.equal(calls, 2, "A fresh signal at Promise finalization must not wait for the periodic fallback");
  assert.equal(socket.connected, false);
});

test("old targeted responses cannot act on newly registered sockets, while a follow-up signal checks the new registration", async (t) => {
  const { monitor, store, add } = monitorFixture(t);
  const previous = add("session");
  const response = deferred<ReadonlyMap<string, SocketData>>();
  let calls = 0;
  store.validateSessions = async () => { calls++; return calls === 1 ? response.promise : new Map(); };
  const pending = monitor.revalidateSession("session");
  previous.disconnect();
  const current = add("session");
  response.resolve(new Map());
  await pending;
  assert.equal(current.connected, true);
  await monitor.revalidateSession("session");
  assert.equal(current.connected, false);
  assert.equal(calls, 2);
});

test("user checks deduplicate tabs, use bounded session batches and skip unrelated users", async (t) => {
  const { monitor, calls, add } = monitorFixture(t);
  for (let index = 0; index < 205; index++) { add(`a-session-${index}`); add(`a-session-${index}`); }
  add("other-session", "member-b");
  await monitor.revalidateUser("member-a");
  assert.deepEqual(calls.map((ids) => ids.length), [100, 100, 5]);
  assert.equal(new Set(calls.flat()).size, 205);
  assert.equal(calls.flat().includes("other-session"), false);
});

test("targeted authentication-query failure retains the existing fail-closed behavior", async (t) => {
  const { monitor, store, add } = monitorFixture(t);
  const first = add("one");
  const second = add("two", "member-b");
  store.validateSessions = async () => { throw new Error("private database failure"); };
  await monitor.revalidateSession("one");
  assert.equal(first.connected, false);
  assert.equal(second.connected, false);
  assert.equal(monitor.getDiagnostics().socketCount, 0);
});

test("stopping monitoring suppresses late targeted responses and clears queued reconciliation", async (t) => {
  const { monitor, store, add } = monitorFixture(t);
  const socket = add("session");
  const oldExpiry = socket.data.sessionExpiresAt;
  const response = deferred<ReadonlyMap<string, SocketData>>();
  let calls = 0;
  store.validateSessions = () => { calls++; return response.promise; };
  const pending = monitor.revalidateSession("session");
  void monitor.reconcile();
  const stopped = monitor.stop();
  response.resolve(new Map([["session", { ...socket.data, sessionExpiresAt: oldExpiry + 60_000 }]]));
  await Promise.all([pending, stopped]);
  assert.equal(socket.data.sessionExpiresAt, oldExpiry);
  assert.equal(socket.listenerCount("disconnect"), 0);
  assert.equal(calls, 1);
  assert.equal(monitor.getDiagnostics().socketCount, 0);
});

for (const result of ["revoked", "valid", "role-changed"] as const) {
  test(`an invalidation during room setup fences ${result} admission until authoritative verification settles`, { timeout }, async (t) => {
    const join = deferred<void>();
    const entered = deferred<void>();
    const joined = deferred<void>();
    const checked = deferred<ReadonlyMap<string, SocketData>>();
    class DelayedAdapter extends Adapter {
      override addAll(id: string, rooms: Set<string>): void | Promise<void> {
        if ([...rooms].some((room) => room.startsWith("user:") || room.startsWith("session:"))) {
          entered.resolve();
          return join.promise.then(() => { super.addAll(id, rooms); joined.resolve(); });
        }
        return super.addAll(id, rooms);
      }
    }
    const { service, store, client } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(DelayedAdapter) });
    t.after(() => { join.resolve(); checked.resolve(new Map()); });
    const connection = client({ userId: "member", sessionId: "session" });
    let admitted = false;
    let accepted = false;
    service.io.on("connection", (socket) => { if (service.connections.isReady(socket)) admitted = true; });
    connection.on("connect", () => { accepted = true; });
    connection.connect();
    await entered.promise;
    const original = { ...store.sessions.get("session")! };
    store.validateSessions = () => checked.promise;
    const validation = result === "role-changed" ? service.connections.revalidateUser("member") : service.connections.revalidateSession("session");
    join.resolve();
    await joined.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(admitted, false, "A known pending invalidation check must fence application readiness");
    if (result === "revoked") checked.resolve(new Map());
    else checked.resolve(new Map([["session", { ...original, role: result === "role-changed" ? "student" : original.role }]]));
    await validation;
    if (result === "valid") {
      await waitFor(() => connection.connected, "Valid pending identity did not finish room initialization");
      assert.equal(admitted, true);
      await protocolBarrier([connection]);
    } else {
      await waitFor(() => service.io.engine.clientsCount === 0 && service.io.sockets.adapter.rooms.size === 0, "Invalid pending identity retained a transport or room");
      assert.equal(admitted, false);
      assert.equal(accepted, false);
    }
  });
}

test("an older pending-admission query cannot undo a newer authoritative validation", { timeout }, async (t) => {
  const join = deferred<void>();
  const entered = deferred<void>();
  const old = deferred<ReadonlyMap<string, SocketData>>();
  const current = deferred<ReadonlyMap<string, SocketData>>();
  class DelayedAdapter extends Adapter {
    override addAll(id: string, rooms: Set<string>): void | Promise<void> {
      if ([...rooms].some((room) => room.startsWith("user:"))) {
        entered.resolve();
        return join.promise.then(() => super.addAll(id, rooms));
      }
      return super.addAll(id, rooms);
    }
  }
  const { service, client, store } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(DelayedAdapter) });
  t.after(() => { join.resolve(); old.resolve(new Map()); current.resolve(new Map()); });
  const connection = client({ userId: "member", sessionId: "session" });
  const original = { ...store.sessions.get("session")! };
  connection.connect();
  await entered.promise;
  let queries = 0;
  store.validateSessions = () => ++queries === 1 ? old.promise : current.promise;
  const previous = service.connections.revalidateSession("session");
  await Promise.resolve();
  const fresh = service.connections.revalidateUser("member");
  await Promise.resolve();
  assert.equal(queries, 2);
  join.resolve();
  current.resolve(new Map([["session", original]]));
  await fresh;
  await waitFor(() => connection.connected, "A newer valid admission result was blocked by an obsolete check");
  old.resolve(new Map());
  await previous;
  await protocolBarrier([connection]);
  assert.equal(connection.connected, true, "An older invalid result acted on a newer validated admission");
});
