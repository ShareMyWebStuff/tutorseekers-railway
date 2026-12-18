import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomOccupancyController } from "../src/components/chat-messages/room-occupancy-controller";
import type { RoomOccupancyVisibility, RoomVisibilityAcknowledgement } from "../shared/realtime/room-occupancy-events";

const source = { roomId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222", scope: 1 };
const flush = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
function fixture() {
  let now = 1_000, serial = 0, active = 0, maximum = 0;
  const timers = new Map<ReturnType<typeof setTimeout>, { at: number; run(): void }>();
  const calls: RoomOccupancyVisibility[] = [], legacy: RoomOccupancyVisibility[] = [];
  let response = async (input: RoomOccupancyVisibility): Promise<RoomVisibilityAcknowledgement | null> => ({ ok: true, ...input });
  const controller = createRoomOccupancyController({
    publish(input) { legacy.push(input); return true; },
    async synchronise(input: RoomOccupancyVisibility) { calls.push(input); active++; maximum = Math.max(maximum, active); try { return await response(input); } finally { active--; } },
    participants: async () => null,
  }, { now: () => now, setTimeout(run, wait) { const id = ++serial as unknown as ReturnType<typeof setTimeout>; timers.set(id, { at: now + wait, run }); return id; }, clearTimeout(id) { timers.delete(id); } });
  const advance = async (wait: number) => {
    const target = now + wait;
    for (;;) { const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; now = due[1].at; timers.delete(due[0]); due[1].run(); await flush(); }
    now = target; await flush();
  };
  return { controller, calls, legacy, timers, advance, response(value: typeof response) { response = value; }, get maximum() { return maximum; } };
}

test("R14 acknowledged visibility retries an actual rate limit automatically without message work", async () => {
  const f = fixture(); let attempt = 0;
  f.response(async input => ++attempt === 1 ? { ok: false, code: "RATE_LIMITED", retryAfterMs: 2_000 } : { ok: true, ...input });
  f.controller.context(source, true); await flush(); assert.equal(f.calls.length, 1);
  await f.advance(1_999); assert.equal(f.calls.length, 1);
  await f.advance(1); assert.equal(f.calls.length, 2); assert.equal(f.maximum, 1); assert.equal(f.timers.size, 0);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

for (const transition of ["hidden", "room", "subscription", "account", "socket", "sign-out", "dispose"] as const) {
  test(`R14 ${transition} retires a scheduled positive visibility retry`, async () => {
    const f = fixture(); f.response(async () => ({ ok: false, code: "RATE_LIMITED", retryAfterMs: 2_000 }));
    f.controller.context(source, true); await flush(); assert.equal(f.calls.length, 1);
    if (transition === "dispose") f.controller.dispose();
    else if (transition === "hidden") f.controller.context(source, false);
    else if (transition === "sign-out") f.controller.context(null, false);
    else {
      const next = { ...source, ...(transition === "room" ? { roomId: "33333333-3333-4333-8333-333333333333" } : transition === "subscription" ? { subscriptionId: "44444444-4444-4444-8444-444444444444" } : { scope: 2 }) };
      f.response(async input => ({ ok: true, ...input })); f.controller.context(next, true); await flush(); assert.equal(f.calls.length, 2);
    }
    const completed = f.calls.length; await f.advance(30_000); assert.equal(f.calls.length, completed);
    assert.equal(f.timers.size, 0); assert(f.legacy.some(value => !value.visible)); f.controller.dispose();
  });
}

test("R14 rapid hide/show coalesces the latest intent behind one delayed acknowledgement", async () => {
  const f = fixture(); let release: (value: RoomVisibilityAcknowledgement) => void = () => undefined;
  f.response(input => new Promise(resolve => { release = resolve; assert(input.visible); }));
  f.controller.context(source, true); await flush();
  for (let index = 0; index < 40; index++) { f.controller.context(source, false); f.controller.context(source, true); }
  assert.equal(f.calls.length, 1); assert.equal(f.legacy.length, 40); assert(f.legacy.every(value => !value.visible));
  f.response(async input => ({ ok: true, ...input })); release({ ok: false, code: "NOT_AVAILABLE" }); await flush();
  assert.equal(f.calls.length, 2); assert.equal(f.maximum, 1); assert.equal(f.controller.getSnapshot().status, "checking");
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("R14 a delayed positive acknowledgement never republishes after a newer hidden state", async () => {
  const f = fixture(); let release: (value: RoomVisibilityAcknowledgement) => void = () => undefined;
  f.response(() => new Promise(resolve => { release = resolve; }));
  f.controller.context(source, true); await flush(); f.controller.context(source, false);
  release({ ok: true, roomId: source.roomId, subscriptionId: source.subscriptionId, visible: true }); await flush(); await f.advance(30_000);
  assert.equal(f.calls.length, 1); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.controller.getSnapshot().status, "unavailable");
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

for (const code of ["UNAVAILABLE", "lost acknowledgement"] as const) {
  test(`R14 temporary ${code} recovers automatically with bounded backoff`, async () => {
    const f = fixture(); let attempt = 0;
    f.response(async input => ++attempt <= 2 ? code === "UNAVAILABLE" ? { ok: false, code } : null : { ok: true, ...input });
    f.controller.context(source, true); await flush(); await f.advance(1_500);
    assert.equal(f.calls.length, 3); assert.equal(f.maximum, 1); assert.equal(f.timers.size, 0); f.controller.dispose();
  });
}

for (const code of ["INVALID_INPUT", "NOT_AVAILABLE"] as const) {
  test(`R14 terminal ${code} fails closed without retries`, async () => {
    const f = fixture(); f.response(async () => ({ ok: false, code })); f.controller.context(source, true); await flush(); await f.advance(60_000);
    assert.equal(f.calls.length, 1); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.timers.size, 0); f.controller.dispose();
  });
}

test("R14 sustained failure and malformed acknowledgements stop after six attempts", async () => {
  const f = fixture(); f.response(async () => ({ ok: true, userId: "forged" } as unknown as RoomVisibilityAcknowledgement));
  f.controller.context(source, true); await flush(); await f.advance(120_000);
  assert.equal(f.calls.length, 6); assert.equal(f.maximum, 1); assert.equal(f.timers.size, 0); assert.equal(f.controller.getSnapshot().summary, null);
  f.controller.dispose();
});

test("R14 an older summary cannot cancel acknowledged recovery for the latest visible intent", async () => {
  const f = fixture(); let attempt = 0;
  f.response(async input => ++attempt === 1 ? { ok: false, code: "RATE_LIMITED", retryAfterMs: 2_000 } : { ok: true, ...input });
  f.controller.context(source, true); await flush();
  f.controller.summary({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: "3", onlineCount: 0, sharing: false, validUntil: 40_000 });
  await f.advance(2_000);
  assert.equal(f.controller.getSnapshot().status, "available"); assert.equal(f.controller.getSnapshot().summary?.onlineCount, 0); assert.equal(f.calls.length, 2);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("R14 an unsupported provider never mistakes local emit success for visibility acceptance", async () => {
  const publications: RoomOccupancyVisibility[] = [];
  const controller = createRoomOccupancyController({ publish(input) { publications.push(input); return true; }, participants: async () => null });
  controller.context(source, true); await flush();
  assert.deepEqual(publications, []); assert.equal(controller.getSnapshot().status, "unavailable");
  assert.equal(controller.getVisibilityDiagnostics().timers, 0); assert.equal(controller.getVisibilityDiagnostics().pending, 0); controller.dispose();
});
