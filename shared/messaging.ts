import type { AccountRole } from "./account-roles";
import type { MessagingReceiptWitness } from "./messaging-receipts";

// Explicit browser DTOs. Protected messaging identities, eligibility records,
// cookies and guardian verification evidence never cross this boundary.
export type MessagingParticipant = Readonly<{
  userId: string | null;
  name: string;
  role: AccountRole | null;
  isCurrentUser: boolean;
}>;
export type MessagingCapabilities = Readonly<{
  canStart: boolean;
  mode: "adult" | "guardian" | "minor" | "reply-only" | "unavailable";
  linkedStudents: readonly Readonly<{ userId: string; name: string }>[];
  guardians: readonly Readonly<{ userId: string; name: string }>[];
  message: string | null;
}>;
export type MessagingConversationSummary = Readonly<{
  id: string;
  subject: string;
  conversationType: "direct" | "supervised";
  status: "active" | "closed" | "restricted";
  participants: readonly MessagingParticipant[];
  preview: Readonly<{ body: string; isOwn: boolean; createdAt: string; messageId?: string; sequence?: string }> | null;
  lastMessageAt: string | null;
  unreadCount: string;
  archived: boolean;
}>;
export type MessagingConversation = MessagingConversationSummary & Readonly<{
  canReply: boolean;
  lastReadSequence: string;
  readAccessGeneration: string;
}>;
export type MessagingDraftAccessResponse = Readonly<{ items: readonly Readonly<{ conversationId: string; canRead: boolean; readAccessGeneration: string | null }>[] }>;
export type MessagingConversationSummaryResponse = Readonly<{ conversation: MessagingConversation; matchesSearch: boolean; latestSequence: string }>;
export type MessagingMessage = Readonly<{
  id: string;
  conversationId: string;
  sequence: string;
  body: string;
  createdAt: string;
  sender: MessagingParticipant;
  clientMessageId?: string;
}>;
export type MessagingRecipient = Readonly<{ userId: string; name: string; role: "tutor" }>;
export type MessagingFolder = "all" | "unread" | "archived";
export type MessagingPage<Item> = Readonly<{ items: readonly Item[]; nextCursor: string | null; receiptProof?: MessagingReceiptWitness }>;
export type MessagingConversationsResponse = MessagingPage<MessagingConversationSummary> & Readonly<{ capabilities: MessagingCapabilities; previousCursor?: string | null }>;
export type MessagingRecipientsResponse = MessagingPage<MessagingRecipient> & Readonly<{ capabilities: MessagingCapabilities }>;
export type MessagingCreateInput = Readonly<{
  tutorUserId: string;
  studentUserId?: string;
  guardianUserId?: string;
  subject: string;
  initialMessage: string;
  clientMessageId: string;
}>;
export type MessagingCreateResponse = Readonly<{ conversation: MessagingConversation; message: MessagingMessage; idempotent: boolean }>;
export type MessagingSendResponse = Readonly<{ message: MessagingMessage; idempotent: boolean }>;
export type MessagingReadResponse = Readonly<{ lastReadSequence: string; unreadCount: string }>;
export type MessagingUnreadResponse = Readonly<{ unreadMessages: string; unreadConversations: string }>;
export type MessagingApiErrorCode = "AUTHENTICATION_REQUIRED" | "UNAVAILABLE" | "INVALID_INPUT" | "NOT_AVAILABLE" | "IDEMPOTENCY_CONFLICT" | "RATE_LIMITED" | "FORBIDDEN" | "PAYLOAD_TOO_LARGE";
export type MessagingApiErrorResponse = Readonly<{ error: Readonly<{ code: MessagingApiErrorCode; message: string }> }>;

export const messagingExpectedUserHeader = "X-Messaging-Expected-User";
export const messagingExpectedSessionHeader = "X-Messaging-Expected-Session";
