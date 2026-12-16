import "server-only";
import { loadEmailWebConfig } from "../../../shared/server/email-config";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "../messaging/actor";
import { createEmailPreferenceApi } from "./api";
import { createEmailPreferenceRepository } from "./repository";

const resolveActor = createMessagingActorResolver((headers) => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));
export function getEmailPreferenceApi() {
  return createEmailPreferenceApi({
    async getService(headers) { return { actor: await resolveActor(headers), repository: createEmailPreferenceRepository(getAuthDatabasePool(), loadEmailWebConfig()) }; },
    trustedOrigins() { try { return [new URL(process.env.BETTER_AUTH_URL ?? "").origin]; } catch { return []; } },
  });
}
