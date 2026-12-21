import {
  roomAudiences,
  roomMembershipRoles,
  roomMembershipStatuses,
  roomOwnershipTypes,
  roomPostingModes,
  roomRestrictionAuthorities,
  roomRestrictionSources,
  roomRestrictionStatuses,
  roomStatuses,
  roomVisibilities,
  type ChatRoomAccount,
  type ChatRoomMember,
  type ChatRoomRestriction,
  type MembershipChange,
  type RoomAuthorityDecision,
  type RoomDenialReason,
  type RoomModerationAuthority,
  type RoomPermissionDecision,
  type RoomPolicyContext,
  type RoomRestrictionAuthority,
  type RoomStatus,
} from "./types";

const allowed: RoomPermissionDecision = Object.freeze({ allowed: true });
const authorityRank: Readonly<Record<RoomModerationAuthority, number>> = {
  room_member: 0,
  room_moderator: 1,
  room_owner: 2,
  platform_admin: 3,
};
const restrictionRank = { removed: 1, restricted: 2, banned: 3 } as const;

function deny(reason: RoomDenialReason): Extract<RoomPermissionDecision, { allowed: false }> {
  return { allowed: false, reason };
}

function has(values: readonly string[], value: unknown): boolean {
  return typeof value === "string" && values.includes(value);
}

function canonicalCounter(value: unknown, positive = false): value is string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value)) {
    return false;
  }

  const counter = BigInt(value);
  return counter <= BigInt("9223372036854775807") && (!positive || counter > BigInt(0));
}

function authenticated(account: ChatRoomAccount | null): RoomPermissionDecision {
  if (!account?.userId || !account.identityId || !account.role) {
    return deny("AUTHENTICATION_REQUIRED");
  }

  return account.activeBan === false ? allowed : deny("ACCOUNT_RESTRICTED");
}

function administrator(account: ChatRoomAccount | null): boolean {
  return authenticated(account).allowed && account?.role === "admin";
}

function participant(account: ChatRoomAccount | null): RoomPermissionDecision {
  const signedIn = authenticated(account);
  if (!signedIn.allowed) {
    return signedIn;
  }

  if (account?.role === "admin") {
    return deny("PARTICIPATION_NOT_SUPPORTED");
  }

  if (!account?.role || !["student", "parent_guardian", "tutor"].includes(account.role)) {
    return deny("ACCOUNT_RESTRICTED");
  }

  if (account.messagingStatus !== "enabled") {
    return deny("MESSAGING_NOT_ENABLED");
  }

  if (account.ageCategory !== "adult") {
    return deny("AGE_NOT_CONFIRMED");
  }

  if (account.role === "tutor" && account.tutorVerificationStatus !== "verified") {
    return deny("TUTOR_NOT_VERIFIED");
  }

  return allowed;
}

function roomShape(context: RoomPolicyContext): RoomPermissionDecision {
  const room = context.room;
  if (!room || !Number.isFinite(context.now)) {
    return deny("ROOM_UNAVAILABLE");
  }

  const knownConfiguration = has(roomOwnershipTypes, room.ownershipType)
    && has(roomStatuses, room.status)
    && has(roomAudiences, room.audience)
    && has(roomVisibilities, room.visibility)
    && has(roomPostingModes, room.postingMode);
  const validCounters = canonicalCounter(room.nextMessageSequence, true)
    && canonicalCounter(room.version);
  const validCapacity = Number.isSafeInteger(room.maxMembers) && room.maxMembers >= 1;
  const validPlatformOwner = room.ownershipType !== "platform"
    || (room.ownerIdentityId === null && room.postingMode !== "owner_only");
  const validTutorOwner = room.ownershipType !== "tutor" || !!room.ownerIdentityId;
  const validExpiry = room.expiresAt === null || Number.isFinite(Date.parse(room.expiresAt));

  if (!knownConfiguration || !room.id || !room.createdByIdentityId || !validCounters
    || !validCapacity || !validPlatformOwner || !validTutorOwner || !validExpiry) {
    return deny("ROOM_UNAVAILABLE");
  }

  return allowed;
}

function ownerAvailable(context: RoomPolicyContext): RoomPermissionDecision {
  if (context.room?.ownershipType === "platform") {
    return allowed;
  }

  const owner = context.owner;
  if (!owner || owner.identityId !== context.room?.ownerIdentityId
    || !canCreateTutorRoom(owner).allowed) {
    return deny("OWNER_UNAVAILABLE");
  }

  return allowed;
}

function isOwner(context: RoomPolicyContext): boolean {
  return context.room?.ownershipType === "tutor"
    && !!context.actor?.identityId
    && context.actor.identityId === context.room.ownerIdentityId;
}

function unexpired(context: RoomPolicyContext): boolean {
  const room = context.room;
  return room !== null && (room.expiresAt === null || Date.parse(room.expiresAt) > context.now);
}

function audience(context: RoomPolicyContext): RoomPermissionDecision {
  const room = context.room;
  const actor = context.actor;
  if (!room || !actor) {
    return deny("ROOM_UNAVAILABLE");
  }

  switch (room.audience) {
    case "supervised":
      return deny("PARTICIPATION_NOT_SUPPORTED");
    case "adults":
      return allowed;
    case "verified_tutors":
      return actor.role === "tutor" && actor.tutorVerificationStatus === "verified"
        ? allowed : deny("AUDIENCE_RESTRICTED");
    // An eligible owner remains the participating tutor in their own class.
    case "adult_students":
      return isOwner(context) || actor.role === "student" ? allowed : deny("AUDIENCE_RESTRICTED");
    case "adult_guardians":
      return isOwner(context) || actor.role === "parent_guardian" ? allowed : deny("AUDIENCE_RESTRICTED");
    default:
      return deny("AUDIENCE_RESTRICTED");
  }
}

function membership(context: RoomPolicyContext): RoomPermissionDecision {
  const row = context.membership;
  if (!row || row.roomId !== context.room?.id || row.identityId !== context.actor?.identityId) {
    return deny("MEMBERSHIP_REQUIRED");
  }

  const active = row.membershipStatus === "active" && row.leftAt === null;
  if (!has(roomMembershipRoles, row.membershipRole)
    || !has(roomMembershipStatuses, row.membershipStatus) || !active) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  const expected = context.expectedGeneration;
  if (!canonicalCounter(row.membershipGeneration)
    || (expected !== undefined && (!canonicalCounter(expected) || row.membershipGeneration !== expected))) {
    return deny("STALE_MEMBERSHIP");
  }

  return allowed;
}

function ordinaryAdmission(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context);
  if (!base.allowed) {
    return base;
  }

  if (context.room?.status !== "active") {
    return deny("ROOM_NOT_ACTIVE");
  }

  const previous = context.membership;
  if (previous && (previous.roomId !== context.room.id
    || previous.identityId !== context.actor?.identityId || previous.membershipStatus !== "left")) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  if (previous && context.expectedGeneration !== undefined
    && previous.membershipGeneration !== context.expectedGeneration) {
    return deny("STALE_MEMBERSHIP");
  }

  return allowed;
}

export function canCreatePlatformRoom(actor: ChatRoomAccount | null): RoomPermissionDecision {
  const signedIn = authenticated(actor);
  if (!signedIn.allowed) {
    return signedIn;
  }

  return actor?.role === "admin" ? allowed : deny("ADMINISTRATION_REQUIRED");
}

export function canCreateTutorRoom(actor: ChatRoomAccount | null): RoomPermissionDecision {
  const eligible = participant(actor);
  if (!eligible.allowed) {
    return eligible;
  }

  return actor?.role === "tutor" ? allowed : deny("TUTOR_NOT_VERIFIED");
}

/** Member directory authority deliberately excludes administrator management. */
export function canAccessRoomDirectory(actor: ChatRoomAccount | null): RoomPermissionDecision {
  return participant(actor);
}

/** Only the requesting actor's bilateral block with the tutor owner belongs
 * here. Peer blocks filter history/projections in SQL and never disable room
 * participation for either peer or for unrelated members. */
export function canParticipateInRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const actor = participant(context.actor);
  if (!actor.allowed) {
    return actor;
  }

  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  const owner = ownerAvailable(context);
  if (!owner.allowed) {
    return owner;
  }

  if (context.blockConflict !== false) {
    return deny("BLOCK_CONFLICT");
  }

  if (!unexpired(context)) {
    return deny("ROOM_EXPIRED");
  }

  return audience(context);
}

export function canManageRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const signedIn = authenticated(context.actor);
  if (!signedIn.allowed) {
    return signedIn;
  }

  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (administrator(context.actor)) {
    return allowed;
  }

  if (!isOwner(context)) {
    return deny("MANAGEMENT_REQUIRED");
  }

  const owner = ownerAvailable(context);
  if (!owner.allowed) {
    return owner;
  }

  return context.room?.status === "suspended" ? deny("MANAGEMENT_REQUIRED") : allowed;
}

// Ordinary administrative review never confers participant or case access.
export function canManagePlatformPins(context: RoomPolicyContext) {
  return context.room?.ownershipType === "platform" && canManageEvidencePin(context);
}

// This only gates management. The moderation repository must verify a
// current case and a prior audited inspection of the exact message.
export function canManageEvidencePin(context:RoomPolicyContext){
  const room=context.room;
  return administrator(context.actor) && canManageRoom(context).allowed &&
    room?.status==="active" && room.audience!=="supervised" && unexpired(context) &&
    ownerAvailable(context).allowed && context.blockConflict===false;
}

export function canReadRoomMessages(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context);
  if (!base.allowed) {
    return base;
  }

  if (!context.room || !["active", "locked", "archived"].includes(context.room.status)) {
    return deny("ROOM_UNAVAILABLE");
  }

  return membership(context);
}

export function canDiscoverRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const base = canParticipateInRoom(context);
  if (!base.allowed) {
    return base;
  }

  const room = context.room;
  const previous = context.membership;
  if (previous && previous.roomId === room?.id && previous.identityId === context.actor?.identityId
    && has(roomRestrictionStatuses, previous.membershipStatus)) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  if (!room || !["active", "locked"].includes(room.status) || room.visibility === "private") {
    return deny("ROOM_UNAVAILABLE");
  }

  return allowed;
}

export function canViewRoomDetails(context: RoomPolicyContext): RoomPermissionDecision {
  if (canManageRoom(context).allowed || canReadRoomMessages(context).allowed) {
    return allowed;
  }

  return canDiscoverRoom(context);
}

export function canRequestMembership(context: RoomPolicyContext): RoomPermissionDecision {
  const base = ordinaryAdmission(context);
  if (!base.allowed) {
    return base;
  }

  return context.room?.visibility === "approval_required"
    ? allowed : deny(context.room?.visibility === "private" ? "INVITATION_REQUIRED" : "INVALID_TRANSITION");
}

export function canJoinRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const base = ordinaryAdmission(context);
  if (!base.allowed) {
    return base;
  }

  return context.room?.visibility === "public"
    ? allowed : deny(context.room?.visibility === "private" ? "INVITATION_REQUIRED" : "MEMBERSHIP_APPROVAL_REQUIRED");
}

export function canSendRoomMessage(context: RoomPolicyContext): RoomPermissionDecision {
  const read = canReadRoomMessages(context);
  if (!read.allowed) {
    return read;
  }

  if (context.room?.status !== "active") {
    return deny("ROOM_NOT_ACTIVE");
  }

  if (context.postingMute?.muted) {
    return deny("POSTING_RESTRICTED");
  }

  if (context.room.postingMode === "all_members" || isOwner(context)) {
    return allowed;
  }

  const moderatorPosting = context.room.postingMode === "moderators_only"
    && context.membership?.membershipRole === "moderator";
  return moderatorPosting ? allowed : deny("POSTING_RESTRICTED");
}

/** Posting-only moderation deliberately has its own decision. Inspecting a
 * dashboard or membership status never grants mutation authority. */
export function canManageRoomPostingMute(
  context: RoomPolicyContext, target: ChatRoomMember | null,
  operation: Readonly<{ action: "mute" | "extend" | "revoke"; authority?: RoomRestrictionAuthority }>,
): RoomPermissionDecision {
  const authority = resolveRoomModerationAuthority(context);
  if (!authority.allowed) return authority;
  if (authority.authority === "room_member") return deny("MODERATION_REQUIRED");
  const valid = validTarget(context, target);
  if (!valid.allowed) return valid;
  if (!target || target.identityId === context.actor?.identityId) return deny("MODERATION_REQUIRED");
  if (authority.authority === "room_moderator" && target.membershipRole === "moderator") return deny("MODERATION_REQUIRED");
  if (operation.action === "mute" && (target.membershipStatus !== "active" || target.leftAt !== null)) return deny("MEMBERSHIP_RESTRICTED");
  if (operation.authority !== undefined && (!has(roomRestrictionAuthorities, operation.authority)
    || authorityRank[operation.authority] > authorityRank[authority.authority])) return deny("MODERATION_REQUIRED");
  // A higher manager may revoke a lower layer, but an extension is imposed at
  // their own captured authority so a lower manager cannot later undo it.
  if ((operation.action === "mute" || operation.action === "extend") && operation.authority !== undefined && operation.authority !== authority.authority) return deny("MODERATION_REQUIRED");
  return allowed;
}

/** The only authority resolver. Inputs are current locked server state, never
 * caller metadata or the restricting actor's present-day account role.
 * Administrator oversight deliberately does not invoke body-read permission. */
export function resolveRoomModerationAuthority(context: RoomPolicyContext): RoomAuthorityDecision {
  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (administrator(context.actor)) {
    return { allowed: true, authority: "platform_admin" };
  }

  const read = canReadRoomMessages(context);
  if (!read.allowed) {
    return read;
  }

  if (context.room?.status !== "active") {
    return deny("ROOM_NOT_ACTIVE");
  }

  if (isOwner(context)) {
    return { allowed: true, authority: "room_owner" };
  }

  return {
    allowed: true,
    authority: context.membership?.membershipRole === "moderator" ? "room_moderator" : "room_member",
  };
}

export function canModerateRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const authority = resolveRoomModerationAuthority(context);
  if (!authority.allowed) {
    return authority;
  }

  return authority.authority === "room_member" ? deny("MODERATION_REQUIRED") : allowed;
}

export function canInviteMember(context: RoomPolicyContext): RoomPermissionDecision {
  const moderation = canModerateRoom(context);
  if (!moderation.allowed) {
    return moderation;
  }

  if (context.room?.status !== "active") {
    return deny("ROOM_NOT_ACTIVE");
  }

  const owner = ownerAvailable(context);
  if (!owner.allowed) {
    return owner;
  }

  if (!unexpired(context)) {
    return deny("ROOM_EXPIRED");
  }

  return context.room.audience === "supervised" ? deny("PARTICIPATION_NOT_SUPPORTED") : allowed;
}

export function canApproveMembership(context: RoomPolicyContext): RoomPermissionDecision {
  const invitation = canInviteMember(context);
  if (!invitation.allowed) {
    return invitation;
  }

  return context.room?.visibility === "approval_required" ? allowed : deny("INVALID_TRANSITION");
}

export function canArchiveRoom(context: RoomPolicyContext): RoomPermissionDecision {
  return canChangeRoomStatus(context, "archived");
}

export function canSuspendRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  return administrator(context.actor) ? allowed : deny("ADMINISTRATION_REQUIRED");
}

const administratorTransitions: Readonly<Record<RoomStatus, readonly RoomStatus[]>> = {
  draft: ["active", "archived", "suspended"],
  active: ["locked", "archived", "suspended"],
  locked: ["active", "archived", "suspended"],
  archived: ["active", "suspended"],
  // Archival must never implicitly lift a platform suspension. An
  // administrator first makes an explicit, independently validated restoration.
  suspended: ["draft", "active", "locked"],
};
const ownerTransitions: Readonly<Record<RoomStatus, readonly RoomStatus[]>> = {
  draft: ["active", "archived"],
  active: ["locked", "archived"],
  locked: ["active", "archived"],
  archived: ["active"],
  suspended: [],
};

export function canChangeRoomStatus(context: RoomPolicyContext, status: RoomStatus): RoomPermissionDecision {
  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (!has(roomStatuses, status)) {
    return deny("INVALID_TRANSITION");
  }

  const management = canManageRoom(context);
  if (!management.allowed) {
    return management;
  }

  const previousStatus = context.room!.status;
  if (status === previousStatus) {
    return allowed;
  }

  const transitions = administrator(context.actor) ? administratorTransitions : ownerTransitions;
  if (!transitions[previousStatus].includes(status)) {
    return deny("INVALID_TRANSITION");
  }

  if (status === "active" || status === "locked") {
    const owner = ownerAvailable(context);
    if (!owner.allowed) {
      return owner;
    }

    if (!unexpired(context)) {
      return deny("ROOM_EXPIRED");
    }

    if (context.room!.audience === "supervised") {
      return deny("PARTICIPATION_NOT_SUPPORTED");
    }
  }

  return allowed;
}

/** An active member may leave despite lost owner/block/room access. Existing
 * involuntary restrictions can never become a voluntary departure. */
export function canLeaveRoom(context: RoomPolicyContext): RoomPermissionDecision {
  const signedIn = authenticated(context.actor);
  if (!signedIn.allowed) {
    return signedIn;
  }

  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (isOwner(context)) {
    return deny("OWNER_MEMBERSHIP_REQUIRED");
  }

  return membership(context);
}

function validChange(change: MembershipChange): boolean {
  if (!change || typeof change !== "object" || Array.isArray(change)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(change))) {
    return false;
  }

  const keys = Reflect.ownKeys(change);
  if (!keys.length || keys.some(key => key !== "membershipRole" && key !== "membershipStatus")) {
    return false;
  }

  const validRole = change.membershipRole === undefined || has(roomMembershipRoles, change.membershipRole);
  const validStatus = change.membershipStatus === undefined
    || (change.membershipStatus !== ("left" as string) && has(roomMembershipStatuses, change.membershipStatus));
  const combinesRestrictionAndRole = change.membershipRole !== undefined
    && change.membershipStatus !== undefined && change.membershipStatus !== "active";
  return validRole && validStatus && !combinesRestrictionAndRole
    && (change.membershipRole !== undefined || change.membershipStatus !== undefined);
}

function validTarget(context: RoomPolicyContext, target: ChatRoomMember | null): RoomPermissionDecision {
  if (!target) {
    return allowed;
  }

  const validIdentity = target.roomId === context.room?.id && !!target.identityId;
  const validMembership = has(roomMembershipRoles, target.membershipRole)
    && has(roomMembershipStatuses, target.membershipStatus);
  const validVersions = canonicalCounter(target.membershipGeneration)
    && canonicalCounter(target.version) && canonicalCounter(target.restrictionRevision);
  if (!validIdentity || !validMembership || !validVersions) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  return target.identityId === context.room?.ownerIdentityId ? deny("OWNER_MEMBERSHIP_REQUIRED") : allowed;
}

/** A required bounded authoritative snapshot prevents an omitted legacy layer
 * from being interpreted as permission to restore a restricted membership. */
function restrictionSnapshot(
  target: ChatRoomMember | null,
  restrictions: readonly ChatRoomRestriction[],
): RoomPermissionDecision {
  if (!Array.isArray(restrictions) || restrictions.length > roomRestrictionAuthorities.length) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  const seen = new Set<RoomRestrictionAuthority>();
  for (const layer of restrictions) {
    if (!layer || !target || layer.roomId !== target.roomId || layer.identityId !== target.identityId
      || !has(roomRestrictionAuthorities, layer.authority) || !has(roomRestrictionStatuses, layer.restrictionStatus)
      || !has(roomRestrictionSources, layer.source) || !canonicalCounter(layer.version)
      || typeof layer.active !== "boolean" || seen.has(layer.authority)) {
      return deny("MEMBERSHIP_RESTRICTED");
    }

    const validProvenance = layer.source !== "canonical" || !!layer.imposedByIdentityId;
    const validClear = layer.active
      ? layer.clearedAt === null && layer.clearedByIdentityId === null
      : !!layer.clearedAt && !!layer.clearedByIdentityId;
    if (!validProvenance || !validClear) {
      return deny("MEMBERSHIP_RESTRICTED");
    }

    seen.add(layer.authority);
  }

  const active: readonly ChatRoomRestriction[] = restrictions.filter(layer => layer.active);
  const restricted = target !== null && has(roomRestrictionStatuses, target.membershipStatus);
  if (restricted !== (active.length > 0)) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  if (target && active.length) {
    const strongest = active.reduce((left, right) =>
      restrictionRank[left.restrictionStatus] >= restrictionRank[right.restrictionStatus] ? left : right);
    if (target.membershipStatus !== strongest.restrictionStatus) {
      return deny("MEMBERSHIP_RESTRICTED");
    }
  }

  return allowed;
}

function canManageTarget(
  context: RoomPolicyContext,
  target: ChatRoomMember | null,
  authority: RoomModerationAuthority,
): RoomPermissionDecision {
  if (authority === "room_member") {
    return deny("MODERATION_REQUIRED");
  }

  const ordinaryModerator = authority === "room_moderator";
  if (ordinaryModerator && (target?.identityId === context.actor?.identityId
    || target?.membershipRole === "moderator")) {
    return deny("MODERATION_REQUIRED");
  }

  return allowed;
}

function canManageLayers(
  authority: RoomModerationAuthority,
  restrictions: readonly ChatRoomRestriction[],
): RoomPermissionDecision {
  const higherLayer = restrictions.some(layer => layer.active
    && authorityRank[layer.authority] > authorityRank[authority]);
  return higherLayer ? deny("MODERATION_REQUIRED") : allowed;
}

/** Audit reporting uses this same canonical hierarchy. The historical source
 * actor's current account role has no bearing on a persisted layer's rank. */
export function highestRestrictionAuthority(
  restrictions: readonly ChatRoomRestriction[],
): RoomRestrictionAuthority | null {
  let highest: RoomRestrictionAuthority | null = null;
  for (const layer of restrictions) {
    if (layer.active && (highest === null || authorityRank[layer.authority] > authorityRank[highest])) {
      highest = layer.authority;
    }
  }

  return highest;
}

/** ACTIVE compatibility clears exactly one layer. Multiple independent layers
 * require the explicit one-layer clear operation; role changes never clear. */
export function canChangeMembership(
  context: RoomPolicyContext,
  target: ChatRoomMember | null,
  change: MembershipChange,
  restrictions: readonly ChatRoomRestriction[],
): RoomPermissionDecision {
  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (!validChange(change)) {
    return deny("INVALID_TRANSITION");
  }

  const targetDecision = validTarget(context, target);
  if (!targetDecision.allowed) {
    return targetDecision;
  }

  const snapshot = restrictionSnapshot(target, restrictions);
  if (!snapshot.allowed) {
    return snapshot;
  }

  const authority = resolveRoomModerationAuthority(context);
  if (!authority.allowed) {
    return authority;
  }

  const targetAuthority = canManageTarget(context, target, authority.authority);
  if (!targetAuthority.allowed) {
    return targetAuthority;
  }

  const layerAuthority = canManageLayers(authority.authority, restrictions);
  if (!layerAuthority.allowed) {
    return layerAuthority;
  }

  const activeLayers = restrictions.filter(layer => layer.active);
  if (activeLayers.length && change.membershipRole !== undefined) {
    return deny("MEMBERSHIP_RESTRICTED");
  }

  if (authority.authority === "room_moderator" && change.membershipRole === "moderator") {
    return deny("MODERATION_REQUIRED");
  }

  const requestedStatus = change.membershipStatus;
  const actorLayer = activeLayers.find(layer => layer.authority === authority.authority);
  if (actorLayer && requestedStatus && requestedStatus !== "active"
    && restrictionRank[requestedStatus] < restrictionRank[actorLayer.restrictionStatus]) {
    // Weakening a layer is a deliberate clear followed by a fresh imposition,
    // rather than an action inaccurately reported as strengthening a restriction.
    return deny("INVALID_TRANSITION");
  }

  if (change.membershipStatus === "active") {
    if (activeLayers.length > 1) {
      return deny("INVALID_TRANSITION");
    }

    return canInviteMember(context);
  }

  return target === null ? canInviteMember(context) : allowed;
}

export function canClearMembershipRestriction(
  context: RoomPolicyContext,
  target: ChatRoomMember,
  restrictions: readonly ChatRoomRestriction[],
  targetAuthority: RoomRestrictionAuthority,
): RoomPermissionDecision {
  const shape = roomShape(context);
  if (!shape.allowed) {
    return shape;
  }

  if (!has(roomRestrictionAuthorities, targetAuthority)) {
    return deny("INVALID_TRANSITION");
  }

  const targetDecision = validTarget(context, target);
  if (!targetDecision.allowed) {
    return targetDecision;
  }

  const snapshot = restrictionSnapshot(target, restrictions);
  if (!snapshot.allowed) {
    return snapshot;
  }

  const authority = resolveRoomModerationAuthority(context);
  if (!authority.allowed) {
    return authority;
  }

  const targetPermission = canManageTarget(context, target, authority.authority);
  if (!targetPermission.allowed) {
    return targetPermission;
  }

  const layerPermission = canManageLayers(authority.authority, restrictions);
  if (!layerPermission.allowed) {
    return layerPermission;
  }

  if (authorityRank[targetAuthority] > authorityRank[authority.authority]) {
    return deny("MODERATION_REQUIRED");
  }

  const active = restrictions.filter(layer => layer.active);
  if (!active.some(layer => layer.authority === targetAuthority)) {
    return deny("INVALID_TRANSITION");
  }

  // A nonfinal clear keeps the effective restriction. A final clear also needs
  // ordinary admission; the repository checks target eligibility and capacity.
  return active.length === 1 ? canInviteMember(context) : allowed;
}
