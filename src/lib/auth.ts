import "server-only";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { createAuthOptions } from "./auth-options";
import { getWebObservability, instrumentWebPool } from "../../shared/server/web-observability";

export function isGoogleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

function createAuth() {
  const { DATABASE_URL, BETTER_AUTH_URL, BETTER_AUTH_SECRET } = process.env;
  if (!DATABASE_URL || !BETTER_AUTH_URL || !BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Configure DATABASE_URL, BETTER_AUTH_URL and a BETTER_AUTH_SECRET of at least 32 characters.");
  }

  const pool = getAuthDatabasePool();

  return betterAuth(createAuthOptions({
    baseURL: BETTER_AUTH_URL,
    secret: BETTER_AUTH_SECRET,
    database: pool,
    google: isGoogleConfigured() ? {
      clientId: process.env.GOOGLE_CLIENT_ID!.trim(),
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
    } : undefined,
  }));
}

// Initialize on the first request. Builds need neither credentials nor a running database.
const runtime = globalThis as typeof globalThis & {
  tutorSeekersAuth?: ReturnType<typeof createAuth>;
  tutorSeekersAuthPool?: Pool;
};

export function getAuthDatabasePool(): Pool {
  if (runtime.tutorSeekersAuthPool) return runtime.tutorSeekersAuthPool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Configure DATABASE_URL.");
  const pool = new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 5_000,
    query_timeout: 6_000,
  });
  pool.on("error", () => console.error("Idle PostgreSQL connection failed."));
  instrumentWebPool(pool, getWebObservability());
  runtime.tutorSeekersAuthPool = pool;
  return pool;
}

export function getAuth() {
  return (runtime.tutorSeekersAuth ??= createAuth());
}
