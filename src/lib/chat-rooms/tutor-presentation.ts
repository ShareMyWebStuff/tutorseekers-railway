import { projectRoomConfiguration } from "./management-shared";
import type { TutorRoomAvailability, TutorRoomConfiguration, TutorSuspendedRoomSummary } from "./tutor-types";
import { ChatRoomError, type ChatRoom } from "./types";

export const tutorRoomAvailabilityLabels: Readonly<Record<TutorRoomAvailability | "suspended", string>> = {
  available: "Available",
  expired: "Unavailable — room expired",
  unsupported_audience: "Unavailable — this audience is not supported",
  draft: "Draft — not published",
  locked: "Read only — locked",
  archived: "Archived",
  suspended: "Suspended by TutorSeekers",
};

export function getTutorRoomAvailability(room: ChatRoom, now: number): TutorRoomAvailability | "suspended" {
  if (room.status === "suspended") {
    return "suspended";
  }
  if (room.audience === "supervised") {
    return "unsupported_audience";
  }
  if (room.expiresAt !== null && Date.parse(room.expiresAt) <= now) {
    return "expired";
  }
  return room.status === "active" ? "available" : room.status;
}

export function projectTutorRoomConfiguration(room: ChatRoom): TutorRoomConfiguration {
  if (room.ownershipType !== "tutor" || room.status === "suspended") {
    throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
  }
  return { ...projectRoomConfiguration(room), ownershipType: "tutor", status: room.status };
}

export function projectTutorSuspendedRoom(room: ChatRoom): TutorSuspendedRoomSummary {
  if (room.ownershipType !== "tutor" || room.status !== "suspended") {
    throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
  }
  return { kind: "suspended", id: room.id, name: room.name, status: "suspended", availability: "suspended" };
}
