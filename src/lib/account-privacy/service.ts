import "server-only";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "../messaging/actor";
import { createAccountPrivacyApi } from "./api";
import { createAccountPrivacyRepository } from "./repository";

const resolveActor = createMessagingActorResolver((headers) => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));
export function getAccountPrivacyApi() {
  return createAccountPrivacyApi({
    async getService(headers) { return { actor: await resolveActor(headers), repository: createAccountPrivacyRepository(getAuthDatabasePool()) }; },
    trustedOrigins: () => [new URL(process.env.BETTER_AUTH_URL ?? "").origin],
  });
}
