import type { RoomMembershipStatus, RoomModerationAuthority, RoomRestrictionAuthority, RoomRestrictionStatus, RoomStatus } from "../src/lib/chat-rooms/types";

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
}>;
export type ManagedMemberCounts = Readonly<{
  total: number; active: number; left: number; restricted: number; removed: number; banned: number;
}>;
export type MemberManagementRoom = Readonly<{
  id: string; name: string; status: RoomStatus; maxMembers: number; authority: MemberManagementAuthority;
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
