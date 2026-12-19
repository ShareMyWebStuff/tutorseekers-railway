import assert from "node:assert/strict";
import { test } from "node:test";
import { TimestampedReplay } from "../benchmarks/chat-room-typing-replay";

type Initial = { rooms: { id: string; deadlines: number[] }[] };
type Events = { input: { index: number; active: boolean }; frame: { names: string[]; until: number }; authority: { deadlines: number[] }; observation: { checkpoint: boolean } };
const initial = (): Initial => ({ rooms: [{ id: "fictional-room", deadlines: [9_000, 10_000] }] });
const time = (at: number, epoch = 1_000 + at) => ({ at, epoch });

test("bounded replay preserves exact insertion order at equal timestamps and uses recorded clock values", () => {
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 4 });
  replay.record("input", { index: 1, active: true }, time(10, 4_000));
  replay.record("frame", { names: ["A Ada"], until: 9_000 }, time(10, 4_000));
  replay.record("observation", { checkpoint: true }, time(11, 3_999));
  assert(replay.seal(time(12, 4_001)));
  const seen: { sequence: number; kind: string; at: number; epoch: number }[] = [];
  replay.replay((entry, descriptor, cutoff) => {
    seen.push({ sequence: entry.sequence, kind: entry.kind, at: entry.at, epoch: entry.epoch });
    assert.equal(descriptor.rooms[0].id, "fictional-room"); assert.deepEqual(cutoff, time(12, 4_001));
  });
  assert.deepEqual(seen, [
    { sequence: 0, kind: "input", at: 10, epoch: 4_000 },
    { sequence: 1, kind: "frame", at: 10, epoch: 4_000 },
    { sequence: 2, kind: "observation", at: 11, epoch: 3_999 },
  ], "sequence is authoritative even when wall time adjusts backwards");
  replay.dispose();
});

test("default replay snapshots detach and freeze the initial descriptor and mutable payloads", () => {
  const descriptor = initial(), frame = { names: ["A Ada"], until: 9_000 }, lease = { deadlines: [8_000] };
  const replay = new TimestampedReplay<Initial, Events>({ initial: descriptor, maximumRecords: 2 });
  assert(replay.record("frame", frame, time(1))); assert(replay.record("authority", lease, time(2)));
  descriptor.rooms[0].deadlines[0] = 1; frame.names[0] = "Changed"; frame.until = 1; lease.deadlines[0] = 1;
  replay.seal(time(3));
  replay.replay((entry, copied) => {
    assert.equal(copied.rooms[0].deadlines[0], 9_000); assert(Object.isFrozen(copied.rooms[0].deadlines));
    if (entry.kind === "frame") { assert.deepEqual(entry.data, { names: ["A Ada"], until: 9_000 }); assert(Object.isFrozen(entry.data.names)); }
    if (entry.kind === "authority") assert.deepEqual(entry.data.deadlines, [8_000]);
    assert(Object.isFrozen(entry)); assert(Object.isFrozen(entry.data));
  });
  replay.dispose();
});

test("a typed custom snapshotter can copy a compact hot-path payload without generic cloning", () => {
  let snapshots = 0;
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1,
    snapshotters: { frame(value) { snapshots++; return Object.freeze({ names: Object.freeze([...value.names]), until: value.until }); } } });
  const frame = { names: ["A Ada"], until: 9_000 }; replay.record("frame", frame, time(1)); frame.names.push("Changed");
  replay.seal(time(2)); replay.replay(entry => { assert.equal(entry.kind, "frame"); if (entry.kind === "frame") assert.deepEqual(entry.data.names, ["A Ada"]); });
  assert.equal(snapshots, 1); replay.dispose();
});

test("the explicit immutable-payload path retains only the caller-owned immutable reference", () => {
  const frame = Object.freeze({ names: Object.freeze(["A Ada"]), until: 9_000 });
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1,
    snapshotters: { frame() { throw new Error("Must not clone an explicitly immutable payload"); } } });
  assert(replay.recordImmutable("frame", frame, time(1))); replay.seal(time(2));
  replay.replay(entry => { assert.equal(entry.data, frame); assert(Object.isFrozen(entry.data)); });
  replay.dispose();
});

test("hard capacity overflow is sticky, bounded and surfaced outside an optional emit catch", () => {
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1 });
  const optionalEmit = () => { try { replay.record("frame", { names: ["A Ada"], until: 9_000 }, time(1)); } catch { /* Models production optional emission. */ } };
  optionalEmit(); optionalEmit(); optionalEmit();
  assert.equal(replay.diagnostics.records, 1); assert.equal(replay.diagnostics.attempted, 3);
  assert.equal(replay.diagnostics.overflowedRecords, 2); assert(replay.diagnostics.overflow); assert(replay.diagnostics.failed);
  assert.equal(replay.seal(time(2)), false);
  let visited = 0; assert.throws(() => replay.replay(() => { visited++; }), /capacity/); assert.equal(visited, 0);
  replay.dispose(); assert.equal(replay.diagnostics.records, 0); assert(replay.diagnostics.overflow);
});

test("record-time snapshot failures cannot be swallowed into a successful replay", () => {
  const failure = new Error("Controlled capture failure");
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 2, snapshotters: { frame() { throw failure; } } });
  assert.equal(replay.record("frame", { names: [], until: 9_000 }, time(1)), false);
  assert.equal(replay.diagnostics.captureFailures, 1); assert.equal(replay.record("observation", { checkpoint: true }, time(2)), false);
  replay.seal(time(3)); assert.throws(() => replay.replay(() => {}), error => error === failure);
  replay.dispose();
});

test("a reentrant snapshotter cannot exceed the hard capacity or silently reorder capture", () => {
  const replay: TimestampedReplay<Initial, Events> = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1, snapshotters: {
    frame(value) { replay.record("input", { index: 2, active: false }, time(2)); return { names: [...value.names], until: value.until }; },
  } });
  assert.equal(replay.record("frame", { names: ["A Ada"], until: 9_000 }, time(1)), false);
  assert.equal(replay.diagnostics.records, 0); assert.equal(replay.diagnostics.attempted, 2); assert(replay.diagnostics.failed);
  replay.seal(time(3)); assert.throws(() => replay.replay(() => {}), /reentrant/); replay.dispose();
});

test("seal excludes every later event including equal or backdated quiet frames", () => {
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 3 });
  replay.record("input", { index: 1, active: true }, time(1)); replay.seal(time(2));
  assert.equal(replay.record("frame", { names: ["Late"], until: 9_000 }, time(2)), false);
  assert.equal(replay.record("frame", { names: ["Backdated"], until: 9_000 }, time(0)), false);
  assert.equal(replay.record("observation", { checkpoint: true }, time(3)), false);
  const kinds: string[] = []; replay.replay(entry => kinds.push(entry.kind));
  assert.deepEqual(kinds, ["input"]); assert.equal(replay.diagnostics.postCutoffRejected, 3); assert.equal(replay.diagnostics.failed, false);
  replay.dispose();
});

test("an earlier cutoff or changed sealed cutoff fails rather than crediting out-of-window records", () => {
  const earlier = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1 });
  earlier.record("input", { index: 1, active: true }, time(5)); assert.equal(earlier.seal(time(4)), false);
  assert.throws(() => earlier.replay(() => {}), /recording order/); earlier.dispose();
  const changed = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1 });
  assert(changed.seal(time(5))); assert(changed.seal(time(5))); assert.equal(changed.seal(time(6)), false);
  assert.throws(() => changed.replay(() => {}), /cutoff cannot be changed/); changed.dispose();
});

test("invalid or backwards recorded timestamps produce sticky capture failures without sampling a clock", () => {
  for (const invalid of [time(-1), time(Number.NaN), time(1, Infinity), time(0)]) {
    const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 2 });
    replay.record("input", { index: 1, active: true }, time(1));
    assert.equal(replay.record("frame", { names: [], until: 9_000 }, invalid), false);
    replay.seal(time(2)); assert.throws(() => replay.replay(() => {})); assert.equal(replay.diagnostics.captureFailures, 1); replay.dispose();
  }
});

test("offline visitor failures propagate and remain sticky until disposal", () => {
  const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 2 });
  replay.record("input", { index: 1, active: true }, time(1)); replay.record("observation", { checkpoint: true }, time(2)); replay.seal(time(3));
  const failure = new Error("Independent model rejected an event"); let visited = 0;
  assert.throws(() => replay.replay(() => { visited++; throw failure; }), error => error === failure);
  assert.equal(visited, 1); assert.equal(replay.diagnostics.replayFailures, 1);
  assert.throws(() => replay.replay(() => { visited++; }), error => error === failure); assert.equal(visited, 1);
  replay.dispose();
});

test("disposal releases all records and initial references after success or capture failure", () => {
  for (const overflow of [false, true]) {
    const replay = new TimestampedReplay<Initial, Events>({ initial: initial(), maximumRecords: 1 });
    replay.record("input", { index: 1, active: true }, time(1)); if (overflow) replay.record("input", { index: 2, active: false }, time(2));
    replay.seal(time(3)); replay.dispose(); replay.dispose();
    assert.equal(replay.diagnostics.records, 0); assert.equal(replay.diagnostics.initialDescriptors, 0); assert(replay.diagnostics.disposed);
    assert.throws(() => replay.initial, /disposed/); assert.throws(() => replay.replay(() => {}), /disposed/);
    assert.equal(replay.record("observation", { checkpoint: true }, time(4)), false); assert.equal(replay.diagnostics.records, 0);
  }
});

test("unsafe capacity and mutable rich descriptors are rejected before capture begins", () => {
  for (const maximumRecords of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => new TimestampedReplay({ initial: {}, maximumRecords }));
  assert.throws(() => new TimestampedReplay({ initial: { map: new Map([["a", 1]]) }, maximumRecords: 1 }), /plain data/);
});
