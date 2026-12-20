import "server-only";
import { getAuthDatabasePool } from "../auth";
import { getChatRoomService } from "./service";
import { createRoomModerationApi } from "./moderation-api";
import { createRoomModerationRepository } from "./moderation-repository";

export async function getRoomModerationService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return { actor, repository: createRoomModerationRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}
export function getRoomModerationApi() {
  return createRoomModerationApi({ getService: getRoomModerationService, trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin] });
}
