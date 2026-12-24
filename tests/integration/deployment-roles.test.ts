import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { promisify } from "node:util";
import { betterAuth } from "better-auth";
import { Client, Pool } from "pg";
import { consumeTicket } from "../../realtime/src/auth/consume-ticket";
import { validateSessions } from "../../realtime/src/auth/session-validator";
import { readinessQuery } from "../../realtime/src/database";
import { createRoomNotificationStore } from "../../realtime/src/notifications/room-store";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events";
import { parsePreflightArgs, runPreflight } from "../../shared/server/deployment-preflight";
import { runRoles } from "../../shared/server/deployment-role-plan";
import { hashRealtimeTicket } from "../../shared/server/realtime-ticket";
import { createAuthOptions } from "../../src/lib/auth-options";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import { issueRealtimeTicket } from "../../src/lib/realtime-ticket-store";
import { chatActorFor, chatTestDatabaseURL, seedChatMember } from "../chat-test-helpers";

const secret = () => randomBytes(32).toString("hex");
const execute = promisify(execFile);

test("fresh PostGIS database and independent LOGIN roles", { timeout: 120_000 }, async t => {
  const base = chatTestDatabaseURL();
  const suffix = randomUUID().replaceAll("-", "");
  const database = "provision_" + suffix, web = "web_" + suffix, rt = "rt_" + suffix, other = "other_" + suffix;
  const cluster = new Client({ connectionString: base });
  await cluster.connect();
  const url = new URL(base);
  url.pathname = "/" + database;
  const admin = new Pool({ connectionString: url.href, max: 2 });
  const env = { DATABASE_URL: url.href, NODE_ENV: "test", DB_ROLES_SCHEMA: "public",
    DB_ROLES_EXPECTED_DATABASE: database, DB_ROLES_WEB_ROLE: web, DB_ROLES_REALTIME_ROLE: rt };
  const logins: string[] = [], pools: Pool[] = [];
  let created = false;
  t.after(async () => {
    try {
      await Promise.all([...pools, admin].map(pool => pool.end()));
      if (created) await cluster.query(`DROP DATABASE "${database}"`);
      for (const role of logins) await cluster.query(`DROP ROLE "${role}"`);
    } finally { await cluster.end(); }
  });
  await cluster.query(`CREATE DATABASE "${database}"`);
  created = true;
  const login = async (role: string) => {
    const scoped = new URL(url);
    scoped.username = role;
    scoped.password = secret();
    await cluster.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${scoped.password}'`);
    logins.push(role);
    const pool = new Pool({ connectionString: scoped.href, max: 3 });
    pools.push(pool);
    return { pool, DATABASE_URL: scoped.href };
  };
  const apply = () => runRoles(["apply", "--confirm"], env);
  const verify = () => runRoles(["verify"], env);
  const childEnv = { ...process.env, ...env };
  const cli = async (mode: string, ...flags: string[]) => {
    const program = ["--import", "tsx", "scripts/database-roles.ts", mode, "--json", ...flags];
    const result = await execute(process.execPath, program, { env: childEnv }).then(
      ({ stdout }) => ({ stdout, code: 0 }), ({ stdout, code }) => ({ stdout, code }));
    assert(!result.stdout.includes(url.password) && !result.stdout.includes("postgresql:"));
    return { code: result.code, report: JSON.parse(result.stdout) as Awaited<ReturnType<typeof verify>> };
  };
  const before = await runPreflight(parsePreflightArgs(["--phase=before-migration", "--service=database"]), env);
  assert.equal(before.exitCode, 0);
  await execute(process.execPath, ["scripts/migrate.mjs"], { env: childEnv });
  const owner = await runPreflight(parsePreflightArgs(["--service=database"]), env);
  assert.equal(owner.exitCode, 0);
  // Exercise explicit grants even on a hardened cluster without default EXECUTE.
  await admin.query("REVOKE EXECUTE ON FUNCTION messaging_cleanup_sync_changes(text,integer), messaging_record_sync_change(), messaging_append_sync_change(text,text[],uuid), messaging_trim(text) FROM PUBLIC");
  const absent = await apply();
  assert.equal(absent.ok, false);
  assert.deepEqual(absent.roles.filter(r => r.issues.some(i => i.includes("Missing login"))).map(r => r.name), [web, rt]);
  const website = await login(web), realtime = await login(rt), observer = await login(other);
  const w = website.pool, r = realtime.pool;
  const snapshot = async () => (await admin.query(`SELECT
    (SELECT count(*) FROM "user") AS users, (SELECT count(*) FROM app_migration) AS migrations,
    (SELECT count(*) FROM chat_room) AS rooms,
    (SELECT md5(string_agg(rolpassword,',' ORDER BY rolname)) FROM pg_authid WHERE rolname=ANY($1)) AS passwords,
    has_column_privilege('public','"user"','email','SELECT') AS shared,
    has_column_privilege($2,'"user"','email','SELECT') AS unrelated`, [[web, rt], other])).rows[0];
  const clean = await snapshot();

  await t.test("target checks, missing grants, read-only CLI and contention", async () => {
    const plan = await cli("plan");
    assert.equal(plan.code, 0);
    assert(plan.report.roles.every(role => role.missing.length > 0));
    assert.deepEqual((await cli("plan")).report, plan.report);
    assert.equal((await cli("verify")).code, 1);
    assert.equal((await cli("apply")).code, 1);
    assert.equal((await runRoles(["plan"], { ...env, DB_ROLES_SCHEMA: "wrong" })).ok, false);
    assert.equal((await runRoles(["plan"], { ...env, DB_ROLES_EXPECTED_DATABASE: "wrong" })).ok, false);
    assert.equal((await runRoles(["plan"], { ...env, DB_ROLES_WEB_ROLE: url.username })).ok, false);
    await admin.query(`GRANT SELECT ON app_migration TO ${other}`);
    const limited = await runRoles(["apply", "--confirm"], { ...env, DATABASE_URL: observer.DATABASE_URL });
    assert(!limited.ok);
    assert.match(limited.roles[0].issues.join(), /cannot grant/);
    const lock = await admin.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT pg_advisory_xact_lock(816205422)");
      assert.match((await apply()).message, /deployment lock/);
    } finally { await lock.query("ROLLBACK"); lock.release(); }
    assert.deepEqual((await verify()).roles, plan.report.roles);
    assert.deepEqual(await snapshot(), clean);
  });

  await t.test("migration, object and role drift block the whole operation", async () => {
    await admin.query("ALTER TABLE app_migration RENAME TO missing_ledger");
    assert.match((await apply()).message, /ledger/);
    await admin.query("ALTER TABLE missing_ledger RENAME TO app_migration");
    await admin.query("UPDATE app_migration SET name='unknown' WHERE name LIKE '001%'");
    assert.match((await apply()).message, /migrations/);
    await admin.query("UPDATE app_migration SET name='001_auth.sql' WHERE name='unknown'");
    await admin.query("CREATE TABLE unexpected(id int)");
    assert.match((await apply()).message, /unexpected/);
    await admin.query("DROP TABLE unexpected");
    await admin.query(`ALTER ROLE ${rt} CREATEDB`);
    assert.match((await apply()).roles[1].issues.join(), /Elevated/);
    await admin.query(`ALTER ROLE ${rt} NOCREATEDB`);
    await admin.query(`ALTER TABLE message OWNER TO ${web}`);
    assert.match((await apply()).roles[0].issues.join(), /Owns TABLE message/);
    await admin.query("ALTER TABLE message OWNER TO CURRENT_USER");
  });

  await t.test("real failure after earlier grants rolls back the transaction", async () => {
    const prior = await verify();
    await admin.query(`CREATE SCHEMA fault;
      CREATE FUNCTION fault.fail_grant() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF has_column_privilege('${web}','"user"','email','SELECT') THEN
          RAISE EXCEPTION 'sensitive database detail';
        END IF;
      END $$;
      CREATE EVENT TRIGGER fail_grant ON ddl_command_end WHEN TAG IN ('GRANT') EXECUTE FUNCTION fault.fail_grant()`);
    try {
      const failed = await apply();
      assert.equal(failed.ok, false);
      assert.match(failed.message, /Database operation failed/);
      assert(!JSON.stringify(failed).includes("sensitive database detail"));
      assert.deepEqual((await verify()).roles, prior.roles);
    } finally { await admin.query("DROP EVENT TRIGGER fail_grant; DROP SCHEMA fault CASCADE"); }
  });

  await t.test("a failed postcondition also rolls back successful SQL", async () => {
    const prior = await verify();
    await admin.query(`CREATE SCHEMA fault;
      CREATE FUNCTION fault.undo_grant() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF has_table_privilege('${web}','app_migration','SELECT') THEN
          REVOKE SELECT ON app_migration FROM ${web};
        END IF;
      END $$;
      CREATE EVENT TRIGGER undo_grant ON ddl_command_end WHEN TAG IN ('GRANT') EXECUTE FUNCTION fault.undo_grant()`);
    try {
      const failed = await apply();
      assert.equal(failed.ok, false);
      assert.match(failed.message, /postconditions/);
      assert.deepEqual((await verify()).roles, prior.roles);
    } finally { await admin.query("DROP EVENT TRIGGER undo_grant; DROP SCHEMA fault CASCADE"); }
  });

  await t.test("apply, verify and idempotent reapply through the CLI", async () => {
    const applied = await cli("apply", "--confirm");
    assert.equal(applied.code, 0, applied.report.message);
    assert(applied.report.grants > 0);
    const verified = await cli("verify");
    assert.equal(verified.code, 0);
    assert(verified.report.roles.every(role => role.existing && !role.missing.length && !role.prohibited.length));
    assert.equal((await cli("plan")).report.roles.flatMap(role => role.missing).length, 0);
    const again = await cli("apply", "--confirm");
    assert.equal(again.code, 0);
    assert.equal(again.report.grants, 0);
    assert.deepEqual(await snapshot(), clean);
  });

  await t.test("missing table, column, sequence and function access is repairable", async () => {
    await admin.query(`REVOKE SELECT ON app_migration FROM ${web};
      REVOKE SELECT ("userId") ON session FROM ${rt};
      REVOKE USAGE ON SEQUENCE chat_room_moderation_change_sequence FROM ${web};
      REVOKE EXECUTE ON FUNCTION messaging_cleanup_sync_changes(text,integer) FROM ${rt}`);
    const failure = await verify();
    assert(!failure.ok);
    assert.deepEqual(failure.roles[0].missing, ["SELECT TABLE app_migration", "USAGE SEQUENCE chat_room_moderation_change_sequence"]);
    assert.deepEqual(failure.roles[1].missing, ["EXECUTE FUNCTION messaging_cleanup_sync_changes(text, integer)", "SELECT TABLE session.userId"]);
    assert.equal((await apply()).grants, 4);
  });

  await t.test("inherited, PUBLIC, delegated and direct excess access blocks apply", async () => {
    await admin.query(`GRANT SELECT(body) ON message TO ${other}; GRANT ${other} TO ${rt};
      GRANT SELECT(email) ON "user" TO PUBLIC; GRANT UPDATE(metadata) ON chat_room_audit_event TO ${web};
      GRANT SELECT(token) ON session TO ${rt}; GRANT SELECT(id) ON "user" TO ${rt} WITH GRANT OPTION`);
    const result = await apply();
    assert(!result.ok);
    assert.match(result.roles[1].issues.join(), /membership/);
    assert.match(result.roles[0].prohibited.join(), /audit_event.metadata/);
    for (const phrase of ["PUBLIC SELECT TABLE user.email", "session.token", "message.body", "Grant option"])
      assert(result.roles[1].prohibited.join().includes(phrase));
    await admin.query(`REVOKE ${other} FROM ${rt}; REVOKE SELECT(email) ON "user" FROM PUBLIC;
      REVOKE UPDATE(metadata) ON chat_room_audit_event FROM ${web}; REVOKE SELECT(token) ON session FROM ${rt};
      REVOKE GRANT OPTION FOR SELECT(id) ON "user" FROM ${rt}`);
    assert((await verify()).ok);
  });

  await t.test("both restricted production preflights and realtime readiness", async () => {
    for (const service of ["web", "realtime"] as const) {
      const report = await runPreflight(parsePreflightArgs([`--service=${service}`]), {
        DATABASE_URL: service === "web" ? website.DATABASE_URL : realtime.DATABASE_URL, NODE_ENV: "production",
        BETTER_AUTH_URL: "https://web.example.test", NEXT_PUBLIC_REALTIME_URL: "https://rt.example.test",
        BETTER_AUTH_SECRET: secret(), PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test",
      });
      assert.equal(report.exitCode, 0, JSON.stringify(report.checks.filter(check => check.status === "FAIL")));
    }
    assert.equal((await r.query(readinessQuery)).rows[0].permitted, true);
  });

  await t.test("Better Auth registration and session, ticket issuance, consumption and validation", async () => {
    const baseURL = "http://localhost:3000";
    const auth = betterAuth(createAuthOptions({ database: w, baseURL, secret: secret() }));
    const signup = await auth.api.signUpEmail({ headers: new Headers({ origin: baseURL }), asResponse: true,
      body: { name: "Synthetic tutor", email: `${randomUUID()}@example.test`, password: secret() } });
    assert.equal(signup.status, 200);
    const cookie = signup.headers.getSetCookie().map(item => item.split(";", 1)[0]).join("; ");
    const session = await auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true } });
    assert(session);
    await w.query('DELETE FROM "rateLimit" WHERE "lastRequest"<0');
    const identity = { sessionId: session.session.id, userId: session.user.id };
    const issued = await issueRealtimeTicket(w, identity, { ttlSeconds: 60, rateLimitPerMinute: 30 });
    assert(issued.kind === "issued");
    const hash = hashRealtimeTicket(issued.ticket);
    assert.equal((await consumeTicket(r, hash))?.userId, identity.userId);
    assert.equal(await consumeTicket(r, hash), null);
    assert.equal((await validateSessions(r, [identity.sessionId])).get(identity.sessionId)?.userId, identity.userId);
  });

  await t.test("restricted rooms, live routing, history, read state, moderation and transactional direct messages", async () => {
    const tutor = await seedChatMember(admin, { role: "tutor", tutorVerificationStatus: "verified" });
    const parent = await seedChatMember(admin, { role: "parent_guardian" });
    const o = await chatActorFor(tutor), v = await chatActorFor(parent);
    const core = createChatRoomRepository(w), config = { secret: secret() };
    const room = await core.createTutorRoom(o, { name: "Synthetic tuition", visibility: "public", status: "active" });
    const roomId = room.id;
    await core.joinRoom(v, { roomId });
    const routing = createRoomNotificationStore(r);
    assert((await routing.lookup(roomId, parent.userId, parent.sessionId))?.canSend);
    const listener = await r.connect();
    try {
      await listener.query("LISTEN tutorseekers_realtime");
      const received = once(listener, "notification", { signal: AbortSignal.timeout(5000) });
      const { message } = await core.persistMessage(o, { roomId, expectedGeneration: "0", body: "Synthetic message" });
      const [notification] = await received;
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      assert(parsed.ok && parsed.event.type === "chat.room.message_created");
      assert.equal(parsed.event.messageId, message.id);
      assert((await routing.lookup(parsed.event.roomId, parent.userId, parent.sessionId, parsed.event.messageId))?.messageVisible);
      const history = createRoomMessageRepository(w, config), unread = createRoomUnreadRepository(w, config);
      const { context } = await history.openShell(v, { roomId });
      assert.equal((await history.read(v, { roomId, context })).items[0].id, message.id);
      const snapshot = await unread.get(v, { roomId, context });
      assert.equal(snapshot.count, "1");
      assert.equal((await unread.advance(v, { roomId, context, markAll: snapshot.readToken! })).count, "0");
      const moderation = createRoomModerationRepository(w, { ...config, enabled: true });
      await moderation.report(v, { roomId, messageId: message.id, context,
        report: { category: "harassment", information: "Synthetic report", clientReportId: randomUUID() } });
      assert.equal((await w.query("SELECT count(*) FROM chat_room_message_report")).rows[0].count, "1");
    } finally { listener.release(true); }

    const direct = createMessagingRepository(w, { pushNotifications: { enabled: true }, emailNotifications: { enabled: true } });
    const initial = await direct.createConversation(v, { tutorUserId: tutor.userId, subject: "Synthetic enquiry", initialMessage: "Test lesson" });
    const conversationId = initial.conversation.id;
    const routed = await createMessagingNotificationStore(r).messageCreatedState(conversationId, initial.message.id);
    assert(routed?.participantUserIds.includes(tutor.userId));
    await direct.advanceReadPosition(o, { conversationId, sequence: initial.message.sequence });
    await r.query("SELECT messaging_cleanup_sync_changes(current_schema(), 10)");
  });

  await t.test("protected projections and unauthorised writes fail at PostgreSQL", async () => {
    for (const sql of [
      'SELECT email FROM "user"', "SELECT token FROM session", 'SELECT "accessToken" FROM account',
      "SELECT password FROM account", "SELECT body FROM message", "SELECT body FROM chat_room_message",
      'SELECT "protectedText" FROM chat_room_moderation_action', "SELECT information FROM chat_room_message_report",
      "SELECT * FROM chat_room_attachment", "SELECT * FROM chat_room_audit_event", "DELETE FROM chat_room WHERE false",
      "UPDATE session SET token=NULL WHERE false", "UPDATE messaging_sync_state SET version=0 WHERE false",
    ]) await assert.rejects(r.query(sql), { code: "42501" });
    for (const sql of [
      "DELETE FROM chat_room_audit_event WHERE false", "UPDATE chat_room_message SET body=NULL WHERE false",
      "DELETE FROM chat_room_member_moderation_operation WHERE false", "DELETE FROM chat_room_moderation_action WHERE false",
      "DELETE FROM message WHERE false", "UPDATE messaging_profile SET \"ageCategory\"=NULL WHERE false",
      "DELETE FROM push_notification_job WHERE false", "SELECT * FROM email_notification_batch",
    ]) await assert.rejects(w.query(sql), { code: "42501" });
    assert.equal((await admin.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND application_name='tutorseekers-role-provisioning'")).rows[0].count, "0");
  });
});
