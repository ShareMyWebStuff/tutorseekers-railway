import type { Pool, PoolClient } from "pg";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "./actor";
import { MessagingError, type MessagingActorIdentity } from "./types";

export async function assertMessagingSession(client: PoolClient, identity: MessagingActorIdentity): Promise<void> {
  const result = await client.query('SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE', [identity.sessionId, identity.userId]);
  if (result.rowCount !== 1) throw new MessagingError("AUTHENTICATION_REQUIRED");
}

export async function withMessagingTransaction<Result>(pool: Pick<Pool, "connect">, actor: TrustedMessagingActor, operation: (client: PoolClient, identity: MessagingActorIdentity) => Promise<Result>): Promise<Result> {
  const identity = getMessagingActorIdentity(actor);
  for (let attempt = 0; ; attempt++) {
    let client: PoolClient;
    try { client = await pool.connect(); }
    catch { throw new MessagingError("UNAVAILABLE"); }
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      // Preserve transaction-local limits while avoiding two driver round trips
      // on every policy-checked operation. The settings and values are static.
      await client.query("SELECT set_config('statement_timeout','5000ms',true),set_config('lock_timeout','2000ms',true),set_config('idle_in_transaction_session_timeout','10000ms',true)");
      // User-before-session matches native account deletion's FK lock order.
      const account = await client.query<{ activeBan: boolean }>('SELECT (banned IS TRUE AND ("banExpires" IS NULL OR "banExpires">clock_timestamp())) AS "activeBan" FROM "user" WHERE id=$1 FOR SHARE', [identity.userId]);
      if (!account.rowCount) throw new MessagingError("AUTHENTICATION_REQUIRED");
      if (account.rows[0].activeBan) throw new MessagingError("NOT_AUTHORIZED", "ACCOUNT_RESTRICTED");
      await assertMessagingSession(client, identity);
      const result = await operation(client, identity);
      // Waiting for a row lock must never allow an expired session to commit a
      // write using a check made before that wait.
      await assertMessagingSession(client, identity);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if ((code === "40P01" || code === "40001") && attempt < 2) continue;
      if (error instanceof MessagingError) throw error;
      throw new MessagingError("UNAVAILABLE");
    } finally { client.release(); }
  }
}
