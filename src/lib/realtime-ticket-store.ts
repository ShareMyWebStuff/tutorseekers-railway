import type { Pool } from "pg";
import { isAccountRole } from "../../shared/account-roles";
import type { TicketIssuanceConfig } from "../../shared/server/realtime-auth-config";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket";

export type TicketIdentity = Readonly<{ sessionId: string; userId: string }>;
export type TicketIssueResult =
  | { kind: "issued"; ticket: string; expiresAt: Date }
  | { kind: "invalid" }
  | { kind: "forbidden" }
  | { kind: "rate_limited"; retryAfter: number };

type SessionRow = { role: unknown; activeBan: boolean; validSession: boolean };

export async function issueRealtimeTicket(pool: Pick<Pool, "connect">, identity: TicketIdentity, config: TicketIssuanceConfig): Promise<TicketIssueResult> {
  if (!identity.sessionId || !identity.userId || identity.sessionId.length > 512 || identity.userId.length > 512) {
    return { kind: "invalid" };
  }
  if (!Number.isSafeInteger(config.ttlSeconds) || config.ttlSeconds < 5 || config.ttlSeconds > 300 ||
      !Number.isSafeInteger(config.rateLimitPerMinute) || config.rateLimitPerMinute < 1 || config.rateLimitPerMinute > 300) {
    throw new Error("Invalid realtime ticket issuance configuration.");
  }

  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    await client.query("SET LOCAL lock_timeout = '2000ms'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '5000ms'");

    // Serialize requests for this session even when its rate-limit row does not
    // exist yet. Transactions never live beyond this short issuance operation.
    const locked = await client.query<{ id: string }>(
      'SELECT "id" FROM "session" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE',
      [identity.sessionId, identity.userId],
    );
    if (!locked.rows.length) {
      await client.query("COMMIT");
      return { kind: "invalid" };
    }
    // Query fresh database time after any lock wait, rather than transaction-start
    // CURRENT_TIMESTAMP, so queued requests cannot reuse stale expiry decisions.
    const current = await client.query<SessionRow>(`
      SELECT u."role", s."expiresAt" > clock_timestamp() AS "validSession",
             (u."banned" IS TRUE AND (u."banExpires" IS NULL OR u."banExpires" > clock_timestamp())) AS "activeBan"
      FROM "session" s JOIN "user" u ON u."id" = s."userId"
      WHERE s."id" = $1 AND s."userId" = $2
    `, [identity.sessionId, identity.userId]);
    const session = current.rows[0];
    if (!session || !session.validSession) {
      await client.query("COMMIT");
      return { kind: "invalid" };
    }
    if (session.activeBan || !isAccountRole(session.role)) {
      await client.query("COMMIT");
      return { kind: "forbidden" };
    }

    const allowance = await client.query<{ windowExpiresAt: Date }>(`
      WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
      INSERT INTO "realtime_ticket_rate_limit" ("sessionId", "windowExpiresAt", "requestCount")
      SELECT $1, moment.now + interval '60 seconds', 1 FROM moment
      ON CONFLICT ("sessionId") DO UPDATE SET
        "windowExpiresAt" = CASE WHEN "realtime_ticket_rate_limit"."windowExpiresAt" <= (SELECT now FROM moment)
          THEN (SELECT now FROM moment) + interval '60 seconds' ELSE "realtime_ticket_rate_limit"."windowExpiresAt" END,
        "requestCount" = CASE WHEN "realtime_ticket_rate_limit"."windowExpiresAt" <= (SELECT now FROM moment)
          THEN 1 ELSE "realtime_ticket_rate_limit"."requestCount" + 1 END
      WHERE "realtime_ticket_rate_limit"."windowExpiresAt" <= (SELECT now FROM moment)
         OR "realtime_ticket_rate_limit"."requestCount" < $2
      RETURNING "windowExpiresAt"
    `, [identity.sessionId, config.rateLimitPerMinute]);
    if (!allowance.rows.length) {
      const window = await client.query<{ retryAfter: number }>(`
        SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM ("windowExpiresAt" - clock_timestamp()))))::integer AS "retryAfter"
        FROM "realtime_ticket_rate_limit" WHERE "sessionId" = $1
      `, [identity.sessionId]);
      await client.query("COMMIT");
      return { kind: "rate_limited", retryAfter: window.rows[0]?.retryAfter ?? 1 };
    }

    const { ticket, ticketHash } = createRealtimeTicket();
    const inserted = await client.query<{ expiresAt: Date }>(`
      WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
      INSERT INTO "realtime_auth_ticket" ("ticketHash", "sessionId", "createdAt", "expiresAt")
      SELECT $1, s."id", moment.now, LEAST(s."expiresAt", moment.now + $4 * interval '1 second')
      FROM "session" s CROSS JOIN moment
      WHERE s."id" = $2 AND s."userId" = $3 AND s."expiresAt" > moment.now
      RETURNING "expiresAt"
    `, [ticketHash, identity.sessionId, identity.userId, config.ttlSeconds]);
    await client.query("COMMIT");
    const record = inserted.rows[0];
    return record ? { kind: "issued", ticket, expiresAt: record.expiresAt } : { kind: "invalid" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { destroyClient = true; });
    throw error;
  } finally {
    client.release(destroyClient);
  }
}
