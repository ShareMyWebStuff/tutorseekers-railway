import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingManager, type RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import { isRoomTypingChanged, type RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { createRoomTypingController } from "../src/components/chat-messages/room-typing-controller";
import type { RoomOccupancySource } from "../src/components/chat-messages/room-occupancy-controller";
import type { TypingClock } from "../src/lib/messaging/client/typing-state";
import { createRoomOccupancyManager, type RoomOccupancySource as ServerOccupancySource } from "../realtime/src/messaging/room-occupancy";

const roomId = "31000000-0000-4000-8000-000000000001";
const subscription = (index: number) => `32000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
type Timer = ReturnType<TypingClock["setTimeout"]>;
type Source = { -readonly [Field in keyof RoomTypingSource]: RoomTypingSource[Field] };

/** One deterministic clock drives the actual server and client implementations. */
class Clock implements TypingClock {
  time = 1_000;
  private serial = 0;
  readonly tasks = new Map<Timer, { at: number; run(): void }>();
  now = () => this.time;
  setTimeout = (run: () => void, delay: number): Timer => {
    const id = ++this.serial as unknown as Timer;
    this.tasks.set(id, { at: this.time + Math.max(0, delay), run });
    return id;
  };
  clearTimeout = (id: Timer) => { this.tasks.delete(id); };
  advance(delay: number) {
    const target = this.time + delay;
    for (let turns = 0; ; turns++) {
      assert(turns < 100_000, "owned scheduled work must make progress");
      const next = [...this.tasks].sort((a, b) => a[1].at - b[1].at || Number(a[0]) - Number(b[0]))[0];
      if (!next || next[1].at > target) break;
      this.time = next[1].at;
      this.tasks.delete(next[0]);
      next[1].run();
    }
    this.time = target;
  }
}

function fixture(names: readonly string[] = ["Sarah", "James", "Claire"]) {
  const clock = new Clock();
  const live = new Map<string, Source>(), current = new Set<string>(), labels = new Map<string, string>();
  const clients = new Map<string, ReturnType<typeof createRoomTypingController>>();
  const dropped = new Set<string>(), events: { socketId: string; value: RoomTypingChanged }[] = [];
  const scope = (source: Source): RoomOccupancySource => ({ roomId: source.roomId, subscriptionId: source.subscriptionId, scope: 1 });
  const manager = createRoomTypingManager({ clock, source: id => live.get(id), sources: id => [...live.values()].filter(source => source.roomId === id),
    isHealthy: () => true,
    emit(socketId, _event, value) {
      assert(isRoomTypingChanged(value));
      events.push({ socketId, value });
      if (!dropped.has(socketId)) clients.get(socketId)?.receive(value, scope(live.get(socketId)!));
    },
  });
  function add(userId: string, displayName: string, sessionExpiresAt = 300_000): Source {
    const index = live.size + 1, socketId = "expiry-socket-" + index;
    current.add(socketId); labels.set(userId, displayName);
    const source: Source = { socketId, userId, sessionId: "expiry-session-" + index, roomId, subscriptionId: subscription(index), fence: "admission-1",
      canSend: true, sessionExpiresAt, expiresAt: null, stamp: { revision: BigInt(0) }, current: () => current.has(socketId) };
    live.set(socketId, source);
    const client = createRoomTypingController({ publish: () => true }, clock);
    client.context(scope(source), true, true); clients.set(socketId, client);
    return source;
  }
  const sources = names.map((name, index) => add("expiry-user-" + index, name));
  function snapshot(overrides: Partial<RoomOccupancySnapshot> = {}): RoomOccupancySnapshot {
    return { members: [...labels].map(([userId, displayName]) => ({ userId, displayName, shareRoomPresence: true, shareRoomTyping: true, roomRole: "member" })),
      grants: [...live.values()].map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: source.canSend })),
      blockedPairs: [], expiresAt: null, ...overrides };
  }
  const grant = (overrides: Partial<RoomOccupancySnapshot> = {}, observedAt = clock.now()) => { manager.updateRoom(roomId, snapshot(overrides), observedAt); clock.advance(40); };
  const start = (source: Source) => {
    let accepted = false;
    manager.start(source.socketId, { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId }, (value: { ok: boolean }) => { accepted = value.ok; });
    assert(accepted, "fixture activity must be authorised");
  };
  const frames = (source: Source) => events.filter(event => event.socketId === source.socketId).map(event => event.value);
  const last = (source: Source) => frames(source).at(-1)!;
  const client = (source: Source) => clients.get(source.socketId)!;
  const to = (time: number) => { assert(time >= clock.now()); clock.advance(time - clock.now()); };
  const close = () => {
    for (const value of clients.values()) value.dispose();
    manager.stop();
    const diagnostics = manager.getDiagnostics();
    for (const name of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes", "projectionCharacters"] as const) assert.equal(diagnostics[name], 0, name);
    assert.equal(clock.tasks.size, 0, "all client and server scheduled work is released");
    clients.clear(); live.clear(); current.clear(); labels.clear(); dropped.clear(); events.length = 0;
  };
  return { clock, sources, live, current, labels, clients, manager, scope, add, snapshot, grant, start, frames, last, client, to, close, dropped };
}

test("R17 independent Sarah/James/Claire reproduction clears Sarah at her session deadline when correction is lost", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources;
  sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  assert.equal(f.client(claire).getSnapshot().wording, "James and Sarah are typing…");
  const original = f.last(claire);
  f.dropped.add(claire.socketId);
  f.to(2_540);
  assert.deepEqual(f.last(claire).displayNames, ["James"], "the server has removed the expired source");
  assert.equal(f.client(claire).getSnapshot().wording, "", "a lost correcting update cannot retain Sarah beyond her session");
  assert.equal(f.client(claire).getSnapshot().announcement, "");
  assert.equal(original.validUntil, 2_500, "the combined frame uses the earliest visible account authority deadline");
});

test("R17 different genuine activity deadlines do not let a later editor extend an earlier participant", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources;
  f.grant(); f.start(sarah); f.clock.advance(40);
  f.to(3_040); f.start(james); f.clock.advance(40);
  assert.equal(f.last(claire).validUntil, 9_040);
  f.dropped.add(claire.socketId); f.to(9_080);
  assert.deepEqual(f.last(claire).displayNames, ["James"]);
  assert.equal(f.client(claire).getSnapshot().wording, "");
});

test("R17 staggered session expiry yields fresh permitted replacements without extending a previous frame", t => {
  const f = fixture(["Sarah", "James", "Claire", "Viewer"]); t.after(f.close);
  const [sarah, james, claire, viewer] = f.sources;
  sarah.sessionExpiresAt = 2_500; james.sessionExpiresAt = 4_000; claire.sessionExpiresAt = 6_000;
  f.grant(); for (const source of [sarah, james, claire]) f.start(source); f.clock.advance(40);
  assert.equal(f.last(viewer).validUntil, 2_500);
  f.to(2_540);
  assert.deepEqual(f.last(viewer).displayNames, ["Claire", "James"]);
  assert.equal(f.client(viewer).getSnapshot().wording, "Claire and James are typing…");
  assert.equal(f.last(viewer).validUntil, 4_000);
  f.to(4_040); assert.equal(f.client(viewer).getSnapshot().wording, "Claire is typing…");
  assert.equal(f.last(viewer).validUntil, 6_000);
  f.to(6_040); assert.equal(f.client(viewer).getSnapshot().wording, "");
});

test("R17 an expired delayed server frame cannot create an indicator even when its revision was never received", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.dropped.add(claire.socketId); f.start(sarah); f.start(james); f.clock.advance(40);
  const delayed = f.last(claire);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  f.to(2_540); f.client(claire).receive(delayed);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  f.client(claire).receive(f.last(claire));
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
});

test("R17 out-of-order correction and duplicate frames cannot restore Sarah or renew an old deadline", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  const original = f.last(claire);
  f.to(2_000); f.client(claire).receive({ ...original, validUntil: 99_000 });
  f.to(2_540); const corrected = f.last(claire);
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
  f.client(claire).receive(original);
  f.client(claire).receive({ ...original, validUntil: 99_000 });
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
  f.dropped.add(claire.socketId); f.to(corrected.validUntil);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  f.client(claire).receive(corrected); assert.equal(f.client(claire).getSnapshot().wording, "");
});

test("R17 a surviving participant's refresh creates a fresh frame without restoring an expired participant", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  f.dropped.add(claire.socketId); f.to(2_540);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  f.dropped.delete(claire.socketId); f.to(3_040); f.start(james); f.clock.advance(40);
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
  assert.equal(f.last(claire).validUntil, 11_040);
});

test("R17 permanent disconnect removes only that source and supplies a timely authorised replacement", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  f.manager.forget(sarah); f.current.delete(sarah.socketId); f.live.delete(sarah.socketId); f.clock.advance(40);
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
  assert.equal(f.manager.getDiagnostics().sources, 1);
  f.grant(); assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
});

for (const reason of ["typing consent", "room presence", "bilateral block", "posting authority", "membership"] as const) {
  test(`R17 ${reason} removal cannot remain in a subsequent authorised combined frame`, t => {
    const f = fixture(); t.after(f.close);
    const [sarah, james, claire] = f.sources;
    f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
    let snapshot = f.snapshot();
    if (reason === "typing consent") snapshot = { ...snapshot, members: snapshot.members.map(member => member.userId === sarah.userId ? { ...member, shareRoomTyping: false } : member) };
    if (reason === "room presence") snapshot = { ...snapshot, members: snapshot.members.map(member => member.userId === sarah.userId ? { ...member, shareRoomPresence: false } : member) };
    if (reason === "bilateral block") snapshot = { ...snapshot, blockedPairs: [[claire.userId, sarah.userId]] };
    if (reason === "posting authority") { sarah.canSend = false; snapshot = { ...snapshot, grants: snapshot.grants.map(grant => grant.userId === sarah.userId ? { ...grant, canSend: false } : grant) }; }
    if (reason === "membership") snapshot = { ...snapshot, members: snapshot.members.filter(member => member.userId !== sarah.userId) };
    f.grant(snapshot);
    assert.deepEqual(f.last(claire).displayNames, ["James"]);
    assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
    if (reason !== "bilateral block") assert.equal(f.manager.getDiagnostics().sources, 1);
  });
}

test("R17 a second legitimate device preserves one account after its first session expires", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, , claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  const device = f.add(sarah.userId, "Sarah", 7_000);
  f.grant(); f.start(sarah); f.start(device); f.clock.advance(40);
  assert.deepEqual(f.last(claire).displayNames, ["Sarah"]);
  assert.equal(f.last(claire).validUntil, 7_000);
  const original = f.last(claire), count = f.frames(claire).length;
  f.to(2_540);
  assert.equal(f.client(claire).getSnapshot().wording, "Sarah is typing…");
  assert.equal(f.frames(claire).length, count, "an unchanged legitimate account needs no new projection");
  assert.deepEqual(f.last(claire), original);
  assert.equal(f.manager.getDiagnostics().sources, 1);
});

test("R17 final device expiry clears the account even if that removal update is lost", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  const device = f.add(sarah.userId, "Sarah", 4_000);
  f.grant(); for (const source of [sarah, device, james]) f.start(source); f.clock.advance(40);
  assert.equal(f.last(claire).validUntil, 4_000);
  f.dropped.add(claire.socketId); f.to(4_040);
  assert.deepEqual(f.last(claire).displayNames, ["James"]);
  assert.equal(f.client(claire).getSnapshot().wording, "");
});

test("R17 final device activity expiry respects the latest legitimate device without counting it twice", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, , claire] = f.sources, device = f.add(sarah.userId, "Sarah");
  f.grant(); f.start(sarah); f.clock.advance(40);
  f.to(3_040); f.start(device); f.clock.advance(40);
  assert.deepEqual(f.last(claire).displayNames, ["Sarah"]);
  assert.equal(f.last(claire).additionalCount, 0);
  assert.equal(f.last(claire).validUntil, 11_040);
  f.to(9_080); assert.equal(f.client(claire).getSnapshot().wording, "Sarah is typing…");
  f.dropped.add(claire.socketId); f.to(11_080);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  assert.equal(f.manager.getDiagnostics().sources, 0);
});

test("R17 a fresh short-lived device cannot borrow a pre-recovery device deadline behind the viewer floor", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, , claire] = f.sources, device = f.add(sarah.userId, "Sarah", 5_000);
  f.grant(); f.start(sarah); f.clock.advance(40);
  assert.equal(f.last(claire).validUntil, 9_040);
  f.manager.hide(claire); f.client(claire).suspend(); f.current.delete(claire.socketId); f.clock.advance(40);
  f.current.add(claire.socketId); f.client(claire).context(f.scope(claire), true, true); f.manager.resynchronize(claire); f.grant();
  assert.equal(f.client(claire).getSnapshot().wording, "", "the pre-recovery device has not made a new edit");
  f.to(3_040); f.start(device); f.clock.advance(40);
  assert.equal(f.client(claire).getSnapshot().wording, "Sarah is typing…");
  assert.equal(f.last(claire).validUntil, 5_000, "only post-floor legitimate device sources can contribute this viewer's account deadline");
  f.dropped.add(claire.socketId); f.to(5_040);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  assert.deepEqual(f.last(claire).displayNames, []);
  assert.equal(f.manager.getDiagnostics().sources, 1, "the old device remains valid for separately authorised viewers only");
});

for (const boundary of ["viewer session", "room lifecycle", "policy snapshot"] as const) {
  test(`R17 ${boundary} deadline bounds every name and aggregate even with a lost update`, t => {
    const f = fixture(); t.after(f.close);
    const [sarah, james, claire] = f.sources;
    if (boundary === "viewer session") claire.sessionExpiresAt = 2_500;
    f.grant(boundary === "room lifecycle" ? { expiresAt: 2_500 } : {}, boundary === "policy snapshot" ? -42_500 : f.clock.now());
    f.start(sarah); f.start(james); f.clock.advance(40);
    const original = f.last(claire); assert.equal(original.validUntil, 2_500);
    f.dropped.add(claire.socketId); f.to(2_540);
    assert.equal(f.client(claire).getSnapshot().wording, "");
    f.client(claire).receive(original);
    assert.equal(f.client(claire).getSnapshot().wording, "");
  });
}

test("R17 hidden short deadlines, refreshes and expiry cannot affect a visible peer's metadata", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 5_000;
  f.grant({ blockedPairs: [[sarah.userId, claire.userId]] });
  f.start(sarah); f.start(james); f.clock.advance(40);
  const original = f.last(claire), count = f.frames(claire).length;
  assert.deepEqual(original.displayNames, ["James"]); assert.equal(original.validUntil, 9_040);
  f.to(3_040); f.start(sarah); f.clock.advance(40);
  f.to(5_040);
  assert.equal(f.frames(claire).length, count);
  assert.deepEqual(f.last(claire), original, "hidden source changes cannot renew, shorten or revise the visible frame");
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
});

test("R17 renewed viewer authority plus a hidden edit cannot extend an unchanged visible frame", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; claire.sessionExpiresAt = 2_500;
  const blockedPairs = [[sarah.userId, claire.userId]] as const;
  f.grant({ blockedPairs }); f.start(sarah); f.start(james); f.clock.advance(40);
  const original = f.last(claire), count = f.frames(claire).length;
  assert.deepEqual(original.displayNames, ["James"]); assert.equal(original.validUntil, 2_500);
  f.to(2_000); claire.sessionExpiresAt = 300_000; f.grant({ blockedPairs });
  assert.equal(f.frames(claire).length, count);
  assert.deepEqual(f.last(claire), original);
  f.to(3_040); f.start(sarah); f.clock.advance(40);
  assert.equal(f.frames(claire).length, count);
  assert.deepEqual(f.last(claire), original);
  assert.equal(f.client(claire).getSnapshot().wording, "", "hidden activity must not restore a frame after its previous visible deadline");
  f.start(james); f.clock.advance(40);
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…", "a genuine permitted edit can supply a fresh expiry");
});

for (const expiring of ["Anna", "Eva"] as const) {
  test(`R17 ${expiring === "Anna" ? "named" : "unnamed additional"} participant expiry bounds an aggregate frame`, t => {
    const f = fixture(["Anna", "Bella", "Claire", "Diane", "Eva", "Viewer"]); t.after(f.close);
    const viewer = f.sources.at(-1)!;
    f.sources.find(source => f.labels.get(source.userId) === expiring)!.sessionExpiresAt = 2_500;
    f.grant(); for (const actor of f.sources.slice(0, -1)) f.start(actor); f.clock.advance(40);
    const original = f.last(viewer);
    assert.deepEqual(original.displayNames, ["Anna", "Bella"]); assert.equal(original.additionalCount, 3);
    assert.equal(original.validUntil, 2_500);
    assert.equal(f.client(viewer).getSnapshot().wording, "Anna, Bella and 3 others are typing…");
    f.dropped.add(viewer.socketId); f.to(2_540);
    assert.equal(f.client(viewer).getSnapshot().wording, "", "the client cannot invent a remaining count or name set");
    const replacement = f.last(viewer);
    assert.deepEqual(replacement.displayNames, expiring === "Anna" ? ["Bella", "Claire"] : ["Anna", "Bella"]);
    assert.equal(replacement.additionalCount, 2);
    f.client(viewer).receive(replacement);
    assert.equal(f.client(viewer).getSnapshot().wording, expiring === "Anna" ? "Bella, Claire and 2 others are typing…" : "Anna, Bella and 2 others are typing…");
    f.client(viewer).receive(original);
    assert.equal(f.client(viewer).getSnapshot().wording.includes("3 others"), false);
  });
}

test("R17 client disposal immediately before expiry cancels incoming and announcement ownership", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  f.to(2_499); f.client(claire).dispose(); f.to(2_540);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  assert.equal(f.client(claire).getSnapshot().announcement, "");
  assert.deepEqual(f.client(claire).getDiagnostics(), { disposed: true, incomingExpiry: false, announcementTimer: false, listeners: 0 });
});

test("R17 replacing an expiring subscription rejects its old frame and old source callback", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  const original = f.last(claire), observed = f.scope(claire);
  f.manager.forget(claire);
  claire.subscriptionId = subscription(99); claire.stamp = { revision: BigInt(0) };
  f.client(claire).context(f.scope(claire), true, true);
  f.client(claire).receive(original, observed);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  f.grant(); assert.equal(f.client(claire).getSnapshot().wording, "James and Sarah are typing…");
  f.dropped.add(claire.socketId); f.to(2_540);
  f.client(claire).receive(original, observed);
  assert.equal(f.client(claire).getSnapshot().wording, "");
});

test("R17 an announced combined frame and a pending announcement cannot outlive a participant deadline", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  f.clock.advance(250);
  assert.equal(f.client(claire).getSnapshot().announcement, "James and Sarah are typing…");
  f.dropped.add(claire.socketId); f.to(2_500);
  assert.equal(f.client(claire).getSnapshot().wording, "");
  assert.equal(f.client(claire).getSnapshot().announcement, "");
  assert.equal(f.client(claire).getDiagnostics().announcementTimer, false);
});

test("R17 a healthy server correction arriving before the browser expiry callback clears the expired announcement", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 2_500;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(290);
  assert.equal(f.client(claire).getSnapshot().announcement, "James and Sarah are typing…");
  // A socket/authority callback can run at the security deadline before the
  // browser's already-due expiry callback. The two event loops are independent.
  f.clock.time = 2_500;
  f.manager.updateRoom(roomId, f.snapshot(), f.clock.now());
  assert.deepEqual(f.last(claire).displayNames, ["James"]);
  assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
  assert.equal(f.client(claire).getSnapshot().announcement, "", "receiving a healthy correction cannot cancel expiry while retaining the expired participant's aria text");
  f.clock.advance(0);
  assert.equal(f.client(claire).getSnapshot().announcement, "");
  f.clock.advance(250);
  assert.equal(f.client(claire).getSnapshot().announcement, "James is typing…");
});

for (const reason of ["typing consent", "bilateral block"] as const) {
  test(`R17 ${reason} withdrawal clears obsolete announced names before the one-second announcement throttle`, t => {
    const f = fixture(); t.after(f.close);
    const [sarah, james, claire] = f.sources;
    f.grant(); f.start(sarah); f.start(james); f.clock.advance(290);
    assert.equal(f.client(claire).getSnapshot().announcement, "James and Sarah are typing…");
    f.to(1_400);
    const snapshot = f.snapshot();
    f.manager.updateRoom(roomId, reason === "typing consent"
      ? { ...snapshot, members: snapshot.members.map(member => member.userId === sarah.userId ? { ...member, shareRoomTyping: false } : member) }
      : { ...snapshot, blockedPairs: [[claire.userId, sarah.userId]] }, f.clock.now());
    assert.equal(f.client(claire).getSnapshot().wording, "James is typing…");
    assert.equal(f.client(claire).getSnapshot().announcement, "", "privacy removal is immediate even when new announcements remain throttled");
    f.to(2_329); assert.equal(f.client(claire).getSnapshot().announcement, "");
    f.to(2_330); assert.equal(f.client(claire).getSnapshot().announcement, "James is typing…");
  });
}

test("R17 expiry before the announcement delay cancels the queued protected wording", t => {
  const f = fixture(); t.after(f.close);
  const [sarah, james, claire] = f.sources; sarah.sessionExpiresAt = 1_200;
  f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
  assert(f.client(claire).getDiagnostics().announcementTimer);
  f.dropped.add(claire.socketId); f.to(1_400);
  assert.equal(f.client(claire).getSnapshot().announcement, "");
  assert.equal(f.client(claire).getSnapshot().wording, "");
  assert.equal(f.client(claire).getDiagnostics().announcementTimer, false);
});

for (const reason of ["confirmed read revocation", "hidden context", "account switch", "disconnect"] as const) {
  test(`R17 ${reason} fences late frames even with a newer revision and future expiry`, t => {
    const f = fixture(); t.after(f.close);
    const [sarah, james, claire] = f.sources;
    f.grant(); f.start(sarah); f.start(james); f.clock.advance(40);
    const original = f.last(claire), observed = f.scope(claire);
    if (reason === "confirmed read revocation" || reason === "disconnect") f.client(claire).context(observed, false, false);
    if (reason === "hidden context") f.client(claire).suspend();
    if (reason === "account switch") f.client(claire).context({ ...observed, scope: 2 }, true, true);
    f.client(claire).receive({ ...original, revision: String(BigInt(original.revision) + BigInt(10)), validUntil: f.clock.now() + 8_000 }, observed);
    assert.equal(f.client(claire).getSnapshot().wording, "");
    assert.equal(f.client(claire).getSnapshot().announcement, "");
    assert.equal(f.client(claire).getSnapshot().canPublish, false);
  });
}

test("R17 genuine continuous activity survives three actual fixed occupancy renewals without typing-owned lookup", async t => {
  const f = fixture(), [sarah, james, claire] = f.sources;
  const occupancySources: ServerOccupancySource[] = f.sources.map(source => ({ ...source, role: "student", visible: true, noGrace: false,
    stamp: { revision: BigInt(0), fingerprint: "", authorized: true }, current: source.current }));
  let lookups = 0;
  const occupancy = createRoomOccupancyManager({ clock: f.clock, sources: () => occupancySources, isHealthy: () => true,
    async lookup() { lookups++; return f.snapshot(); }, emit() {},
    onSnapshot(id, snapshot, observedAt) { f.manager.updateRoom(id, snapshot, observedAt); },
  });
  t.after(() => { occupancy.stop(); f.close(); });
  const flush = async () => { for (let step = 0; step < 20; step++) await Promise.resolve(); };
  occupancy.refresh(roomId); f.clock.advance(40); await flush();
  f.start(sarah); f.start(james); f.clock.advance(40); await flush();
  for (let interval = 0; interval < 32; interval++) {
    f.clock.advance(3_000); await flush();
    f.start(sarah); f.start(james); f.clock.advance(40); await flush();
    assert.equal(f.client(claire).getSnapshot().wording, "James and Sarah are typing…");
    assert(f.last(claire).validUntil > f.clock.now());
  }
  assert.equal(lookups, 4, "one initial lookup and the fixed 30/60/90-second renewals only");
  assert.equal(f.manager.getDiagnostics().databaseOperations, 0);
  assert.equal(f.manager.getDiagnostics().sources, 2);
});
