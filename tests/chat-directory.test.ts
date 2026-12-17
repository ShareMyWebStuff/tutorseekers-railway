import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDirectoryCursorCodec } from "../src/lib/chat-rooms/directory-cursor.js";
import { canAccessRoomDirectory, canListMyRoom, canViewMemberRoomDetails } from "../src/lib/chat-rooms/directory-policy.js";
import { getDirectoryRoomAvailability, projectDirectoryRoomSummary } from "../src/lib/chat-rooms/directory-presentation.js";
import type { DirectoryRoomSummary } from "../src/lib/chat-rooms/directory-types.js";
import { parseDirectorySearchParams, validateDirectoryQuery } from "../src/lib/chat-rooms/directory-validation.js";
import { ChatRoomError, type ChatRoomAccount, type RoomPolicyContext } from "../src/lib/chat-rooms/types.js";

const account = (changes: Partial<ChatRoomAccount> = {}): ChatRoomAccount => ({ userId: "u", identityId: "i", role: "student", ageCategory: "adult", tutorVerificationStatus: "unverified", messagingStatus: "enabled", activeBan: false, ...changes });
const now = Date.parse("2026-12-17T12:00:00Z");
const context = (): RoomPolicyContext => ({
  actor: account(), owner: null, blockConflict: false, now,
  room: { id: "r", ownershipType: "platform", ownerIdentityId: null, createdByIdentityId: "admin", name: "Room", description: null, subject: null, educationLevel: null, visibility: "public", audience: "adults", status: "active", postingMode: "all_members", maxMembers: 30, rules: null, nextMessageSequence: "1", version: "0", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), expiresAt: null, archivedAt: null },
  membership: { roomId: "r", identityId: "i", membershipRole: "member", membershipStatus: "active", joinedAt: new Date(now).toISOString(), leftAt: null, membershipGeneration: "0", version: "0", restrictionRevision: "0", historyStartSequence: "1", lastReadSequence: "0", lastReadAt: null, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() },
});
const summary = (changes: Partial<DirectoryRoomSummary> = {}): DirectoryRoomSummary => ({ id: "r", name: "A safe room", description: "Description", subject: "Maths", educationLevel: "GCSE", ownershipType: "platform", hostName: "TutorSeekers Community", visibility: "public", status: "active", activeMembers: 1, maxMembers: 30, joined: false, availability: "available", ...changes });
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";

test("directory eligibility shares the canonical adult participant gate and excludes management authority", () => {
  for (const role of ["student", "parent_guardian", "tutor"] as const) assert(canAccessRoomDirectory(account({ role, tutorVerificationStatus: "verified" })).allowed);
  for (const change of [{ ageCategory: "unknown" }, { ageCategory: "under_18" }, { ageCategory: null }, { activeBan: true }, { messagingStatus: "restricted" }, { messagingStatus: null }, { role: "admin" }, { userId: null }, { identityId: null }, { role: "tutor", tutorVerificationStatus: "unverified" }] as const) assert.equal(canAccessRoomDirectory(account(change)).allowed, false);
  assert.equal(canAccessRoomDirectory(null).allowed, false);
});

test("member details allow legitimate discovery or membership, including locked private access", () => {
  const ctx = context();
  assert(canViewMemberRoomDetails({ ...ctx, membership: null }).allowed);
  assert(canListMyRoom(ctx).allowed);
  assert(canViewMemberRoomDetails({ ...ctx, room: { ...ctx.room!, visibility: "private", status: "locked" } }).allowed);
  assert.equal(canViewMemberRoomDetails({ ...ctx, membership: null, room: { ...ctx.room!, visibility: "private" } }).allowed, false);
  assert.equal(canViewMemberRoomDetails({ ...ctx, actor: account({ role: "admin" }) }).allowed, false);
});

test("directory lifecycle is narrower than historical reading and preserves restricted membership denial", () => {
  const ctx = context();
  for (const status of ["draft", "archived", "suspended"] as const) {
    assert.equal(canListMyRoom({ ...ctx, room: { ...ctx.room!, status } }).allowed, false);
    assert.equal(canViewMemberRoomDetails({ ...ctx, room: { ...ctx.room!, status } }).allowed, false);
  }
  for (const membershipStatus of ["removed", "restricted", "banned", "left"] as const) {
    const changed = { ...ctx, room: { ...ctx.room!, visibility: "private" as const }, membership: { ...ctx.membership!, membershipStatus, leftAt: new Date(now).toISOString() } };
    assert.equal(canListMyRoom(changed).allowed, false);
    assert.equal(canViewMemberRoomDetails(changed).allowed, false);
  }
});

test("directory availability distinguishes lock, joined capacity, full and membership approval", () => {
  assert.equal(getDirectoryRoomAvailability(summary()), "available");
  assert.equal(getDirectoryRoomAvailability(summary({ visibility: "approval_required" })), "approval_required");
  assert.equal(getDirectoryRoomAvailability(summary({ visibility: "private" })), "private");
  assert.equal(getDirectoryRoomAvailability(summary({ activeMembers: 30 })), "full");
  assert.equal(getDirectoryRoomAvailability(summary({ activeMembers: 30, joined: true })), "joined");
  assert.equal(getDirectoryRoomAvailability(summary({ status: "locked", joined: true })), "locked");
});

test("member summary projects an explicit safe allowlist even when source contains private fields", () => {
  const source = { ...summary(), ownerIdentityId: "private-owner", createdByIdentityId: "private-creator", nextMessageSequence: "42", lastReadSequence: "12", membershipGeneration: "3", version: "8", email: "private@example.test", rules: "Only details" };
  const dto = projectDirectoryRoomSummary(source);
  assert.deepEqual(Object.keys(dto).sort(), Object.keys(summary()).sort());
  for (const field of ["ownerIdentityId", "createdByIdentityId", "nextMessageSequence", "lastReadSequence", "membershipGeneration", "version", "email", "rules"]) assert(!(field in dto));
});

test("directory search parameters support direct section navigation and reject ambiguous/unknown input", () => {
  assert.deepEqual(parseDirectorySearchParams(new URLSearchParams()), { tab: "my-rooms" });
  for (const tab of ["my-rooms", "community", "tutors"] as const) assert.deepEqual(parseDirectorySearchParams({ tab }), { tab });
  for (const value of [new URLSearchParams("tab=community&tab=tutors"), new URLSearchParams("tab=wrong"), new URLSearchParams("sort=name"), { tab: ["community"] }, { cursor: "not-a-cursor" }]) assert.throws(() => parseDirectorySearchParams(value), invalid);
  assert.throws(() => validateDirectoryQuery({ limit: 500 }), invalid);
});

test("encrypted directory cursor is session/section scoped, opaque and tamper resistant", () => {
  const codec = createDirectoryCursorCodec("directory-unit-secret-32-characters-minimum");
  const position = { id: randomUUID(), revision: "a".repeat(32) };
  const token = codec.encode("session-a", "community", position);
  assert.deepEqual(codec.decode("session-a", "community", token), position);
  assert(!token.includes(position.id));
  assert(!Buffer.from(token.slice(3), "base64url").toString("utf8").includes(position.id));
  assert.throws(() => codec.decode("session-b", "community", token), invalid);
  assert.throws(() => codec.decode("session-a", "tutors", token), invalid);
  assert.throws(() => codec.decode("session-a", "community", token.slice(0, -8) + "AAAAAAAA"), invalid);
  assert.throws(() => codec.decode("session-a", "community", "v1." + "A".repeat(1600)), invalid);
  assert.throws(() => createDirectoryCursorCodec("short"));
});
