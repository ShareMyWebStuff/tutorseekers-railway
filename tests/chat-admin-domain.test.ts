import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { adminRoomAvailabilityLabels, getAdminRoomAvailability, presentAdminAuditEvent } from "../src/lib/chat-rooms/admin-presentation.js";
import { projectAdminRoomConfiguration } from "../src/lib/chat-rooms/admin-repository.js";
import { adminRoomPageSize, decodeAdminAuditCursor, decodeAdminRoomCursor, encodeAdminAuditCursor, encodeAdminRoomCursor, parseAdminRoomSearchParams, validateAdminRoomQuery } from "../src/lib/chat-rooms/admin-validation.js";
import { canChangeRoomStatus, canReadRoomMessages } from "../src/lib/chat-rooms/permissions.js";
import { ChatRoomError, type ChatRoom, type ChatRoomAccount, type RoomPolicyContext, type RoomStatus } from "../src/lib/chat-rooms/types.js";

const instant = "2026-12-17T12:00:00.123456Z";
const now = Date.parse(instant);
const owner: ChatRoomAccount = { identityId: "owner", userId: "owner", role: "tutor", activeBan: false, ageCategory: "adult", messagingStatus: "enabled", tutorVerificationStatus: "verified" };
const room: ChatRoom = { id: randomUUID(), ownershipType: "tutor", ownerIdentityId: "owner", createdByIdentityId: "owner", name: "Private mathematics", description: null, subject: null, educationLevel: null, visibility: "private", audience: "adults", status: "suspended", postingMode: "all_members", maxMembers: 30, rules: null, nextMessageSequence: "42", version: "7", createdAt: instant, updatedAt: instant, archivedAt: null, expiresAt: null };
const context: RoomPolicyContext = { actor: { ...owner, identityId: "admin", userId: "admin", role: "admin" }, owner, room, now, membership: null, blockConflict: false };
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";

test("administrator filters validate allowlisted values and bounded explicit URL parameters", () => {
  assert.deepEqual(validateAdminRoomQuery(), { sort: "updated_desc", limit: adminRoomPageSize });
  assert.deepEqual(parseAdminRoomSearchParams(new URLSearchParams("search=%20Maths%20&ownership=tutor&status=suspended&visibility=private&audience=adults&availability=owner_unavailable&sort=name_asc&limit=5")), {
    search: "Maths", ownership: "tutor", status: "suspended", visibility: "private", audience: "adults", availability: "owner_unavailable", sort: "name_asc", limit: 5,
  });
  assert.deepEqual(parseAdminRoomSearchParams({ search: "", ownership: undefined }), { sort: "updated_desc", limit: 25 });
});

for (const [label, input] of Object.entries({
  "unknown column": { sort: 'name; DROP TABLE chat_room' },
  "unknown filter": { ownerIdentityId: randomUUID() },
  "invalid status": { status: "deleted" }, "invalid visibility": { visibility: "unlisted" },
  "invalid ownership": { ownership: "all" }, "invalid audience": { audience: "children" },
  "invalid availability": { availability: "online" }, "long search": { search: "😀".repeat(101) },
  "NUL search": { search: "a\u0000b" }, "surrogate search": { search: "\ud800" },
  "unbounded page": { limit: 26 }, "zero page": { limit: 0 }, "fractional page": { limit: 1.2 },
  "string page": { limit: "25" }, "array": [], "null": null,
})) {
  test(`administrator query rejects ${label}`, () => assert.throws(() => validateAdminRoomQuery(input), invalid));
}

test("URL query rejects duplicate fields, unexpected parameters and noncanonical page values", () => {
  for (const query of ["search=a&search=b", "limit=025", "limit=2.5", "role=admin", "limit=26"]) {
    assert.throws(() => parseAdminRoomSearchParams(new URLSearchParams(query)), invalid);
  }
  assert.throws(() => parseAdminRoomSearchParams({ search: ["one", "two"] }), invalid);
});

test("room keyset cursors retain exact timestamp precision and reset on filter or sort changes", () => {
  const query = validateAdminRoomQuery({ search: "Maths", status: "active", limit: 2 });
  const cursor = encodeAdminRoomCursor(query, instant, room.id);
  assert.equal(decodeAdminRoomCursor(cursor).key, instant);
  assert.equal(validateAdminRoomQuery({ ...query, cursor }).cursor, cursor);
  assert.equal(validateAdminRoomQuery({ ...query, cursor, search: "Science" }).cursor, undefined);
  assert.equal(validateAdminRoomQuery({ ...query, cursor, sort: "name_asc" }).cursor, undefined);
  const names = validateAdminRoomQuery({ sort: "name_asc" });
  assert.equal(decodeAdminRoomCursor(encodeAdminRoomCursor(names, "同じ数学", room.id)).key, "同じ数学");
});

test("malformed cursors and cross-room audit cursors fail without SQL coercion", () => {
  for (const cursor of ["", "%%%", "a".repeat(2201), Buffer.from('{"v":2}').toString("base64url"), Buffer.from(JSON.stringify({ v: 1, query: "x", sort: "created_desc", key: "2026-02-30T12:00:00Z", id: room.id })).toString("base64url")]) {
    assert.throws(() => decodeAdminRoomCursor(cursor), invalid);
  }
  const cursor = encodeAdminAuditCursor(room.id, instant, room.id);
  assert.deepEqual(decodeAdminAuditCursor(cursor, room.id), { key: instant, id: room.id });
  assert.throws(() => decodeAdminAuditCursor(cursor, randomUUID()), invalid);
  assert.throws(() => decodeAdminRoomCursor(cursor), invalid);
});

test("management projection explicitly excludes identities, message allocation and private read state", () => {
  const projection = projectAdminRoomConfiguration(room);
  assert.equal(projection.id, room.id);
  assert.equal(projection.name, room.name);
  assert.deepEqual(Object.keys(projection).sort(), ["id", "ownershipType", "name", "description", "subject", "educationLevel", "visibility", "audience", "status", "postingMode", "maxMembers", "rules", "version", "createdAt", "updatedAt", "archivedAt", "expiresAt"].sort());
  assert.equal(canReadRoomMessages(context).allowed, false);
});

for (const [label, changes, expected] of [
  ["active", { room: { ...room, status: "active" } }, "available"],
  ["locked", { room: { ...room, status: "locked" } }, "locked"],
  ["expired active", { room: { ...room, status: "active", expiresAt: "2026-12-17T11:00:00Z" } }, "expired"],
  ["ineligible owner", { room: { ...room, status: "active" }, owner: { ...owner, tutorVerificationStatus: "suspended" } }, "owner_unavailable"],
  ["deleted owner", { owner: null }, "owner_unavailable"],
  ["wrong owner identity", { owner: { ...owner, identityId: "another-tutor" } }, "owner_unavailable"],
  ["supervised", { room: { ...room, audience: "supervised" } }, "unsupported_audience"],
] as const) {
  test(`effective availability describes ${label} independently from stored status`, () => {
    const availability = getAdminRoomAvailability({ ...context, ...changes });
    assert.equal(availability, expected);
    assert(adminRoomAvailabilityLabels[availability].length > 0);
  });
}

for (const status of ["active", "locked"] as const) {
  for (const [reason, changes] of [
    ["expiry", { room: { ...room, expiresAt: "2026-12-17T11:00:00Z" } }],
    ["owner verification", { owner: { ...owner, tutorVerificationStatus: "suspended" } }],
    ["unsupported audience", { room: { ...room, audience: "supervised" } }],
  ] as const) {
    test(`restoring suspended room to ${status} revalidates ${reason}`, () => assert.equal(canChangeRoomStatus({ ...context, ...changes }, status).allowed, false));
  }
}

test("archived rooms restore through the canonical transition matrix", () => {
  assert(canChangeRoomStatus({ ...context, room: { ...room, status: "archived", archivedAt: instant } }, "active").allowed);
  for (const status of ["draft", "locked"] as readonly RoomStatus[]) {
    assert.equal(canChangeRoomStatus({ ...context, room: { ...room, status: "archived", archivedAt: instant } }, status).allowed, false);
  }
});

test("audit presentation uses meaningful allowlisted descriptions and no raw metadata", () => {
  assert.equal(presentAdminAuditEvent("room_status_changed", "draft", "active"), "Room published");
  assert.equal(presentAdminAuditEvent("room_status_changed", "locked", "active"), "Room unlocked");
  assert.equal(presentAdminAuditEvent("room_status_changed", "archived", "active"), "Room restored");
  assert.equal(presentAdminAuditEvent("moderator_assigned", null, null), "Moderator assigned");
  assert.equal(presentAdminAuditEvent("untrusted arbitrary body", null, null), "Administrative activity recorded");
});
