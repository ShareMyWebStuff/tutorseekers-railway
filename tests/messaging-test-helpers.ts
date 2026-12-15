import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import type { AccountRole } from "../shared/account-roles.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser/browser-test-cleanup.js";

export function messagingTestDatabaseURL(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = environment.MESSAGING_TEST_DATABASE_URL;
  assert(configured, "Set MESSAGING_TEST_DATABASE_URL to an isolated local database named tutorseekers_messaging_test. Normal DATABASE_URL is never used.");
  assert.notEqual(environment.NODE_ENV, "production", "Messaging database fixtures are unavailable in production.");
  for (const name of ["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]) assert(!environment[name], "Messaging database fixtures are unavailable on Railway.");
  let url: URL;
  try { url = new URL(configured); }
  catch { throw new Error("Use a valid PostgreSQL test URL."); }
  assert(["postgres:", "postgresql:"].includes(url.protocol), "Use a PostgreSQL test URL.");
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Only a loopback disposable database is permitted.");
  assert.equal(url.pathname, "/tutorseekers_messaging_test", "Use the explicitly named disposable messaging test database.");
  assert.equal(url.search, "", "Test URLs cannot override database connection properties.");
  assert.equal(url.hash, "", "Test URLs cannot contain fragments.");
  return configured;
}

export async function messagingFixture(t: Pick<TestContext, "after"> | undefined, options: { applyMessaging?: boolean; statementTimeoutMs?: number; maxConnections?: number } = {}) {
  const connectionString = messagingTestDatabaseURL();
  const schema = `messaging_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const scoped = new URL(connectionString);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  const statementTimeoutMs = options.statementTimeoutMs ?? 10_000;
  const pool = new Pool({ connectionString: scoped.toString(), max: options.maxConnections ?? 20, connectionTimeoutMillis: 2_000, statement_timeout: statementTimeoutMs, query_timeout: statementTimeoutMs + 1_000 });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= cleanupBrowserFixture([
    { name: "messaging-pool", run: () => pool.end() },
    { name: "messaging-schema", run: async () => {
      assert.match(schema, /^messaging_test_[a-f0-9]{32}$/);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } },
    { name: "messaging-admin-pool", run: () => admin.end() },
  ]);
  t?.after(close);
  const applyMigration = async (name: string) => {
    assert.match(name, /^\d{3}_[a-z_]+\.sql$/);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(await readFile(resolve(__dirname, "../db/migrations", name), "utf8"));
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  };
  const applyMessagingMigration = () => applyMigration("006_messaging_foundations.sql");
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
    for (const name of ["001_auth.sql", "002_account_onboarding.sql", "003_default_tutor_accounts.sql", "004_realtime_auth_tickets.sql", "005_realtime_notifications.sql"]) await applyMigration(name);
    if (options.applyMessaging !== false) {
      await applyMessagingMigration();
      for (const name of (await readdir(resolve(__dirname, "../db/migrations"))).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name) && name > "006_messaging_foundations.sql").sort()) await applyMigration(name);
    }
    return { pool, schema, connectionString: scoped.toString(), close, applyMessagingMigration };
  } catch (error) { return withBrowserCleanup(async () => { throw error; }, [{ name: "messaging-fixture", run: close }]); }
}

export type MessagingMemberFixture = Readonly<{ userId: string; sessionId: string; identityId: string }>;

export const messagingActorFor = (member: Pick<MessagingMemberFixture, "userId" | "sessionId">) => createMessagingActorResolver(async () => ({ user: { id: member.userId }, session: { id: member.sessionId } }))(new Headers());

export async function seedMessagingMember(pool: Pool, options: {
  role?: AccountRole;
  ageCategory?: "unknown" | "under_18" | "adult";
  tutorVerificationStatus?: "unverified" | "pending" | "verified" | "rejected" | "suspended";
  messagingStatus?: "pending" | "enabled" | "restricted" | "suspended";
  noProfile?: boolean;
  banned?: boolean;
  banExpires?: Date | null;
} = {}): Promise<MessagingMemberFixture> {
  const userId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role,banned,"banExpires") VALUES ($1,'Disposable messaging member',$2,true,$3,$4,$5)`, [userId, `${userId}@example.test`, options.role ?? "student", options.banned ?? false, options.banExpires ?? null]);
  await pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`, [sessionId, randomUUID(), userId]);
  const identity = await pool.query<{ id: string }>(`INSERT INTO messaging_identity ("userId") VALUES ($1) RETURNING id`, [userId]);
  if (!options.noProfile) await pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,$2,$3,$4)`, [userId, options.ageCategory ?? "adult", options.tutorVerificationStatus ?? "unverified", options.messagingStatus ?? "enabled"]);
  return { userId, sessionId, identityId: identity.rows[0].id };
}

export async function linkGuardian(pool: Pool, guardian: MessagingMemberFixture, student: MessagingMemberFixture, status: "pending" | "verified" | "revoked" | "rejected" = "verified"): Promise<string> {
  const result = await pool.query<{ id: string }>(`INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt") VALUES ($1,$2,$3,CASE WHEN $3 IN ('verified','revoked') THEN clock_timestamp() ELSE NULL END,CASE WHEN $3='revoked' THEN clock_timestamp() ELSE NULL END) RETURNING id`, [guardian.identityId, student.identityId, status]);
  return result.rows[0].id;
}

export async function waitForMessagingCondition(condition: () => boolean | Promise<boolean>, message: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert(Date.now() < deadline, message);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
}
