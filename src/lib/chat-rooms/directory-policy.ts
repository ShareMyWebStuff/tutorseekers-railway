import { canAccessRoomDirectory, canDiscoverRoom, canReadRoomMessages } from "./permissions";
import type { RoomPermissionDecision, RoomPolicyContext } from "./types";

export { canAccessRoomDirectory };

/** Historical archived access stays in the domain; this initial directory is
 * limited to current active/locked rooms and never grants management access. */
export function canListMyRoom(context: RoomPolicyContext): RoomPermissionDecision {
  if (!context.room || !["active", "locked"].includes(context.room.status)) {
    return { allowed: false, reason: "ROOM_UNAVAILABLE" };
  }
  return canReadRoomMessages(context);
}

export function canViewMemberRoomDetails(context: RoomPolicyContext): RoomPermissionDecision {
  if (!context.room || !["active", "locked"].includes(context.room.status)) {
    return { allowed: false, reason: "ROOM_UNAVAILABLE" };
  }
  return canDiscoverRoom(context).allowed ? { allowed: true } : canListMyRoom(context);
}
