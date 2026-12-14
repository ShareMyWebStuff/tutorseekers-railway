import type { AccountRole } from "../../../shared/account-roles";

export type AgeCategory = "unknown" | "under_18" | "adult";
export type TutorVerificationStatus = "unverified" | "pending" | "verified" | "rejected" | "suspended";
export type MessagingStatus = "pending" | "enabled" | "restricted" | "suspended";
export type ConversationType = "direct" | "supervised";
export type ConversationStatus = "active" | "closed" | "restricted";
export type ParticipantType = "member" | "supervising_guardian";
export type ParticipantStatus = "active" | "removed" | "restricted";
export type MessagingPermissionReason = "AUTHENTICATION_REQUIRED" | "ACCOUNT_RESTRICTED" | "MESSAGING_NOT_ENABLED" | "TUTOR_NOT_VERIFIED" | "AGE_NOT_CONFIRMED" | "GUARDIAN_REQUIRED" | "GUARDIAN_NOT_VERIFIED" | "NOT_A_PARTICIPANT" | "CONVERSATION_CLOSED" | "CONVERSATION_RESTRICTED" | "CONTACT_RESTRICTED";
export type PermissionDecision = Readonly<{ allowed: true }> | Readonly<{ allowed: false; reason: MessagingPermissionReason }>;
export type MessagingOperation = "access" | "send" | "read" | "updateRead" | "archive";
export type MessagingActorIdentity = Readonly<{ userId: string; sessionId: string }>;

export type ConversationRecord = Readonly<{
  id: string; subject: string; conversationType: ConversationType; status: ConversationStatus;
  createdAt: string; updatedAt: string; lastMessageAt: string | null;
  createdByIdentityId: string; createdByUserId: string | null; nextMessageSequence: string;
}>;
export type ParticipantRecord = Readonly<{
  identityId: string; userId: string | null; participantType: ParticipantType; status: ParticipantStatus;
  joinedAt: string; leftAt: string | null;
}>;
export type ConversationDetail = ConversationRecord & Readonly<{ participants: readonly ParticipantRecord[]; lastReadSequence: string; lastReadAt: string | null; archivedAt: string | null }>;
export type MessageRecord = Readonly<{
  id: string; conversationId: string; senderIdentityId: string; senderUserId: string | null;
  sequence: string; body: string; createdAt: string; clientMessageId: string | null;
}>;
export type ConversationCursor = Readonly<{ lastMessageAt: string; id: string }>;
export type Page<Item, Cursor> = Readonly<{ items: readonly Item[]; nextCursor: Cursor | null }>;
export type UnreadCounts = Readonly<{ unreadMessages: string; unreadConversations: string }>;
export type StartConversationInput = Readonly<{
  subject: string; tutorUserId: string; studentUserId?: string; guardianUserId?: string;
  initialMessage: string; clientMessageId?: string;
}>;

// These records are internal policy inputs loaded from PostgreSQL. They are
// deliberately separate from public DTOs and are never accepted from a browser.
export type MessagingPolicyMember = Readonly<{
  identityId: string; userId: string | null; role: AccountRole | null;
  ageCategory: AgeCategory | null; tutorVerificationStatus: TutorVerificationStatus | null;
  messagingStatus: MessagingStatus | null; activeBan: boolean;
  participantType: ParticipantType; status: ParticipantStatus; leftAt: string | null;
  joinedAt: string; lastReadSequence: string; lastReadAt: string | null; archivedAt: string | null;
}>;
export type GuardianRelationship = Readonly<{
  guardianIdentityId: string; studentIdentityId: string;
  status: "pending" | "verified" | "revoked" | "rejected"; verifiedAt: string | null; revokedAt: string | null;
}>;
export type BlockRelationship = Readonly<{ blockerIdentityId: string; blockedIdentityId: string }>;
export type MessagingPolicyContext = Readonly<{
  actorUserId: string; conversationType: ConversationType; createdByIdentityId: string;
  participants: readonly MessagingPolicyMember[]; relationships: readonly GuardianRelationship[]; blocks: readonly BlockRelationship[];
  conversation?: ConversationRecord;
}>;

export class MessagingError extends Error {
  constructor(readonly code: "AUTHENTICATION_REQUIRED" | "NOT_AUTHORIZED" | "INVALID_INPUT" | "IDEMPOTENCY_CONFLICT" | "UNAVAILABLE", readonly reason?: MessagingPermissionReason) {
    super("The messaging operation could not be completed.");
    this.name = "MessagingError";
  }
}
