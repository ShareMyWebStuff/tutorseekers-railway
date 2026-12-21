import type { AdminRoomAvailability } from "./admin-types";
import { canCreateTutorRoom } from "./permissions";
import type { ChatRoomAccount, RoomPolicyContext } from "./types";

export const adminRoomAvailabilityLabels: Readonly<Record<AdminRoomAvailability, string>> = {
  available: "Available",
  expired: "Unavailable — room expired",
  owner_unavailable: "Unavailable — tutor eligibility required",
  unsupported_audience: "Unavailable — supervised groups are not supported",
  draft: "Unavailable — draft",
  locked: "Read only — locked",
  archived: "Unavailable — archived",
  suspended: "Unavailable — suspended",
};

export function isAdminRoomOwnerEligible(ownershipType: "platform" | "tutor", owner: ChatRoomAccount | null): boolean {
  return ownershipType === "platform" || canCreateTutorRoom(owner).allowed;
}

/** Stored status and effective availability are deliberately separate. */
export function getAdminRoomAvailability(context: Pick<RoomPolicyContext, "room" | "owner" | "now">): AdminRoomAvailability {
  const item = context.room;
  if (!item || item.audience === "supervised") {
    return "unsupported_audience";
  }
  if (item.expiresAt !== null && Date.parse(item.expiresAt) <= context.now) {
    return "expired";
  }
  if (item.ownershipType === "tutor" && (context.owner?.identityId !== item.ownerIdentityId || !isAdminRoomOwnerEligible(item.ownershipType, context.owner))) {
    return "owner_unavailable";
  }
  return item.status === "active" ? "available" : item.status;
}

export function presentAdminAuditEvent(eventType: string, previousStatus: string | null, status: string | null): string {
  if (eventType === "room_created") {
    if (status === "draft") return "Room created as draft";
    if (status === "active") return "Room created and published";
    return "Room created";
  }
  if (eventType === "room_status_changed") {
    if (status === "active") {
      return previousStatus === "draft" ? "Room published" : previousStatus === "locked" ? "Room unlocked" : "Room restored";
    }
    if (status === "locked") return "Room locked";
    if (status === "suspended") return "Room suspended";
    if (status === "archived") return "Room archived";
    if (status === "draft") return "Room restored as draft";
  }
  const labels: Readonly<Record<string, string>> = {
    platform_pin_review: "Reviewed eligible messages for platform pin management",
    message_pinned:"Message pinned", message_unpinned:"Message unpinned", pin_retired:"Pin retired through moderation",
    room_created: "Room created", room_updated: "Room settings updated",
    member_added: "Member added", member_status_changed: "Membership status changed",
    member_role_changed: "Membership role changed", restriction_imposed: "Membership restricted",
    restriction_strengthened: "Membership restriction updated", restriction_cleared: "Membership restriction cleared",
    membership_restored: "Membership restored", moderator_assigned: "Moderator assigned",
    moderator_removed: "Moderator removed", membership_removed: "Membership removed",
    voluntary_departure: "Member left room", membership_integrity_corrected: "Membership safeguarding corrected",
  };
  return labels[eventType] ?? "Administrative activity recorded";
}
