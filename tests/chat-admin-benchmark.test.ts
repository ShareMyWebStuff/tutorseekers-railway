import assert from "node:assert/strict";
import { test } from "node:test";
import { adminBenchmarkRoomDistribution, parseAdminBenchmarkConfig } from "../benchmarks/chat-room-administration.js";

test("administrator benchmark defaults remain a bounded explicit local workload", () => {
  const value = parseAdminBenchmarkConfig([]);
  assert.equal(value.rooms, 100); assert.equal(value.memberships, 1_000); assert.equal(value.highLoad, false);
  assert.match(value.output.replaceAll("\\", "/"), /\/dist\/chat-room-administration\/result\.json$/);
});

for (const [label, args] of Object.entries({
  "unacknowledged room scale": ["--rooms", "1000", "--max-rooms", "1000"],
  "unacknowledged membership scale": ["--memberships", "10000", "--max-memberships", "10000"],
  "missing room ceiling": ["--rooms", "1000", "--high-load"],
  "missing membership ceiling": ["--memberships", "10000", "--high-load"],
  "excess room ceiling": ["--max-rooms", "10001"],
  "excess membership ceiling": ["--max-memberships", "100001"],
  "room ceiling below workload": ["--rooms", "1000", "--high-load", "--max-rooms", "100"],
  "unknown option": ["--database-url", "postgres://untrusted"],
  "duplicate option": ["--rooms", "100", "--rooms", "100"],
  "duplicate acknowledgement": ["--high-load", "--high-load"],
  "unnamed argument": ["100"],
  "incomplete option": ["--rooms"],
  "fractional room count": ["--rooms", "100.5"],
  "zero membership count": ["--memberships", "0"],
  "unsafe integer": ["--memberships", "9007199254740993"],
  "nonrepresentative room count": ["--rooms", "99"],
  "impossible membership distribution": ["--memberships", "99"],
  "output traversal": ["--output", "dist/../private.json"],
  "output outside evidence directory": ["--output", "docs/overwrite.json"],
  "non-JSON evidence": ["--output", "dist/benchmark/result.txt"],
})) {
  test(`administrator benchmark refuses ${label}`, () => assert.throws(() => parseAdminBenchmarkConfig(args)));
}

for (const [rooms, memberships] of [[100, 1_000], [1_000, 10_000], [10_000, 100_000], [100, 100_000]] as const) {
  test(`administrator benchmark distribution conserves ${memberships} memberships across ${rooms} rooms`, () => {
    const values = adminBenchmarkRoomDistribution({ rooms, memberships });
    assert.equal(values.length, rooms); assert.equal(values.reduce((count, room) => count + room.members, 0), memberships);
    assert.equal(new Set(values.map(room => room.n)).size, rooms);
    assert(values.some(room => room.tutor) && values.some(room => !room.tutor));
    for (const room of values) {
      assert(Number.isSafeInteger(room.members) && room.members >= 0);
      if (room.tutor) {
        assert(room.owner === 1 || room.owner === 2); assert(room.members >= 1 && room.members <= 100);
        if (room.status === "draft") assert.equal(room.members, 1, "Only the compulsory tutor owner may belong to a draft tutor room.");
      } else {
        assert.equal(room.owner, null); assert(room.members <= 10_000);
        if (room.status === "draft") assert.equal(room.members, 0, "A platform draft cannot have ordinary memberships.");
      }
    }
  });
}

test("high-load opt-in accepts only explicit independently bounded dimensions", () => {
  const value = parseAdminBenchmarkConfig(["--rooms", "10000", "--memberships", "100000", "--high-load", "--max-rooms", "10000", "--max-memberships", "100000", "--output", "dist/chat-room-administration/large.json"]);
  assert.equal(value.rooms, 10_000); assert.equal(value.memberships, 100_000); assert.equal(value.highLoad, true);
});
