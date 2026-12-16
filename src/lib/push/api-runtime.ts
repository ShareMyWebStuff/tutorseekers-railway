import "server-only";
import { getAuth, getAuthDatabasePool } from "../auth";
import { createMessagingActorResolver } from "../messaging/actor";
import { createBrowserPushApi } from "./api";
import { getWebPushConfiguration } from "./config";
import { createPushRepository } from "./repository";

const resolveActor = createMessagingActorResolver((headers) => getAuth().api.getSession({ headers, query: { disableCookieCache: true } }));
export function getBrowserPushApi() {
  return createBrowserPushApi({
    async getService(headers) { return { actor: await resolveActor(headers), repository: createPushRepository(getAuthDatabasePool(), getWebPushConfiguration()) }; },
    trustedOrigins() { try { return [new URL(process.env.BETTER_AUTH_URL ?? "").origin]; } catch { return []; } },
  });
}
