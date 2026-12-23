import assert from "node:assert/strict";
import test from "node:test";
import { groupConfig, witnesses, recipientMatch, wakePending } from "../benchmarks/performance/group-model";
import { deliveryStages, quantiles } from "../benchmarks/performance/group-probe";
import { mapConcurrent } from "../benchmarks/performance/runner";
import { sampleRoomStages, validTiming } from "../benchmarks/performance/group-timing";
import { roomTick, roomTiming } from "../realtime/src/room-timing";

const endpoints = ["--url", "http://127.0.0.1:3120", "--realtime-url", "http://127.0.0.1:3121"];
const args = (...options: string[]) => groupConfig([...endpoints, ...options]).recipients;
test("only bounded verification profiles accept explicit witness sizes", () => {
  assert.equal(args().size, 2);
  for (const invalid of [
    ["--recipient-mode"],
    ["--recipient-mode", "all", "--steady-seconds", "6"],
    ["--recipient-mode", "full"],
    ["--recipient-mode", "all", "--recipient-mode", "all"],
    ["--recipient-sample-size", "5"],
    ["--recipient-mode", "extended", "--level", "burst"],
    ...["0", "2", "11", "3.5", "03"].map((n) => ["--recipient-mode", "extended", "--recipient-sample-size", n]),
  ]) {
    assert.throws(() => args(...invalid));
  }
  const policy = args("--recipient-mode", "extended", "--recipient-sample-size", "10");
  const group = Array.from({ length: 250 }, (_, i) => i);
  const seen = new Set<number>();
  for (const sender of group) {
    const select = () => witnesses(group, sender, policy, (p) => p !== 25);
    const result = select();
    assert.deepEqual(select(), result);
    assert.equal(result.length, 10);
    assert(!result.includes(sender) && !result.includes(25));
    for (const id of result) seen.add(id);
  }
  assert.equal(seen.size, 249);
  const consecutive = group.slice(0, 10).flatMap(i => witnesses(group, i, policy, () => true));
  assert.equal(new Set(consecutive).size, 100);
  assert.deepEqual(witnesses(group, 249, args(), () => true), [0, 1]);
  assert.deepEqual(
    witnesses([1, 2, 3, 4], 2, args("--recipient-mode", "all"), (p) => p !== 2),
    [4, 1],
  );
});
test("a coalesced wake cannot confirm an unrelated, duplicate, withdrawn or wrong-sender message", () => {
  const older = { id: "old", displayName: "Student", isOwnMessage: false };
  const target = { ...older, id: "expected" };
  const pending = [{}, {}];
  wakePending(pending, 10);
  wakePending(pending, 25);
  assert.deepEqual(pending, [{ hint: 10 }, { hint: 10 }]);
  assert.equal(recipientMatch([older], target), "missing");
  assert.equal(recipientMatch([target, target], target), "duplicate");
  for (const change of [{ removed: true }, { displayName: "Other" }, { isOwnMessage: true }])
    assert.throws(() => recipientMatch([{ ...target, ...change }], target));
  assert.equal(recipientMatch([older, target], target), "confirmed");
});
test("interrupted witness workers drain before cleanup without launching new reads", async () => {
  let active = 0,
    peak = 0,
    started = 0;
  await assert.rejects(
    mapConcurrent(
      Array.from({ length: 250 }, (_, i) => i),
      4,
      async (i) => {
        started++;
        peak = Math.max(peak, ++active);
        try {
          if (i === 0) throw Error("cancelled");
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          active--;
        }
      },
    ),
  );
  assert.equal(active, 0);
  assert(peak <= 4);
  assert.equal(started, 4);
});
test("visible latency requires ordered layout and two frames, independent of hint or acknowledgement", () => {
  const e = { start: 15, wake: 18, request: 30, response: 80, dom: 91, frame: 93, present: 109 };
  assert.equal(deliveryStages(e).visible, 94);
  assert.equal(deliveryStages(e).responseToDom, 11);
  assert.throws(() => deliveryStages({ ...e, frame: 90 }));
  assert.throws(() => deliveryStages({ ...e, present: 92 }));
  assert.throws(() => deliveryStages({ start: 10, wake: 12, dom: 44 }));
  assert.equal(quantiles([10, 20]).p99, undefined);
  assert.equal(quantiles(Array.from({ length: 100 }, (_, i) => 100 - i)).p99, 99);
});
test("room diagnostics reset per interval and unsubscribe on shutdown", () => {
  const stages = sampleRoomStages();
  try {
    roomTiming("queue", roomTick());
    const data = stages.read();
    assert(validTiming(data));
    assert.equal(data.queue?.[0], 1);
    assert(!validTiming({ identity: [1, 2, 3] }));
    assert(!validTiming({ emit: [1, Infinity, 1] }));
    assert.deepEqual(stages.read(), {});
  } finally {
    stages.close();
  }
  roomTiming("queue");
  assert.deepEqual(stages.read(), {});
});
