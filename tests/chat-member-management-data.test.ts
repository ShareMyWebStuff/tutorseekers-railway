import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { projectManagedMemberRestrictions, requireMemberManagementAuthority } from "../src/lib/chat-rooms/member-management-policy.js";
import { managedMemberQueryFingerprint, parseManagedMemberSearchParams, validateManagedMemberQuery, validateManagedMemberTarget } from "../src/lib/chat-rooms/member-management-validation.js";
import { ChatRoomError, type ChatRoomAccount, type ChatRoomRestriction, type RoomPolicyContext } from "../src/lib/chat-rooms/types.js";

const roomId = randomUUID(), identityId = randomUUID(), ownerId = randomUUID();
const now = Date.parse("2026-12-19T20:00:00Z");
const account = (changes: Partial<ChatRoomAccount> = {}): ChatRoomAccount => ({
  identityId, userId: "moderator-user", role: "student", ageCategory: "adult", tutorVerificationStatus: "unverified", messagingStatus: "enabled", activeBan: false, ...changes,
});
const context = (): RoomPolicyContext => ({
  actor: account(), owner: null, blockConflict: false, now,
  room: { id: roomId, ownershipType: "platform", ownerIdentityId: null, createdByIdentityId: randomUUID(), name: "A managed room", description: null, subject: null, educationLevel: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", maxMembers: 1000, rules: null, nextMessageSequence: "1", version: "0", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), archivedAt: null, expiresAt: null },
  membership: { roomId, identityId, membershipRole: "moderator", membershipStatus: "active", joinedAt: new Date(now).toISOString(), leftAt: null, membershipGeneration: "2", version: "3", restrictionRevision: "0", historyStartSequence: "1", lastReadSequence: "42", lastReadAt: new Date(now).toISOString(), createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
});
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";
const denied = (error: unknown) => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED";
const layer = (authority: ChatRoomRestriction["authority"], changes: Partial<ChatRoomRestriction> = {}): ChatRoomRestriction => ({
  roomId, identityId, authority, restrictionStatus: "restricted", imposedByIdentityId: "protected-imposer", imposedAt: "2026-12-19T18:00:00.000000Z", source: "canonical", active: true, clearedByIdentityId: null, clearedAt: null, version: "7", createdAt: "2026-12-19T18:00:00.000000Z", updatedAt: "2026-12-19T18:00:00.000000Z", ...changes,
});

test("managed member query defaults to a bounded 25-member name page", () => {
  assert.deepEqual(validateManagedMemberQuery({ roomId }), { roomId, sort: "name_asc", limit: 25 });
  assert.equal(validateManagedMemberQuery({ roomId, limit: 100 }).limit, 100);
  for (const limit of [0, -1, 101, 1.5, NaN, Infinity, "25", null]) assert.throws(() => validateManagedMemberQuery({ roomId, limit }), invalid);
});

test("managed member search uses existing trimmed NFC Unicode validation and literal punctuation", () => {
  assert.equal(validateManagedMemberQuery({ roomId, search: " \tCafe\u0301  O'Brien %_\\ " }).search, "Café O'Brien %_\\");
  assert.equal(validateManagedMemberQuery({ roomId, search: "  \n " }).search, undefined);
  assert.equal([...validateManagedMemberQuery({ roomId, search: "😀".repeat(100) }).search!].length, 100);
  for (const search of ["😀".repeat(101), "a".repeat(101), "\u0000", "x\u0001", "\ud800", 42, null, {}]) assert.throws(() => validateManagedMemberQuery({ roomId, search }), invalid);
});

test("managed member status and role filters retain domain values and derived ownership", () => {
  for (const status of ["active", "left", "removed", "restricted", "banned"] as const) assert.equal(validateManagedMemberQuery({ roomId, status }).status, status);
  for (const role of ["owner", "moderator", "member"] as const) assert.equal(validateManagedMemberQuery({ roomId, role }).role, role);
  for (const value of [{ status: "muted" }, { status: "suspended" }, { role: "admin" }, { role: "room_owner" }, { authority: "platform_admin" }, { owner: true }, { userId: "target" }]) assert.throws(() => validateManagedMemberQuery({ roomId, ...value }), invalid);
});

test("managed member sorting is allowlisted and no SQL ordering is accepted", () => {
  for (const sort of ["name_asc", "name_desc", "newest", "oldest"] as const) assert.equal(validateManagedMemberQuery({ roomId, sort }).sort, sort);
  for (const sort of ["popular", "joinedAt DESC", "name;DROP TABLE chat_room", 1]) assert.throws(() => validateManagedMemberQuery({ roomId, sort }), invalid);
});

test("every search/filter/sort/page-size criterion remains part of cursor compatibility", () => {
  const initial = managedMemberQueryFingerprint({ roomId });
  for (const patch of [{ search: "name" }, { status: "left" }, { role: "moderator" }, { sort: "newest" }, { limit: 50 }] as const) assert.notEqual(managedMemberQueryFingerprint({ roomId, ...patch }), initial);
  assert.equal(managedMemberQueryFingerprint({ roomId, search: "  Ada " }), managedMemberQueryFingerprint({ roomId, search: "Ada" }));
  assert.notEqual(managedMemberQueryFingerprint({ roomId, search: "Ada" }), managedMemberQueryFingerprint({ roomId, search: "ada" }));
});

test("managed member URL parsing rejects duplicates, arrays and caller-supplied room scopes", () => {
  assert.deepEqual(parseManagedMemberSearchParams(roomId, new URLSearchParams("search=Ada&status=active&role=member&sort=oldest&limit=50")), { roomId, search: "Ada", status: "active", role: "member", sort: "oldest", limit: 50 });
  for (const value of [new URLSearchParams("search=Ada&search="), new URLSearchParams("roomId=" + randomUUID()), new URLSearchParams("limit=01"), new URLSearchParams("limit=25.0"), new URLSearchParams("unknown=yes"), { role: ["member", "moderator"] }]) assert.throws(() => parseManagedMemberSearchParams(roomId, value), invalid);
});

test("invalid member references, raw target UUIDs and overlong cursors fail before database access", () => {
  for (const memberRef of [randomUUID(), "v1.short", "v1." + "A".repeat(3001), 42, null]) assert.throws(() => validateManagedMemberTarget({ roomId, memberRef }), invalid);
  assert.throws(() => validateManagedMemberTarget({ roomId, memberRef: "v1." + "A".repeat(100), identityId }), invalid);
  for (const cursor of ["raw-cursor", randomUUID(), "v1." + "A".repeat(3001), null]) assert.throws(() => validateManagedMemberQuery({ roomId, cursor }), invalid);
});

test("current platform administrator metadata authority does not require participant membership", () => {
  const ctx = context();
  assert.equal(requireMemberManagementAuthority({ ...ctx, actor: account({ role: "admin", ageCategory: null, messagingStatus: null }), membership: null }), "platform_admin");
});

test("current room moderator metadata authority uses canonical active reading eligibility", () => {
  assert.equal(requireMemberManagementAuthority(context()), "room_moderator");
  const ctx = context();
  for (const actor of [null, account({ activeBan: true }), account({ ageCategory: "unknown" }), account({ messagingStatus: "restricted" })]) assert.throws(() => requireMemberManagementAuthority({ ...ctx, actor }), denied);
});

test("ordinary, former and restricted moderators cannot retain management authority", () => {
  const ctx = context();
  assert.throws(() => requireMemberManagementAuthority({ ...ctx, membership: null }), denied);
  assert.throws(() => requireMemberManagementAuthority({ ...ctx, membership: { ...ctx.membership!, membershipRole: "member" } }), denied);
  for (const membershipStatus of ["left", "removed", "restricted", "banned"] as const) assert.throws(() => requireMemberManagementAuthority({ ...ctx, membership: { ...ctx.membership!, membershipStatus } }), denied);
  for (const status of ["draft", "locked", "archived", "suspended"] as const) assert.throws(() => requireMemberManagementAuthority({ ...ctx, room: { ...ctx.room!, status } }), denied);
});

test("tutor ownership remains the immutable room link and cannot come from a membership role", () => {
  const ctx = context(), owner = account({ identityId: ownerId, userId: "owner-user", role: "tutor", tutorVerificationStatus: "verified" });
  const owned = { ...ctx, actor: owner, owner, membership: { ...ctx.membership!, identityId: ownerId, membershipRole: "member" as const }, room: { ...ctx.room!, ownershipType: "tutor" as const, ownerIdentityId: ownerId } };
  assert.equal(requireMemberManagementAuthority(owned), "room_owner");
  assert.equal(requireMemberManagementAuthority({ ...owned, actor: ctx.actor, membership: ctx.membership }), "room_moderator");
  assert.throws(() => requireMemberManagementAuthority({ ...owned, blockConflict: true }), denied);
});

test("higher-authority restrictions expose only their existence and effective severity", () => {
  const current = layer("room_moderator"), higher = layer("platform_admin", { restrictionStatus: "banned", imposedAt: "secret-date", imposedByIdentityId: "secret-administrator" });
  const result = projectManagedMemberRestrictions("room_moderator", [current, higher]);
  assert.deepEqual(result, { effectiveRestrictionStatus: "banned", higherAuthorityRestriction: true, restrictions: [{ authority: "room_moderator", restrictionStatus: "restricted", imposedAt: current.imposedAt }] });
  assert(!JSON.stringify(result).includes("secret"));
});

test("restriction projection keeps original imposing authority without leaking audit/identity state", () => {
  const original = layer("room_owner"), result = projectManagedMemberRestrictions("platform_admin", [original]);
  assert.deepEqual(Object.keys(result.restrictions[0]).sort(), ["authority", "imposedAt", "restrictionStatus"]);
  assert.equal(result.restrictions[0].authority, "room_owner");
  for (const field of ["identityId", "roomId", "imposedByIdentityId", "clearedByIdentityId", "version", "source", "createdAt", "updatedAt"]) assert(!(field in result.restrictions[0]));
});

test("cleared restrictions never masquerade as effective current restrictions", () => {
  const result = projectManagedMemberRestrictions("room_owner", [layer("platform_admin", { active: false, restrictionStatus: "banned" })]);
  assert.deepEqual(result, { effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [] });
  assert.equal(projectManagedMemberRestrictions("platform_admin", [layer("room_owner", { restrictionStatus: "removed" }), layer("room_moderator", { restrictionStatus: "banned" })]).effectiveRestrictionStatus, "banned");
});
