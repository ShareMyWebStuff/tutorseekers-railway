import { isAccountRole } from "../../../shared/account-roles";
import type { SocketData } from "../../../shared/realtime";
import type { Queryable } from "./store";

export type ValidatedSessionRow = {
  userId: string;
  sessionId: string;
  role: string;
  sessionRemainingMs: number;
};

export const trustedSessionColumns = `
  s."userId" AS "userId", s."id" AS "sessionId", u."role" AS "role",
  (EXTRACT(EPOCH FROM (s."expiresAt" - clock_timestamp())) * 1000)::double precision AS "sessionRemainingMs"`;

export const validSessionPredicate = `
  s."expiresAt" > clock_timestamp()
  AND (u."banned" IS DISTINCT FROM TRUE OR u."banExpires" <= clock_timestamp())`;

export function trustedSocketData(row: ValidatedSessionRow | undefined, queryStartedAt: number): SocketData | null {
  if (!row || typeof row.userId !== "string" || !row.userId || typeof row.sessionId !== "string" ||
      !row.sessionId || !isAccountRole(row.role) || !Number.isFinite(row.sessionRemainingMs) || row.sessionRemainingMs <= 0) {
    return null;
  }
  // PostgreSQL decides expiry. Anchor the remaining database lifetime to the
  // start of this request, so query latency or Node/DB clock skew cannot extend it.
  const sessionExpiresAt = queryStartedAt + Math.floor(row.sessionRemainingMs);
  if (sessionExpiresAt <= Date.now()) return null;
  return { userId: row.userId, sessionId: row.sessionId, role: row.role, sessionExpiresAt, authenticatedAt: queryStartedAt };
}

export async function validateSessions(database: Queryable, sessionIds: readonly string[]): Promise<ReadonlyMap<string, SocketData>> {
  const ids = [...new Set(sessionIds)];
  if (ids.length > 100 || ids.some((id) => typeof id !== "string" || !id)) {
    throw new Error("Session validation requires a batch of at most 100 valid session IDs.");
  }
  const sessions = new Map<string, SocketData>();
  if (ids.length === 0) return sessions;
  const startedAt = Date.now();
  const { rows } = await database.query<ValidatedSessionRow>(`
    SELECT ${trustedSessionColumns}
    FROM "session" s
    JOIN "user" u ON u."id" = s."userId"
    WHERE s."id" = ANY($1::text[]) AND ${validSessionPredicate}
  `, [ids]);
  for (const row of rows) {
    const identity = trustedSocketData(row, startedAt);
    if (identity) sessions.set(identity.sessionId, identity);
  }
  return sessions;
}
