import type { RoomConfiguration, RoomManagementSort } from "./management-shared";
import type { ChatRoomPage, CreateRoomInput, RoomStatus, RoomVisibility } from "./types";

export { roomManagementSorts as tutorRoomSorts } from "./management-shared";
export type TutorRoomSort = RoomManagementSort;
export type TutorRoomAvailability = "available" | "expired" | "unsupported_audience" | "draft" | "locked" | "archived";
export type TutorRoomQuery = Readonly<{
  search?: string;
  status?: RoomStatus;
  visibility?: RoomVisibility;
  sort?: TutorRoomSort;
  cursor?: string;
  limit?: number;
}>;
export type TutorRoomConfiguration = Readonly<Omit<RoomConfiguration, "ownershipType" | "status"> & {
  ownershipType: "tutor";
  status: Exclude<RoomStatus, "suspended">;
}>;
export type TutorSuspendedRoomSummary = Readonly<{
  kind: "suspended";
  id: string;
  name: string;
  status: "suspended";
  availability: "suspended";
}>;
export type TutorManageableRoomSummary = Readonly<Omit<TutorRoomConfiguration, "rules" | "ownershipType"> & {
  kind: "manageable";
  availability: TutorRoomAvailability;
  activeMembers: number;
}>;
export type TutorRoomSummary = TutorManageableRoomSummary | TutorSuspendedRoomSummary;
export type TutorRoomMembershipSummary = Readonly<{
  activeMembers: number;
  maxMembers: number;
  remainingPlaces: number;
  moderators: number;
}>;
export type TutorRoomDetail = TutorRoomConfiguration & Readonly<{
  kind: "manageable";
  availability: TutorRoomAvailability;
  activeMembers: number;
  membershipSummary: TutorRoomMembershipSummary;
  availableTransitions: readonly RoomStatus[];
}>;
export type TutorRoomManagement = TutorRoomDetail | TutorSuspendedRoomSummary;
export type TutorRoomStatistics = Readonly<{
  totalRooms: number;
  activeRooms: number;
  draftRooms: number;
  archivedRooms: number;
  suspendedRooms: number;
  activeMemberships: number;
}>;
export type TutorDashboardIneligibilityReason = "AGE_NOT_CONFIRMED" | "TUTOR_NOT_VERIFIED" | "MESSAGING_NOT_ENABLED" | "ACCOUNT_RESTRICTED";
export type TutorDashboardEligibility = Readonly<{ kind: "eligible"; statistics: TutorRoomStatistics }>
  | Readonly<{ kind: "ineligible"; reason: TutorDashboardIneligibilityReason }>
  | Readonly<{ kind: "hidden" }>;
export type TutorRoomPage = ChatRoomPage<TutorRoomSummary>;
export type TutorCreateRoomInput = CreateRoomInput & Readonly<{ requestId: string }>;
export type TutorCreateRoomResult = Readonly<{ room: TutorRoomManagement; idempotent: boolean }>;
