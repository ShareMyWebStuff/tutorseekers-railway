import type { ChatRoom, ChatRoomPage, CreateRoomInput, RoomAudience, RoomOwnershipType, RoomStatus, RoomVisibility } from "./types";
import type { RoomManagementSort } from "./management-shared";

export { roomManagementSorts as adminRoomSorts } from "./management-shared";
export const adminRoomAvailabilities = ["available", "expired", "owner_unavailable", "unsupported_audience", "draft", "locked", "archived", "suspended"] as const;
export type AdminRoomSort = RoomManagementSort;
export type AdminRoomAvailability = typeof adminRoomAvailabilities[number];
export type AdminRoomQuery = Readonly<{
  search?: string;
  ownership?: RoomOwnershipType;
  status?: RoomStatus;
  visibility?: RoomVisibility;
  audience?: RoomAudience;
  availability?: AdminRoomAvailability;
  sort?: AdminRoomSort;
  cursor?: string;
  limit?: number;
}>;
/** Management DTOs never contain message sequences, bodies, read positions,
 * credentials, account email addresses or participant identity lists. */
export type AdminRoomConfiguration = Readonly<Omit<ChatRoom, "nextMessageSequence" | "ownerIdentityId" | "createdByIdentityId">>;
export type AdminRoomMembershipSummary = Readonly<{ activeMembers: number; moderators: number; restrictedMembers: number; maxMembers: number }>;
export type AdminRoomSummary = AdminRoomConfiguration & Readonly<{
  ownerDisplayName: string | null;
  ownerEligible: boolean;
  availability: AdminRoomAvailability;
  activeMembers: number;
}>;
export type AdminRoomDetail = AdminRoomSummary & Readonly<{
  creatorDisplayName: string;
  membershipSummary: AdminRoomMembershipSummary;
  availableTransitions: readonly RoomStatus[];
}>;
export type AdminRoomStatistics = Readonly<{
  totalRooms: number; activeRooms: number; platformRooms: number; tutorRooms: number; suspendedRooms: number; draftRooms: number;
}>;
export type AdminAuditEvent = Readonly<{
  id: string;
  roomId: string;
  actorDisplayName: string;
  eventType: string;
  description: string;
  previousStatus: string | null;
  status: string | null;
  createdAt: string;
}>;
export type AdminRoomPage = ChatRoomPage<AdminRoomSummary>;
export type AdminCreateRoomInput = CreateRoomInput & Readonly<{ requestId: string }>;
export type AdminCreateRoomResult = Readonly<{ room: AdminRoomConfiguration; idempotent: boolean }>;
