import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createTypingManager, type TypingClock, type TypingPermissionState, type TypingSource } from "../realtime/src/messaging/typing-manager.js";
import { isConversationTypingChanged, isConversationTypingInput, typingTiming, type ConversationTypingChanged } from "../shared/realtime/index.js";

class Clock implements TypingClock {
  value = 0;
  next = 0;
  maximumTimers = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.value;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.next; this.timers.set(id, { at: this.value + delay, callback }); this.maximumTimers = Math.max(this.maximumTimers, this.timers.size); return id; };
  clearTimeout = (timer: ReturnType<typeof setTimeout> | number) => { this.timers.delete(timer as number); };
  advance(ms: number) {
    const until = this.value + ms;
    for (;;) {
      const first = [...this.timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) break;
      this.value = first[1].at; this.timers.delete(first[0]); first[1].callback();
    }
    this.value = until;
  }
}
const flush = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
const input = (conversationId: string) => ({ version: 1 as const, conversationId });
function harness(overrides: Partial<Parameters<typeof createTypingManager>[0]> = {}) {
  const clock = new Clock(), sent: { userId: string; payload: ConversationTypingChanged }[] = [];
  const requests: string[][] = [];
  const manager = createTypingManager({ clock, wallNow: () => clock.now(), isHealthy: () => true, emit: (userId, payload) => sent.push({ userId, payload }), lookup: async (...args) => { requests.push(args); return { role: "student", sessionExpiresAt: 60_000, participantUserIds: [args[1], "tutor"] }; }, ...overrides });
  const register = (socketId: string, userId = "student", sessionId = "student-session", extra: Partial<TypingSource> = {}) => manager.register({ socketId, userId, sessionId, role: "student", isCurrent: () => true, ...extra });
  return { manager, clock, sent, requests, register };
}

test("typing contracts reject malformed, oversized and identity-bearing packets without widening the wire payload", () => {
  const id = randomUUID(), valid = input(id);
  assert(isConversationTypingInput(valid));
  for (const value of [null, [], "typing", {}, { ...valid, version: 2 }, { ...valid, conversationId: "not-a-uuid" }, { ...valid, senderUserId: "forged" }, { ...valid, body: "private" }, { ...valid, expiresAt: 1 }, { ...valid, [Symbol("hidden")]: true }, Object.assign(Object.create({ forged: true }), valid)]) assert(!isConversationTypingInput(value));
  const changed = { ...valid, participantId: "existing-app-user", isTyping: true, sequence: "9223372036854775807" };
  assert(isConversationTypingChanged(changed));
  for (const value of [{ ...changed, sequence: 1 }, { ...changed, sequence: "01" }, { ...changed, sequence: "9223372036854775808" }, { ...changed, isTyping: 1 }, { ...changed, participantId: " " }, { ...changed, participantId: "a".repeat(513) }, { ...changed, name: "Private name" }]) assert(!isConversationTypingChanged(value));
  assert.deepEqual(typingTiming, { refreshMs: 3_000, inactivityMs: 4_000, serverExpiryMs: 8_000, clientExpiryMs: 10_000, minAcceptedRefreshMs: 2_000 });
});

test("authorized activity targets only other participant accounts, refreshes with one timer and expires without stop", async () => {
  const h = harness(); h.register("socket"); const id = randomUUID();
  h.manager.start("socket", input(id)); await flush();
  assert.equal(h.requests.length, 1); assert.equal(h.sent.length, 1); assert.equal(h.sent[0].userId, "tutor");
  assert(isConversationTypingChanged(h.sent[0].payload)); assert.equal(h.sent[0].payload.participantId, "student");
  for (let index = 0; index < 100; index++) h.manager.start("socket", input(id));
  await flush(); assert.equal(h.requests.length, 1);
  h.clock.advance(3_000); h.manager.start("socket", input(id)); await flush();
  assert.equal(h.requests.length, 2); assert.equal(h.sent.length, 2); assert(BigInt(h.sent[1].payload.sequence) > BigInt(h.sent[0].payload.sequence));
  h.clock.advance(7_999); assert.equal(h.sent.length, 2); h.clock.advance(1);
  assert.equal(h.sent.at(-1)?.payload.isTyping, false); assert.equal(h.manager.getDiagnostics().activeSources, 0);
  assert.equal(h.manager.getDiagnostics().expiryEntries, 0); assert.equal(h.clock.maximumTimers, 1); h.manager.stop();
});

test("same-session tabs coalesce authorization and aggregate without one source stopping its sibling", async () => {
  let resolve!: (state: TypingPermissionState) => void;
  const h = harness({ lookup: () => new Promise((done) => { resolve = done; }) });
  const first = h.register("one"), second = h.register("two"); const id = randomUUID();
  h.manager.start("one", input(id)); h.manager.start("two", input(id)); await flush();
  assert.equal(h.manager.getDiagnostics().queries, 1);
  resolve({ role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor", "guardian"] }); await flush();
  assert.equal(h.manager.getDiagnostics().participants, 1); assert.equal(h.manager.getDiagnostics().activeSources, 2);
  assert.deepEqual(h.sent.map((item) => item.userId).sort(), ["guardian", "tutor"]);
  first(); assert.equal(h.sent.length, 2); assert.equal(h.manager.getDiagnostics().activeSources, 1);
  h.manager.stopSocket("two", id); assert.equal(h.sent.length, 4); assert(h.sent.slice(2).every((item) => item.payload.isTyping === false));
  second(); assert.equal(h.manager.getDiagnostics().sources, 0); assert.equal(h.manager.getDiagnostics().accounts, 0); h.manager.stop();
});

test("different sessions authorize independently and session cleanup preserves another device contribution", async () => {
  const h = harness(); h.register("one", "student", "first"); h.register("two", "student", "second"); const id = randomUUID();
  h.manager.start("one", input(id)); h.manager.start("two", input(id)); await flush();
  assert.equal(h.requests.length, 2); assert.equal(h.sent.length, 1);
  h.manager.invalidateSession("first"); assert.equal(h.manager.getDiagnostics().activeSources, 1); assert.equal(h.sent.length, 1);
  h.manager.invalidateSession("second"); assert.equal(h.sent.at(-1)?.payload.isTyping, false); h.manager.stop();
});

test("conversation switching and quick stop/retype preserve immediacy while stale stops cannot stop the next conversation", async () => {
  const h = harness(); h.register("socket"); const first = randomUUID(), second = randomUUID();
  h.manager.start("socket", input(first)); await flush(); h.manager.stopSocket("socket", first);
  h.manager.start("socket", input(first)); await flush(); assert.equal(h.requests.length, 2);
  h.manager.start("socket", input(second)); await flush();
  h.manager.stopSocket("socket", first); assert.equal(h.manager.getDiagnostics().activeSources, 1);
  assert.equal(h.sent.at(-1)?.payload.conversationId, second); assert.equal(h.sent.at(-1)?.payload.isTyping, true); h.manager.stop();
});

for (const mode of ["stop", "disconnect", "user", "conversation", "session", "shutdown"] as const) test(`late authorization cannot restore typing after ${mode}`, async () => {
  let resolve!: (state: TypingPermissionState) => void;
  const h = harness({ lookup: () => new Promise((done) => { resolve = done; }) });
  const unregister = h.register("socket"); const id = randomUUID(); h.manager.start("socket", input(id)); await flush();
  if (mode === "stop") h.manager.stopSocket("socket", id);
  else if (mode === "disconnect") unregister();
  else if (mode === "user") h.manager.invalidateUser("tutor");
  else if (mode === "conversation") h.manager.invalidateConversation(id);
  else if (mode === "session") h.manager.invalidateSession("student-session");
  else h.manager.stop();
  resolve({ role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor"] }); await flush();
  assert.equal(h.sent.length, 0); assert.equal(h.manager.getDiagnostics().activeSources, 0); h.manager.stop();
});

test("permission changes clear all affected known audiences and fence unknown pending audiences without restarting activity", async () => {
  const h = harness(); h.register("socket"); const id = randomUUID(); h.manager.start("socket", input(id)); await flush();
  h.manager.invalidateUser("tutor"); assert.equal(h.sent.at(-1)?.payload.isTyping, false);
  h.clock.advance(20_000); await flush(); assert.equal(h.sent.length, 2); assert.equal(h.manager.getDiagnostics().queries, 1); h.manager.stop();
});

test("malformed and excessive starts cannot grow SQL work, and legitimate stops bypass exhausted budgets", async () => {
  const h = harness(); h.register("socket"); const id = randomUUID();
  for (let index = 0; index < 1_000; index++) h.manager.start("socket", { ...input(id), text: "never accepted" });
  await flush(); assert.equal(h.manager.getDiagnostics().queries, 0);
  for (let index = 0; index < 20; index++) { h.manager.start("socket", input(id)); await flush(); h.manager.stopSocket("socket", id); }
  assert.equal(h.manager.getDiagnostics().queries, 12); assert.equal(h.manager.getDiagnostics().activeSources, 0);
  assert.equal(h.sent.at(-1)?.payload.isTyping, false); h.manager.stop();
});

test("queue saturation, ignored-adapter timeout and shutdown retain fixed lookup and memory bounds", async () => {
  const resolvers: ((state: TypingPermissionState | null) => void)[] = [];
  const h = harness({ concurrency: 2, queueMax: 3, lookup: () => new Promise((resolve) => resolvers.push(resolve)) });
  for (let index = 0; index < 7; index++) { h.register(`socket-${index}`, `user-${index}`, `session-${index}`); h.manager.start(`socket-${index}`, input(randomUUID())); }
  await flush(); let state = h.manager.getDiagnostics(); assert.equal(state.activeLookups, 2); assert.equal(state.pending, 3); assert.equal(state.queries, 2);
  h.clock.advance(2_200); assert.equal(h.manager.getDiagnostics().activeSources, 0);
  // A timed-out adapter still occupies its physical slot until it settles.
  h.clock.advance(10_000); assert.equal(h.manager.getDiagnostics().queries, 2);
  h.manager.stop(); for (const resolve of resolvers) resolve(null); await flush(); state = h.manager.getDiagnostics();
  for (const key of ["sources", "accounts", "activeSources", "participants", "pending", "activeLookups", "expiryEntries"] as const) assert.equal(state[key], 0);
  assert.equal(state.timerActive, false); assert.equal(h.sent.length, 0); assert.equal(h.clock.maximumTimers, 1);
});

test("unavailable policy, stale socket ownership and changed session role suppress optional activity", async () => {
  let healthy = true, current = true, state: TypingPermissionState | null = { role: "tutor", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor"] };
  const h = harness({ isHealthy: () => healthy, lookup: async () => state }); h.register("socket", "student", "session", { isCurrent: () => current }); const id = randomUUID();
  h.manager.start("socket", input(id)); await flush(); assert.equal(h.sent.length, 0);
  state = { ...state!, role: "student" }; h.manager.start("socket", input(id)); await flush(); assert.equal(h.sent.length, 1);
  healthy = false; h.clock.advance(3_000); h.manager.start("socket", input(id)); await flush(); assert.equal(h.sent.at(-1)?.payload.isTyping, false);
  const queries = h.manager.getDiagnostics().queries; healthy = true; current = false; h.manager.start("socket", input(id)); await flush(); assert.equal(h.manager.getDiagnostics().queries, queries); h.manager.stop();
});

test("permission lookup failures do not reject promises or interfere with later fresh genuine activity", async () => {
  let failed = true;
  const h = harness({ lookup: async () => { if (failed) throw new Error("Private database text must not be logged"); return { role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor"] }; } });
  h.register("socket"); const id = randomUUID(); h.manager.start("socket", input(id)); await flush(); assert.equal(h.sent.length, 0);
  failed = false; h.manager.start("socket", input(id)); await flush(); assert.equal(h.sent.length, 1); h.manager.stop();
});

test("source ceiling and account-bucket lifetime follow live registrations and release all expiry resources", async () => {
  const h = harness({ maxSources: 2 }); const first = h.register("one"), second = h.register("two"), denied = h.register("three");
  h.manager.start("three", input(randomUUID())); await flush(); assert.equal(h.manager.getDiagnostics().queries, 0);
  h.manager.start("one", input(randomUUID())); await flush(); first(); second(); denied();
  const state = h.manager.getDiagnostics(); assert.equal(state.sources, 0); assert.equal(state.accounts, 0); assert.equal(state.expiryEntries, 0); assert.equal(state.timerActive, false); h.manager.stop();
});

test("an account burst budget bounds random-conversation probes across sockets independently of ordinary sends", async () => {
  const h = harness(); const disposers: (() => void)[] = [];
  for (let socket = 0; socket < 4; socket++) {
    disposers.push(h.register(`socket-${socket}`, "same-account", `session-${socket}`));
    for (let event = 0; event < 12; event++) {
      h.manager.start(`socket-${socket}`, input(randomUUID())); await flush(); h.manager.stopSocket(`socket-${socket}`);
    }
  }
  assert.equal(h.manager.getDiagnostics().queries, 30); assert.equal(h.manager.getDiagnostics().activeSources, 0);
  h.clock.advance(1_000); h.manager.start("socket-3", input(randomUUID())); await flush(); assert.equal(h.manager.getDiagnostics().queries, 31);
  for (const dispose of disposers) dispose(); assert.equal(h.manager.getDiagnostics().accounts, 0); h.manager.stop();
});

test("fresh authorization replaces a changed audience even when its permission notification was lost", async () => {
  let guardian = "previous-guardian";
  const h = harness({ lookup: async () => ({ role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor", guardian] }) });
  h.register("socket"); const id = randomUUID(); h.manager.start("socket", input(id)); await flush();
  const previous = h.sent.length; guardian = "current-guardian"; h.clock.advance(3_000); h.manager.start("socket", input(id)); await flush();
  const changed = h.sent.slice(previous);
  assert.deepEqual(changed.filter((item) => item.userId === "previous-guardian").map((item) => item.payload.isTyping), [false]);
  assert.deepEqual(changed.filter((item) => item.userId === "current-guardian").map((item) => item.payload.isTyping), [true]);
  assert.deepEqual(changed.filter((item) => item.userId === "tutor").map((item) => item.payload.isTyping), [true]);
  assert(BigInt(changed[1].payload.sequence) > BigInt(changed[0].payload.sequence));
  h.manager.invalidateUser("previous-guardian"); assert.equal(h.manager.getDiagnostics().activeSources, 1);
  h.manager.invalidateUser("current-guardian"); assert.equal(h.manager.getDiagnostics().activeSources, 0); h.manager.stop();
});

test("an older concurrent lookup cannot reintroduce an audience replaced by a newer authoritative result", async () => {
  let resolve!: (state: TypingPermissionState) => void;
  const h = harness({ lookup: async (_conversation, _user, session) => session === "old-session" ? new Promise((done) => { resolve = done; }) : { role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor", "current-guardian"] } });
  h.register("old", "student", "old-session"); h.register("new", "student", "new-session"); const id = randomUUID();
  h.manager.start("old", input(id)); await flush(); h.manager.start("new", input(id)); await flush();
  resolve({ role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor", "previous-guardian"] }); await flush();
  assert.equal(h.manager.getDiagnostics().activeSources, 1); assert(h.sent.every((item) => item.userId !== "previous-guardian")); h.manager.stop();
});

test("reverse-order successful same-audience session checks preserve both sources and independent session cleanup", async () => {
  let resolve!: (state: TypingPermissionState) => void;
  const h = harness({ lookup: async (_conversation, _user, session) => session === "first-session" ? new Promise((done) => { resolve = done; }) : { role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor"] } });
  h.register("first", "student", "first-session"); h.register("second", "student", "second-session"); const id = randomUUID();
  h.manager.start("first", input(id)); await flush(); h.manager.start("second", input(id)); await flush();
  resolve({ role: "student", sessionExpiresAt: 60_000, participantUserIds: ["student", "tutor"] }); await flush();
  assert.equal(h.manager.getDiagnostics().activeSources, 2);
  h.manager.invalidateSession("second-session"); assert.equal(h.manager.getDiagnostics().activeSources, 1); assert.equal(h.sent.length, 1);
  h.manager.invalidateSession("first-session"); assert.equal(h.manager.getDiagnostics().activeSources, 0); assert.equal(h.sent.at(-1)?.payload.isTyping, false); h.manager.stop();
});
