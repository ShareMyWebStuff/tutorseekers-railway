import type { DirectoryAvailability, DirectoryRoomSummary } from "./directory-types";

export function getDirectoryRoomAvailability(room: Pick<DirectoryRoomSummary, "status" | "joined" | "activeMembers" | "maxMembers" | "visibility">): DirectoryAvailability {
  if (room.status === "locked") return "locked";
  if (room.joined) return "joined";
  if (room.activeMembers >= room.maxMembers) return "full";
  if (room.visibility === "private") return "private";
  if (room.visibility === "approval_required") return "approval_required";
  return "available";
}

/** Explicit projection also protects against accidental future SQL additions. */
export function projectDirectoryRoomSummary(room: Omit<DirectoryRoomSummary, "availability">): DirectoryRoomSummary {
  return {
    id: room.id, name: room.name, description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    ownershipType: room.ownershipType, hostName: room.hostName, visibility: room.visibility, status: room.status,
    activeMembers: room.activeMembers, maxMembers: room.maxMembers, joined: room.joined, availability: getDirectoryRoomAvailability(room),
  };
}
