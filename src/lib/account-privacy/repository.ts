import type { Pool, PoolClient } from "pg";
import type { AccountPrivacy, AccountPrivacyUpdate } from "../../../shared/account-privacy";
import { isAccountPrivacyUpdate, isAccountPrivacyVersion } from "../../../shared/account-privacy";
import { presencePublisherEligibilitySql } from "../../../shared/server/presence-eligibility";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { assertMessagingSession } from "../messaging/transactions";
import { MessagingError, type MessagingActorIdentity } from "../messaging/types";

export type AccountPrivacyErrorCode = "AUTHENTICATION_REQUIRED" | "FORBIDDEN" | "PREFERENCE_CONFLICT" | "RATE_LIMITED" | "INVALID_INPUT" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE";
export class AccountPrivacyError extends Error {
  constructor(readonly status: number, readonly code: AccountPrivacyErrorCode, readonly retryAfter?: number) { super("Account privacy request failed."); }
}
type State = { eligible: boolean; savedShare: boolean; version: string };
const publicState = (state: State): AccountPrivacy => Object.freeze({ eligible: state.eligible, shareOnlinePresence: state.eligible && state.savedShare, version: state.version });
export type AccountPrivacyRateAction = "privacy-read" | "privacy-write";
export const accountPrivacyRateLimits: Readonly<Record<AccountPrivacyRateAction, number>> = Object.freeze({ "privacy-read": 120, "privacy-write": 30 });

export function createAccountPrivacyRepository(pool: Pick<Pool, "connect">) {
  async function transaction<T>(actor: TrustedMessagingActor, writing: boolean, operation: (client: PoolClient, identity: MessagingActorIdentity) => Promise<T>): Promise<T> {
    const identity = getMessagingActorIdentity(actor);
    for (let attempt = 0; ; attempt++) {
      let client: PoolClient;
      try { client = await pool.connect(); } catch { throw new AccountPrivacyError(503, "UNAVAILABLE"); }
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await client.query("SET LOCAL statement_timeout='5000ms'");
        await client.query("SET LOCAL lock_timeout='2000ms'");
        await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
        const account = await client.query(`SELECT id FROM "user" WHERE id=$1 FOR ${writing ? "UPDATE" : "SHARE"}`, [identity.userId]);
        if (account.rowCount !== 1) throw new AccountPrivacyError(401, "AUTHENTICATION_REQUIRED");
        await assertMessagingSession(client, identity);
        const result = await operation(client, identity);
        await assertMessagingSession(client, identity);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if ((code === "40P01" || code === "40001") && attempt < 2) continue;
        if (error instanceof AccountPrivacyError) throw error;
        if (error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED") throw new AccountPrivacyError(401, "AUTHENTICATION_REQUIRED");
        throw new AccountPrivacyError(503, "UNAVAILABLE");
      } finally { client.release(); }
    }
  }
  const load = async (client: PoolClient, userId: string): Promise<State> => {
    const result = await client.query<State>(`SELECT COALESCE(${presencePublisherEligibilitySql()},false) AS eligible,
      COALESCE(preference."shareOnlinePresence",false) AS "savedShare",COALESCE(preference.version,0)::text AS version
      FROM "user" account LEFT JOIN messaging_profile profile ON profile."userId"=account.id
      LEFT JOIN account_presence_preference preference ON preference."userId"=account.id WHERE account.id=$1`, [userId]);
    const state = result.rows[0];
    if (!state || typeof state.eligible !== "boolean" || typeof state.savedShare !== "boolean" || !isAccountPrivacyVersion(state.version)) throw new AccountPrivacyError(503, "UNAVAILABLE");
    return state;
  };
  return {
    get: (actor: TrustedMessagingActor): Promise<AccountPrivacy> => transaction(actor, false, async (client, identity) => publicState(await load(client, identity.userId))),
    update(actor: TrustedMessagingActor, input: AccountPrivacyUpdate): Promise<AccountPrivacy> {
      if (!isAccountPrivacyUpdate(input)) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return transaction(actor, true, async (client, identity) => {
        // Match existing user-before-profile permission writer lock order.
        await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1 FOR SHARE', [identity.userId]);
        const state = await load(client, identity.userId);
        if (state.version !== input.version) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
        if (input.shareOnlinePresence && !state.eligible) throw new AccountPrivacyError(403, "FORBIDDEN");
        if (state.savedShare === input.shareOnlinePresence) return publicState(state);
        const saved = await client.query<{ savedShare: boolean; version: string }>(`INSERT INTO account_presence_preference ("userId","shareOnlinePresence") VALUES ($1,$2)
          ON CONFLICT ("userId") DO UPDATE SET "shareOnlinePresence"=EXCLUDED."shareOnlinePresence"
          WHERE account_presence_preference.version=$3::bigint RETURNING "shareOnlinePresence" AS "savedShare",version::text`, [identity.userId, input.shareOnlinePresence, input.version]);
        if (!saved.rows[0]) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
        return publicState({ ...state, ...saved.rows[0] });
      });
    },
    rateLimit(actor: TrustedMessagingActor, action: AccountPrivacyRateAction, limit = accountPrivacyRateLimits[action]) {
      if (!Object.hasOwn(accountPrivacyRateLimits, action) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return transaction(actor, false, async (client, identity) => {
        const result = await client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
          INSERT INTO messaging_api_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
          ON CONFLICT ("userId",action) DO UPDATE SET
            "windowExpiresAt"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE messaging_api_rate_limit."windowExpiresAt" END,
            "requestCount"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(messaging_api_rate_limit."requestCount"+1,$3::int+1) END
          RETURNING "requestCount","windowExpiresAt"
        ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [identity.userId, action, limit]);
        return result.rows[0];
      });
    },
  };
}
