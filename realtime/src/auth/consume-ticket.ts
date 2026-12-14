import type { SocketData } from "../../../shared/realtime";
import type { Queryable } from "./store";
import { trustedSessionColumns, trustedSocketData, validSessionPredicate, type ValidatedSessionRow } from "./session-validator";

export async function consumeTicket(database: Queryable, ticketHash: string): Promise<SocketData | null> {
  if (!/^[a-f0-9]{64}$/.test(ticketHash)) return null;
  const startedAt = Date.now();
  const { rows } = await database.query<ValidatedSessionRow>(`
    WITH consumed AS (
      DELETE FROM "realtime_auth_ticket"
      WHERE "ticketHash" = $1 AND "expiresAt" > statement_timestamp()
      RETURNING "sessionId", "expiresAt"
    )
    SELECT ${trustedSessionColumns}
    FROM consumed t
    JOIN "session" s ON s."id" = t."sessionId"
    JOIN "user" u ON u."id" = s."userId"
    WHERE t."expiresAt" > clock_timestamp() AND ${validSessionPredicate}
  `, [ticketHash]);
  // DELETE is the single atomic consumption point. Invalid identities never
  // become connected sockets, and simultaneous attempts cannot share a ticket.
  return trustedSocketData(rows[0], startedAt);
}
