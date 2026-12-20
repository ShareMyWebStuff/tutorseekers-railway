import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import { createRoomModerationDeliveryTracker } from "../realtime/src/notifications/room-moderation-delivery";
import type { RoomModerationTarget } from "../realtime/src/notifications/room-moderation-store";
import type { RoomPermissionState } from "../realtime/src/notifications/room-store";
import { roomRealtimeTiming, type RoomSubscriptionAcknowledgement } from "../shared/realtime";

test("delivery receipts bind actual weak views, semantic epochs and monotone message revisions", () => {
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!, view = {}, otherView = {}; let sent = 0;
  const send = () => { sent++; return true; };
  assert(job.context("2").publish(view, 0, send));
  assert(!job.context("2").publish(view, 0, send));
  assert(!job.context("1").publish(view, 0, send));
  assert(job.context("3").publish(view, 0, send));
  assert(job.context("3").publish(view, 1, send));
  assert(!job.context("4").publish(view, 0, send));
  assert(job.context("3").publish(otherView, 0, send));
  assert.equal(sent, 4); assert.equal(tracker.diagnostics().cells, 2);
  const held = job.context("4"); job.retire();
  assert(!held.publish(view, 1, send)); assert.equal(sent, 4);
  assert.equal(tracker.diagnostics().jobs, 0); assert.equal(tracker.diagnostics().cells, 0);
});

test("false or throwing routes spend no coverage and can later deliver the same revision", () => {
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!, view = {}, delivery = job.context("1");
  assert(!delivery.publish(view, 0, () => false));
  assert(!delivery.publish(view, 0, () => { throw new Error("Transport failed."); }));
  assert.equal(tracker.diagnostics().cells, 0);
  assert(delivery.publish(view, 0, () => true)); assert.equal(tracker.diagnostics().cells, 1);
  tracker.clear(); assert.equal(tracker.diagnostics().cells, 0); assert.equal(tracker.diagnostics().jobs, 0);
});

test("revision and security guards fence routing before send and receipts after reentrant signals", () => {
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!, view = {}; let current = true, sends = 0;
  const delivery = job.context("1", () => current);
  assert(!delivery.publish(view, 0, () => { sends++; current = false; return true; }));
  assert.equal(sends, 1); assert.equal(tracker.diagnostics().cells, 0);
  assert(!delivery.publish(view, 0, () => { sends++; return true; })); assert.equal(sends, 1);
  assert(job.context("2").publish(view, 0, () => true));
  const held = job.context("3"); tracker.clear();
  assert(!held.publish(view, 0, () => { sends++; return true; })); assert.equal(sends, 1);
});

test("reentrant newer receipts never downgrade revision or double charge a weak view", () => {
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!, view = {}; let sends = 0;
  assert(job.context("1").publish(view, 0, () => {
    sends++; assert(job.context("2").publish(view, 0, () => { sends++; return true; })); return true;
  }));
  assert(!job.context("2").publish(view, 0, () => { sends++; return true; }));
  assert.equal(sends, 2); assert.equal(tracker.diagnostics().cells, 1); tracker.clear();
});

test("global cells recover once before over-cap callbacks without relying on garbage collection", () => {
  let recoveries = 0, sends = 0;
  const tracker = createRoomModerationDeliveryTracker({ capacity: 1, onOverflow() { recoveries++; } });
  const delivery = tracker.createJob()!.context("1");
  for (let i = 0; i < 128; i++) assert(delivery.publish({}, 0, () => { sends++; return true; }));
  assert.equal(tracker.diagnostics().cells, 128);
  assert(!delivery.publish({}, 0, () => { sends++; return true; }));
  assert.equal(sends, 128); assert.equal(recoveries, 1);
  assert.equal(tracker.diagnostics().cells, 0); assert.equal(tracker.diagnostics().jobs, 0);
  assert(!delivery.publish({}, 0, () => true)); assert.equal(tracker.createJob(), null); assert.equal(recoveries, 1);
  tracker.clear(); assert(tracker.createJob()); tracker.clear();
  assert.equal(tracker.diagnostics().cells, 0); assert.equal(tracker.diagnostics().jobs, 0);
  assert.equal(tracker.diagnostics().maxCells, 128);
});

test("opaque jobs have a global bound and clear releases all accounting", () => {
  let recoveries = 0;
  const tracker = createRoomModerationDeliveryTracker({ capacity: 1, onOverflow() { recoveries++; } });
  for (let i = 0; i < 33; i++) assert(tracker.createJob());
  assert.equal(tracker.createJob(), null); assert.equal(recoveries, 1);
  assert.equal(tracker.diagnostics().maxJobs, 33); assert.equal(tracker.diagnostics().jobs, 0);
  tracker.clear(); assert(tracker.createJob()); tracker.clear(); assert.equal(tracker.diagnostics().jobs, 0);
});

for (const action of ["clear", "retire"] as const) test(`nested ${action} during send never resurrects receipt cells`, () => {
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!;
  assert(!job.context("1").publish({}, 0, () => { if (action === "clear") tracker.clear(); else job.retire(); return true; }));
  assert.equal(tracker.diagnostics().cells, 0); assert.equal(tracker.diagnostics().jobs, 0);
});

function routing(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let healthy = true, failed = false, now = 1000;
  const permission: { -readonly [K in keyof RoomPermissionState]: RoomPermissionState[K] } = {
    role: "tutor", fence: "admission", sessionExpiresAt: 100000, expiresAt: null,
    visibilityKey: "unblocked", visibleSequence: "1", canSend: true, relatedUserIds: [],
  };
  const events: { socketId: string; payload: unknown }[] = [];
  const manager = createRoomSubscriptionManager({ now: () => now, lookup: async () => ({ ...permission }), isHealthy: () => healthy,
    async join() {}, async leave() {}, emit(socketId, event, payload) {
      if (event !== "chat:room-message-moderated") return;
      if (failed) throw new Error("Transport failed."); events.push({ socketId, payload });
    } });
  const tracker = createRoomModerationDeliveryTracker({ onOverflow() { assert.fail("Unexpected capacity recovery."); } });
  const job = tracker.createJob()!;
  const target: RoomModerationTarget = { userId: "account", role: "tutor", sessionIds: ["session"], roomId: randomUUID(), messageId: randomUUID(), revision: "1", removed: true, own: false, fence: "admission", expiresAt: 10000, ownerUserId: null };
  const register = (socketId: string, sessionId = "session", isCurrent = () => true) => manager.register({ socketId, userId: "account", sessionId, role: "tutor", isCurrent });
  const subscribe = async (socketId: string, subscriptionId = randomUUID()) => {
    const answer = new Promise<RoomSubscriptionAcknowledgement>(resolve => manager.subscribe(socketId, { roomId: target.roomId, subscriptionId }, resolve));
    t.mock.timers.tick(roomRealtimeTiming.coalesceMs); assert.equal((await answer).ok, true); return subscriptionId;
  };
  t.after(async () => { await manager.stop(); tracker.clear(); assert.equal(tracker.diagnostics().cells, 0); assert.equal(tracker.diagnostics().jobs, 0); });
  return { manager, tracker, job, target, events, permission, register, subscribe,
    healthy(value: boolean) { healthy = value; }, failed(value: boolean) { failed = value; }, now(value: number) { now = value; } };
}

test("actual routing covers replacement subscriptions, new sockets and independent sessions once each", async t => {
  const f = routing(t), delivery = f.job.context("1"); f.register("first"); const subscription = await f.subscribe("first");
  f.manager.moderated(f.target, delivery); f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 1);
  await f.subscribe("first", subscription); f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 1);
  await f.subscribe("first"); f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 2);
  f.register("second"); await f.subscribe("second"); f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 3);
  f.register("device", "another-session"); await f.subscribe("device");
  f.manager.moderated({ ...f.target, sessionIds: ["session", "another-session"] }, delivery);
  assert.equal(f.events.length, 4); assert.deepEqual(f.events.map(event => event.socketId), ["first", "first", "second", "device"]);
});

test("routing zero current views or failed transport cannot suppress a later valid route", async t => {
  const f = routing(t), delivery = f.job.context("1"); f.manager.moderated(f.target, delivery); assert.equal(f.tracker.diagnostics().cells, 0);
  f.register("socket"); await f.subscribe("socket"); f.failed(true); f.manager.moderated(f.target, delivery);
  assert.equal(f.tracker.diagnostics().cells, 0); f.failed(false); f.manager.moderated(f.target, delivery);
  assert.equal(f.events.length, 1); assert.equal(f.tracker.diagnostics().cells, 1);
});

test("current role, admission, session, expiry and health gates precede actual delivery receipts", async t => {
  const f = routing(t), delivery = f.job.context("1"); let current = true;
  f.register("socket", "session", () => current); await f.subscribe("socket");
  for (const target of [{ ...f.target, role: "student" as const }, { ...f.target, fence: "old-admission" }, { ...f.target, expiresAt: 999 }, { ...f.target, sessionIds: ["other-session"] }]) f.manager.moderated(target, delivery);
  f.healthy(false); f.manager.moderated(f.target, delivery); f.healthy(true);
  current = false; f.manager.moderated(f.target, delivery); current = true;
  assert.equal(f.events.length, 0); assert.equal(f.tracker.diagnostics().cells, 0);
  f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 1);
});

test("new semantic admission receives its hint while ordinary lease renewal does not duplicate", async t => {
  const f = routing(t), delivery = f.job.context("1"); f.register("socket"); const subscription = await f.subscribe("socket");
  f.manager.moderated(f.target, delivery); f.permission.sessionExpiresAt += 10000;
  await f.subscribe("socket", subscription); f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 1);
  f.manager.invalidateMembership(f.target.roomId, "account"); t.mock.timers.tick(roomRealtimeTiming.coalesceMs);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  f.manager.moderated(f.target, delivery); assert.equal(f.events.length, 2);
  f.manager.moderated({ ...f.target, revision: "2", removed: false }, f.job.context("2")); assert.equal(f.events.length, 3);
});
