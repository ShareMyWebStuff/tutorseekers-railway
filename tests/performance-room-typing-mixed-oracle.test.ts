import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { TypingTransitionOracle } from "../benchmarks/chat-room-typing-transitions";
import type { RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import type { RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "83000000-0000-4000-8000-000000000001";
const name = (owner: number) => `Member ${String(owner).padStart(4, "0")}`;
type Fields = Pick<RoomTypingChanged, "displayNames" | "additionalCount" | "canPublish" | "validUntil">;

function fixture(t: TestContext, owners: readonly number[] = [0, 1, 2, 3, 4, 5], until = owners.map(() => 5_000), initialBlocks: readonly (readonly [number, number])[] = []) {
  const active = owners.map(() => true), authorized = owners.map(() => true), sharing = new Set(owners), blocked = new Map<number, Set<number>>();
  for (const [first, second] of initialBlocks) for (const [owner, peer] of [[first, second], [second, first]]) {
    const entries = blocked.get(owner) ?? new Set<number>(); entries.add(peer); blocked.set(owner, entries);
  }
  const sources: RoomTypingSource[] = owners.map((owner, index) => ({ socketId: `mixed-oracle-socket-${index}`, userId: `mixed-oracle-user-${owner}`,
    sessionId: `mixed-oracle-session-${index}`, roomId, subscriptionId: `84000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    fence: "admission", canSend: true, sessionExpiresAt: 30_000, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => true }));
  const snapshot: RoomOccupancySnapshot = {
    members: [...new Set(owners)].map(owner => ({ userId: `mixed-oracle-user-${owner}`, displayName: name(owner), roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
    grants: sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })),
    blockedPairs: initialBlocks.map(([first, second]) => [`mixed-oracle-user-${first}`, `mixed-oracle-user-${second}`] as const), expiresAt: null,
  };
  const room = { id: roomId, sources, snapshot, deadlines: [...until], authorityUntil: 45_000 };
  let revision = 0;
  const frame = (viewer = 0, fields: Partial<Fields> = {}, at = 0): RoomTypingChanged => {
    const peers = new Map<number, number>();
    owners.forEach((owner, index) => {
      if (owner !== owners[viewer] && active[index] && authorized[index] && sharing.has(owner) && !blocked.get(owners[viewer])?.has(owner) && room.deadlines[index] > 1_000 + at) {
        peers.set(owner, Math.max(peers.get(owner) ?? 0, Math.min(room.deadlines[index], sources[index].sessionExpiresAt, sources[index].expiresAt ?? Infinity)));
      }
    });
    const ordered = [...peers.keys()].sort((a, b) => a - b), maximumNames = ordered.length >= 4 ? 2 : 3;
    return { version: 1, roomId, subscriptionId: sources[viewer].subscriptionId, revision: String(++revision), displayNames: ordered.slice(0, maximumNames).map(name),
      additionalCount: ordered.length >= 4 ? ordered.length - 2 : 0, canPublish: sharing.has(owners[viewer]) && authorized[viewer],
      validUntil: Math.min(ordered.length ? Math.min(...peers.values()) : 11_000, sources[viewer].sessionExpiresAt, room.authorityUntil), ...fields };
  };
  const latest = new Map(sources.map((source, index) => [source.socketId, { at: 0, value: frame(index) }]));
  const oracle = new TypingTransitionOracle([room], latest);
  const capture = (at: number) => oracle.capture(roomId, at, 1_000 + at);
  capture(0); oracle.observe(0, 1_000);
  t.after(() => { oracle.dispose(); assert(Object.values(oracle.resources).every(value => value === 0), "all independent oracle resources must be released"); });
  return { oracle, room, frame, capture,
    receive(fields: Partial<Fields>, at: number, viewer = 0) { oracle.receive(sources[viewer].socketId, frame(viewer, fields, at), at, 1_000 + at); },
    activity(index: number, value: boolean, at: number) { active[index] = value; oracle.setActive(roomId, index, value, at); },
    consent(index: number, value: boolean, at: number) {
      if (value) sharing.add(owners[index]); else { sharing.delete(owners[index]); owners.forEach((owner, position) => { if (owner === owners[index]) active[position] = false; }); }
      oracle.consent(roomId, index, value, at);
    },
    sourceAuthority(index: number, value: boolean, at: number) { authorized[index] = value; if (!value) active[index] = false; oracle.sourceAuthority(roomId, index, value, at); },
    block(first: number, second: number, value: boolean, at: number) {
      for (const [owner, peer] of [[owners[first], owners[second]], [owners[second], owners[first]]]) {
        const entries = blocked.get(owner) ?? new Set<number>(); if (value) entries.add(peer); else entries.delete(peer); blocked.set(owner, entries);
      }
      oracle.block(roomId, first, second, value, at);
    } };
}

test("mixed oracle rejects a stopped named account even when another live account keeps its count plausible", t => {
  const f = fixture(t); f.activity(1, false, 50);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 2 }, 60);
  assert.equal(f.oracle.metrics(true, 60).unsafeFrames, 1);
});

test("mixed oracle rejects the old aggregate after an unnamed additional account stops", t => {
  const f = fixture(t); f.activity(5, false, 50);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 3 }, 60);
  assert.equal(f.oracle.metrics(true, 60).unsafeFrames, 1, "unchanged labels do not excuse the withdrawn account in the count");
});

test("mixed oracle accepts a captured positive cohort filtered by later stops but still requires the newer complete population", t => {
  const f = fixture(t, [0, 1, 2, 3, 4, 5], [5_000, 5_000, 6_000, 7_000, 8_000, 9_000]);
  f.activity(5, false, 0); f.receive({}, 1);
  f.room.deadlines[5] = 9_000; f.activity(5, true, 50); f.activity(1, false, 100);
  f.receive({ displayNames: [name(2), name(3), name(4)], additionalCount: 0, validUntil: 6_000 }, 110);
  const older = f.oracle.metrics(true, 110);
  assert.equal(older.unsafeFrames, 0, "safe older positives may be omitted only while current withdrawals are applied");
  assert.equal(older.viewerProgress[0].positions.find(view => view.index === 0)!.pending, true, "safe partial progress cannot qualify a missing newer actor");
  f.receive({}, 120);
  const complete = f.oracle.metrics(true, 120);
  assert.equal(complete.unsafeFrames, 0);
  assert.equal(complete.viewerProgress[0].positions.find(view => view.index === 0)!.pending, false);
});

test("mixed oracle credits an older pending renewal after withdrawals while keeping newer arrivals pending at their original age", t => {
  const f = fixture(t); f.activity(5, false, 0); f.receive({}, 1);
  const initialDeliveries = f.oracle.metrics(true, 1).requiredDeliveries;
  for (const index of [1, 2, 3, 4]) f.room.deadlines[index] = 9_000;
  f.capture(50);
  assert(f.oracle.metrics(true, 50).viewerProgress[0].positions.find(view => view.index === 0)!.pending);
  f.room.deadlines[5] = 10_000; f.activity(5, true, 100); f.activity(1, false, 110);
  f.receive({ displayNames: [name(2), name(3), name(4)], additionalCount: 0, validUntil: 9_000 }, 120);
  const result = f.oracle.metrics(true, 120), viewer = result.viewerProgress[0].positions.find(view => view.index === 0)!;
  assert.equal(result.unsafeFrames, 0);
  assert.equal(result.requiredDeliveries, initialDeliveries + 1, "the older required renewal was genuinely delivered after applying all withdrawals");
  assert.equal(result.p95RequiredDeliveryLatencyMs, 70, "the older obligation retains its 50ms start until delivery at 120ms");
  assert(result.maximumRequiredRenewalDelayMs >= 70, "unaddressed peers remain in the global pending-delay measurement");
  assert(viewer.pending, "the actor that arrived after the fulfilled cohort still needs its follow-up");
  assert.equal(viewer.pendingAgeMs, 20, "the newer obligation retains its own 100ms start, not the stop or frame time");
});

test("mixed oracle credits a newer safe superset of an older pending cohort with legitimate caps while later arrivals remain due", t => {
  for (const newUntil of [10_000, 3_000]) {
    const f = fixture(t, [0, 1, 2, 3, 4, 5, 6]); f.activity(5, false, 0); f.activity(6, false, 0); f.receive({}, 1);
    const initialDeliveries = f.oracle.metrics(true, 1).requiredDeliveries;
    for (const index of [1, 2, 3, 4]) f.room.deadlines[index] = 9_000;
    f.capture(50); assert(f.oracle.metrics(true, 50).viewerProgress[0].positions.find(view => view.index === 0)!.pending);
    f.room.deadlines[5] = newUntil; f.activity(5, true, 100);
    f.room.deadlines[6] = 12_000; f.activity(6, true, 110); f.activity(1, false, 115);
    const bound = Math.min(9_000, newUntil);
    f.receive({ displayNames: [name(2), name(3)], additionalCount: 2, validUntil: bound }, 120);
    const result = f.oracle.metrics(true, 120), viewer = result.viewerProgress[0].positions.find(view => view.index === 0)!;
    assert.equal(result.unsafeFrames, 0, `safe superset bound ${bound} remains authorised after the withdrawal`);
    assert.equal(result.requiredDeliveries, initialDeliveries + 1, "one legitimate superset frame may fulfil older obligations without synthetic duplicate deliveries");
    assert.equal(result.p95RequiredDeliveryLatencyMs, 70, "progress remains measured from the older 50ms requirement");
    assert(viewer.pending, "an actor arriving after the received safe cohort is still outstanding");
    assert.equal(viewer.pendingAgeMs, 10, "the newest outstanding actor retains its 110ms input age");
    f.receive({ displayNames: [name(2), name(3)], additionalCount: 2, validUntil: bound + 1 }, 121);
    assert.equal(f.oracle.metrics(true, 121).unsafeFrames, 1, "superset progress cannot exceed its independently permitted deadline");
  }
});

test("mixed oracle does not let a restarted source inherit its withdrawn activation deadline", t => {
  const f = fixture(t, [0, 1, 2], [5_000, 9_000, 10_000]);
  f.activity(1, false, 50); f.room.deadlines[1] = 3_000; f.activity(1, true, 60);
  f.receive({ validUntil: 9_000 }, 70);
  assert.equal(f.oracle.metrics(true, 70).unsafeFrames, 1, "the same socket/account after a real restart is a new activity cohort");
  f.receive({ validUntil: 3_000 }, 80);
  assert.equal(f.oracle.metrics(true, 80).unsafeFrames, 1, "the genuinely new bounded activation is accepted");
});

test("mixed oracle preserves one account after a shorter-lived device stops and removes it after its final device", t => {
  const f = fixture(t, [0, 1, 1, 2], [5_000, 4_000, 8_000, 9_000]);
  f.activity(1, false, 10); f.oracle.observe(10, 1_010);
  assert.equal(f.oracle.metrics(true, 10).pendingRequiredViewers, 0, "a remaining longer device keeps the same deduplicated presentation");
  f.activity(2, false, 20); f.receive({}, 30);
  assert.equal(f.oracle.metrics(true, 30).unsafeFrames, 0);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0, validUntil: 8_000 }, 40);
  assert.equal(f.oracle.metrics(true, 40).unsafeFrames, 1);
});

test("mixed oracle shortens an account to its remaining device maximum and rejects a one-millisecond extension", t => {
  const f = fixture(t, [0, 1, 1, 2], [5_000, 4_000, 8_000, 9_000]);
  f.activity(2, false, 10); f.receive({ validUntil: 4_000 }, 20);
  assert.equal(f.oracle.metrics(true, 20).unsafeFrames, 0);
  f.receive({ validUntil: 4_001 }, 30);
  assert.equal(f.oracle.metrics(true, 30).unsafeFrames, 1);
});

test("mixed oracle requires a shortened device deadline even while the previously delivered lease has not expired", t => {
  const f = fixture(t, [0, 1, 1, 2], [5_000, 4_000, 8_000, 9_000]);
  f.activity(2, false, 50);
  const pending = f.oracle.metrics(true, 50).viewerProgress[0].positions.find(view => view.index === 0)!;
  assert(pending.pending, "an 8000ms frame must be corrected when the remaining legitimate account maximum is 4000ms");
  f.oracle.observe(1_200, 2_200);
  const overdue = f.oracle.metrics(true, 1_200), viewer = overdue.viewerProgress[0].positions.find(view => view.index === 0)!;
  assert(viewer.starved); assert.equal(viewer.pendingAgeMs, 1_150);
  assert(overdue.maximumRequiredRenewalDelayMs >= 1_150);
  assert.equal(overdue.maximumExpiredGapMs, 0, "an unexpired but obsolete lease still requires a bounded correction");
});

test("mixed oracle cancels a transient requirement when the exact already-delivered presentation returns without duplicate fan-out", t => {
  const f = fixture(t, [0, 1, 2]); f.activity(2, false, 0); f.receive({}, 1);
  const before = f.oracle.metrics(true, 1);
  f.activity(2, true, 50);
  assert(f.oracle.metrics(true, 50).viewerProgress[0].positions.find(view => view.index === 0)!.pending);
  f.activity(2, false, 60);
  const unchanged = f.oracle.metrics(true, 60);
  assert.equal(unchanged.viewerProgress[0].positions.find(view => view.index === 0)!.pending, false,
    "the last delivered names/count/permission/deadline already equal the newest authorised target");
  assert.equal(unchanged.requiredDeliveries, before.requiredDeliveries, "no synthetic delivery may be credited");
  assert.equal(unchanged.duplicateFrames, 0);
});

test("mixed oracle recalculates the remaining minimum after the earliest account stops", t => {
  const f = fixture(t, [0, 1, 2, 3], [5_000, 2_000, 6_000, 7_000]);
  f.activity(1, false, 10); f.receive({ validUntil: 6_000 }, 20);
  assert.equal(f.oracle.metrics(true, 20).unsafeFrames, 0);
  f.receive({ validUntil: 6_001 }, 30);
  assert.equal(f.oracle.metrics(true, 30).unsafeFrames, 1, "removing the minimum does not permit disclosure beyond its replacement");
});

test("mixed oracle independently expires a source without requiring an explicit stop event", t => {
  const f = fixture(t, [0, 1, 2], [5_000, 1_100, 6_000]);
  f.oracle.observe(201, 1_201);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0, validUntil: 6_000 }, 202);
  assert.equal(f.oracle.metrics(true, 202).unsafeFrames, 1);
});

test("mixed oracle treats blocking as bilateral and hidden stops do not create a required viewer update", t => {
  const f = fixture(t); f.block(0, 1, true, 10); f.receive({}, 20);
  f.activity(1, false, 30); f.oracle.observe(40, 1_040);
  const hidden = f.oracle.metrics(true, 40);
  assert.equal(hidden.unsafeFrames, 0);
  assert.equal(hidden.viewerProgress[0].positions.find(view => view.index === 0)!.pending, false);
  f.receive({ displayNames: [name(0), name(2)], additionalCount: 2 }, 50, 1);
  assert.equal(f.oracle.metrics(true, 50).unsafeFrames, 1, "the reverse blocked direction is also excluded");
});

test("mixed oracle bootstraps dense initial snapshot blocks before deriving names, counts and the remaining minimum", t => {
  const f = fixture(t, [0, 1, 2, 3, 4, 5, 6, 7], [5_000, 1_500, 2_000, 2_500, 3_000, 7_000, 8_000, 9_000], [[0, 1], [0, 2], [0, 3], [0, 4]]);
  f.room.deadlines[5] = 10_000; f.room.deadlines[6] = 11_000; f.room.deadlines[7] = 12_000; f.capture(50);
  f.receive({}, 60);
  const permitted = f.oracle.metrics(true, 60);
  assert.equal(permitted.unsafeFrames, 0, "four excluded accounts must not hide the genuine remaining three-account frame");
  assert.equal(permitted.requiredDeliveries, 1, "a genuine renewal of the permitted cohort is credited");
  f.receive({ displayNames: [name(1), name(6), name(7)], additionalCount: 0, validUntil: 10_000 }, 70);
  assert.equal(f.oracle.metrics(true, 70).unsafeFrames, 1, "initial blocked names remain prohibited at the correct count");
  f.receive({ displayNames: [name(5), name(6)], additionalCount: 5, validUntil: 10_000 }, 80);
  assert.equal(f.oracle.metrics(true, 80).unsafeFrames, 2, "initial blocked accounts cannot survive in an unnamed count");
  f.receive({ displayNames: [name(5), name(6), name(7)], additionalCount: 0, validUntil: 10_001 }, 90);
  assert.equal(f.oracle.metrics(true, 90).unsafeFrames, 3, "the remaining minimum is exact even after excluding the first four deadlines");
  f.receive({ displayNames: [name(0), name(2)], additionalCount: 4, validUntil: 2_000 }, 100, 1);
  assert.equal(f.oracle.metrics(true, 100).unsafeFrames, 4, "initial snapshot blocks apply bilaterally");
});

test("mixed oracle excludes all of a viewer's devices from its own account presentation", t => {
  const f = fixture(t, [0, 0, 1, 2]);
  f.receive({ displayNames: [name(0), name(1), name(2)], additionalCount: 0 }, 10);
  assert.equal(f.oracle.metrics(true, 10).unsafeFrames, 1);
});

test("mixed oracle consent restoration and authority restoration do not revive withdrawn activity", t => {
  const f = fixture(t, [0, 1, 1, 2]);
  f.consent(1, false, 10); f.consent(1, true, 20);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0 }, 30);
  assert.equal(f.oracle.metrics(true, 30).unsafeFrames, 1, "consent applies to both devices and requires a new edit");
  f.sourceAuthority(3, false, 40); f.sourceAuthority(3, true, 50);
  f.receive({ displayNames: [name(2)], additionalCount: 0 }, 60);
  assert.equal(f.oracle.metrics(true, 60).unsafeFrames, 2, "restored authority alone has no active source");
});

test("mixed oracle keeps consent-disabled readers eligible but retires explicitly revoked viewers", t => {
  const f = fixture(t, [0, 1, 2]); f.consent(0, false, 10);
  assert.equal(f.oracle.metrics(true, 10).roomMetrics[0].continuouslyAuthorisedViewers, 3, "withdrawing publication consent cannot shrink the reader denominator");
  f.oracle.viewerAuthority(roomId, 0, false, 20);
  assert.equal(f.oracle.metrics(true, 20).roomMetrics[0].continuouslyAuthorisedViewers, 2);
});

test("mixed oracle rejects protected activity during room invalidation and does not invent edits after recovery", t => {
  const f = fixture(t, [0, 1, 2]); f.oracle.roomAuthority(roomId, false, 10);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0 }, 20);
  assert.equal(f.oracle.metrics(true, 20).unsafeFrames, 1);
  f.oracle.roomAuthority(roomId, true, 30);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0 }, 40);
  assert.equal(f.oracle.metrics(true, 40).unsafeFrames, 2, "authority recovery is not a genuine typing start");
});

test("mixed oracle respects a reduced room authority deadline independently of activity refreshes", t => {
  const f = fixture(t, [0, 1, 2]); f.room.authorityUntil = 2_000; f.capture(50);
  f.receive({ validUntil: 2_001 }, 60);
  assert.equal(f.oracle.metrics(true, 60).unsafeFrames, 1);
  f.receive({ validUntil: 2_000 }, 70);
  assert.equal(f.oracle.metrics(true, 70).unsafeFrames, 1, "the exact reduced authority bound remains valid");
});

test("mixed oracle retains the oldest unmet update age through stops and repeated conservative empty frames", t => {
  const f = fixture(t, [0, 1, 2]);
  f.room.deadlines[1] = 9_000; f.room.deadlines[2] = 10_000; f.capture(50);
  f.receive({ displayNames: [], additionalCount: 0, validUntil: 11_000 }, 100);
  f.activity(2, false, 400); f.receive({ displayNames: [], additionalCount: 0, validUntil: 11_500 }, 700);
  f.oracle.observe(1_200, 2_200);
  const result = f.oracle.metrics(true, 1_200), viewer = result.viewerProgress[0].positions.find(view => view.index === 0)!;
  assert.equal(viewer.pendingAgeMs, 1_150, "new facts cannot restart the required-update budget from 50ms");
  assert(viewer.starved); assert(result.maximumRequiredRenewalDelayMs >= 1_150);
});

test("mixed oracle preserves live starvation after a late post-workload correction and releases all model resources", t => {
  const f = fixture(t, [0, 1, 2]); f.activity(1, false, 50); f.oracle.observe(1_200, 2_200);
  const live = f.oracle.metrics(true, 1_200); assert(live.starvedEligibleViewers > 0);
  f.receive({}, 1_250);
  assert(f.oracle.metrics(true, 1_250).starvedEligibleViewers >= live.starvedEligibleViewers, "quiet delivery cannot erase a recorded live failure");
  f.oracle.dispose(); assert(Object.values(f.oracle.resources).every(value => value === 0));
});
