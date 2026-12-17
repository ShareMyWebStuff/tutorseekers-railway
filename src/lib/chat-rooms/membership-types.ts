export type RoomMembershipAction = "join" | "leave";
export type RoomMembershipActions = Readonly<{
  joinToken: string | null; leaveToken: string | null; moderator: boolean; requiresInvitation: boolean; owner: boolean;
}>;
export type RoomDepartureAction = Readonly<{ leaveToken: string; moderator: boolean }>;
export type RoomMembershipActionResult = Readonly<{ membership: "joined" | "left"; idempotent: boolean; activeMembers?: number }>;
export type MemberActionFence = Readonly<{ status: "active" | "left"; generation: string; version: string }> | null;
