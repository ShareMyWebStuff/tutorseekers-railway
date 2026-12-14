import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { ExpiryQueue } from "../realtime/src/auth/expiry-queue.js";
import { createSessionMonitor } from "../realtime/src/auth/session-monitor.js";
import type { AuthenticationStore } from "../realtime/src/auth/store.js";
import type { SocketData } from "../shared/realtime/index.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const identity = (sessionId: string, deadline = 50_000): SocketData => ({
  userId: "member", sessionId, role: "tutor", sessionExpiresAt: deadline, authenticatedAt: 1_000,
});

class MemberSocket extends EventEmitter {
  connected = true;
  dataReads = 0;
  private trusted: SocketData;
  constructor(data: SocketData) { super(); this.trusted = data; }
  get data() { this.dataReads++; return this.trusted; }
  set data(value: SocketData) { this.trusted = value; }
  disconnect() { this.connected = false; this.emit("disconnect"); return this; }
}

function fixture(t: TestContext) {
  let now = 1_000;
  const saved = new Map<string, SocketData>();
  const calls: string[][] = [];
  const store: AuthenticationStore = {
    async consumeTicket() { return null; },
    async validateSessions(ids) { calls.push([...ids]); return new Map(ids.filter((id) => saved.has(id)).map((id) => [id, saved.get(id)!])); },
    async cleanupExpiredTickets() {}, async readiness() { return true; }, async close() {},
  };
  const monitor = createSessionMonitor(store, { intervalMs: 100_000, logger, now: () => now });
  t.after(() => monitor.stop());
  const add = (data: SocketData) => {
    saved.set(data.sessionId, { ...data });
    const socket = new MemberSocket({ ...data });
    monitor.add(socket);
    return socket;
  };
  return { monitor, store, saved, calls, add, setNow(value: number) { now = value; } };
}

test("indexed expiry queue preserves order through updates, ties and arbitrary removals", () => {
  const queue = new ExpiryQueue<number>();
  const saved = new Map<number, number>();
  for (let index = 0; index < 600; index++) {
    const deadline = (index * 67) % 113;
    queue.set(index, deadline);
    saved.set(index, deadline);
  }
  for (let index = 0; index < 600; index += 3) {
    queue.set(index, 200 - index);
    saved.set(index, 200 - index);
  }
  for (let index = 0; index < 600; index += 5) {
    assert.equal(queue.delete(index), true);
    assert.equal(queue.delete(index), false);
    saved.delete(index);
  }
  while (saved.size) {
    const next = queue.peek();
    assert(next);
    assert.equal(next.deadline, Math.min(...saved.values()));
    assert.equal(saved.get(next.key), next.deadline);
    queue.delete(next.key);
    saved.delete(next.key);
    assert.equal(queue.size, saved.size);
  }
  assert.equal(queue.peek(), undefined);
  assert.throws(() => queue.set(1, NaN), /finite/);
  assert.throws(() => queue.set(1, Infinity), /finite/);
});

test("indexed expiry updates retain one entry and logarithmic comparison work", () => {
  const queue = new ExpiryQueue<number>();
  const count = 8_000;
  for (let index = 0; index < count; index++) queue.set(index, count - index);
  for (let index = 0; index < count; index++) queue.set(index, index * 3);
  assert.equal(queue.size, count);
  for (let index = count - 1; index >= 0; index--) queue.delete(index);
  assert.equal(queue.size, 0);
  assert(queue.comparisonCount < count * Math.ceil(Math.log2(count)) * 8);
  queue.set(1, 20);
  queue.clear();
  assert.equal(queue.size, 0);
  assert.equal(queue.peek(), undefined);
});

test("registration/removal do not inspect unrelated sockets or replace an unchanged expiry timer", (t) => {
  const { monitor, add } = fixture(t);
  const first = add(identity("first"));
  first.dataReads = 0;
  const others = Array.from({ length: 2_000 }, (_, index) => add(identity(`session-${index}`)));
  assert.equal(first.dataReads, 0);
  assert.equal(monitor.getDiagnostics().expiryTimerSchedules, 1);
  for (const socket of others) socket.disconnect();
  assert.equal(first.dataReads, 0);
  assert.equal(monitor.getDiagnostics().expiryTimerSchedules, 1);
  assert.equal(monitor.getDiagnostics().expiryCount, 1);
  first.disconnect();
  assert.equal(monitor.getDiagnostics().expiryTimerActive, false);
  assert.equal(monitor.getDiagnostics().validationTimerActive, false);
});

test("bulk removal coalesces timer changes and repeated churn leaves no stale entries", (t) => {
  const { monitor, add } = fixture(t);
  for (let cycle = 0; cycle < 25; cycle++) {
    const sockets = Array.from({ length: 200 }, (_, index) => add(identity(`${cycle}-${index}`, 20_000 + index)));
    const before = monitor.getDiagnostics().expiryTimerSchedules;
    monitor.batch(() => { for (const socket of sockets) socket.disconnect(); });
    const diagnostics = monitor.getDiagnostics();
    assert.equal(diagnostics.expiryTimerSchedules, before);
    assert.equal(diagnostics.socketCount, 0);
    assert.equal(diagnostics.expiryCount, 0);
    assert.equal(diagnostics.sessionCount, 0);
    assert.equal(diagnostics.expiryTimerActive, false);
    assert.equal(diagnostics.validationTimerActive, false);
    assert(sockets.every((socket) => socket.listenerCount("disconnect") === 0));
  }
});

test("removing the minimum moves the deadline efficiently and equal deadlines remain valid", (t) => {
  const { monitor, add } = fixture(t);
  const first = add(identity("first", 2_000));
  const tied = add(identity("tied", 2_000));
  const later = add(identity("later", 4_000));
  first.disconnect();
  assert.equal(monitor.getDiagnostics().expiryTimerSchedules, 1);
  tied.disconnect();
  assert.equal(monitor.getDiagnostics().expiryTimerSchedules, 2);
  assert.equal(monitor.isCurrent(later), true);
});

test("renewal moves indexed deadlines without rebuilding timers for every batch", async (t) => {
  const { monitor, saved, add } = fixture(t);
  const sockets = Array.from({ length: 305 }, (_, index) => add(identity(`session-${index}`, 2_000)));
  for (const socket of sockets) saved.set(socket.data.sessionId, { ...socket.data, sessionExpiresAt: 4_000 });
  await monitor.validateNow();
  assert.equal(monitor.getDiagnostics().expiryTimerSchedules, 2);
  assert.equal(monitor.getDiagnostics().expiryCount, sockets.length);
  assert(sockets.every((socket) => socket.data.sessionExpiresAt === 4_000 && monitor.isCurrent(socket)));
});

test("simultaneous expiry removes only expired entries and never queries their sessions", async (t) => {
  const { monitor, calls, add, setNow } = fixture(t);
  const expired = Array.from({ length: 500 }, (_, index) => add(identity(`expired-${index}`, 2_000)));
  const active = add(identity("active", 4_000));
  setNow(2_001);
  assert.equal(monitor.isCurrent(expired[0]), false, "delivery checks fail before the timer executes");
  await monitor.validateNow();
  assert(expired.every((socket) => !socket.connected && socket.listenerCount("disconnect") === 0));
  assert.equal(active.connected, true);
  assert.deepEqual(calls, [["active"]]);
  assert.equal(monitor.getDiagnostics().expiryCount, 1);
  setNow(5_000);
  await monitor.validateNow();
  assert.equal(active.connected, false);
  assert.equal(monitor.getDiagnostics().socketCount, 0);
  assert.equal(monitor.getDiagnostics().expiryTimerActive, false);
});

test("old validation responses cannot revoke a newly connected tab of the same session", async (t) => {
  const { monitor, store, add } = fixture(t);
  const first = add(identity("shared"));
  let release: (value: ReadonlyMap<string, SocketData>) => void = () => undefined;
  store.validateSessions = () => new Promise((resolve) => { release = resolve; });
  const pending = monitor.validateNow();
  const fresh = add({ ...identity("shared"), authenticatedAt: 1_001 });
  release(new Map());
  await pending;
  assert.equal(first.connected, false);
  assert.equal(fresh.connected, true);
  assert.equal(monitor.isCurrent(fresh), true);
  assert.equal(monitor.getDiagnostics().socketCount, 1);
});

test("old validation responses cannot overwrite a removed and re-registered socket", async (t) => {
  const { monitor, store, add } = fixture(t);
  const socket = add(identity("shared"));
  let release: (value: ReadonlyMap<string, SocketData>) => void = () => undefined;
  store.validateSessions = () => new Promise((resolve) => { release = resolve; });
  const pending = monitor.validateNow();
  monitor.remove(socket);
  socket.data = { ...identity("shared", 60_000), role: "admin", authenticatedAt: 1_001 };
  monitor.add(socket);
  release(new Map([["shared", identity("shared", 10_000)]]));
  await pending;
  assert.equal(socket.connected, true);
  assert.equal(socket.data.role, "admin");
  assert.equal(socket.data.sessionExpiresAt, 60_000);
  assert.equal(monitor.isCurrent(socket), true);
  assert.equal(socket.listenerCount("disconnect"), 1);
});

test("mutating trusted identity or extending its deadline cannot preserve monitoring trust", async (t) => {
  const { monitor, add } = fixture(t);
  const mutations: ((data: SocketData) => void)[] = [
    (data) => { data.userId = "other"; },
    (data) => { data.sessionId = "other"; },
    (data) => { data.role = "admin"; },
    (data) => { data.authenticatedAt++; },
    (data) => { data.sessionExpiresAt++; },
  ];
  for (const [index, change] of mutations.entries()) {
    const socket = add(identity(`session-${index}`));
    change(socket.data);
    assert.equal(monitor.isCurrent(socket), false);
    await monitor.validateNow();
    assert.equal(socket.connected, false);
    assert.equal(monitor.getDiagnostics().expiryCount, 0);
    assert.equal(monitor.getDiagnostics().sessionCount, 0);
  }
});

test("database-failure bulk disconnection clears indexes once without replacement timers", async (t) => {
  const { monitor, store, add } = fixture(t);
  const sockets = Array.from({ length: 4_000 }, (_, index) => add(identity(`session-${index}`)));
  const before = monitor.getDiagnostics().expiryTimerSchedules;
  store.validateSessions = async () => { throw new Error("unavailable"); };
  await monitor.validateNow();
  const diagnostics = monitor.getDiagnostics();
  assert.equal(diagnostics.socketCount, 0);
  assert.equal(diagnostics.sessionCount, 0);
  assert.equal(diagnostics.expiryCount, 0);
  assert.equal(diagnostics.expiryTimerSchedules, before);
  assert.equal(diagnostics.validationTimerActive, false);
  assert.equal(diagnostics.expiryTimerActive, false);
  assert(sockets.every((socket) => !socket.connected && socket.listenerCount("disconnect") === 0));
});

test("stopping pending validation cannot restore indexes or schedule more work", async (t) => {
  const { monitor, store, add } = fixture(t);
  const socket = add(identity("shared"));
  let release: (value: ReadonlyMap<string, SocketData>) => void = () => undefined;
  store.validateSessions = () => new Promise((resolve) => { release = resolve; });
  const pending = monitor.validateNow();
  const stopping = monitor.stop();
  release(new Map([["shared", identity("shared", 99_000)]]));
  await Promise.all([pending, stopping]);
  assert.equal(monitor.isCurrent(socket), false);
  assert.equal(monitor.getDiagnostics().socketCount, 0);
  assert.equal(monitor.getDiagnostics().expiryCount, 0);
  assert.equal(monitor.getDiagnostics().expiryTimerActive, false);
  assert.equal(monitor.getDiagnostics().validationTimerActive, false);
  assert.equal(socket.listenerCount("disconnect"), 0);
});
