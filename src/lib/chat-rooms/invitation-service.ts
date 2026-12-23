import "server-only";
import type { TrustedMessagingActor } from "../messaging/actor";
import { getAuthDatabasePool } from "../auth";
import { createRoomInvitationRepository } from "./invitation-repository";
import { createRoomInvitationApi } from "./invitation-api";
import { getChatRoomService } from "./service";

/** Current authentication only: each workflow read/mutation establishes its
 * own participant, recipient or manager authority inside the database. */
export async function getRoomInvitationService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return roomInvitationServiceForActor(actor);
}

// Directory rendering already has an authenticated actor for this request.
// The invitation repository still checks the live session in every transaction.
export function roomInvitationServiceForActor(actor: TrustedMessagingActor) {
  return { actor, repository: createRoomInvitationRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}

export function getRoomInvitationApi() {
  return createRoomInvitationApi({
    getService: getRoomInvitationService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}
