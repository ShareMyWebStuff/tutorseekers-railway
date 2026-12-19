import assert from "node:assert/strict";
import test from "node:test";
import { createUnreadSummaryController, groupUnreadBadge, isRoomUnreadSummary, UnreadSummaryError, type UnreadSummaryClock } from "../src/lib/chat-rooms/client/unread-summary";
import { isRoomUnreadChangedEvent } from "../shared/realtime/room-unread-events";
import type { RoomUnreadSummary } from "../shared/chat-room-unread";

const room = "40000000-0000-4000-8000-000000000001";
const summary = (total = "3"): RoomUnreadSummary => ({ total, unreadRooms: total === "0" ? "0" : "1", rooms: [{ roomId: room, count: total }] });
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fakeClock() {
  let now = 0, id = 0;
  const tasks = new Map<number, { at: number; fn(): void }>();
  const clock: UnreadSummaryClock = { setTimeout(fn, ms) { const key = ++id; tasks.set(key, { at: now + ms, fn }); return key; }, clearTimeout(timer) { tasks.delete(timer as number); } };
  return { clock, tasks, async advance(ms: number) {
    const end = now + ms;
    while (true) {
      const next = [...tasks].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      tasks.delete(next[0]); now = next[1].at; next[1].fn(); await flush();
    }
    now = end; await flush();
  } };
}

test("group badges preserve exact decimal precision, hide zero and cap presentation only", () => {
  assert.equal(groupUnreadBadge(null).text, "");
  assert.equal(groupUnreadBadge("0").positive, false);
  assert.equal(groupUnreadBadge("99").text, "99");
  assert.equal(groupUnreadBadge("100").text, "99+");
  assert.equal(groupUnreadBadge("9007199254740993").label, "Chat Rooms, 9007199254740993 unread group messages");
});
test("summary and wire guards reject lossy, duplicate and sensitive event fields", () => {
  assert.equal(isRoomUnreadSummary(summary()), true);
  assert.equal(isRoomUnreadSummary({ ...summary(), total: 3 }), false);
  assert.equal(isRoomUnreadSummary({ ...summary(), total: "01" }), false);
  assert.equal(isRoomUnreadSummary({ ...summary(), rooms: [summary().rooms[0], summary().rooms[0]] }), false);
  assert.equal(isRoomUnreadChangedEvent({ version: 1, reset: false }), true);
  for (const extra of [{ roomId: room }, { count: "1" }, { userId: "peer" }, { sequence: "50" }]) assert.equal(isRoomUnreadChangedEvent({ version: 1, reset: false, ...extra }), false);
});
test("room cards coalesce into one bounded request; global totals are independent of room interests", async () => {
  const time = fakeClock(), seen: readonly string[][] = [];
  const calls = seen as string[][];
  const controller = createUnreadSummaryController({ clock: time.clock, load: async rooms => { calls.push([...rooms]); return summary("700"); } });
  controller.start(); const off = controller.watch(room); controller.watch(room);
  await time.advance(200);
  assert.deepEqual(calls, [[room]]); assert.equal(controller.getSnapshot().total, "700");
  assert.equal(controller.diagnostics().interests, 1); off(); assert.equal(controller.diagnostics().interests, 1);
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("sustained hints before every continuation cannot postpone refresh or lose the final update", async () => {
  const time = fakeClock(); let authoritative = 0, calls = 0;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => { calls++; return summary(String(authoritative)); } });
  controller.start();
  for (let i = 0; i < 100; i++) { authoritative++; controller.invalidate(); await time.advance(10); }
  assert(calls >= 5, "required progress must occur during input");
  await time.advance(200); assert.equal(controller.getSnapshot().total, "100");
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("in-flight invalidation schedules one follow-up with no overlap or quiet dependency", async () => {
  const time = fakeClock(); const resolve: ((value: RoomUnreadSummary) => void)[] = []; let active = 0, maximum = 0;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => {
    maximum = Math.max(maximum, ++active);
    try { return await new Promise<RoomUnreadSummary>(done => resolve.push(done)); } finally { active--; }
  } });
  controller.start(); await time.advance(200);
  for (let i = 0; i < 1000; i++) controller.invalidate();
  resolve.shift()!(summary("10")); await flush(); await time.advance(200);
  assert.equal(controller.getSnapshot().total, "10"); assert.equal(resolve.length, 1); assert.equal(maximum, 1);
  resolve.shift()!(summary("20")); await flush(); assert.equal(controller.getSnapshot().total, "20");
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("security withdrawal clears immediately and retired response cannot restore sensitive counts", async () => {
  const time = fakeClock(); let next: ((value: RoomUnreadSummary) => void) | undefined;
  let calls = 0;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => ++calls === 1 ? summary("8") : new Promise(done => { next = done; }) });
  controller.start(); await time.advance(200); controller.invalidate(); await time.advance(200);
  controller.invalidate(true); assert.equal(controller.getSnapshot().total, null);
  next!(summary("99")); await flush(); assert.equal(controller.getSnapshot().total, null);
  await time.advance(200); next!(summary("2")); await flush(); assert.equal(controller.getSnapshot().total, "2");
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("temporary database failures retain a valid count and bounded retries recover authoritative state", async () => {
  const time = fakeClock(); let fail = false;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => { if (fail) throw new UnreadSummaryError(503); return summary("15"); } });
  controller.start(); await time.advance(200); fail = true; controller.invalidate(); await time.advance(200);
  assert.equal(controller.getSnapshot().total, "15"); assert.equal(controller.getSnapshot().status, "unavailable");
  fail = false; await time.advance(1000); assert.equal(controller.getSnapshot().total, "15"); assert.equal(controller.getSnapshot().status, "ready");
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("confirmed authentication loss and logout conceal cached state; stopped responses are inert", async () => {
  const time = fakeClock(); let denied = false;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => { if (denied) throw new UnreadSummaryError(401); return summary("6"); } });
  controller.start(); await time.advance(200); denied = true; controller.invalidate(); await time.advance(200);
  assert.equal(controller.getSnapshot().total, null);
  denied = false; controller.recover(); await time.advance(200); assert.equal(controller.getSnapshot().total, "6");
  controller.suspend(); assert.equal(controller.getSnapshot().total, null); controller.invalidate(); await time.advance(1000);
  assert.equal(controller.getSnapshot().total, null); controller.stop(); assert.equal(time.tasks.size, 0);
});
test("failed refreshes exhaust finite retries even during a stream of duplicate events", async () => {
  const time = fakeClock(); let calls = 0, fail = true;
  const controller = createUnreadSummaryController({ clock: time.clock, load: async () => { calls++; if (fail) throw new UnreadSummaryError(503); return summary("4"); } });
  controller.start();
  for (let i = 0; i < 200; i++) { controller.invalidate(); await time.advance(100); }
  assert.equal(calls, 4); assert.equal(time.tasks.size, 0); assert.equal(controller.getSnapshot().total, null);
  fail = false; controller.recover(); await time.advance(200); assert.equal(controller.getSnapshot().total, "4");
  controller.stop(); assert.equal(time.tasks.size, 0);
});
test("disconnected network does not manufacture zero and online recovery needs no event replay", async () => {
  const time = fakeClock(); let online = true, total = "2";
  const controller = createUnreadSummaryController({ clock: time.clock, isOnline: () => online, load: async () => summary(total) });
  controller.start(); await time.advance(200); online = false; total = "17"; controller.invalidate(); await time.advance(5000);
  assert.equal(controller.getSnapshot().total, "2"); online = true; controller.recover(); await time.advance(200);
  assert.equal(controller.getSnapshot().total, "17"); controller.stop(); assert.equal(time.tasks.size, 0);
});
