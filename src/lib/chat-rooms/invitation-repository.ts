import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import type { TrustedMessagingActor } from "../messaging/actor";
import { conversationAccessSql } from "../messaging/access-sql";
import { canViewMemberRoomDetails } from "./directory-policy";
import { normalizeDirectoryText } from "./directory-validation";
import { validateRoomInvitationOptions, type RoomInvitationOptions } from "./invitation-config";
import { createRoomWorkflowTokenCodec, type WorkflowTokenData } from "./invitation-token";
import { roomWorkflowActions, type InvitationRecipient, type InvitationRoom, type RoomInvitationSummary, type RoomRequestActions, type RoomRequestSummary, type RoomWorkflowAction, type RoomWorkflowPage, type RoomWorkflowRateAction, type WorkflowMutationResult } from "./invitation-types";
import { canAccessRoomDirectory, canApproveMembership, canInviteMember, canParticipateInRoom, canRequestMembership } from "./permissions";
import { admitApprovedMemberInTransaction, assertRoomCapacityInTransaction, resolvePendingAdmissionWorkflows } from "./repository";
import { normalizedChatSearchSql } from "./search-normalization";
import { hasOwnerBlockConflict, loadMember, memberColumns, roomColumns, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoom, type ChatRoomAccount, type ChatRoomMember, type ChatRoomPage, type RoomPolicyContext } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomUuid, validateRoomVersion } from "./validation";

const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
const allow = (decision: Readonly<{ allowed: boolean }>) => { if (!decision.allowed) unavailable(); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
type Table = "chat_room_membership_request" | "chat_room_invitation";
type Row = Readonly<{
  id: string; roomId: string; personId: string; personUserId: string | null; inviterIdentityId: string | null; inviterUserId: string | null;
  status: string; createdAt: string; expiresAt: string | null; decidedAt: string | null; version: string;
  originalGeneration: string | null; originalVersion: string | null; originalRestrictionRevision: string | null;
  admittedGeneration: string | null; admittedVersion: string | null;
}>;
const rowSql = (table: Table) => `w.id,w."roomId",w."${table === "chat_room_invitation" ? "recipientIdentityId" : "applicantIdentityId"}" AS "personId",person."userId" AS "personUserId",
  ${table === "chat_room_invitation" ? 'w."inviterIdentityId",inviter."userId" AS "inviterUserId"' : 'NULL::uuid AS "inviterIdentityId",NULL::text AS "inviterUserId"'},
  w.status,${utc(table === "chat_room_invitation" ? 'w."createdAt"' : 'w."requestedAt"')} AS "createdAt",
  ${table === "chat_room_invitation" ? utc('w."expiresAt"') : "NULL::text"} AS "expiresAt",${utc('w."decidedAt"')} AS "decidedAt",w.version::text,
  w."originalGeneration"::text,w."originalVersion"::text,w."originalRestrictionRevision"::text,w."admittedGeneration"::text,w."admittedVersion"::text`;
const rowFrom = (table: Table) => `FROM ${table} w JOIN messaging_identity person ON person.id=w."${table === "chat_room_invitation" ? "recipientIdentityId" : "applicantIdentityId"}"
  ${table === "chat_room_invitation" ? 'LEFT JOIN messaging_identity inviter ON inviter.id=w."inviterIdentityId"' : ""}`;
const fence = (member: ChatRoomMember | null) => ({ generation: member?.membershipGeneration ?? null, memberVersion: member?.version ?? null, restrictionRevision: member?.restrictionRevision ?? null });
const matches = (row: Pick<Row, "originalGeneration" | "originalVersion" | "originalRestrictionRevision">, member: ChatRoomMember | null) => row.originalGeneration === null ? member === null
  : member?.membershipStatus === "left" && member.membershipGeneration === row.originalGeneration && member.version === row.originalVersion && member.restrictionRevision === row.originalRestrictionRevision;
const tokenMatches = (data: WorkflowTokenData, member: ChatRoomMember | null) => matches({ originalGeneration: data.generation ?? null, originalVersion: data.memberVersion ?? null, originalRestrictionRevision: data.restrictionRevision ?? null }, member);
function limit(value: unknown, maximum = 20): number { if (value === undefined) return maximum; if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ChatRoomError("INVALID_INPUT"); return value; }

async function audit(tx: ChatRoomTransaction, roomId: string, eventType: string, personId: string | null) {
  await tx.client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId") VALUES ($1,$2,$3,$4)', [roomId, tx.actor.identityId, eventType, personId]);
}
async function personContext(tx: ChatRoomTransaction, person: ChatRoomAccount): Promise<RoomPolicyContext> {
  return { ...tx.context, actor: person, membership: await loadMember(tx.client, tx.context.room!.id, person.identityId!), expectedGeneration: undefined,
    blockConflict: await hasOwnerBlockConflict(tx.client, person.identityId!, tx.context.room!.ownerIdentityId) };
}
function requireManager(context: RoomPolicyContext, approval = false) { allow(approval ? canApproveMembership(context) : canInviteMember(context)); }
function newApplicant(context: RoomPolicyContext) {
  allow(canParticipateInRoom(context));
  if (context.membership && context.membership.membershipStatus !== "left") return conflict();
}

const accountEligibleSql = (user: string, profile: string) => `(${user}.role IN ('student','parent_guardian','tutor')
  AND ${profile}."ageCategory"='adult' AND ${profile}."messagingStatus"='enabled'
  AND (${user}.role<>'tutor' OR ${profile}."tutorVerificationStatus"='verified')
  AND (${user}.banned IS DISTINCT FROM TRUE OR ${user}."banExpires"<=clock_timestamp()))`;
const audienceSql = (user: string, identity: string) => `(r.audience='adults' OR (r.audience='verified_tutors' AND ${user}.role='tutor')
  OR (r.audience='adult_students' AND ${user}.role='student') OR (r.audience='adult_guardians' AND ${user}.role='parent_guardian') OR r."ownerIdentityId"=${identity})`;
const noBlockSql = (first: string, second: string) => `(${first} IS NULL OR ${second} IS NULL OR NOT EXISTS (SELECT 1 FROM user_block b
  WHERE (b."blockerIdentityId"=${first} AND b."blockedIdentityId"=${second}) OR (b."blockedIdentityId"=${first} AND b."blockerIdentityId"=${second})))`;

/** Recipient-indexed aggregate mirrors the same canonical policy used by the
 * bounded DTO projection. There is no per-invitation count/permission query. */
const actionableInvitationCountSql = `SELECT count(*)::int AS count FROM chat_room_invitation w JOIN chat_room r ON r.id=w."roomId"
  JOIN messaging_identity recipient ON recipient.id=w."recipientIdentityId" JOIN "user" recipient_user ON recipient_user.id=recipient."userId"
  JOIN messaging_profile recipient_profile ON recipient_profile."userId"=recipient_user.id
  JOIN messaging_identity inviter ON inviter.id=w."inviterIdentityId" JOIN "user" inviter_user ON inviter_user.id=inviter."userId"
  LEFT JOIN messaging_profile inviter_profile ON inviter_profile."userId"=inviter_user.id
  LEFT JOIN messaging_identity owner ON owner.id=r."ownerIdentityId" LEFT JOIN "user" owner_user ON owner_user.id=owner."userId"
  LEFT JOIN messaging_profile owner_profile ON owner_profile."userId"=owner_user.id
  LEFT JOIN chat_room_member target_member ON target_member."roomId"=r.id AND target_member."identityId"=recipient.id
  LEFT JOIN chat_room_member inviter_member ON inviter_member."roomId"=r.id AND inviter_member."identityId"=inviter.id
  WHERE w."recipientIdentityId"=$1 AND w.status='pending' AND w."expiresAt">clock_timestamp()
    AND r.status='active' AND r.audience<>'supervised' AND (r."expiresAt" IS NULL OR r."expiresAt">clock_timestamp())
    AND ${accountEligibleSql("recipient_user", "recipient_profile")} AND ${audienceSql("recipient_user", "recipient.id")}
    AND (r."ownershipType"='platform' OR (owner_user.role='tutor' AND ${accountEligibleSql("owner_user", "owner_profile")}))
    AND (inviter_user.banned IS DISTINCT FROM TRUE OR inviter_user."banExpires"<=clock_timestamp())
    AND (inviter_user.role='admin' OR (${accountEligibleSql("inviter_user", "inviter_profile")}
      AND ${audienceSql("inviter_user", "inviter.id")} AND (r."ownerIdentityId"=inviter.id OR (inviter_member."membershipStatus"='active' AND inviter_member."leftAt" IS NULL AND inviter_member."membershipRole"='moderator'))
      AND ${noBlockSql("inviter.id", 'r."ownerIdentityId"')}))
    AND ${noBlockSql("recipient.id", 'r."ownerIdentityId"')} AND ${noBlockSql("recipient.id", "inviter.id")}
    AND ((w."originalGeneration" IS NULL AND target_member."roomId" IS NULL) OR (target_member."membershipStatus"='left'
      AND target_member."membershipGeneration"=w."originalGeneration" AND target_member.version=w."originalVersion"
      AND target_member."restrictionRevision"=w."originalRestrictionRevision"))`;

/** Bounded read-only policy batch. Only safe projections below leave the DAL;
 * protected accounts/membership fences remain internal. */
async function contexts(tx: ChatRoomTransaction, roomIds: readonly string[], additionalIds: readonly string[] = []) {
  const rooms = (await tx.client.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=ANY($1::uuid[])`, [roomIds])).rows;
  const ids = [...new Set([tx.actor.identityId!, ...rooms.flatMap(room => room.ownerIdentityId ? [room.ownerIdentityId] : []), ...additionalIds])];
  const accounts = (await tx.client.query<ChatRoomAccount & { displayName: string }>(`SELECT i.id AS "identityId",i."userId",u.role,p."ageCategory",p."tutorVerificationStatus",p."messagingStatus",
    (u.id IS NULL OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))) AS "activeBan",
    COALESCE(NULLIF(left(btrim(u.name),100),''),'Former member') AS "displayName"
    FROM messaging_identity i LEFT JOIN "user" u ON u.id=i."userId" LEFT JOIN messaging_profile p ON p."userId"=u.id WHERE i.id=ANY($1::uuid[])`, [ids])).rows;
  const members = (await tx.client.query<ChatRoomMember>(`SELECT ${memberColumns} FROM chat_room_member m WHERE m."roomId"=ANY($1::uuid[]) AND m."identityId"=ANY($2::uuid[])`, [roomIds, ids])).rows;
  const blocks = (await tx.client.query<{ blockerIdentityId: string; blockedIdentityId: string }>('SELECT "blockerIdentityId","blockedIdentityId" FROM user_block WHERE "blockerIdentityId"=ANY($1::uuid[]) AND "blockedIdentityId"=ANY($1::uuid[])', [ids])).rows;
  const account = (id: string) => id === tx.actor.identityId ? { ...tx.actor, displayName: accounts.find(item => item.identityId === id)?.displayName ?? "Member" } : accounts.find(item => item.identityId === id) ?? null;
  const blocked = (first: string | null, second: string | null) => !!first && !!second && blocks.some(edge => (edge.blockerIdentityId === first && edge.blockedIdentityId === second) || (edge.blockerIdentityId === second && edge.blockedIdentityId === first));
  const context = (roomId: string, actorId = tx.actor.identityId!): RoomPolicyContext => {
    const room = rooms.find(item => item.id === roomId) ?? null;
    return { ...tx.context, actor: account(actorId), room, owner: room?.ownerIdentityId ? account(room.ownerIdentityId) : null,
      membership: members.find(member => member.roomId === roomId && member.identityId === actorId) ?? null, blockConflict: blocked(actorId, room?.ownerIdentityId ?? null) };
  };
  const roomDto = (roomId: string): InvitationRoom | null => {
    const room = rooms.find(item => item.id === roomId); if (!room) return null;
    return { id: room.id, name: room.name, hostName: room.ownershipType === "platform" ? "TutorSeekers Community" : account(room.ownerIdentityId!)?.displayName ?? "Tutor", description: room.description, subject: room.subject, educationLevel: room.educationLevel, visibility: room.visibility };
  };
  return { context, account, blocked, roomDto };
}

export function createRoomInvitationRepository(pool: Pick<Pool, "connect">, options: RoomInvitationOptions = {}) {
  validateRoomFields(options, ["secret", "invitationDurationSeconds", "declineCooldownSeconds", "reinvitationCooldownSeconds", "readLimit", "writeLimit", "inviteLimit"]);
  const config = validateRoomInvitationOptions(options), codec = () => createRoomWorkflowTokenCodec(options.secret ?? process.env.BETTER_AUTH_SECRET ?? "");
  const token = (actor: TrustedMessagingActor, scope: string, action: string, data: WorkflowTokenData) => codec().encode(actor, scope, action, data);
  const rowTokens = (actor: TrustedMessagingActor, row: Row, action: string) => token(actor, row.roomId, action, { id: row.id, version: row.version, targetUserId: row.personUserId, targetIdentityId: row.personId, inviterUserId: row.inviterUserId });
  const cursorId = (actor: TrustedMessagingActor, scope: string, cursor?: string) => cursor === undefined ? null : validateRoomUuid(codec().decode(actor, scope, "cursor", cursor).id);
  const cursorToken = (actor: TrustedMessagingActor, scope: string, id: string) => token(actor, scope, "cursor", { id });
  const selfRequest = (actor: TrustedMessagingActor, row: Row, batch: Awaited<ReturnType<typeof contexts>>, manager = false): RoomRequestSummary => ({
    id: row.id, roomId: row.roomId, status: row.status as RoomRequestSummary["status"], requestedAt: row.createdAt, decidedAt: row.decidedAt,
    room: manager || canViewMemberRoomDetails(batch.context(row.roomId)).allowed ? batch.roomDto(row.roomId) : null,
    applicantName: manager ? batch.account(row.personId)?.displayName ?? "Former member" : null, accountType: manager ? batch.account(row.personId)?.role ?? null : null,
    cancelToken: !manager && row.status === "pending" ? rowTokens(actor, row, "cancel-request") : null,
    approveToken: manager && row.status === "pending" ? rowTokens(actor, row, "approve-request") : null,
    declineToken: manager && row.status === "pending" ? rowTokens(actor, row, "decline-request") : null,
  });
  const invitationVisible = (row: Row, batch: Awaited<ReturnType<typeof contexts>>, actorId: string) => {
    const target = batch.context(row.roomId, actorId), manager = row.inviterIdentityId ? batch.context(row.roomId, row.inviterIdentityId) : null;
    return row.status === "pending" && row.expiresAt !== null && Date.parse(row.expiresAt) > target.now
      && target.room?.status === "active" && canParticipateInRoom(target).allowed && matches(row, target.membership)
      && manager !== null && (target.room.visibility === "approval_required" ? canApproveMembership(manager) : canInviteMember(manager)).allowed
      && !batch.blocked(row.personId, row.inviterIdentityId);
  };
  const invitationSummary = (actor: TrustedMessagingActor, row: Row, batch: Awaited<ReturnType<typeof contexts>>, manager = false): RoomInvitationSummary => {
    const visible = invitationVisible(row, batch, row.personId), expired = row.status === "pending" && row.expiresAt !== null && Date.parse(row.expiresAt) <= batch.context(row.roomId).now;
    return { id: row.id, roomId: row.roomId, status: expired ? "expired" : row.status as RoomInvitationSummary["status"], createdAt: row.createdAt, expiresAt: row.expiresAt!,
      room: manager || visible || canViewMemberRoomDetails(batch.context(row.roomId)).allowed ? batch.roomDto(row.roomId) : null,
      recipientName: manager ? batch.account(row.personId)?.displayName ?? "Former member" : null, accountType: manager ? batch.account(row.personId)?.role ?? null : null,
      acceptToken: !manager && visible ? rowTokens(actor, row, "accept-invitation") : null,
      declineToken: !manager && row.status === "pending" && !expired ? rowTokens(actor, row, "decline-invitation") : null,
      revokeToken: manager && row.status === "pending" && !expired ? rowTokens(actor, row, "revoke-invitation") : null };
  };

  return Object.freeze({
    getRoomRequestActions(actor: TrustedMessagingActor, input: Readonly<{ roomIds: readonly string[] }>): Promise<Readonly<Record<string, RoomRequestActions>>> {
      validateRoomFields(input, ["roomIds"]); if (!Array.isArray(input.roomIds) || input.roomIds.length > 12) throw new ChatRoomError("INVALID_INPUT");
      const ids = [...new Set(input.roomIds.map(validateRoomUuid))];
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const batch = await contexts(tx, ids), result: Record<string, RoomRequestActions> = {};
        const rows = (await tx.client.query<Row>(`SELECT DISTINCT ON (w."roomId") ${rowSql("chat_room_membership_request")} ${rowFrom("chat_room_membership_request")}
          WHERE w."applicantIdentityId"=$1 AND w."roomId"=ANY($2::uuid[]) ORDER BY w."roomId",w."requestedAt" DESC,w.id DESC`, [tx.actor.identityId, ids])).rows;
        for (const roomId of ids) {
          const context = batch.context(roomId); if (!canViewMemberRoomDetails(context).allowed) continue;
          const previous = rows.find(row => row.roomId === roomId), cooldownUntil = previous?.status === "declined" && previous.decidedAt ? new Date(Date.parse(previous.decidedAt) + config.declineCooldownSeconds * 1_000).toISOString() : null;
          const pendingRequest = previous?.status === "pending" ? selfRequest(actor, previous, batch) : null;
          result[roomId] = { requestToken: !pendingRequest && (!cooldownUntil || Date.parse(cooldownUntil) <= context.now) && canRequestMembership(context).allowed ? token(actor, roomId, "request", { ...fence(context.membership), id: randomUUID(), priorId: previous?.id ?? null, priorVersion: previous?.version ?? null }) : null,
            pendingRequest, cooldownUntil: cooldownUntil && Date.parse(cooldownUntil) > context.now ? cooldownUntil : null };
        }
        return result;
      });
    },

    async listMyRequests(actor: TrustedMessagingActor, input: Readonly<{ cursor?: string; limit?: number }> = {}): Promise<RoomWorkflowPage<RoomRequestSummary>> {
      validateRoomFields(input, ["cursor", "limit"]); const size = limit(input.limit), cursor = cursorId(actor, "my-requests", input.cursor);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const rows = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_membership_request")} ${rowFrom("chat_room_membership_request")} WHERE w."applicantIdentityId"=$1 AND ($2::uuid IS NULL OR w.id<$2) ORDER BY w.id DESC LIMIT $3`, [tx.actor.identityId, cursor, size + 1])).rows;
        const count = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_membership_request WHERE "applicantIdentityId"=$1 AND status=\'pending\'', [tx.actor.identityId])).rows[0].count;
        const selected = rows.slice(0, size), batch = await contexts(tx, selected.map(row => row.roomId));
        return { items: selected.map(row => selfRequest(actor, row, batch)), nextCursor: rows.length > size ? cursorToken(actor, "my-requests", selected.at(-1)!.id) : null, pendingCount: count };
      });
    },

    async listMyInvitations(actor: TrustedMessagingActor, input: Readonly<{ cursor?: string; limit?: number }> = {}): Promise<RoomWorkflowPage<RoomInvitationSummary>> {
      validateRoomFields(input, ["cursor", "limit"]); const size = limit(input.limit), cursor = cursorId(actor, "my-invitations", input.cursor);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const rows = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_invitation")} ${rowFrom("chat_room_invitation")} WHERE w."recipientIdentityId"=$1 AND ($2::uuid IS NULL OR w.id<$2) ORDER BY w.id DESC LIMIT $3`, [tx.actor.identityId, cursor, size + 1])).rows;
        const selected = rows.slice(0, size), batch = await contexts(tx, selected.map(row => row.roomId), selected.flatMap(row => [row.personId, row.inviterIdentityId!]));
        const count = canAccessRoomDirectory(tx.actor).allowed ? (await tx.client.query<{ count: number }>(actionableInvitationCountSql, [tx.actor.identityId])).rows[0].count : 0;
        return { items: selected.map(row => invitationSummary(actor, row, batch)), nextCursor: rows.length > size ? cursorToken(actor, "my-invitations", selected.at(-1)!.id) : null, pendingCount: count };
      });
    },

    listRoomRequests(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; cursor?: string; limit?: number }>): Promise<RoomWorkflowPage<RoomRequestSummary>> {
      validateRoomFields(input, ["roomId", "cursor", "limit"]); const roomId = validateRoomUuid(input.roomId), size = limit(input.limit), scope = `room-requests:${roomId}`, cursor = cursorId(actor, scope, input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireManager(tx.context); if (tx.context.room!.visibility !== "approval_required") return { items: [], nextCursor: null, pendingCount: 0 };
        requireManager(tx.context, true);
        const rows = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_membership_request")} ${rowFrom("chat_room_membership_request")} WHERE w."roomId"=$1 AND ($2::uuid IS NULL OR w.id<$2) ORDER BY w.id DESC LIMIT $3`, [roomId, cursor, size + 1])).rows;
        const selected = rows.slice(0, size), batch = await contexts(tx, [roomId], selected.map(row => row.personId));
        const count = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_membership_request WHERE "roomId"=$1 AND status=\'pending\'', [roomId])).rows[0].count;
        return { items: selected.map(row => selfRequest(actor, row, batch, true)), nextCursor: rows.length > size ? cursorToken(actor, scope, selected.at(-1)!.id) : null, pendingCount: count };
      });
    },

    listRoomInvitations(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; cursor?: string; limit?: number }>): Promise<RoomWorkflowPage<RoomInvitationSummary>> {
      validateRoomFields(input, ["roomId", "cursor", "limit"]); const roomId = validateRoomUuid(input.roomId), size = limit(input.limit), scope = `room-invitations:${roomId}`, cursor = cursorId(actor, scope, input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireManager(tx.context);
        const rows = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_invitation")} ${rowFrom("chat_room_invitation")} WHERE w."roomId"=$1 AND ($2::uuid IS NULL OR w.id<$2) ORDER BY w.id DESC LIMIT $3`, [roomId, cursor, size + 1])).rows;
        const selected = rows.slice(0, size), batch = await contexts(tx, [roomId], selected.flatMap(row => [row.personId, row.inviterIdentityId!]));
        const count = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_invitation WHERE "roomId"=$1 AND status=\'pending\' AND "expiresAt">clock_timestamp()', [roomId])).rows[0].count;
        return { items: selected.map(row => invitationSummary(actor, row, batch, true)), nextCursor: rows.length > size ? cursorToken(actor, scope, selected.at(-1)!.id) : null, pendingCount: count };
      });
    },

    searchRecipients(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; search: string; cursor?: string; limit?: number }>): Promise<ChatRoomPage<InvitationRecipient>> {
      validateRoomFields(input, ["roomId", "search", "cursor", "limit"]); const roomId = validateRoomUuid(input.roomId), size = limit(input.limit, 10);
      const search = normalizeDirectoryText(input.search);
      if ([...search].length < 2) throw new ChatRoomError("INVALID_INPUT");
      const scope = `recipients:${roomId}:${search}`, cursor = cursorId(actor, scope, input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireManager(tx.context); await assertRoomCapacityInTransaction(tx);
        const rows = (await tx.client.query<{ identityId: string; userId: string; displayName: string; role: ChatRoomAccount["role"]; generation: string | null; memberVersion: string | null; restrictionRevision: string | null; priorId: string | null; priorVersion: string | null }>(`SELECT target.id AS "identityId",u.id AS "userId",COALESCE(NULLIF(left(btrim(u.name),100),''),'Member') AS "displayName",u.role,
          m."membershipGeneration"::text AS generation,m.version::text AS "memberVersion",m."restrictionRevision"::text AS "restrictionRevision",latest.id AS "priorId",latest.version::text AS "priorVersion"
          FROM messaging_identity target JOIN "user" u ON u.id=target."userId" JOIN messaging_profile p ON p."userId"=u.id
          LEFT JOIN chat_room_member m ON m."roomId"=$3 AND m."identityId"=target.id
          LEFT JOIN LATERAL (SELECT prior.id,prior.version FROM chat_room_invitation prior WHERE prior."roomId"=$3 AND prior."recipientIdentityId"=target.id ORDER BY prior."createdAt" DESC,prior.id DESC LIMIT 1) latest ON true
          WHERE target.id<>$2 AND ($4::uuid IS NULL OR target.id>$4) AND strpos(lower(${normalizedChatSearchSql("left(btrim(u.name),100)")}),lower($5))>0
            AND u.role IN ('student','parent_guardian','tutor') AND p."ageCategory"='adult' AND p."messagingStatus"='enabled'
            AND (u.role<>'tutor' OR p."tutorVerificationStatus"='verified') AND (u.banned IS DISTINCT FROM TRUE OR u."banExpires"<=clock_timestamp())
            AND (m."roomId" IS NULL OR m."membershipStatus"='left')
            AND EXISTS (SELECT 1 FROM conversation c JOIN conversation_participant peer ON peer."conversationId"=c.id AND peer."identityId"=target.id
              WHERE c."conversationType"='direct' AND ${conversationAccessSql("$1", "c", "send")})
            AND NOT EXISTS (SELECT 1 FROM user_block b WHERE (b."blockerIdentityId"=target.id AND b."blockedIdentityId" IN ($2,$6)) OR (b."blockedIdentityId"=target.id AND b."blockerIdentityId" IN ($2,$6)))
            AND ($7='adults' OR ($7='verified_tutors' AND u.role='tutor') OR ($7='adult_students' AND u.role='student') OR ($7='adult_guardians' AND u.role='parent_guardian'))
          ORDER BY target.id LIMIT $8`, [tx.actor.userId, tx.actor.identityId, roomId, cursor, search, tx.context.room!.ownerIdentityId, tx.context.room!.audience, size + 1])).rows;
        const selected = rows.slice(0, size), items: InvitationRecipient[] = [];
        for (const row of selected) {
          items.push({ displayName: row.displayName, accountType: row.role!, inviteToken: token(actor, roomId, "invite", { targetIdentityId: row.identityId, targetUserId: row.userId, generation: row.generation, memberVersion: row.memberVersion, restrictionRevision: row.restrictionRevision, id: randomUUID(), priorId: row.priorId, priorVersion: row.priorVersion }) });
        }
        return { items, nextCursor: rows.length > size ? cursorToken(actor, scope, selected.at(-1)!.identityId) : null };
      });
    },

    mutate(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; action: RoomWorkflowAction; token: string }>): Promise<WorkflowMutationResult> {
      validateRoomFields(input, ["roomId", "action", "token"]); const roomId = validateRoomUuid(input.roomId), action = validateRoomEnum(input.action, roomWorkflowActions), data = codec().decode(actor, roomId, action, input.token);
      const targetUserIds = [...new Set([data.targetUserId, data.inviterUserId].filter((id): id is string => typeof id === "string" && id.length > 0))];
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds }, async tx => {
        if (!tx.context.room) return unavailable();
        if (action === "request") {
          allow(canRequestMembership(tx.context)); if (!tokenMatches(data, tx.context.membership)) return conflict();
          const existing = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_membership_request")} ${rowFrom("chat_room_membership_request")} WHERE w."roomId"=$1 AND w."applicantIdentityId"=$2 ORDER BY w."requestedAt" DESC,w.id DESC LIMIT 1`, [roomId, tx.actor.identityId])).rows[0];
          const proposed = validateRoomUuid(data.id);
          if (existing?.id === proposed) { if (existing.status !== "pending") return conflict(); return { status: "pending", idempotent: true }; }
          if ((existing?.id ?? null) !== (data.priorId ?? null) || (existing?.version ?? null) !== (data.priorVersion ?? null) || existing?.status === "pending") return conflict();
          if (existing?.status === "declined" && existing.decidedAt && Date.parse(existing.decidedAt) + config.declineCooldownSeconds * 1_000 > tx.context.now) return conflict();
          await tx.client.query('INSERT INTO chat_room_membership_request (id,"roomId","applicantIdentityId","originalGeneration","originalVersion","originalRestrictionRevision") VALUES ($1,$2,$3,$4,$5,$6)', [proposed, roomId, tx.actor.identityId, data.generation, data.memberVersion, data.restrictionRevision]);
          await audit(tx, roomId, "membership_requested", tx.actor.identityId); return { status: "pending", idempotent: false };
        }
        if (action === "invite") {
          requireManager(tx.context); const target = data.targetUserId ? tx.account(data.targetUserId) : null;
          if (!target || target.identityId !== data.targetIdentityId || target.identityId === tx.actor.identityId) return unavailable();
          const targetState = await personContext(tx, target); newApplicant(targetState); if (!tokenMatches(data, targetState.membership)) return conflict();
          if (await hasOwnerBlockConflict(tx.client, tx.actor.identityId!, target.identityId)) return unavailable();
          const relationship = (await tx.client.query<{ allowed: boolean }>(`SELECT EXISTS (SELECT 1 FROM conversation c JOIN conversation_participant peer ON peer."conversationId"=c.id AND peer."identityId"=$2 WHERE c."conversationType"='direct' AND ${conversationAccessSql("$1", "c", "send")}) AS allowed`, [tx.actor.userId, target.identityId])).rows[0].allowed;
          if (!relationship) return unavailable();
          const existing = (await tx.client.query<Row>(`SELECT ${rowSql("chat_room_invitation")} ${rowFrom("chat_room_invitation")} WHERE w."roomId"=$1 AND w."recipientIdentityId"=$2 ORDER BY w."createdAt" DESC,w.id DESC LIMIT 1`, [roomId, target.identityId])).rows[0];
          const proposed = validateRoomUuid(data.id);
          if (existing?.id === proposed) { if (existing.status !== "pending" || !existing.expiresAt || Date.parse(existing.expiresAt) <= tx.context.now) return conflict(); return { status: "pending", idempotent: true }; }
          if ((existing?.id ?? null) !== (data.priorId ?? null) || (existing?.version ?? null) !== (data.priorVersion ?? null)) return conflict();
          if (existing?.status === "pending" && existing.expiresAt && Date.parse(existing.expiresAt) > tx.context.now) return conflict();
          const expired = await tx.client.query('UPDATE chat_room_invitation SET status=\'expired\' WHERE "roomId"=$1 AND "recipientIdentityId"=$2 AND status=\'pending\' AND "expiresAt"<=clock_timestamp() RETURNING id', [roomId, target.identityId]);
          if (expired.rowCount) await audit(tx, roomId, "invitation_expired", target.identityId);
          if (existing?.status === "declined" && existing.decidedAt && Date.parse(existing.decidedAt) + config.reinvitationCooldownSeconds * 1_000 > tx.context.now) return conflict();
          await assertRoomCapacityInTransaction(tx);
          await tx.client.query('INSERT INTO chat_room_invitation (id,"roomId","inviterIdentityId","recipientIdentityId","expiresAt","originalGeneration","originalVersion","originalRestrictionRevision") VALUES ($1,$2,$3,$4,clock_timestamp()+$5::int*interval \'1 second\',$6,$7,$8)', [proposed, roomId, tx.actor.identityId, target.identityId, config.invitationDurationSeconds, data.generation, data.memberVersion, data.restrictionRevision]);
          await audit(tx, roomId, "invitation_created", target.identityId); return { status: "pending", idempotent: false };
        }
        const isInvitation = action.endsWith("invitation"), table: Table = isInvitation ? "chat_room_invitation" : "chat_room_membership_request";
        const id = validateRoomUuid(data.id), expectedVersion = validateRoomVersion(data.version);
        const row = (await tx.client.query<Row>(`SELECT ${rowSql(table)} ${rowFrom(table)} WHERE w.id=$1 AND w."roomId"=$2 FOR UPDATE OF w`, [id, roomId])).rows[0] ?? unavailable();
        if (row.personId !== data.targetIdentityId || row.personUserId !== data.targetUserId || row.inviterUserId !== data.inviterUserId) return unavailable();
        const memberAction = ["cancel-request", "accept-invitation", "decline-invitation"].includes(action);
        if (memberAction && row.personId !== tx.actor.identityId) return unavailable();
        if (!memberAction) requireManager(tx.context, action === "approve-request" || action === "decline-request");
        const desired = action === "cancel-request" ? "cancelled" : action === "approve-request" ? "approved" : action === "accept-invitation" ? "accepted" : action === "revoke-invitation" ? "revoked" : "declined";
        const admission = action === "approve-request" || action === "accept-invitation";
        if (row.status === desired && BigInt(row.version) === BigInt(expectedVersion) + BigInt(1)) {
          if (admission) {
            const target = row.personUserId ? tx.account(row.personUserId) : null; if (!target) return unavailable();
            const current = await personContext(tx, target); allow(canViewMemberRoomDetails(current));
            if (current.membership?.membershipStatus !== "active" || current.membership.membershipGeneration !== row.admittedGeneration || current.membership.version !== row.admittedVersion) return conflict();
          }
          return { status: desired, idempotent: true, ...(admission ? { membership: "joined" as const } : {}) };
        }
        if (row.status !== "pending" || row.version !== expectedVersion) return conflict();
        if (isInvitation && row.expiresAt && Date.parse(row.expiresAt) <= tx.context.now) return conflict();
        let admitted: ChatRoomMember | null = null;
        if (admission) {
          const target = row.personUserId ? tx.account(row.personUserId) : null; if (!target || target.identityId !== row.personId) return unavailable();
          let manager = tx.context;
          if (isInvitation) {
            const inviter = row.inviterUserId ? tx.account(row.inviterUserId) : null; if (!inviter || inviter.identityId !== row.inviterIdentityId) return unavailable();
            manager = await personContext(tx, inviter); requireManager(manager, tx.context.room.visibility === "approval_required");
          }
          if (await hasOwnerBlockConflict(tx.client, target.identityId!, manager.actor!.identityId)) return unavailable();
          admitted = await admitApprovedMemberInTransaction(tx, manager, target, { generation: row.originalGeneration, version: row.originalVersion, restrictionRevision: row.originalRestrictionRevision });
        }
        const decision = await tx.client.query(`UPDATE ${table} SET status=$2,"decidedByIdentityId"=$3,"admittedGeneration"=$4,"admittedVersion"=$5
          WHERE id=$1 AND status='pending' AND version=$6${isInvitation ? ' AND "expiresAt">clock_timestamp()' : ""}`,
        [row.id, desired, tx.actor.identityId, admitted?.membershipGeneration ?? null, admitted?.version ?? null, expectedVersion]);
        // Check real database time at the final consent transition, after any
        // admission work. Expiry during that work rolls back member and audit.
        if (decision.rowCount !== 1) return conflict();
        const event = action === "cancel-request" ? "membership_request_cancelled" : action === "approve-request" ? "membership_request_approved" : action === "decline-request" ? "membership_request_declined" : action === "revoke-invitation" ? "invitation_revoked" : action === "accept-invitation" ? "invitation_accepted" : "invitation_declined";
        await audit(tx, roomId, event, row.personId);
        if (admitted) {
          await resolvePendingAdmissionWorkflows(tx, roomId, row.personId);
        }
        return { status: desired, idempotent: false, ...(admission ? { membership: "joined" as const } : {}) };
      });
    },

    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: RoomWorkflowRateAction }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action"]); const action = validateRoomEnum(input.action, ["workflow-read", "workflow-write", "workflow-invite"] as const);
      const maximum = action === "workflow-read" ? config.readLimit : action === "workflow-invite" ? config.inviteLimit : config.writeLimit;
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_workflow_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_workflow_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_workflow_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_workflow_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_workflow_rate_limit."requestCount"+1,$3::int+1) END RETURNING "requestCount","windowExpiresAt"
      ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, action, maximum])).rows[0]);
    },
  });
}
