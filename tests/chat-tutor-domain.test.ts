import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { encodeAdminRoomCursor, validateAdminRoomQuery } from "../src/lib/chat-rooms/admin-validation.js";
import { projectAdminRoomConfiguration } from "../src/lib/chat-rooms/admin-repository.js";
import { projectRoomConfiguration } from "../src/lib/chat-rooms/management-shared.js";
import { getTutorRoomAvailability, projectTutorRoomConfiguration, projectTutorSuspendedRoom, tutorRoomAvailabilityLabels } from "../src/lib/chat-rooms/tutor-presentation.js";
import { createTutorRoomRepository, tutorRoomRateLimits } from "../src/lib/chat-rooms/tutor-repository.js";
import { decodeTutorRoomCursor, encodeTutorRoomCursor, parseTutorRoomSearchParams, tutorRoomPageSize, validateTutorRoomQuery } from "../src/lib/chat-rooms/tutor-validation.js";
import { ChatRoomError, type ChatRoom } from "../src/lib/chat-rooms/types.js";

const instant = "2026-12-17T12:00:00.123456Z";
const now = Date.parse(instant);
const room: ChatRoom = {
  id: randomUUID(), ownershipType: "tutor", ownerIdentityId: randomUUID(), createdByIdentityId: randomUUID(),
  name: "Teaching mathematics", description: "Synthetic description", subject: "Mathematics", educationLevel: "GCSE",
  visibility: "private", audience: "adults", status: "active", postingMode: "owner_only", maxMembers: 30,
  rules: "Synthetic rules", nextMessageSequence: "1234", version: "7", createdAt: instant, updatedAt: instant,
  archivedAt: null, expiresAt: null,
};
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";
const unavailable = (error: unknown) => error instanceof ChatRoomError && error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE";

test("tutor queries use independent bounded defaults and supported owned-room filters", () => {
  assert.deepEqual(validateTutorRoomQuery(), { sort: "updated_desc", limit: tutorRoomPageSize });
  assert.deepEqual(parseTutorRoomSearchParams(new URLSearchParams("search=%20Maths%20&status=archived&visibility=private&sort=name_asc&limit=5")), { search: "Maths", status: "archived", visibility: "private", sort: "name_asc", limit: 5 });
  assert.equal(validateTutorRoomQuery({ search: "😀".repeat(100) }).search, "😀".repeat(100));
  assert.deepEqual(parseTutorRoomSearchParams({ search: "", status: undefined }), { sort: "updated_desc", limit: 20 });
});

for (const [label, value] of Object.entries({
  "unbounded page": { limit: 21 }, "zero page": { limit: 0 }, "fractional page": { limit: 1.1 }, "string page": { limit: "20" },
  "long Unicode search": { search: "😀".repeat(101) }, "NUL search": { search: "math\u0000" }, "invalid surrogate": { search: "\ud800" },
  "unknown sort": { sort: "ownerIdentityId" }, "SQL sort": { sort: "name;DROP TABLE chat_room" },
  "unknown status": { status: "deleted" }, "unknown visibility": { visibility: "unlisted" },
  "owner selector": { ownerIdentityId: randomUUID() }, "administrator ownership filter": { ownership: "platform" },
  "administrator audience filter": { audience: "adults" }, "administrator availability filter": { availability: "available" },
  "array payload": [], "null payload": null,
})) {
  test(`owned tutor query rejects ${label}`, () => assert.throws(() => validateTutorRoomQuery(value), invalid));
}

for (const query of ["status=&status=suspended", "status=active&status=", "search=&search=maths", "limit=020", "limit=2.5", "limit=21", "role=tutor"]) {
  test(`tutor URL parameters reject duplicate or malformed query ${query}`, () => assert.throws(() => parseTutorRoomSearchParams(new URLSearchParams(query)), invalid));
}

test("tutor cursors contain an opaque owner binding and row anchor without hidden timestamps or configuration", () => {
  const query = validateTutorRoomQuery({ search: "mathematics", sort: "created_asc", limit: 2 });
  const scope = "a".repeat(64);
  const cursor = encodeTutorRoomCursor(query, scope, room.id, "b".repeat(32));
  const decoded = decodeTutorRoomCursor(cursor);
  assert.equal(decoded.scope, scope);
  assert.equal(decoded.id, room.id);
  assert.equal(validateTutorRoomQuery({ ...query, cursor }).cursor, cursor);
  assert.equal(validateTutorRoomQuery({ ...query, cursor, visibility: "public" }).cursor, undefined);
  assert.equal(validateTutorRoomQuery({ ...query, cursor, limit: 3 }).cursor, undefined);
  const wire = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(wire).sort(), ["v", "kind", "id", "scope", "query", "sort", "revision"].sort());
  assert.equal(JSON.stringify(wire).includes(instant), false);
  assert.equal(JSON.stringify(wire).includes(room.ownerIdentityId ?? "absent"), false);
});

test("administrator cursors cannot become tutor-owned cursors", () => {
  const query = validateAdminRoomQuery({ sort: "created_asc" });
  const cursor = encodeAdminRoomCursor(query, instant, room.id);
  assert.throws(() => decodeTutorRoomCursor(cursor), invalid);
  assert.throws(() => decodeTutorRoomCursor(Buffer.from(JSON.stringify({ v: 1, kind: "owned-tutor-room", id: room.id, scope: "raw-identity", query: "[]", sort: "name_asc" })).toString("base64url")), invalid);
  assert.throws(() => decodeTutorRoomCursor("%unsafe%"), invalid);
});

test("a maximum valid search with JSON-escaped characters retains a usable tutor cursor", () => {
  const query = validateTutorRoomQuery({ search: "\u0001".repeat(100) });
  const cursor = encodeTutorRoomCursor(query, "a".repeat(64), room.id, "b".repeat(32));
  assert.equal(validateTutorRoomQuery({ ...query, cursor }).cursor, cursor);
});

test("suspended owner summary is exactly five safe fields regardless of room configuration", () => {
  const suspended = projectTutorSuspendedRoom({ ...room, status: "suspended" });
  assert.deepEqual(suspended, { kind: "suspended", id: room.id, name: room.name, status: "suspended", availability: "suspended" });
  assert.deepEqual(Object.keys(suspended).sort(), ["kind", "id", "name", "status", "availability"].sort());
  for (const key of ["rules", "description", "subject", "educationLevel", "visibility", "audience", "maxMembers", "activeMembers", "version", "updatedAt", "availableTransitions"]) {
    assert.equal(Object.hasOwn(suspended, key), false, key);
  }
  assert.throws(() => projectTutorRoomConfiguration({ ...room, status: "suspended" }), unavailable);
  assert.throws(() => projectTutorSuspendedRoom({ ...room, ownershipType: "platform", status: "suspended", ownerIdentityId: null }), unavailable);
});

test("tutor configuration reuses the shared safe projection without protected identities or allocation state", () => {
  const configuration = projectTutorRoomConfiguration(room);
  assert.equal(configuration.postingMode, "owner_only");
  assert.equal(configuration.ownershipType, "tutor");
  assert.deepEqual(configuration, projectRoomConfiguration(room));
  assert.deepEqual(projectAdminRoomConfiguration(room), projectRoomConfiguration(room));
  for (const field of ["ownerIdentityId", "createdByIdentityId", "nextMessageSequence", "lastReadSequence", "historyStartSequence"]) {
    assert.equal(Object.hasOwn(configuration, field), false, field);
  }
  assert.throws(() => projectTutorRoomConfiguration({ ...room, ownershipType: "platform", ownerIdentityId: null }), unavailable);
});

for (const [label, changes, expected] of [
  ["active", {}, "available"], ["draft", { status: "draft" }, "draft"], ["locked", { status: "locked" }, "locked"],
  ["archived", { status: "archived", archivedAt: instant }, "archived"],
  ["expired active", { expiresAt: "2026-12-17T11:00:00Z" }, "expired"],
  ["unsupported audience", { audience: "supervised" }, "unsupported_audience"],
  ["suspension takes precedence over hidden expiry", { status: "suspended", expiresAt: "2026-12-17T11:00:00Z" }, "suspended"],
] as const) {
  test(`tutor availability presents ${label}`, () => {
    assert.equal(getTutorRoomAvailability({ ...room, ...changes }, now), expected);
    assert(tutorRoomAvailabilityLabels[expected].length > 0);
  });
}

test("shared cursor extraction preserves administrator wire format and timestamp precision", () => {
  const query = validateAdminRoomQuery({ sort: "updated_desc", limit: 2 });
  const cursor = encodeAdminRoomCursor(query, instant, room.id);
  const previousWire = { v: 1, query: JSON.stringify(["", "", "", "", "", "", "updated_desc", 2]), key: instant, id: room.id, sort: "updated_desc" };
  assert.equal(cursor, Buffer.from(JSON.stringify(previousWire)).toString("base64url"));
});

test("tutor rate configuration remains independently bounded and never acquires a database connection to reject bad limits", () => {
  const pool = { connect: async () => { throw new Error("No database should be contacted by configuration validation."); } };
  assert.equal(tutorRoomRateLimits.readDefault, 60);
  assert.equal(tutorRoomRateLimits.writeDefault, 10);
  assert.throws(() => createTutorRoomRepository(pool, { readLimit: 121 }), invalid);
  assert.throws(() => createTutorRoomRepository(pool, { writeLimit: 31 }), invalid);
  assert.throws(() => createTutorRoomRepository(pool, { writeLimit: 0 }), invalid);
});
