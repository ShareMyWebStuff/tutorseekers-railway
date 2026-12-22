import "server-only";
import { getAuthDatabasePool } from "../auth";
import { createRoomSearchRepository } from "./search-repository";
import { createRoomMessageApi } from "./message-api";
import { createRoomMessageRepository } from "./message-repository";
import { getChatRoomService } from "./service";

/** Authentication is current and uncached. Each DAL operation independently
 * establishes current reading/posting authority in the existing transaction. */
export async function getRoomMessageService(headers: Headers) {
  const { actor } = await getChatRoomService(headers);
  return { actor, searchBudget:()=>createRoomSearchRepository(getAuthDatabasePool()).rateLimit(actor), repository: createRoomMessageRepository(getAuthDatabasePool(), { secret: process.env.BETTER_AUTH_SECRET ?? "" }) };
}

export function getRoomMessageApi() {
  return createRoomMessageApi({
    getService: getRoomMessageService,
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}
