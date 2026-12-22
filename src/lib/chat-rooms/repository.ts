import type { Pool, PoolClient } from "pg";
import { roomRepliesEnabled } from "./reply-policy";
import {validateNewMentions,type DecodedMentions} from "./mentions";
import {lockApproved} from "./attachments/data";
import { enforceChatContent, lockContentSender, recordChatAcceptance } from "./content-enforcement";
import { publishRealtimeEvent } from "../../../shared/server/realtime-event-publisher";
import { latestRevisionSql, roomMessageNotRemovedSql, safeRoomMessageColumns } from "../../../shared/server/room-message-visibility-sql";
import type { TrustedMessagingActor } from "../messaging/actor";
import { loadPostingMuteStates } from "./posting-mutes";
import { validateUserId } from "../messaging/validation";
import {
  canApproveMembership,
  canChangeMembership,
  canChangeRoomStatus,
  canClearMembershipRestriction,
  canCreatePlatformRoom,
  canCreateTutorRoom,
  canInviteMember,
  canJoinRoom,
  canLeaveRoom,
  canManageRoom,
  canModerateRoom,
  canParticipateInRoom,
  canReadRoomMessages,
  canSendRoomMessage,
  canViewRoomDetails,
  highestRestrictionAuthority,
  resolveRoomModerationAuthority,
} from "./permissions";
import {
  ChatRoomError,
  type ChatRoom,
  type ChatRoomAccount,
  type ChatRoomMember,
  type ChatRoomMessage,
  type ChatRoomPage,
  type ChatRoomRestriction,
  type CreateRoomInput,
  type MembershipChange,
  type RoomAuditEventType,
  type RoomOwnershipType,
  type RoomPermissionDecision,
  type RoomPolicyContext,
  type RoomRestrictionAuthority,
  type RoomRestrictionStatus,
  type RoomStatus,
} from "./types";
import {
  validateCreateRoom,
  validateMembershipChange,
  validateMembershipGeneration,
  validateRestrictionAuthority,
  validateRoomFields,
  validateRoomMessageBody,
  validateRoomPageLimit,
  validateRoomPatch,
  validateRoomSequence,
  validateRoomStatus,
  validateRoomUuid,
  validateRoomVersion,
} from "./validation";
import {
  hasOwnerBlockConflict,
  loadMember,
  loadRestrictions,
  loadRoom,
  memberSummaryColumns,
  messageColumns,
  roomColumns,
  unblockedIdentityPredicate,
  withChatRoomTransaction,
  type ChatRoomTransaction,
} from "./transactions";

type RoomScope = Readonly<{
  roomId: string;
}>;

type VersionedRoom = RoomScope & Readonly<{
  expectedVersion: string;
}>;

type MemberScope = RoomScope & Readonly<{
  expectedGeneration: string;
}>;

type MemberTarget = RoomScope & Readonly<{
  userId: string;
}>;

type MemberUpdate = MemberTarget & Readonly<{
  expectedGeneration: string;
  expectedVersion: string;
}> & MembershipChange;

type MessageInput = MemberScope & Readonly<{
  body: string;
  clientMessageId?: string;
  replyToMessageId?:string;
}>;

type HistoryInput = MemberScope & Readonly<{
  limit?: number;
  beforeSequence?: string;
  afterSequence?: string;
}>;

export type ChatMemberSummary = Readonly<Pick<ChatRoomMember, "roomId" | "identityId" | "membershipRole" | "membershipStatus" | "joinedAt" | "leftAt" | "membershipGeneration" | "version">>;
/** Explicit moderation metadata. This projection carries no participant
 * timestamps, read state, account details or message content. */
export type ChatMemberManagement = Readonly<Pick<ChatRoomMember,
  "roomId" | "identityId" | "membershipRole" | "membershipStatus" | "membershipGeneration" | "version">>;
type ManagementMemberTarget = RoomScope & (
  Readonly<{ userId: string; identityId?: never }> |
  Readonly<{ identityId: string; userId?: never }>
);

export type ChatAuditEvent = Readonly<{
  id: string;
  roomId: string;
  actorIdentityId: string | null;
  eventType: string;
  targetIdentityId: string | null;
  metadata: Readonly<Record<string, string>>;
  createdAt: string;
}>;

type AuditType = RoomAuditEventType;

function fail(code: "UNAVAILABLE" | "CONFLICT" | "INVALID_INPUT" | "CAPACITY_EXCEEDED" = "UNAVAILABLE"): never {
  throw new ChatRoomError(code);
}

function allow(decision: RoomPermissionDecision) {
  if (!decision.allowed) {
    throw new ChatRoomError("UNAVAILABLE", decision.reason);
  }
}

function fields(input: unknown, names: readonly string[]) {
  return validateRoomFields(input, names);
}

function userId(value: unknown) {
  try {
    return validateUserId(value);
  } catch {
    return fail("INVALID_INPUT");
  }
}

function room(context: RoomPolicyContext): ChatRoom {
  return context.room ?? fail();
}

function currentMember(context: RoomPolicyContext): ChatRoomMember {
  return context.membership ?? fail();
}

function currentVersion(context: RoomPolicyContext, expected: string) {
  if (room(context).version !== expected) {
    fail("CONFLICT");
  }
}

function currentGeneration(member: ChatRoomMember, expected: string) {
  if (member.membershipGeneration !== expected) {
    fail("CONFLICT");
  }
}

const memberSummary = (member: ChatRoomMember): ChatMemberSummary => ({
  roomId: member.roomId,
  identityId: member.identityId,
  membershipRole: member.membershipRole,
  membershipStatus: member.membershipStatus,
  joinedAt: member.joinedAt,
  leftAt: member.leftAt,
  membershipGeneration: member.membershipGeneration,
  version: member.version,
});

async function audit(tx: ChatRoomTransaction & Readonly<{ auditIds?: string[] }>, roomId: string, actor: ChatRoomAccount, eventType: AuditType, target: string | null = null, metadata: Readonly<Record<string, string>> = {}) {
  const statement = 'INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId",metadata) VALUES ($1,$2,$3,$4,$5::jsonb)';
  const values = [roomId, actor.identityId, eventType, target, JSON.stringify(metadata)];
  if (!tx.auditIds) {
    // Existing room writers may deliberately have INSERT without SELECT.
    // Only the new protected-operation collector requests returned audit IDs.
    await tx.client.query(statement, values);
    return;
  }
  const result = await tx.client.query<{ id: string }>(`${statement} RETURNING id`, values);
  tx.auditIds.push(result.rows[0].id);
}

async function capacity(client: PoolClient, item: ChatRoom) {
  const count = (await client.query<{
    count: number;
  }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [item.id])).rows[0].count;

  if (count >= item.maxMembers) {
    fail("CAPACITY_EXCEEDED");
  }
}

async function targetContext(tx: ChatRoomTransaction, target: ChatRoomAccount): Promise<RoomPolicyContext> {
  const item = room(tx.context);
  return {
    ...tx.context,
    actor: target,
    membership: await loadMember(tx.client, item.id, requiredIdentity(target)),
    expectedGeneration: undefined,
    blockConflict: await hasOwnerBlockConflict(tx.client, requiredIdentity(target), item.ownerIdentityId),
  };
}

/** Shared final-admission checks. Read-only capability discovery and canonical
 * restoration use the same current eligibility/capacity policy. */
export async function assertMembershipRestorationInTransaction(tx: ChatRoomTransaction, target: ChatRoomAccount): Promise<void> {
  allow(canInviteMember(tx.context));
  allow(canParticipateInRoom(await targetContext(tx, target)));
  await capacity(tx.client, room(tx.context));
}

function memberVersion(member: ChatRoomMember, expectedGeneration: string, expectedVersion: string) {
  currentGeneration(member, expectedGeneration);

  if (member.version !== expectedVersion) {
    fail("CONFLICT");
  }
}

function requiredIdentity(account: ChatRoomAccount): string {
  return account.identityId ?? fail();
}

async function auditMembershipRoleChange(tx: ChatRoomTransaction, previous: ChatRoomMember | null, updated: ChatRoomMember) {
  if (previous?.membershipRole === updated.membershipRole || (!previous && updated.membershipRole === "member")) {
    return;
  }

  const metadata = {
    ...(previous ? { previousRole: previous.membershipRole } : {}),
    role: updated.membershipRole,
  };
  if (previous) {
    await audit(tx, updated.roomId, tx.actor, "member_role_changed", updated.identityId, metadata);
  }
  await audit(tx, updated.roomId, tx.actor, updated.membershipRole === "moderator" ? "moderator_assigned" : "moderator_removed", updated.identityId, metadata);
}

async function auditMembershipTransition(tx: ChatRoomTransaction, previous: ChatRoomMember, updated: ChatRoomMember) {
  if (previous.membershipStatus !== updated.membershipStatus) {
    await audit(tx, previous.roomId, tx.actor, "member_status_changed", previous.identityId, {
      previousStatus: previous.membershipStatus,
      status: updated.membershipStatus,
    });
  }
  await auditMembershipRoleChange(tx, previous, updated);
}

async function imposeRestriction(tx: ChatRoomTransaction, previous: ChatRoomMember, restrictions: readonly ChatRoomRestriction[], status: RoomRestrictionStatus): Promise<ChatRoomMember> {
  const actorAuthority = resolveRoomModerationAuthority(tx.context);

  if (!actorAuthority.allowed) {
    allow(actorAuthority);
    return fail();
  }

  if (actorAuthority.authority === "room_member") {
    fail();
  }

  const authority = actorAuthority.authority;
  const previousLayer = restrictions.find(layer => layer.authority === authority);

  if (previousLayer?.active && previousLayer.restrictionStatus === status) {
    return previous;
  }

  await tx.client.query(`INSERT INTO chat_room_restriction
    ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId",source)
    VALUES ($1,$2,$3,$4,$5,'canonical')
    ON CONFLICT ("roomId","identityId",authority) DO UPDATE
    SET "restrictionStatus"=EXCLUDED."restrictionStatus",active=true,
        "imposedByIdentityId"=EXCLUDED."imposedByIdentityId",source='canonical'`, [previous.roomId, previous.identityId, authority, status, requiredIdentity(tx.actor)]);
  const updated = await loadMember(tx.client, previous.roomId, previous.identityId) ?? fail();
  const previousAuthority = highestRestrictionAuthority(restrictions);
  const next = await loadRestrictions(tx.client, previous.roomId, previous.identityId);
  const newAuthority = highestRestrictionAuthority(next);
  await audit(tx, previous.roomId, tx.actor, previousLayer?.active ? "restriction_strengthened" : "restriction_imposed", previous.identityId, {
    previousStatus: previous.membershipStatus,
    status: updated.membershipStatus,
    authority,
    restrictionStatus: status,
    source: "canonical",
    ...(previousLayer?.active ? { previousRestrictionStatus: previousLayer.restrictionStatus } : {}),
    ...(previousAuthority ? { previousAuthority } : {}),
    ...(newAuthority ? { newAuthority } : {}),
  });
  await auditMembershipTransition(tx, previous, updated);

  if (status === "removed") {
    await audit(tx, previous.roomId, tx.actor, "membership_removed", previous.identityId, { authority, previousStatus: previous.membershipStatus, status: updated.membershipStatus });
  }

  return updated;
}

async function clearRestriction(tx: ChatRoomTransaction, target: ChatRoomAccount, previous: ChatRoomMember, restrictions: readonly ChatRoomRestriction[], authority: RoomRestrictionAuthority, expectedRestrictionVersion: string): Promise<ChatRoomMember> {
  allow(canClearMembershipRestriction(tx.context, previous, restrictions, authority));
  const layer = restrictions.find(item => item.active && item.authority === authority);

  if (!layer) {
    fail();
  }

  if (layer.version !== expectedRestrictionVersion) {
    fail("CONFLICT");
  }

  const remaining = restrictions.filter(item => item.active && item.authority !== authority);

  if (remaining.length === 0) {
    await assertMembershipRestorationInTransaction(tx, target);
  }

  await tx.client.query(`UPDATE chat_room_restriction SET active=false,"clearedByIdentityId"=$4
    WHERE "roomId"=$1 AND "identityId"=$2 AND authority=$3`, [previous.roomId, previous.identityId, authority, requiredIdentity(tx.actor)]);
  const updated = await loadMember(tx.client, previous.roomId, previous.identityId) ?? fail();
  const previousAuthority = highestRestrictionAuthority(restrictions);
  const newAuthority = highestRestrictionAuthority(remaining);
  await audit(tx, previous.roomId, tx.actor, "restriction_cleared", previous.identityId, {
    previousStatus: previous.membershipStatus,
    status: updated.membershipStatus,
    authority,
    restrictionStatus: layer.restrictionStatus,
    source: layer.source,
    ...(previousAuthority ? { previousAuthority } : {}),
    ...(newAuthority ? { newAuthority } : {}),
  });
  await auditMembershipTransition(tx, previous, updated);

  if (updated.membershipStatus === "active") {
    await audit(tx, previous.roomId, tx.actor, "membership_restored", previous.identityId, { authority, previousStatus: previous.membershipStatus, status: "active" });
  }

  return updated;
}

export async function changeMembershipInTransaction(tx: ChatRoomTransaction, input: MemberUpdate) {
  fields(input, ["roomId", "userId", "expectedGeneration", "expectedVersion", "membershipRole", "membershipStatus"]);
  const roomId = validateRoomUuid(input.roomId);
  const targetUserId = userId(input.userId);
  const generation = validateMembershipGeneration(input.expectedGeneration);
  const version = validateRoomVersion(input.expectedVersion);
  const change = validateMembershipChange({ ...(input.membershipRole !== undefined ? { membershipRole: input.membershipRole } : {}), ...(input.membershipStatus !== undefined ? { membershipStatus: input.membershipStatus } : {}) });
  if (tx.context.room?.id !== roomId) fail();

  const target = tx.account(targetUserId);

  if (!target) {
    fail();
  }

  const previous = await loadMember(tx.client, roomId, requiredIdentity(target));

  if (!previous) {
    fail();
  }

  const restrictions = await loadRestrictions(tx.client, roomId, requiredIdentity(target));
  allow(canChangeMembership({ ...tx.context, expectedGeneration: undefined }, previous, change, restrictions));
  memberVersion(previous, generation, version);
  let updated = previous;

  if (change.membershipStatus === "active" && previous.membershipStatus !== "active") {
    const activeLayers = restrictions.filter(layer => layer.active);

    if (activeLayers.length === 1) {
      const layer = activeLayers[0];
      updated = await clearRestriction(tx, target, previous, restrictions, layer.authority, layer.version);
    } else {
      // Ambiguous overlapping restrictions require an explicit layer
      // clear. A voluntary former member has no restriction layer.
      if (activeLayers.length > 0) {
        fail();
      }

      await assertMembershipRestorationInTransaction(tx, target);
      await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, target.identityId]);
      updated = await loadMember(tx.client, roomId, requiredIdentity(target)) ?? fail();
      await auditMembershipTransition(tx, previous, updated);
      await audit(tx, roomId, tx.actor, "membership_restored", target.identityId, { previousStatus: previous.membershipStatus, status: "active" });
    }
  } else if (change.membershipStatus !== undefined && change.membershipStatus !== "active") {
    updated = await imposeRestriction(tx, previous, restrictions, change.membershipStatus);
  }

  if (change.membershipRole !== undefined && change.membershipRole !== updated.membershipRole) {
    const beforeRoleChange = updated;
    await tx.client.query('UPDATE chat_room_member SET "membershipRole"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [roomId, target.identityId, change.membershipRole]);
    updated = await loadMember(tx.client, roomId, requiredIdentity(target)) ?? fail();
    await auditMembershipRoleChange(tx, beforeRoleChange, updated);
  }

  return target.identityId === tx.actor.identityId ? updated : memberSummary(updated);
}

export async function clearMembershipRestrictionInTransaction(tx: ChatRoomTransaction, input: MemberTarget & Readonly<{
  authority: RoomRestrictionAuthority; expectedRestrictionVersion: string; expectedGeneration: string; expectedVersion: string;
}>) {
  fields(input, ["roomId", "userId", "authority", "expectedRestrictionVersion", "expectedGeneration", "expectedVersion"]);
  const roomId = validateRoomUuid(input.roomId), targetUserId = userId(input.userId);
  const authority = validateRestrictionAuthority(input.authority), restrictionVersion = validateRoomVersion(input.expectedRestrictionVersion);
  const generation = validateMembershipGeneration(input.expectedGeneration), version = validateRoomVersion(input.expectedVersion);
  if (tx.context.room?.id !== roomId) fail();
  const target = tx.account(targetUserId) ?? fail();
  const previous = await loadMember(tx.client, roomId, requiredIdentity(target)) ?? fail();
  const restrictions = await loadRestrictions(tx.client, roomId, requiredIdentity(target));
  allow(canClearMembershipRestriction(tx.context, previous, restrictions, authority));
  memberVersion(previous, generation, version);
  const updated = await clearRestriction(tx, target, previous, restrictions, authority, restrictionVersion);
  return target.identityId === tx.actor.identityId ? updated : memberSummary(updated);
}

export async function removeDeletedMemberInTransaction(tx: ChatRoomTransaction, input: RoomScope & Readonly<{
  identityId: string; expectedGeneration: string; expectedVersion: string;
}>) {
  fields(input, ["roomId", "identityId", "expectedGeneration", "expectedVersion"]);
  const roomId = validateRoomUuid(input.roomId), identityId = validateRoomUuid(input.identityId);
  const generation = validateMembershipGeneration(input.expectedGeneration), version = validateRoomVersion(input.expectedVersion);
  if (tx.context.room?.id !== roomId) fail();
  allow(canModerateRoom(tx.context));
  const previous = await loadMember(tx.client, roomId, identityId) ?? fail();
  const restrictions = await loadRestrictions(tx.client, roomId, identityId);
  allow(canChangeMembership(tx.context, previous, { membershipStatus: "removed" }, restrictions));
  const detached = (await tx.client.query<{ detached: boolean }>('SELECT "userId" IS NULL AS detached FROM messaging_identity WHERE id=$1', [identityId])).rows[0];
  if (!detached?.detached) fail();
  memberVersion(previous, generation, version);
  return memberSummary(await imposeRestriction(tx, previous, restrictions, "removed"));
}

/** Internal server domain only. Public HTTP/actions and realtime subscriptions
 * are deliberately absent. Authority comes from the existing opaque actor and
 * freshly locked PostgreSQL account/profile/membership rows. */
export async function createRoomInTransaction(tx: ChatRoomTransaction, input: CreateRoomInput, ownershipType: RoomOwnershipType): Promise<ChatRoom> {
  allow(ownershipType === "platform" ? canCreatePlatformRoom(tx.actor) : canCreateTutorRoom(tx.actor));
  const value = validateCreateRoom(input, ownershipType, tx.context.now);
  const result = await tx.client.query<{
    id: string;
  }>(`INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,description,rules,subject,"educationLevel",visibility,audience,status,"postingMode","maxMembers","expiresAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`, [ownershipType, ownershipType === "tutor" ? tx.actor.identityId : null, tx.actor.identityId, value.name, value.description, value.rules, value.subject, value.educationLevel, value.visibility, value.audience, value.status, value.postingMode, value.maxMembers, value.expiresAt]);
  const id = result.rows[0].id;

  if (ownershipType === "tutor") {
    await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [id, tx.actor.identityId]);
    await audit(tx, id, tx.actor, "member_added", tx.actor.identityId);
  }

  await audit(tx, id, tx.actor, "room_created", null, { status: value.status });
  return (await loadRoom(tx.client, id)) ?? fail();
}

/** Shared canonical mutation used by ordinary domain and administrator entry
 * points; callers establish their additional authority within this same tx. */
export async function updateRoomInTransaction(tx: ChatRoomTransaction, input: VersionedRoom & Readonly<Record<string, unknown>>): Promise<ChatRoom> {
  fields(input, ["roomId", "expectedVersion", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "expiresAt"]);
  const { roomId: rawRoomId, expectedVersion: rawVersion, ...rawPatch } = input;
  const roomId = validateRoomUuid(rawRoomId);
  const expectedVersion = validateRoomVersion(rawVersion);
  allow(canManageRoom(tx.context));
  if (room(tx.context).id !== roomId) {
    fail();
  }
  currentVersion(tx.context, expectedVersion);
  const patch = validateRoomPatch(rawPatch, room(tx.context).ownershipType, tx.context.now);
  const entries = Object.entries(patch);
  // Field names come only from the strict validator above. No-op edits retain
  // the configuration version and do not fabricate another audit event.
  if (entries.every(([key, value]) => room(tx.context)[key as keyof ChatRoom] === value)) {
    return room(tx.context);
  }
  if (patch.maxMembers !== undefined && patch.maxMembers < room(tx.context).maxMembers) {
    // The canonical transaction already owns the room UPDATE lock. Joins take
    // the same lock, so this current count cannot race a membership admission.
    const activeMembers = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [roomId])).rows[0].count;
    if (patch.maxMembers < activeMembers) {
      fail("CAPACITY_EXCEEDED");
    }
  }
  const assignments = entries.map(([key], index) => `"${key}"=$${index + 2}`).join(",");
  await tx.client.query(`UPDATE chat_room SET ${assignments} WHERE id=$1`, [roomId, ...entries.map(([, value]) => value)]);
  await audit(tx, roomId, tx.actor, "room_updated");
  return (await loadRoom(tx.client, roomId)) ?? fail();
}

export async function changeRoomStatusInTransaction(tx: ChatRoomTransaction, input: VersionedRoom & Readonly<{ status: RoomStatus }>): Promise<ChatRoom> {
  fields(input, ["roomId", "expectedVersion", "status"]);
  const roomId = validateRoomUuid(input.roomId);
  const expectedVersion = validateRoomVersion(input.expectedVersion);
  const status = validateRoomStatus(input.status);
  allow(canChangeRoomStatus(tx.context, status));
  if (room(tx.context).id !== roomId) {
    fail();
  }
  currentVersion(tx.context, expectedVersion);
  const previousStatus = room(tx.context).status;
  if (status !== previousStatus) {
    await tx.client.query('UPDATE chat_room SET status=$2 WHERE id=$1', [roomId, status]);
    await audit(tx, roomId, tx.actor, "room_status_changed", null, { previousStatus, status });
  }
  return (await loadRoom(tx.client, roomId)) ?? fail();
}

/** Canonical admission body shared by the internal domain and the member HTTP
 * fence. The caller must hold the existing authoritative room transaction. */
export async function joinRoomInTransaction(tx: ChatRoomTransaction, input: Readonly<{ roomId: string; expectedGeneration?: string }>): Promise<ChatRoomMember> {
  allow(canJoinRoom(tx.context));
  const previous = tx.context.membership;
  if (previous) {
    if (input.expectedGeneration === undefined) fail("CONFLICT");
    currentGeneration(previous, input.expectedGeneration);
  }
  await capacity(tx.client, room(tx.context));
  if (previous) {
    await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2', [input.roomId, tx.actor.identityId]);
  } else {
    await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [input.roomId, tx.actor.identityId]);
  }
  const updated = await loadMember(tx.client, input.roomId, requiredIdentity(tx.actor)) ?? fail();
  await audit(tx, input.roomId, tx.actor, "member_added", tx.actor.identityId, { role: updated.membershipRole });
  await auditMembershipRoleChange(tx, previous, updated);
  await resolvePendingAdmissionWorkflows(tx, input.roomId, updated.identityId);
  return updated;
}

/** Older migration-upgrade fixtures legitimately exercise admissions before
 * workflow tables exist. Current installations resolve both pending consent
 * records atomically with a successful public admission. */
export async function resolvePendingAdmissionWorkflows(tx: ChatRoomTransaction, roomId: string, identityId: string): Promise<void> {
  const installed = (await tx.client.query<{ installed: boolean }>("SELECT to_regclass('chat_room_membership_request') IS NOT NULL AS installed")).rows[0].installed;
  if (!installed) return;
  for (const [table, personColumn] of [["chat_room_membership_request", "applicantIdentityId"], ["chat_room_invitation", "recipientIdentityId"]] as const) {
    const result = await tx.client.query(`UPDATE ${table} SET status='resolved',"decidedByIdentityId"=$3 WHERE "roomId"=$1 AND "${personColumn}"=$2 AND status='pending' RETURNING id`, [roomId, identityId, tx.actor.identityId]);
    if (result.rowCount) await audit(tx, roomId, tx.actor, "membership_workflow_resolved", identityId);
  }
}

export async function assertRoomCapacityInTransaction(tx: ChatRoomTransaction): Promise<void> {
  await capacity(tx.client, room(tx.context));
}

/** Canonical voluntary departure remains independent of content-read policy. */
export async function leaveRoomInTransaction(tx: ChatRoomTransaction, input: Readonly<{ roomId: string; expectedGeneration: string; expectedVersion: string }>): Promise<ChatRoomMember> {
  const previous = currentMember(tx.context);
  allow(canLeaveRoom(tx.context));
  memberVersion(previous, input.expectedGeneration, input.expectedVersion);
  await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [input.roomId, tx.actor.identityId]);
  await audit(tx, input.roomId, tx.actor, "voluntary_departure", tx.actor.identityId, { previousStatus: "active", status: "left" });
  return (await loadMember(tx.client, input.roomId, requiredIdentity(tx.actor))) ?? fail();
}

/** Consent is supplied by the durable application/invitation workflow. Unlike
 * moderator restoration, this path only admits an absent or unchanged LEFT
 * membership and categorically refuses every restriction layer. */
export async function admitApprovedMemberInTransaction(
  tx: ChatRoomTransaction, manager: RoomPolicyContext, target: ChatRoomAccount,
  expected: Readonly<{ generation: string | null; version: string | null; restrictionRevision: string | null }>,
): Promise<ChatRoomMember> {
  allow(room(tx.context).visibility === "approval_required" ? canApproveMembership(manager) : canInviteMember(manager));
  const state = await targetContext(tx, target);
  allow(canParticipateInRoom(state));
  const previous = state.membership;
  if (expected.generation === null) {
    if (previous !== null || expected.version !== null || expected.restrictionRevision !== null) fail("CONFLICT");
  } else if (!previous || previous.membershipStatus !== "left" || previous.membershipGeneration !== expected.generation
    || previous.version !== expected.version || previous.restrictionRevision !== expected.restrictionRevision) fail("CONFLICT");
  const restrictions = await loadRestrictions(tx.client, room(tx.context).id, requiredIdentity(target));
  if (restrictions.some(layer => layer.active)) fail();
  allow(canChangeMembership(manager, previous, { membershipStatus: "active", membershipRole: "member" }, restrictions));
  await capacity(tx.client, room(tx.context));
  if (previous) await tx.client.query('UPDATE chat_room_member SET "membershipStatus"=\'active\',"membershipRole"=\'member\' WHERE "roomId"=$1 AND "identityId"=$2', [room(tx.context).id, target.identityId]);
  else await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [room(tx.context).id, target.identityId]);
  const updated = await loadMember(tx.client, room(tx.context).id, requiredIdentity(target)) ?? fail();
  await audit(tx, updated.roomId, tx.actor, "member_added", updated.identityId, { role: "member" });
  await auditMembershipRoleChange(tx, previous, updated);
  return updated;
}

/** Shared canonical message bodies. Inputs are validated before entering the
 * existing authoritative transaction; caller projections remain separate. */
export async function persistRoomMessageInTransaction(tx: ChatRoomTransaction, input: Readonly<{ roomId: string; generation: string; body: string; key: string | null;
  /** Only a verified continuous-admission context may supply this replay floor.
   * Public canonical operations keep their existing exact-generation rule. */
  files?:{ids:string[];session:string}; replayGenerationFloor?: string; mentions?:DecodedMentions; replyToMessageId?:string }>) {
  const replyTo=input.replyToMessageId===undefined?null:validateRoomUuid(input.replyToMessageId);
  // A safely readable, previously committed acknowledgement does not create
  // new content or notification. Preserve its original admission/body fences.
  allow(canSendRoomMessage({ ...tx.context, postingMute: undefined, expectedGeneration: undefined }));
  currentGeneration(currentMember(tx.context), input.generation);
  const spans=JSON.stringify(input.mentions?.spans??[]);
  const sendNow = await lockContentSender(tx,!!input.mentions);
  // A queued sender lock can cross the room's expiry. Recheck database time
  // before even an authorised replay; disabled controls keep the original path.
  if (sendNow !== undefined) allow(canSendRoomMessage({ ...tx.context, now: sendNow, postingMute: undefined, expectedGeneration: undefined }));
  if (input.key) {
    const existing = (await tx.client.query<ChatRoomMessage & { matchesBody: boolean }>(`SELECT ${safeRoomMessageColumns()},(message.body=$3 AND message."mentionSpans"=$5::jsonb AND message."replyToMessageId" IS NOT DISTINCT FROM $4::uuid
      AND COALESCE(to_jsonb(message)->'attachmentIds','[]'::jsonb)=$6::jsonb) AS "matchesBody"
      FROM chat_room_message message ${latestRevisionSql()} LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
      WHERE message."senderIdentityId"=$1 AND message."clientMessageId"=$2`, [tx.actor.identityId, input.key, input.body,replyTo,spans,JSON.stringify(input.files?.ids??[])])).rows[0];
    if (existing) {
      const { matchesBody, ...message } = existing;
      const sameAdmissionReplay = input.replayGenerationFloor !== undefined
        && BigInt(existing.senderMembershipGeneration) >= BigInt(input.replayGenerationFloor)
        && BigInt(existing.senderMembershipGeneration) <= BigInt(input.generation);
      if (existing.roomId !== input.roomId || !matchesBody || (existing.senderMembershipGeneration !== input.generation && !sameAdmissionReplay) || BigInt(existing.messageSequence) < BigInt(currentMember(tx.context).historyStartSequence)) throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
      return { message, idempotent: true };
    }
  }
  const postingMute = (await loadPostingMuteStates(tx.client, input.roomId, [tx.actor.identityId!])).get(tx.actor.identityId!)!;
  allow(canSendRoomMessage({ ...tx.context, now: sendNow ?? tx.context.now, postingMute, expectedGeneration: undefined }));
  if(replyTo!==null){
    if(!roomRepliesEnabled())throw new ChatRoomError("REPLIES_DISABLED");
    // The canonical room UPDATE lock serialises removal, membership and posting
    // changes. The caller identity SHARE lock fences bilateral block writes.
    const target=await tx.client.query(`SELECT message.id FROM chat_room_message message WHERE message.id=$1::uuid
      AND message."roomId"=$2::uuid AND message."messageSequence">=$3::bigint
      AND ${roomMessageNotRemovedSql("message")} AND ${unblockedIdentityPredicate('message."senderIdentityId"','$4::uuid')}`,
      [replyTo,input.roomId,currentMember(tx.context).historyStartSequence,tx.actor.identityId]);
    if(!target.rows.length)throw new ChatRoomError("REPLY_TARGET_UNAVAILABLE");
  }
  if(input.mentions)await validateNewMentions(tx,input.mentions,sendNow??tx.context.now);
  const acceptance = await enforceChatContent(tx, input.roomId, input.body,input.mentions?.plain);
  if(input.files)await lockApproved(tx,input.files.ids,input.files.session);
  try {
    const result = await tx.client.query<ChatRoomMessage>(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId","replyToMessageId","mentionSpans"${input.files?',"attachmentIds"':''}) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb${input.files?',$8::uuid[]':''}) RETURNING ${messageColumns},"replyToMessageId"`, [input.roomId, tx.actor.identityId, input.generation, input.body, input.key,replyTo,spans,...(input.files?[input.files.ids]:[])]);
    await recordChatAcceptance(tx, input.roomId, result.rows[0].id, acceptance);
    return { message: { ...result.rows[0], removed: false, moderationRevision: "0" }, idempotent: false };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505") throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
    throw error;
  }
}

export async function listRoomMessagesInTransaction(tx: ChatRoomTransaction, input: Readonly<{ roomId: string; generation: string; limit: number; before: string | null; after: string | null }>): Promise<ChatRoomPage<ChatRoomMessage>> {
  allow(canReadRoomMessages({ ...tx.context, expectedGeneration: undefined }));
  currentGeneration(currentMember(tx.context), input.generation);
  const result = await tx.client.query<ChatRoomMessage>(`SELECT ${safeRoomMessageColumns()} FROM chat_room_message message ${latestRevisionSql()}
    LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
    WHERE message."roomId"=$1 AND message."messageSequence">=$2::bigint AND ($3::bigint IS NULL OR message."messageSequence"<$3)
      AND ($4::bigint IS NULL OR message."messageSequence">$4) AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$6::uuid')}
    ORDER BY message."messageSequence" ${input.after === null ? "DESC" : "ASC"} LIMIT $5`,
  [input.roomId, currentMember(tx.context).historyStartSequence, input.before, input.after, input.limit + 1, tx.actor.identityId]);
  const selected = result.rows.slice(0, input.limit);
  const nextCursor = result.rows.length > input.limit ? selected.at(-1)!.messageSequence : null;
  return { items: input.after === null ? selected.reverse() : selected, nextCursor };
}

/** Shared monotonic cursor owner. Caller must use the canonical readCursor
 * transaction, which locks this membership before observing lastReadSequence. */
export async function advanceRoomReadInTransaction(tx: ChatRoomTransaction, input: Readonly<{ roomId: string; generation: string; sequence: string }>): Promise<ChatRoomMember> {
  allow(canReadRoomMessages({ ...tx.context, expectedGeneration: undefined }));
  const member = currentMember(tx.context), sequence = input.sequence;
  currentGeneration(member, input.generation);
  if (BigInt(sequence) < BigInt(member.historyStartSequence) - BigInt(1)
    || BigInt(sequence) >= BigInt(room(tx.context).nextMessageSequence)) fail("INVALID_INPUT");
  if (sequence === String(BigInt(member.historyStartSequence) - BigInt(1))) return member;
  // Validate even stale/idempotent claims: a newly blocked target is invalid.
  const exists = await tx.client.query(`SELECT 1 FROM chat_room_message
    WHERE "roomId"=$1 AND "messageSequence"=$2 AND "messageSequence">=$3
      AND ${unblockedIdentityPredicate('chat_room_message."senderIdentityId"', '$4::uuid')} AND ${roomMessageNotRemovedSql("chat_room_message")}`,
  [input.roomId, sequence, member.historyStartSequence, tx.actor.identityId]);
  if (!exists.rowCount) fail("INVALID_INPUT");
  if (BigInt(sequence) <= BigInt(member.lastReadSequence)) return member;
  await tx.client.query('UPDATE chat_room_member SET "lastReadSequence"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [input.roomId, tx.actor.identityId, sequence]);
  await publishRealtimeEvent(tx.client, { type: "chat.room.read_changed", userId: tx.actor.userId! });
  return (await loadMember(tx.client, input.roomId, requiredIdentity(tx.actor))) ?? fail();
}

export function createChatRoomRepository(pool: Pick<Pool, "connect">) {
  const create = (actor: TrustedMessagingActor, input: CreateRoomInput, ownershipType: RoomOwnershipType) => withChatRoomTransaction(pool, actor, { write: true }, tx => createRoomInTransaction(tx, input, ownershipType));
  return Object.freeze({
    createPlatformRoom: (actor: TrustedMessagingActor, input: CreateRoomInput) => create(actor, input, "platform"),
    createTutorRoom: (actor: TrustedMessagingActor, input: CreateRoomInput) => create(actor, input, "tutor"),
    getRoom(actor: TrustedMessagingActor, input: RoomScope) {
      fields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async (tx) => {
        allow(canViewRoomDetails(tx.context));
        return room(tx.context);
      });
    },

    getRoomForManagement(actor: TrustedMessagingActor, input: RoomScope) {
      fields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async (tx) => {
        allow(canManageRoom(tx.context));
        return room(tx.context);
      });
    },

    discoverRooms(actor: TrustedMessagingActor, input: Readonly<{
      limit?: number;
      cursor?: string;
    }> = {}): Promise<ChatRoomPage<ChatRoom>> {
      fields(input, ["limit", "cursor"]);
      const limit = validateRoomPageLimit(input.limit);
      const cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, {}, async (tx) => {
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
            AND (r."ownerIdentityId" IS NULL OR ${unblockedIdentityPredicate('r."ownerIdentityId"', '$2')})
          ORDER BY r.id LIMIT $4`, [tx.actor.userId, tx.actor.identityId, cursor, limit + 1]);
        const items = result.rows.slice(0, limit);
        return { items, nextCursor: result.rows.length > limit ? items.at(-1)!.id : null };
      });
    },

    updateRoom(actor: TrustedMessagingActor, input: VersionedRoom & Readonly<Record<string, unknown>>) {
      fields(input, ["roomId", "expectedVersion", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "expiresAt"]);
      const { roomId: rawRoomId, expectedVersion: rawVersion, ...rawPatch } = input;
      const roomId = validateRoomUuid(rawRoomId);
      const expectedVersion = validateRoomVersion(rawVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, tx => updateRoomInTransaction(tx, { roomId, expectedVersion, ...rawPatch }));
    },

    changeRoomStatus(actor: TrustedMessagingActor, input: VersionedRoom & Readonly<{
      status: RoomStatus;
    }>) {
      fields(input, ["roomId", "expectedVersion", "status"]);
      const roomId = validateRoomUuid(input.roomId);
      const expectedVersion = validateRoomVersion(input.expectedVersion);
      const status = validateRoomStatus(input.status);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, tx => changeRoomStatusInTransaction(tx, { roomId, expectedVersion, status }));
    },

    joinRoom(actor: TrustedMessagingActor, input: RoomScope & Readonly<{
      expectedGeneration?: string;
    }>) {
      fields(input, ["roomId", "expectedGeneration"]);
      const roomId = validateRoomUuid(input.roomId);
      const expectedGeneration = input.expectedGeneration === undefined ? undefined : validateMembershipGeneration(input.expectedGeneration);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration }, tx => joinRoomInTransaction(tx, { roomId, expectedGeneration }));
    },

    addMember(actor: TrustedMessagingActor, input: MemberTarget & Readonly<{
      membershipRole?: "member" | "moderator";
    }>) {
      fields(input, ["roomId", "userId", "membershipRole"]);
      const roomId = validateRoomUuid(input.roomId);
      const targetUserId = userId(input.userId);
      const change = validateMembershipChange({ membershipRole: input.membershipRole ?? "member" });
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds: [targetUserId] }, async (tx) => {
        allow(room(tx.context).visibility === "approval_required" ? canApproveMembership(tx.context) : canInviteMember(tx.context));
        const target = tx.account(targetUserId);

        if (!target) {
          fail();
        }

        const targetState = await targetContext(tx, target);
        allow(canParticipateInRoom(targetState));

        if (targetState.membership) {
          fail("CONFLICT");
        }

        allow(canChangeMembership(tx.context, null, change, []));
        await capacity(tx.client, room(tx.context));
        await tx.client.query('INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,$3)', [roomId, target.identityId, change.membershipRole]);
        const added = await loadMember(tx.client, roomId, requiredIdentity(target)) ?? fail();
        await audit(tx, roomId, tx.actor, "member_added", target.identityId, { role: added.membershipRole });
        await auditMembershipRoleChange(tx, null, added);
        return memberSummary(added);
      });
    },

    async changeMembership(actor: TrustedMessagingActor, input: MemberUpdate) {
      fields(input, ["roomId", "userId", "expectedGeneration", "expectedVersion", "membershipRole", "membershipStatus"]);
      const roomId = validateRoomUuid(input.roomId);
      const targetUserId = userId(input.userId);
      validateMembershipGeneration(input.expectedGeneration);
      validateRoomVersion(input.expectedVersion);
      validateMembershipChange({ ...(input.membershipRole !== undefined ? { membershipRole: input.membershipRole } : {}), ...(input.membershipStatus !== undefined ? { membershipStatus: input.membershipStatus } : {}) });
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds: [targetUserId] }, tx => changeMembershipInTransaction(tx, input));
    },

    async getMembershipForDeparture(
      actor: TrustedMessagingActor,
      input: RoomScope,
    ): Promise<ChatMemberManagement> {
      fields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async (tx) => {
        // Only the authenticated active nonowner can obtain their own leave
        // fence after body access is lost. No peer or private read state leaves.
        allow(canLeaveRoom(tx.context));
        const member = currentMember(tx.context);
        return {
          roomId: member.roomId,
          identityId: member.identityId,
          membershipRole: member.membershipRole,
          membershipStatus: member.membershipStatus,
          membershipGeneration: member.membershipGeneration,
          version: member.version,
        };
      });
    },

    async getMembershipForManagement(
      actor: TrustedMessagingActor,
      input: ManagementMemberTarget,
    ): Promise<ChatMemberManagement> {
      fields(input, ["roomId", "userId", "identityId"]);
      const byUser = Object.hasOwn(input, "userId");
      const byIdentity = Object.hasOwn(input, "identityId");
      if (byUser === byIdentity) {
        fail("INVALID_INPUT");
      }

      const roomId = validateRoomUuid(input.roomId);
      const targetUserId = byUser ? userId(input.userId) : undefined;
      const targetIdentityId = byIdentity ? validateRoomUuid(input.identityId) : undefined;
      return withChatRoomTransaction(pool, actor, {
        roomId,
        ...(targetUserId ? { targetUserIds: [targetUserId] } : {}),
      }, async (tx) => {
        // This deliberate moderation projection is independent of author
        // visibility. Authorization still precedes target existence/CAS reads.
        allow(canModerateRoom(tx.context));
        const identityId = targetUserId
          ? tx.account(targetUserId)?.identityId
          : targetIdentityId;
        if (!identityId) {
          fail();
        }

        const result = await tx.client.query<ChatMemberManagement>(`SELECT
          m."roomId",m."identityId",m."membershipRole",m."membershipStatus",
          m."membershipGeneration"::text,m.version::text
          FROM chat_room_member m
          WHERE m."roomId"=$1 AND m."identityId"=$2`, [roomId, identityId]);
        return result.rows[0] ?? fail();
      });
    },

    getMembershipRestrictions(actor: TrustedMessagingActor, input: MemberTarget): Promise<readonly ChatRoomRestriction[]> {
      fields(input, ["roomId", "userId"]);
      const roomId = validateRoomUuid(input.roomId);
      const targetUserId = userId(input.userId);
      return withChatRoomTransaction(pool, actor, { roomId, targetUserIds: [targetUserId] }, async (tx) => {
        allow(canModerateRoom(tx.context));
        const target = tx.account(targetUserId);

        if (!target || !await loadMember(tx.client, roomId, requiredIdentity(target))) {
          fail();
        }

        return loadRestrictions(tx.client, roomId, requiredIdentity(target));
      });
    },

    clearMembershipRestriction(actor: TrustedMessagingActor, input: MemberTarget & Readonly<{
      authority: RoomRestrictionAuthority;
      expectedRestrictionVersion: string;
      expectedGeneration: string;
      expectedVersion: string;
    }>) {
      fields(input, ["roomId", "userId", "authority", "expectedRestrictionVersion", "expectedGeneration", "expectedVersion"]);
      const roomId = validateRoomUuid(input.roomId);
      const targetUserId = userId(input.userId);
      validateRestrictionAuthority(input.authority);
      validateRoomVersion(input.expectedRestrictionVersion);
      validateMembershipGeneration(input.expectedGeneration);
      validateRoomVersion(input.expectedVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, targetUserIds: [targetUserId] }, tx => clearMembershipRestrictionInTransaction(tx, input));
    },

    leaveRoom(actor: TrustedMessagingActor, input: MemberScope & Readonly<{
      expectedVersion: string;
    }>) {
      fields(input, ["roomId", "expectedGeneration", "expectedVersion"]);
      const roomId = validateRoomUuid(input.roomId);
      const generation = validateMembershipGeneration(input.expectedGeneration);
      const version = validateRoomVersion(input.expectedVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration: generation }, tx => leaveRoomInTransaction(tx, { roomId, expectedGeneration: generation, expectedVersion: version }));
    },

    removeDeletedMember(actor: TrustedMessagingActor, input: RoomScope & Readonly<{
      identityId: string;
      expectedGeneration: string;
      expectedVersion: string;
    }>) {
      fields(input, ["roomId", "identityId", "expectedGeneration", "expectedVersion"]);
      const roomId = validateRoomUuid(input.roomId);
      validateRoomUuid(input.identityId);
      validateMembershipGeneration(input.expectedGeneration);
      validateRoomVersion(input.expectedVersion);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, tx => removeDeletedMemberInTransaction(tx, input));
    },

    getMembership(actor: TrustedMessagingActor, input: RoomScope & Readonly<{
      userId?: string;
    }>): Promise<ChatRoomMember | ChatMemberSummary | null> {
      fields(input, ["roomId", "userId"]);
      const roomId = validateRoomUuid(input.roomId);
      const target = input.userId === undefined ? undefined : userId(input.userId);
      return withChatRoomTransaction(pool, actor, { roomId, targetUserIds: target ? [target] : [] }, async (tx) => {
        allow(canViewRoomDetails(tx.context));

        if (!target || target === tx.actor.userId) {
          return tx.context.membership;
        }

        allow(canModerateRoom(tx.context));
        const identity = tx.account(target)?.identityId;

        if (identity) {
          const visible = await tx.client.query(`SELECT 1 WHERE ${unblockedIdentityPredicate('$2::uuid', '$1::uuid')}`, [tx.actor.identityId, identity]);

          if (!visible.rowCount) {
            fail();
          }
        }

        const member = identity ? await loadMember(tx.client, roomId, identity) : null;
        return member ? memberSummary(member) : null;
      });
    },

    persistMessage(actor: TrustedMessagingActor, input: MessageInput) {
      fields(input, ["roomId", "expectedGeneration", "body", "clientMessageId","replyToMessageId"]);
      const roomId = validateRoomUuid(input.roomId);
      const generation = validateMembershipGeneration(input.expectedGeneration);
      const body = validateRoomMessageBody(input.body);
      const key = input.clientMessageId === undefined ? null : validateRoomUuid(input.clientMessageId);
      const replyToMessageId=input.replyToMessageId===undefined?undefined:validateRoomUuid(input.replyToMessageId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, expectedGeneration: generation }, tx => persistRoomMessageInTransaction(tx, { roomId, generation, body, key,...(replyToMessageId?{replyToMessageId}:{}) }));
    },

    listMessages(actor: TrustedMessagingActor, input: HistoryInput): Promise<ChatRoomPage<ChatRoomMessage>> {
      fields(input, ["roomId", "expectedGeneration", "limit", "beforeSequence", "afterSequence"]);
      const roomId = validateRoomUuid(input.roomId);
      const generation = validateMembershipGeneration(input.expectedGeneration);
      const limit = validateRoomPageLimit(input.limit);

      if (input.beforeSequence !== undefined && input.afterSequence !== undefined) {
        fail("INVALID_INPUT");
      }

      const before = input.beforeSequence === undefined ? null : validateRoomSequence(input.beforeSequence, false);
      const after = input.afterSequence === undefined ? null : validateRoomSequence(input.afterSequence);
      return withChatRoomTransaction(pool, actor, { roomId, expectedGeneration: generation }, tx => listRoomMessagesInTransaction(tx, { roomId, generation, limit, before, after }));
    },

    advanceRead(actor: TrustedMessagingActor, input: MemberScope & Readonly<{
      sequence: string;
    }>) {
      fields(input, ["roomId", "expectedGeneration", "sequence"]);
      const roomId = validateRoomUuid(input.roomId);
      const generation = validateMembershipGeneration(input.expectedGeneration);
      const sequence = validateRoomSequence(input.sequence);
      return withChatRoomTransaction(pool, actor, { roomId, readCursor: true, expectedGeneration: generation },
        tx => advanceRoomReadInTransaction(tx, { roomId, generation, sequence }));
    },

    listMembers(actor: TrustedMessagingActor, input: RoomScope & Readonly<{
      limit?: number;
      cursor?: string;
    }>): Promise<ChatRoomPage<ChatMemberSummary>> {
      fields(input, ["roomId", "limit", "cursor"]);
      const roomId = validateRoomUuid(input.roomId);
      const limit = validateRoomPageLimit(input.limit);
      const cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async (tx) => {
        allow(canModerateRoom(tx.context));
        const rows = (await tx.client.query<ChatMemberSummary>(`SELECT ${memberSummaryColumns}
          FROM chat_room_member m
          WHERE m."roomId"=$1 AND ($2::uuid IS NULL OR m."identityId">$2)
            AND ${unblockedIdentityPredicate('m."identityId"', '$4::uuid')}
          ORDER BY m."identityId" LIMIT $3`, [roomId, cursor, limit + 1, tx.actor.identityId])).rows;
        const selected = rows.slice(0, limit);
        return { items: selected, nextCursor: rows.length > limit ? selected.at(-1)!.identityId : null };
      });
    },

    listAudit(actor: TrustedMessagingActor, input: RoomScope & Readonly<{
      limit?: number;
      cursor?: string;
    }>): Promise<ChatRoomPage<ChatAuditEvent>> {
      fields(input, ["roomId", "limit", "cursor"]);
      const roomId = validateRoomUuid(input.roomId);
      const limit = validateRoomPageLimit(input.limit);
      const cursor = input.cursor === undefined ? null : validateRoomUuid(input.cursor);
      return withChatRoomTransaction(pool, actor, { roomId }, async (tx) => {
        allow(canManageRoom(tx.context));
        const rows = (await tx.client.query<ChatAuditEvent>('SELECT id,"roomId","actorIdentityId","eventType","targetIdentityId",CASE WHEN "eventType"=\'pin_retired\' THEN \'{}\'::jsonb ELSE metadata END AS metadata,to_char("createdAt" AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS "createdAt" FROM chat_room_audit_event WHERE "roomId"=$1 AND ($2::uuid IS NULL OR (chat_room_audit_event."createdAt",id)>(SELECT "createdAt",id FROM chat_room_audit_event WHERE "roomId"=$1 AND id=$2)) ORDER BY chat_room_audit_event."createdAt",id LIMIT $3', [roomId, cursor, limit + 1])).rows;
        const items = rows.slice(0, limit);
        return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
      });
    },
  });
}
