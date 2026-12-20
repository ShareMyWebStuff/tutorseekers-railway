import type { RoomMembershipStatus, RoomModerationAuthority, RoomRestrictionAuthority, RoomRestrictionStatus, RoomStatus } from "../src/lib/chat-rooms/types";
import type { PostingMuteStatus } from "./chat-room-posting-mutes";

/** Read-only projections. Protected identity IDs and private membership state
 * never form part of this transport contract. Owner is a derived presentation
 * role, not a new stored membership role. */
export type ManagedMemberRole = "owner" | "moderator" | "member";
export type MemberManagementSort = "name_asc" | "name_desc" | "newest" | "oldest";
export type MemberManagementAuthority = Exclude<RoomModerationAuthority, "room_member">;
export type ManagedMemberQuery = Readonly<{
  roomId: string;
  search?: string;
  status?: RoomMembershipStatus;
  role?: ManagedMemberRole;
  sort?: MemberManagementSort;
  limit?: number;
  cursor?: string;
}>;
export type ManagedMemberSummary = Readonly<{
  memberRef: string;
  displayName: string;
  roomRole: ManagedMemberRole;
  membershipStatus: RoomMembershipStatus;
  joinedAt: string;
  postingMute?: PostingMuteStatus;
}>;
export type ManagedMemberCounts = Readonly<{
  total: number; active: number; left: number; restricted: number; removed: number; banned: number;
}>;
export type MemberManagementRoom = Readonly<{
  id: string; name: string; status: RoomStatus; maxMembers: number; authority: MemberManagementAuthority; postingMutesEnabled?: boolean;
}>;
export type ManagedMemberPage = Readonly<{
  room: MemberManagementRoom;
  summary: ManagedMemberCounts;
  items: readonly ManagedMemberSummary[];
  nextCursor: string | null;
}>;
export type ManagedMemberRestriction = Readonly<{
  authority: RoomRestrictionAuthority;
  restrictionStatus: RoomRestrictionStatus;
  imposedAt: string;
}>;
export type ManagedMemberDetail = ManagedMemberSummary & Readonly<{
  leftAt: string | null;
  effectiveRestrictionStatus: RoomRestrictionStatus | null;
  higherAuthorityRestriction: boolean;
  restrictions: readonly ManagedMemberRestriction[];
}>;

export const managedMemberReasonCodes = ["harassment", "abusive_behaviour", "inappropriate_content", "spam", "disruptive_behaviour", "repeated_rule_violations", "safeguarding_concern", "administrative_correction", "other"] as const;
export type ManagedMemberReasonCode = typeof managedMemberReasonCodes[number];
export type ManagedMemberAction = "remove" | "restrict" | "ban" | "clear" | "reinstate";
export type ManagedMemberActionCapability = Readonly<{
  action: ManagedMemberAction;
  token: string;
  restrictionAuthority?: RoomRestrictionAuthority;
  restrictionStatus?: RoomRestrictionStatus;
  restoresMembership: boolean;
  remainingRestrictions: boolean;
}>;
/** Separate deliberate action discovery keeps the existing read-only detail
 * projection unchanged. No protected reason or note is returned by a GET. */
export type ManagedMemberActionReview = Readonly<{
  detail: ManagedMemberDetail;
  actions: readonly ManagedMemberActionCapability[];
  reasonCodes: readonly ManagedMemberReasonCode[];
}>;
export type ManagedMemberActionInput = Readonly<{
  token: string;
  clientActionId: string;
  reasonCode: ManagedMemberReasonCode;
  notes?: string;
  confirmed: true;
}>;
export type ManagedMemberActionResult = Readonly<{
  detail: ManagedMemberDetail | null;
  review: ManagedMemberActionReview | null;
  idempotent: boolean;
  outcome: "removed" | "restricted" | "banned" | "cleared" | "reinstated";
  remainingRestrictions: boolean;
}>;
