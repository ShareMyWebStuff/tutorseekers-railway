import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { betterAuth } from "better-auth";
import { io, type Socket } from "socket.io-client";
import type { AccountRole } from "../../shared/account-roles.js";
import { createRealtimeTicket, hashRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { issueRealtimeTicket } from "../../src/lib/realtime-ticket-store.js";
import { createRealtimeTicketHandler } from "../../src/lib/realtime-ticket-handler.js";
import { consumeTicket } from "../../realtime/src/auth/consume-ticket.js";
import { validateSessions } from "../../realtime/src/auth/session-validator.js";
import { cleanupExpiredTickets } from "../../realtime/src/auth/ticket-cleanup.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { Logger } from "../../realtime/src/logger.js";
import type { AuthenticationStore } from "../../realtime/src/auth/store.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import type { ClientToServerEvents } from "../../shared/realtime/index.js";
import { getSessionRoom, getUserRoom } from "../../realtime/src/connections/rooms.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { messagingActorFor, seedMessagingMember } from "../messaging-test-helpers.js";

const webOrigin = "http://localhost:3000";
const issuanceConfig = { ttlSeconds: 60, rateLimitPerMinute: 30 };
const quietLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
interface IntegrationEvents { "test:private": (payload: { value: string }) => void; }
type TestSocket = Socket<IntegrationEvents, ClientToServerEvents>;

function dedicatedDatabaseURL(): string {
  const configured = process.env.REALTIME_TEST_DATABASE_URL;
  assert(configured, "Set REALTIME_TEST_DATABASE_URL to an isolated local database named tutorseekers_realtime_test. Normal DATABASE_URL is never used.");
  assert.notEqual(process.env.NODE_ENV, "production", "Database fixtures are unavailable in production.");
  for (const key of ["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]) {
    assert(!process.env[key], "Database fixtures are unavailable inside Railway.");
  }
  const url = new URL(configured);
  assert(["postgres:", "postgresql:"].includes(url.protocol), "Use a PostgreSQL test URL.");
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Only a local disposable test database is permitted.");
  assert.equal(url.pathname, "/tutorseekers_realtime_test", "The database name must be tutorseekers_realtime_test.");
  assert.equal(url.search, "", "Test URLs cannot override the host or database through query parameters.");
  assert.equal(url.hash, "", "Test URLs cannot include fragments.");
  return configured;
}

async function fixture(t: TestContext) {
  const connectionString = dedicatedDatabaseURL();
  const schema = `realtime_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const pool = new Pool({ connectionString, max: 20, connectionTimeoutMillis: 2_000, statement_timeout: 5_000, options: `-c search_path=${schema},public` });
  t.after(async () => {
    await pool.end();
    // Only a generated schema in the explicitly named test database is removed.
    assert.match(schema, /^realtime_test_[a-f0-9]{32}$/);
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
  for (const name of ["001_auth.sql", "002_account_onboarding.sql", "003_default_tutor_accounts.sql"]) {
    await pool.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
  }
  const preserved = await seedMember(pool, "admin");
  const migrationClient = await pool.connect();
  try {
    await migrationClient.query("BEGIN");
    try {
      for (const name of ["004_realtime_auth_tickets.sql", "005_realtime_notifications.sql", "006_messaging_foundations.sql", "007_messaging_api_limits.sql", "008_unread_refresh_rate_limit.sql", "009_messaging_unread_access_notifications.sql", "010_messaging_reply_permission_notifications.sql", "011_messaging_read_access_generations.sql", "012_messaging_durable_recovery.sql", "013_account_presence_privacy.sql", "014_messaging_receipts.sql"]) {
        await migrationClient.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
      }
      await migrationClient.query("COMMIT");
    }
    catch (error) { await migrationClient.query("ROLLBACK"); throw error; }
  } finally { migrationClient.release(); }
  return { pool, schema, preserved };
}

async function seedMember(pool: Pool, role: AccountRole = "tutor", expirySeconds = 3600) {
  const userId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO "user" (id, name, email, "emailVerified", role) VALUES ($1, 'Integration member', $2, true, $3)`, [userId, `${userId}@example.test`, role]);
  await pool.query(`INSERT INTO session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, statement_timestamp() + $2 * interval '1 second', $3, statement_timestamp(), $4)`, [sessionId, expirySeconds, randomUUID(), userId]);
  return { userId, sessionId };
}

async function storedTicket(pool: Pool, sessionId: string, expirySeconds = 60) {
  const generated = createRealtimeTicket();
  await pool.query(`INSERT INTO realtime_auth_ticket ("ticketHash", "sessionId", "createdAt", "expiresAt") VALUES ($1, $2, statement_timestamp() - interval '2 minutes', statement_timestamp() + $3 * interval '1 second')`, [generated.ticketHash, sessionId, expirySeconds]);
  return generated;
}

async function startRealService(t: TestContext, schema: string) {
  const url = new URL(dedicatedDatabaseURL());
  // A missing fixture table must not fall through to any independently tested
  // public-schema application tables in this disposable database.
  url.searchParams.set("options", `-c search_path=${schema}`);
  const config = { ...loadRealtimeConfig({ DATABASE_URL: url.toString(), REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "1", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const service = createRealtimeServer<IntegrationEvents>(config, quietLogger);
  t.after(() => service.close());
  await service.listen();
  await waitUntil(() => service.notifications.listener.isListening());
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  return { service, url: `http://127.0.0.1:${address.port}` };
}

function socketClient(t: TestContext, url: string, ticket: string, transport: "websocket" | "polling" = "websocket", origin = webOrigin, upgrade = false): TestSocket {
  const socket: TestSocket = io(url, { autoConnect: false, reconnection: false, timeout: 2_000, transports: upgrade ? ["polling", "websocket"] : [transport], upgrade, extraHeaders: { Origin: origin }, auth: { ticket, userId: "forged-user", role: "admin", sessionId: "forged-session" } });
  t.after(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
  return socket;
}

function connectSocket(socket: TestSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("connect_error", onError);
      if (error) reject(error); else resolve();
    };
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    const timeout = setTimeout(() => finish(new Error("Socket connection timed out")), 3_000);
    socket.once("connect", onConnect);
    socket.once("connect_error", onError);
    socket.connect();
  });
}

async function waitUntil(condition: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert(Date.now() < deadline, "Timed out waiting for the realtime lifecycle condition.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("real PostgreSQL realtime authentication, concurrency and integrity", { timeout: 60_000 }, async (t) => {
  const { pool, schema, preserved } = await fixture(t);

  await t.test("migration preserves existing users, sessions and roles", async () => {
    const result = await pool.query(`SELECT u.id, u.role, s.id AS "sessionId" FROM "user" u JOIN session s ON s."userId" = u.id WHERE u.id = $1`, [preserved.userId]);
    assert.deepEqual(result.rows, [{ id: preserved.userId, role: "admin", sessionId: preserved.sessionId }]);
  });

  await t.test("simultaneous redemption of one ticket has exactly one winner", async () => {
    const member = await seedMember(pool);
    const generated = await storedTicket(pool, member.sessionId);
    const results = await Promise.all(Array.from({ length: 24 }, () => consumeTicket(pool, generated.ticketHash)));
    const winners = results.filter((result) => result !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.userId, member.userId);
    assert.equal(winners[0]?.sessionId, member.sessionId);
    assert.equal(await consumeTicket(pool, generated.ticketHash), null);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM realtime_auth_ticket WHERE "ticketHash"=$1`, [generated.ticketHash])).rows[0].count, 0);
  });

  await t.test("a ticket expiring while redemption waits for a row lock is rejected", async () => {
    const member = await seedMember(pool);
    const generated = await storedTicket(pool, member.sessionId, 0.4);
    const locker = await pool.connect();
    const redeemer = await pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await locker.query("BEGIN");
      await locker.query(`SELECT "ticketHash" FROM realtime_auth_ticket WHERE "ticketHash"=$1 FOR UPDATE`, [generated.ticketHash]);
      const backend = (await redeemer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      pending = consumeTicket(redeemer, generated.ticketHash);
      let waiting = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const activity = await pool.query<{ waiting: boolean }>(`SELECT "wait_event_type"='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1`, [backend]);
        if (activity.rows[0]?.waiting) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert(waiting, "The real redemption query should be blocked by the ticket row lock.");
      await new Promise((resolve) => setTimeout(resolve, 450));
      await locker.query("COMMIT");
      assert.equal(await pending, null);
    } finally {
      await locker.query("ROLLBACK");
      await pending;
      locker.release();
      redeemer.release();
    }
  });

  await t.test("database URL options cannot override production authentication query deadlines", async () => {
    const member = await seedMember(pool);
    const generated = await storedTicket(pool, member.sessionId);
    const url = new URL(dedicatedDatabaseURL());
    url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=600000 -c lock_timeout=600000`);
    url.searchParams.set("query_timeout", "600000");
    url.searchParams.set("statement_timeout", "600000");
    const store = createAuthenticationStore(loadRealtimeConfig({ DATABASE_URL: url.toString(), REALTIME_AUTH_TIMEOUT_MS: "250" }), quietLogger);
    const locker = await pool.connect();
    try {
      assert.equal(await store.readiness(), true);
      await locker.query("BEGIN");
      await locker.query(`SELECT "ticketHash" FROM realtime_auth_ticket WHERE "ticketHash"=$1 FOR UPDATE`, [generated.ticketHash]);
      const started = Date.now();
      await assert.rejects(store.consumeTicket(generated.ticketHash));
      assert(Date.now() - started < 1_000, "The configured auth timeout must remain authoritative over DSN options.");
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      await store.close();
    }
  });

  await t.test("atomic issuance limits requests even after tickets are consumed", async () => {
    const member = await seedMember(pool);
    const config = { ...issuanceConfig, rateLimitPerMinute: 3 };
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => issueRealtimeTicket(pool, member, config)));
    const issued = outcomes.filter((result) => result.kind === "issued");
    assert.equal(issued.length, 3);
    assert.equal(outcomes.filter((result) => result.kind === "rate_limited").length, 17);
    for (const result of issued) {
      assert.equal(result.ticket.length, 43);
      assert(await consumeTicket(pool, hashRealtimeTicket(result.ticket)));
    }
    const denied = await issueRealtimeTicket(pool, member, config);
    assert.equal(denied.kind, "rate_limited");
    if (denied.kind === "rate_limited") assert(denied.retryAfter >= 1 && denied.retryAfter <= 60);
    await pool.query(`UPDATE realtime_ticket_rate_limit SET "windowExpiresAt" = statement_timestamp() - interval '1 second' WHERE "sessionId"=$1`, [member.sessionId]);
    assert.equal((await issueRealtimeTicket(pool, member, config)).kind, "issued");
  });

  await t.test("ticket expiry is capped at the database session expiry and only hashes are stored", async () => {
    const member = await seedMember(pool, "student", 15);
    const result = await issueRealtimeTicket(pool, member, issuanceConfig);
    assert.equal(result.kind, "issued");
    if (result.kind !== "issued") return;
    const saved = await pool.query(`SELECT t."ticketHash", t."expiresAt", s."expiresAt" AS "sessionExpiry" FROM realtime_auth_ticket t JOIN session s ON s.id=t."sessionId" WHERE t."sessionId"=$1`, [member.sessionId]);
    assert.equal(saved.rows[0].ticketHash, hashRealtimeTicket(result.ticket));
    assert.notEqual(saved.rows[0].ticketHash, result.ticket);
    assert.equal(saved.rows[0].expiresAt.getTime(), saved.rows[0].sessionExpiry.getTime());
    assert.equal(result.expiresAt.getTime(), saved.rows[0].sessionExpiry.getTime());
  });

  await t.test("all four roles are resolved from current server-side account data", async () => {
    for (const role of ["admin", "student", "tutor", "parent_guardian"] as const) {
      const member = await seedMember(pool, role);
      const generated = await storedTicket(pool, member.sessionId);
      const authenticated = await consumeTicket(pool, generated.ticketHash);
      assert(authenticated);
      assert.equal(authenticated.role, role);
      assert.deepEqual(Object.keys(authenticated).sort(), ["authenticatedAt", "role", "sessionExpiresAt", "sessionId", "userId"]);
    }
    const member = await seedMember(pool, "tutor");
    const generated = await storedTicket(pool, member.sessionId);
    await pool.query(`UPDATE "user" SET role='student' WHERE id=$1`, [member.userId]);
    assert.equal((await consumeTicket(pool, generated.ticketHash))?.role, "student");
  });

  await t.test("expired tickets, expired sessions, active bans and deleted identities cannot redeem", async () => {
    const expiredTicketMember = await seedMember(pool);
    const expiredTicket = await storedTicket(pool, expiredTicketMember.sessionId, -1);
    assert.equal(await consumeTicket(pool, expiredTicket.ticketHash), null);
    const expiredSession = await seedMember(pool, "tutor", -1);
    assert.equal(await consumeTicket(pool, (await storedTicket(pool, expiredSession.sessionId)).ticketHash), null);
    for (const expiry of [null, new Date(Date.now() + 60_000)]) {
      const member = await seedMember(pool);
      const generated = await storedTicket(pool, member.sessionId);
      await pool.query(`UPDATE "user" SET banned=true, "banExpires"=$2 WHERE id=$1`, [member.userId, expiry]);
      assert.equal(await consumeTicket(pool, generated.ticketHash), null);
    }
    for (const deletion of ["session", "user"] as const) {
      const member = await seedMember(pool);
      const generated = await storedTicket(pool, member.sessionId);
      await pool.query(`DELETE FROM "${deletion}" WHERE id=$1`, [deletion === "session" ? member.sessionId : member.userId]);
      assert.equal(await consumeTicket(pool, generated.ticketHash), null);
    }
  });

  await t.test("expired bans match Better Auth's unbanned access behavior", async () => {
    const member = await seedMember(pool);
    await pool.query(`UPDATE "user" SET banned=true, "banExpires"=statement_timestamp()-interval '1 second' WHERE id=$1`, [member.userId]);
    const result = await issueRealtimeTicket(pool, member, issuanceConfig);
    assert.equal(result.kind, "issued");
    if (result.kind === "issued") assert(await consumeTicket(pool, hashRealtimeTicket(result.ticket)));
  });

  await t.test("session deletion cascades both outstanding tickets and rate-limit state", async () => {
    const member = await seedMember(pool);
    assert.equal((await issueRealtimeTicket(pool, member, issuanceConfig)).kind, "issued");
    await pool.query(`DELETE FROM session WHERE id=$1`, [member.sessionId]);
    for (const table of ["realtime_auth_ticket", "realtime_ticket_rate_limit"]) {
      assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE "sessionId"=$1`, [member.sessionId])).rows[0].count, 0);
    }
  });

  await t.test("indexed cleanup deletes expired rows in bounded batches and retains live tickets", async () => {
    // Isolate this assertion from earlier intentionally expired fixture records.
    for (let batch = 0; batch < 10; batch++) await cleanupExpiredTickets(pool, 100);
    const member = await seedMember(pool);
    for (let index = 0; index < 5; index++) await storedTicket(pool, member.sessionId, -1);
    const live = await storedTicket(pool, member.sessionId);
    await cleanupExpiredTickets(pool, 2);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM realtime_auth_ticket WHERE "sessionId"=$1 AND "expiresAt"<=statement_timestamp()`, [member.sessionId])).rows[0].count, 3);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM realtime_auth_ticket WHERE "ticketHash"=$1`, [live.ticketHash])).rows[0].count, 1);
    const rateMember = await seedMember(pool);
    await issueRealtimeTicket(pool, rateMember, issuanceConfig);
    await pool.query(`UPDATE realtime_ticket_rate_limit SET "windowExpiresAt"=statement_timestamp()-interval '1 second' WHERE "sessionId"=$1`, [rateMember.sessionId]);
    await cleanupExpiredTickets(pool, 100);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM realtime_ticket_rate_limit WHERE "sessionId"=$1`, [rateMember.sessionId])).rows[0].count, 0);
  });

  await t.test("validation observes revocation, bans, role changes, renewal and independent sessions", async () => {
    const member = await seedMember(pool);
    const independent = await seedMember(pool, "parent_guardian");
    const initial = await validateSessions(pool, [member.sessionId, independent.sessionId]);
    assert.equal(initial.size, 2);
    const oldExpiry = initial.get(member.sessionId)?.sessionExpiresAt;
    assert(oldExpiry);
    await pool.query(`UPDATE session SET "expiresAt"="expiresAt"+interval '1 hour' WHERE id=$1`, [member.sessionId]);
    const renewed = await validateSessions(pool, [member.sessionId]);
    assert(renewed.get(member.sessionId)!.sessionExpiresAt > oldExpiry);
    await pool.query(`UPDATE "user" SET role='admin' WHERE id=$1`, [member.userId]);
    assert.equal((await validateSessions(pool, [member.sessionId])).get(member.sessionId)?.role, "admin");
    await pool.query(`UPDATE "user" SET banned=true WHERE id=$1`, [member.userId]);
    assert.equal((await validateSessions(pool, [member.sessionId, independent.sessionId])).size, 1);
    await pool.query(`DELETE FROM session WHERE id=$1`, [independent.sessionId]);
    assert.equal((await validateSessions(pool, [independent.sessionId])).size, 0);
  });

  await t.test("the production store is ready and functional with column grants and no account writes", async (privileges) => {
    const role = `realtime_reader_${randomUUID().replaceAll("-", "")}`;
    assert.match(role, /^realtime_reader_[a-f0-9]{32}$/);
    await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
    const resources: { store?: AuthenticationStore; restrictedPool?: Pool } = {};
    privileges.after(async () => {
      await resources.store?.close();
      await resources.restrictedPool?.end();
      await pool.query(`DROP OWNED BY "${role}"`);
      await pool.query(`DROP ROLE "${role}"`);
    });
    await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await pool.query(`GRANT SELECT ("id", "role", "banned", "banExpires") ON "user" TO "${role}"`);
    await pool.query(`GRANT SELECT ("id", "userId", "expiresAt") ON "session" TO "${role}"`);
    await pool.query(`GRANT SELECT ("ticketHash", "sessionId", "expiresAt"), DELETE ON "realtime_auth_ticket" TO "${role}"`);
    await pool.query(`GRANT SELECT ("sessionId", "windowExpiresAt"), DELETE ON "realtime_ticket_rate_limit" TO "${role}"`);
    await pool.query(`GRANT SELECT (id,"conversationId","senderIdentityId",sequence) ON message TO "${role}"`);
    await pool.query(`GRANT SELECT (id,status,"conversationType","createdByIdentityId","receiptPolicyGeneration") ON conversation TO "${role}"`);
    await pool.query(`GRANT SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence") ON conversation_participant TO "${role}"`);
    await pool.query(`GRANT SELECT (id,"userId") ON messaging_identity TO "${role}"`);
    await pool.query(`GRANT SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile TO "${role}"`);
    await pool.query(`GRANT SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt") ON guardian_student TO "${role}"`);
    await pool.query(`GRANT SELECT ("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}"`);
    await pool.query(`GRANT SELECT ON messaging_sync_state,messaging_sync_change TO "${role}"`);
    await pool.query(`GRANT SELECT ("userId","shareOnlinePresence","sendReadReceipts",version) ON account_presence_preference TO "${role}"`);
    await pool.query(`GRANT SELECT ("conversationId","identityId","policyGeneration","deliveredRanges") ON conversation_receipt TO "${role}"`);
    await pool.query(`GRANT UPDATE ("retainedThrough") ON messaging_sync_state TO "${role}"`);
    await pool.query(`GRANT DELETE ON messaging_sync_change TO "${role}"`);
    await pool.query(`GRANT EXECUTE ON FUNCTION messaging_cleanup_sync_changes(text,integer) TO "${role}"`);
    const url = new URL(dedicatedDatabaseURL());
    url.searchParams.set("options", `-c search_path=${schema},public -c role=${role}`);
    const store = resources.store = createAuthenticationStore(loadRealtimeConfig({ DATABASE_URL: url.toString() }), quietLogger);
    const restrictedPool = resources.restrictedPool = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 2_000 });
    assert.equal(await store.readiness(), true);
    const messagingStudent = await seedMessagingMember(pool);
    const messagingTutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const messagingRepository = createMessagingRepository(pool);
    const messagingStudentActor = await messagingActorFor(messagingStudent);
    const messagingTutorActor = await messagingActorFor(messagingTutor);
    const enquiry = await messagingRepository.createConversation(messagingStudentActor, { tutorUserId: messagingTutor.userId, subject: "Restricted read-grant fixture", initialMessage: "A fictional message whose contents the realtime role cannot read" });
    assert.deepEqual(await store.messaging?.messageCreatedRecipients(enquiry.conversation.id, enquiry.message.id), [messagingTutor.userId]);
    assert.deepEqual(await store.messaging?.conversationCapabilityRecipients(enquiry.conversation.id), [messagingStudent.userId, messagingTutor.userId].sort());
    await messagingRepository.advanceReadPosition(messagingTutorActor, { conversationId: enquiry.conversation.id, sequence: enquiry.message.sequence });
    assert.equal(await store.messaging?.messageReadRecipient(enquiry.conversation.id, messagingTutor.userId, enquiry.message.sequence), messagingTutor.userId);
    const member = await seedMember(pool);
    const issued = await issueRealtimeTicket(pool, member, issuanceConfig);
    assert.equal(issued.kind, "issued");
    if (issued.kind !== "issued") return;
    assert.equal((await store.consumeTicket(hashRealtimeTicket(issued.ticket)))?.userId, member.userId);
    assert.equal((await store.validateSessions([member.sessionId])).size, 1);
    await store.cleanupExpiredTickets(10);
    await pool.query(`UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval '8 days'`);
    assert((await store.cleanupMessagingSyncChanges!(10)) > 0);
    await assert.rejects(restrictedPool.query(`SELECT email FROM "user" LIMIT 1`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`SELECT token FROM session LIMIT 1`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`SELECT body FROM message LIMIT 1`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`SELECT subject FROM conversation LIMIT 1`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`DELETE FROM message WHERE false`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`UPDATE messaging_sync_state SET version=version+1 WHERE false`), { code: "42501" });
    await assert.rejects(restrictedPool.query(`INSERT INTO messaging_sync_change ("userId",version,kind) VALUES ($1,1,'workspace')`, [member.userId]), { code: "42501" });
    await assert.rejects(restrictedPool.query(`UPDATE "user" SET role='admin' WHERE id=$1`, [member.userId]), { code: "42501" });
    await pool.query(`REVOKE SELECT ("role") ON "user" FROM "${role}"`);
    assert.equal(await store.readiness(), false);
    await pool.query(`GRANT SELECT ("role") ON "user" TO "${role}"`);
    await pool.query(`REVOKE SELECT ("lastReadSequence") ON conversation_participant FROM "${role}"`);
    assert.equal(await store.readiness(), false);
    await pool.query(`GRANT SELECT ("lastReadSequence") ON conversation_participant TO "${role}"`);
    await pool.query(`REVOKE UPDATE ("retainedThrough") ON messaging_sync_state FROM "${role}"`);
    assert.equal(await store.readiness(), false);
    await pool.query(`GRANT UPDATE ("retainedThrough") ON messaging_sync_state TO "${role}"`);
    await pool.query(`ALTER TABLE message DISABLE TRIGGER messaging_message_sync_changed`);
    try { assert.equal(await store.readiness(), false); }
    finally { await pool.query(`ALTER TABLE message ENABLE TRIGGER messaging_message_sync_changed`); }
    assert.equal(await store.readiness(), true);
  });

  await t.test("real Better Auth sign-in session issues a private no-store ticket through the HTTP handler", async () => {
    const auth = betterAuth({ ...createAuthOptions({ database: pool, baseURL: webOrigin, secret: randomBytes(32).toString("hex") }), logger: { disabled: true }, telemetry: { enabled: false } });
    const email = `${randomUUID()}@example.test`;
    const signup = await auth.handler(new Request(`${webOrigin}/api/auth/sign-up/email`, { method: "POST", headers: { Origin: webOrigin, "Content-Type": "application/json" }, body: JSON.stringify({ email, name: "Ticket integration member", password: "integration-only-test-password-123" }) }));
    assert.equal(signup.status, 200);
    const cookies = signup.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const handler = createRealtimeTicketHandler({
      trustedOrigins: [webOrigin],
      getSession: (request) => auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } }),
      issueTicket: (identity) => issueRealtimeTicket(pool, identity, issuanceConfig),
    });
    const response = await handler(new Request(`${webOrigin}/api/realtime/ticket`, { method: "POST", headers: { Origin: webOrigin, Cookie: cookies } }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await response.json() as { ticket: string; expiresAt: string };
    assert.deepEqual(Object.keys(payload).sort(), ["expiresAt", "ticket"]);
    assert(await consumeTicket(pool, hashRealtimeTicket(payload.ticket)));
    assert.equal(await consumeTicket(pool, hashRealtimeTicket(payload.ticket)), null);
    const unauthenticated = await handler(new Request(`${webOrigin}/api/realtime/ticket`, { method: "POST", headers: { Origin: webOrigin } }));
    assert.equal(unauthenticated.status, 401);
  });

  await t.test("real Socket.IO transports authenticate trusted identities, upgrade and reject ticket replay", async (sockets) => {
    const { service, url } = await startRealService(sockets, schema);
    assert.equal((await fetch(`${url}/ready`)).status, 200);
    for (const [index, role] of (["admin", "student", "tutor", "parent_guardian"] as const).entries()) {
      const member = await seedMember(pool, role);
      const issued = await issueRealtimeTicket(pool, member, issuanceConfig);
      assert.equal(issued.kind, "issued");
      if (issued.kind !== "issued") return;
      const client = socketClient(sockets, url, issued.ticket, index % 2 ? "polling" : "websocket", webOrigin, index === 3);
      await connectSocket(client);
      assert(client.id);
      const trusted = service.io.sockets.sockets.get(client.id);
      assert(trusted);
      assert.equal(trusted.data.userId, member.userId);
      assert.equal(trusted.data.sessionId, member.sessionId);
      assert.equal(trusted.data.role, role);
      assert.deepEqual(new Set(trusted.rooms), new Set([trusted.id, getUserRoom(member.userId), getSessionRoom(member.sessionId)]));
      assert.equal(service.connections.isReady(trusted), true);
      assert.equal(service.connections.getUserConnectionCount(member.userId), 1);
      assert.equal(service.connections.getSessionConnectionCount(member.sessionId), 1);
      assert.deepEqual(Object.keys(trusted.data).sort(), ["authenticatedAt", "role", "sessionExpiresAt", "sessionId", "userId"]);
      assert.deepEqual(trusted.handshake.auth, {});
      assert.deepEqual(Object.keys(await client.timeout(2_000).emitWithAck("system:ping")).sort(), ["success", "timestamp"]);
      if (index === 3) await waitUntil(() => client.io.engine.transport.name === "websocket");
      const replay = socketClient(sockets, url, issued.ticket);
      await assert.rejects(connectSocket(replay), (error: unknown) => {
        assert(error instanceof Error && "data" in error);
        assert.deepEqual(error.data, { code: "AUTH_INVALID" });
        return true;
      });
    }
    const member = await seedMember(pool);
    const generated = await storedTicket(pool, member.sessionId);
    await assert.rejects(connectSocket(socketClient(sockets, url, generated.ticket, "websocket", "https://untrusted.example")));
    const allowed = socketClient(sockets, url, generated.ticket);
    await connectSocket(allowed);
    assert.equal((await allowed.timeout(2_000).emitWithAck("system:ping")).success, true);
  });

  await t.test("real authenticated user/session delivery and disconnection stay isolated across tabs and devices", async (sockets) => {
    const { service, url } = await startRealService(sockets, schema);
    const member = await seedMember(pool);
    const otherMember = await seedMember(pool, "parent_guardian");
    const mobileSession = randomUUID();
    await pool.query(`INSERT INTO session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, statement_timestamp()+interval '1 hour', $2, statement_timestamp(), $3)`, [mobileSession, randomUUID(), member.userId]);
    const clients = [
      socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket),
      socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket, "polling"),
      socketClient(sockets, url, (await storedTicket(pool, mobileSession)).ticket),
      socketClient(sockets, url, (await storedTicket(pool, otherMember.sessionId)).ticket),
    ];
    const received = clients.map(() => [] as string[]);
    clients.forEach((client, index) => client.on("test:private", (payload) => received[index].push(payload.value)));
    await Promise.all(clients.map(connectSocket));
    assert.equal(service.connections.getUserConnectionCount(member.userId), 3);
    assert.equal(service.connections.getSessionConnectionCount(member.sessionId), 2);
    assert.equal(service.connections.emitToUser(member.userId, "test:private", { value: "member-only" }), 3);
    assert.equal(service.connections.emitToSession(member.sessionId, "test:private", { value: "desktop-only" }), 2);
    await Promise.all(clients.map((client) => client.timeout(2_000).emitWithAck("system:ping")));
    assert.deepEqual(received, [["member-only", "desktop-only"], ["member-only", "desktop-only"], ["member-only"], []]);
    assert.equal(service.connections.disconnectSession(member.sessionId), 2);
    await waitUntil(() => !clients[0].connected && !clients[1].connected);
    assert.equal(clients[2].connected, true);
    assert.equal(clients[3].connected, true);
    assert.equal(service.connections.getUserConnectionCount(member.userId), 1);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM session WHERE id=$1', [member.sessionId])).rows[0].count, 1, "Transport disconnection must not revoke a Better Auth session");
    assert.equal(service.connections.disconnectUser(member.userId), 1);
    await waitUntil(() => !clients[2].connected);
    assert.equal(clients[3].connected, true);
    assert.equal(service.connections.getUserConnectionCount(member.userId), 0);
    assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom(member.userId)), false);
    assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom(mobileSession)), false);
  });

  await t.test("ticket expiry does not expire an established authenticated session", async (sockets) => {
    const { url } = await startRealService(sockets, schema);
    const member = await seedMember(pool);
    const generated = await storedTicket(pool, member.sessionId, 0.4);
    const client = socketClient(sockets, url, generated.ticket);
    await connectSocket(client);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(client.connected, true);
    assert.equal((await client.timeout(2_000).emitWithAck("system:ping")).success, true);
  });

  await t.test("periodic PostgreSQL validation revokes multiple tabs, preserves other sessions and handles renewal", async (sockets) => {
    const { service, url } = await startRealService(sockets, schema);
    const member = await seedMember(pool);
    const otherSession = randomUUID();
    await pool.query(`INSERT INTO session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, statement_timestamp()+interval '1 hour', $2, statement_timestamp(), $3)`, [otherSession, randomUUID(), member.userId]);
    const first = socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket);
    const second = socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket, "polling");
    const independent = socketClient(sockets, url, (await storedTicket(pool, otherSession)).ticket);
    await Promise.all([first, second, independent].map(connectSocket));
    assert(independent.id);
    const trusted = service.io.sockets.sockets.get(independent.id);
    assert(trusted);
    const oldExpiry = trusted.data.sessionExpiresAt;
    await pool.query(`UPDATE session SET "expiresAt"="expiresAt"+interval '1 hour' WHERE id=$1`, [otherSession]);
    await waitUntil(() => trusted.data.sessionExpiresAt > oldExpiry);
    await pool.query(`DELETE FROM session WHERE id=$1`, [member.sessionId]);
    await waitUntil(() => !first.connected && !second.connected);
    assert.equal(service.connections.getSessionConnectionCount(member.sessionId), 0);
    assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom(member.sessionId)), false);
    assert.equal(service.connections.getUserConnectionCount(member.userId), 1);
    assert.equal(independent.connected, true);
    await pool.query(`UPDATE "user" SET role='student' WHERE id=$1`, [member.userId]);
    await waitUntil(() => !independent.connected);
    assert.equal(service.connections.getUserConnectionCount(member.userId), 0);
    assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom(member.userId)), false);
    const shortSession = await seedMember(pool, "tutor", 0.4);
    const expiring = socketClient(sockets, url, (await storedTicket(pool, shortSession.sessionId)).ticket);
    await connectSocket(expiring);
    await waitUntil(() => !expiring.connected, 1_000);
  });

  await t.test("active bans and user deletion remove every affected application room", async (sockets) => {
    const { service, url } = await startRealService(sockets, schema);
    const unrelatedMember = await seedMember(pool);
    const unrelated = socketClient(sockets, url, (await storedTicket(pool, unrelatedMember.sessionId)).ticket);
    await connectSocket(unrelated);
    for (const restriction of ["ban", "delete"] as const) {
      const member = await seedMember(pool);
      const clients = [
        socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket),
        socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket, "polling"),
      ];
      await Promise.all(clients.map(connectSocket));
      if (restriction === "ban") await pool.query('UPDATE "user" SET banned=true WHERE id=$1', [member.userId]);
      else await pool.query('DELETE FROM "user" WHERE id=$1', [member.userId]);
      await waitUntil(() => clients.every((client) => !client.connected));
      assert.equal(service.connections.getUserConnectionCount(member.userId), 0);
      assert.equal(service.connections.getSessionConnectionCount(member.sessionId), 0);
      assert.equal(service.io.sockets.adapter.rooms.has(getUserRoom(member.userId)), false);
      assert.equal(service.io.sockets.adapter.rooms.has(getSessionRoom(member.sessionId)), false);
      assert.equal(unrelated.connected, true);
    }
  });

  await t.test("database authentication outages fail readiness and disconnect clients while health remains available", async (sockets) => {
    const { url } = await startRealService(sockets, schema);
    const member = await seedMember(pool);
    const client = socketClient(sockets, url, (await storedTicket(pool, member.sessionId)).ticket);
    await connectSocket(client);
    // Only the generated test schema is affected; public/developer tables are untouched.
    await pool.query(`ALTER TABLE session RENAME TO session_temporarily_unavailable`);
    try {
      assert.equal((await fetch(`${url}/health`)).status, 200);
      assert.equal((await fetch(`${url}/ready`)).status, 503);
      await waitUntil(() => !client.connected);
    } finally {
      await pool.query(`ALTER TABLE session_temporarily_unavailable RENAME TO session`);
    }
  });
});
