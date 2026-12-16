import type { Pool, PoolClient } from "pg";
import type { EmailNotificationPreference, EmailNotificationPreferenceUpdate } from "../../../shared/email-notifications";
import { isEmailNotificationPreferenceUpdate, isEmailPreferenceVersion } from "../../../shared/email-notifications";
import { presencePublisherEligibilitySql } from "../../../shared/server/presence-eligibility";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { assertMessagingSession } from "../messaging/transactions";
import { MessagingError, type MessagingActorIdentity } from "../messaging/types";

export type EmailPreferenceErrorCode = "AUTHENTICATION_REQUIRED" | "FORBIDDEN" | "INVALID_INPUT" | "PREFERENCE_CONFLICT" | "RATE_LIMITED" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE";
export class EmailPreferenceError extends Error {
  constructor(readonly status: number, readonly code: EmailPreferenceErrorCode, readonly retryAfter?: number) { super("Email notification preference request failed."); }
}
export const emailPreferenceRateLimits = Object.freeze({ "email-status": 120, "email-preferences": 30 });
export type EmailPreferenceRateAction = keyof typeof emailPreferenceRateLimits;
export type EmailPreferenceConfiguration = Readonly<{ configured: boolean; delayMinutes: number }>;
type State = { eligible: boolean; emailVerified: boolean; enabled: boolean; version: string };

export function createEmailPreferenceRepository(pool: Pick<Pool, "connect">, configuration: EmailPreferenceConfiguration) {
  if (typeof configuration.configured !== "boolean" || !Number.isSafeInteger(configuration.delayMinutes) || configuration.delayMinutes < 1 || configuration.delayMinutes > 10_080) throw new Error("Invalid email preference configuration.");
  async function transaction<T>(actor: TrustedMessagingActor, writing: boolean, operation: (client: PoolClient, identity: MessagingActorIdentity) => Promise<T>): Promise<T> {
    const identity = getMessagingActorIdentity(actor);
    for (let attempt = 0; ; attempt++) {
      let client: PoolClient;
      try { client = await pool.connect(); } catch { throw new EmailPreferenceError(503, "UNAVAILABLE"); }
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await client.query("SET LOCAL statement_timeout='5000ms'");
        await client.query("SET LOCAL lock_timeout='2000ms'");
        await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
        const account = await client.query(`SELECT id FROM "user" WHERE id=$1 FOR ${writing ? "UPDATE" : "SHARE"}`, [identity.userId]);
        if (account.rowCount !== 1) throw new EmailPreferenceError(401, "AUTHENTICATION_REQUIRED");
        await assertMessagingSession(client, identity);
        const result = await operation(client, identity);
        await assertMessagingSession(client, identity);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if ((code === "40P01" || code === "40001") && attempt < 2) continue;
        if (error instanceof EmailPreferenceError) throw error;
        if (error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED") throw new EmailPreferenceError(401, "AUTHENTICATION_REQUIRED");
        throw new EmailPreferenceError(503, "UNAVAILABLE");
      } finally { client.release(); }
    }
  }
  const load = async (client: PoolClient, userId: string): Promise<State> => {
    const row = (await client.query<State>(`SELECT COALESCE(${presencePublisherEligibilitySql()},false) AS eligible,
      account."emailVerified" IS TRUE AS "emailVerified",COALESCE(preference."emailNotificationsEnabled",false) AS enabled,
      COALESCE(preference.version,0)::text AS version
      FROM "user" account LEFT JOIN messaging_profile profile ON profile."userId"=account.id
      LEFT JOIN account_presence_preference preference ON preference."userId"=account.id WHERE account.id=$1`, [userId])).rows[0];
    if (!row || typeof row.eligible !== "boolean" || typeof row.emailVerified !== "boolean" || typeof row.enabled !== "boolean" || !isEmailPreferenceVersion(row.version)) throw new EmailPreferenceError(503, "UNAVAILABLE");
    return row;
  };
  const status = (state: State): EmailNotificationPreference => ({ configured: configuration.configured, eligible: state.eligible, emailVerified: state.emailVerified, emailNotificationsEnabled: state.enabled, version: state.version, delayMinutes: configuration.delayMinutes });
  return {
    get: (actor: TrustedMessagingActor): Promise<EmailNotificationPreference> => transaction(actor, false, async (client, identity) => status(await load(client, identity.userId))),
    update(actor: TrustedMessagingActor, input: EmailNotificationPreferenceUpdate): Promise<EmailNotificationPreference> {
      if (!isEmailNotificationPreferenceUpdate(input)) throw new EmailPreferenceError(400, "INVALID_INPUT");
      return transaction(actor, true, async (client, identity) => {
        await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1 FOR SHARE', [identity.userId]);
        const current = await load(client, identity.userId);
        if (current.version !== input.version) throw new EmailPreferenceError(409, "PREFERENCE_CONFLICT");
        if (input.emailNotificationsEnabled && (!current.eligible || !current.emailVerified)) throw new EmailPreferenceError(403, "FORBIDDEN");
        if (input.emailNotificationsEnabled && !configuration.configured) throw new EmailPreferenceError(503, "UNAVAILABLE");
        if (current.enabled === input.emailNotificationsEnabled) return status(current);
        // The database guard owns version/generation advancement and atomic
        // cancellation; unrelated presence, push and read fields stay intact.
        const saved = await client.query<{ enabled: boolean; version: string }>(`INSERT INTO account_presence_preference("userId","emailNotificationsEnabled") VALUES($1,$2)
          ON CONFLICT("userId") DO UPDATE SET "emailNotificationsEnabled"=EXCLUDED."emailNotificationsEnabled"
          WHERE account_presence_preference.version=$3::bigint
          RETURNING "emailNotificationsEnabled" AS enabled,version::text`, [identity.userId, input.emailNotificationsEnabled, input.version]);
        if (saved.rowCount !== 1) throw new EmailPreferenceError(409, "PREFERENCE_CONFLICT");
        return status({ ...current, ...saved.rows[0] });
      });
    },
    rateLimit(actor: TrustedMessagingActor, action: EmailPreferenceRateAction, limit: number = emailPreferenceRateLimits[action]) {
      if (!Object.hasOwn(emailPreferenceRateLimits, action) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new EmailPreferenceError(400, "INVALID_INPUT");
      return transaction(actor, false, async (client, identity) => (await client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED(SELECT clock_timestamp() AS now),updated AS(
        INSERT INTO messaging_api_rate_limit("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE messaging_api_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(messaging_api_rate_limit."requestCount"+1,$3::int+1) END
        RETURNING "windowExpiresAt","requestCount")
        SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [identity.userId, action, limit])).rows[0]);
    },
  };
}
