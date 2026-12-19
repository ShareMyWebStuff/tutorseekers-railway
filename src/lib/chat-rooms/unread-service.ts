import "server-only";
import { getAuthDatabasePool } from "../auth";
import { getChatRoomService } from "./service";
import { createRoomUnreadApi } from "./unread-api";
import { createRoomUnreadRepository } from "./unread-repository";

export async function getRoomUnreadService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return { actor, repository: createRoomUnreadRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}
export function getRoomUnreadApi() {
  return createRoomUnreadApi({ getService: getRoomUnreadService, trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin] });
}
