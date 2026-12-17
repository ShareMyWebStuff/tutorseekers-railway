import type { TrustedMessagingActor } from "../messaging/actor";
import { matchesRoomManagementScope, roomManagementScope } from "./management-scope";

/** A render/session fence, never an authentication token or source of role authority. */
export function chatAdministratorScope(actor: TrustedMessagingActor, secret: string): string {
  return roomManagementScope(actor, secret, "chat-administration-v1");
}

export function matchesChatAdministratorScope(expected: string, provided: unknown): boolean {
  return matchesRoomManagementScope(expected, provided);
}
