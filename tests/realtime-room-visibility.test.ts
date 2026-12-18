import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import { createRoomOccupancyController } from "../src/components/chat-messages/room-occupancy-controller";
import { isRoomOccupancySummary, type RoomVisibilityAcknowledgement, type RoomParticipantsAcknowledgement } from "../shared/realtime/room-occupancy-events";

const flush = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
async function fixture(t: TestContext) {
  let now = Date.now(), serial = 0, healthy = true;
  const timers = new Map<number, { at: number; run(): void }>(), roomId = randomUUID();
  const clock = { now: () => now, setTimeout(run: () => void, wait: number) { const id = ++serial; timers.set(id, { at: now + wait, run }); return id; }, clearTimeout(id: number | ReturnType<typeof setTimeout>) { timers.delete(id as number); } };
  const advance = async (wait: number) => { const target = now + wait; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].run(); await flush(); } now = target; await flush(); };
  const events: { socketId: string; event: string; value: unknown }[] = [];
  const manager = createRoomSubscriptionManager({ now: clock.now, occupancyClock: clock, isHealthy: () => healthy,
    lookup: async () => ({ role: "student", fence: "admission|1|0", sessionExpiresAt: now + 120_000, expiresAt: null, canSend: true, visibleSequence: "0", visibilityKey: "blocks", relatedUserIds: [] }),
    occupancyLookup: async (_room, candidates) => ({ expiresAt: null, blockedPairs: [], grants: candidates.map(value => ({ ...value, sessionExpiresAt: now + 120_000 })), members: [...new Set(candidates.map(value => value.userId))].map(userId => ({ userId, shareRoomPresence: true, displayName: "Approved member", roomRole: "member" })) }),
    async join() {}, async leave() {}, emit(socketId, event, value) { events.push({ socketId, event, value }); } });
  t.after(() => { manager.stop(); assert.equal(timers.size, 0); });
  const add = async (userId = randomUUID()) => { const socketId = randomUUID(), scope = { roomId, subscriptionId: randomUUID() }; manager.register({ socketId, userId, sessionId: randomUUID(), role: "student", isCurrent: () => true }); await new Promise<void>((resolve, reject) => manager.subscribe(socketId, scope, (result: { ok: boolean }) => result.ok ? resolve() : reject(new Error("Subscription denied.")))); return { socketId, scope }; };
  const member = await add();
  const visibility = (visible: boolean, input: unknown = { ...member.scope, visible }, socketId = member.socketId) => { let result: RoomVisibilityAcknowledgement | undefined; manager.visibility(socketId, input, (value: RoomVisibilityAcknowledgement) => { result = value; }); assert(result); return result; };
  const latest = () => { const value = events.filter(value => value.socketId === member.socketId && value.event === "chat:room:occupancy").at(-1)?.value; assert(isRoomOccupancySummary(value)); return value; };
  return { manager, clock, advance, events, member, add, visibility, latest, timers, health(value: boolean) { healthy = value; } };
}

test("R14 exhausting participant pages cannot starve accepted hide/show visibility", async t => {
  const f = await fixture(t); assert(f.visibility(true).ok); await f.advance(40); const summary = f.latest();
  for (let index = 0; index < 12; index++) { let ack: RoomParticipantsAcknowledgement | undefined; f.manager.participants(f.member.socketId, { ...f.member.scope, revision: summary.revision, limit: 50 }, (value: RoomParticipantsAcknowledgement) => { ack = value; }); assert(ack); if (index < 11) assert(ack.ok); else assert.deepEqual(ack, { ok: false, code: "RATE_LIMITED" }); }
  const messageHints = f.events.filter(value => value.event === "chat:room:changed").length;
  assert(f.visibility(false).ok); assert(f.visibility(true).ok); await f.advance(40); assert.equal(f.latest().onlineCount, 1);
  assert.equal(f.events.filter(value => value.event === "chat:room:changed").length, messageHints);
});

test("R14 a throttled latest visible intent automatically recovers on the same socket without another message", async t => {
  const f = await fixture(t); for (let index = 0; index < 4; index++) { assert(f.visibility(true).ok); assert(f.visibility(false).ok); }
  const throttled = f.visibility(true); assert(!throttled.ok && throttled.code === "RATE_LIMITED"); assert(throttled.retryAfterMs > 0 && throttled.retryAfterMs <= 2_000);
  let calls = 0;
  const controller = createRoomOccupancyController({ publish(input) { f.manager.visibility(f.member.socketId, input); return true; }, async synchronise(input) { calls++; return await new Promise<RoomVisibilityAcknowledgement>(resolve => f.manager.visibility(f.member.socketId, input, resolve)); }, participants: async () => null }, { ...f.clock, setTimeout(run, wait) { return f.clock.setTimeout(run, wait) as unknown as ReturnType<typeof setTimeout>; } });
  t.after(() => controller.dispose()); controller.context({ ...f.member.scope, scope: 1 }, true); await flush(); assert.equal(calls, 1);
  await f.advance(throttled.retryAfterMs + 40); assert.equal(calls, 2); assert.equal(f.latest().onlineCount, 1); assert.equal(controller.getVisibilityDiagnostics().timers, 0);
  assert(f.visibility(false).ok); assert(f.manager.getVisibilityDiagnostics().rateLimited >= 2);
});

test("R14 malformed and obsolete visibility requests are typed denials; service failure cannot prevent hiding", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.visibility(true, { ...f.member.scope, visible: true, userId: "forged" }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(f.visibility(true, { ...f.member.scope, subscriptionId: randomUUID(), visible: true }), { ok: false, code: "NOT_AVAILABLE" });
  assert(f.visibility(true).ok); await f.advance(40); f.health(false);
  assert.deepEqual(f.visibility(true), { ok: false, code: "UNAVAILABLE" }); assert(f.visibility(false).ok);
});

test("R14 one tab's visibility admission cannot consume another tab's allowance or duplicate its account", async t => {
  const f = await fixture(t), account = randomUUID(), first = await f.add(account), second = await f.add(account);
  for (let index = 0; index < 4; index++) assert(f.visibility(true, { ...first.scope, visible: true }, first.socketId).ok);
  const limited = f.visibility(true, { ...first.scope, visible: true }, first.socketId); assert(!limited.ok && limited.code === "RATE_LIMITED");
  assert(f.visibility(true, { ...second.scope, visible: true }, second.socketId).ok); assert(f.visibility(true).ok); await f.advance(40);
  assert.equal(f.latest().onlineCount, 2);
});
