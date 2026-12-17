import type { TrustedMessagingActor } from "../messaging/actor";
import { matchesRoomManagementScope, roomManagementScope } from "./management-scope";

export function chatTutorScope(actor: TrustedMessagingActor, secret: string): string {
  return roomManagementScope(actor, secret, "chat-tutor-v1");
}

export const matchesChatTutorScope = matchesRoomManagementScope;
