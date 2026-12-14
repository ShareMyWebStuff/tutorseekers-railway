import assert from "node:assert/strict";
import { test } from "node:test";
import { canAccessConversation, canAccessMemberAsGuardian, canArchiveConversation, canReadMessages, canSendMessage, canStartConversation, canUpdateReadPosition } from "../src/lib/messaging/permissions.js";
import type { MessagingPolicyContext, MessagingPolicyMember } from "../src/lib/messaging/types.js";

function member(userId: string, role: MessagingPolicyMember["role"], changes: Partial<MessagingPolicyMember> = {}): MessagingPolicyMember {
  return { identityId: userId, userId, role, ageCategory: "adult", tutorVerificationStatus: role === "tutor" ? "verified" : "unverified", messagingStatus: "enabled", activeBan: false,
    participantType: "member", status: "active", leftAt: null, joinedAt: "2026-01-01T00:00:00.000Z", lastReadSequence: "0", lastReadAt: null, archivedAt: null, ...changes };
}
function direct(changes: Partial<MessagingPolicyContext> = {}): MessagingPolicyContext {
  return { actorUserId: "student", conversationType: "direct", createdByIdentityId: "student", participants: [member("student", "student"), member("tutor", "tutor")], relationships: [], blocks: [], ...changes };
}
function supervised(changes: Partial<MessagingPolicyContext> = {}): MessagingPolicyContext {
  return { actorUserId: "student", conversationType: "supervised", createdByIdentityId: "student",
    participants: [member("student", "student", { ageCategory: "under_18" }), member("tutor", "tutor"), member("guardian", "parent_guardian", { participantType: "supervising_guardian" })],
    relationships: [{ guardianIdentityId: "guardian", studentIdentityId: "student", status: "verified", verifiedAt: "2026-01-01T00:00:00.000Z", revokedAt: null }], blocks: [], ...changes };
}
const allReadOperations = [canAccessConversation, canReadMessages, canUpdateReadPosition, canArchiveConversation];

test("adult students and eligible parents can initiate tutor contact, while tutors can reply", () => {
  const student = direct();
  assert(canStartConversation(student).allowed);
  assert(canSendMessage({ ...student, actorUserId: "tutor" }).allowed);
  const parent = direct({ actorUserId: "guardian", createdByIdentityId: "guardian", participants: [member("guardian", "parent_guardian"), member("tutor", "tutor")] });
  assert(canStartConversation(parent).allowed);
  assert(canSendMessage({ ...parent, actorUserId: "tutor" }).allowed);
});

for (const [name, changes] of [
  ["unverified tutor", { tutorVerificationStatus: "unverified" }],
  ["pending tutor", { tutorVerificationStatus: "pending" }],
  ["suspended tutor verification", { tutorVerificationStatus: "suspended" }],
  ["unknown tutor age", { ageCategory: "unknown" }],
  ["minor tutor", { ageCategory: "under_18" }],
  ["restricted messaging", { messagingStatus: "restricted" }],
  ["suspended messaging", { messagingStatus: "suspended" }],
  ["missing profile", { messagingStatus: null, ageCategory: null, tutorVerificationStatus: null }],
  ["active account ban", { activeBan: true }],
  ["deleted account", { userId: null, role: null }],
] as const) {
  test(`new and existing access reject ${name} based on authoritative eligibility`, () => {
    const context = direct({ participants: [member("student", "student"), member("tutor", "tutor", changes)] });
    assert.equal(canStartConversation(context).allowed, false);
    assert.equal(canSendMessage(context).allowed, false);
    for (const operation of allReadOperations) assert.equal(operation(context).allowed, false);
  });
}

for (const role of ["student", "parent_guardian", "tutor", "admin"] as const) {
  test(`roles alone never confer messaging eligibility (${role})`, () => {
    const context = direct({ actorUserId: "contact", createdByIdentityId: "contact", participants: [member("contact", role, { ageCategory: "unknown", messagingStatus: "pending" }), member("tutor", "tutor")] });
    assert.equal(canStartConversation(context).allowed, false);
  });
}

for (const [initiator, recipient] of [["tutor", "student"], ["tutor", "parent_guardian"], ["student", "student"], ["tutor", "tutor"], ["parent_guardian", "parent_guardian"], ["admin", "student"]] as const) {
  test(`the initial contact matrix denies ${initiator} initiating ${recipient}`, () => {
    const context = direct({ actorUserId: "initiator", createdByIdentityId: "initiator", participants: [member("initiator", initiator), member("recipient", recipient)] });
    assert.equal(canStartConversation(context).allowed, false);
  });
}

test("a student identified as under18 cannot create or use an unsupervised conversation", () => {
  const context = direct({ participants: [member("student", "student", { ageCategory: "under_18" }), member("tutor", "tutor")] });
  assert.deepEqual(canStartConversation(context), { allowed: false, reason: "GUARDIAN_REQUIRED" });
  assert.equal(canSendMessage({ ...context, actorUserId: "tutor" }).allowed, false);
  for (const operation of allReadOperations) assert.equal(operation(context).allowed, false);
});

test("a linked guardian or minor student can initiate supervised contact and each participant may reply", () => {
  const context = supervised();
  assert(canStartConversation(context).allowed);
  assert(canStartConversation({ ...context, actorUserId: "guardian", createdByIdentityId: "guardian" }).allowed);
  for (const actorUserId of ["student", "tutor", "guardian"]) {
    assert(canSendMessage({ ...context, actorUserId }).allowed);
    for (const operation of allReadOperations) assert(operation({ ...context, actorUserId }).allowed);
  }
  assert(canAccessMemberAsGuardian({ ...context, actorUserId: "guardian" }, "student").allowed);
});

for (const status of ["pending", "revoked", "rejected"] as const) {
  test(`${status} guardian relationships remove all supervised conversation authority`, () => {
    const context = supervised();
    const changed = { ...context, relationships: context.relationships.map((relationship) => ({ ...relationship, status, revokedAt: status === "revoked" ? "2026-02-01T00:00:00.000Z" : null })) };
    assert.equal(canStartConversation(changed).allowed, false);
    assert.equal(canSendMessage(changed).allowed, false);
    for (const operation of allReadOperations) assert.equal(operation(changed).allowed, false);
    assert.equal(canAccessMemberAsGuardian({ ...changed, actorUserId: "guardian" }, "student").allowed, false);
  });
}

test("required supervision cannot be replaced by stale membership, an unrelated guardian or adulthood inference", () => {
  const original = supervised();
  const variants: MessagingPolicyContext[] = [
    { ...original, participants: original.participants.filter((participant) => participant.userId !== "guardian") },
    { ...original, participants: original.participants.map((participant) => participant.userId === "guardian" ? { ...participant, status: "removed", leftAt: "2026-02-01T00:00:00.000Z" } : participant) },
    { ...original, relationships: [] },
    { ...original, relationships: [{ guardianIdentityId: "unrelated", studentIdentityId: "student", status: "verified", verifiedAt: "2026-01-01T00:00:00.000Z", revokedAt: null }] },
    { ...original, participants: original.participants.map((participant) => participant.userId === "student" ? { ...participant, ageCategory: "adult" } : participant) },
    { ...original, participants: original.participants.map((participant) => participant.userId === "guardian" ? { ...participant, messagingStatus: "suspended" } : participant) },
  ];
  for (const context of variants) {
    assert.equal(canSendMessage(context).allowed, false);
    for (const operation of allReadOperations) assert.equal(operation(context).allowed, false);
    assert.equal(canAccessMemberAsGuardian({ ...context, actorUserId: "guardian" }, "student").allowed, false);
  }
});

test("blocks deny direct sending in both directions and preserve otherwise authorized direct history", () => {
  for (const [blockerIdentityId, blockedIdentityId] of [["student", "tutor"], ["tutor", "student"]]) {
    const context = direct({ blocks: [{ blockerIdentityId, blockedIdentityId }] });
    assert.equal(canStartConversation(context).allowed, false);
    for (const actorUserId of ["student", "tutor"]) {
      assert.equal(canSendMessage({ ...context, actorUserId }).allowed, false);
      for (const operation of allReadOperations) assert(operation({ ...context, actorUserId }).allowed);
    }
  }
});

test("blocks affecting any required supervised participant deny further reading and sending", () => {
  for (const [blockerIdentityId, blockedIdentityId] of [["student", "tutor"], ["tutor", "guardian"], ["guardian", "student"]]) {
    const context = supervised({ blocks: [{ blockerIdentityId, blockedIdentityId }] });
    assert.equal(canStartConversation(context).allowed, false);
    assert.equal(canSendMessage(context).allowed, false);
    for (const operation of allReadOperations) assert.equal(operation(context).allowed, false);
  }
});

test("a known conversation ID, an unrelated guardian or an administrator is insufficient authority", () => {
  for (const actorUserId of ["unrelated", "administrator", "unrelated_guardian"]) {
    const context = supervised({ actorUserId });
    assert.deepEqual(canAccessConversation(context), { allowed: false, reason: "NOT_A_PARTICIPANT" });
    assert.equal(canSendMessage(context).allowed, false);
    assert.equal(canAccessMemberAsGuardian(context, "student").allowed, false);
  }
});

test("closed history remains readable while restricted conversations and removed membership deny access", () => {
  const base = direct();
  const metadata = { id: "conversation", subject: "Plain text", conversationType: "direct" as const, createdByIdentityId: "student", createdByUserId: "student", nextMessageSequence: "2", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", lastMessageAt: "2026-01-01T00:00:00.000Z" };
  const closed = { ...base, conversation: { ...metadata, status: "closed" as const } };
  assert.equal(canSendMessage(closed).allowed, false);
  for (const operation of allReadOperations) assert(operation(closed).allowed);
  const restricted = { ...base, conversation: { ...metadata, status: "restricted" as const } };
  for (const operation of [...allReadOperations, canSendMessage]) assert.equal(operation(restricted).allowed, false);
});
