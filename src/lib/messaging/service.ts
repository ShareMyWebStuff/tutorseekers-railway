import "server-only";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "./actor";
import { createMessagingRepository } from "./repository";

// Future routes establish authority here using the existing Better Auth client;
// they must never deserialize an actor/user ID from a request body as authority.
const resolveActor = createMessagingActorResolver((headers) => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));

export async function getMessagingService(headers: Headers) {
  return { actor: await resolveActor(headers), repository: createMessagingRepository(getAuthDatabasePool()) };
}
