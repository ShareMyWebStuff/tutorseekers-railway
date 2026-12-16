import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { BrowserPushPreferenceInput, BrowserPushRegistrationInput, BrowserPushRemoveInput, BrowserPushStatus } from "../../../shared/browser-push";
import { isBrowserPushPreferenceInput, isBrowserPushRegistrationInput, isBrowserPushRemoveInput, isPushVersion } from "../../../shared/browser-push";
import { presencePublisherEligibilitySql } from "../../../shared/server/presence-eligibility";
import { validatePushSubscription, type PushCredentialCodec } from "../../../shared/server/push-subscription-security";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { assertMessagingSession } from "../messaging/transactions";
import type { MessagingActorIdentity } from "../messaging/types";

export type BrowserPushErrorCode = "AUTHENTICATION_REQUIRED" | "FORBIDDEN" | "INVALID_INPUT" | "PREFERENCE_CONFLICT" | "DEVICE_CONFLICT" | "DEVICE_LIMIT" | "RATE_LIMITED" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE";
export class BrowserPushError extends Error {
  constructor(readonly status: number, readonly code: BrowserPushErrorCode, readonly retryAfter?: number) { super("Browser notification request failed."); }
}
export const pushRateLimits = Object.freeze({ "push-status": 120, "push-preferences": 30, "push-register": 20, "push-remove": 60 });
export type PushRateAction = keyof typeof pushRateLimits;
export type PushDeviceHints = Readonly<{ deviceId?: string; generation?: string }>;
export type PushRepositoryConfiguration = Readonly<{ configured: boolean; vapidPublicKey: string | null; codec?: PushCredentialCodec }>;
type State = { eligible: boolean; enabled: boolean; version: string };
type Stored = { id: string; deviceId: string; userId: string; sessionId: string; endpointFingerprint: string; credentialsCiphertext: string; generation: string; revoked: boolean; expiresAt: Date | null; sessionValid: boolean };

export function createPushRepository(pool: Pick<Pool, "connect">, configuration: PushRepositoryConfiguration) {
  async function transaction<T>(actor: TrustedMessagingActor, writing: boolean, operation: (client: PoolClient, identity: MessagingActorIdentity) => Promise<T>): Promise<T> {
    const identity = getMessagingActorIdentity(actor);
    for (let attempt = 0; ; attempt++) {
      let client: PoolClient; try { client = await pool.connect(); } catch { throw new BrowserPushError(503, "UNAVAILABLE"); }
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await client.query("SET LOCAL statement_timeout='5000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'"); await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
        const account = await client.query(`SELECT id FROM "user" WHERE id=$1 FOR ${writing ? "UPDATE" : "SHARE"}`, [identity.userId]);
        if (account.rowCount !== 1) throw new BrowserPushError(401, "AUTHENTICATION_REQUIRED");
        await assertMessagingSession(client, identity);
        const result = await operation(client, identity); await assertMessagingSession(client, identity); await client.query("COMMIT"); return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if ((code === "40P01" || code === "40001") && attempt < 2) continue;
        if (error instanceof BrowserPushError) throw error;
        if (code === "AUTHENTICATION_REQUIRED") throw new BrowserPushError(401, "AUTHENTICATION_REQUIRED");
        if (code === "23505") throw new BrowserPushError(409, "DEVICE_CONFLICT");
        throw new BrowserPushError(503, "UNAVAILABLE");
      } finally { client.release(); }
    }
  }
  const load = async (client: PoolClient, userId: string): Promise<State> => {
    const row = (await client.query<State>(`SELECT COALESCE(${presencePublisherEligibilitySql()},false) AS eligible,
      COALESCE(preference."browserNotificationsEnabled",false) AS enabled,COALESCE(preference.version,0)::text AS version
      FROM "user" account LEFT JOIN messaging_profile profile ON profile."userId"=account.id
      LEFT JOIN account_presence_preference preference ON preference."userId"=account.id WHERE account.id=$1`, [userId])).rows[0];
    if (!row || !isPushVersion(row.version)) throw new BrowserPushError(503, "UNAVAILABLE"); return row;
  };
  const activeCount = async (client: PoolClient, userId: string) => (await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM push_subscription subscription
    JOIN session authentication ON authentication.id=subscription."sessionId" AND authentication."userId"=subscription."userId" AND authentication."expiresAt">clock_timestamp()
    WHERE subscription."userId"=$1 AND subscription."revokedAt" IS NULL AND (subscription."expiresAt" IS NULL OR subscription."expiresAt">clock_timestamp())`, [userId])).rows[0].count;
  const status = async (client: PoolClient, identity: MessagingActorIdentity, hints: PushDeviceHints = {}): Promise<BrowserPushStatus> => {
    const state = await load(client, identity.userId), deviceCount = Math.min(10, await activeCount(client, identity.userId));
    const registrationGeneration = hints.deviceId ? (await client.query<{ generation: string }>('SELECT generation::text FROM push_subscription WHERE "userId"=$1 AND "sessionId"=$2 AND "deviceId"=$3', [identity.userId, identity.sessionId, hints.deviceId])).rows[0]?.generation ?? null : null;
    const current = hints.deviceId && configuration.configured && state.eligible && state.enabled ? (await client.query<{ registrationId: string; generation: string }>(`SELECT id AS "registrationId",generation::text FROM push_subscription
      WHERE "userId"=$1 AND "sessionId"=$2 AND "deviceId"=$3 AND ($4::uuid IS NULL OR generation=$4) AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt">clock_timestamp())`, [identity.userId, identity.sessionId, hints.deviceId, hints.generation ?? null])).rows[0] : undefined;
    return { configured: configuration.configured, eligible: state.eligible, browserNotificationsEnabled: state.eligible && state.enabled, version: state.version, deviceCount,
      currentDevice: current ? { registrationId: current.registrationId, generation: current.generation } : null,
      registrationGeneration,
      vapidPublicKey: configuration.configured ? configuration.vapidPublicKey : null, ownerToken: configuration.codec?.ownerToken(identity.userId, identity.sessionId) ?? null };
  };
  const cancel = async (client: PoolClient, ids: readonly string[]) => { if (ids.length) await client.query("SELECT messaging_cancel_push_jobs(current_schema(),$1::uuid[])", [ids]); };
  const revokeAll = async (client: PoolClient, userId: string) => {
    const rows = await client.query<{ id: string }>('UPDATE push_subscription SET "revokedAt"=clock_timestamp(),generation=pg_catalog.gen_random_uuid(),"updatedAt"=clock_timestamp() WHERE "userId"=$1 AND "revokedAt" IS NULL RETURNING id', [userId]); await cancel(client, rows.rows.map((row) => row.id));
  };
  const preference = (actor: TrustedMessagingActor, input: BrowserPushPreferenceInput, hints: PushDeviceHints = {}) => transaction(actor, true, async (client, identity) => {
    await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1 FOR SHARE', [identity.userId]);
    const current = await load(client, identity.userId);
    if (current.version !== input.version) throw new BrowserPushError(409, "PREFERENCE_CONFLICT");
    if (input.browserNotificationsEnabled && !current.eligible) throw new BrowserPushError(403, "FORBIDDEN");
    if (input.browserNotificationsEnabled && !configuration.configured) throw new BrowserPushError(503, "UNAVAILABLE");
    if (current.enabled !== input.browserNotificationsEnabled) {
      const saved = await client.query(`INSERT INTO account_presence_preference("userId","browserNotificationsEnabled") VALUES($1,$2)
        ON CONFLICT("userId") DO UPDATE SET "browserNotificationsEnabled"=EXCLUDED."browserNotificationsEnabled" WHERE account_presence_preference.version=$3::bigint RETURNING version`, [identity.userId, input.browserNotificationsEnabled, input.version]);
      if (saved.rowCount !== 1) throw new BrowserPushError(409, "PREFERENCE_CONFLICT");
    }
    if (!input.browserNotificationsEnabled) await revokeAll(client, identity.userId);
    return status(client, identity, hints);
  });
  return {
    get: (actor: TrustedMessagingActor, hints: PushDeviceHints = {}) => transaction(actor, false, (client, identity) => status(client, identity, hints)),
    preference(actor: TrustedMessagingActor, input: BrowserPushPreferenceInput, hints: PushDeviceHints = {}) {
      if (!isBrowserPushPreferenceInput(input)) throw new BrowserPushError(400, "INVALID_INPUT"); return preference(actor, input, hints);
    },
    disableAll(actor: TrustedMessagingActor, version: string, hints: PushDeviceHints = {}) { if (!isPushVersion(version)) throw new BrowserPushError(400, "INVALID_INPUT"); return preference(actor, { browserNotificationsEnabled: false, version }, hints); },
    async register(actor: TrustedMessagingActor, input: BrowserPushRegistrationInput): Promise<BrowserPushStatus> {
      if (!isBrowserPushRegistrationInput(input)) throw new BrowserPushError(400, "INVALID_INPUT");
      let subscription; try { subscription = validatePushSubscription(input.subscription); } catch { throw new BrowserPushError(400, "INVALID_INPUT"); }
      const codec = configuration.codec; if (!configuration.configured || !codec) throw new BrowserPushError(503, "UNAVAILABLE");
      const fingerprint = codec.fingerprint(subscription.endpoint);
      return transaction(actor, true, async (client, identity) => {
        await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1 FOR SHARE', [identity.userId]);
        const current = await load(client, identity.userId);
        if (current.version !== input.version) throw new BrowserPushError(409, "PREFERENCE_CONFLICT");
        if (!current.eligible || !current.enabled) throw new BrowserPushError(403, "FORBIDDEN");
        const rows = await client.query<Stored>(`SELECT id,"deviceId","userId","sessionId","endpointFingerprint","credentialsCiphertext",generation::text,("revokedAt" IS NOT NULL) AS revoked,"expiresAt",
          EXISTS(SELECT 1 FROM session authentication WHERE authentication.id=push_subscription."sessionId" AND authentication."userId"=push_subscription."userId" AND authentication."expiresAt">clock_timestamp()) AS "sessionValid"
          FROM push_subscription WHERE "deviceId"=$1 OR "endpointFingerprint"=$2 ORDER BY id FOR UPDATE`, [input.deviceId, fingerprint]);
        if (rows.rows.length > 1) throw new BrowserPushError(409, "DEVICE_CONFLICT");
        const existing = rows.rows[0];
        if (existing) {
          const sameOwner = existing.userId === identity.userId && existing.sessionId === identity.sessionId;
          const sameCredentials = codec.sameCredentials(codec.decrypt(existing.credentialsCiphertext), subscription);
          const sameExpiry = existing.expiresAt?.getTime() === (subscription.expirationTime ?? undefined);
          if (sameOwner && existing.deviceId === input.deviceId && sameCredentials && sameExpiry && !existing.revoked && (input.expectedGeneration === null || input.expectedGeneration === existing.generation)) return status(client, identity, { deviceId: input.deviceId });
          if (input.expectedGeneration !== existing.generation || !sameOwner && existing.endpointFingerprint === fingerprint && !sameCredentials) throw new BrowserPushError(409, "DEVICE_CONFLICT");
        }
        const alreadyActive = existing && existing.userId === identity.userId && existing.sessionValid && !existing.revoked && (!existing.expiresAt || existing.expiresAt.getTime() > Date.now());
        if (!alreadyActive && await activeCount(client, identity.userId) >= 10) throw new BrowserPushError(409, "DEVICE_LIMIT");
        const generation = randomUUID(), encrypted = codec.encrypt(subscription), expiry = subscription.expirationTime === null ? null : new Date(subscription.expirationTime);
        if (existing) {
          await cancel(client, [existing.id]);
          await client.query(`UPDATE push_subscription SET "deviceId"=$2,"userId"=$3,"sessionId"=$4,"endpointFingerprint"=$5,"credentialsCiphertext"=$6,generation=$7,"preferenceVersion"=$8::bigint,
            "expiresAt"=$9,"revokedAt"=NULL,"updatedAt"=clock_timestamp(),"failureCount"=0 WHERE id=$1`, [existing.id, input.deviceId, identity.userId, identity.sessionId, fingerprint, encrypted, generation, current.version, expiry]);
        } else await client.query(`INSERT INTO push_subscription("deviceId","userId","sessionId","endpointFingerprint","credentialsCiphertext",generation,"preferenceVersion","expiresAt") VALUES($1,$2,$3,$4,$5,$6,$7::bigint,$8)`, [input.deviceId, identity.userId, identity.sessionId, fingerprint, encrypted, generation, current.version, expiry]);
        return status(client, identity, { deviceId: input.deviceId, generation });
      });
    },
    remove(actor: TrustedMessagingActor, input: BrowserPushRemoveInput): Promise<{ revoked: true; generation: string | null }> {
      if (!isBrowserPushRemoveInput(input)) throw new BrowserPushError(400, "INVALID_INPUT");
      return transaction(actor, true, async (client, identity) => {
        const rows = await client.query<{ id: string; generation: string }>('UPDATE push_subscription SET "revokedAt"=clock_timestamp(),generation=pg_catalog.gen_random_uuid(),"updatedAt"=clock_timestamp() WHERE "deviceId"=$1 AND generation=$2 AND "userId"=$3 AND "sessionId"=$4 AND "revokedAt" IS NULL RETURNING id,generation::text', [input.deviceId, input.generation, identity.userId, identity.sessionId]);
        await cancel(client, rows.rows.map((row) => row.id)); return { revoked: true as const, generation: rows.rows[0]?.generation ?? null };
      });
    },
    rateLimit(actor: TrustedMessagingActor, action: PushRateAction, limit: number = pushRateLimits[action]) {
      if (!Object.hasOwn(pushRateLimits, action) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new BrowserPushError(400, "INVALID_INPUT");
      return transaction(actor, false, async (client, identity) => (await client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED(SELECT clock_timestamp() AS now),updated AS(
        INSERT INTO messaging_api_rate_limit("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE messaging_api_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(messaging_api_rate_limit."requestCount"+1,$3::int+1) END RETURNING "windowExpiresAt","requestCount")
        SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [identity.userId, action, limit])).rows[0]);
    },
    endpointRate(actor: TrustedMessagingActor, endpoint: string) {
      const codec = configuration.codec; if (!codec) throw new BrowserPushError(503, "UNAVAILABLE"); const fingerprint = codec.fingerprint(endpoint);
      return transaction(actor, false, async (client) => (await client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED(SELECT clock_timestamp() AS now),updated AS(
        INSERT INTO push_endpoint_rate_limit("endpointFingerprint","windowExpiresAt","requestCount") SELECT $1,now+interval '60 seconds',1 FROM moment
        ON CONFLICT("endpointFingerprint") DO UPDATE SET "windowExpiresAt"=CASE WHEN push_endpoint_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE push_endpoint_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN push_endpoint_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(push_endpoint_rate_limit."requestCount"+1,21) END RETURNING "windowExpiresAt","requestCount")
        SELECT "requestCount"<=20 AS allowed,GREATEST(1,ceil(extract(epoch FROM("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [fingerprint])).rows[0]);
    },
  };
}
