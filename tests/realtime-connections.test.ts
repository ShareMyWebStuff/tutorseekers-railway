import assert from "node:assert/strict";
import { test } from "node:test";
import { Adapter } from "socket.io-adapter";
import { getSessionRoom, getUserRoom } from "../realtime/src/connections/rooms.js";
import type { AuthenticatedSocket } from "../realtime/src/connections/types.js";
import type { SocketData } from "../shared/realtime/index.js";
import type { Logger } from "../realtime/src/logger.js";
import { TestAuthenticationStore } from "./realtime-helpers.js";
import { connectClient, protocolBarrier, startConnectionHarness, trustedSocket, waitFor } from "./realtime-connections-helpers.js";
import type { PrivateTestEvents } from "./realtime-connections-helpers.js";

const timeout = 8_000;

test("room names preserve authenticated identifiers and cannot collide across categories", () => {
  for (const id of ["12345", "AaZz-09_uuid", "legacy:identifier.with+punctuation", "日本語-ID"]) {
    assert.equal(getUserRoom(id), `user:${id}`);
    assert.equal(getSessionRoom(id), `session:${id}`);
    assert.notEqual(getUserRoom(id), getSessionRoom(id));
  }
  assert.notEqual(getUserRoom("Member"), getUserRoom("member"));
  assert.notEqual(getUserRoom("a:b"), getUserRoom("ab"));
  for (const id of ["", " ", " bad", "bad ", "bad\nline", "bad\0id", "a".repeat(513)]) {
    assert.throws(() => getUserRoom(id));
    assert.throws(() => getSessionRoom(id));
  }
});

for (const role of ["admin", "student", "tutor", "parent_guardian"] as const) {
  test(`${role} joins only its trusted user and session rooms plus the normal socket room`, { timeout }, async (t) => {
    const { service, client } = await startConnectionHarness(t);
    const connection = client({ userId: `${role}-member`, sessionId: `${role}-session`, role });
    await connectClient(connection);
    const socket = trustedSocket(service, connection);
    assert.deepEqual(new Set(socket.rooms), new Set([socket.id, getUserRoom(`${role}-member`), getSessionRoom(`${role}-session`)]));
    assert.equal(service.connections.isReady(socket), true);
    assert.equal(service.connections.getUserConnectionCount(`${role}-member`), 1);
    assert.equal(service.connections.getSessionConnectionCount(`${role}-session`), 1);
    assert.equal(service.connections.hasUserConnections(`${role}-member`), true);
    assert.equal(service.connections.hasSessionConnections(`${role}-session`), true);
  });
}

test("tabs and independent devices share only their server-generated user/session membership", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const desktop = [client({ userId: "member-a", sessionId: "desktop" }), client({ userId: "member-a", sessionId: "desktop" }, "polling")];
  const mobile = client({ userId: "member-a", sessionId: "mobile" });
  const unrelated = client({ userId: "member-b", sessionId: "other" });
  await Promise.all([...desktop, mobile, unrelated].map(connectClient));
  assert.equal(service.connections.getUserConnectionCount("member-a"), 3);
  assert.equal(service.connections.getSessionConnectionCount("desktop"), 2);
  assert.equal(service.connections.getSessionConnectionCount("mobile"), 1);
  assert.equal(service.connections.getUserConnectionCount("member-b"), 1);
  assert.equal(trustedSocket(service, mobile).rooms.has(getSessionRoom("desktop")), false);
  assert.equal(trustedSocket(service, unrelated).rooms.has(getUserRoom("member-a")), false);
});

test("missing, invalid and expired authentication never creates application rooms", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  for (const connection of [client({}, "websocket", {}), client({}, "polling", { ticket: "invalid" }), client({ sessionExpiresAt: Date.now() - 1 })]) {
    await assert.rejects(connectClient(connection));
  }
  assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal([...service.io.sockets.adapter.rooms.keys()].some((room) => room.startsWith("user:") || room.startsWith("session:")), false);
});

test("inconsistent trusted timestamps and malformed identifiers fail connection registration closed", { timeout }, async (t) => {
  const store = new TestAuthenticationStore();
  const consume = store.consumeTicket.bind(store);
  store.consumeTicket = async (hash) => {
    const supplied = store.tickets.get(hash);
    const identity = await consume(hash);
    return supplied && identity ? { ...identity, authenticatedAt: supplied.authenticatedAt } : identity;
  };
  const { service, client } = await startConnectionHarness(t, { store });
  for (const identity of [{ userId: "bad id" }, { sessionId: "bad\n-session" }, { authenticatedAt: NaN }, { authenticatedAt: -1 }, { authenticatedAt: Date.now() + 60_000 }] satisfies Partial<SocketData>[]) {
    await assert.rejects(connectClient(client(identity)));
  }
  assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal(service.io.sockets.adapter.rooms.size, 0);
});

test("duplicate registration is idempotent and disconnect releases memberships and counts", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const connection = client({ userId: "member", sessionId: "session" });
  await connectClient(connection);
  const socket = trustedSocket(service, connection);
  await Promise.all([service.connections.register(socket), service.connections.register(socket)]);
  assert.equal(socket.rooms.size, 3);
  assert.equal(service.connections.getUserConnectionCount("member"), 1);
  connection.disconnect();
  await waitFor(() => service.connections.getUserConnectionCount("member") === 0, "Disconnected socket remains registered");
  assert.equal(service.connections.getSessionConnectionCount("session"), 0);
  assert.equal(service.connections.hasUserConnections("member"), false);
  assert.equal(service.connections.hasSessionConnections("session"), false);
  assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom("member")), false);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("session")), false);
  assert.equal(service.connections.isReady(socket), false);
});

test("session, socket and user disconnection affect only their intended connections", { timeout }, async (t) => {
  const { service, store, client } = await startConnectionHarness(t);
  const tabs = [client({ userId: "member-a", sessionId: "desktop" }), client({ userId: "member-a", sessionId: "desktop" })];
  const mobile = client({ userId: "member-a", sessionId: "mobile" });
  const unrelated = client({ userId: "member-b", sessionId: "other" });
  await Promise.all([...tabs, mobile, unrelated].map(connectClient));
  assert.equal(service.connections.disconnectSession("desktop"), 2);
  await waitFor(() => tabs.every((socket) => !socket.connected), "Desktop tabs were not disconnected");
  assert.equal(mobile.connected, true);
  assert.equal(unrelated.connected, true);
  assert.equal(service.connections.getUserConnectionCount("member-a"), 1);
  assert.equal(service.connections.disconnectSession("desktop"), 0);
  assert.equal(service.connections.disconnectSession("unknown"), 0);
  assert.equal(service.connections.disconnectUser("unknown"), 0);
  assert.equal(service.connections.disconnectSocket("unknown"), 0);
  assert(mobile.id);
  assert.equal(service.connections.disconnectSocket(mobile.id), 1);
  await waitFor(() => !mobile.connected, "Single socket was not disconnected");
  assert.equal(unrelated.connected, true);
  const replacement = client({ userId: "member-a", sessionId: "mobile", role: "student" });
  await connectClient(replacement);
  assert.equal(trustedSocket(service, replacement).data.role, "student");
  assert.equal(service.connections.disconnectUser("member-a"), 1);
  await waitFor(() => !replacement.connected, "User was not disconnected");
  assert.equal(unrelated.connected, true);
  assert.equal(service.connections.getUserConnectionCount("member-a"), 0);
  assert.equal(store.sessions.has("desktop"), true, "Transport disconnection must not mutate authoritative authentication state");
  await service.close();
  assert.equal(service.io.sockets.adapter.rooms.size, 0);
  assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal(service.connections.getUserConnectionCount("member-b"), 0);
});

test("client-controlled room, identity, enumeration and disconnection events are ignored", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const attacker = client({ userId: "attacker", sessionId: "attacker-session" });
  const victim = client({ userId: "victim", sessionId: "victim-session" });
  await Promise.all([attacker, victim].map(connectClient));
  const observed: string[] = [];
  const acknowledgements: unknown[] = [];
  attacker.onAny((event: string) => observed.push(event));
  const payload = { room: getUserRoom("victim"), userId: "victim", sessionId: "victim-session", role: "admin" };
  for (const event of ["join-room", "leave-room", "subscribe", "unsubscribe", "broadcast", "send-to-user", "disconnect-user", "disconnect-session", "rooms:list", "users:list", "connections:count", "socket:data"]) {
    Reflect.apply(attacker.emit, attacker, [event, payload, (reply: unknown) => acknowledgements.push(reply)]);
  }
  for (const room of [getUserRoom("attacker"), getSessionRoom("attacker-session")]) {
    Reflect.apply(attacker.emit, attacker, ["leave-room", { room }]);
    Reflect.apply(attacker.emit, attacker, ["unsubscribe", { room }]);
  }
  await protocolBarrier([attacker, victim]);
  const socket = trustedSocket(service, attacker);
  assert.deepEqual(new Set(socket.rooms), new Set([socket.id, getUserRoom("attacker"), getSessionRoom("attacker-session")]));
  assert.equal(socket.data.userId, "attacker");
  assert.equal(socket.data.sessionId, "attacker-session");
  assert.equal(socket.data.role, "tutor");
  assert.equal(victim.connected, true);
  assert.deepEqual(observed, []);
  assert.deepEqual(acknowledgements, []);
});

test("a room assignment failure removes partial application memberships", { timeout }, async (t) => {
  class FailingAdapter extends Adapter {
    override addAll(id: string, rooms: Set<string>): void | Promise<void> {
      if ([...rooms].some((room) => room.startsWith("session:"))) {
        super.addAll(id, new Set([...rooms].filter((room) => !room.startsWith("session:"))));
        return Promise.reject(new Error("Internal adapter registration failure"));
      }
      return super.addAll(id, rooms);
    }
  }
  const { service, client } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(FailingAdapter) });
  await assert.rejects(connectClient(client({ userId: "member", sessionId: "session" })), (error: unknown) => {
    assert(error instanceof Error);
    assert.doesNotMatch(error.message, /Internal adapter/);
    return true;
  });
  assert.equal(service.io.sockets.sockets.size, 0);
  assert.equal(service.io.sockets.adapter.rooms.size, 0);
  assert.equal(service.connections.getUserConnectionCount("member"), 0);
});

test("disconnecting during an asynchronous room join cannot leave late membership", { timeout }, async (t) => {
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const roomJoinStarted = new Promise<void>((resolve) => { entered = resolve; });
  class DelayedAdapter extends Adapter {
    override addAll(id: string, rooms: Set<string>): void | Promise<void> {
      if ([...rooms].some((room) => room.startsWith("user:") || room.startsWith("session:"))) {
        entered();
        return gate.then(() => super.addAll(id, rooms));
      }
      return super.addAll(id, rooms);
    }
  }
  t.after(release);
  const { service, client } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(DelayedAdapter) });
  const connection = client({ userId: "member", sessionId: "session" });
  connection.connect();
  await roomJoinStarted;
  assert.equal(connection.connected, false, "Namespace connection must await room setup");
  connection.close();
  release();
  await waitFor(() => service.io.engine.clientsCount === 0 && service.io.sockets.adapter.rooms.size === 0, "Cancelled initialization retained application memberships");
  assert.equal(service.connections.getUserConnectionCount("member"), 0);
});

for (const target of ["user", "session", "socket"] as const) {
  test(`targeted ${target} disconnection cancels a pending asynchronous room join`, { timeout }, async (t) => {
    let release: () => void = () => undefined;
    let entered: (id: string) => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<string>((resolve) => { entered = resolve; });
    class DelayedAdapter extends Adapter {
      override addAll(id: string, rooms: Set<string>): void | Promise<void> {
        if ([...rooms].some((room) => room.startsWith("user:") || room.startsWith("session:"))) {
          entered(id);
          return gate.then(() => super.addAll(id, rooms));
        }
        return super.addAll(id, rooms);
      }
    }
    t.after(release);
    const { service, client } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(DelayedAdapter) });
    const connection = client({ userId: "member", sessionId: "session" });
    let accepted = false;
    connection.on("connect", () => { accepted = true; });
    connection.connect();
    const socketId = await started;
    assert.equal(service.connections.getUserConnectionCount("member"), 0, "Initializing connections are not active recipients");
    const count = target === "user" ? service.connections.disconnectUser("member")
      : target === "session" ? service.connections.disconnectSession("session")
        : service.connections.disconnectSocket(socketId);
    assert.equal(count, 1);
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await waitFor(() => service.io.engine.clientsCount === 0 && service.io.sockets.adapter.rooms.size === 0, "Targeted cancellation left a late room member");
    assert.equal(accepted, false);
    assert.equal(service.connections.getUserConnectionCount("member"), 0);
  });
}

test("setup timeout and shutdown cancel pending rooms without retaining late adapter writes", { timeout }, async (t) => {
  for (const reason of ["timeout", "shutdown"] as const) {
    await t.test(reason, async (nested) => {
      let release: () => void = () => undefined;
      let entered: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { entered = resolve; });
      class DelayedAdapter extends Adapter {
        override addAll(id: string, rooms: Set<string>): void | Promise<void> {
          if ([...rooms].some((room) => room.startsWith("user:") || room.startsWith("session:"))) { entered(); return gate.then(() => super.addAll(id, rooms)); }
          return super.addAll(id, rooms);
        }
      }
      nested.after(release);
      const { service, client } = await startConnectionHarness(nested, { config: { authTimeoutMs: 250 }, configure: (server) => server.io.adapter(DelayedAdapter) });
      const connection = client({ userId: "member", sessionId: "session" });
      let accepted = false;
      connection.on("connect", () => { accepted = true; });
      if (reason === "timeout") {
        connection.connect();
        await started;
        await waitFor(() => service.io.engine.clientsCount === 0, "Setup timeout did not close the initializing transport");
      } else {
        connection.connect();
        await started;
        await service.close();
      }
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await waitFor(() => service.io.sockets.adapter.rooms.size === 0, "Cancelled room join retained its late membership");
      assert.equal(accepted, false);
      assert.equal(service.connections.getUserConnectionCount("member"), 0);
    });
  }
});

test("pending room setup checks trusted expiry again before accepting a namespace", { timeout }, async (t) => {
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const roomJoinStarted = new Promise<void>((resolve) => { entered = resolve; });
  class DelayedAdapter extends Adapter {
    override addAll(id: string, rooms: Set<string>): void | Promise<void> {
      if ([...rooms].some((room) => room.startsWith("user:") || room.startsWith("session:"))) { entered(); return gate.then(() => super.addAll(id, rooms)); }
      return super.addAll(id, rooms);
    }
  }
  t.after(release);
  const { service, client } = await startConnectionHarness(t, { configure: (server) => server.io.adapter(DelayedAdapter) });
  const expiresAt = Date.now() + 750;
  const expired = client({ userId: "member", sessionId: "short", sessionExpiresAt: expiresAt });
  const accepted = connectClient(expired);
  await roomJoinStarted;
  await new Promise((resolve) => setTimeout(resolve, Math.max(1, expiresAt - Date.now() + 20)));
  release();
  await assert.rejects(accepted);
  assert.equal(service.io.sockets.adapter.rooms.size, 0);
  assert.equal(service.connections.getUserConnectionCount("member"), 0);
});

test("an immediate client event is preserved after room initialization", { timeout }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const fresh = client({ userId: "fresh", sessionId: "fresh-session" });
  const reply = new Promise<void>((resolve, reject) => {
    fresh.once("connect", () => {
      fresh.timeout(2_000).emit("system:ping", (error, response) => {
        if (error) reject(error);
        else { assert.equal(response.success, true); resolve(); }
      });
    });
  });
  await connectClient(fresh);
  await reply;
  assert.equal(service.connections.isReady(trustedSocket(service, fresh)), true);
});

test("expiry mutation after room preparation cannot activate an unauthorized connection", { timeout }, async (t) => {
  let prepared: AuthenticatedSocket<PrivateTestEvents> | undefined;
  const { service, client } = await startConnectionHarness(t, {
    configure(server) {
      // This middleware runs after the production registration middleware has
      // prepared both application rooms, but before the connection activates.
      server.io.use((socket, next) => {
        assert.equal(socket.rooms.has(getUserRoom(socket.data.userId)), true);
        assert.equal(socket.rooms.has(getSessionRoom(socket.data.sessionId)), true);
        prepared = socket;
        socket.data.sessionExpiresAt += 60_000;
        next();
      });
    },
  });
  const connection = client({ userId: "member", sessionId: "session" });
  const received: string[] = [];
  connection.on("test:private", (payload) => received.push(payload.value));
  connection.connect();
  await waitFor(() => prepared !== undefined, "Room preparation middleware did not execute");
  await waitFor(() => service.io.engine.clientsCount === 0 && service.io.sockets.adapter.rooms.size === 0, "Changed expiry activated or retained room membership");
  assert(prepared);
  assert.equal(service.connections.isReady(prepared), false);
  assert.equal(service.connections.getUserConnectionCount("member"), 0);
  assert.equal(service.connections.getSessionConnectionCount("session"), 0);
  assert.equal(service.connections.emitToUser("member", "test:private", { value: "blocked" }), 0);
  assert.equal(connection.connected, false);
  assert.deepEqual(received, []);
});

test("one throwing socket disconnect cannot block other recipients' cleanup or leak internal errors", { timeout }, async (t) => {
  const logs: { event: string; fields: unknown }[] = [];
  const record: Logger["warn"] = (event, fields) => { logs.push({ event, fields }); };
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  const { service, client } = await startConnectionHarness(t, { logger });
  const first = client({ userId: "member-a", sessionId: "a-first" });
  const second = client({ userId: "member-a", sessionId: "a-second" });
  const unrelated = client({ userId: "member-b", sessionId: "b-session" });
  await Promise.all([first, second, unrelated].map(connectClient));
  const socket = trustedSocket(service, first);
  const disconnect = socket.disconnect.bind(socket);
  let threw = false;
  socket.disconnect = (close) => {
    if (!threw) {
      threw = true;
      throw new Error("fault-private-value: user:member-a session:a-first");
    }
    return disconnect(close);
  };
  assert.equal(service.connections.disconnectUser("member-a"), 2);
  await waitFor(() => !first.connected && !second.connected, "A disconnect exception blocked targeted cleanup");
  assert.equal(unrelated.connected, true);
  assert.equal(service.connections.getUserConnectionCount("member-a"), 0);
  assert.equal(service.connections.getSessionConnectionCount("a-first"), 0);
  assert.equal(service.connections.getSessionConnectionCount("a-second"), 0);
  assert.equal(service.connections.getUserConnectionCount("member-b"), 1);
  assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom("member-a")), false);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("a-first")), false);
  assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom("a-second")), false);
  assert(logs.some((entry) => entry.event === "connection_cleanup_failed"));
  assert.doesNotMatch(JSON.stringify(logs), /fault-private-value|user:member-a|session:a-first/);
  assert.equal(service.connections.emitToUser("member-a", "test:private", { value: "too-late" }), 0);
  await protocolBarrier([unrelated]);
});

test("notification baseline excludes older messages from new tabs and retains current exact-session delivery", { timeout }, async t => {
  const { service, client } = await startConnectionHarness(t);
  const connection = client({ userId: "notification-reader", sessionId: "notification-session" });
  await connectClient(connection);
  const socket = trustedSocket(service,connection), received: unknown[] = [];
  connection.on("test:private",value=>received.push(value));
  assert.deepEqual(service.connections.getConnectedSessionIds(),["notification-session"]);
  assert.equal(service.connections.emitToSessionAfterBaseline("notification-session",socket.data.authenticatedAt-1,"test:private",{value:"historical"}),0);
  assert.equal(service.connections.emitToSessionAfterBaseline("another-session",socket.data.authenticatedAt+1,"test:private",{value:"wrong session"}),0);
  assert.equal(service.connections.getConnectedSessionUserId("notification-session"), "notification-reader");
  assert.equal(service.connections.getConnectedSessionUserId("another-session"), undefined);
  assert.equal(service.connections.emitToSessionAfterBaseline("notification-session",Date.now(),"test:private",{value:"new committed message"}),1);
  await protocolBarrier([connection]);
  assert.deepEqual(received,[{value:"new committed message"}]);
});

test("a reconnect baseline starts when ready rather than at an earlier authentication operation", { timeout }, async t => {
  const store = new TestAuthenticationStore(), consume = store.consumeTicket.bind(store);
  store.consumeTicket = async hash => { const identity = await consume(hash); return identity ? { ...identity, authenticatedAt: Date.now() - 1_000 } : identity; };
  const { service, client } = await startConnectionHarness(t, { store });
  const connection = client({ userId: "baseline-reader", sessionId: "baseline-session" }); await connectClient(connection);
  const socket = trustedSocket(service, connection), received: unknown[] = [];
  connection.on("test:private", value => received.push(value));
  assert.equal(service.connections.emitToSessionAfterBaseline("baseline-session", socket.data.authenticatedAt + 100, "test:private", { value: "before ready" }), 0);
  assert.equal(service.connections.emitToSessionAfterBaseline("baseline-session", Date.now(), "test:private", { value: "after ready" }), 1);
  await protocolBarrier([connection]); assert.deepEqual(received, [{ value: "after ready" }]);
});
