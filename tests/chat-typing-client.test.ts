import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomTypingController, roomTypingWording } from "../src/components/chat-messages/room-typing-controller";
import type { RoomTypingChanged, RoomTypingInput } from "../shared/realtime/room-typing-events";
import type { TypingClock } from "../src/lib/messaging/client/typing-state";

const source = { roomId: "11111111-1111-4111-8111-111111111111", subscriptionId: "22222222-2222-4222-8222-222222222222", scope: 1 };
function fixture() {
  let now = 1_000, serial = 0;
  const timers = new Map<ReturnType<TypingClock["setTimeout"]>, { at: number; run(): void }>();
  const publications: { input: RoomTypingInput; active: boolean }[] = [];
  let succeeds = true;
  const controller = createRoomTypingController({ publish(input, active) { publications.push({ input, active }); return succeeds; } }, {
    now: () => now,
    setTimeout(run, delay) { const id = ++serial as unknown as ReturnType<TypingClock["setTimeout"]>; timers.set(id, { at: now + delay, run }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  const summary = (extra: Partial<RoomTypingChanged> = {}): RoomTypingChanged => ({ version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId, revision: "1", displayNames: ["Sarah"], additionalCount: 0, canPublish: true, validUntil: now + 8_000, ...extra });
  const advance = (delay: number) => {
    const until = now + delay;
    for (;;) {
      const first = [...timers].filter(([, value]) => value.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) break;
      now = first[1].at; timers.delete(first[0]); first[1].run();
    }
    now = until;
  };
  return { controller, summary, publications, timers, advance, setSuccess(value: boolean) { succeeds = value; } };
}

test("room typing defaults closed until explicit server-confirmed posting and both consents; recovery itself does not publish", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.input(true);
  assert.equal(f.publications.length, 0); assert.equal(f.controller.getSnapshot().canPublish, false);
  f.controller.receive(f.summary({ canPublish: false })); f.controller.input(true); assert.equal(f.publications.length, 0);
  f.controller.receive(f.summary({ revision: "2", canPublish: true })); assert.equal(f.publications.length, 0);
  f.controller.input(true);
  assert.deepEqual(f.publications, [{ input: { version: 1, roomId: source.roomId, subscriptionId: source.subscriptionId }, active: true }]);
  f.controller.dispose();
});

test("whitespace-only genuine edits stay silent and clearing a previously active input sends one stop", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
  f.controller.input(false); assert.equal(f.publications.length, 0);
  f.controller.input(true); f.controller.input(false); f.controller.input(false);
  assert.deepEqual(f.publications.map(x => x.active), [true, false]); f.controller.dispose();
});

test("continuous genuine edits refresh at three seconds instead of every keystroke", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
  f.controller.input(true);
  for (let index = 0; index < 29; index++) { f.advance(100); f.controller.input(true); }
  assert.equal(f.publications.length, 1);
  f.advance(100); f.controller.input(true); assert.equal(f.publications.length, 2);
  for (let index = 0; index < 29; index++) { f.advance(100); f.controller.input(true); }
  assert.equal(f.publications.length, 2);
  f.advance(100); f.controller.input(true); assert.equal(f.publications.length, 3);
  assert(f.publications.every(x => x.active)); f.controller.dispose();
});

test("local four-second inactivity stops once, and subsequent restoration does not resume without editing", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary()); f.controller.input(true);
  f.advance(3_999); assert.deepEqual(f.publications.map(x => x.active), [true]);
  f.advance(1); assert.deepEqual(f.publications.map(x => x.active), [true, false]);
  f.controller.context(source, true, true); f.advance(1_000); assert.equal(f.publications.length, 2);
  f.controller.input(true); assert.equal(f.publications.at(-1)?.active, true); f.controller.dispose();
});

test("send and repeated stops are prompt and idempotent; another real edit may start again", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary()); f.controller.input(true);
  f.controller.stop(); f.controller.stop(); assert.deepEqual(f.publications.map(x => x.active), [true, false]);
  f.advance(3_000); assert.equal(f.publications.length, 2); f.controller.input(true);
  assert.deepEqual(f.publications.map(x => x.active), [true, false, true]); f.controller.dispose();
});

for (const reason of ["posting", "read", "consent", "hidden", "account", "subscription", "room"] as const) {
  test(`${reason} changes stop publication and clear protected incoming activity where required`, () => {
    const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary()); f.controller.input(true); f.advance(250);
    if (reason === "posting") f.controller.context(source, true, false);
    if (reason === "read") f.controller.context(source, false, false);
    if (reason === "consent") f.controller.receive(f.summary({ revision: "2", canPublish: false }));
    if (reason === "hidden") f.controller.suspend();
    if (reason === "account") f.controller.context({ ...source, scope: 2 }, true, true);
    if (reason === "subscription") f.controller.context({ ...source, subscriptionId: "33333333-3333-4333-8333-333333333333" }, true, true);
    if (reason === "room") f.controller.context({ ...source, roomId: "33333333-3333-4333-8333-333333333333" }, true, true);
    assert.deepEqual(f.publications.map(x => x.active), [true, false]);
    f.controller.input(true); assert.equal(f.publications.length, 2);
    if (reason !== "posting" && reason !== "consent") {
      assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.controller.getSnapshot().announcement, "");
    } else assert.equal(f.controller.getSnapshot().wording, "Sarah is typing…", "Read authority remains independent from own publishing consent.");
    f.controller.dispose(); assert.equal(f.timers.size, 0);
  });
}

test("same-subscription hide/show keeps ordering floor and requires both fresh authority and new editing", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary({ revision: "4" })); f.controller.input(true);
  f.controller.context(source, false, false); f.controller.context(source, true, true);
  f.controller.receive(f.summary({ revision: "3" })); f.controller.receive(f.summary({ revision: "4" })); f.controller.input(true);
  assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.publications.length, 2);
  f.controller.receive(f.summary({ revision: "5" })); assert.equal(f.publications.length, 2);
  f.controller.input(true); assert.equal(f.publications.length, 3); f.controller.dispose();
});

test("an own permission confirmation arriving during foreground HTTP checking survives readiness without replaying peer activity", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
  f.controller.context(source, false, false, true);
  f.controller.receive(f.summary({ revision: "2", displayNames: ["Sarah", "James"], canPublish: true }));
  assert.equal(f.controller.getSnapshot().canPublish, false); assert.equal(f.controller.getSnapshot().wording, "");
  f.controller.context(source, true, true);
  assert.equal(f.controller.getSnapshot().canPublish, true);
  assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.controller.getSnapshot().announcement, "");
  assert.equal(f.publications.length, 0, "Readiness cannot publish a restored draft automatically.");
  f.controller.receive(f.summary({ revision: "2", displayNames: ["Sarah", "James"] }));
  assert.equal(f.controller.getSnapshot().wording, "", "The cached confirmation must never replay its prior peer list.");
  f.controller.input(true); assert.deepEqual(f.publications.map(value => value.active), [true]); f.controller.dispose();
});

for (const boundary of ["suspend", "hidden", "invalidate", "source", "room", "subscription", "expired", "unavailable", "dispose"] as const) {
  test(`${boundary} fences a pending own permission confirmation and its late replay`, () => {
    const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
    f.controller.context(source, false, false, true);
    const old = f.summary({ revision: "2", canPublish: true }); f.controller.receive(old, source);
    if (boundary === "suspend") f.controller.suspend();
    if (boundary === "hidden" || boundary === "unavailable") f.controller.context(source, false, false, false);
    if (boundary === "invalidate") f.controller.invalidate();
    const next = boundary === "source" ? { ...source, scope: 2 }
      : boundary === "room" ? { ...source, roomId: "33333333-3333-4333-8333-333333333333" }
      : boundary === "subscription" ? { ...source, subscriptionId: "33333333-3333-4333-8333-333333333333" } : source;
    if (["source", "room", "subscription"].includes(boundary)) f.controller.context(next, false, false, true);
    if (boundary === "expired") f.advance(8_000);
    if (boundary === "dispose") f.controller.dispose();
    f.controller.receive(old, source);
    f.controller.context(next, true, true);
    assert.equal(f.controller.getSnapshot().canPublish, false); assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.controller.getSnapshot().announcement, "");
    f.controller.input(true); assert.equal(f.publications.length, 0); f.controller.dispose(); assert.equal(f.timers.size, 0);
  });
}

test("own pending permission uses the injected ten-second cap and retains no expiry timer or labels", () => {
  const f = fixture(); f.controller.context(source, false, false, true);
  f.controller.receive(f.summary({ validUntil: 999_000 })); assert.equal(f.timers.size, 0);
  f.advance(10_000); f.controller.context(source, true, true);
  assert.equal(f.controller.getSnapshot().canPublish, false); assert.equal(f.controller.getSnapshot().wording, "");
  f.controller.input(true); assert.equal(f.publications.length, 0); f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("newer own opt-out wins during checking and out-of-order permission cannot re-enable it", () => {
  const f = fixture(); f.controller.context(source, false, false, true);
  f.controller.receive(f.summary({ revision: "2", canPublish: true })); f.controller.receive(f.summary({ revision: "3", canPublish: false })); f.controller.receive(f.summary({ revision: "2", canPublish: true }));
  f.controller.context(source, true, true); f.controller.input(true);
  assert.equal(f.controller.getSnapshot().canPublish, false); assert.equal(f.publications.length, 0); f.controller.dispose();
});

test("duplicate permission revisions cannot renew the pending server deadline", () => {
  const f = fixture(); f.controller.context(source, false, false, true); const original = f.summary({ validUntil: 4_000 }); f.controller.receive(original);
  f.advance(2_000); f.controller.receive({ ...original, validUntil: 999_000 }); f.advance(1_000); f.controller.context(source, true, true);
  assert.equal(f.controller.getSnapshot().canPublish, false); f.controller.input(true); assert.equal(f.publications.length, 0); f.controller.dispose();
});

test("repeated same-source foreground checking preserves a fresh own confirmation without extending its deadline", () => {
  const f = fixture(); f.controller.context(source, false, false, true); f.controller.receive(f.summary());
  f.advance(1_000); f.controller.context(source, false, false, true); f.controller.context({ ...source }, false, false, true); f.controller.context(source, true, true);
  assert.equal(f.controller.getSnapshot().canPublish, true); assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.publications.length, 0);
  f.controller.input(true); assert.equal(f.publications.length, 1); f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("invalid, legacy, wrong-room, obsolete-subscription and expired summaries cannot disclose names or enable publication", () => {
  const f = fixture(); f.controller.context(source, true, true);
  const legacy = { ...f.summary() }; Reflect.deleteProperty(legacy, "canPublish");
  for (const value of [null, [], legacy, { ...f.summary(), unknown: true }, f.summary({ version: 2 as 1 }), f.summary({ roomId: "33333333-3333-4333-8333-333333333333" }), f.summary({ subscriptionId: "33333333-3333-4333-8333-333333333333" }), f.summary({ validUntil: 999 }), f.summary({ revision: "0" }), f.summary({ displayNames: ["" ] }), f.summary({ displayNames: ["Sarah"], additionalCount: 3 })]) f.controller.receive(value);
  assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.controller.getSnapshot().canPublish, false); assert.equal(f.timers.size, 0);
  f.controller.input(true); assert.equal(f.publications.length, 0); f.controller.dispose();
});

test("duplicate and out-of-order revisions neither regress wording nor extend expiry", () => {
  const f = fixture(); f.controller.context(source, true, true); const original = f.summary({ revision: "2" }); f.controller.receive(original);
  f.advance(4_000); f.controller.receive({ ...original, validUntil: 99_000 }); f.controller.receive(f.summary({ revision: "1", displayNames: ["James"] }));
  assert.equal(f.controller.getSnapshot().wording, "Sarah is typing…");
  f.advance(4_000); assert.equal(f.controller.getSnapshot().wording, "");
  f.controller.receive(original); assert.equal(f.controller.getSnapshot().wording, ""); f.controller.dispose();
});

test("server expiry removes a lost stop and client safety never retains a label beyond ten seconds", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary({ validUntil: 4_000 }));
  f.advance(2_999); assert.equal(f.controller.getSnapshot().wording, "Sarah is typing…");
  f.advance(1); assert.equal(f.controller.getSnapshot().wording, "");
  f.controller.receive(f.summary({ revision: "2", validUntil: 999_000 }));
  f.advance(9_999); assert.equal(f.controller.getSnapshot().wording, "Sarah is typing…");
  f.advance(1); assert.equal(f.controller.getSnapshot().wording, ""); assert.equal(f.timers.size, 0); f.controller.dispose();
});

test("stable refreshes update expiry without rerendering or repeating screen reader announcements", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
  f.advance(250); assert.equal(f.controller.getSnapshot().announcement, "Sarah is typing…");
  let updates = 0; const unsubscribe = f.controller.subscribe(() => updates++); const snapshot = f.controller.getSnapshot();
  f.advance(3_000); f.controller.receive(f.summary({ revision: "2" }));
  assert.equal(f.controller.getSnapshot(), snapshot); assert.equal(updates, 0); assert.equal(f.timers.size, 1);
  unsubscribe(); f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("rapid meaningful changes share one announcement deadline and announcements are paced", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary());
  f.advance(100); f.controller.receive(f.summary({ revision: "2", displayNames: ["Sarah", "James"] }));
  f.advance(150); assert.equal(f.controller.getSnapshot().announcement, "Sarah and James are typing…");
  f.controller.receive(f.summary({ revision: "3", displayNames: ["Claire"] })); f.advance(999);
  assert.equal(f.controller.getSnapshot().announcement, "", "obsolete names clear immediately while the replacement remains paced");
  f.advance(1); assert.equal(f.controller.getSnapshot().announcement, "Claire is typing…"); f.controller.dispose();
});

test("invalidation clears announcements immediately and cannot republish a restored composition", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary()); f.controller.input(true); f.advance(250);
  f.controller.invalidate(); assert.equal(f.controller.getSnapshot().announcement, ""); assert.equal(f.controller.getSnapshot().wording, "");
  f.controller.receive(f.summary({ revision: "2" })); assert.deepEqual(f.publications.map(x => x.active), [true, false]);
  f.controller.input(true); assert.equal(f.publications.length, 3); f.controller.dispose();
});

test("unavailable publication never blocks composition and naturally retries only on further real editing", () => {
  const f = fixture(); f.controller.context(source, true, true); f.controller.receive(f.summary()); f.setSuccess(false); f.controller.input(true);
  assert.equal(f.publications.length, 1); f.advance(10_000); assert.equal(f.publications.length, 1);
  f.setSuccess(true); f.controller.input(true); assert.equal(f.publications.length, 2);
  f.controller.port({ publish() { throw new Error("Optional provider failed"); } }); assert.doesNotThrow(() => f.controller.stop());
  assert.doesNotThrow(() => f.controller.input(true)); f.controller.dispose(); assert.equal(f.timers.size, 0);
});

test("Strict Mode retain rehearsal preserves the controller while final unmount releases every timer", async () => {
  const f = fixture(); const release = f.controller.retain(); release(); const finalRelease = f.controller.retain(); await Promise.resolve();
  assert.equal(f.controller.getDiagnostics().disposed, false);
  f.controller.context(source, true, true); f.controller.receive(f.summary()); f.controller.input(true); assert(f.timers.size > 0);
  finalRelease(); await Promise.resolve(); assert.equal(f.timers.size, 0); assert.equal(f.controller.getDiagnostics().disposed, true);
  f.controller.receive(f.summary({ revision: "2" })); f.controller.input(true); assert.equal(f.publications.length, 2);
});

test("wording is grammatical and bounded for one, two, three, four and ten authorised participants", () => {
  assert.equal(roomTypingWording([], 0), ""); assert.equal(roomTypingWording(["Sarah"], 0), "Sarah is typing…");
  assert.equal(roomTypingWording(["Sarah", "James"], 0), "Sarah and James are typing…");
  assert.equal(roomTypingWording(["Sarah", "James", "David"], 0), "Sarah, James and David are typing…");
  assert.equal(roomTypingWording(["Sarah", "James"], 2), "Sarah, James and 2 others are typing…");
  assert.equal(roomTypingWording(["Sarah", "James"], 8), "Sarah, James and 8 others are typing…");
});

test("duplicate and Unicode labels remain safe without inventing identifiers or exposing contact fields", () => {
  assert.equal(roomTypingWording(["Sarah", "Sarah"], 0), "Sarah and Sarah are typing…");
  assert.equal(roomTypingWording(["  Élodie  ", "王小明"], 0), "Élodie and 王小明 are typing…");
  assert.equal(roomTypingWording(["", "fictional@example.test", "https://example.test/profile"], 0), "Room member, Room member and Room member are typing…");
  const long = "😀".repeat(101); assert.equal([...roomTypingWording([long], 0).split(" is typing")[0]].length, 100);
});
