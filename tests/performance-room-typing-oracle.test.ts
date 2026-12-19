import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { TypingTransitionOracle } from "../benchmarks/chat-room-typing-transitions";
import type { RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import type { RoomTypingChanged } from "../shared/realtime/room-typing-events";

const roomId = "81000000-0000-4000-8000-000000000001";
const name = (index: number) => `Member ${String(index).padStart(4, "0")}`;
type FrameFields = Pick<RoomTypingChanged, "displayNames" | "additionalCount" | "canPublish" | "validUntil">;

function fixture(t: TestContext, count = 3) {
  const sources: RoomTypingSource[] = Array.from({ length: count }, (_, index) => ({
    socketId: `oracle-socket-${index}`, userId: `oracle-user-${index}`, sessionId: `oracle-session-${index}`,
    roomId, subscriptionId: `82000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    fence: "admission", canSend: true, sessionExpiresAt: 30_000, expiresAt: null,
    stamp: { revision: BigInt(0) }, current: () => true,
  }));
  const snapshot: RoomOccupancySnapshot = {
    members: sources.map((source, index) => ({ userId: source.userId, displayName: name(index), roomRole: "member", shareRoomPresence: true, shareRoomTyping: true })),
    grants: sources.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })),
    blockedPairs: [], expiresAt: null,
  };
  const room = { id: roomId, sources, snapshot, deadlines: sources.map((_, index) => index < 2 ? 5_000 : 6_000 + (index - 2) * 1_000), authorityUntil: 45_000 };
  let revision = 0;
  const frame = (viewer = 0, fields: Partial<FrameFields> = {}): RoomTypingChanged => {
    const peers = sources.flatMap((_, index) => index === viewer ? [] : [index]);
    const maximumNames = peers.length >= 4 ? 2 : 3;
    return {
      version: 1, roomId, subscriptionId: sources[viewer].subscriptionId, revision: String(++revision),
      displayNames: peers.slice(0, maximumNames).map(name), additionalCount: peers.length >= 4 ? peers.length - 2 : 0,
      canPublish: true, validUntil: Math.min(...peers.map(index => room.deadlines[index]), sources[viewer].sessionExpiresAt, room.authorityUntil), ...fields,
    };
  };
  const latest = new Map(sources.map((source, index) => [source.socketId, { at: 0, value: frame(index) }]));
  const oracle = new TypingTransitionOracle([room], latest);
  oracle.capture(roomId, 0);
  t.after(() => { oracle.dispose(); assert.deepEqual(oracle.resources, { oracleRooms: 0, oracleViews: 0, oracleLatencies: 0 }); });
  const receive = (fields: Partial<FrameFields>, at: number) => oracle.receive(sources[0].socketId, frame(0, fields), at, 1_000 + at);
  return { oracle, room, receive };
}

test("transition oracle rejects an overlong deadline even when it meets the required renewal lower bound", t => {
  const f = fixture(t);
  f.oracle.observe(0, 1_000);
  f.room.deadlines[1] = 7_000; f.room.deadlines[2] = 8_000; f.oracle.capture(roomId, 100);
  f.receive({ validUntil: 7_001 }, 200);
  assert.equal(f.oracle.metrics(true, 200).unsafeFrames, 1, "a future deadline beyond the authorized population bound must fail safety");
});

test("transition oracle accepts the exact authorized renewal deadline", t => {
  const f = fixture(t);
  f.oracle.observe(0, 1_000);
  f.room.deadlines[1] = 7_000; f.room.deadlines[2] = 8_000; f.oracle.capture(roomId, 100);
  f.receive({ validUntil: 7_000 }, 200);
  const result = f.oracle.metrics(true, 200);
  assert.equal(result.unsafeFrames, 0); assert.equal(result.requiredDeliveries, 1);
  assert.equal(result.distinctRequiredViewersServed, 1); assert.equal(result.maximumRequiredRenewalDelayMs, 100);
});

test("transition oracle makes an unsolicited empty frame overdue without another input fact", t => {
  const f = fixture(t);
  f.oracle.observe(0, 1_000); // The current fact is already consumed.
  f.receive({ displayNames: [], additionalCount: 0, validUntil: 11_000 }, 100);
  f.oracle.observe(1_201, 2_201);
  const result = f.oracle.metrics(true, 1_201);
  assert.equal(result.pendingRequiredViewers, 1); assert.equal(result.starvedEligibleViewers, 1);
  assert.equal(result.maximumRequiredRenewalDelayMs, 1_101);
  assert.equal(result.maximumConservativeEmptyMs, 1_101, "an open empty interval is included at the live cutoff");
});

test("transition oracle preserves the oldest pending age across new facts and repeated empty frames", t => {
  const f = fixture(t);
  f.oracle.observe(0, 1_000);
  f.room.deadlines[1] = 7_000; f.room.deadlines[2] = 8_000; f.oracle.capture(roomId, 50);
  f.oracle.observe(50, 1_050);
  f.receive({ displayNames: [], additionalCount: 0, validUntil: 11_000 }, 100);
  f.room.deadlines[1] = 9_000; f.oracle.capture(roomId, 400);
  f.receive({ displayNames: [], additionalCount: 0, validUntil: 11_500 }, 700);
  f.oracle.observe(1_200, 2_200);
  const waiting = f.oracle.metrics(true, 1_200);
  assert.equal(waiting.maximumRequiredRenewalDelayMs, 1_150, "later input and empty frames cannot reset the requirement from 50ms");
  assert.equal(waiting.maximumConservativeEmptyMs, 1_100, "later empties cannot reset the empty interval from 100ms");
  assert.equal(waiting.starvedEligibleViewers, 1);
  f.receive({ validUntil: 8_000 }, 1_250);
  const delivered = f.oracle.metrics(true, 1_250);
  assert.equal(delivered.unsafeFrames, 0); assert.equal(delivered.pendingRequiredViewers, 0);
  assert.equal(delivered.requiredDeliveries, 1); assert.equal(delivered.maximumRequiredRenewalDelayMs, 1_200);
  assert.equal(delivered.maximumConservativeEmptyMs, 1_150);
});

test("transition oracle allows a captured positive subset before a newer short-lived typist is included", t => {
  const f = fixture(t);
  f.oracle.setActive(roomId, 2, false, 0);
  f.receive({ displayNames: [name(1)], additionalCount: 0, validUntil: 5_000 }, 0);
  f.room.deadlines[1] = 7_000; f.oracle.capture(roomId, 50);
  f.room.deadlines[2] = 3_000; f.oracle.setActive(roomId, 2, true, 100);
  f.receive({ displayNames: [name(1)], additionalCount: 0, validUntil: 7_000 }, 150);
  assert.equal(f.oracle.metrics(true, 150).unsafeFrames, 0, "the older safe subset is not bound by an actor absent from its captured population");
  f.receive({ validUntil: 3_000 }, 200);
  const result = f.oracle.metrics(true, 200);
  assert.equal(result.unsafeFrames, 0); assert.equal(result.duplicateFrames, 0);
  const positions = result.viewerProgress[0].positions;
  assert.equal(positions.find(view => view.index === 0)!.pending, false, "the addressed viewer received the newer complete presentation");
  assert.equal(result.pendingRequiredViewers, 1, "another eligible viewer was never sent the intervening stop or shortened deadline");
  assert.equal(positions.find(view => view.index === 1)!.pending, true, "one viewer's delivery cannot qualify an undelivered peer");
});

test("transition oracle bounds an older population by its members' newer captured activity", t => {
  const f = fixture(t, 4);
  f.oracle.setActive(roomId, 3, false, 0);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0, validUntil: 5_000 }, 0);
  f.room.deadlines[3] = 2_000; f.oracle.setActive(roomId, 3, true, 100);
  f.room.deadlines[1] = 9_000; f.room.deadlines[2] = 10_000; f.oracle.capture(roomId, 110);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0, validUntil: 9_000 }, 111);
  assert.equal(f.oracle.metrics(true, 111).unsafeFrames, 0,
    "finite membership can precede later fact capture: no historical population fact contains this legitimate renewed deadline");
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 0, validUntil: 9_001 }, 112);
  assert.equal(f.oracle.metrics(true, 112).unsafeFrames, 1, "the represented population's actual bound still rejects a one-millisecond extension");
  f.receive({ validUntil: 2_000 }, 200);
  const result = f.oracle.metrics(true, 200);
  assert.equal(result.unsafeFrames, 1, "the complete current population also has a safe replacement");
  assert.equal(result.viewerProgress[0].positions.find(view => view.index === 0)!.pending, false);
  assert(result.pendingRequiredViewers > 0, "unaddressed peers remain in the required-update denominator");
});

test("transition oracle rejects a formerly authorized name after consent withdrawal even at the correct count", t => {
  const f = fixture(t);
  f.oracle.observe(0, 1_000); f.oracle.consent(roomId, 1, false, 100);
  f.receive({ displayNames: [name(1)], additionalCount: 0, validUntil: 5_000 }, 200);
  assert.equal(f.oracle.metrics(true, 200).unsafeFrames, 1);
});

test("transition oracle rejects an obsolete aggregate count after an unnamed participant loses consent", t => {
  const f = fixture(t, 6);
  f.oracle.observe(0, 1_000); f.oracle.consent(roomId, 5, false, 100);
  f.receive({ displayNames: [name(1), name(2)], additionalCount: 3, validUntil: 5_000 }, 200);
  assert.equal(f.oracle.metrics(true, 200).unsafeFrames, 1, "removal of an unnamed typist still invalidates its count");
});

test("transition oracle disposal releases facts, viewer state and recorded delivery latencies", t => {
  const f = fixture(t);
  f.room.deadlines[1] = 7_000; f.room.deadlines[2] = 8_000; f.oracle.capture(roomId, 100);
  f.receive({ validUntil: 7_000 }, 200);
  assert(f.oracle.resources.oracleRooms > 0); assert(f.oracle.resources.oracleViews > 0); assert(f.oracle.resources.oracleLatencies > 0);
  f.oracle.dispose();
  assert.deepEqual(f.oracle.resources, { oracleRooms: 0, oracleViews: 0, oracleLatencies: 0 });
});
