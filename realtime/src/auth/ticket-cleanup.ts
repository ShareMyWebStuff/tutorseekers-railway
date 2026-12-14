import type { Logger } from "../logger";
import type { AuthenticationStore, Queryable } from "./store";

export async function cleanupExpiredTickets(database: Queryable, batchSize: number): Promise<void> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
    throw new Error("Ticket cleanup batch size must be between 1 and 1000.");
  }
  await database.query(`
    WITH expired AS (
      SELECT "ticketHash" FROM "realtime_auth_ticket"
      WHERE "expiresAt" <= statement_timestamp()
      ORDER BY "expiresAt" LIMIT $1
    )
    DELETE FROM "realtime_auth_ticket" t USING expired e
    WHERE t."ticketHash" = e."ticketHash" AND t."expiresAt" <= statement_timestamp()
  `, [batchSize]);
  await database.query(`
    WITH expired AS (
      SELECT "sessionId" FROM "realtime_ticket_rate_limit"
      WHERE "windowExpiresAt" <= statement_timestamp()
      ORDER BY "windowExpiresAt" LIMIT $1
    )
    DELETE FROM "realtime_ticket_rate_limit" r USING expired e
    WHERE r."sessionId" = e."sessionId" AND r."windowExpiresAt" <= statement_timestamp()
  `, [batchSize]);
}

export function createTicketCleanup(store: AuthenticationStore, options: { intervalMs?: number; batchSize?: number; logger: Logger }) {
  const intervalMs = options.intervalMs ?? 60_000;
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) {
    throw new Error("Invalid ticket cleanup configuration.");
  }
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = Promise.resolve().then(() => store.cleanupExpiredTickets(batchSize)).catch(() => {
        options.logger.warn("ticket_cleanup_failed");
      }).finally(() => {
        running = undefined;
        schedule();
      });
    }, intervalMs);
  };
  return {
    start(): void {
      if (started || stopped) return;
      started = true;
      schedule();
    },
    async stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      await running;
    },
  };
}
