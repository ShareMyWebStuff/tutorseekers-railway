import type { AccountRole } from "../../../shared/account-roles";
import type { ChatRoomPage, RoomVisibility } from "./types";

export const roomRequestStatuses = ["pending", "approved", "declined", "cancelled", "resolved"] as const;
export const roomInvitationStatuses = ["pending", "accepted", "declined", "revoked", "expired", "resolved"] as const;
export type RoomRequestStatus = typeof roomRequestStatuses[number];
export type RoomInvitationStatus = typeof roomInvitationStatuses[number];
export type InvitationRoom = Readonly<{ id: string; name: string; hostName: string; description: string | null; subject: string | null; educationLevel: string | null; visibility: RoomVisibility }>;
export type RoomRequestSummary = Readonly<{
  id: string; roomId: string; status: RoomRequestStatus; requestedAt: string; decidedAt: string | null;
  room: InvitationRoom | null; applicantName: string | null; accountType: AccountRole | null;
  cancelToken: string | null; approveToken: string | null; declineToken: string | null;
}>;
export type RoomInvitationSummary = Readonly<{
  id: string; roomId: string; status: RoomInvitationStatus; createdAt: string; expiresAt: string;
  room: InvitationRoom | null; recipientName: string | null; accountType: AccountRole | null;
  acceptToken: string | null; declineToken: string | null; revokeToken: string | null;
}>;
export type RoomRequestActions = Readonly<{ requestToken: string | null; pendingRequest: RoomRequestSummary | null; cooldownUntil: string | null }>;
export type InvitationRecipient = Readonly<{ displayName: string; accountType: AccountRole; inviteToken: string }>;
export type RoomWorkflowPage<Item> = ChatRoomPage<Item> & Readonly<{ pendingCount: number }>;
export type WorkflowMutationResult = Readonly<{ status: RoomRequestStatus | RoomInvitationStatus; idempotent: boolean; membership?: "joined" }>;
export type RoomWorkflowRateAction = "workflow-read" | "workflow-write" | "workflow-invite";
export const roomWorkflowActions = ["request", "cancel-request", "approve-request", "decline-request", "invite", "revoke-invitation", "accept-invitation", "decline-invitation"] as const;
export type RoomWorkflowAction = typeof roomWorkflowActions[number];
