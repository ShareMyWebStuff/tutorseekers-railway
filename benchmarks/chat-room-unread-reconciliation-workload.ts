import assert from "node:assert/strict";
import { createUnreadSummaryController, type UnreadSummaryClock } from "../src/lib/chat-rooms/client/unread-summary";
import type { RoomUnreadSummary } from "../shared/chat-room-unread";
import { createRoomUnreadInvalidator } from "../realtime/src/notifications/room-unread";

type Timer = ReturnType<UnreadSummaryClock["setTimeout"]>;
const roomIds = ["40000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-000000000003"];
export const flushUnreadWork = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };

/** Drives the production controller, including its real coalescing/deadline
 * timers. A deterministic turn resolves all queued promise continuations. */
export function createUnreadDeterministicClock() {
  let now = 0, nextId = 0;
  const tasks = new Map<number, { at: number; callback(): void }>();
  const clock: UnreadSummaryClock = {
    setTimeout(callback, delay) { const id = ++nextId; tasks.set(id, { at: now + delay, callback }); return id; },
    clearTimeout(id) { tasks.delete(id as number); },
  };
  return { clock, now: () => now, resources: () => tasks.size, async advance(delay: number) {
    const end = now + delay;
    while (true) {
      const entry = [...tasks].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!entry) break;
      tasks.delete(entry[0]); now = entry[1].at; entry[1].callback(); await flushUnreadWork();
    }
    now = end; await flushUnreadWork();
  } };
}

export function createUnreadReconciliationWorkload(options: {
  clock: UnreadSummaryClock; now(): number; responseMs: number; tabs?: number;
}) {
  const counts = roomIds.map(() => 0), required: { version: number; at: number; delivered: (number | undefined)[] }[] = [];
  const metrics = {
    started: 0, completed: 0, cancelled: 0, active: 0, maximumConcurrentPerController: 0,
    maximumPendingPerController: 0, maximumTimersPerController: 0, successfulUpdates: 0,
    otherMembershipChanges: 0, ordinaryInvalidations: 0, hardInvalidations: 0,
  };
  const seen = Array.from({ length: options.tabs ?? 2 }, () => ({ version: -1, active: 0, updates: [] as number[], unavailableSince: undefined as number | undefined, maximumUnavailableMs: 0 }));
  const makeSummary = (): RoomUnreadSummary => ({ total: String(counts.reduce((sum, value) => sum + value, 0)), unreadRooms: String(counts.filter(Boolean).length), rooms: roomIds.map((roomId, index) => ({ roomId, count: String(counts[index]) })) });
  const unsubscribe: (() => void)[] = [];
  const controllers = seen.map((tab, index) => {
    const controller = createUnreadSummaryController({ clock: options.clock, load: async (_rooms, signal) => {
      metrics.started++; metrics.active++; tab.active++;
      metrics.maximumConcurrentPerController = Math.max(metrics.maximumConcurrentPerController, tab.active);
      const result = makeSummary();
      try {
        await new Promise<void>((resolve, reject) => {
          let timer: Timer | undefined;
          const abort = () => { if (timer !== undefined) options.clock.clearTimeout(timer); timer = undefined; signal.removeEventListener("abort", abort); reject(new DOMException("Aborted", "AbortError")); };
          timer = options.clock.setTimeout(() => { timer = undefined; signal.removeEventListener("abort", abort); resolve(); }, options.responseMs);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        });
        metrics.completed++; return result;
      } catch (error) { metrics.cancelled++; throw error; }
      finally { metrics.active--; tab.active--; }
    } });
    unsubscribe.push(controller.subscribe(() => {
      const state = controller.getSnapshot(), now = options.now();
      if (state.total === null) { tab.unavailableSince ??= now; return; }
      if (tab.unavailableSince !== undefined) { tab.maximumUnavailableMs = Math.max(tab.maximumUnavailableMs, now - tab.unavailableSince); tab.unavailableSince = undefined; }
      if (state.status !== "ready") return;
      const version = Number(state.total);
      if (version <= tab.version) return;
      tab.version = version; tab.updates.push(now); metrics.successfulUpdates++;
      for (const entry of required) if (entry.version <= version && entry.delivered[index] === undefined) entry.delivered[index] = now;
    }));
    for (const roomId of roomIds) controller.watch(roomId);
    return controller;
  });
  const sample = () => { for (const controller of controllers) {
    const state = controller.diagnostics();
    metrics.maximumPendingPerController = Math.max(metrics.maximumPendingPerController, Number(state.dirty));
    metrics.maximumTimersPerController = Math.max(metrics.maximumTimersPerController, Number(state.timer));
  } };
  const membershipRouting = createRoomUnreadInvalidator({ connectedUsers: () => ["eligible-viewer"],
    recipients: async () => { assert.fail("An exact membership subject requires no batch targeting query."); },
    emit(userId, reset) { if (userId === "eligible-viewer") controllers.forEach(controller => controller.invalidate(reset)); },
    onError() { assert.fail("Unexpected membership targeting query."); } });
  return {
    controllers, metrics, required, seen,
    start() { seen.forEach(tab => { tab.unavailableSince = options.now(); }); controllers.forEach(controller => controller.start()); sample(); },
    activity(index: number, hardReset = false) {
      counts[index % counts.length]++;
      required.push({ version: counts.reduce((sum, count) => sum + count, 0), at: options.now(), delivered: seen.map(() => undefined) });
      // Other members' admission changes do not alter these viewers' own
      // history/authority. The production routing regression checks that they
      // cannot become account-wide hard resets or hidden-activity hints.
      metrics.otherMembershipChanges++;
      membershipRouting.receive({ version: 1, eventId: roomIds[0], occurredAt: "2026-12-19T00:00:00.000Z", type: "chat.room.membership_changed", roomId: roomIds[index % roomIds.length], userId: "other-member" });
      for (const controller of controllers) controller.invalidate(hardReset);
      if (hardReset) metrics.hardInvalidations++; else metrics.ordinaryInvalidations++;
      sample();
    },
    withdraw() { metrics.hardInvalidations++; controllers.forEach(controller => controller.invalidate(true)); sample(); },
    recover() { controllers.forEach(controller => controller.recover()); sample(); },
    snapshot(cutoff = options.now()) {
      const delivered = required.flatMap(entry => entry.delivered.flatMap(at => at !== undefined && at <= cutoff ? [at - entry.at] : []));
      return { ...metrics, eligibleTabs: seen.length, requiredUpdates: required.length * seen.length,
        requiredUpdatesDuringInput: delivered.length, maximumRequiredUpdateDelayMs: delivered.length ? Math.max(...delivered) : null,
        maximumUnavailableMs: Math.max(...seen.map(tab => Math.max(tab.maximumUnavailableMs, tab.unavailableSince === undefined ? 0 : cutoff - tab.unavailableSince))),
        distinctTabsMakingProgress: seen.filter(tab => tab.updates.some(at => at > (required[0]?.at ?? Infinity) && at <= cutoff)).length,
        totals: controllers.map(controller => controller.getSnapshot().total) };
    },
    async stop() { unsubscribe.forEach(off => off()); controllers.forEach(controller => controller.stop()); await membershipRouting.stop(); await flushUnreadWork(); return {
      activeRequests: metrics.active,
      controllers: controllers.map(controller => controller.diagnostics()),
    }; },
    assertProgress(cutoff: number, delayBoundMs: number, progressGapMs = delayBoundMs) {
      const report = this.snapshot(cutoff);
      assert.equal(report.distinctTabsMakingProgress, seen.length, "Every authenticated tab must progress before continuous input stops.");
      assert.equal(report.maximumConcurrentPerController, 1);
      assert(report.maximumPendingPerController <= 1); assert(report.maximumTimersPerController <= 1);
      assert(report.maximumRequiredUpdateDelayMs !== null && report.maximumRequiredUpdateDelayMs <= delayBoundMs);
      for (const tab of seen) {
        const updates = tab.updates.filter(at => at >= required[0].at && at <= cutoff);
        assert(updates.length > 1, "Progress must continue throughout input.");
        assert(updates[0] - required[0].at <= delayBoundMs);
        assert(cutoff - updates.at(-1)! <= delayBoundMs);
        for (let index = 1; index < updates.length; index++) assert(updates[index] - updates[index - 1] <= progressGapMs);
      }
      return report;
    },
    assertFinal() {
      const total = String(counts.reduce((sum, value) => sum + value, 0));
      for (const controller of controllers) assert.equal(controller.getSnapshot().total, total);
      assert(required.every(entry => entry.delivered.every(at => at !== undefined)), "The final in-flight invalidation must be reconciled.");
    },
  };
}
