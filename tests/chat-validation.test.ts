import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { chatRoomLimits, validateCreateRoom, validateMembershipChange, validateMembershipGeneration, validateRoomCapacity, validateRoomExpiry, validateRoomFields,
  validateRestrictionAuthority, validateRoomMessageBody, validateRoomPageLimit, validateRoomPatch, validateRoomSequence, validateRoomStatus, validateRoomUuid, validateRoomVersion } from "../src/lib/chat-rooms/validation.js";

const now = Date.parse("2026-12-17T10:00:00.000Z");
const invalid = (operation: () => unknown) => assert.throws(operation, (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT" && error.message === "The chat room operation could not be completed.");

test("creation fills conservative central defaults and never accepts ownership authority", () => {
  assert.deepEqual(validateCreateRoom({ name: "  Mathematics  " }, "tutor", now), { name: "Mathematics", description: null, rules: null, subject: null, educationLevel: null,
    visibility: "private", audience: "adults", status: "draft", postingMode: "all_members", maxMembers: 30, expiresAt: null });
  assert.equal(validateCreateRoom({ name: "General Chat" }, "platform", now).maxMembers, 500);
  for (const key of ["ownershipType", "ownerIdentityId", "createdByIdentityId", "role", "ageCategory", "tutorVerificationStatus", "messagingStatus", "membershipRole", "admin", "id", "version"]) invalid(() => validateCreateRoom({ name: "Mathematics", [key]: "forged" }, "tutor", now));
});
test("room name bounds use trimmed Unicode codepoints and preserve meaningful interior spacing", () => {
  assert.equal(validateCreateRoom({ name: "\u00a0  Maths   Club \u3000" }, "tutor", now).name, "Maths   Club");
  assert.equal(validateCreateRoom({ name: "😀".repeat(chatRoomLimits.nameMaximum) }, "tutor", now).name, "😀".repeat(100));
  for (const name of ["", " ", "ab", "😀😀", "😀".repeat(101), "a".repeat(101), "bad\u0000name", "bad\ud800name", "\u2009\ufeff\u3000"]) invalid(() => validateCreateRoom({ name }, "tutor", now));
  assert.equal(validateCreateRoom({ name: "😀😀😀" }, "tutor", now).name, "😀😀😀");
});
test("optional configuration text trims and maps omitted, null and whitespace-only fields to null", () => {
  const value = validateCreateRoom({ name: "Mathematics", description: "  Learn π and fractions.  ", rules: "\u3000", subject: "  Algebra  ", educationLevel: "\tGCSE\n" }, "tutor", now);
  assert.equal(value.description, "Learn π and fractions."); assert.equal(value.rules, null); assert.equal(value.subject, "Algebra"); assert.equal(value.educationLevel, "GCSE");
  assert.equal(validateCreateRoom({ name: "Mathematics", description: null }, "tutor", now).description, null);
  assert.deepEqual(validateRoomPatch({ description: " ", rules: null, subject: "\t", educationLevel: "" }, "tutor", now), { description: null, rules: null, subject: null, educationLevel: null });
});
for (const [field, maximum] of [["description", 2000], ["rules", 5000], ["subject", 100], ["educationLevel", 100]] as const) test(`${field} has a bounded Unicode plain-text contract`, () => {
  assert.equal(validateCreateRoom({ name: "Mathematics", [field]: "😀".repeat(maximum) }, "tutor", now)[field], "😀".repeat(maximum));
  for (const value of ["a".repeat(maximum + 1), "😀".repeat(maximum + 1), "\ud800", "\u0000", 42, false, {}]) invalid(() => validateCreateRoom({ name: "Mathematics", [field]: value }, "tutor", now));
});
for (const field of ["name", "description", "rules", "subject", "educationLevel"] as const) test(`${field} rejects syntactic HTML tags without rejecting mathematical comparisons`, () => {
  for (const markup of ["<script>alert(1)</script>", "<img src=x>", "Hello <B>Maths</B>", "</div>"]) invalid(() => validateCreateRoom({ name: "Mathematics", [field]: markup }, "tutor", now));
  const valid = "3 < 5 and 7 > 4";
  assert.equal(validateCreateRoom({ name: "Mathematics", [field]: valid }, "tutor", now)[field], valid);
});
test("only supported enum values and initial lifecycle states are accepted", () => {
  for (const [field, values] of [["visibility", ["public", "approval_required", "private"]], ["audience", ["adults", "verified_tutors", "adult_students", "adult_guardians", "supervised"]], ["postingMode", ["all_members", "moderators_only", "owner_only"]], ["status", ["draft", "active"]]] as const) {
    for (const value of values) assert.equal(validateCreateRoom({ name: "Mathematics", [field]: value }, "tutor", now)[field], value);
    for (const value of ["", "PUBLIC", "unknown", null, 1, true, [], {}]) invalid(() => validateCreateRoom({ name: "Mathematics", [field]: value }, "tutor", now));
  }
  for (const status of ["locked", "archived", "suspended"]) invalid(() => validateCreateRoom({ name: "Mathematics", status }, "tutor", now));
  invalid(() => validateCreateRoom({ name: "Mathematics" }, "forged" as "tutor", now));
});
test("posting configuration cannot give a platform room an unavailable owner-only poster", () => {
  invalid(() => validateCreateRoom({ name: "General Chat", postingMode: "owner_only" }, "platform", now));
  invalid(() => validateRoomPatch({ postingMode: "owner_only" }, "platform", now));
  assert.equal(validateCreateRoom({ name: "Mathematics", postingMode: "owner_only" }, "tutor", now).postingMode, "owner_only");
  assert.equal(validateCreateRoom({ name: "General Chat", postingMode: "moderators_only" }, "platform", now).postingMode, "moderators_only");
});
test("room capacity defaults and ceilings are independently constrained by ownership", () => {
  assert.equal(validateRoomCapacity(undefined, "tutor"), 30); assert.equal(validateRoomCapacity(undefined, "platform"), 500);
  for (const value of [1, 30, 100]) assert.equal(validateRoomCapacity(value, "tutor"), value);
  assert.equal(validateRoomCapacity(10000, "platform"), 10000);
  for (const value of [0, -1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, "30", null]) {
    invalid(() => validateRoomCapacity(value, "tutor")); invalid(() => validateRoomCapacity(value, "platform"));
  }
  invalid(() => validateRoomCapacity(101, "tutor")); invalid(() => validateRoomCapacity(10001, "platform"));
  invalid(() => validateRoomPatch({ maxMembers: 101 }, "tutor", now));
});
test("expiry requires a valid future UTC timestamp and retains microsecond precision", () => {
  assert.equal(validateRoomExpiry(null, now), null); assert.equal(validateRoomExpiry(undefined, now), null);
  assert.equal(validateRoomExpiry("2026-12-18T10:00:00Z", now), "2026-12-18T10:00:00.000000Z");
  assert.equal(validateRoomExpiry("2026-12-18T10:00:00.123456Z", now), "2026-12-18T10:00:00.123456Z");
  assert.equal(validateRoomExpiry("2028-02-29T10:00:00.1Z", now), "2028-02-29T10:00:00.100000Z");
  for (const value of ["2026-12-17T10:00:00Z", "2026-12-17T09:00:00Z", "2026-02-30T10:00:00Z", "2027-02-29T10:00:00Z", "2027-01-01T24:00:00Z", "2027-01-01T10:00:60Z", "2027-01-01", "2027-01-01T10:00:00+00:00", "2027-01-01T10:00:00.1234567Z", "2027-01-01T10:00:00Z extra", new Date(now), false, 5]) invalid(() => validateRoomExpiry(value, now));
  invalid(() => validateRoomExpiry("2027-01-01T10:00:00Z", Number.NaN));
});
test("patches reject authority/lifecycle fields and retain only explicitly supplied configuration", () => {
  assert.deepEqual(validateRoomPatch({ name: " Maths Club ", maxMembers: 20 }, "tutor", now), { name: "Maths Club", maxMembers: 20 });
  invalid(() => validateRoomPatch({}, "tutor", now));
  for (const field of ["status", "ownershipType", "ownerIdentityId", "createdByIdentityId", "id", "version", "nextMessageSequence", "createdAt", "updatedAt", "archivedAt"]) invalid(() => validateRoomPatch({ [field]: "forged" }, "tutor", now));
});
test("exact field validation rejects exotic prototypes, arrays, symbols and unknown keys", () => {
  for (const value of [null, undefined, "room", 1, [], new Date(), Object.create({ name: "Prototype" }), { name: "Mathematics", [Symbol("hidden")]: "value" }]) invalid(() => validateCreateRoom(value, "tutor", now));
  const fields = Object.assign(Object.create(null) as Record<string, unknown>, { name: "Mathematics" });
  assert.equal(validateCreateRoom(fields, "tutor", now).name, "Mathematics");
  invalid(() => validateRoomFields({ unexpected: "value" }, []));
});
test("UUIDs, bigint sequences, versions and generations preserve canonical exact precision", () => {
  assert.equal(validateRoomUuid("12345678-1234-4234-8234-123456789ABC"), "12345678-1234-4234-8234-123456789abc");
  for (const value of ["", "not-a-uuid", "12345678-1234-0234-8234-123456789abc", "12345678-1234-4234-7234-123456789abc", 1, null]) invalid(() => validateRoomUuid(value));
  for (const value of ["0", "1", "9007199254740993", "9223372036854775807"]) {
    assert.equal(validateRoomSequence(value), value); assert.equal(validateRoomVersion(value), value); assert.equal(validateMembershipGeneration(value), value);
  }
  for (const value of ["", "01", "-1", "+1", "1.0", " 1", "1 ", "9223372036854775808", "99999999999999999999", 1, BigInt(1), null]) invalid(() => validateRoomSequence(value));
  invalid(() => validateRoomSequence("0", false));
});
test("room messages reuse private messaging's bounded meaningful Unicode plaintext validation", () => {
  const body = "  3 < 5\nHello π 😀\n<script>literal plain text</script>  ";
  assert.equal(validateRoomMessageBody(body), body);
  assert.equal(validateRoomMessageBody("😀".repeat(10000)), "😀".repeat(10000));
  for (const value of ["", " \t\n", "a".repeat(10001), "😀".repeat(10001), "message\u0000", "\ud800", 5, null]) invalid(() => validateRoomMessageBody(value));
});
test("membership changes never accept an owner/global administrator role or authority fields", () => {
  for (const membershipRole of ["member", "moderator"] as const) assert.deepEqual(validateMembershipChange({ membershipRole }), { membershipRole });
  for (const membershipStatus of ["active", "removed", "restricted", "banned"] as const) assert.deepEqual(validateMembershipChange({ membershipStatus }), { membershipStatus });
  invalid(() => validateMembershipChange({ membershipStatus: "left" }));
  for (const value of [{}, { membershipRole: "owner" }, { membershipRole: "admin" }, { membershipStatus: "pending" }, { membershipRole: "MEMBER" }, { role: "moderator" }, { identityId: "owner" }, { membershipGeneration: "9" }, { roomId: "another" }, { membershipStatus: null }]) invalid(() => validateMembershipChange(value));
});
test("restriction layer selection accepts only known authorities and never forged provenance", () => {
  for (const authority of ["room_moderator", "room_owner", "platform_admin"] as const) {
    assert.equal(validateRestrictionAuthority(authority), authority);
  }
  for (const authority of ["room_member", "admin", "PLATFORM_ADMIN", "", null, undefined, 1, {}, { authority: "platform_admin" }]) {
    invalid(() => validateRestrictionAuthority(authority));
  }
  for (const field of ["authority", "restrictionStatus", "imposedByIdentityId", "imposedAt", "source", "active", "clearedByIdentityId", "clearedAt", "restrictionRevision", "previousAuthority", "newAuthority"]) {
    invalid(() => validateMembershipChange({ membershipStatus: "active", [field]: "forged" }));
  }
});
test("involuntary restrictions and role assignment must be separate management mutations", () => {
  for (const membershipStatus of ["removed", "restricted", "banned"] as const) {
    for (const membershipRole of ["member", "moderator"] as const) {
      invalid(() => validateMembershipChange({ membershipStatus, membershipRole }));
    }
  }
  assert.deepEqual(validateMembershipChange({ membershipStatus: "active", membershipRole: "moderator" }), {
    membershipStatus: "active", membershipRole: "moderator",
  });
});
test("page bounds and known lifecycle values are independently validated", () => {
  assert.equal(validateRoomPageLimit(), 30); assert.equal(validateRoomPageLimit(1), 1); assert.equal(validateRoomPageLimit(100), 100);
  for (const value of [0, -1, 101, 1.5, Number.NaN, "30", null]) invalid(() => validateRoomPageLimit(value));
  for (const status of ["draft", "active", "locked", "archived", "suspended"] as const) assert.equal(validateRoomStatus(status), status);
  for (const value of ["ACTIVE", "unknown", "", null]) invalid(() => validateRoomStatus(value));
});
