import type { PoolClient } from "pg";
import { isAccountRole } from "../../../shared/account-roles";
import { assertMessagingSession } from "./transactions";
import { canAccessConversation, canArchiveConversation, canReadMessages, canSendMessage, canStartConversation, canUpdateReadPosition } from "./permissions";
import { MessagingError, type BlockRelationship, type ConversationRecord, type GuardianRelationship, type MessagingActorIdentity, type MessagingOperation, type MessagingPolicyContext, type MessagingPolicyMember, type PermissionDecision, type StartConversationInput } from "./types";
import { validateUserId, validateUuid } from "./validation";

type MemberRow = Omit<MessagingPolicyMember, "participantType" | "status" | "leftAt" | "joinedAt" | "lastReadSequence" | "lastReadAt" | "archivedAt">;
type MembershipRow = Pick<MessagingPolicyMember, "identityId" | "participantType" | "status" | "leftAt" | "joinedAt" | "lastReadSequence" | "lastReadAt" | "archivedAt">;
const denyUnlessAllowed = (decision: PermissionDecision) => {
  if (!decision.allowed) throw new MessagingError("NOT_AUTHORIZED", decision.reason);
};
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function lockUsers(client: PoolClient, ids: readonly string[]): Promise<void> {
  await client.query('SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE', [ids]);
}
async function lockIdentities(client: PoolClient, ids: readonly string[]): Promise<void> {
  await client.query('SELECT id FROM messaging_identity WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
}
async function loadMembers(client: PoolClient, ids: readonly string[]): Promise<MemberRow[]> {
  const result = await client.query<MemberRow>(`
    SELECT i.id AS "identityId", i."userId", u.role, p."ageCategory", p."tutorVerificationStatus", p."messagingStatus",
      (u.id IS NULL OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))) AS "activeBan"
    FROM messaging_identity i LEFT JOIN "user" u ON u.id=i."userId" LEFT JOIN messaging_profile p ON p."userId"=u.id
    WHERE i.id=ANY($1::uuid[])`, [ids]);
  return result.rows.map((row) => ({ ...row, role: isAccountRole(row.role) ? row.role : null }));
}
async function loadSafeguards(client: PoolClient, ids: readonly string[], userIds: readonly string[]) {
  const profiles = await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=ANY($1::text[]) ORDER BY "userId" FOR SHARE', [userIds]);
  // An absent profile cannot be locked. Do not let a newly inserted profile in
  // the next READ COMMITTED snapshot confer eligibility without its own lock.
  if (profiles.rowCount !== new Set(userIds).size) throw new MessagingError("NOT_AUTHORIZED", "MESSAGING_NOT_ENABLED");
  const relationships = await client.query<GuardianRelationship>(`
    SELECT "guardianIdentityId","studentIdentityId",status,${utc('"verifiedAt"')} AS "verifiedAt",${utc('"revokedAt"')} AS "revokedAt"
    FROM guardian_student WHERE "guardianIdentityId"=ANY($1::uuid[]) AND "studentIdentityId"=ANY($1::uuid[])
      AND status='verified' AND "verifiedAt" IS NOT NULL AND "revokedAt" IS NULL
    ORDER BY id FOR SHARE`, [ids]);
  const blocks = await client.query<BlockRelationship>(`
    SELECT "blockerIdentityId","blockedIdentityId" FROM user_block
    WHERE "blockerIdentityId"=ANY($1::uuid[]) AND "blockedIdentityId"=ANY($1::uuid[])
    ORDER BY "blockerIdentityId","blockedIdentityId" FOR SHARE`, [ids]);
  return { relationships: relationships.rows, blocks: blocks.rows };
}
const userIds = (members: readonly { userId: string | null }[]) => members.flatMap((member) => member.userId === null ? [] : [member.userId]);

export async function authorizeStartConversation(client: PoolClient, identity: MessagingActorIdentity, input: StartConversationInput): Promise<MessagingPolicyContext> {
  const requested = [...new Set([identity.userId, validateUserId(input.tutorUserId),
    ...(input.studentUserId === undefined ? [] : [validateUserId(input.studentUserId)]),
    ...(input.guardianUserId === undefined ? [] : [validateUserId(input.guardianUserId)])])];
  await lockUsers(client, requested);
  await client.query('INSERT INTO messaging_identity ("userId") SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id ON CONFLICT ("userId") DO NOTHING', [requested]);
  const selected = await client.query<{ id: string }>('SELECT id FROM messaging_identity WHERE "userId"=ANY($1::text[]) ORDER BY id', [requested]);
  const ids = selected.rows.map((row) => row.id);
  await lockIdentities(client, ids);
  const safeguards = await loadSafeguards(client, ids, requested);
  const members = await loadMembers(client, ids);
  if (members.length !== requested.length) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
  if (members.find((member) => member.userId === input.tutorUserId)?.role !== "tutor" ||
      (input.studentUserId !== undefined && members.find((member) => member.userId === input.studentUserId)?.role !== "student") ||
      (input.guardianUserId !== undefined && members.find((member) => member.userId === input.guardianUserId)?.role !== "parent_guardian")) {
    throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
  }
  const actor = members.find((member) => member.userId === identity.userId);
  if (!actor) throw new MessagingError("AUTHENTICATION_REQUIRED");
  const conversationType = input.studentUserId !== undefined || input.guardianUserId !== undefined ? "supervised" : "direct";
  const guardianId = input.guardianUserId ?? (actor.role === "parent_guardian" ? actor.userId : null);
  const context: MessagingPolicyContext = {
    actorUserId: identity.userId, conversationType, createdByIdentityId: actor.identityId, ...safeguards,
    participants: members.map((member) => ({ ...member, participantType: conversationType === "supervised" && member.userId === guardianId ? "supervising_guardian" : "member",
      status: "active", leftAt: null, joinedAt: "", lastReadSequence: "0", lastReadAt: null, archivedAt: null })),
  };
  await assertMessagingSession(client, identity);
  denyUnlessAllowed(canStartConversation(context));
  return context;
}

export async function authorizeConversation(client: PoolClient, identity: MessagingActorIdentity, conversationId: string, operation: MessagingOperation = "access"): Promise<MessagingPolicyContext & { conversation: ConversationRecord }> {
  const id = validateUuid(conversationId);
  const member = await client.query('SELECT p."identityId" FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 AND i."userId"=$2', [id, identity.userId]);
  if (!member.rowCount) throw new MessagingError("NOT_AUTHORIZED", "NOT_A_PARTICIPANT");
  const initial = await client.query<{ identityId: string; userId: string | null }>('SELECT p."identityId",i."userId" FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 ORDER BY p."identityId" LIMIT 4', [id]);
  if (initial.rows.length > 3) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
  const ids = initial.rows.map((row) => row.identityId);
  await lockUsers(client, userIds(initial.rows));
  await lockIdentities(client, ids);
  const conversation = await client.query<ConversationRecord>(`
    SELECT c.id,c.subject,c."conversationType",c.status,c."createdByIdentityId",creator."userId" AS "createdByUserId",c."nextMessageSequence"::text,
      ${utc('c."createdAt"')} AS "createdAt",${utc('c."updatedAt"')} AS "updatedAt",${utc('c."lastMessageAt"')} AS "lastMessageAt"
    FROM conversation c JOIN messaging_identity creator ON creator.id=c."createdByIdentityId" WHERE c.id=$1 FOR UPDATE OF c`, [id]);
  if (!conversation.rowCount) throw new MessagingError("NOT_AUTHORIZED", "NOT_A_PARTICIPANT");
  const memberships = await client.query<MembershipRow>(`
    SELECT "identityId","participantType",status,"lastReadSequence"::text,${utc('"joinedAt"')} AS "joinedAt",
      ${utc('"lastReadAt"')} AS "lastReadAt",${utc('"archivedAt"')} AS "archivedAt",${utc('"leftAt"')} AS "leftAt"
    FROM conversation_participant WHERE "conversationId"=$1 ORDER BY "identityId" LIMIT 4 FOR SHARE`, [id]);
  if (memberships.rows.length !== ids.length || memberships.rows.some((row, index) => row.identityId !== ids[index])) {
    throw Object.assign(new Error("Messaging membership changed."), { code: "40001" });
  }
  const safeguards = await loadSafeguards(client, ids, userIds(initial.rows));
  const accounts = new Map((await loadMembers(client, ids)).map((account) => [account.identityId, account]));
  const context: MessagingPolicyContext & { conversation: ConversationRecord } = {
    actorUserId: identity.userId, conversationType: conversation.rows[0].conversationType,
    createdByIdentityId: conversation.rows[0].createdByIdentityId, conversation: conversation.rows[0], ...safeguards,
    participants: memberships.rows.map((membership) => ({ ...accounts.get(membership.identityId)!, ...membership })),
  };
  await assertMessagingSession(client, identity);
  const permissions = { access: canAccessConversation, send: canSendMessage, read: canReadMessages, updateRead: canUpdateReadPosition, archive: canArchiveConversation };
  denyUnlessAllowed(permissions[operation](context));
  return context;
}
