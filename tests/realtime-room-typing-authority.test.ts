import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomOccupancyManager, type RoomOccupancySource } from "../realtime/src/messaging/room-occupancy";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime/room-events";

const roomId = "10000000-0000-4000-8000-000000000001", subscriptionId = "20000000-0000-4000-8000-000000000001";
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
class Clock {
  time = 1_000; sequence = 0; timers = new Map<number, { at: number; run(): void }>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number) => { const id = ++this.sequence; this.timers.set(id, { at: this.time + delay, run }); return id; };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(id as number); };
  async advance(delay: number) {
    const target = this.time + delay;
    for (let i = 0; ; i++) { assert(i < 100_000); const next = [...this.timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]; if (!next || next[1].at > target) break; this.time = next[1].at; this.timers.delete(next[0]); next[1].run(); await flush(); }
    this.time = target; await flush();
  }
}

test("an expired occupancy lease after a failed renewal re-confirms empty typing on a later nonnull authority snapshot", async () => {
  const clock = new Clock(), frames: RoomTypingChanged[] = [], wire: string[] = [];
  const occupancyStamp = { revision: BigInt(0), fingerprint: "", authorized: false, available: false };
  const typingSource: RoomTypingSource = { socketId: "socket", userId: "user", sessionId: "session", roomId, subscriptionId, fence: "admission", canSend: true, sessionExpiresAt: 600_000, expiresAt: null,
    stamp: { revision: BigInt(0) }, current: () => occupancyStamp.authorized === true };
  const occupancySource: RoomOccupancySource = { ...typingSource, role: "student", visible: true, noGrace: false, stamp: occupancyStamp, current: () => true };
  const typing = createRoomTypingManager({ clock, source: id => id === "socket" ? typingSource : undefined, sources: () => [typingSource], isHealthy: () => true,
    emit(_socket, _event, value) { assert(isRoomTypingChanged(value)); frames.push(value); wire.push("typing"); } });
  let fail = false;
  const snapshot = (): RoomOccupancySnapshot => ({ members: [{ userId: "user", shareRoomPresence: true, shareRoomTyping: true, displayName: "Member", roomRole: "member" }],
    grants: [{ userId: "user", sessionId: "session", fence: "admission", sessionExpiresAt: 600_000, canSend: true }], blockedPairs: [], expiresAt: null });
  const occupancy = createRoomOccupancyManager({ clock, sources: () => [occupancySource], isHealthy: () => true,
    async lookup() { if (fail) throw new Error("Controlled isolated lookup failure"); return snapshot(); },
    emit(_socket, event) { wire.push(event); },
    onSnapshot(id, state, observedAt, confirmations = []) {
      if (confirmations.includes(occupancyStamp)) typing.resynchronize(typingSource);
      typing.updateRoom(id, state, observedAt);
    } });
  try {
    occupancy.refresh(roomId); await clock.advance(40); const initial = frames.at(-1)!; assert(initial.canPublish); assert(initial.validUntil > clock.now());
    assert(wire.indexOf("chat:room:occupancy") < wire.indexOf("typing"), "Initial typing confirmation follows authorised occupancy on the same wire.");
    fail = true; await clock.advance(45_100); assert(wire.includes("chat:room:occupancy-unavailable")); assert.equal(occupancyStamp.available, false);
    assert(initial.validUntil < clock.now()); const count = frames.length;
    fail = false; occupancy.refresh(roomId, true); await clock.advance(40);
    assert.equal(occupancyStamp.available, true); assert.equal(frames.length, count + 1);
    const recovered = frames.at(-1)!; assert(BigInt(recovered.revision) > BigInt(initial.revision)); assert(recovered.validUntil > clock.now()); assert(recovered.canPublish); assert.deepEqual(recovered.displayNames, []);
    assert.equal(typing.getDiagnostics().sources, 0); assert.equal(typing.getDiagnostics().databaseOperations, 0);
  } finally { typing.stop(); occupancy.stop(); }
  assert.equal(clock.timers.size, 0);
});

test("50 continuously composing sources survive ordinary individual policy rollover using the unchanged canonical bulk grant", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const frames = new Map<string, RoomTypingChanged>(), received: RoomTypingChanged[] = [];
  const peers: { socketId: string; source: { roomId: string; subscriptionId: string }; release(): void; ack: RoomSubscriptionAcknowledgement | null }[] = [];
  const manager = createRoomSubscriptionManager({ isHealthy: () => true,
    async lookup() { return { role: "student", fence: "admission", sessionExpiresAt: 600_000, expiresAt: null, visibilityKey: "unchanged", visibleSequence: "0", canSend: true, relatedUserIds: [] }; },
    async occupancyLookup(_room, candidates) { return {
      members: candidates.map(c => ({ userId: c.userId, shareRoomPresence: true, shareRoomTyping: true, displayName: "Fictional typist", roomRole: "member" })),
      grants: candidates.map(c => ({ ...c, sessionExpiresAt: 600_000, canSend: true })), blockedPairs: [], expiresAt: null,
    }; },
    async join() {}, async leave() {},
    emit(socketId, event, value) { if (event === "chat:room:typing-changed") { assert(isRoomTypingChanged(value)); frames.set(socketId, value); received.push(value); } },
  });
  const advance = async (delay: number) => { t.mock.timers.tick(delay); for (let i = 0; i < 1_000; i++) await Promise.resolve(); };
  const at = (time: number) => advance(time - Date.now());
  const add = async () => {
    const batch: typeof peers = [];
    for (let i = 0; i < 25; i++) {
      const number = peers.length + 1, socketId = "socket-" + number;
      const source = { roomId, subscriptionId: `20000000-0000-4000-8000-${String(number).padStart(12, "0")}` };
      const release = manager.register({ socketId, userId: "user-" + number, sessionId: "session-" + number, role: "student", isCurrent: () => true });
      const peer = { socketId, source, release, ack: null as RoomSubscriptionAcknowledgement | null }; peers.push(peer); batch.push(peer);
      manager.subscribe(socketId, source, (value: RoomSubscriptionAcknowledgement) => { peer.ack = value; });
    }
    await advance(40); assert(batch.every(p => p.ack?.ok));
    for (const peer of batch) manager.visibility(peer.socketId, { ...peer.source, visible: true });
    await advance(40);
  };
  try {
    await add(); await at(21_000); await add();
    for (const time of [21_080, 24_080, 27_080, 30_080]) {
      await at(time);
      for (const peer of peers) manager.typingStart(peer.socketId, { version: 1, ...peer.source });
      await advance(40);
    }
    // The original sources' individual 30s lookup is now queued/completing,
    // while the ordinary fixed-grid bulk snapshot has already renewed.
    // Three rendering sources make a further edit before the 22 older peer
    // sources reach their next 3s cadence. No composing fact is inferred.
    await at(31_120); await advance(40);
    for (const peer of peers.slice(0, 3)) manager.typingStart(peer.socketId, { version: 1, ...peer.source });
    await advance(40);
    assert.equal(manager.getTypingDiagnostics().sources, 50);
    for (const peer of peers) {
      const value = frames.get(peer.socketId); assert(value);
      assert.equal(value.displayNames.length + value.additionalCount, 49);
      assert(value.validUntil > Date.now()); assert(value.canPublish);
    }
    assert(received.every(value => value.canPublish), "Healthy policy rollover must not manufacture an own-consent denial.");
    assert.equal(manager.getDiagnostics().queries, 75, "Only initial and ordinarily scheduled individual policy work is permitted.");
    assert.equal(manager.getOccupancyDiagnostics().queries, 3, "Typing must not add or postpone the ordinary bulk renewals.");
    assert.equal(manager.getTypingDiagnostics().databaseOperations, 0);
    // Policy renewal did not extend the actual eight-second composing fact.
    // The extra three starts were bounded refresh denials, not new facts.
    await at(38_081); await advance(40);
    assert.equal(manager.getTypingDiagnostics().sources, 0); assert.equal(manager.getTypingDiagnostics().expiryEntries, 0);
    assert.equal(manager.getTypingDiagnostics().timerCount, 0);
    assert([...frames.values()].every(value => value.displayNames.length + value.additionalCount === 0));
    assert.equal(manager.getDiagnostics().queries, 75); assert.equal(manager.getOccupancyDiagnostics().queries, 3);
  } finally { manager.stop(); }
});
