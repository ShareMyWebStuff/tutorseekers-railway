import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoomChatClock } from "../src/components/chat-messages/controller";
import { RoomChatRequestError } from "../src/components/chat-messages/controller";
import { createRoomUnreadController, createRoomUnreadTransport, visibleRoomUnreadPrefix, type RoomUnreadTransport } from "../src/components/chat-messages/room-unread-controller";
import type { RoomUnreadState } from "../shared/chat-room-unread";

const unread = (count = "3", first = "m1"): RoomUnreadState => ({ roomId: "room", count, firstUnreadMessageId: count === "0" ? null : first, firstUnreadCursor: count === "0" ? null : "opaque-after", readToken: "opaque-snapshot" });
const message = (id: string, own = false) => ({ id, body: id, displayName: "Member", createdAt: "2026-12-19T08:00:00.000Z", isOwnMessage: own });
const turns = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };

test("a renewed exact membership context is used for writes while recovery keeps its original admission context", async t => {
  const headers: { method: string; context: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    headers.push({ method: String(options?.method), context: new Headers(options?.headers).get("X-Chat-Context") });
    return Response.json({ ok: true, unread: { ...unread(), readContext: "renewed-exact-membership-context" } });
  });
  const transport = createRoomUnreadTransport("room", "original-continuous-admission");
  await transport.read(new AbortController().signal); await transport.advance({ ids: ["m1"] }, new AbortController().signal);
  await transport.read(new AbortController().signal);
  assert.deepEqual(headers, [
    { method: "GET", context: "original-continuous-admission" }, { method: "POST", context: "renewed-exact-membership-context" }, { method: "GET", context: "original-continuous-admission" },
  ]);
});
function fakeClock() {
  let now = 0, sequence = 0;
  const tasks = new Map<number, { at: number; callback(): void }>();
  const clock: RoomChatClock = { now: () => now, setTimeout(callback, delay) { const id = ++sequence; tasks.set(id, { at: now + delay, callback }); return id as unknown as ReturnType<typeof setTimeout>; }, clearTimeout(timer) { tasks.delete(timer as unknown as number); } };
  return { clock, get size() { return tasks.size; }, async advance(ms: number) { const end = now + ms; while (true) { const next = [...tasks.entries()].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; tasks.delete(next[0]); next[1].callback(); await turns(); } now = end; await turns(); } };
}

test("observed room progress begins at the eligible unread fence and stops at every unseen peer", () => {
  const messages = [message("old"), message("m1"), message("own", true), message("m3"), message("m4")];
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "m1", new Set(["m3", "m4"])), []);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "m1", new Set(["m1", "m4"])), ["m1"]);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "m1", new Set(["m1", "m3", "m4"])), ["m1", "m3", "m4"]);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, "unloaded", new Set(messages.map(item => item.id))), []);
  assert.deepEqual(visibleRoomUnreadPrefix(messages, null, new Set(messages.map(item => item.id))), []);
});

test("outgoing acknowledgements and arbitrary later pages never bridge an unseen incoming backlog", () => {
  assert.deepEqual(visibleRoomUnreadPrefix([message("own", true), message("latest")], "earliest", new Set(["latest"])), []);
  assert.deepEqual(visibleRoomUnreadPrefix([message("first"), message("own", true), message("latest")], "first", new Set(["latest"])), []);
  const messages = Array.from({ length: 250 }, (_, index) => message(`m${index}`));
  assert.equal(visibleRoomUnreadPrefix(messages, "m0", new Set(messages.map(item => item.id))).length, 100);
});

test("500ms read coalescing has a fixed deadline under continuous additions and releases timers", async () => {
  const time = fakeClock(), writes: readonly string[][] = [];
  const transport: RoomUnreadTransport = { read: async () => unread(), advance: async input => { if ("ids" in input) (writes as string[][]).push([...input.ids]); return unread("0"); } };
  const controller = createRoomUnreadController(transport, time.clock);
  await controller.load();
  for (let index = 0; index < 5; index++) { controller.observe(Array.from({ length: index + 1 }, (_, item) => `m${item}`)); await time.advance(100); }
  assert.deepEqual(writes, [["m0", "m1", "m2", "m3", "m4"]]);
  assert.equal(controller.getSnapshot().unread?.count, "0"); assert.equal(time.size, 0);
  controller.stop(); assert.equal(time.size, 0);
});

test("events during in-flight reconciliation retain one final refresh without aborting running work", async () => {
  const time = fakeClock(); let calls = 0, active = 0, maximum = 0, release!: (value: RoomUnreadState) => void;
  const controller = createRoomUnreadController({
    read: async () => { calls++; active++; maximum = Math.max(maximum, active); try { return calls === 1 ? await new Promise<RoomUnreadState>(resolve => { release = resolve; }) : unread("4"); } finally { active--; } },
    advance: async () => unread("0"),
  }, time.clock);
  const first = controller.load(); await turns();
  const later = Array.from({ length: 30 }, () => controller.load());
  release(unread()); await first; await Promise.all(later);
  await time.advance(0);
  assert.equal(calls, 2); assert.equal(maximum, 1); assert.equal(controller.getSnapshot().unread?.count, "4");
  controller.stop(); assert.equal(time.size, 0);
});

test("initial unread loading completes after its current snapshot while a continuous-input follow-up is held", async () => {
  const time = fakeClock(); let calls = 0, first!: (value: RoomUnreadState) => void, second!: (value: RoomUnreadState) => void, resolved = false;
  const controller = createRoomUnreadController({
    read: async () => { calls++; return new Promise(resolve => { if (calls === 1) first = resolve; else second = resolve; }); },
    advance: async () => unread("0"),
  }, time.clock);
  const initial = controller.load().then(value => { resolved = true; return value; });
  await turns(); controller.signal(); await time.advance(250); first(unread()); await turns(); await time.advance(0);
  assert.equal(calls, 2, "The ordinary follow-up is actually running and held.");
  try { assert.equal(resolved, true, "The initial current snapshot must not wait for later ordinary invalidations to become quiet."); }
  finally { second?.(unread("4")); await initial; controller.stop(); }
});

test("an initial transient unread GET failure retries finitely and recovers without user interaction", async () => {
  const time = fakeClock(); let reads = 0;
  const controller = createRoomUnreadController({ read: async () => { if (++reads === 1) throw new TypeError("temporary offline"); return unread(); }, advance: async () => unread("0") }, time.clock);
  const initial = controller.load(); await turns(); await time.advance(1000);
  const result = await initial;
  assert.equal(reads, 2); assert.equal(result?.count, "3"); assert.equal(time.size, 0); controller.stop();
});

test("concurrent explicit metadata loads share one bounded operation and one dirty follow-up", async () => {
  const time = fakeClock(); let release!: (value: RoomUnreadState) => void, reads = 0;
  const controller = createRoomUnreadController({ read: async () => { reads++; return new Promise(resolve => { release = resolve; }); }, advance: async () => unread("0") }, time.clock);
  const initial = controller.load();
  for (let index = 0; index < 1000; index++) assert.equal(controller.load(), initial);
  assert.equal(reads, 1); assert.equal(time.size, 0);
  release(unread()); await initial; assert.equal(time.size, 1);
  controller.stop(); assert.equal(time.size, 0);
});

test("metadata retry exhaustion preserves the last authoritative count and releases all retry timers", async () => {
  const time = fakeClock(); let reads = 0;
  const controller = createRoomUnreadController({ read: async () => { if (++reads === 1) return unread(); throw new TypeError("database temporarily unavailable"); }, advance: async () => unread("0") }, time.clock);
  await controller.load(); const recovery = controller.load(); await turns(); await time.advance(10_000);
  assert.equal(await recovery, null); assert.equal(reads, 5); assert.equal(controller.getSnapshot().unread?.count, "3");
  assert(controller.getSnapshot().error); assert.equal(time.size, 0); controller.stop();
});

test("a due explicit metadata load makes progress ahead of sustained observed-write follow-ups", async () => {
  const time = fakeClock(), operations: string[] = [], releases: ((value: RoomUnreadState) => void)[] = [];
  const controller = createRoomUnreadController({
    read: async () => { operations.push("read"); return unread(); },
    advance: async () => { operations.push("write"); return new Promise(resolve => { releases.push(resolve); }); },
  }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(500);
  const recovery = controller.load(); controller.observe(["m1", "m2"]); await time.advance(500);
  releases[0](unread("2", "m2")); await turns(); await time.advance(0);
  try { assert.equal(operations[2], "read", "A continuously replenished ordinary write must not starve an explicit metadata waiter."); }
  finally { controller.stop(); for (const release of releases) release(unread("0")); await recovery; }
});

test("an in-flight read is never overlapped and one bounded visible prefix follows it", async () => {
  const time = fakeClock(), writes: readonly string[][] = []; let release!: (value: RoomUnreadState) => void, active = 0, maximum = 0;
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async input => {
    active++; maximum = Math.max(maximum, active);
    try { if ("ids" in input) (writes as string[][]).push([...input.ids]); return writes.length === 1 ? await new Promise<RoomUnreadState>(resolve => { release = resolve; }) : unread("0"); }
    finally { active--; }
  } }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(500);
  for (let index = 0; index < 30; index++) controller.observe(["m1", "m2"]);
  await time.advance(500); assert.equal(writes.length, 1);
  release(unread("2", "m2")); await turns(); await time.advance(0);
  assert.deepEqual(writes, [["m1"], ["m1", "m2"]]); assert.equal(maximum, 1);
  controller.stop(); assert.equal(time.size, 0);
});

test("temporary failure preserves authoritative count and finite retry succeeds without a later event", async () => {
  const time = fakeClock(); let writes = 0;
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async () => { if (++writes === 1) throw new TypeError("offline"); return unread("2", "m2"); } }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(500);
  assert.equal(controller.getSnapshot().unread?.count, "3"); assert(controller.getSnapshot().error);
  await time.advance(1000); assert.equal(writes, 2); assert.equal(controller.getSnapshot().unread?.count, "2");
  controller.stop(); assert.equal(time.size, 0);
});

test("changed authoritative gaps invalidate the submitted prefix and obtain current unread state", async () => {
  const time = fakeClock(); let reads = 0;
  const controller = createRoomUnreadController({ read: async () => ++reads === 1 ? unread() : unread("4", "new-first"), advance: async () => { throw new RoomChatRequestError(409, "CONFLICT"); } }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(500);
  assert.equal(reads, 2); assert.equal(controller.getSnapshot().unread?.firstUnreadMessageId, "new-first");
  assert.equal(time.size, 0); controller.stop();
});

test("mark all submits the agreed opaque server snapshot without inventing a later boundary", async () => {
  const time = fakeClock(), bodies: unknown[] = [];
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async input => { bodies.push(input); return unread("1", "concurrent-newer"); } }, time.clock);
  await controller.load(); controller.observe(["m1"]);
  assert.equal(await controller.markAll("opaque-snapshot"), true);
  assert.deepEqual(bodies, [{ markAll: "opaque-snapshot" }]); assert.equal(controller.getSnapshot().unread?.count, "1");
  assert.equal(time.size, 0); controller.stop();
});

test("a successful earlier automatic read cannot falsely confirm a failed queued mark-all operation", async () => {
  const time = fakeClock(); let release!: (value: RoomUnreadState) => void;
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async input => {
    if ("ids" in input) return new Promise(resolve => { release = resolve; });
    throw new TypeError("The mark-all response was not confirmed.");
  } }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(500);
  const markAll = controller.markAll("opaque-snapshot"); release(unread("2", "m2"));
  await turns(); await time.advance(0);
  assert.equal(await markAll, false);
  assert.equal(controller.getSnapshot().unread?.count, "2"); assert.match(controller.getSnapshot().error, /couldn't confirm/);
  controller.stop();
});

test("mark-all completion does not wait for a later ordinary metadata refresh to settle", async () => {
  const time = fakeClock(); let releasePost!: (value: RoomUnreadState) => void, releaseRead!: (value: RoomUnreadState) => void, reads = 0, completed = false;
  const controller = createRoomUnreadController({ read: async () => ++reads === 1 ? unread() : new Promise(resolve => { releaseRead = resolve; }), advance: async () => new Promise(resolve => { releasePost = resolve; }) }, time.clock);
  await controller.load(); const markAll = controller.markAll("snapshot").then(value => { completed = value; return value; });
  controller.signal(); await time.advance(250); releasePost(unread("1", "newer")); await turns(); await time.advance(0);
  try { assert.equal(reads, 2); assert.equal(completed, true); }
  finally { releaseRead(unread("2", "newer")); await markAll; controller.stop(); }
});

test("pause, membership replacement and disposal cancel pending observations and retire held responses", async () => {
  const time = fakeClock(); let release!: (value: RoomUnreadState) => void, reads = 0, writes = 0;
  const controller = createRoomUnreadController({ read: async () => { if (++reads === 1) return unread(); return new Promise(resolve => { release = resolve; }); }, advance: async () => { writes++; return unread("0"); } }, time.clock);
  await controller.load(); controller.observe(["m1"]); controller.pause(); await time.advance(1000); assert.equal(writes, 0);
  const load = controller.load(); await turns(); controller.clear(); release(unread("100")); await load;
  assert.equal(controller.getSnapshot().unread, null); assert.equal(time.size, 0);
  controller.stop(); await controller.load(); await controller.markAll("old"); assert.equal(reads, 2); assert.equal(writes, 0);
});

test("confirmed access loss clears account-private state and disallows later writes", async () => {
  const time = fakeClock(); let reads = 0;
  const controller = createRoomUnreadController({ read: async () => { if (++reads === 1) return unread(); throw new RoomChatRequestError(403, "FORBIDDEN"); }, advance: async () => unread("0") }, time.clock);
  await controller.load(); await controller.load();
  assert.equal(controller.getSnapshot().unread, null); assert.equal(controller.getSnapshot().denied, true);
  controller.observe(["m1"]); await time.advance(1000); assert.equal(time.size, 0); assert.equal(await controller.markAll("old"), false);
  controller.stop();
});

test("foreground eligibility is checked again at the 500ms write handoff", async () => {
  const time = fakeClock(); let eligible = true, writes = 0;
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async () => { writes++; return unread("0"); } }, time.clock);
  controller.setReadEligibility(() => eligible);
  await controller.load(); controller.observe(["m1"]); eligible = false;
  await time.advance(500); assert.equal(writes, 0); assert.equal(time.size, 0);
  eligible = true; controller.observe(["m1"]); await time.advance(500); assert.equal(writes, 1);
  controller.stop();
});

test("continuous ordinary hints cannot postpone the fixed metadata refresh deadline or lose the final update", async () => {
  const time = fakeClock(); let reads = 0;
  const controller = createRoomUnreadController({ read: async () => { reads++; return unread(String(reads)); }, advance: async () => unread("0") }, time.clock);
  await controller.load();
  for (let index = 0; index < 100; index++) { controller.signal(); await time.advance(10); }
  assert.equal(reads, 5); assert.equal(controller.getSnapshot().unread?.count, "5");
  assert.equal(time.size, 0); controller.stop();
});

test("repeated temporary observed-write failures have finite retry work and no retained timers", async () => {
  const time = fakeClock(); let writes = 0;
  const controller = createRoomUnreadController({ read: async () => unread(), advance: async () => { writes++; throw new TypeError("offline"); } }, time.clock);
  await controller.load(); controller.observe(["m1"]); await time.advance(20_000);
  assert.equal(writes, 4); assert.equal(time.size, 0); assert.equal(controller.getSnapshot().unread?.count, "3");
  controller.stop();
});
