import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createTypingActivity, createTypingParticipants, typingWording } from "../src/lib/messaging/client/typing-state.js";
import { clientFixture, ManualClock } from "./realtime-client-helpers.js";

const conversationId = randomUUID();
const participants = [{ userId: "alex", name: "Alex Morgan", isCurrentUser: false }, { userId: "sarah", name: "Sarah Ellis", isCurrentUser: false }, { userId: "me", name: "Current Account", isCurrentUser: true }];
const event = (participantId = "alex", sequence = "1", isTyping = true) => ({ version: 1, conversationId, participantId, sequence, isTyping });
function outgoing() {
  const clock = new ManualClock();
  const sent: { active: boolean; at: number }[] = [];
  let connected = true;
  const activity = createTypingActivity((active) => { if (!connected) return false; sent.push({ active, at: clock.now() }); return true; }, clock);
  activity.setEnabled(true);
  return { activity, clock, sent, disconnect: () => { connected = false; activity.setEnabled(false); }, reconnect: () => { connected = true; activity.setEnabled(true); } };
}

test("genuine input starts immediately; thousands of further inputs coalesce until the three-second threshold", async () => {
  const f = outgoing();
  f.activity.input(true);
  for (let count = 0; count < 1_000; count++) f.activity.input(true);
  assert.deepEqual(f.sent.map((entry) => entry.active), [true]);
  assert.equal(f.clock.timerCount, 1);
  await f.clock.advance(2_999); f.activity.input(true);
  assert.equal(f.sent.length, 1);
  await f.clock.advance(1); f.activity.input(true);
  assert.deepEqual(f.sent.map((entry) => entry.active), [true, true]);
  await f.clock.advance(4_000);
  assert.deepEqual(f.sent.map((entry) => entry.active), [true, true, false]);
  assert.equal(f.clock.timerCount, 0);
});

test("waiting alone never publishes a refresh and inactivity stops at four seconds", async () => {
  const f = outgoing(); f.activity.input(true);
  await f.clock.advance(3_999); assert.equal(f.sent.length, 1);
  await f.clock.advance(1); assert.equal(f.sent.at(-1)?.active, false);
  await f.clock.advance(60_000); assert.equal(f.sent.length, 2); assert.equal(f.clock.timerCount, 0);
});

test("whitespace-empty input does not start; clearing an active composer stops immediately once", () => {
  const f = outgoing(); f.activity.input(false); assert.equal(f.sent.length, 0);
  f.activity.input(true); f.activity.input(false); f.activity.input(false);
  assert.deepEqual(f.sent.map((entry) => entry.active), [true, false]);
  assert.equal(f.clock.timerCount, 0);
});

for (const reason of ["submit", "failed-submit", "scope-change", "hidden", "permission-loss", "unmount"] as const) {
  test(`${reason} stops activity without a delayed restart; new authorised input alone can resume`, async () => {
    const f = outgoing(); f.activity.input(true);
    if (reason === "submit" || reason === "failed-submit") f.activity.stop();
    else f.activity.setEnabled(false);
    f.activity.setEnabled(true);
    await f.clock.advance(60_000);
    assert.deepEqual(f.sent.map((entry) => entry.active), [true, false]);
    f.activity.input(true); assert.equal(f.sent.length, 3);
    f.activity.dispose(); assert.equal(f.clock.timerCount, 0);
  });
}

test("offline input has no queue, and reconnect does not republish a preserved draft", async () => {
  const f = outgoing(); f.activity.input(true); f.disconnect();
  for (let count = 0; count < 100; count++) f.activity.input(true);
  await f.clock.advance(20_000); f.reconnect(); await f.clock.advance(20_000);
  assert.equal(f.sent.length, 1);
  f.activity.input(true); assert.equal(f.sent.length, 2);
});

test("receiver resolves only selected, known non-self participants and ignores malformed private payloads", () => {
  const receiver = createTypingParticipants(conversationId, new ManualClock()); receiver.configure(participants, true);
  for (const payload of [null, event("me"), event("unknown"), { ...event(), conversationId: randomUUID() }, { ...event(), body: "private draft" }, { ...event(), sequence: "01" }, { ...event(), sequence: "9223372036854775808" }]) receiver.receive(payload);
  assert.equal(receiver.getSnapshot(), "");
  receiver.receive(event()); assert.equal(receiver.getSnapshot(), "Alex Morgan is typing");
});

test("refreshes and duplicates never repeat an announcement; a fresh refresh extends the ten-second fallback expiry", async () => {
  const clock = new ManualClock(); const receiver = createTypingParticipants(conversationId, clock); receiver.configure(participants, true);
  const changes: string[] = []; receiver.subscribe(() => changes.push(receiver.getSnapshot()));
  receiver.receive(event());
  await clock.advance(3_000); receiver.receive(event("alex", "2")); receiver.receive(event("alex", "2"));
  assert.deepEqual(changes, ["Alex Morgan is typing"]); assert.equal(clock.timerCount, 1);
  await clock.advance(9_999); assert.equal(receiver.getSnapshot(), "Alex Morgan is typing");
  await clock.advance(1); assert.equal(receiver.getSnapshot(), "");
  assert.deepEqual(changes, ["Alex Morgan is typing", ""]); assert.equal(clock.timerCount, 0);
});

test("duplicate starts do not prolong the original receiver expiry", async () => {
  const clock = new ManualClock(); const receiver = createTypingParticipants(conversationId, clock); receiver.configure(participants, true);
  receiver.receive(event()); await clock.advance(9_000); receiver.receive(event());
  await clock.advance(1_000); assert.equal(receiver.getSnapshot(), "");
});

test("a late start cannot undo a newer stop, including sequences above Number.MAX_SAFE_INTEGER", () => {
  const receiver = createTypingParticipants(conversationId, new ManualClock()); receiver.configure(participants, true);
  receiver.receive(event("alex", "9007199254740993")); receiver.receive(event("alex", "9007199254740995", false));
  receiver.receive(event("alex", "9007199254740994")); receiver.receive(event("alex", "9007199254740995"));
  assert.equal(receiver.getSnapshot(), "");
  receiver.receive(event("alex", "9007199254740996")); assert.equal(receiver.getSnapshot(), "Alex Morgan is typing");
});

test("supervised participant aggregation removes only the stopped participant and preserves deterministic authorised wording", () => {
  const receiver = createTypingParticipants(conversationId, new ManualClock()); receiver.configure(participants, true);
  receiver.receive(event("sarah", "2")); receiver.receive(event("alex", "3"));
  assert.equal(receiver.getSnapshot(), "Alex Morgan and Sarah Ellis are typing");
  receiver.receive(event("alex", "4", false)); assert.equal(receiver.getSnapshot(), "Sarah Ellis is typing");
  assert.equal(typingWording(["Alex", "Sarah", "Jamie"]), "Alex and 2 others are typing");
});

test("access suspension immediately erases names, rejects held events, and disposal releases the sole timer", () => {
  const clock = new ManualClock(); const receiver = createTypingParticipants(conversationId, clock); receiver.configure(participants, true);
  receiver.receive(event()); receiver.configure(participants, false); receiver.receive(event("sarah", "5"));
  assert.equal(receiver.getSnapshot(), ""); assert.equal(clock.timerCount, 0);
  receiver.configure(participants, true); assert.equal(receiver.getSnapshot(), "");
  receiver.receive(event("sarah", "6")); receiver.configure([participants[0]], true);
  assert.equal(receiver.getSnapshot(), ""); receiver.dispose(); assert.equal(clock.timerCount, 0);
});

test("disconnect resets process-local ordering without resurrecting activity", () => {
  const receiver = createTypingParticipants(conversationId, new ManualClock()); receiver.configure(participants, true);
  receiver.receive(event("alex", "9000")); receiver.clear(true); assert.equal(receiver.getSnapshot(), "");
  receiver.receive(event("alex", "1")); assert.equal(receiver.getSnapshot(), "Alex Morgan is typing");
  receiver.dispose();
});

test("the default receiver and publisher clocks preserve expiry and refresh when the wall clock moves backwards", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let monotonic = 0;
  let wall = 100_000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => monotonic);
  const receiver = createTypingParticipants(conversationId); receiver.configure(participants, true); receiver.receive(event());
  const sent: boolean[] = [];
  const activity = createTypingActivity((active) => { sent.push(active); return true; }); activity.setEnabled(true); activity.input(true);
  wall = 1_000; monotonic = 3_000; t.mock.timers.tick(3_000); activity.input(true);
  assert.deepEqual(sent, [true, true]);
  monotonic = 7_000; t.mock.timers.tick(4_000); assert.deepEqual(sent, [true, true, false]);
  monotonic = 10_000; t.mock.timers.tick(3_000); assert.equal(receiver.getSnapshot(), "");
  receiver.dispose(); activity.dispose();
});

test("the existing authenticated controller exposes only guarded current-port typing publication", async (t) => {
  const fixture = clientFixture(t); const socket = await fixture.connect();
  const sent: [string, boolean][] = [];
  Object.assign(socket, { publishTyping: (id: string, active: boolean) => { sent.push([id, active]); return true; } });
  assert.equal(fixture.controller.publishTyping?.(conversationId, true), true);
  assert.equal(fixture.controller.publishTyping?.("unrelated-invalid-id", true), false);
  fixture.controller.suspendForSignOut();
  assert.equal(fixture.controller.publishTyping?.(conversationId, true), false);
  assert.deepEqual(sent, [[conversationId, true]]);
});

test("connection loss and account transition never replay a previous typing publication", async (t) => {
  const fixture = clientFixture(t); const socket = await fixture.connect(); let attempts = 0;
  Object.assign(socket, { publishTyping: () => { attempts++; return true; } });
  fixture.controller.publishTyping?.(conversationId, true);
  socket.serverDisconnect(); assert.equal(fixture.controller.publishTyping?.(conversationId, true), false);
  fixture.authenticate({ userId: "different-account", sessionId: "different-session" });
  await fixture.clock.advance(1_000); assert.equal(attempts, 1);
  assert.equal(fixture.controller.publishTyping?.(conversationId, false), false);
});
