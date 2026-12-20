import type { ManagedMemberDetail, ManagedMemberReasonCode } from "./chat-room-member-management";
import type { RoomRestrictionAuthority } from "../src/lib/chat-rooms/types";

export const postingMuteDurations = ["5_minutes", "15_minutes", "1_hour", "8_hours", "24_hours", "7_days", "indefinite"] as const;
export type PostingMuteDuration = typeof postingMuteDurations[number];
export type PostingMuteStatus = Readonly<{ muted: boolean; expiresAt: string | null; serverNow: string }>;
export type PostingMuteAction = "mute" | "extend" | "revoke";
export type ManagedPostingMuteLayer = Readonly<{ authority: RoomRestrictionAuthority; imposedAt: string; expiresAt: string | null }>;
export type ManagedPostingMuteCapability = Readonly<{ action: PostingMuteAction; token: string; authority?: RoomRestrictionAuthority; expiresAt?: string | null }>;
export type ManagedPostingMuteReview = Readonly<{
  detail: ManagedMemberDetail;
  postingMute: PostingMuteStatus;
  layers: readonly ManagedPostingMuteLayer[];
  higherAuthorityMute: boolean;
  actions: readonly ManagedPostingMuteCapability[];
  reasonCodes: readonly ManagedMemberReasonCode[];
  durations: readonly PostingMuteDuration[];
}>;
export type ManagedPostingMuteInput = Readonly<{
  token: string; clientActionId: string; reasonCode: ManagedMemberReasonCode; notes?: string; confirmed: true; duration?: PostingMuteDuration;
}>;
export type ManagedPostingMuteResult = Readonly<{
  review: ManagedPostingMuteReview; detail: ManagedMemberDetail; idempotent: boolean; outcome: "muted" | "extended" | "revoked";
}>;
