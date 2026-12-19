import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import type { DatabaseRealtimeEvent } from "../../../shared/realtime/database-event-types";
import type { RoomModerationBatch, RoomModerationTarget, RoomModerationTargets } from "./room-moderation-store";
import { createRoomModerationDeliveryTracker, type RoomModerationDeliveryContext, type RoomModerationDeliveryJob } from "./room-moderation-delivery";

/** Finite running passes, one bounded coalesced follow-up, and per-target
 * security fences. Ordinary case churn cannot restart safe content work. */
export function createRoomModerationPublisher(options: {
  connectedUsers(): readonly string[]; sessionIds(): readonly string[];
  targets(batch: RoomModerationBatch, users: readonly string[], sessions: readonly string[]): Promise<RoomModerationTargets>;
  emit(target: RoomModerationTarget, delivery: RoomModerationDeliveryContext): void; investigator(userId: string, reset: boolean, sessionIds: readonly string[]): void;
  recover(): void; onError(): void; isHealthy?(): boolean; delayMs?: number; now?: () => number; capacity?: number;
}) {
  const messages = new Set<string>(), cases = new Map<string, boolean>(), rooms = new Set<string>(), changedUsers = new Set<string>(), withdrawnUsers = new Set<string>(), capacity = options.capacity ?? 512, now = options.now ?? Date.now;
  type MessageJob = { floor: bigint; notified: bigint; delivery: RoomModerationDeliveryJob };
  const jobs = new Map<string, MessageJob>();
  type Fence = { all: boolean; users: Set<string>; sessions: Set<string>; rooms: Set<string>; memberships: Set<string>; messages: Set<string>; cases: Set<string>; investigators: Set<string> };
  let fence: Fence | undefined, timer: ReturnType<typeof setTimeout> | undefined, active: Promise<void> | undefined, stopped = false;
  const counts = { received: 0, passes: 0, completed: 0, emitted: 0, queueHints: 0, failures: 0, overflows: 0, maximumPending: 0, maximumSynchronousMs: 0 };
  const pending = () => messages.size + cases.size + rooms.size + changedUsers.size + withdrawnUsers.size;
  const mark = (kind: Exclude<keyof Fence, "all">, key: string) => {
    if (!fence || fence.all || fence[kind].has(key)) return;
    if (fence.users.size + fence.sessions.size + fence.rooms.size + fence.memberships.size + fence.messages.size + fence.cases.size + fence.investigators.size >= capacity) {
      counts.overflows++;
      recover();
    }
    else fence[kind].add(key);
  };
  const clear = () => { messages.clear(); cases.clear(); rooms.clear(); changedUsers.clear(); withdrawnUsers.clear(); jobs.clear(); deliveryTracker.clear(); };
  const recover = (invalidate = true) => { if (stopped) return; if (fence) fence.all = true; clear(); if (invalidate) options.recover(); };
  const deliveryTracker = createRoomModerationDeliveryTracker({ capacity, onOverflow() { counts.overflows++; recover(); } });
  const schedule = () => {
    if (stopped || timer || active || !pending()) return;
    timer = setTimeout(() => { timer = undefined; active = run().finally(() => { active = undefined; schedule(); }); }, options.delayMs ?? 30); timer.unref?.();
  };
  async function run() {
    const captured: Fence = { all: false, users: new Set(), sessions: new Set(), rooms: new Set(), memberships: new Set(), messages: new Set(), cases: new Set(), investigators: new Set() }; fence = captured;
    const selected = [...messages].slice(0, 32); for (const id of selected) messages.delete(id);
    const selectedJobs = new Map(selected.flatMap(id => { const job = jobs.get(id); return job ? [[id, job] as const] : []; }));
    const selectedCases = [...cases], selectedRooms = [...rooms], selectedUsers = [...changedUsers], selectedWithdrawals = [...withdrawnUsers]; cases.clear(); rooms.clear(); changedUsers.clear(); withdrawnUsers.clear();
    const batch: RoomModerationBatch = { messages: selected, cases: selectedCases.map(([id]) => id), withdrawals: selectedCases.filter(([, withdraw]) => withdraw).map(([id]) => id), rooms: selectedRooms, users: selectedUsers, withdrawnUsers: selectedWithdrawals };
    const contentBatch: RoomModerationBatch = { messages: selected, cases: [], withdrawals: [], rooms: [], users: [], withdrawnUsers: [] };
    const metadataBatch: RoomModerationBatch = { ...batch, messages: [] };
    const users = options.connectedUsers(), sessions = options.sessionIds(); counts.passes++;
    try {
      // Finish every bounded content slice before looking up investigator
      // metadata. Both statements retain current authority, but an expensive
      // investigation history must not hold safe message withdrawals behind it.
      if (selected.length) for (let offset = 0; offset < users.length && !stopped; offset += 1000) {
        if (captured.all || options.isHealthy?.() === false) return;
        const targets = await options.targets(contentBatch, users.slice(offset, offset + 1000), sessions);
        let start = performance.now();
        for (let i = 0; i < targets.messages.length; i++) {
          if (captured.all || stopped || options.isHealthy?.() === false) return;
          const target = targets.messages[i];
          const job = selectedJobs.get(target.messageId);
          if (!job || jobs.get(target.messageId) !== job) continue;
          const revision = BigInt(target.revision);
          // SQL may already cover a signal received during this query or an
          // earlier viewer slice. Only an actually older revision is obsolete.
          if (revision > job.floor) job.floor = revision;
          const current = () => !stopped && !captured.all && options.isHealthy?.() !== false && jobs.get(target.messageId) === job && revision >= job.floor
            && !captured.users.has(target.userId) && (!target.ownerUserId || !captured.users.has(target.ownerUserId))
            && !captured.rooms.has(target.roomId) && !captured.memberships.has(JSON.stringify([target.userId, target.roomId])) && target.expiresAt > now();
          if (current()) {
            const sessionIds = target.sessionIds.filter(id => !captured.sessions.has(id));
            if (sessionIds.length) { options.emit(sessionIds.length === target.sessionIds.length ? target : { ...target, sessionIds }, job.delivery.context(target.revision, current)); counts.emitted++; }
          }
          if (i % 50 === 49 || performance.now() - start >= 8) { counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - start); await setImmediate(); start = performance.now(); }
        }
        counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - start);
      }
      if (batch.cases.length || batch.rooms.length || batch.users.length || batch.withdrawnUsers?.length) for (let offset = 0; offset < users.length && !stopped; offset += 1000) {
        if (captured.all || options.isHealthy?.() === false) return;
        const targets = await options.targets(metadataBatch, users.slice(offset, offset + 1000), sessions);
        let start = performance.now();
        for (let i = 0; i < targets.investigators.length; i++) {
          if (captured.all || stopped || options.isHealthy?.() === false) return;
          const target = targets.investigators[i];
          if (!captured.users.has(target.userId) && !captured.investigators.has(target.userId) && !target.ownerUserIds.some(id => captured.users.has(id))
            && !target.authorUserIds.some(id => captured.users.has(id)) && !target.authorMemberships.some(key => captured.memberships.has(key))
            && !target.roomIds.some(id => captured.rooms.has(id) || captured.memberships.has(JSON.stringify([target.userId, id])))
            && !target.caseIds.some(id => captured.cases.has(id)) && target.expiresAt > now()) {
            const sessionIds = target.sessionIds.filter(id => !captured.sessions.has(id));
            if (sessionIds.length) { options.investigator(target.userId, target.reset, sessionIds); counts.queueHints++; }
          }
          if (i % 50 === 49 || performance.now() - start >= 8) { counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - start); await setImmediate(); start = performance.now(); }
        }
        counts.maximumSynchronousMs = Math.max(counts.maximumSynchronousMs, performance.now() - start);
      }
      counts.completed++;
    } catch { counts.failures++; options.onError(); recover(); }
    finally {
      // SQL-ahead coverage survives until its matching PG notification, so a
      // late confirmation can serve new views without repeating old hints.
      for (const [id, job] of selectedJobs) if (!messages.has(id) && jobs.get(id) === job && job.notified >= job.floor) { jobs.delete(id); job.delivery.retire(); }
      if (fence === captured) fence = undefined;
    }
  }
  return {
    receive(event: DatabaseRealtimeEvent) {
      if (stopped) return; counts.received++;
      if (event.type === "chat.room.message_moderated") {
        mark("messages", event.messageId);
        let job = jobs.get(event.messageId);
        const revision = BigInt(event.revision);
        if (!job) {
          const delivery = deliveryTracker.createJob(); if (!delivery) return;
          job = { floor: revision, notified: revision, delivery }; jobs.set(event.messageId, job);
        } else {
          if (revision > job.floor) job.floor = revision;
          if (revision > job.notified) job.notified = revision;
        }
        messages.add(event.messageId);
      }
      else if (event.type === "chat.moderation.case_changed") {
        if (event.protected && !event.wasProtected) mark("cases", event.caseId);
        cases.set(event.caseId, (cases.get(event.caseId) ?? false) || !event.wasProtected);
      }
      else if (event.type === "chat.moderation.investigator_withdrawn") { mark("investigators", event.userId); withdrawnUsers.add(event.userId); }
      else if (event.type === "chat.room.access_changed") { mark("rooms", event.roomId); rooms.add(event.roomId); }
      else if (event.type === "chat.room.membership_changed") { mark("memberships", JSON.stringify([event.userId, event.roomId])); changedUsers.add(event.userId); }
      else if (event.type === "chat.room.account_changed" || event.type === "user.access_changed") { mark("users", event.userId); changedUsers.add(event.userId); }
      else if (event.type === "session.revoked") mark("sessions", event.sessionId);
      else return;
      counts.maximumPending = Math.max(counts.maximumPending, pending());
      if (pending() > capacity) { counts.overflows++; recover(); } else schedule();
    },
    recover,
    diagnostics: () => ({ ...counts, pending: pending(), timer: !!timer, active: !!active, fenceEntries: fence ? fence.users.size + fence.sessions.size + fence.rooms.size + fence.memberships.size + fence.messages.size + fence.cases.size + fence.investigators.size : 0, deliveryJobs: deliveryTracker.diagnostics().jobs, deliveryCells: deliveryTracker.diagnostics().cells, stopped }),
    async stop() { stopped = true; if (fence) fence.all = true; if (timer) clearTimeout(timer); timer = undefined; clear(); await active; fence = undefined; },
  };
}
