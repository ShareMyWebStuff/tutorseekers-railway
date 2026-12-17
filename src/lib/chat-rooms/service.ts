import "server-only";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "../messaging/actor";
import { createChatRoomRepository } from "./repository";

const resolveActor = createMessagingActorResolver(headers => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));

/** Future chat routes establish authority here; the foundation exposes no
 * public action, HTTP endpoint, browser module or realtime subscription. */
export async function getChatRoomService(headers: Headers) {
  const actor = await resolveActor(headers);
  return { actor, repository: createChatRoomRepository(getAuthDatabasePool()) };
}
