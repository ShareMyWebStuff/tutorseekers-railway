import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test, type TestContext } from "node:test";
import type { SocketData } from "../shared/realtime/index.js";
import { createSessionMonitor } from "../realtime/src/auth/session-monitor.js";
import { createTicketCleanup } from "../realtime/src/auth/ticket-cleanup.js";
import type { AuthenticationStore } from "../realtime/src/auth/store.js";
import type { Logger } from "../realtime/src/logger.js";

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const identity = (sessionId = "session", expiresAt = Date.now() + 60_000): SocketData => ({
  userId: "member", sessionId, role: "tutor", sessionExpiresAt: expiresAt, authenticatedAt: Date.now(),
});
class MemberSocket extends EventEmitter {
  connected = true;
  constructor(public data: SocketData) { super(); }
  disconnect() { this.connected = false; this.emit("disconnect"); return this; }
}

function fixture(t: TestContext, options: { intervalMs?: number; batchSize?: number; now?: () => number } = {}) {
  const saved = new Map<string, SocketData>();
  const calls: string[][] = [];
  const store: AuthenticationStore = {
    async consumeTicket() { return null; },
    async validateSessions(ids) {
      calls.push([...ids]);
      return new Map(ids.flatMap((id) => saved.has(id) ? [[id, saved.get(id)!] as const] : []));
    },
    async cleanupExpiredTickets() {}, async readiness() { return true; }, async close() {},
  };
  const monitor = createSessionMonitor(store, { intervalMs: 10_000, ...options, logger });
  t.after(() => monitor.stop());
  const add = (member = identity()) => {
    saved.set(member.sessionId, { ...member });
    const socket = new MemberSocket({ ...member });
    monitor.add(socket);
    return socket;
  };
  return { monitor, store, saved, calls, add };
}

test("session validation remains idle without sockets and deduplicates browser tabs", async (t) => {
  const { monitor, calls, add } = fixture(t);
  await monitor.validateNow();
  assert.deepEqual(calls, []);
  const first = add(identity("shared"));
  const second = add(identity("shared"));
  const third = add(identity("different"));
  await monitor.validateNow();
  assert.deepEqual(calls, [["shared", "different"]]);
  assert(first.connected && second.connected && third.connected);
  first.disconnect();
  assert.equal(first.listenerCount("disconnect"), 0);
  second.disconnect();
  third.disconnect();
  await monitor.validateNow();
  assert.equal(calls.length, 1);
});

test("revocation disconnects all tabs of one session while other sessions stay independent", async (t) => {
  const { monitor, saved, add } = fixture(t);
  const first = add(identity("revoked"));
  const second = add(identity("revoked"));
  const other = add(identity("active"));
  saved.delete("revoked");
  await monitor.validateNow();
  assert.equal(first.connected, false);
  assert.equal(second.connected, false);
  assert.equal(other.connected, true);
  assert.equal(first.listenerCount("disconnect"), 0);
});

for (const reason of ["expired", "revoked", "deleted user", "newly banned"]) {
  test(`${reason} sessions absent from trusted validation are disconnected`, async (t) => {
    const { monitor, saved, add } = fixture(t);
    const socket = add();
    saved.clear();
    await monitor.validateNow();
    assert.equal(socket.connected, false);
  });
}

test("a role change invalidates stale identity rather than silently changing socket permissions", async (t) => {
  const { monitor, saved, add } = fixture(t);
  const socket = add();
  saved.set("session", { ...socket.data, role: "admin" });
  await monitor.validateNow();
  assert.equal(socket.connected, false);
  assert.equal(socket.data.role, "tutor");
});

test("valid session renewal updates expiry while retaining original authenticated identity", async (t) => {
  let now = 1_000;
  const { monitor, saved, add } = fixture(t, { now: () => now });
  const socket = add(identity("session", 2_000));
  const originalAuthenticatedAt = socket.data.authenticatedAt;
  saved.set("session", { ...socket.data, sessionExpiresAt: 4_000, authenticatedAt: originalAuthenticatedAt + 10 });
  await monitor.validateNow();
  assert.equal(socket.data.sessionExpiresAt, 4_000);
  assert.equal(socket.data.authenticatedAt, originalAuthenticatedAt);
  now = 2_500;
  await monitor.validateNow();
  assert.equal(socket.connected, true);
});

test("known session expiry is enforced without waiting for the periodic database interval", { timeout: 2_000 }, async (t) => {
  const { monitor, calls, add } = fixture(t);
  const socket = add(identity("session", Date.now() + 30));
  await once(socket, "disconnect", { signal: AbortSignal.timeout(1_000) });
  assert.equal(socket.connected, false);
  await monitor.validateNow();
  assert.equal(calls.length, 0);
});

test("a pending database validation cannot keep a socket trusted past its verified expiry", { timeout: 2_000 }, async (t) => {
  const { monitor, store, add } = fixture(t);
  const socket = add(identity("session", Date.now() + 30));
  let finish: (value: ReadonlyMap<string, SocketData>) => void = () => {};
  store.validateSessions = () => new Promise((resolve) => { finish = resolve; });
  const disconnected = once(socket, "disconnect", { signal: AbortSignal.timeout(1_000) });
  const validation = monitor.validateNow();
  await disconnected;
  finish(new Map([["session", identity()]]));
  await validation;
  assert.equal(socket.connected, false);
});

test("the first database validation failure disconnects every tracked session", async (t) => {
  const { monitor, store, add } = fixture(t);
  const first = add(identity("one"));
  const second = add(identity("two"));
  store.validateSessions = async () => { throw new Error("private database failure"); };
  await monitor.validateNow();
  assert.equal(first.connected, false);
  assert.equal(second.connected, false);
});

test("validation uses bounded batches and overlapping runs share one promise", async (t) => {
  const { monitor, store, saved, add } = fixture(t);
  for (let index = 0; index < 205; index++) add(identity(`session-${index}`));
  const batches: string[][] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  store.validateSessions = async (ids) => {
    batches.push([...ids]);
    await gate;
    return new Map(ids.map((id) => [id, saved.get(id)!]));
  };
  const first = monitor.validateNow();
  const second = monitor.validateNow();
  assert.equal(first, second);
  assert.equal(batches.length, 1);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(batches.map((batch) => batch.length), [100, 100, 5]);
});

test("stopping monitoring removes listeners, timers and retained connections", async (t) => {
  const { monitor, calls, add } = fixture(t);
  const socket = add();
  assert.equal(socket.listenerCount("disconnect"), 1);
  await monitor.stop();
  assert.equal(socket.listenerCount("disconnect"), 0);
  await monitor.validateNow();
  assert.equal(calls.length, 0);
});

test("ticket cleanup never overlaps and releases its scheduler on shutdown", { timeout: 2_000 }, async (t) => {
  const { store } = fixture(t);
  let calls = 0;
  let started: () => void = () => {};
  const began = new Promise<void>((resolve) => { started = resolve; });
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  store.cleanupExpiredTickets = async (batchSize) => { assert.equal(batchSize, 20); calls++; started(); await gate; };
  const cleanup = createTicketCleanup(store, { intervalMs: 5, batchSize: 20, logger });
  t.after(() => { finish(); return cleanup.stop(); });
  cleanup.start();
  cleanup.start();
  await began;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  const stopped = cleanup.stop();
  finish();
  await stopped;
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(calls, 1);
});

test("cleanup failures are contained and a later scheduled run can recover", { timeout: 2_000 }, async (t) => {
  const { store } = fixture(t);
  let calls = 0;
  let secondRun: () => void = () => {};
  const recovered = new Promise<void>((resolve) => { secondRun = resolve; });
  store.cleanupExpiredTickets = async () => { if (++calls === 1) throw new Error("private failure"); secondRun(); };
  const cleanup = createTicketCleanup(store, { intervalMs: 5, logger });
  t.after(() => cleanup.stop());
  cleanup.start();
  await recovered;
  await cleanup.stop();
  assert.equal(calls, 2);
});
