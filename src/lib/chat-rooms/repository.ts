import type { Pool, PoolClient } from "pg";
import type { TrustedMessagingActor } from "../messaging/actor";
import { validateUserId } from "../messaging/validation";
import { canApproveMembership, canChangeMembership, canChangeRoomStatus, canCreatePlatformRoom, canCreateTutorRoom, canInviteMember, canJoinRoom, canManageRoom, canModerateRoom, canParticipateInRoom, canReadRoomMessages, canSendRoomMessage, canViewRoomDetails } from "./permissions";
import { ChatRoomError, type ChatRoom, type ChatRoomAccount, type ChatRoomMember, type ChatRoomMessage, type ChatRoomPage, type CreateRoomInput, type MembershipChange, type RoomOwnershipType, type RoomPermissionDecision, type RoomPolicyContext, type RoomStatus } from "./types";
import { validateCreateRoom, validateMembershipChange, validateMembershipGeneration, validateRoomFields, validateRoomMessageBody, validateRoomPageLimit, validateRoomPatch, validateRoomSequence, validateRoomStatus, validateRoomUuid, validateRoomVersion } from "./validation";
import { hasRoomBlockConflict, loadMember, loadRoom, memberSummaryColumns, messageColumns, roomColumns, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";

type RoomScope = Readonly<{ roomId: string }>;
type VersionedRoom = RoomScope & Readonly<{ expectedVersion: string }>;
type MemberScope = RoomScope & Readonly<{ expectedGeneration: string }>;
type MemberTarget = RoomScope & Readonly<{ userId: string }>;
type MemberUpdate = MemberTarget & Readonly<{ expectedGeneration: string; expectedVersion: string }> & MembershipChange;
type MessageInput = MemberScope & Readonly<{ body: string; clientMessageId?: string }>;
type HistoryInput = MemberScope & Readonly<{ limit?: number; beforeSequence?: string; afterSequence?: string }>;
export type ChatMemberSummary = Readonly<Pick<ChatRoomMember, "roomId" | "identityId" | "membershipRole" | "membershipStatus" | "joinedAt" | "leftAt" | "membershipGeneration" | "version">>;
export type ChatAuditEvent = Readonly<{ id: string; roomId: string; actorIdentityId: string; eventType: string; targetIdentityId: string | null; metadata: Readonly<Record<string, string>>; createdAt: string }>;
type AuditType = "room_created" | "room_updated" | "room_status_changed" | "member_added" | "member_status_changed" | "member_role_changed";

function fail(code: "UNAVAILABLE" | "CONFLICT" | "INVALID_INPUT" | "CAPACITY_EXCEEDED" = "UNAVAILABLE"): never { throw new ChatRoomError(code); }
function allow(decision: RoomPermissionDecision) { if (!decision.allowed) throw new ChatRoomError("UNAVAILABLE", decision.reason); }
function fields(input: unknown, names: readonly string[]) { return validateRoomFields(input, names); }
function userId(value: unknown) { try { return validateUserId(value); } catch { return fail("INVALID_INPUT"); } }
function room(context: RoomPolicyContext): ChatRoom { return context.room ?? fail(); }
function currentMember(context: RoomPolicyContext): ChatRoomMember { return context.membership ?? fail(); }
function currentVersion(context: RoomPolicyContext, expected: string) { if (room(context).version !== expected) fail("CONFLICT"); }
function currentGeneration(member: ChatRoomMember, expected: string) { if (member.membershipGeneration !== expected) fail("CONFLICT"); }
const memberSummary = (member: ChatRoomMember): ChatMemberSummary => ({ roomId: member.roomId, identityId: member.identityId, membershipRole: member.membershipRole, membershipStatus: member.membershipStatus, joinedAt: member.joinedAt, leftAt: member.leftAt, membershipGeneration: member.membershipGeneration, version: member.version });
async function audit(client: PoolClient, roomId: string, actor: ChatRoomAccount, eventType: AuditType, target: string | null = null, metadata: Readonly<Record<string, string>> = {}) {
  await client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId",metadata) VALUES ($1,$2,$3,$4,$5::jsonb)', [roomId, actor.identityId, eventType, target, JSON.stringify(metadata)]);
}
async function capacity(client: PoolClient, item: ChatRoom) {
  const count = (await client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [item.id])).rows[0].count;
  if (count >= item.maxMembers) fail("CAPACITY_EXCEEDED");
}
async function targetContext(tx: ChatRoomTransaction, target: ChatRoomAccount): Promise<RoomPolicyContext> {
  const item = room(tx.context);
  return { ...tx.context, actor: target, membership: await loadMember(tx.client, item.id, target.identityId!), expectedGeneration: undefined,
    blockConflict: await hasRoomBlockConflict(tx.client, item.id, [target.identityId!, ...(tx.context.owner?.identityId ? [tx.context.owner.identityId] : [])]) };
}
function memberVersion(member: ChatRoomMember, expectedGeneration: string, expectedVersion: string) {
  currentGeneration(member, expectedGeneration); if (member.version !== expectedVersion) fail("CONFLICT");
}

/** Internal server domain only. Public HTTP/actions and realtime subscriptions
 * are deliberately absent. Authority comes from the existing opaque actor and
 * freshly locked PostgreSQL account/profile/membership rows. */
export function createChatRoomRepository(pool: Pick<Pool, "connect">) {
  const create = (actor: TrustedMessagingActor, input: CreateRoomInput, ownershipType: RoomOwnershipType) => withChatRoomTransaction(pool, actor, { write: true }, async tx => {
    allow(ownershipType === "platform" ? canCreatePlatformRoom(tx.actor) : canCreateTutorRoom(tx.actor));
    const value = validateCreateRoom(input, ownershipType, tx.context.now);
    const result = await tx.client.query<{ id: string }>(`INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,description,rules,subject,"educationLevel",visibility,audience,status,"postingMode","maxMembers","expiresAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [ownershipType, ownershipType === "tutor" ? tx.actor.identityId : null, tx.actor.identityId, value.name, value.description, value.rules, value.subject, value.educationLevel, value.visibility, value.audience, value.status, value.postingMode, value.maxMembers, value.expiresAt]);
    const id = result.rows[0].id;
    if (ownershipType === "tutor") {
      await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [id, tx.actor.identityId]);
      await audit(tx.client, id, tx.actor, "member_added", tx.actor.identityId);
    }
    await audit(tx.client, id, tx.actor, "room_created");
    return (await loadRoom(tx.client, id))!;
  });

  return Object.freeze({
    createPlatformRoom: (actor: TrustedMessagingActor, input: CreateRoomInput) => create(actor, input, "platform"),
    createTutorRoom: (actor: TrustedMessagingActor, input: CreateRoomInput) => create(actor, input, "tutor"),
    getRoom(actor: TrustedMessagingActor, input: RoomScope) {
      fields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => { allow(canViewRoomDetails(tx.context)); return room(tx.context); });
    },
    getRoomForManagement(actor: TrustedMessagingActor, input: RoomScope) {
      fields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => { allow(canManageRoom(tx.context)); return room(tx.context); });
    },
    discoverRooms(actor: TrustedMessagingActor, input: Readonly<{ limit?: number; cursor?: string }> = {}): Promise<ChatRoomPage<ChatRoom>> {
      fields(input, ["limit", "cursor"]); const limit = validateRoomPageLimit(input.limit), cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const result = await tx.client.query<ChatRoom>(`SELECT ${roomColumns}
          FROM chat_room r JOIN "user" me ON me.id=$1 JOIN messaging_profile mp ON mp."userId"=me.id
          LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id
          WHERE r.visibility IN ('public','approval_required') AND r.status IN ('active','locked') AND r.audience<>'supervised'
            AND (r."expiresAt" IS NULL OR r."expiresAt">clock_timestamp()) AND ($3::uuid IS NULL OR r.id>$3)
            AND me.role IN ('student','parent_guardian','tutor') AND mp."ageCategory"='adult' AND mp."messagingStatus"='enabled'
            AND (me.banned IS DISTINCT FROM TRUE OR me."banExpires"<=clock_timestamp()) AND (me.role<>'tutor' OR mp."tutorVerificationStatus"='verified')
            AND (r."ownershipType"='platform' OR (owner.role='tutor' AND op."ageCategory"='adult' AND op."tutorVerificationStatus"='verified' AND op."messagingStatus"='enabled' AND (owner.banned IS DISTINCT FROM TRUE OR owner."banExpires"<=clock_timestamp())))
            AND (r.audience='adults' OR (r.audience='verified_tutors' AND me.role='tutor') OR (r.audience='adult_students' AND me.role='student') OR (r.audience='adult_guardians' AND me.role='parent_guardian') OR r."ownerIdentityId"=$2)
            AND NOT EXISTS (SELECT 1 FROM chat_room_member own WHERE own."roomId"=r.id AND own."identityId"=$2 AND own."membershipStatus" IN ('removed','restricted','banned'))
            AND NOT EXISTS (SELECT 1 FROM user_block b JOIN chat_room_member peer ON peer."roomId"=r.id
              AND ((b."blockerIdentityId"=peer."identityId" AND b."blockedIdentityId" IN ($2,r."ownerIdentityId")) OR (b."blockedIdentityId"=peer."identityId" AND b."blockerIdentityId" IN ($2,r."ownerIdentityId"))))
          ORDER BY r.id LIMIT $4`, [tx.actor.userId, tx.actor.identityId, cursor, limit + 1]);
        const items = result.rows.slice(0, limit);
        return { items, nextCursor: result.rows.length > limit ? items.at(-1)!.id : null };
      });
    },
    updateRoom(actor: TrustedMessagingActor, input: VersionedRoom & Readonly<Record<string, unknown>>) {
      fields(input, ["roomId", "expectedVersion", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "expiresAt"]);
      const { roomId: rawRoomId, expectedVersion: rawVersion, ...rawPatch } = input, roomId = validateRoomUuid(rawRoomId), expectedVersion = validateRoomVersion(rawVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        allow(canManageRoom(tx.context)); currentVersion(tx.context, expectedVersion);
        const patch = validateRoomPatch(rawPatch, room(tx.context).ownershipType, tx.context.now), entries = Object.entries(patch);
        // Field names come only from the strict validator above, never directly
        // from caller input. All data values remain SQL parameters.
        const assignments = entries.map(([key], index) => `"${key}"=$${index + 2}`).join(",");
        await tx.client.query(`UPDATE chat_room SET ${assignments} WHERE id=$1`, [roomId, ...entries.map(([, value]) => value)]);
        await audit(tx.client, roomId, tx.actor, "room_updated");
        return (await loadRoom(tx.client, roomId))!;
      });
    },
    changeRoomStatus(actor: TrustedMessagingActor, input: VersionedRoom & Readonly<{ status: RoomStatus }>) {
      fields(input, ["roomId", "expectedVersion", "status"]); const roomId = validateRoomUuid(input.roomId), expectedVersion = validateRoomVersion(input.expectedVersion), status = validateRoomStatus(input.status);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        allow(canChangeRoomStatus(tx.context, status)); currentVersion(tx.context, expectedVersion); const previousStatus = room(tx.context).status;
        if (status !== previousStatus) {
          await tx.client.query('UPDATE chat_room SET status=$2 WHERE id=$1', [roomId, status]);
          await audit(tx.client, roomId, tx.actor, "room_status_changed", null, { previousStatus, status });
        }
        return (await loadRoom(tx.client, roomId))!;
      });
    },
    joinRoom(actor: TrustedMessagingActor, input: RoomScope & Readonly<{ expectedGeneration?: string }>) {
      fields(input, ["roomId", "expectedGeneration"]); const roomId = validateRoomUuid(input.roomId), expectedGeneration = input.expectedGeneration === undefined ? undefined : validateMembershipGeneration(input.expectedGeneration);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration }, async tx => {
        allow(canJoinRoom(tx.context)); const previous = tx.context.membership;
        if (previous) { if (expectedGeneration === undefined) fail("CONFLICT"); currentGeneration(previous, expectedGeneration); }
        await capacity(tx.client, room(tx.context));
        if (previous) await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, tx.actor.identityId]);
        else await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [roomId, tx.actor.identityId]);
        await audit(tx.client, roomId, tx.actor, "member_added", tx.actor.identityId);
        return (await loadMember(tx.client, roomId, tx.actor.identityId!))!;
      });
    },
    addMember(actor: TrustedMessagingActor, input: MemberTarget & Readonly<{ membershipRole?: "member" | "moderator" }>) {
      fields(input, ["roomId", "userId", "membershipRole"]); const roomId = validateRoomUuid(input.roomId), targetUserId = userId(input.userId);
      const change = validateMembershipChange({ membershipRole: input.membershipRole ?? "member" });
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds: [targetUserId] }, async tx => {
        allow(room(tx.context).visibility === "approval_required" ? canApproveMembership(tx.context) : canInviteMember(tx.context));
        const target = tx.account(targetUserId); if (!target) fail();
        const targetState = await targetContext(tx, target);
        allow(canParticipateInRoom(targetState)); if (targetState.membership) fail("CONFLICT");
        allow(canChangeMembership(tx.context, null, change)); await capacity(tx.client, room(tx.context));
        await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,$3)', [roomId, target.identityId, change.membershipRole]);
        await audit(tx.client, roomId, tx.actor, "member_added", target.identityId);
        return memberSummary((await loadMember(tx.client, roomId, target.identityId!))!);
      });
    },
    changeMembership(actor: TrustedMessagingActor, input: MemberUpdate) {
      fields(input, ["roomId", "userId", "expectedGeneration", "expectedVersion", "membershipRole", "membershipStatus"]);
      const roomId = validateRoomUuid(input.roomId), targetUserId = userId(input.userId), generation = validateMembershipGeneration(input.expectedGeneration), version = validateRoomVersion(input.expectedVersion);
      const change = validateMembershipChange({ ...(input.membershipRole !== undefined ? { membershipRole: input.membershipRole } : {}), ...(input.membershipStatus !== undefined ? { membershipStatus: input.membershipStatus } : {}) });
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds: [targetUserId] }, async tx => {
        const target = tx.account(targetUserId); if (!target) fail();
        const previous = await loadMember(tx.client, roomId, target.identityId!); if (!previous) fail();
        allow(canChangeMembership({ ...tx.context, expectedGeneration: undefined }, previous, change)); memberVersion(previous, generation, version);
        if (change.membershipStatus === "active" && previous.membershipStatus !== "active") { allow(canParticipateInRoom(await targetContext(tx, target))); await capacity(tx.client, room(tx.context)); }
        await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=COALESCE($3,"membershipStatus"),"membershipRole"=COALESCE($4,"membershipRole") WHERE "roomId"=$1 AND "identityId"=$2', [roomId, target.identityId, change.membershipStatus ?? null, change.membershipRole ?? null]);
        const updated = (await loadMember(tx.client, roomId, target.identityId!))!;
        if (updated.membershipStatus !== previous.membershipStatus) await audit(tx.client, roomId, tx.actor, "member_status_changed", target.identityId, { previousStatus: previous.membershipStatus, status: updated.membershipStatus });
        if (updated.membershipRole !== previous.membershipRole) await audit(tx.client, roomId, tx.actor, "member_role_changed", target.identityId, { previousRole: previous.membershipRole, role: updated.membershipRole });
        return target.identityId === tx.actor.identityId ? updated : memberSummary(updated);
      });
    },
    leaveRoom(actor: TrustedMessagingActor, input: MemberScope & Readonly<{ expectedVersion: string }>) {
      fields(input, ["roomId", "expectedGeneration", "expectedVersion"]); const roomId = validateRoomUuid(input.roomId), generation = validateMembershipGeneration(input.expectedGeneration), version = validateRoomVersion(input.expectedVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration: generation }, async tx => {
        const previous = currentMember(tx.context);
        allow(canChangeMembership({ ...tx.context, expectedGeneration: undefined }, previous, { membershipStatus: "left" })); memberVersion(previous, generation, version);
        await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, tx.actor.identityId]);
        await audit(tx.client, roomId, tx.actor, "member_status_changed", tx.actor.identityId, { previousStatus: "active", status: "left" });
        return (await loadMember(tx.client, roomId, tx.actor.identityId!))!;
      });
    },
    removeDeletedMember(actor: TrustedMessagingActor, input: RoomScope & Readonly<{ identityId: string; expectedGeneration: string; expectedVersion: string }>) {
      fields(input, ["roomId", "identityId", "expectedGeneration", "expectedVersion"]);
      const roomId = validateRoomUuid(input.roomId), identityId = validateRoomUuid(input.identityId), generation = validateMembershipGeneration(input.expectedGeneration), version = validateRoomVersion(input.expectedVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        allow(canModerateRoom(tx.context));
        const previous = await loadMember(tx.client, roomId, identityId); if (!previous) fail();
        allow(canChangeMembership(tx.context, previous, { membershipStatus: "removed" }));
        const detached = (await tx.client.query<{ detached: boolean }>('SELECT "userId" IS NULL AS detached FROM messaging_identity WHERE id=$1', [identityId])).rows[0];
        if (!detached?.detached) fail();
        memberVersion(previous, generation, version);
        if (previous.membershipStatus !== "removed") {
          await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'removed\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, identityId]);
          await audit(tx.client, roomId, tx.actor, "member_status_changed", identityId, { previousStatus: previous.membershipStatus, status: "removed" });
        }
        return memberSummary((await loadMember(tx.client, roomId, identityId))!);
      });
    },
    getMembership(actor: TrustedMessagingActor, input: RoomScope & Readonly<{ userId?: string }>): Promise<ChatRoomMember | ChatMemberSummary | null> {
      fields(input, ["roomId", "userId"]); const roomId = validateRoomUuid(input.roomId), target = input.userId === undefined ? undefined : userId(input.userId);
      return withChatRoomTransaction(pool, actor, { roomId, targetUserIds: target ? [target] : [] }, async tx => {
        allow(canViewRoomDetails(tx.context)); if (!target || target === tx.actor.userId) return tx.context.membership;
        allow(canModerateRoom(tx.context)); const identity = tx.account(target)?.identityId;
        const member = identity ? await loadMember(tx.client, roomId, identity) : null; return member ? memberSummary(member) : null;
      });
    },
    persistMessage(actor: TrustedMessagingActor, input: MessageInput) {
      fields(input, ["roomId", "expectedGeneration", "body", "clientMessageId"]); const roomId = validateRoomUuid(input.roomId), generation = validateMembershipGeneration(input.expectedGeneration), body = validateRoomMessageBody(input.body), key = input.clientMessageId === undefined ? null : validateRoomUuid(input.clientMessageId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration: generation }, async tx => {
        allow(canSendRoomMessage({ ...tx.context, expectedGeneration: undefined })); currentGeneration(currentMember(tx.context), generation);
        if (key) {
          const existing = (await tx.client.query<ChatRoomMessage>(`SELECT ${messageColumns} FROM chat_room_message WHERE "senderIdentityId"=$1 AND "clientMessageId"=$2`, [tx.actor.identityId, key])).rows[0];
          if (existing) {
            if (existing.roomId !== roomId || existing.body !== body || existing.senderMembershipGeneration !== generation || BigInt(existing.messageSequence) < BigInt(currentMember(tx.context).historyStartSequence)) throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
            return { message: existing, idempotent: true };
          }
        }
        try {
          const result = await tx.client.query<ChatRoomMessage>(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") VALUES ($1,$2,$3,$4,$5) RETURNING ${messageColumns}`, [roomId, tx.actor.identityId, generation, body, key]);
          return { message: result.rows[0], idempotent: false };
        } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "23505") throw new ChatRoomError("IDEMPOTENCY_CONFLICT"); throw error; }
      });
    },
    listMessages(actor: TrustedMessagingActor, input: HistoryInput): Promise<ChatRoomPage<ChatRoomMessage>> {
      fields(input, ["roomId", "expectedGeneration", "limit", "beforeSequence", "afterSequence"]);
      const roomId = validateRoomUuid(input.roomId), generation = validateMembershipGeneration(input.expectedGeneration), limit = validateRoomPageLimit(input.limit);
      if (input.beforeSequence !== undefined && input.afterSequence !== undefined) fail("INVALID_INPUT");
      const before = input.beforeSequence === undefined ? null : validateRoomSequence(input.beforeSequence, false), after = input.afterSequence === undefined ? null : validateRoomSequence(input.afterSequence);
      return withChatRoomTransaction(pool, actor, { roomId, expectedGeneration: generation }, async tx => {
        allow(canReadRoomMessages({ ...tx.context, expectedGeneration: undefined })); currentGeneration(currentMember(tx.context), generation);
        const result = await tx.client.query<ChatRoomMessage>(`SELECT ${messageColumns} FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence">=$2::bigint AND ($3::bigint IS NULL OR "messageSequence"<$3) AND ($4::bigint IS NULL OR "messageSequence">$4) ORDER BY chat_room_message."messageSequence" ${after === null ? "DESC" : "ASC"} LIMIT $5`, [roomId, currentMember(tx.context).historyStartSequence, before, after, limit + 1]);
        const selected = result.rows.slice(0, limit), nextCursor = result.rows.length > limit ? selected.at(-1)!.messageSequence : null;
        return { items: after === null ? selected.reverse() : selected, nextCursor };
      });
    },
    advanceRead(actor: TrustedMessagingActor, input: MemberScope & Readonly<{ sequence: string }>) {
      fields(input, ["roomId", "expectedGeneration", "sequence"]); const roomId = validateRoomUuid(input.roomId), generation = validateMembershipGeneration(input.expectedGeneration), sequence = validateRoomSequence(input.sequence);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration: generation }, async tx => {
        allow(canReadRoomMessages({ ...tx.context, expectedGeneration: undefined })); const member = currentMember(tx.context); currentGeneration(member, generation);
        if (BigInt(sequence) < BigInt(member.historyStartSequence) - BigInt(1)) fail("INVALID_INPUT");
        if (BigInt(sequence) >= BigInt(room(tx.context).nextMessageSequence)) fail("INVALID_INPUT");
        if (BigInt(sequence) <= BigInt(member.lastReadSequence)) return member;
        const exists = await tx.client.query('SELECT 1 FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence"=$2 AND "messageSequence">=$3', [roomId, sequence, member.historyStartSequence]);
        if (!exists.rowCount) fail("INVALID_INPUT");
        await tx.client.query('UPDATE chat_room_member SET "lastReadSequence"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [roomId, tx.actor.identityId, sequence]);
        return (await loadMember(tx.client, roomId, tx.actor.identityId!))!;
      });
    },
    listMembers(actor: TrustedMessagingActor, input: RoomScope & Readonly<{ limit?: number; cursor?: string }>): Promise<ChatRoomPage<ChatMemberSummary>> {
      fields(input, ["roomId", "limit", "cursor"]); const roomId = validateRoomUuid(input.roomId), limit = validateRoomPageLimit(input.limit), cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        allow(canModerateRoom(tx.context));
        const rows = (await tx.client.query<ChatMemberSummary>(`SELECT ${memberSummaryColumns} FROM chat_room_member m WHERE m."roomId"=$1 AND ($2::uuid IS NULL OR m."identityId">$2) ORDER BY m."identityId" LIMIT $3`, [roomId, cursor, limit + 1])).rows;
        const selected = rows.slice(0, limit); return { items: selected, nextCursor: rows.length > limit ? selected.at(-1)!.identityId : null };
      });
    },
    listAudit(actor: TrustedMessagingActor, input: RoomScope & Readonly<{ limit?: number; cursor?: string }>): Promise<ChatRoomPage<ChatAuditEvent>> {
      fields(input, ["roomId", "limit", "cursor"]); const roomId = validateRoomUuid(input.roomId), limit = validateRoomPageLimit(input.limit), cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        allow(canManageRoom(tx.context));
        const rows = (await tx.client.query<ChatAuditEvent>('SELECT id,"roomId","actorIdentityId","eventType","targetIdentityId",metadata,to_char("createdAt" AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS "createdAt" FROM chat_room_audit_event WHERE "roomId"=$1 AND ($2::uuid IS NULL OR (chat_room_audit_event."createdAt",id)>(SELECT "createdAt",id FROM chat_room_audit_event WHERE "roomId"=$1 AND id=$2)) ORDER BY chat_room_audit_event."createdAt",id LIMIT $3', [roomId, cursor, limit + 1])).rows;
        const items = rows.slice(0, limit); return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
      });
    },
  });
}
