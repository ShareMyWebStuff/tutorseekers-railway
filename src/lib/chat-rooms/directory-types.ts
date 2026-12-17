import type { ChatRoomPage, RoomAudience, RoomOwnershipType, RoomPostingMode, RoomVisibility } from "./types";

export const directorySections = ["my-rooms", "community", "tutors"] as const;
export type DirectorySection = typeof directorySections[number];
export type DirectoryQuery = Readonly<{ tab?: DirectorySection; cursor?: string }>;
export type DirectoryAvailability = "available" | "joined" | "full" | "locked" | "approval_required" | "private";
export type DirectoryAccess = Readonly<{ eligible: boolean; canManageTutorRooms: boolean; canManagePlatformRooms: boolean }>;
/** Ordinary member information only. Protected identity and history state never
 * cross this boundary, including for owners or platform administrators. */
export type DirectoryRoomSummary = Readonly<{
  id: string; name: string; description: string | null; subject: string | null; educationLevel: string | null;
  ownershipType: RoomOwnershipType; hostName: string; visibility: RoomVisibility; status: "active" | "locked";
  activeMembers: number; maxMembers: number; joined: boolean; availability: DirectoryAvailability;
}>;
export type DirectoryRoomDetail = DirectoryRoomSummary & Readonly<{
  audience: RoomAudience; postingMode: RoomPostingMode; rules: string | null; expiresAt: string | null; canManage: boolean;
}>;
export type DirectoryRoomPage = ChatRoomPage<DirectoryRoomSummary>;
