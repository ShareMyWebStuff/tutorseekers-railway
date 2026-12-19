import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomOccupancyManager, type RoomOccupancyClock, type RoomOccupancyPayloads, type RoomOccupancySource } from "../realtime/src/messaging/room-occupancy";
import type { RoomOccupancyCandidate, RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomOccupancySummary, isRoomParticipantsAcknowledgement, type RoomOccupancySummary } from "../shared/realtime/room-occupancy-events";
import { createRoomSubscriptionManager } from "../realtime/src/messaging/room-manager";
import type { RoomParticipantsAcknowledgement } from "../shared/realtime/room-occupancy-events";
import type { RoomSubscriptionAcknowledgement } from "../shared/realtime/room-events";

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };
const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
class Clock implements RoomOccupancyClock {
  time = Date.parse("2026-12-18T10:00:00Z"); serial = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.serial; this.timers.set(id, { at: this.time + delay, callback }); return id; };
  clearTimeout = (id: ReturnType<typeof setTimeout> | number) => { this.timers.delete(id as number); };
  async advance(wait: number) {
    const until = this.time + wait;
    for (let index = 0; index < 10_000; index++) {
      const next = [...this.timers].filter(([, value]) => value.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) { this.time = until; await flush(); return; }
      this.time = next[1].at; this.timers.delete(next[0]); next[1].callback(); await flush();
    }
    throw new Error("Occupancy must not create a polling loop.");
  }
}
function fixture(limits: { concurrency?: number; queueMax?: number; maxRooms?: number; maxGraces?: number } = {}) {
  const clock = new Clock(), roomId = randomUUID(), sources = new Map<string, Mutable<RoomOccupancySource>>();
  const profiles = new Map<string, { share: boolean; name: string; roomRole: "owner" | "moderator" | "member"; eligible: boolean }>();
  const events: { socketId: string; event: keyof RoomOccupancyPayloads; value: RoomOccupancyPayloads[keyof RoomOccupancyPayloads] }[] = [];
  let blocks: readonly (readonly [string, string])[] = [], available = true, healthy = true, expiredSession: string | undefined;
  const normal = async (_room: string, candidates: readonly RoomOccupancyCandidate[]): Promise<RoomOccupancySnapshot | null> => {
    if (!available) return null;
    const granted = candidates.filter(value => profiles.get(value.userId)?.eligible && value.sessionId !== expiredSession);
    return { members: [...new Set(granted.map(value => value.userId))].map(userId => { const profile = profiles.get(userId)!; return { userId, shareRoomPresence: profile.share, displayName: profile.share ? profile.name : null, roomRole: profile.roomRole }; }),
      grants: granted.map(value => ({ userId: value.userId, sessionId: value.sessionId, fence: value.fence, sessionExpiresAt: clock.now() + 120_000 })), blockedPairs: blocks, expiresAt: null };
  };
  let lookup = normal;
  const manager = createRoomOccupancyManager({ ...limits, clock, lookup: (room, candidates) => lookup(room, candidates),
    sources: room => [...sources.values()].filter(value => value.roomId === room), isHealthy: () => healthy,
    emit(socketId, event, value) { events.push({ socketId, event, value }); } });
  const add = (name: string, options: { userId?: string; sessionId?: string; room?: string; share?: boolean; visible?: boolean; roomRole?: "owner" | "moderator" | "member" } = {}) => {
    const socketId = randomUUID(), userId = options.userId ?? `private-account-${name}`, sessionId = options.sessionId ?? `private-session-${userId}`;
    if (!profiles.has(userId)) profiles.set(userId, { share: options.share ?? true, name, roomRole: options.roomRole ?? "member", eligible: true });
    const source: Mutable<RoomOccupancySource> = { socketId, userId, sessionId, roomId: options.room ?? roomId, subscriptionId: randomUUID(), role: "student", fence: "admission|1|0", visible: options.visible ?? true, noGrace: false,
      sessionExpiresAt: clock.now() + 120_000, expiresAt: null, stamp: { revision: BigInt(0), fingerprint: "" }, current: () => sources.get(socketId) === source };
    sources.set(socketId, source); manager.refresh(source.roomId); return source;
  };
  const summaries = (source: RoomOccupancySource) => events.filter(value => value.socketId === source.socketId && value.event === "chat:room:occupancy").map(value => value.value as RoomOccupancySummary);
  const latest = (source: RoomOccupancySource) => { const value = summaries(source).at(-1); assert(value); assert(isRoomOccupancySummary(value)); return value; };
  const participants = (source: RoomOccupancySource, extra: { cursor?: string; limit?: number; revision?: string } = {}) => {
    const value = manager.participants(source, { roomId: source.roomId, subscriptionId: source.subscriptionId, revision: latest(source).revision, ...extra });
    assert(isRoomParticipantsAcknowledgement(value)); return value;
  };
  const remove = (source: RoomOccupancySource, unexpected = false) => { manager.disconnect(source, unexpected); sources.delete(source.socketId); if (!unexpected) manager.hide(source); manager.refresh(source.roomId); };
  return { manager, clock, roomId, sources, profiles, events, add, remove, latest, summaries, participants, normal,
    lookup(value: typeof lookup) { lookup = value; }, blocks(value: typeof blocks) { blocks = value; }, available(value: boolean) { available = value; }, healthy(value: boolean) { healthy = value; }, revokeSession(value: string) { expiredSession = value; } };
}

test("room occupancy counts distinct consenting accounts and returns only safe viewer-scoped participant projections", async () => {
  const view = fixture(), owner = view.add("Tutor", { roomRole: "owner" }), moderator = view.add("Alex", { roomRole: "moderator" }), member = view.add("Bea"), privateViewer = view.add("Private legal name", { share: false });
  await view.clock.advance(40);
  for (const source of [owner, moderator, member, privateViewer]) assert.equal(view.latest(source).onlineCount, 3);
  assert.equal(view.latest(privateViewer).sharing, false);
  const page = view.participants(privateViewer); assert(page.ok);
  assert.deepEqual(page.participants.map(value => value.displayName), ["Tutor", "Alex", "Bea"]);
  assert.deepEqual(page.participants.map(value => value.roomRole), ["owner", "moderator", "member"]);
  const wire = JSON.stringify(view.events);
  for (const secret of [owner.userId, owner.sessionId, "Private legal name"]) assert(!wire.includes(secret));
  for (const row of page.participants) assert.deepEqual(Object.keys(row).sort(), ["displayName", "isSelf", "participantId", "roomRole"]);
  assert.equal(view.manager.getDiagnostics().queries, 1); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

test("multiple tabs and devices share one account contribution while rooms remain independent", async () => {
  const view = fixture(), first = view.add("Alice"), second = view.add("Alice", { userId: first.userId }), device = view.add("Alice", { userId: first.userId, sessionId: "another-device" }), watcher = view.add("Watcher", { share: false });
  const other = view.add("Alice", { userId: first.userId, room: randomUUID() }); await view.clock.advance(40);
  assert.equal(view.latest(watcher).onlineCount, 1); assert.equal(view.latest(other).onlineCount, 1);
  const firstPage = view.participants(watcher), secondPage = view.participants(other); assert(firstPage.ok && secondPage.ok);
  assert.notEqual(firstPage.participants[0].participantId, secondPage.participants[0].participantId);
  view.remove(first); view.remove(second); await view.clock.advance(40); assert.equal(view.latest(watcher).onlineCount, 1);
  view.remove(device); await view.clock.advance(40); assert.equal(view.latest(watcher).onlineCount, 0); assert.equal(view.latest(other).onlineCount, 1);
  view.remove(watcher); view.remove(other); await view.clock.advance(40);
  assert.equal(view.manager.getDiagnostics().rooms, 0); assert.equal(view.manager.getDiagnostics().subscriptions, 0); assert.equal(view.clock.timers.size, 0); view.manager.stop();
});

test("hidden documents publish nothing and becoming hidden removes the source without another database lookup", async () => {
  const view = fixture(), hidden = view.add("Hidden", { visible: false }), watcher = view.add("Watcher", { share: false }); await view.clock.advance(40);
  assert.equal(view.latest(watcher).onlineCount, 0); assert.equal(view.summaries(hidden).length, 0);
  hidden.visible = true; view.manager.refresh(view.roomId); await view.clock.advance(40); assert.equal(view.latest(watcher).onlineCount, 1);
  const queries = view.manager.getDiagnostics().queries;
  hidden.visible = false; view.manager.hide(hidden); await view.clock.advance(40);
  assert.equal(view.latest(watcher).onlineCount, 0); assert.equal(view.manager.getDiagnostics().queries, queries); view.manager.stop();
});

test("bilateral blocks filter counts and pages while blocked-only and unconsented activity emits no unchanged summary", async () => {
  const view = fixture(), alice = view.add("Alice"), ben = view.add("Ben"), claire = view.add("Claire");
  view.blocks([[alice.userId, ben.userId]]); await view.clock.advance(40);
  assert.equal(view.latest(alice).onlineCount, 2); assert.equal(view.latest(ben).onlineCount, 2); assert.equal(view.latest(claire).onlineCount, 3);
  const alicePage = view.participants(alice), benPage = view.participants(ben); assert(alicePage.ok && benPage.ok);
  assert.deepEqual(alicePage.participants.map(value => value.displayName), ["Alice", "Claire"]);
  assert.deepEqual(benPage.participants.map(value => value.displayName), ["Ben", "Claire"]);
  const aliceCount = view.summaries(alice).length, aliceRevision = view.latest(alice).revision;
  view.remove(ben); await view.clock.advance(40);
  assert.equal(view.summaries(alice).length, aliceCount); assert.equal(view.latest(alice).revision, aliceRevision);
  assert.equal(view.latest(claire).onlineCount, 2);
  const privateViewer = view.add("Do not disclose", { share: false }); await view.clock.advance(40);
  assert.equal(view.summaries(alice).length, aliceCount); view.remove(privateViewer); await view.clock.advance(40);
  assert.equal(view.summaries(alice).length, aliceCount);
  view.add("Ben", { userId: ben.userId }); await view.clock.advance(40); assert.equal(view.summaries(alice).length, aliceCount);
  view.blocks([]); view.manager.invalidateRoom(view.roomId); await view.clock.advance(40);
  assert.equal(view.latest(alice).onlineCount, 3); assert.notEqual(view.latest(alice).revision, aliceRevision); view.manager.stop();
});

test("unchanged leases renew only on the fixed interval and recovery can resend the same authorised revision", async () => {
  const view = fixture(), source = view.add("Alice"); await view.clock.advance(40);
  const initial = view.latest(source), before = view.summaries(source).length;
  await view.clock.advance(10_000); view.manager.refresh(view.roomId, true); await view.clock.advance(40);
  assert.equal(view.summaries(source).length, before);
  await view.clock.advance(20_000); view.manager.refresh(view.roomId, true); await view.clock.advance(40);
  assert.equal(view.summaries(source).length, before + 1); assert.equal(view.latest(source).revision, initial.revision);
  assert(view.latest(source).validUntil > initial.validUntil);
  view.manager.invalidateRoom(view.roomId); await view.clock.advance(40);
  assert.equal(view.latest(source).revision, initial.revision); assert.equal(view.summaries(source).length, before + 2); view.manager.stop();
});

test("participant pages are bounded, complete, deterministic and encrypted to the exact viewer subscription revision", async () => {
  const view = fixture(), viewer = view.add("Viewer", { share: false });
  for (let index = 0; index < 62; index++) view.add(`Participant ${String(index).padStart(2, "0")}`);
  await view.clock.advance(40); const first = view.participants(viewer); assert(first.ok && first.nextCursor);
  assert.equal(first.onlineCount, 62); assert.equal(first.participants.length, 50);
  const second = view.participants(viewer, { cursor: first.nextCursor }); assert(second.ok); assert.equal(second.participants.length, 12); assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.participants, ...second.participants].map(value => value.participantId)).size, 62);
  const another = view.add("Another viewer", { share: false }); await view.clock.advance(40);
  assert.deepEqual(view.participants(another, { cursor: first.nextCursor }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(view.participants(viewer, { cursor: first.nextCursor.slice(0, -2) + "xx" }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(view.participants(viewer, { revision: "0" }), { ok: false, code: "STALE" });
  const decoded = Buffer.from(first.nextCursor, "base64url").toString("utf8"); assert(!decoded.includes(viewer.userId)); assert(!decoded.includes(viewer.sessionId)); view.manager.stop();
});

test("unexpected disconnect has one bounded grace timer and its expiry cannot remove a replacement device", async () => {
  const view = fixture(), alice = view.add("Alice"), watcher = view.add("Watcher", { share: false }); await view.clock.advance(40);
  view.remove(alice, true); await view.clock.advance(40); assert.equal(view.latest(watcher).onlineCount, 1); assert.equal(view.manager.getDiagnostics().graces, 1);
  await view.clock.advance(5_000); const replacement = view.add("Alice", { userId: alice.userId, sessionId: "replacement-session" }); await view.clock.advance(40);
  await view.clock.advance(2_500); assert.equal(view.latest(watcher).onlineCount, 1); assert.equal(view.manager.getDiagnostics().graces, 0);
  view.remove(replacement, true); await view.clock.advance(7_500 + 40); assert.equal(view.latest(watcher).onlineCount, 0);
  assert.equal(view.clock.timers.size, 1, "The remaining live viewer owns the shared renewal schedule."); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

test("consent withdrawal, session revocation and explicit security removal do not retain disconnect grace", async () => {
  for (const reason of ["consent", "session", "security"] as const) {
    const view = fixture(), alice = view.add("Alice"), watcher = view.add("Watcher", { share: false }); await view.clock.advance(40);
    if (reason === "security") alice.noGrace = true;
    view.remove(alice, true); await view.clock.advance(40);
    if (reason === "consent") { view.profiles.get(alice.userId)!.share = false; view.manager.invalidateUser(alice.userId); }
    if (reason === "session") { view.revokeSession(alice.sessionId); view.manager.invalidateSession(alice.sessionId); }
    await view.clock.advance(40); assert.equal(view.latest(watcher).onlineCount, 0); assert.equal(view.manager.getDiagnostics().graces, 0);
    assert.equal(view.clock.timers.size, 1, "A live authorised viewer retains one shared renewal timer."); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
  }
});

test("stale authority work cannot restore a withdrawn preference and one dirty room remains bounded during lookup", async () => {
  const view = fixture(), source = view.add("Alice"), held = deferred<RoomOccupancySnapshot | null>();
  let calls = 0, original: RoomOccupancySnapshot | null = null;
  view.lookup(async (room, candidates) => { calls++; if (calls === 1) { original = await view.normal(room, candidates); return held.promise; } return view.normal(room, candidates); });
  await view.clock.advance(40); assert.equal(view.manager.getDiagnostics().active, 1);
  view.profiles.get(source.userId)!.share = false; view.manager.invalidateRoom(view.roomId);
  for (let index = 0; index < 100; index++) view.manager.refresh(view.roomId);
  assert.equal(view.manager.getDiagnostics().pending, 1); held.resolve(original); await flush(); await view.clock.advance(40);
  assert.equal(view.latest(source).sharing, false); assert.equal(view.latest(source).onlineCount, 0);
  assert(view.summaries(source).every(value => !value.sharing)); assert.equal(view.manager.getDiagnostics().maximumActive, 1); view.manager.stop();
});

test("lookup timeout and disposal clear timers and fence late results without creating more active operations", async () => {
  const view = fixture(), source = view.add("Alice"), held = deferred<RoomOccupancySnapshot | null>();
  view.lookup(() => held.promise); await view.clock.advance(40); await view.clock.advance(2_500);
  assert.equal(view.manager.getDiagnostics().active, 1); assert.equal(view.summaries(source).length, 0);
  assert.equal(view.clock.timers.size, 1, "The bounded room renewal remains available after a lookup timeout."); view.manager.stop(); held.resolve(await view.normal(view.roomId, [source])); await flush();
  assert.equal(view.manager.getDiagnostics().active, 0); assert.equal(view.manager.getDiagnostics().rooms, 0); assert.equal(view.manager.getDiagnostics().graces, 0);
  assert.equal(view.clock.timers.size, 0); assert.equal(view.summaries(source).length, 0);
});

test("room lifecycle and listener failures conceal supplementary occupancy without any message-history operation", async () => {
  const view = fixture(), source = view.add("Alice"); await view.clock.advance(40);
  view.available(false); view.manager.invalidateRoom(view.roomId); await view.clock.advance(40);
  assert.equal(view.events.at(-1)?.event, "chat:room:occupancy-unavailable"); assert.deepEqual(view.participants(source), { ok: false, code: "UNAVAILABLE" });
  view.available(true); view.manager.refresh(view.roomId, true); await view.clock.advance(40); assert.equal(view.latest(source).onlineCount, 1);
  view.healthy(false); view.manager.invalidateAll(); await view.clock.advance(40); assert.equal(view.events.at(-1)?.event, "chat:room:occupancy-unavailable");
  view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

test("capacity exhaustion reports complete temporary unavailability and never publishes a partial room count", async () => {
  const view = fixture(), first = view.add("Person 0");
  for (let index = 1; index < 1_001; index++) view.add(`Person ${index}`);
  await view.clock.advance(40);
  assert.equal(view.manager.getDiagnostics().queries, 0); assert.equal(view.summaries(first).length, 0);
  assert.deepEqual(view.manager.participants(first, { roomId: first.roomId, subscriptionId: first.subscriptionId, revision: "0" }), { ok: false, code: "UNAVAILABLE" });
  view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

for (const size of [3, 10, 25, 50]) {
  test(`${size} connection and departure bursts use one batched lookup, counts only and bounded cleanup`, async () => {
    const view = fixture(), sources = Array.from({ length: size }, (_, index) => view.add(`Person ${index}`));
    await view.clock.advance(40);
    for (const source of sources) assert.equal(view.latest(source).onlineCount, size);
    assert.equal(view.manager.getDiagnostics().queries, 1); assert.equal(view.manager.getDiagnostics().maximumActive, 1);
    assert.equal(view.events.length, size); assert(view.events.every(value => value.event === "chat:room:occupancy"));
    for (const source of sources) view.remove(source); await view.clock.advance(40);
    const final = view.manager.getDiagnostics(); assert.equal(final.rooms, 0); assert.equal(final.pending, 0); assert.equal(final.active, 0); assert.equal(final.graces, 0); assert.equal(final.subscriptions, 0); assert.equal(final.expiryEntries, 0); assert.equal(final.timerCount, 0);
    assert.equal(view.clock.timers.size, 0); view.manager.stop();
  });
}

function subscriptionFixture() {
  const clock = new Clock(); clock.time = Date.now();
  const roomId = randomUUID(), shares = new Map<string, boolean>(), events: { socketId: string; event: string; value: unknown }[] = [];
  let blocks: readonly (readonly [string, string])[] = [];
  const revokedSessions = new Set<string>();
  const manager = createRoomSubscriptionManager({ now: clock.now, occupancyClock: clock, isHealthy: () => true,
    lookup: async (_room, _user, sessionId) => revokedSessions.has(sessionId) ? null : ({ role: "student", fence: "admission|1|0", sessionExpiresAt: clock.now() + 600_000, expiresAt: null, visibilityKey: "blocks", visibleSequence: "0", canSend: true, relatedUserIds: [] }),
    occupancyLookup: async (_room, candidates) => ({ members: [...new Set(candidates.map(value => value.userId))].map(userId => ({ userId, shareRoomPresence: shares.get(userId) === true, displayName: shares.get(userId) ? "Approved member" : null, roomRole: "member" })),
      grants: candidates.filter(value => !revokedSessions.has(value.sessionId)).map(value => ({ ...value, sessionExpiresAt: clock.now() + 600_000 })), blockedPairs: blocks, expiresAt: null }),
    async join() {}, async leave() {}, emit(socketId, event, value) { events.push({ socketId, event, value }); } });
  const add = async (userId: string, share = false) => {
    const socketId = randomUUID(), sessionId = randomUUID(), scope = { roomId, subscriptionId: randomUUID() }; let current = true;
    shares.set(userId, share);
    const release = manager.register({ socketId, userId, sessionId, role: "student", isCurrent: () => current });
    assert.deepEqual(await new Promise<RoomSubscriptionAcknowledgement>(done => manager.subscribe(socketId, scope, done)), { ok: true, ...scope });
    return { socketId, sessionId, userId, scope, release, disconnect() { current = false; release(true); } };
  };
  const latest = (socketId: string) => { const event = events.filter(value => value.socketId === socketId && value.event === "chat:room:occupancy").at(-1); assert(event && isRoomOccupancySummary(event.value)); return event.value; };
  const participants = (socketId: string, input: unknown) => { let result: RoomParticipantsAcknowledgement | undefined; manager.participants(socketId, input, (value: RoomParticipantsAcknowledgement) => { result = value; }); assert(result); return result; };
  return { manager, clock, roomId, shares, events, add, latest, participants, blocks(value: typeof blocks) { blocks = value; }, revokeSession(value: string) { revokedSessions.add(value); } };
}

test("existing room subscriptions require strict current visibility and scope; privacy invalidation never requests message history", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const member = await view.add("authenticated-private-account");
  assert.equal(view.manager.getOccupancyDiagnostics().queries, 0);
  view.manager.visibility(member.socketId, { ...member.scope, visible: true, userId: "spoofed" }); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, 0);
  view.manager.visibility(member.socketId, { ...member.scope, visible: true }); await view.clock.advance(40);
  assert.equal(view.latest(member.socketId).sharing, false); assert.equal(view.latest(member.socketId).onlineCount, 0);
  const revision = view.latest(member.socketId).revision;
  assert.deepEqual(view.participants(member.socketId, { ...member.scope, revision, limit: 51 }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(view.participants(member.socketId, { ...member.scope, subscriptionId: randomUUID(), revision }), { ok: false, code: "NOT_AVAILABLE" });
  const before = view.manager.getDiagnostics().queries, messageEvents = view.events.filter(value => value.event === "chat:room:changed").length;
  view.shares.set(member.userId, true); view.manager.invalidateOccupancyUser(member.userId); await view.clock.advance(40);
  assert.equal(view.latest(member.socketId).onlineCount, 1); assert.equal(view.latest(member.socketId).sharing, true);
  assert.equal(view.manager.getDiagnostics().queries, before); assert.equal(view.events.filter(value => value.event === "chat:room:changed").length, messageEvents);
  const page = view.participants(member.socketId, { ...member.scope, revision: view.latest(member.socketId).revision }); assert(page.ok); assert.equal(page.participants[0].isSelf, true);
  const occupancyQueries = view.manager.getOccupancyDiagnostics().queries;
  view.manager.changed(view.roomId); await new Promise(done => setTimeout(done, 70)); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, occupancyQueries, "Ordinary message checks reuse the current occupancy lease.");
  view.manager.visibility(member.socketId, { ...member.scope, visible: false }); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().subscriptions, 0); member.release();
});

test("registered source teardown retains only bounded unexpected grace and session invalidation removes it immediately", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const owner = await view.add("consenting-account", true), watcher = await view.add("watcher");
  for (const member of [owner, watcher]) view.manager.visibility(member.socketId, { ...member.scope, visible: true });
  await view.clock.advance(40); assert.equal(view.latest(watcher.socketId).onlineCount, 1);
  owner.disconnect(); await view.clock.advance(40);
  assert.equal(view.manager.getDiagnostics().sources, 1); assert.equal(view.manager.getOccupancyDiagnostics().graces, 1);
  view.manager.invalidateSession(owner.sessionId); await view.clock.advance(40);
  assert.equal(view.latest(watcher.socketId).onlineCount, 0); assert.equal(view.manager.getOccupancyDiagnostics().graces, 0);
  watcher.release(); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().rooms, 0); assert.equal(view.manager.getOccupancyDiagnostics().timerCount, 0);
});

test("participant action floods are bounded while hiding is always processed and messaging admission remains intact", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const member = await view.add("consenting-account", true); view.manager.visibility(member.socketId, { ...member.scope, visible: true }); await view.clock.advance(40);
  const input = { ...member.scope, revision: view.latest(member.socketId).revision };
  let limited = 0;
  for (let index = 0; index < 40; index++) { const result = view.participants(member.socketId, input); if (!result.ok && result.code === "RATE_LIMITED") limited++; }
  assert(limited >= 28); assert.equal(view.manager.getDiagnostics().subscriptions, 1);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, 1);
  view.manager.visibility(member.socketId, { ...member.scope, visible: false }); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().subscriptions, 0); assert.equal(view.manager.getOccupancyDiagnostics().rooms, 0); member.release();
});

test("an explicit visible resynchronisation advances only its own revision within the cached lease and stales old cursors", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const first = await view.add("first-consenting-account", true), second = await view.add("second-consenting-account", true), watcher = await view.add("private-watcher");
  for (const member of [first, second, watcher]) view.manager.visibility(member.socketId, { ...member.scope, visible: true });
  await view.clock.advance(40);
  const previous = view.latest(first.socketId), other = view.latest(watcher.socketId);
  const page = view.participants(first.socketId, { ...first.scope, revision: previous.revision, limit: 1 }); assert(page.ok && page.nextCursor);
  const otherEvents = view.events.filter(value => value.socketId === watcher.socketId).length;
  const queries = view.manager.getOccupancyDiagnostics().queries;
  view.manager.visibility(first.socketId, { ...first.scope, visible: true }); await view.clock.advance(40);
  const next = view.latest(first.socketId);
  assert(BigInt(next.revision) > BigInt(previous.revision));
  assert.equal(next.validUntil, previous.validUntil); assert.equal(next.onlineCount, previous.onlineCount); assert.equal(next.sharing, previous.sharing);
  assert.deepEqual(view.participants(first.socketId, { ...first.scope, revision: previous.revision, cursor: page.nextCursor, limit: 1 }), { ok: false, code: "STALE" });
  assert.deepEqual(view.participants(first.socketId, { ...first.scope, revision: next.revision, cursor: page.nextCursor, limit: 1 }), { ok: false, code: "INVALID_INPUT" });
  assert.deepEqual(view.latest(watcher.socketId), other); assert.equal(view.events.filter(value => value.socketId === watcher.socketId).length, otherEvents);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, queries); assert.equal(view.manager.getOccupancyDiagnostics().active, 0); assert.equal(view.manager.getOccupancyDiagnostics().timerCount, 1);
});

test("R12 hidden arrival cannot change a full authorised page acknowledgement or an existing cursor", async () => {
  const view = fixture(), alice = view.add("Alice"), claire = view.add("Claire");
  view.blocks([[alice.userId, "private-account-Bob"]]); await view.clock.advance(40);
  const before = view.participants(alice, { limit: 1 }); assert(before.ok && before.nextCursor);
  const events = view.events.filter(value => value.socketId === alice.socketId).length;
  await view.clock.advance(5_000); view.add("Bob"); await view.clock.advance(40);
  try {
    const after = view.participants(alice, { limit: 1 }); assert(after.ok);
    assert.deepEqual({ ...after, nextCursor: null }, { ...before, nextCursor: null });
    const remaining = view.participants(alice, { revision: before.revision, cursor: before.nextCursor, limit: 1 }); assert(remaining.ok);
    assert.equal(remaining.validUntil, before.validUntil); assert.equal(remaining.participants.length, 1);
    assert.equal(view.events.filter(value => value.socketId === alice.socketId).length, events);
    assert.equal(view.latest(claire).onlineCount, 3);
  } finally { view.manager.stop(); }
});

test("R13 an idle authorised viewer renews automatically before its outstanding lease expires", async () => {
  const view = fixture(), alice = view.add("Alice"); alice.sessionExpiresAt = view.clock.now() + 600_000;
  await view.clock.advance(40); const initial = view.latest(alice);
  await view.clock.advance(50_000);
  try { assert(view.latest(alice).validUntil > view.clock.now()); assert(view.latest(alice).validUntil > initial.validUntil); }
  finally { view.manager.stop(); }
});

test("R13 a T25 population publication cannot suppress the independent T30 lease renewal", async () => {
  const view = fixture(), alice = view.add("Alice"), ben = view.add("Ben"); await view.clock.advance(40);
  const original = view.latest(alice).validUntil;
  await view.clock.advance(25_000); view.remove(ben); await view.clock.advance(40);
  assert.equal(view.latest(alice).onlineCount, 1);
  await view.clock.advance(5_000); view.manager.refresh(view.roomId); await view.clock.advance(40);
  await view.clock.advance(20_000);
  try { assert(view.latest(alice).validUntil > original); assert(view.latest(alice).validUntil > view.clock.now()); }
  finally { view.manager.stop(); }
});

test("R12 targeted consent withdrawal preserves every observable field for an unaffected blocked viewer", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const alice = await view.add("Alice", true), bob = await view.add("Bob", true), claire = await view.add("Claire", true);
  view.blocks([[alice.userId, bob.userId]]);
  for (const member of [alice, bob, claire]) view.manager.visibility(member.socketId, { ...member.scope, visible: true });
  await view.clock.advance(40);
  const summary = view.latest(alice.socketId), before = view.participants(alice.socketId, { ...alice.scope, revision: summary.revision }); assert(before.ok);
  const events = view.events.filter(value => value.socketId === alice.socketId).length;
  view.shares.set(bob.userId, false); view.manager.invalidateOccupancyUser(bob.userId);
  assert.deepEqual(view.participants(alice.socketId, { ...alice.scope, revision: summary.revision }), before);
  await view.clock.advance(40);
  assert.deepEqual(view.participants(alice.socketId, { ...alice.scope, revision: summary.revision }), before);
  assert.equal(view.events.filter(value => value.socketId === alice.socketId).length, events);
  assert.equal(view.latest(claire.socketId).onlineCount, 2); assert.equal(view.latest(bob.socketId).sharing, false);
});

test("R12 one revoked session does not signal hidden activity or remove another eligible source for that account", async t => {
  const view = subscriptionFixture(); t.after(() => view.manager.stop());
  const alice = await view.add("Alice", true), bob = await view.add("Bob", true), device = await view.add("Bob", true), claire = await view.add("Claire", true);
  view.blocks([[alice.userId, bob.userId]]);
  for (const member of [alice, bob, device, claire]) view.manager.visibility(member.socketId, { ...member.scope, visible: true });
  await view.clock.advance(40);
  const before = view.latest(alice.socketId), page = view.participants(alice.socketId, { ...alice.scope, revision: before.revision }); assert(page.ok);
  const events = view.events.filter(value => value.socketId === alice.socketId).length;
  view.revokeSession(bob.sessionId); view.manager.invalidateSession(bob.sessionId);
  assert.deepEqual(view.participants(alice.socketId, { ...alice.scope, revision: before.revision }), page);
  await view.clock.advance(40);
  assert.deepEqual(view.participants(alice.socketId, { ...alice.scope, revision: before.revision }), page);
  assert.equal(view.events.filter(value => value.socketId === alice.socketId).length, events);
  assert.equal(view.latest(claire.socketId).onlineCount, 3); assert.equal(view.latest(device.socketId).onlineCount, 2);
});

for (const traffic of ["idle", "frequent unchanged checks"] as const) {
  test(`R13 five complete lease cycles remain available in ${traffic} rooms without lookup amplification`, async () => {
    const view = fixture(), alice = view.add("Alice"), claire = view.add("Claire");
    for (const source of [alice, claire]) source.sessionExpiresAt = view.clock.now() + 600_000;
    await view.clock.advance(40); const revision = view.latest(alice).revision;
    for (let second = 1; second <= 225; second++) {
      if (traffic !== "idle" && second % 2 === 0) view.manager.refresh(view.roomId);
      await view.clock.advance(1_000);
      assert(view.latest(alice).validUntil > view.clock.now()); assert(view.latest(claire).validUntil > view.clock.now());
      assert.equal(view.latest(alice).revision, revision);
    }
    assert.equal(view.events.filter(value => value.event === "chat:room:occupancy-unavailable").length, 0);
    assert.equal(view.manager.getDiagnostics().queries, 8, "One initial snapshot plus seven shared fixed-boundary renewals.");
    assert.equal(view.manager.getDiagnostics().maximumActive, 1); assert.equal(view.manager.getDiagnostics().pending, 0);
    assert.equal(view.clock.timers.size, 1); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
  });
}

test("R13 a real ordinary permission check at T20 cannot move occupancy past its original expiry", async t => {
  const view = subscriptionFixture(); view.clock.time = Math.floor(view.clock.time / 30_000) * 30_000;
  t.after(() => view.manager.stop()); const source = await view.add("Alice", true);
  view.manager.visibility(source.socketId, { ...source.scope, visible: true }); await view.clock.advance(40);
  const first = view.latest(source.socketId), queries = view.manager.getOccupancyDiagnostics().queries;
  await view.clock.advance(20_000); view.manager.changed(view.roomId);
  await new Promise<RoomSubscriptionAcknowledgement>(done => view.manager.subscribe(source.socketId, source.scope, done)); await view.clock.advance(40);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, queries);
  await view.clock.advance(30_000);
  assert(view.latest(source.socketId).validUntil > view.clock.now()); assert(view.latest(source.socketId).validUntil > first.validUntil);
  assert.equal(view.manager.getOccupancyDiagnostics().queries, queries + 1);
});

test("R13 staggered viewers and churn share the public renewal grid while their published deadlines stay independent", async () => {
  const view = fixture(), alice = view.add("Alice"); alice.sessionExpiresAt = view.clock.now() + 600_000;
  await view.clock.advance(40); const first = view.latest(alice);
  await view.clock.advance(5_000); const claire = view.add("Claire"); claire.sessionExpiresAt = view.clock.now() + 600_000;
  await view.clock.advance(40); assert.equal(view.latest(alice).validUntil, first.validUntil); assert.equal(view.latest(claire).validUntil, first.validUntil);
  for (let cycle = 0; cycle < 5; cycle++) {
    const transient = view.add(`Transient ${cycle}`, { share: false }); await view.clock.advance(40);
    view.remove(transient); await view.clock.advance(30_000);
    assert(view.latest(alice).validUntil > view.clock.now()); assert(view.latest(claire).validUntil > view.clock.now());
    assert.equal(view.latest(alice).validUntil, view.latest(claire).validUntil);
  }
  assert.equal(view.events.filter(value => value.event === "chat:room:occupancy-unavailable" && (value.socketId === alice.socketId || value.socketId === claire.socketId)).length, 0);
  assert(view.manager.getDiagnostics().queries <= 13); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

test("R13 a slow successful renewal keeps the old lease available and publishes a fresh bounded deadline before expiry", async () => {
  const view = fixture(), alice = view.add("Alice"), held = deferred<RoomOccupancySnapshot | null>();
  alice.sessionExpiresAt = view.clock.now() + 600_000; await view.clock.advance(40);
  let snapshot: RoomOccupancySnapshot | null = null;
  view.lookup(async (room, candidates) => { snapshot = await view.normal(room, candidates); return held.promise; });
  const old = view.latest(alice); await view.clock.advance(30_000);
  assert.equal(view.manager.getDiagnostics().active, 1); assert(view.latest(alice).validUntil > view.clock.now());
  await view.clock.advance(2_000); assert(view.latest(alice).validUntil > view.clock.now());
  held.resolve(snapshot); await flush();
  assert(view.latest(alice).validUntil > old.validUntil); assert(view.latest(alice).validUntil <= view.clock.now() + 45_000);
  assert.equal(view.events.filter(value => value.event === "chat:room:occupancy-unavailable").length, 0);
  view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

test("R13 renewal failure preserves only existing valid proof and becomes unavailable at its actual deadline", async () => {
  const view = fixture(), alice = view.add("Alice"); await view.clock.advance(40);
  const first = view.latest(alice), page = view.participants(alice); assert(page.ok);
  view.lookup(async () => { throw new Error("Controlled renewal failure"); });
  await view.clock.advance(30_000);
  assert.deepEqual(view.participants(alice), page); assert.equal(view.latest(alice).validUntil, first.validUntil);
  assert.equal(view.events.filter(value => value.event === "chat:room:occupancy-unavailable").length, 0);
  await view.clock.advance(15_000);
  assert.deepEqual(view.participants(alice), { ok: false, code: "UNAVAILABLE" });
  assert.equal(view.events.at(-1)?.event, "chat:room:occupancy-unavailable"); assert.equal(view.manager.getDiagnostics().queries, 2);
  view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});

for (const boundary of ["session", "room"] as const) {
  test(`R13 ${boundary} expiry during renewal retires the view and fences its late successful result`, async () => {
    const view = fixture(), alice = view.add("Alice"), held = deferred<RoomOccupancySnapshot | null>();
    const expires = view.clock.now() + 31_000;
    if (boundary === "session") alice.sessionExpiresAt = expires; else alice.expiresAt = expires;
    await view.clock.advance(40);
    let snapshot: RoomOccupancySnapshot | null = null;
    view.lookup(async (room, candidates) => { snapshot = await view.normal(room, candidates); return held.promise; });
    await view.clock.advance(30_000); assert.equal(view.manager.getDiagnostics().active, 1);
    await view.clock.advance(960); assert.equal(view.events.at(-1)?.event, "chat:room:occupancy-unavailable");
    held.resolve(snapshot); await flush(); await view.clock.advance(60_000);
    assert.deepEqual(view.participants(alice), { ok: false, code: "UNAVAILABLE" });
    assert.equal(view.manager.getDiagnostics().rooms, 0); assert.equal(view.manager.getDiagnostics().active, 0); assert.equal(view.clock.timers.size, 0); view.manager.stop();
  });
}

test("R22 absent-member churn preserves initial occupancy work and fixed-boundary authority renewal", async () => {
  const view = fixture();
  view.lookup(async (room, candidates) => {
    const snapshot = await view.normal(room, candidates);
    await new Promise<void>(resolve => { view.clock.setTimeout(resolve, 150); }); return snapshot;
  });
  const alice = view.add("Alice"), watcher = view.add("Watcher", { share: false });
  for (let index = 0; index < 100; index++) { view.manager.invalidateMembership(view.roomId, `absent-initial-member-${index}`); await view.clock.advance(100); }
  assert.equal(view.latest(watcher).onlineCount, 1); assert(view.summaries(watcher).length > 0);
  const initialDeadline = view.latest(watcher).validUntil, initialEvents = view.events.length;
  await view.clock.advance(19_900);
  for (let index = 0; index < 100; index++) { view.manager.invalidateMembership(view.roomId, `absent-renewal-member-${index}`); await view.clock.advance(100); }
  assert(view.latest(watcher).validUntil > initialDeadline, "Unrelated member churn cannot replace every in-flight 150ms authority renewal.");
  assert.equal(view.manager.getDiagnostics().queries, 2, "Only initial and fixed-boundary renewal queries are necessary.");
  assert(!view.events.slice(initialEvents).some(event => event.event === "chat:room:occupancy-unavailable"));
  view.remove(alice); view.remove(watcher); await view.clock.advance(40); view.manager.stop();
  assert.equal(view.clock.timers.size, 0); assert.equal(view.manager.getDiagnostics().active, 0);
});

test("R22 captured initial candidates remain security subjects after their live source disappears", async () => {
  const view = fixture(), alice = view.add("Alice"), watcher = view.add("Watcher", { share: false }), held = deferred<RoomOccupancySnapshot | null>();
  let snapshot: RoomOccupancySnapshot | null = null;
  view.lookup(async (room, candidates) => { snapshot = await view.normal(room, candidates); return held.promise; });
  await view.clock.advance(40); assert.equal(view.manager.getDiagnostics().active, 1);
  // There is no cached grant yet. The old query nevertheless captured Alice;
  // the exact membership fence must remember that subject until it finishes.
  view.sources.delete(alice.socketId); view.manager.invalidateMembership(view.roomId, alice.userId);
  held.resolve(snapshot); await flush();
  assert(view.summaries(watcher).every(summary => summary.onlineCount === 0), "Neither the retired result nor a follow-up may restore the withdrawn participant.");
  view.lookup(view.normal); await view.clock.advance(40);
  assert.equal(view.latest(watcher).onlineCount, 0);
  const page = view.participants(watcher); assert(page.ok); assert.equal(page.participants.length, 0);
  view.remove(watcher); await view.clock.advance(40); view.manager.stop(); assert.equal(view.clock.timers.size, 0);
});
