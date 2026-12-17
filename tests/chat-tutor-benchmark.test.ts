import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTutorBenchmarkConfig, tutorBenchmarkCohorts, tutorBenchmarkRoomDistribution } from "../benchmarks/chat-room-tutor-management.js";

test("tutor benchmark defaults stay bounded and use a new ignored evidence file", () => {
  const config = parseTutorBenchmarkConfig([]);
  assert.equal(config.rooms, 100);
  assert.equal(config.memberships, 1_000);
  assert.equal(config.highLoad, false);
  assert.match(config.output.replaceAll("\\", "/"), /\/dist\/chat-room-tutor-management\/result\.json$/);
});

for (const [label, args] of Object.entries({
  "unnamed workload": ["100"],
  "unknown option": ["--database-url", "postgres://untrusted"],
  "duplicate option": ["--rooms", "100", "--rooms", "100"],
  "duplicate acknowledgement": ["--high-load", "--high-load"],
  "missing argument value": ["--memberships"],
  "noncanonical integer": ["--rooms", "0100"],
  "fractional count": ["--memberships", "1000.5"],
  "zero count": ["--memberships", "0"],
  "unsafe integer": ["--memberships", "9007199254740993"],
  "unrepresentative room count": ["--rooms", "99"],
  "missing larger-room acknowledgement": ["--rooms", "1000", "--max-rooms", "1000"],
  "missing larger-room ceiling": ["--rooms", "1000", "--high-load"],
  "missing membership acknowledgement": ["--memberships", "10000", "--max-memberships", "10000"],
  "missing membership ceiling": ["--memberships", "10000", "--high-load"],
  "room ceiling below workload": ["--rooms", "1000", "--max-rooms", "100", "--high-load"],
  "excess room ceiling": ["--max-rooms", "10001"],
  "excess membership ceiling": ["--max-memberships", "100001"],
  "membership count below rooms": ["--memberships", "99"],
  "membership count below fixed cohorts": ["--memberships", "100"],
  "path traversal": ["--output", "dist/../private.json"],
  "unowned output directory": ["--output", "docs/overwrite.json"],
  "non-JSON evidence": ["--output", "dist/result.txt"],
})) {
  test(`tutor benchmark rejects ${label}`, () => assert.throws(() => parseTutorBenchmarkConfig(args)));
}

for (const [rooms, memberships] of [[100, 1_000], [1_000, 10_000], [10_000, 100_000]] as const) {
  test(`tutor benchmark conserves ${rooms} total rooms and ${memberships} memberships`, () => {
    const distribution = tutorBenchmarkRoomDistribution({ rooms, memberships });
    assert.equal(distribution.length, rooms);
    assert.equal(distribution.reduce((sum, room) => sum + room.memberships, 0), memberships);
    assert.equal(new Set(distribution.map(room => room.number)).size, rooms);
    assert(distribution.some(room => room.ownerNumber === null));
    assert(distribution.some(room => room.ownerNumber === 5));
    assert(distribution.some(room => room.status === "suspended"));
    for (const cohort of tutorBenchmarkCohorts(rooms)) {
      assert.equal(distribution.filter(room => room.ownerNumber === cohort.ownerNumber).length, cohort.ownedRooms);
    }
    for (const room of distribution) {
      assert(Number.isSafeInteger(room.memberships) && room.memberships >= 0);
      if (room.ownerNumber === null) {
        assert(room.memberships <= 10_000);
        if (room.status === "draft") assert.equal(room.memberships, 0);
      } else {
        assert(room.memberships >= 1 && room.memberships <= 100);
        if (room.status === "draft") assert.equal(room.memberships, 1, "Only the compulsory owner may belong to a tutor draft.");
      }
    }
  });
}

test("the fixed 25-room owner has identical configuration/member controls as unrelated populations grow", () => {
  const cohorts = [[100, 1_000], [1_000, 10_000], [10_000, 100_000]].map(([rooms, memberships]) =>
    tutorBenchmarkRoomDistribution({ rooms, memberships }).filter(room => room.ownerNumber === 3));
  assert.equal(cohorts[0].length, 25);
  assert.deepEqual(cohorts[1], cohorts[0]);
  assert.deepEqual(cohorts[2], cohorts[0]);
});

test("the 100-room control is fixed across the two larger tiers without inflating the 100-room dataset", () => {
  assert.deepEqual(tutorBenchmarkCohorts(100).map(cohort => cohort.ownedRooms), [0, 1, 25, 50]);
  assert.deepEqual(tutorBenchmarkCohorts(1_000).map(cohort => cohort.ownedRooms), [0, 1, 25, 100]);
  const medium = tutorBenchmarkRoomDistribution({ rooms: 1_000, memberships: 10_000 }).filter(room => room.ownerNumber === 4);
  const large = tutorBenchmarkRoomDistribution({ rooms: 10_000, memberships: 100_000 }).filter(room => room.ownerNumber === 4);
  assert.equal(medium.length, 100);
  assert.deepEqual(large, medium);
});

test("higher tier configuration requires independently bounded acknowledged dimensions", () => {
  const config = parseTutorBenchmarkConfig(["--rooms", "10000", "--memberships", "100000", "--high-load", "--max-rooms", "10000", "--max-memberships", "100000", "--output", "dist/chat-room-tutor-management/large.json"]);
  assert.equal(config.rooms, 10_000);
  assert.equal(config.memberships, 100_000);
  assert.equal(config.highLoad, true);
});
