import "server-only";
import { getAuthDatabasePool } from "../auth";
import { createRoomNotificationPreferenceApi } from "./notification-api";
import { createRoomNotificationPreferenceRepository } from "./notification-repository";
import { getChatRoomService } from "./service";

export async function getRoomNotificationPreferenceService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return { actor, repository: createRoomNotificationPreferenceRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}
export function getRoomNotificationPreferenceApi() {
  return createRoomNotificationPreferenceApi({
    getService: getRoomNotificationPreferenceService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}
