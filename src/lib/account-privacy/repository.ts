import type { Pool, PoolClient } from "pg";
import type { AccountPrivacy, AccountPrivacyUpdate, AccountPrivacyV2, AccountPrivacyUpdateV2, AccountPrivacyV3, AccountPrivacyUpdateV3, AccountPrivacyV4, AccountPrivacyUpdateV4 } from "../../../shared/account-privacy";
import { isAccountPrivacyUpdate, isAccountPrivacyUpdateV2, isAccountPrivacyUpdateV3, isAccountPrivacyUpdateV4, isAccountPrivacyVersion } from "../../../shared/account-privacy";
import { presencePublisherEligibilitySql } from "../../../shared/server/presence-eligibility";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { assertMessagingSession } from "../messaging/transactions";
import { MessagingError, type MessagingActorIdentity } from "../messaging/types";

export type AccountPrivacyErrorCode = "AUTHENTICATION_REQUIRED" | "FORBIDDEN" | "PREFERENCE_CONFLICT" | "RATE_LIMITED" | "INVALID_INPUT" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE";
export class AccountPrivacyError extends Error {
  constructor(readonly status: number, readonly code: AccountPrivacyErrorCode, readonly retryAfter?: number) { super("Account privacy request failed."); }
}
type State = { eligible: boolean; savedShare: boolean; version: string; savedRead?: boolean; savedRoom?: boolean; savedTyping?: boolean };
const publicState = (state: State): AccountPrivacy => Object.freeze({ eligible: state.eligible, shareOnlinePresence: state.eligible && state.savedShare, version: state.version });
const publicStateV2 = (state: State): AccountPrivacyV2 => Object.freeze({ ...publicState(state), sendReadReceipts: state.eligible && state.savedRead === true });
const publicStateV3 = (state: State): AccountPrivacyV3 => Object.freeze({ ...publicStateV2(state), shareRoomPresence: state.eligible && state.savedRoom === true });
const publicStateV4 = (state: State): AccountPrivacyV4 => Object.freeze({ ...publicStateV3(state), shareRoomTyping: state.eligible && state.savedTyping === true });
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
  const load = async (client: PoolClient, userId: string, v2 = false, v3 = false, v4 = false): Promise<State> => {
    const result = await client.query<State>(`SELECT COALESCE(${presencePublisherEligibilitySql()},false) AS eligible,
      COALESCE(preference."shareOnlinePresence",false) AS "savedShare",COALESCE(preference.version,0)::text AS version
      ${v2 ? ',COALESCE(preference."sendReadReceipts",false) AS "savedRead"' : ""}
      ${v3 ? ',COALESCE(preference."shareRoomPresence",false) AS "savedRoom"' : ""}
      ${v4 ? ',COALESCE(preference."shareRoomTyping",false) AS "savedTyping"' : ""}
      FROM "user" account LEFT JOIN messaging_profile profile ON profile."userId"=account.id
      LEFT JOIN account_presence_preference preference ON preference."userId"=account.id WHERE account.id=$1`, [userId]);
    const state = result.rows[0];
    if (!state || typeof state.eligible !== "boolean" || typeof state.savedShare !== "boolean" || !isAccountPrivacyVersion(state.version)) throw new AccountPrivacyError(503, "UNAVAILABLE");
    return state;
  };
  const updateValues = (actor: TrustedMessagingActor, input: AccountPrivacyUpdateV4, v2: boolean, v3 = false, v4 = false) => transaction(actor, true, async (client, identity) => {
    await client.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1 FOR SHARE', [identity.userId]);
    const state = await load(client, identity.userId, v2, v3, v4);
    if (state.version !== input.version) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
    if ((input.shareOnlinePresence === true || input.sendReadReceipts === true || input.shareRoomPresence === true || input.shareRoomTyping === true) && !state.eligible) throw new AccountPrivacyError(403, "FORBIDDEN");
    if ((input.shareOnlinePresence === undefined || state.savedShare === input.shareOnlinePresence) && (input.sendReadReceipts === undefined || state.savedRead === input.sendReadReceipts) && (input.shareRoomPresence === undefined || state.savedRoom === input.shareRoomPresence) && (input.shareRoomTyping === undefined || state.savedTyping === input.shareRoomTyping)) return state;
    if (v4) {
      const saved = await client.query<{ savedShare: boolean; savedRead: boolean; savedRoom: boolean; savedTyping: boolean; version: string }>(`INSERT INTO account_presence_preference ("userId","shareOnlinePresence","sendReadReceipts","shareRoomPresence","shareRoomTyping") VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT ("userId") DO UPDATE SET
          "shareOnlinePresence"=CASE WHEN $7::boolean THEN EXCLUDED."shareOnlinePresence" ELSE account_presence_preference."shareOnlinePresence" END,
          "sendReadReceipts"=CASE WHEN $8::boolean THEN EXCLUDED."sendReadReceipts" ELSE account_presence_preference."sendReadReceipts" END,
          "shareRoomPresence"=CASE WHEN $9::boolean THEN EXCLUDED."shareRoomPresence" ELSE account_presence_preference."shareRoomPresence" END,
          "shareRoomTyping"=CASE WHEN $10::boolean THEN EXCLUDED."shareRoomTyping" ELSE account_presence_preference."shareRoomTyping" END
        WHERE account_presence_preference.version=$6::bigint
        RETURNING "shareOnlinePresence" AS "savedShare","sendReadReceipts" AS "savedRead","shareRoomPresence" AS "savedRoom","shareRoomTyping" AS "savedTyping",version::text`,
      [identity.userId, input.shareOnlinePresence ?? false, input.sendReadReceipts ?? false, input.shareRoomPresence ?? false, input.shareRoomTyping ?? false, input.version, input.shareOnlinePresence !== undefined, input.sendReadReceipts !== undefined, input.shareRoomPresence !== undefined, input.shareRoomTyping !== undefined]);
      if (!saved.rows[0]) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
      return { ...state, ...saved.rows[0] };
    }
    if (v3) {
      const saved = await client.query<{ savedShare: boolean; savedRead: boolean; savedRoom: boolean; version: string }>(`INSERT INTO account_presence_preference ("userId","shareOnlinePresence","sendReadReceipts","shareRoomPresence") VALUES ($1,$2,$3,$4)
        ON CONFLICT ("userId") DO UPDATE SET
          "shareOnlinePresence"=CASE WHEN $6::boolean THEN EXCLUDED."shareOnlinePresence" ELSE account_presence_preference."shareOnlinePresence" END,
          "sendReadReceipts"=CASE WHEN $7::boolean THEN EXCLUDED."sendReadReceipts" ELSE account_presence_preference."sendReadReceipts" END,
          "shareRoomPresence"=CASE WHEN $8::boolean THEN EXCLUDED."shareRoomPresence" ELSE account_presence_preference."shareRoomPresence" END
        WHERE account_presence_preference.version=$5::bigint
        RETURNING "shareOnlinePresence" AS "savedShare","sendReadReceipts" AS "savedRead","shareRoomPresence" AS "savedRoom",version::text`,
      [identity.userId, input.shareOnlinePresence ?? false, input.sendReadReceipts ?? false, input.shareRoomPresence ?? false, input.version, input.shareOnlinePresence !== undefined, input.sendReadReceipts !== undefined, input.shareRoomPresence !== undefined]);
      if (!saved.rows[0]) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
      return { ...state, ...saved.rows[0] };
    }
    if (v2) {
      const saved = await client.query<{ savedShare: boolean; savedRead: boolean; version: string }>(`INSERT INTO account_presence_preference ("userId","shareOnlinePresence","sendReadReceipts") VALUES ($1,$2,$3)
        ON CONFLICT ("userId") DO UPDATE SET
          "shareOnlinePresence"=CASE WHEN $5::boolean THEN EXCLUDED."shareOnlinePresence" ELSE account_presence_preference."shareOnlinePresence" END,
          "sendReadReceipts"=CASE WHEN $6::boolean THEN EXCLUDED."sendReadReceipts" ELSE account_presence_preference."sendReadReceipts" END
        WHERE account_presence_preference.version=$4::bigint
        RETURNING "shareOnlinePresence" AS "savedShare","sendReadReceipts" AS "savedRead",version::text`,
      [identity.userId, input.shareOnlinePresence ?? false, input.sendReadReceipts ?? false, input.version, input.shareOnlinePresence !== undefined, input.sendReadReceipts !== undefined]);
      if (!saved.rows[0]) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
      return { ...state, ...saved.rows[0] };
    }
    const saved = await client.query<{ savedShare: boolean; version: string }>(`INSERT INTO account_presence_preference ("userId","shareOnlinePresence") VALUES ($1,$2)
      ON CONFLICT ("userId") DO UPDATE SET "shareOnlinePresence"=EXCLUDED."shareOnlinePresence"
      WHERE account_presence_preference.version=$3::bigint RETURNING "shareOnlinePresence" AS "savedShare",version::text`, [identity.userId, input.shareOnlinePresence, input.version]);
    if (!saved.rows[0]) throw new AccountPrivacyError(409, "PREFERENCE_CONFLICT");
    return { ...state, ...saved.rows[0] };
  });
  return {
    get: (actor: TrustedMessagingActor): Promise<AccountPrivacy> => transaction(actor, false, async (client, identity) => publicState(await load(client, identity.userId))),
    getV2: (actor: TrustedMessagingActor): Promise<AccountPrivacyV2> => transaction(actor, false, async (client, identity) => publicStateV2(await load(client, identity.userId, true))),
    getV3: (actor: TrustedMessagingActor): Promise<AccountPrivacyV3> => transaction(actor, false, async (client, identity) => publicStateV3(await load(client, identity.userId, true, true))),
    getV4: (actor: TrustedMessagingActor): Promise<AccountPrivacyV4> => transaction(actor, false, async (client, identity) => publicStateV4(await load(client, identity.userId, true, true, true))),
    async update(actor: TrustedMessagingActor, input: AccountPrivacyUpdate): Promise<AccountPrivacy> {
      if (!isAccountPrivacyUpdate(input)) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return publicState(await updateValues(actor, input, false));
    },
    async updateV2(actor: TrustedMessagingActor, input: AccountPrivacyUpdateV2): Promise<AccountPrivacyV2> {
      if (!isAccountPrivacyUpdateV2(input)) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return publicStateV2(await updateValues(actor, input, true));
    },
    async updateV3(actor: TrustedMessagingActor, input: AccountPrivacyUpdateV3): Promise<AccountPrivacyV3> {
      if (!isAccountPrivacyUpdateV3(input)) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return publicStateV3(await updateValues(actor, input, true, true));
    },
    async updateV4(actor: TrustedMessagingActor, input: AccountPrivacyUpdateV4): Promise<AccountPrivacyV4> {
      if (!isAccountPrivacyUpdateV4(input)) throw new AccountPrivacyError(400, "INVALID_INPUT");
      return publicStateV4(await updateValues(actor, input, true, true, true));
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
