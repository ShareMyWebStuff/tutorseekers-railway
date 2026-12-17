import "server-only";
import { getAuthDatabasePool } from "../auth";
import { getChatRoomService } from "./service";
import { createRoomMembershipRepository } from "./membership-repository";
import { createRoomMembershipApi } from "./membership-api";

/** Ordinary participant eligibility belongs to join, not this bootstrap:
 * canonical self-departure can remain available after content access is lost. */
export async function getRoomMembershipService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return { actor, repository: createRoomMembershipRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}

export function getRoomMembershipApi() {
  return createRoomMembershipApi({
    getService: getRoomMembershipService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}
