import type { AccountRole } from "../../../shared/account-roles";
import type { PostingMuteStatus } from "../../../shared/chat-room-posting-mutes";
import type { AgeCategory, MessagingStatus, TutorVerificationStatus } from "../messaging/types";

export const roomOwnershipTypes = ["platform", "tutor"] as const;
export const roomVisibilities = ["public", "approval_required", "private"] as const;
export const roomAudiences = ["adults", "verified_tutors", "adult_students", "adult_guardians", "supervised"] as const;
export const roomStatuses = ["draft", "active", "locked", "archived", "suspended"] as const;
export const roomPostingModes = ["all_members", "moderators_only", "owner_only"] as const;
export const roomMembershipRoles = ["member", "moderator"] as const;
export const roomMembershipStatuses = ["active", "left", "removed", "restricted", "banned"] as const;
export const roomModerationAuthorities = ["room_member", "room_moderator", "room_owner", "platform_admin"] as const;
export const roomRestrictionAuthorities = ["room_moderator", "room_owner", "platform_admin"] as const;
export const roomRestrictionStatuses = ["removed", "restricted", "banned"] as const;
export const roomRestrictionSources = ["canonical", "legacy_unknown", "draft_integrity"] as const;

export type RoomOwnershipType = typeof roomOwnershipTypes[number];
export type RoomVisibility = typeof roomVisibilities[number];
export type RoomAudience = typeof roomAudiences[number];
export type RoomStatus = typeof roomStatuses[number];
export type RoomPostingMode = typeof roomPostingModes[number];
export type RoomMembershipRole = typeof roomMembershipRoles[number];
export type RoomMembershipStatus = typeof roomMembershipStatuses[number];
export type RoomModerationAuthority = typeof roomModerationAuthorities[number];
export type RoomRestrictionAuthority = typeof roomRestrictionAuthorities[number];
export type RoomRestrictionStatus = typeof roomRestrictionStatuses[number];
export type RoomRestrictionSource = typeof roomRestrictionSources[number];

export type ChatRoom = Readonly<{
  id: string; ownershipType: RoomOwnershipType; ownerIdentityId: string | null; createdByIdentityId: string;
  name: string; description: string | null; subject: string | null; educationLevel: string | null;
  visibility: RoomVisibility; audience: RoomAudience; status: RoomStatus; postingMode: RoomPostingMode;
  maxMembers: number; rules: string | null; nextMessageSequence: string; version: string;
  createdAt: string; updatedAt: string; archivedAt: string | null; expiresAt: string | null;
}>;

/** Read positions are private to the membership owner; never expose this row in
 * a public participant list. Decimal strings preserve PostgreSQL bigint values. */
export type ChatRoomMember = Readonly<{
  roomId: string; identityId: string; membershipRole: RoomMembershipRole; membershipStatus: RoomMembershipStatus;
  joinedAt: string; leftAt: string | null; membershipGeneration: string; version: string; restrictionRevision: string;
  historyStartSequence: string; lastReadSequence: string; lastReadAt: string | null; createdAt: string; updatedAt: string;
}>;

export type ChatRoomMessage = Readonly<{
  id: string; roomId: string; senderIdentityId: string; senderMembershipGeneration: string;
  messageSequence: string; editRevision?:number|null; body: string; clientMessageId: string | null; createdAt: string; removed?: boolean; moderationRevision?: string; replyToMessageId?:string|null;
}>;
/** One durable row per authority layer. Cleared rows remain to preserve their
 * protected provenance and version; a later imposition increments that version. */
export type ChatRoomRestriction = Readonly<{
  roomId: string;
  identityId: string;
  authority: RoomRestrictionAuthority;
  restrictionStatus: RoomRestrictionStatus;
  imposedByIdentityId: string | null;
  imposedAt: string;
  source: RoomRestrictionSource;
  active: boolean;
  clearedByIdentityId: string | null;
  clearedAt: string | null;
  version: string;
  createdAt: string;
  updatedAt: string;
}>;
export const roomAuditEventTypes = ["room_created", "room_updated", "room_status_changed", "member_added", "member_status_changed", "member_role_changed",
  "restriction_imposed", "restriction_strengthened", "restriction_cleared", "membership_restored", "moderator_assigned", "moderator_removed", "membership_removed", "voluntary_departure", "membership_integrity_corrected",
  "membership_requested", "membership_request_cancelled", "membership_request_approved", "membership_request_declined", "invitation_created", "invitation_accepted", "invitation_declined", "invitation_revoked", "invitation_expired", "membership_workflow_resolved", "membership_workflow_invalidated", "posting_mute_applied", "posting_mute_extended", "posting_mute_revoked","message_pinned","message_unpinned","pin_retired","platform_pin_review"] as const;
export type RoomAuditEventType = typeof roomAuditEventTypes[number];
export type ChatRoomAuditEvent = Readonly<{
  id: string; roomId: string; actorIdentityId: string | null; eventType: RoomAuditEventType; targetIdentityId: string | null;
  metadata: Readonly<{
    previousStatus?: RoomStatus | RoomMembershipStatus;
    status?: RoomStatus | RoomMembershipStatus;
    previousRole?: RoomMembershipRole;
    role?: RoomMembershipRole;
    authority?: RoomRestrictionAuthority;
    previousAuthority?: RoomRestrictionAuthority;
    newAuthority?: RoomRestrictionAuthority;
    restrictionStatus?: RoomRestrictionStatus;
    previousRestrictionStatus?: RoomRestrictionStatus;
    source?: RoomRestrictionSource;
  }>;
  createdAt: string;
}>;

/** Only the authenticated server loader may construct current policy inputs.
 * None of these account/profile fields are accepted by mutation validation. */
export type ChatRoomAccount = Readonly<{
  identityId: string | null; userId: string | null; role: AccountRole | null;
  ageCategory: AgeCategory | null; tutorVerificationStatus: TutorVerificationStatus | null;
  messagingStatus: MessagingStatus | null; activeBan: boolean;
}>;

export type RoomPolicyContext = Readonly<{
  actor: ChatRoomAccount | null; room: ChatRoom | null; owner: ChatRoomAccount | null;
  /** Only the requesting actor's bilateral block with the tutor owner. Blocks
   * involving other members are filtered from content/projections in SQL. */
  membership: ChatRoomMember | null; now: number; blockConflict: boolean; expectedGeneration?: string;
  /** Current database posting-only state; ordinary read decisions ignore it. */
  postingMute?: PostingMuteStatus;
}>;

export type RoomDenialReason = "AUTHENTICATION_REQUIRED" | "ACCOUNT_RESTRICTED" | "AGE_NOT_CONFIRMED" |
  "MESSAGING_NOT_ENABLED" | "TUTOR_NOT_VERIFIED" | "ADMINISTRATION_REQUIRED" | "PARTICIPATION_NOT_SUPPORTED" |
  "ROOM_UNAVAILABLE" | "OWNER_UNAVAILABLE" | "AUDIENCE_RESTRICTED" | "BLOCK_CONFLICT" |
  "MEMBERSHIP_REQUIRED" | "MEMBERSHIP_RESTRICTED" | "STALE_MEMBERSHIP" | "MEMBERSHIP_APPROVAL_REQUIRED" |
  "INVITATION_REQUIRED" | "ROOM_NOT_ACTIVE" | "ROOM_EXPIRED" | "MODERATION_REQUIRED" |
  "MANAGEMENT_REQUIRED" | "POSTING_RESTRICTED" | "INVALID_TRANSITION" | "OWNER_MEMBERSHIP_REQUIRED";
export type RoomPermissionDecision = Readonly<{ allowed: true }> | Readonly<{ allowed: false; reason: RoomDenialReason }>;
export type RoomAuthorityDecision = Readonly<{ allowed: true; authority: RoomModerationAuthority }> |
  Readonly<{ allowed: false; reason: RoomDenialReason }>;

export type CreateRoomInput = Readonly<{
  name: string; description?: string | null; rules?: string | null; subject?: string | null; educationLevel?: string | null;
  visibility?: RoomVisibility; audience?: RoomAudience; status?: "draft" | "active"; postingMode?: RoomPostingMode;
  maxMembers?: number; expiresAt?: string | null;
}>;
export type ValidatedCreateRoom = Readonly<{
  name: string; description: string | null; rules: string | null; subject: string | null; educationLevel: string | null;
  visibility: RoomVisibility; audience: RoomAudience; status: "draft" | "active"; postingMode: RoomPostingMode;
  maxMembers: number; expiresAt: string | null;
}>;
export type RoomPatch = Readonly<Partial<Pick<ValidatedCreateRoom, "name" | "description" | "rules" | "subject" | "educationLevel" | "visibility" | "audience" | "postingMode" | "maxMembers" | "expiresAt">>>;
/** Voluntary departure has a dedicated operation; generic management cannot
 * assign LEFT, even to the authenticated actor. */
export type MembershipChange = Readonly<{
  membershipRole?: RoomMembershipRole;
  membershipStatus?: Exclude<RoomMembershipStatus, "left">;
}>;
export type ChatRoomPage<Item> = Readonly<{ items: readonly Item[]; nextCursor: string | null }>;

export type ChatRoomErrorCode = "AUTHENTICATION_REQUIRED" | "NOT_AUTHORIZED" | "INVALID_INPUT" | "UNAVAILABLE" |
  "CONFLICT" | "CAPACITY_EXCEEDED" | "IDEMPOTENCY_CONFLICT" | "REPLY_TARGET_UNAVAILABLE" | "REPLIES_DISABLED" | "MENTION_UNAVAILABLE" | "MENTION_LIMIT";
export class ChatRoomError extends Error {
  constructor(readonly code: ChatRoomErrorCode, readonly reason?: RoomDenialReason) {
    super("The chat room operation could not be completed.");
    this.name = "ChatRoomError";
  }
}
