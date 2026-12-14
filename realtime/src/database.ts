import { Pool, type Client } from "pg";
import type { RealtimeConfig } from "./config";
import type { Logger } from "./logger";
import type { AuthenticationStore } from "./auth/store";
import { consumeTicket } from "./auth/consume-ticket";
import { validateSessions } from "./auth/session-validator";
import { cleanupExpiredTickets } from "./auth/ticket-cleanup";

// The probe checks actual query access and delete privileges without modifying
// data. Column grants suffice; credentials need no user/account write access.
const readinessQuery = `
  SELECT
    has_table_privilege(current_user, 'realtime_auth_ticket', 'DELETE') AND
    has_table_privilege(current_user, 'realtime_ticket_rate_limit', 'DELETE') AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'session'::regclass AND tgname = 'realtime_session_revoked' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = '"user"'::regclass AND tgname = 'realtime_user_access_changed' AND tgenabled IN ('O', 'A')) AS permitted,
    EXISTS (SELECT 1 FROM realtime_auth_ticket WHERE false AND "ticketHash" = '' AND "sessionId" = '' AND "expiresAt" > now()) AS ticket_probe,
    EXISTS (SELECT 1 FROM realtime_ticket_rate_limit WHERE false AND "sessionId" = '' AND "windowExpiresAt" > now()) AS rate_probe,
    EXISTS (SELECT 1 FROM "session" WHERE false AND "id" = '' AND "userId" = '' AND "expiresAt" > now()) AS session_probe,
    EXISTS (SELECT 1 FROM "user" WHERE false AND "id" = '' AND "role" = '' AND "banned" IS TRUE AND "banExpires" > now()) AS user_probe
`;

export function createAuthenticationStore(config: RealtimeConfig, logger: Logger): AuthenticationStore {
  // Pool creation is lazy: builds never connect, and /health stays independent
  // of PostgreSQL. One pool is shared by all sockets and background jobs.
  const queryTimeout = Math.min(config.authTimeoutMs, 2_000);
  // pg's connection-string values override its configuration object. Keep the
  // driver deadline authoritative even when a deployment URL has extra options.
  const connectionUrl = new URL(config.databaseUrl);
  connectionUrl.searchParams.set("query_timeout", String(queryTimeout + 100));
  connectionUrl.searchParams.set("statement_timeout", String(queryTimeout));
  const connections = new Set<Client>();
  const pool = new Pool({
    connectionString: connectionUrl.toString(),
    max: config.dbPoolMax,
    connectionTimeoutMillis: Math.min(config.authTimeoutMs, 2_000),
    idleTimeoutMillis: 30_000,
    statement_timeout: queryTimeout,
    query_timeout: queryTimeout + 100,
    application_name: "tutorseekers-realtime",
    // Startup options can override PostgreSQL GUCs too. Reset the limits before
    // the pool makes a new connection available to authentication queries.
    onConnect: async (client) => {
      const connection = client as Client;
      connections.add(connection);
      connection.once("end", () => connections.delete(connection));
      await client.query("SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)", [String(queryTimeout)]);
    },
  });
  pool.on("remove", (client) => connections.delete(client));
  pool.on("error", () => logger.error("database_pool_error"));
  let closing: Promise<void> | undefined;
  return {
    consumeTicket: (ticketHash) => consumeTicket(pool, ticketHash),
    validateSessions: (sessionIds) => validateSessions(pool, sessionIds),
    cleanupExpiredTickets: (batchSize) => cleanupExpiredTickets(pool, batchSize),
    async readiness() {
      try {
        const result = await pool.query<{ permitted: boolean }>(readinessQuery);
        return result.rows[0]?.permitted === true;
      } catch {
        return false;
      }
    },
    close: () => closing ??= pool.end(),
    forceClose() {
      // At the global shutdown deadline terminate active queries/connections,
      // including connections still running their bounded initialization hook.
      for (const client of connections) void client.end().catch(() => undefined);
      connections.clear();
    },
  };
}
