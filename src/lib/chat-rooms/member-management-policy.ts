import type { ManagedMemberRestriction, MemberManagementAuthority } from "../../../shared/chat-room-member-management";
import { resolveRoomModerationAuthority } from "./permissions";
import { ChatRoomError, roomModerationAuthorities, roomRestrictionStatuses, type ChatRoomRestriction, type RoomPolicyContext, type RoomRestrictionStatus } from "./types";

/** Uses the sole canonical resolver. Administrative metadata oversight does not
 * grant participation; owner/moderator access still requires current reading. */
export function requireMemberManagementAuthority(context: RoomPolicyContext): MemberManagementAuthority {
  const decision = resolveRoomModerationAuthority(context);
  if (!decision.allowed || decision.authority === "room_member") throw new ChatRoomError("NOT_AUTHORIZED", "MODERATION_REQUIRED");
  return decision.authority;
}

/** Only current layers up to the existing actor authority are disclosed. The
 * existence of a higher layer never discloses its author, dates or authority. */
export function projectManagedMemberRestrictions(authority: MemberManagementAuthority, layers: readonly ChatRoomRestriction[]): Readonly<{
  effectiveRestrictionStatus: RoomRestrictionStatus | null;
  higherAuthorityRestriction: boolean;
  restrictions: readonly ManagedMemberRestriction[];
}> {
  const rank = roomModerationAuthorities.indexOf(authority), active = layers.filter(layer => layer.active);
  const effective = active.reduce<RoomRestrictionStatus | null>((status, layer) => status === null || roomRestrictionStatuses.indexOf(layer.restrictionStatus) > roomRestrictionStatuses.indexOf(status) ? layer.restrictionStatus : status, null);
  return {
    effectiveRestrictionStatus: effective,
    higherAuthorityRestriction: active.some(layer => roomModerationAuthorities.indexOf(layer.authority) > rank),
    restrictions: active.filter(layer => roomModerationAuthorities.indexOf(layer.authority) <= rank).map(layer => ({ authority: layer.authority, restrictionStatus: layer.restrictionStatus, imposedAt: layer.imposedAt })),
  };
}
