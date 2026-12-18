import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createRoomOccupancyManager, type RoomOccupancyClock, type RoomOccupancySource } from "../realtime/src/messaging/room-occupancy";
import type { RoomOccupancyCandidate, RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import type { RoomOccupancySummary, RoomParticipantsAcknowledgement } from "../shared/realtime/room-occupancy-events";

type MutableSource = { -readonly [Key in keyof RoomOccupancySource]: RoomOccupancySource[Key] };
const flush = async () => { for (let count = 0; count < 30; count++) await Promise.resolve(); };
function fixture(t: TestContext) {
  let now = 1_800_000_000_000, serial = 0, roomExpiry: number | null = null;
  const roomId = randomUUID(), sources = new Map<string, MutableSource>();
  const profiles = new Map<string, { sharing: boolean; eligible: boolean; name: string }>();
  const blockedPairs: [string, string][] = [], revoked = new Set<string>();
  const events: { socket: string; name: string; value: unknown }[] = [];
  const timers = new Map<number | ReturnType<typeof setTimeout>, { at: number; run(): void }>();
  const clock: RoomOccupancyClock = { now: () => now, setTimeout(run, delay) { const id = ++serial; timers.set(id, { at: now + delay, run }); return id; }, clearTimeout(id) { timers.delete(id); } };
  const snapshot = (candidates: readonly RoomOccupancyCandidate[]): RoomOccupancySnapshot => {
    const granted = candidates.filter(candidate => profiles.get(candidate.userId)?.eligible && !revoked.has(candidate.sessionId));
    const users = new Set(granted.map(candidate => candidate.userId));
    return { members: [...users].map(userId => { const profile = profiles.get(userId)!; return { userId, shareRoomPresence: profile.sharing, displayName: profile.sharing ? profile.name : null, roomRole: "member" }; }),
      grants: granted.map(candidate => ({ userId: candidate.userId, sessionId: candidate.sessionId, fence: candidate.fence, sessionExpiresAt: [...sources.values()].find(source => source.sessionId === candidate.sessionId)?.sessionExpiresAt ?? now })),
      blockedPairs: blockedPairs.filter(([first, second]) => users.has(first) && users.has(second)), expiresAt: roomExpiry };
  };
  let lookup: (candidates: readonly RoomOccupancyCandidate[]) => Promise<RoomOccupancySnapshot | null> = async candidates => snapshot(candidates);
  const manager = createRoomOccupancyManager({ clock, isHealthy: () => true, sources: id => [...sources.values()].filter(source => source.roomId === id), lookup: (_room, candidates) => lookup(candidates),
    emit(socket, name, value) { events.push({ socket, name, value }); } });
  t.after(() => { manager.stop(); assert.equal(timers.size, 0); });
  const add = (name: string, sharing = true, userId = name): MutableSource => {
    if (!profiles.has(userId)) profiles.set(userId, { sharing, eligible: true, name });
    const source: MutableSource = { socketId: randomUUID(), userId, sessionId: `session-${userId}`, role: "student", fence: "continuous-admission|1|0", roomId, subscriptionId: randomUUID(), visible: true, noGrace: false,
      sessionExpiresAt: now + 600_000, expiresAt: roomExpiry, stamp: { revision: BigInt(0), fingerprint: "" }, current: () => sources.get(source.socketId) === source && !revoked.has(source.sessionId) };
    sources.set(source.socketId, source); manager.refresh(roomId); return source;
  };
  const advance = async (milliseconds: number) => {
    const until = now + milliseconds;
    for (let count = 0; count < 1_000; count++) {
      const next = [...timers].filter(([, value]) => value.at <= until).sort((first, second) => first[1].at - second[1].at)[0];
      if (!next) { now = until; await flush(); return; }
      now = next[1].at; timers.delete(next[0]); next[1].run(); await flush();
    }
    throw new Error("Occupancy scheduling must remain bounded.");
  };
  const ownEvents = (source: RoomOccupancySource) => events.filter(event => event.socket === source.socketId);
  const summary = (source: RoomOccupancySource) => { const last = ownEvents(source).filter(event => event.name === "chat:room:occupancy").at(-1); assert(last); return last.value as RoomOccupancySummary; };
  const page = (source: RoomOccupancySource, cursor?: string) => manager.participants(source, { roomId, subscriptionId: source.subscriptionId, revision: summary(source).revision, limit: 50, ...(cursor ? { cursor } : {}) });
  const remove = (source: MutableSource, grace = false) => { manager.disconnect(source, grace); sources.delete(source.socketId); if (!grace) manager.hide(source); manager.refresh(roomId); };
  return { manager, profiles, sources, blockedPairs, revoked, roomId, timers, events, add, remove, advance, ownEvents, summary, page, snapshot,
    lookup(value: typeof lookup) { lookup = value; }, expiry(value: number) { roomExpiry = value; }, get now() { return now; } };
}
function observable(value: RoomParticipantsAcknowledgement) {
  assert(value.ok, "Current authorised participant retrieval must remain available.");
  return { ...value, nextCursor: value.nextCursor === null ? null : "opaque-next-page" };
}

for (const mode of ["blocked-arrival", "blocked-departure", "reverse-block-arrival", "private-arrival", "private-departure", "hidden-reconnect", "hidden-visibility", "shared-cache"] as const) {
  test(`R12 all observable participant metadata stays stable during ${mode}`, async t => {
    const view = fixture(t), alice = view.add("Alice");
    if (!mode.startsWith("private")) view.blockedPairs.push(mode === "reverse-block-arrival" ? ["Bob", "Alice"] : ["Alice", "Bob"]);
    let bob: MutableSource | undefined;
    if (["blocked-departure", "private-departure", "hidden-reconnect", "hidden-visibility"].includes(mode)) bob = view.add("Bob", !mode.startsWith("private"));
    await view.advance(40); const before = observable(view.page(alice)), eventsBefore = view.ownEvents(alice).length;
    await view.advance(5_000);
    if (mode.endsWith("arrival")) view.add("Bob", !mode.startsWith("private"));
    else if (mode.endsWith("departure")) { assert(bob); view.remove(bob); }
    else if (mode === "hidden-reconnect") { assert(bob); view.remove(bob, true); view.add("Bob"); }
    else if (mode === "hidden-visibility") { assert(bob); bob.visible = false; view.manager.hide(bob); await view.advance(40); bob.visible = true; view.manager.refresh(view.roomId); }
    view.manager.refresh(view.roomId, true); await view.advance(40);
    assert.deepEqual(observable(view.page(alice)), before, "Hidden activity cannot change ACK expiry, count, revision, sharing, ordering or participants.");
    assert.equal(view.ownEvents(alice).length, eventsBefore, "Hidden activity cannot cause an unsolicited event or unavailable transition.");
  });
}

test("R12 authorised encrypted pagination keeps its meaning across an unrelated hidden cache refresh", async t => {
  const view = fixture(t), alice = view.add("Alice");
  for (let index = 0; index < 60; index++) view.add(`Member ${String(index).padStart(2, "0")}`);
  view.blockedPairs.push(["Alice", "Bob"]); await view.advance(40);
  const first = view.page(alice); assert(first.ok && first.nextCursor);
  const next = observable(view.page(alice, first.nextCursor)); await view.advance(5_000); view.add("Bob"); await view.advance(40);
  assert.deepEqual(observable(view.page(alice, first.nextCursor)), next, "A hidden arrival must not invalidate an existing authorised cursor or expose its timing through validUntil.");
});

test("R12 hidden admission lookup timeout cannot retire an unaffected viewer's still-current authority", async t => {
  const view = fixture(t), alice = view.add("Alice"); view.blockedPairs.push(["Alice", "Bob"]); await view.advance(40);
  const before = observable(view.page(alice)), count = view.ownEvents(alice).length; await view.advance(5_000);
  let complete!: (value: RoomOccupancySnapshot | null) => void;
  view.lookup(() => new Promise(resolve => { complete = resolve; })); view.add("Bob"); await view.advance(2_600);
  try {
    assert.deepEqual(observable(view.page(alice)), before, "Unknown newcomer work cannot invalidate previously authorised metadata before its fixed deadline.");
    assert.equal(view.ownEvents(alice).length, count);
  } finally { complete(null); await flush(); }
});

test("R12 hidden admission capacity cannot create an early availability signal for an existing viewer", async t => {
  const view = fixture(t), alice = view.add("Alice"); await view.advance(40);
  const before = observable(view.page(alice)), count = view.ownEvents(alice).length; await view.advance(5_000);
  for (let index = 0; index < 1_000; index++) view.add(`Private ${index}`, false);
  await view.advance(40);
  assert.deepEqual(observable(view.page(alice)), before); assert.equal(view.ownEvents(alice).length, count);
});

for (const boundary of ["session", "room"] as const) {
  test(`R12/R13 a pinned viewer lease never extends beyond ${boundary} expiry`, async t => {
    const view = fixture(t); if (boundary === "room") view.expiry(view.now + 10_000);
    const alice = view.add("Alice"); if (boundary === "session") alice.sessionExpiresAt = view.now + 10_000;
    await view.advance(40); const expires = boundary === "session" ? alice.sessionExpiresAt : alice.expiresAt!;
    assert(view.summary(alice).validUntil <= expires);
    await view.advance(5_000); view.manager.refresh(view.roomId, true); await view.advance(40);
    assert(view.summary(alice).validUntil <= expires);
    await view.advance(5_000); assert.equal(view.page(alice).ok, false, "Expiry must deny disclosure even if the transport is still connected.");
  });
}

test("R12/R13 consent withdrawal fences a held snapshot and cannot extend its superseded grant", async t => {
  const view = fixture(t), alice = view.add("Alice"); await view.advance(40); await view.advance(5_000);
  let complete!: (value: RoomOccupancySnapshot | null) => void, captured: RoomOccupancySnapshot | null = null;
  view.lookup(candidates => { captured = view.snapshot(candidates); return new Promise(resolve => { complete = resolve; }); });
  view.manager.refresh(view.roomId, true); await view.advance(40);
  view.profiles.get("Alice")!.sharing = false; view.manager.invalidateRoom(view.roomId);
  const afterRevocation = view.events.length;
  view.lookup(async candidates => view.snapshot(candidates));
  complete(captured); await flush();
  await view.advance(40);
  assert(!view.events.slice(afterRevocation).some(event => event.name === "chat:room:occupancy" && (event.value as RoomOccupancySummary).sharing), "An obsolete authority response must not restore consent or extend its lease.");
  assert.equal(view.summary(alice).sharing, false); assert.equal(view.summary(alice).onlineCount, 0);
});

test("R12/R13 renewal timing cannot reveal that a private occupant established the room earlier", async t => {
  const hiddenEarlier = fixture(t), alone = fixture(t);
  hiddenEarlier.add("Private earlier occupant", false); await hiddenEarlier.advance(40);
  await hiddenEarlier.advance(5_000); await alone.advance(5_040);
  const firstAlice = hiddenEarlier.add("Alice"), secondAlice = alone.add("Alice");
  await hiddenEarlier.advance(40); await alone.advance(40);
  assert.equal(hiddenEarlier.summary(firstAlice).validUntil, alone.summary(secondAlice).validUntil);
  await hiddenEarlier.advance(28_000); await alone.advance(28_000);
  const projection = (value: RoomOccupancySummary) => ({ revision: value.revision, onlineCount: value.onlineCount, sharing: value.sharing, validUntil: value.validUntil });
  assert.deepEqual(hiddenEarlier.ownEvents(firstAlice).map(event => ({ name: event.name, value: projection(event.value as RoomOccupancySummary) })),
    alone.ownEvents(secondAlice).map(event => ({ name: event.name, value: projection(event.value as RoomOccupancySummary) })), "Legitimate renewal boundaries must not depend on an earlier hidden room participant.");
});

for (const replacementMode of ["view", "disconnect-grace"] as const) test(`room consent withdrawn after departure cannot be reused by a replacement ${replacementMode} from the old cache`, async t => {
  const view = fixture(t), alice = view.add("Alice"), bob = view.add("Bob"); await view.advance(40);
  view.remove(bob); await view.advance(40); assert.equal(view.summary(alice).onlineCount, 1);
  view.profiles.get("Bob")!.sharing = false; view.manager.invalidateUser("Bob");
  const replacement = view.add("Bob");
  if (replacementMode === "disconnect-grace") view.remove(replacement, true);
  // A caller can retry a STALE page with its next viewer revision before the
  // coalesced admission lookup runs. That cannot resurrect an absent opt-in.
  let result = view.page(alice);
  if (!result.ok && result.code === "STALE") result = view.manager.participants(alice, { roomId: view.roomId, subscriptionId: alice.subscriptionId, revision: String(alice.stamp.revision), limit: 50 });
  assert(!result.ok || result.participants.every(person => person.displayName !== "Bob"), "A replacement source must not inherit consent withdrawn while its predecessor was absent.");
  await view.advance(40); assert.equal(view.summary(alice).onlineCount, 1);
});

test("R12 a blocked account eligibility invalidation preserves an unaffected viewer's exact authority", async t => {
  const view = fixture(t), alice = view.add("Alice"), bob = view.add("Bob");
  view.blockedPairs.push(["Alice", "Bob"]); await view.advance(40);
  const before = observable(view.page(alice)), eventsBefore = view.ownEvents(alice).length;
  await view.advance(5_000); view.profiles.get("Bob")!.eligible = false;
  view.manager.invalidateUser("Bob", [view.roomId]);
  assert.deepEqual(observable(view.page(alice)), before, "Retiring a hidden account cannot retire or extend the viewer's current proof.");
  assert.equal(view.page(bob).ok, false, "The changed account must lose disclosure immediately.");
  await view.advance(40);
  assert.deepEqual(observable(view.page(alice)), before, "Fresh account policy must preserve the unaffected acknowledgement and existing cursor meaning.");
  assert.equal(view.ownEvents(alice).length, eventsBefore);
});
