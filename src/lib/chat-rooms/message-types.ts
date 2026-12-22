import type { RoomDepartureAction } from "./membership-types";
import type { PostingMuteStatus } from "../../../shared/chat-room-posting-mutes";
import type { RoomAudience, RoomPostingMode, RoomVisibility } from "./types";
import type { RoomReplyQuote } from "../../../shared/chat-room-replies";

export type RoomChatMessage = import("../../../shared/chat-room-edits").EditRights & Readonly<{ attachments?:readonly import("../../../shared/chat-attachments").AttachmentCard[]; mentions?:readonly import("../../../shared/chat-room-mentions").MentionView[]; id: string; body: string; createdAt: string; displayName: string; isOwnMessage: boolean; removed?: boolean; moderationRevision?: string;replyTo?:RoomReplyQuote }>;
export type RoomChatRoom = Readonly<{
  id: string; name: string; description: string | null; subject: string | null; educationLevel: string | null;
  rules: string | null; visibility: RoomVisibility; audience: RoomAudience; status: "active" | "locked" | "archived";
  postingMode: RoomPostingMode; expiresAt: string | null; activeMembers: number; maxMembers: number;
  canSend: boolean; readOnlyMessage: string | null; canLeave: boolean; canManage: boolean; canModerateMessages?: boolean; canManageMembers?: boolean;
  pinsEnabled?:boolean;
  bookmarksEnabled?:boolean;
  attachmentLimits?:import("../../../shared/chat-attachments").AttachmentLimits;
  reactionLimit?:number;
  postingMute?: PostingMuteStatus; repliesEnabled?:boolean; mentionsEnabled?:boolean; mentionRecipientLimit?:number;
}>;
export type RoomMessagePage = Readonly<{
  direction: "initial" | "older" | "newer"; items: readonly RoomChatMessage[];
  olderCursor: string | null; newerCursor: string | null; hasMoreNewer: boolean;
  rangeBeforeCursor: string | null; rangeAfterCursor: string | null;
  visibilityKey: string; room: RoomChatRoom;
}>;
export type RoomChatBootstrap = Readonly<{ room: RoomChatRoom; context: string; page: RoomMessagePage; departure: RoomDepartureAction | null }>;
export type RoomChatShell = Readonly<{ context: string; departure: RoomDepartureAction | null }>;
export type RoomMessageSendResult = Readonly<{ message: RoomChatMessage; idempotent: boolean }>;
export type RoomMessageVisibility = Readonly<{ allowedIds: readonly string[]; updatedMessages?: readonly RoomChatMessage[]; visibilityKey: string; room: RoomChatRoom;replyTarget?:RoomReplyQuote }>;
export type RoomMessageRateAction = "message-read" | "message-send" | "mention-search" | "reaction-write" | "reaction-read" | "bookmark-write" | "bookmark-read" | "edit-write" | "edit-history";
export type RoomMessageReadInput = Readonly<{ roomId: string; context: string; before?: string; after?: string; limit?: number }>;
export type RoomMessageReconcileInput = RoomMessageReadInput & Readonly<{ ids: readonly string[]; visibilityKey?: string;replyTargetId?:string }>;
export type RoomMessageReconciliation = Readonly<{ page: RoomMessagePage; allowedIds: readonly string[]; updatedMessages?: readonly RoomChatMessage[]; reset: boolean;replyTarget?:RoomReplyQuote }>;
