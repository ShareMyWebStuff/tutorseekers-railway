import { roomAudiences, roomMembershipRoles, roomMembershipStatuses, roomOwnershipTypes, roomPostingModes, roomStatuses, roomVisibilities,
  type ChatRoomAccount, type ChatRoomMember, type MembershipChange, type RoomPermissionDecision, type RoomPolicyContext, type RoomStatus } from "./types";

const allowed: RoomPermissionDecision = Object.freeze({ allowed: true });
const deny = (reason: Exclude<RoomPermissionDecision, { allowed: true }>['reason']): RoomPermissionDecision => ({ allowed: false, reason });
const has = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);
const canonicalCounter = (value: unknown, positive = false) => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807") && (!positive || BigInt(value) > BigInt(0));

function authenticated(account: ChatRoomAccount | null): RoomPermissionDecision {
  if (!account?.userId || !account.identityId || !account.role) return deny("AUTHENTICATION_REQUIRED");
  if (account.activeBan !== false) return deny("ACCOUNT_RESTRICTED");
  return allowed;
}
function administrator(account: ChatRoomAccount | null): boolean {
  return authenticated(account).allowed && account!.role === "admin";
}
function participant(account: ChatRoomAccount | null): RoomPermissionDecision {
  const signedIn = authenticated(account); if (!signedIn.allowed) return signedIn;
  if (account!.role === "admin") return deny("PARTICIPATION_NOT_SUPPORTED");
  if (!["student", "parent_guardian", "tutor"].includes(account!.role!)) return deny("ACCOUNT_RESTRICTED");
  if (account!.messagingStatus !== "enabled") return deny("MESSAGING_NOT_ENABLED");
  if (account!.ageCategory !== "adult") return deny("AGE_NOT_CONFIRMED");
  if (account!.role === "tutor" && account!.tutorVerificationStatus !== "verified") return deny("TUTOR_NOT_VERIFIED");
  return allowed;
}
function roomShape(context: RoomPolicyContext): RoomPermissionDecision {
  const room = context.room;
  if (!room || !Number.isFinite(context.now) || !has(roomOwnershipTypes, room.ownershipType) || !has(roomStatuses, room.status) || !has(roomAudiences, room.audience) || !has(roomVisibilities, room.visibility) || !has(roomPostingModes, room.postingMode) ||
    !room.id || !room.createdByIdentityId || !Number.isSafeInteger(room.maxMembers) || room.maxMembers < 1 || !canonicalCounter(room.nextMessageSequence, true) || !canonicalCounter(room.version) ||
    room.ownershipType === "platform" && (room.ownerIdentityId !== null || room.postingMode === "owner_only") || room.ownershipType === "tutor" && !room.ownerIdentityId ||
    room.expiresAt !== null && !Number.isFinite(Date.parse(room.expiresAt))) return deny("ROOM_UNAVAILABLE");
  return allowed;
}
function ownerAvailable(context: RoomPolicyContext): RoomPermissionDecision {
  if (context.room!.ownershipType === "platform") return allowed;
  if (!context.owner || context.owner.identityId !== context.room!.ownerIdentityId || !canCreateTutorRoom(context.owner).allowed) return deny("OWNER_UNAVAILABLE");
  return allowed;
}
function isOwner(context: RoomPolicyContext): boolean {
  return context.room?.ownershipType === "tutor" && !!context.actor?.identityId && context.actor.identityId === context.room.ownerIdentityId;
}
function unexpired(context: RoomPolicyContext): boolean {
  return context.room!.expiresAt === null || Date.parse(context.room!.expiresAt) > context.now;
}
function audience(context: RoomPolicyContext): RoomPermissionDecision {
  const room = context.room!, actor = context.actor!;
  if (room.audience === "supervised") return deny("PARTICIPATION_NOT_SUPPORTED");
  if (room.audience === "adults") return allowed;
  if (room.audience === "verified_tutors") return actor.role === "tutor" && actor.tutorVerificationStatus === "verified" ? allowed : deny("AUDIENCE_RESTRICTED");
  // An eligible owner remains the class's participating tutor even when the
  // ordinary audience is limited to adult students or adult guardians.
  if (isOwner(context)) return allowed;
  if (room.audience === "adult_students") return actor.role === "student" ? allowed : deny("AUDIENCE_RESTRICTED");
  if (room.audience === "adult_guardians") return actor.role === "parent_guardian" ? allowed : deny("AUDIENCE_RESTRICTED");
  return deny("AUDIENCE_RESTRICTED");
}
function membership(context: RoomPolicyContext): RoomPermissionDecision {
  const row = context.membership;
  if (!row || row.roomId !== context.room!.id || row.identityId !== context.actor!.identityId) return deny("MEMBERSHIP_REQUIRED");
  if (!has(roomMembershipRoles, row.membershipRole) || !has(roomMembershipStatuses, row.membershipStatus) || row.membershipStatus !== "active" || row.leftAt !== null) return deny("MEMBERSHIP_RESTRICTED");
  if (!canonicalCounter(row.membershipGeneration) || context.expectedGeneration !== undefined && (!canonicalCounter(context.expectedGeneration) || row.membershipGeneration !== context.expectedGeneration)) return deny("STALE_MEMBERSHIP");
  return allowed;
}
function ordinaryAdmission(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context); if (!base.allowed) return base;
  if (context.room!.status !== "active") return deny("ROOM_NOT_ACTIVE");
  if (context.membership && (context.membership.roomId !== context.room!.id || context.membership.identityId !== context.actor!.identityId || context.membership.membershipStatus !== "left")) return deny("MEMBERSHIP_RESTRICTED");
  if (context.membership && context.expectedGeneration !== undefined && context.membership.membershipGeneration !== context.expectedGeneration) return deny("STALE_MEMBERSHIP");
  return allowed;
}

export function canCreatePlatformRoom(actor: ChatRoomAccount | null): RoomPermissionDecision {
  const signedIn = authenticated(actor); if (!signedIn.allowed) return signedIn;
  return actor!.role === "admin" ? allowed : deny("ADMINISTRATION_REQUIRED");
}
export function canCreateTutorRoom(actor: ChatRoomAccount | null): RoomPermissionDecision {
  const eligible = participant(actor); if (!eligible.allowed) return eligible;
  return actor!.role === "tutor" ? allowed : deny("TUTOR_NOT_VERIFIED");
}
/** Shared current target-eligibility check, without admitting a membership or
 * revealing private room metadata. The repository separately authorises entry. */
export function canParticipateInRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const actor = participant(context.actor); if (!actor.allowed) return actor;
  const shape = roomShape(context); if (!shape.allowed) return shape;
  const owner = ownerAvailable(context); if (!owner.allowed) return owner;
  if (context.blockConflict !== false) return deny("BLOCK_CONFLICT");
  if (!unexpired(context)) return deny("ROOM_EXPIRED");
  return audience(context);
}
export function canManageRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const signedIn = authenticated(context.actor); if (!signedIn.allowed) return signedIn;
  const shape = roomShape(context); if (!shape.allowed) return shape;
  if (administrator(context.actor)) return allowed;
  if (!isOwner(context)) return deny("MANAGEMENT_REQUIRED");
  const owner = ownerAvailable(context); if (!owner.allowed) return owner;
  if (context.room!.status === "suspended") return deny("MANAGEMENT_REQUIRED");
  return allowed;
}
export function canReadRoomMessages(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context); if (!base.allowed) return base;
  if (!["active", "locked", "archived"].includes(context.room!.status)) return deny("ROOM_UNAVAILABLE");
  return membership(context);
}
export function canDiscoverRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context); if (!base.allowed) return base;
  if (context.membership && context.membership.roomId === context.room!.id && context.membership.identityId === context.actor!.identityId && ["removed", "restricted", "banned"].includes(context.membership.membershipStatus)) return deny("MEMBERSHIP_RESTRICTED");
  if (!["active", "locked"].includes(context.room!.status) || context.room!.visibility === "private") return deny("ROOM_UNAVAILABLE");
  return allowed;
}
export function canViewRoomDetails(context: RoomPolicyContext): RoomPermissionDecision {
  if (canManageRoom(context).allowed) return allowed;
  if (canReadRoomMessages(context).allowed) return allowed;
  return canDiscoverRoom(context);
}
export function canRequestMembership(context: RoomPolicyContext): RoomPermissionDecision {
  const base = ordinaryAdmission(context); if (!base.allowed) return base;
  return context.room!.visibility === "approval_required" ? allowed : deny(context.room!.visibility === "private" ? "INVITATION_REQUIRED" : "INVALID_TRANSITION");
}
export function canJoinRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const base = ordinaryAdmission(context); if (!base.allowed) return base;
  return context.room!.visibility === "public" ? allowed : deny(context.room!.visibility === "private" ? "INVITATION_REQUIRED" : "MEMBERSHIP_APPROVAL_REQUIRED");
}
export function canSendRoomMessage(context: RoomPolicyContext): RoomPermissionDecision {
  const read = canReadRoomMessages(context); if (!read.allowed) return read;
  if (context.room!.status !== "active") return deny("ROOM_NOT_ACTIVE");
  if (context.room!.postingMode === "all_members") return allowed;
  if (isOwner(context)) return allowed;
  if (context.room!.postingMode === "moderators_only" && context.membership!.membershipRole === "moderator") return allowed;
  return deny("POSTING_RESTRICTED");
}
export function canModerateRoom(context: RoomPolicyContext): RoomPermissionDecision {
  if (administrator(context.actor)) return roomShape(context);
  const read = canReadRoomMessages(context); if (!read.allowed) return read;
  if (context.room!.status !== "active") return deny("ROOM_NOT_ACTIVE");
  return isOwner(context) || context.membership!.membershipRole === "moderator" ? allowed : deny("MODERATION_REQUIRED");
}
export function canInviteMember(context: RoomPolicyContext): RoomPermissionDecision {
  const moderation = canModerateRoom(context); if (!moderation.allowed) return moderation;
  if (context.room!.status !== "active") return deny("ROOM_NOT_ACTIVE");
  const owner = ownerAvailable(context); if (!owner.allowed) return owner;
  if (!unexpired(context)) return deny("ROOM_EXPIRED");
  if (context.room!.audience === "supervised") return deny("PARTICIPATION_NOT_SUPPORTED");
  return allowed;
}
export function canApproveMembership(context: RoomPolicyContext): RoomPermissionDecision {
  const invitation = canInviteMember(context); if (!invitation.allowed) return invitation;
  return context.room!.visibility === "approval_required" ? allowed : deny("INVALID_TRANSITION");
}
export function canArchiveRoom(context: RoomPolicyContext): RoomPermissionDecision {
  return canChangeRoomStatus(context, "archived");
}
export function canSuspendRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const shape = roomShape(context); if (!shape.allowed) return shape;
  return administrator(context.actor) ? allowed : deny("ADMINISTRATION_REQUIRED");
}
export function canChangeRoomStatus(context: RoomPolicyContext, status: RoomStatus): RoomPermissionDecision {
  const shape = roomShape(context); if (!shape.allowed) return shape;
  if (!has(roomStatuses, status)) return deny("INVALID_TRANSITION");
  const management = canManageRoom(context); if (!management.allowed) return management;
  if (status === context.room!.status) return allowed;
  if (administrator(context.actor)) {
    const transitions: Readonly<Record<RoomStatus, readonly RoomStatus[]>> = { draft: ["active", "archived", "suspended"], active: ["locked", "archived", "suspended"], locked: ["active", "archived", "suspended"], archived: ["active", "suspended"], suspended: ["draft", "active", "locked", "archived"] };
    if (!transitions[context.room!.status].includes(status)) return deny("INVALID_TRANSITION");
    if (status === "active") { const owner = ownerAvailable(context); if (!owner.allowed) return owner; if (!unexpired(context)) return deny("ROOM_EXPIRED"); }
    return allowed;
  }
  if (context.room!.status === "suspended" || status === "suspended" || status === "draft") return deny("INVALID_TRANSITION");
  const transitions: Readonly<Record<RoomStatus, readonly RoomStatus[]>> = { draft: ["active", "archived"], active: ["locked", "archived"], locked: ["active", "archived"], archived: ["active"], suspended: [] };
  if (!transitions[context.room!.status].includes(status)) return deny("INVALID_TRANSITION");
  if (status === "active" && !unexpired(context)) return deny("ROOM_EXPIRED");
  return allowed;
}
export function canChangeMembership(context: RoomPolicyContext, target: ChatRoomMember | null, change: MembershipChange): RoomPermissionDecision {
  const shape = roomShape(context); if (!shape.allowed) return shape;
  if (!change || !Object.keys(change).length || Object.keys(change).some(key => !["membershipRole", "membershipStatus"].includes(key)) ||
    change.membershipRole !== undefined && !has(roomMembershipRoles, change.membershipRole) || change.membershipStatus !== undefined && !has(roomMembershipStatuses, change.membershipStatus)) return deny("INVALID_TRANSITION");
  if (target && target.roomId !== context.room!.id) return deny("MEMBERSHIP_RESTRICTED");
  if (target?.identityId === context.room!.ownerIdentityId) return deny("OWNER_MEMBERSHIP_REQUIRED");
  const self = !!target && target.identityId === context.actor?.identityId;
  if (self && change.membershipStatus === "left" && change.membershipRole === undefined) {
    const signedIn = authenticated(context.actor); if (!signedIn.allowed) return signedIn;
    const current = membership(context); if (!current.allowed) return current;
    return target!.membershipStatus === "active" && context.membership!.identityId === target!.identityId ? allowed : deny("MEMBERSHIP_RESTRICTED");
  }
  const moderation = canModerateRoom(context); if (!moderation.allowed) return moderation;
  if (!administrator(context.actor) && !isOwner(context) && (self || target?.membershipRole === "moderator" || change.membershipRole === "moderator")) return deny("MODERATION_REQUIRED");
  if (change.membershipStatus === "active" || target === null) return canInviteMember(context);
  return allowed;
}
