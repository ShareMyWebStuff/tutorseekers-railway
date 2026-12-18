import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomOccupancyController } from "../src/components/chat-messages/room-occupancy-controller";
import type { RoomOccupancySummary, RoomParticipant, RoomParticipantsAcknowledgement, RoomParticipantsInput } from "../shared/realtime/room-occupancy-events";

const source = { roomId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222", scope: 1 };
const person = (n: number): RoomParticipant => ({ participantId: `participant_${String(n).padStart(12, "0")}`, displayName: `Approved member ${n}`, roomRole: n === 1 ? "owner" : "member", isSelf: false });
const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
function fixture() {
  let now = 1_000, serial = 0, active = 0, maximum = 0;
  const timers = new Map<ReturnType<typeof setTimeout>, { at: number; run: () => void }>();
  const publications: unknown[] = [], requests: RoomParticipantsInput[] = [];
  const summary = (extra: Partial<RoomOccupancySummary> = {}): RoomOccupancySummary => ({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: "1", onlineCount: 2, sharing: false, validUntil: now + 45_000, ...extra });
  const page = (query: RoomParticipantsInput, participants = [person(1), person(2)], extra: Record<string, unknown> = {}): RoomParticipantsAcknowledgement => ({ ok: true, roomId: query.roomId, subscriptionId: query.subscriptionId, revision: query.revision, onlineCount: 2, participants, nextCursor: null, validUntil: now + 45_000, ...extra });
  let result: (query: RoomParticipantsInput) => Promise<RoomParticipantsAcknowledgement | null> = async query => page(query);
  const controller = createRoomOccupancyController({ publish(value) { publications.push(value); return true; }, async synchronise(value) { publications.push(value); return { ok: true, ...value }; }, async participants(query) { requests.push(query); active++; maximum = Math.max(maximum, active); try { return await result(query); } finally { active--; } } }, {
    now: () => now, setTimeout(run, delay) { const id = ++serial as unknown as ReturnType<typeof setTimeout>; timers.set(id, { at: now + delay, run }); return id; }, clearTimeout(id) { timers.delete(id); },
  });
  const advance = async (milliseconds: number) => { now += milliseconds; for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); } await flush(); };
  return { controller, summary, page, publications, requests, timers, advance, result(value: typeof result) { result = value; }, get active() { return active; }, get maximum() { return maximum; } };
}

test("occupancy uses the authorised existing source and keeps a privately disabled viewer out of invented counts", async () => {
  const f = fixture(); f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  assert.deepEqual(f.publications, [{ roomId: source.roomId, subscriptionId: source.subscriptionId, visible: true }]);
  assert.equal(f.requests[0].limit, 50); assert.equal(f.requests[0].revision, "1");
  assert.equal(f.controller.getSnapshot().summary?.sharing, false); assert.equal(f.controller.getSnapshot().summary?.onlineCount, 2);
  assert.deepEqual(f.controller.getSnapshot().participants.map(row => row.displayName), ["Approved member 1", "Approved member 2"]);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("same-revision lease renewal avoids roster queries and expiration conceals every protected occupancy value", async () => {
  const f = fixture(); f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  await f.advance(1_000); f.controller.summary(f.summary()); await flush(); assert.equal(f.requests.length, 1);
  await f.advance(45_000);
  assert.equal(f.controller.getSnapshot().summary, null); assert.deepEqual(f.controller.getSnapshot().participants, []);
  assert.equal(f.controller.getSnapshot().status, "unavailable"); assert.equal(f.timers.size, 0);
  f.controller.summary(f.summary({ validUntil: 46_000 })); assert.equal(f.controller.getSnapshot().summary, null);
});

test("a delayed same-revision lease cannot shorten a newer renewal or clear its roster through conflicting stale counts", async () => {
  const f = fixture(); f.controller.context(source, true);
  const original = f.summary(); f.controller.summary(original); f.controller.open(true); await flush();
  await f.advance(1_000); const renewed = f.summary(); f.controller.summary(renewed); await flush();
  const current = f.controller.getSnapshot();
  f.controller.summary(original);
  f.controller.summary({ ...original, onlineCount: 1 });
  assert.equal(f.controller.getSnapshot(), current); assert.equal(current.summary?.validUntil, renewed.validUntil);
  assert.equal(current.participants.length, 2); assert.equal(f.requests.length, 1); assert.equal(f.timers.size, 1);
  await f.advance(44_000); assert.equal(f.controller.getSnapshot().status, "available");
  await f.advance(1_000); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.timers.size, 0);
  f.controller.dispose();
});

test("a higher revision starts its own lease floor without inheriting an older revision's later deadline", async () => {
  const f = fixture(); f.controller.context(source, true); f.controller.summary(f.summary());
  f.controller.summary(f.summary({ revision: "2", onlineCount: 1, validUntil: 31_000 }));
  assert.equal(f.controller.getSnapshot().summary?.onlineCount, 1);
  f.controller.unavailable({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId });
  f.controller.summary(f.summary({ revision: "2", onlineCount: 1, validUntil: 32_000 }));
  assert.equal(f.controller.getSnapshot().summary?.validUntil, 32_000);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("obsolete scope, stale revision and far-future leases cannot publish a count or roster", () => {
  const f = fixture(); f.controller.context(source, true);
  f.controller.summary(f.summary({ subscriptionId: "33333333-3333-4333-8333-333333333333" })); assert.equal(f.controller.getSnapshot().summary, null);
  f.controller.summary(f.summary({ validUntil: 999_999_999 })); assert.equal(f.controller.getSnapshot().summary, null);
  f.controller.summary(f.summary({ revision: "2" })); f.controller.summary(f.summary({ revision: "1", onlineCount: 99 }));
  assert.equal(f.controller.getSnapshot().summary?.onlineCount, 2); f.controller.context({ ...source, scope: 2 }, false);
  f.controller.summary(f.summary({ revision: "999" })); assert.equal(f.controller.getSnapshot().summary, null);
  f.controller.dispose();
});

test("a new viewer revision invalidates a held roster and queues one fresh page without concurrent operations", async () => {
  const f = fixture(); let release!: (value: RoomParticipantsAcknowledgement) => void;
  f.result(query => query.revision === "1" ? new Promise(resolve => { release = resolve; }) : Promise.resolve(f.page(query, [person(3)], { onlineCount: 1 })));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true);
  f.controller.summary(f.summary({ revision: "2", onlineCount: 1 }));
  assert.equal(f.requests.length, 1); assert.deepEqual(f.controller.getSnapshot().participants, []);
  release(f.page(f.requests[0])); await flush();
  assert.equal(f.requests.length, 2); assert.equal(f.maximum, 1); assert.equal(f.active, 0);
  assert.deepEqual(f.controller.getSnapshot().participants.map(row => row.displayName), ["Approved member 3"]); f.controller.dispose();
});

test("fifty-person pagination replaces its bounded window and preserves server ordering", async () => {
  const f = fixture();
  f.result(async query => f.page(query, Array.from({ length: query.cursor ? 10 : 50 }, (_, index) => person(index + (query.cursor ? 51 : 1))), { onlineCount: 60, nextCursor: query.cursor ? null : "opaque-page-cursor-next" }));
  f.controller.context(source, true); f.controller.summary(f.summary({ onlineCount: 60 })); f.controller.open(true); await flush();
  assert.equal(f.controller.getSnapshot().participants.length, 50); f.controller.next(); await flush();
  assert.equal(f.controller.getSnapshot().participants.length, 10); assert.equal(f.controller.getSnapshot().offset, 50);
  assert.equal(f.controller.getSnapshot().participants[0].displayName, "Approved member 51"); assert.equal(f.maximum, 1);
  f.controller.first(); await flush(); assert.equal(f.controller.getSnapshot().participants.length, 50); assert.equal(f.controller.getSnapshot().offset, 0); f.controller.dispose();
});

test("capacity failure, close and disposal ignore delayed participant acknowledgements without altering message state", async () => {
  const f = fixture(); let release!: (value: RoomParticipantsAcknowledgement) => void;
  f.result(() => new Promise(resolve => { release = resolve; }));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true);
  f.controller.unavailable({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId });
  release(f.page(f.requests[0])); await flush(); assert.equal(f.controller.getSnapshot().summary, null); assert.deepEqual(f.controller.getSnapshot().participants, []);
  assert.equal(f.timers.size, 0); f.controller.dispose();
  f.controller.summary(f.summary({ revision: "3" })); assert.equal(f.controller.getSnapshot().summary, null); assert.equal(f.active, 0);
});

test("malformed or oversized roster rows fail closed while the current authorised count remains distinct from unavailable", async () => {
  const f = fixture(); f.result(async query => f.page(query, [person(1), person(1)]));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  assert.deepEqual(f.controller.getSnapshot().participants, []); assert.match(f.controller.getSnapshot().error, /temporarily unavailable/);
  assert.equal(f.controller.getSnapshot().summary?.onlineCount, 2); f.controller.dispose();
});

test("STALE requests one fresh summary and stops after one bounded same-revision retry", async () => {
  const f = fixture(); f.result(async () => ({ ok: false, code: "STALE" }));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  assert.equal(f.publications.length, 2); f.controller.summary(f.summary()); await flush();
  assert.equal(f.requests.length, 2); assert.equal(f.publications.length, 2);
  f.controller.summary(f.summary()); await flush(); assert.equal(f.requests.length, 2);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("an account-scope change discards a held page and resets its revision without overlapping requests", async () => {
  const f = fixture(); let release!: (value: RoomParticipantsAcknowledgement) => void;
  f.result(query => f.requests.length === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(f.page(query, [person(3)], { onlineCount: 1 })));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true);
  f.controller.context({ ...source, scope: 2 }, true); f.controller.summary(f.summary({ revision: "0", onlineCount: 1 }));
  assert.deepEqual(f.controller.getSnapshot().participants, []); release(f.page(f.requests[0])); await flush();
  assert.equal(f.maximum, 1); assert.equal(f.requests.at(-1)?.revision, "0"); assert.equal(f.controller.getSnapshot().participants[0].displayName, "Approved member 3");
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("a conflicting same-revision disclosure clears occupancy rather than mixing its old roster with a new count", async () => {
  const f = fixture(); f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  f.controller.summary(f.summary({ onlineCount: 1 }));
  assert.equal(f.controller.getSnapshot().summary, null); assert.deepEqual(f.controller.getSnapshot().participants, []); assert.equal(f.timers.size, 0);
  f.controller.dispose();
});

test("an authoritative occupancy-only access denial conceals the count as well as the roster", async () => {
  const f = fixture(); f.result(async () => ({ ok: false, code: "NOT_AVAILABLE" }));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  assert.equal(f.controller.getSnapshot().summary, null); assert.deepEqual(f.controller.getSnapshot().participants, []); assert.equal(f.timers.size, 0);
  f.controller.dispose();
});

test("six panel toggles reuse one bounded authorised page until revision or context invalidation", async () => {
  const f = fixture(); f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true); await flush();
  for (let index = 0; index < 6; index++) { f.controller.open(false); f.controller.open(true); await flush(); }
  assert.equal(f.requests.length, 1); assert.equal(f.controller.getSnapshot().participants.length, 2);
  f.controller.open(false); f.controller.summary(f.summary({ revision: "2" }));
  assert.deepEqual(f.controller.getSnapshot().participants, []); f.controller.open(true); await flush(); assert.equal(f.requests.length, 2);
  f.controller.open(false); f.controller.context(source, false); assert.equal(f.controller.getSnapshot().summary, null); assert.deepEqual(f.controller.getSnapshot().participants, []);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("closing a pending page ignores its late acknowledgement and reopening queues only one fresh operation", async () => {
  const f = fixture(); let release!: (value: RoomParticipantsAcknowledgement) => void;
  f.result(query => f.requests.length === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(f.page(query, [person(3), person(4)])));
  f.controller.context(source, true); f.controller.summary(f.summary()); f.controller.open(true);
  f.controller.open(false); assert.deepEqual(f.controller.getSnapshot().participants, []);
  for (let index = 0; index < 6; index++) { f.controller.open(true); f.controller.open(false); }
  f.controller.open(true); assert.equal(f.requests.length, 1);
  release(f.page(f.requests[0])); await flush(); assert.equal(f.requests.length, 2); assert.equal(f.maximum, 1);
  assert.deepEqual(f.controller.getSnapshot().participants.map(row => row.displayName), ["Approved member 3", "Approved member 4"]);
  f.controller.dispose(); assert.equal(f.timers.size, 0);
});
