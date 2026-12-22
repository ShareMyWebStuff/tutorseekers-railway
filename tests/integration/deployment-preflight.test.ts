import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Socket } from "node:net";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { readinessQuery } from "../../realtime/src/database";
import { chatActorFor, chatFixture, seedChatMember } from "../chat-test-helpers";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository";
import { createTutorRoomRepository } from "../../src/lib/chat-rooms/tutor-repository";
import { createRoomMembershipRepository } from "../../src/lib/chat-rooms/membership-repository";
import { createRoomInvitationRepository } from "../../src/lib/chat-rooms/invitation-repository";
import { webReadColumns, webWrites } from "../../shared/server/deployment-permissions";
import { deploymentCatalog } from "../../shared/server/deployment-catalog";
import { migrationSources, parsePreflightArgs, preflightClient, root, runPreflight, type Manifest } from "../../shared/server/deployment-preflight";

test("deployment preflight qualifies isolated catalog, roles, read-only execution and negative fixtures", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), source = await migrationSources();
  await f.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
  for (const name of source.names) await f.pool.query("INSERT INTO app_migration(name) VALUES($1)", [name]);
  const options = { ...parsePreflightArgs(["--service=database"]), schema: f.schema };
  const env = { DATABASE_URL: f.connectionString, BETTER_AUTH_SECRET: "x".repeat(32), BETTER_AUTH_URL: "http://localhost:3000", NEXT_PUBLIC_REALTIME_URL: "http://localhost:3001" };
  const command = (program: string[], databaseUrl: string, extraEnv: Readonly<Record<string, string | undefined>> = {}) => new Promise<{ code: number | null; output: string; errorOutput: string }>((done, fail) => {
    const child = spawn(process.execPath, program, { cwd: root, env: { ...process.env, ...env, ...extraEnv, DATABASE_URL: databaseUrl }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); let output = "", errorOutput = "";
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { errorOutput += data; }); child.on("error", fail); child.on("close", code => done({ code, output, errorOutput }));
  });
  const cli = (args: string[], databaseUrl: string) => command(["--import", "tsx", "scripts/deploy-preflight.ts", ...args], databaseUrl);
  const npmCli = [process.env.npm_execpath, resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), resolve(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js")].find((path): path is string => Boolean(path && existsSync(path)));
  assert(npmCli, "Installed npm CLI is required to verify supported command patterns");
  const npmPreflight = (args: string[], databaseUrl: string, extraEnv: Readonly<Record<string, string | undefined>> = {}, silent = false) => command([npmCli, "run", ...(silent ? ["--silent"] : []), "deploy:preflight", "--", ...args], databaseUrl,
    { ...extraEnv, REALTIME_LISTENER_DATABASE_URL: databaseUrl, WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false" });
  const healthy = await runPreflight(options, env); assert.equal(healthy.exitCode, 0, JSON.stringify(healthy.checks.filter(check => check.status === "FAIL")));
  const c = await f.pool.connect();
  try { const manifest: Manifest = JSON.parse(await readFile(resolve(root, "scripts/deployment-manifest.json"), "utf8")); assert.deepEqual(await deploymentCatalog(c, f.schema), manifest.catalog, "Regenerate the reference after adding/changing migrations."); }
  finally { c.release(); }
  const snapshot = async () => (await f.pool.query("SELECT count(*)::int AS count FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1", [f.schema])).rows;
  const before = await snapshot(); await runPreflight(options, env); assert.deepEqual(await snapshot(), before);
  await t.test("healthy web principal and enforced read-only writes", async () => {
    const web = await runPreflight({ ...options, service: "web" }, env); assert.equal(web.exitCode, 0, JSON.stringify(web.checks.filter(check => check.status === "FAIL")));
    const owner = await runPreflight({ ...options, service: "realtime" }, env);
    assert.equal(owner.exitCode, 0);
    assert.equal(owner.checks.find(check => check.id === "permissions.realtime-private")?.status, "WARNING");
    assert.match(owner.checks.find(check => check.id === "permissions.realtime-private")!.description, /cannot qualify production/);
    const override = new URL(f.connectionString); override.searchParams.set("statement_timeout", "0"); override.searchParams.set("query_timeout", "0"); override.searchParams.set("options", `-c search_path=${f.schema} -c default_transaction_read_only=off`);
    const client = preflightClient(override.toString()); await client.connect();
    try {
      assert.equal((await client.query("SHOW default_transaction_read_only")).rows[0].default_transaction_read_only, "on");
      assert.equal((await client.query("SHOW statement_timeout")).rows[0].statement_timeout, "5s");
      for (const sql of ["CREATE TABLE should_not_exist(id integer)", "INSERT INTO app_migration(name) VALUES('forbidden')", "DELETE FROM app_migration"]) await assert.rejects(client.query(sql), { code: "25006" });
      await assert.rejects(client.query("SELECT pg_sleep(6)"), { code: "57014" });
    } finally { await client.end(); }
    assert.deepEqual(await snapshot(), before);
  });
  await t.test("connection handshake timeout closes the stalled client", async () => {
    const sockets = new Set<Socket>(), server = createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
    try {
      const address = server.address(); assert(address && typeof address !== "string");
      const started = Date.now(), report = await runPreflight(options, { DATABASE_URL: `postgresql://fixture:fixture@127.0.0.1:${address.port}/test` });
      assert.equal(report.exitCode, 1); assert(Date.now() - started < 6500); assert.doesNotMatch(JSON.stringify(report), /fixture:fixture/);
    } finally { for (const socket of sockets) socket.destroy(); await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())); }
  });
  await t.test("arbitrarily named restricted web role and missing effective grant", async roles => {
    const role = `deploy_test_${f.schema.slice(-32)}`; assert.match(role, /^deploy_test_[a-f0-9]{32}$/);
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${f.schema}" TO "${role}"; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${f.schema}" TO "${role}"; REVOKE UPDATE,DELETE,TRUNCATE ON chat_room_audit_event,chat_room_moderation_action,chat_room_member_moderation_operation FROM "${role}"`);
      const url = new URL(f.connectionString); url.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
      const restrictedEnv = { ...env, DATABASE_URL: url.toString(), NODE_ENV: "production", BETTER_AUTH_URL: "https://web.example.test", NEXT_PUBLIC_REALTIME_URL: "https://realtime.example.test" };
      const good = await runPreflight({ ...options, service: "web" }, restrictedEnv); assert.equal(good.exitCode, 0, JSON.stringify(good.checks.filter(check => check.status === "FAIL")));
      for (const [table, operation] of [
        ["chat_room_admin_rate_limit", "INSERT"], ["chat_room_admin_rate_limit", "UPDATE"],
        ["chat_room_admin_create_request", "INSERT"], ["chat_room_member_rate_limit", "INSERT"],
        ["chat_room_member_rate_limit", "UPDATE"], ["chat_room_tutor_create_request", "INSERT"],
        ["chat_room_tutor_rate_limit", "INSERT"], ["chat_room_tutor_rate_limit", "UPDATE"],
        ["chat_room_invitation", "INSERT"], ["chat_room_invitation", "UPDATE"],
        ["chat_room_membership_request", "INSERT"], ["chat_room_membership_request", "UPDATE"],
        ["chat_room_workflow_rate_limit", "INSERT"], ["chat_room_workflow_rate_limit", "UPDATE"],
        ["chat_room_notification_preference", "DELETE"],
        ["chat_room_content_acceptance", "INSERT"], ["chat_room_content_acceptance", "DELETE"],
        ["chat_room_search_rate_limit", "INSERT"], ["chat_room_search_rate_limit", "UPDATE"],
      ]) await roles.test(`R28 ${table} missing ${operation}`, async () => {
        await f.pool.query(`REVOKE ${operation} ON "${table}" FROM "${role}"`);
        try {
          const report = await runPreflight({ ...options, service: "web" }, restrictedEnv);
          assert.equal(report.exitCode, 1);
          assert.equal(report.automatedResult, "FAIL");
          assert(report.checks.some(check => check.id === `permissions.web-write.${table}` && check.status === "FAIL"));
        } finally { await f.pool.query(`GRANT ${operation} ON "${table}" TO "${role}"`); }
        assert.equal((await runPreflight({ ...options, service: "web" }, restrictedEnv)).exitCode, 0);
      });
      await f.pool.query(`GRANT UPDATE("reasonCode") ON chat_room_member_moderation_operation TO "${role}"`);
      const mutableReceipt = await runPreflight({ ...options, service: "web" }, restrictedEnv);
      assert(mutableReceipt.checks.some(check => check.id === "permissions.append-only" && check.status === "FAIL"));
      await f.pool.query(`REVOKE UPDATE("reasonCode") ON chat_room_member_moderation_operation FROM "${role}"`);
      await f.pool.query(`REVOKE UPDATE ON chat_room_posting_mute FROM "${role}"`);
      const bad = await runPreflight({ ...options, service: "web" }, restrictedEnv); assert.equal(bad.exitCode, 1); assert(bad.checks.some(check => check.id === "permissions.posting-update" && check.status === "FAIL"));
      const rt = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
      assert.equal(rt.exitCode, 1); assert(rt.checks.some(check => check.id === "permissions.realtime-private" && check.status === "FAIL"));
      // Reset only this fresh fixture role's grants, then use the established
      // foundation column matrix and canonical chat-readiness decision columns.
      await f.pool.query(`DROP OWNED BY "${role}"; GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"; GRANT SELECT ON app_migration TO "${role}"`);
      const reads: Record<string, Set<string>> = {};
      const foundation: Record<string, string[]> = {
        user: ["id", "role", "banned", "banExpires"], session: ["id", "userId", "expiresAt"],
        realtime_auth_ticket: ["ticketHash", "sessionId", "expiresAt"], realtime_ticket_rate_limit: ["sessionId", "windowExpiresAt"],
        message: ["id", "conversationId", "senderIdentityId", "sequence"], conversation: ["id", "status", "conversationType", "createdByIdentityId", "receiptPolicyGeneration"],
        conversation_participant: ["conversationId", "identityId", "participantType", "status", "leftAt", "lastReadSequence"],
        messaging_identity: ["id", "userId"], messaging_profile: ["userId", "ageCategory", "tutorVerificationStatus", "messagingStatus"],
        guardian_student: ["guardianIdentityId", "studentIdentityId", "status", "verifiedAt", "revokedAt"], user_block: ["blockerIdentityId", "blockedIdentityId"],
        messaging_sync_state: ["userId", "version", "retainedThrough"], messaging_sync_change: ["userId", "version", "kind", "conversationId", "createdAt"],
        account_presence_preference: ["userId", "shareOnlinePresence", "sendReadReceipts", "version"], conversation_receipt: ["conversationId", "identityId", "policyGeneration", "deliveredRanges"],
      };
      for (const [table, columns] of Object.entries(foundation)) reads[table] = new Set(columns);
      const columns = (await f.pool.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=$1", [f.schema])).rows;
      for (const pair of readinessQuery.matchAll(/\('([^']+)','([^']+)'\)/g)) {
        const table = pair[1].replaceAll('"', ''), column = pair[2];
        if (columns.some(value => value.table_name === table && value.column_name === column)) (reads[table] ??= new Set()).add(column);
      }
      for (const [table, fields] of Object.entries(reads)) await f.pool.query(`GRANT SELECT (${[...fields].map(field => `"${field}"`).join(",")}) ON "${table}" TO "${role}"`);
      await f.pool.query(`GRANT DELETE ON realtime_auth_ticket,realtime_ticket_rate_limit,messaging_sync_change TO "${role}"; GRANT UPDATE("retainedThrough") ON messaging_sync_state TO "${role}"; GRANT EXECUTE ON FUNCTION messaging_cleanup_sync_changes(text,integer) TO "${role}"`);
      const rtGood = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
      assert.equal(rtGood.exitCode, 0, JSON.stringify(rtGood.checks.filter(check => check.status === "FAIL")));
      const rtCommand = await npmPreflight(["--phase=after-migration", "--service=realtime", `--schema=${f.schema}`], restrictedEnv.DATABASE_URL, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
      assert.equal(rtCommand.code, 0, rtCommand.output); assert.match(rtCommand.output, /Automated result: PASS/);
      for (const [table, column] of [
        ["chat_room_moderation_action", "protectedText"], ["chat_room_moderation_action", "reasonCode"],
        ["chat_room_message_report", "information"],
        ["chat_room_content_acceptance", "messageId"], ["chat_room_content_acceptance", "fingerprint"],
        ["chat_room_search_rate_limit", "userId"],
        ["chat_room_posting_mute", "reasonCode"], ["chat_room_posting_mute", "revokedByIdentityId"],
        ["chat_room_member_moderation_operation", "protectedNotes"], ["chat_room_member_moderation_operation", "requestFingerprint"],
        ["chat_room_message", "mentionSpans"], ["chat_room_message", "replyToMessageId"], ["chat_room_message", "body"], ["chat_room_message", "clientMessageId"],
        ["message", "body"],
        ["chat_room_restriction", "imposedByIdentityId"], ["chat_room_audit_event", "metadata"],
        ["chat_room_moderation_case", "category"], ["chat_room_moderation_case", "assignedIdentityId"],
        ["chat_room_attachment","checksum"], ["chat_room_message","attachmentIds"], ["chat_room_message_revision","body"], ["chat_room_message_bookmark","ownerIdentityId"], ["chat_room_message_reaction","reactionCode"], ["chat_room_message_moderation", "removalActionId"], ["chat_room_admin_create_request", "payload"],
        ["session", "token"], ["session", "ipAddress"], ["user", "email"], ["user", "banReason"],
        ["account", "password"], ["account", "accessToken"], ["verification", "value"],
      ]) await roles.test(`R27 protected ${table}.${column}`, async () => {
        await f.pool.query(`GRANT SELECT("${column}") ON "${table}" TO "${role}"`);
        try {
          const report = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
          assert.equal(report.exitCode, 1);
          assert.equal(report.automatedResult, "FAIL");
          assert(report.checks.some(check => check.id === "permissions.realtime-private" && check.status === "FAIL"));
          assert(JSON.stringify(report).includes(table), "Sanitized output identifies the affected object");
          if (column === "protectedText") {
            const command = await npmPreflight(["--service=realtime", `--schema=${f.schema}`, "--json"], restrictedEnv.DATABASE_URL, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" }, true);
            assert.equal(command.code, 1); assert.equal(JSON.parse(command.output).automatedResult, "FAIL");
          }
        } finally { await f.pool.query(`REVOKE SELECT("${column}") ON "${table}" FROM "${role}"`); }
        assert.equal((await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" })).exitCode, 0);
      });
      for (const table of ["chat_room_moderation_action", "chat_room_message_report", "chat_room_member_moderation_operation", "account"]) await roles.test(`R27 table SELECT ${table}`, async () => {
        await f.pool.query(`GRANT SELECT ON "${table}" TO "${role}"`);
        try {
          const report = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
          assert.equal(report.exitCode, 1); assert.equal(report.checks.find(check => check.id === "permissions.realtime-private")?.status, "FAIL");
        } finally {
          await f.pool.query(`REVOKE SELECT ON "${table}" FROM "${role}"`);
          if (reads[table]) await f.pool.query(`GRANT SELECT(${[...reads[table]].map(column => `"${column}"`).join(",")}) ON "${table}" TO "${role}"`);
        }
        assert.equal((await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" })).exitCode, 0);
      });
      await roles.test("R27 PUBLIC and inherited effective SELECT", async () => {
        const group = `deploy_group_${f.schema.slice(-32)}`;
        const check = () => runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
        await f.pool.query(`GRANT SELECT(information) ON chat_room_message_report TO PUBLIC`);
        try { assert.equal((await check()).exitCode, 1); }
        finally { await f.pool.query(`REVOKE SELECT(information) ON chat_room_message_report FROM PUBLIC`); }
        assert.equal((await check()).exitCode, 0);
        await f.pool.query(`CREATE ROLE "${group}" NOLOGIN; GRANT SELECT("protectedText") ON chat_room_moderation_action TO "${group}"; GRANT "${group}" TO "${role}" WITH INHERIT TRUE`);
        try { const report = await check(); assert.equal(report.exitCode, 1); assert.equal(report.checks.find(check => check.id === "permissions.realtime-private")?.status, "FAIL"); }
        finally { await f.pool.query(`REVOKE "${group}" FROM "${role}"; DROP OWNED BY "${group}"; DROP ROLE "${group}"`); }
        assert.equal((await check()).exitCode, 0);
      });
      for (const [privilege, column, table, checkId] of [
        ["SELECT", "reasonCode", "chat_room_member_moderation_operation", "permissions.realtime-private"],
        ["UPDATE", "expiresAt", "chat_room_posting_mute", "permissions.realtime-writes"],
      ]) {
        await f.pool.query(`GRANT ${privilege}("${column}") ON "${table}" TO "${role}"`);
        const excessive = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
        assert(excessive.checks.some(check => check.id === checkId && check.status === "FAIL"), "Column-only excess privileges must not escape table-level checks");
        await f.pool.query(`REVOKE ${privilege}("${column}") ON "${table}" FROM "${role}"`);
      }
      await f.pool.query(`REVOKE SELECT("expiresAt") ON chat_room_posting_mute FROM "${role}"`);
      const rtMissing = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
      assert.equal(rtMissing.exitCode, 1);
    } finally { await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`); }
  });
  await t.test("R28 column grants qualify actual creation and rate-limit operations", async () => {
    const role = `deploy_columns_${f.schema.slice(-32)}`, manifest: Manifest = JSON.parse(await readFile(resolve(root, "scripts/deployment-manifest.json"), "utf8"));
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN; GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"; GRANT SELECT ON app_migration TO "${role}"; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${f.schema}" TO "${role}"`);
    const roleUrl = new URL(f.connectionString); roleUrl.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
    const pool = new Pool({ connectionString: roleUrl.toString() });
    try {
      for (const [key] of Object.entries(manifest.catalog).filter(([key]) => key.startsWith("table:"))) {
        const table = key.slice(6), columns = webReadColumns[table] ?? Object.keys(manifest.catalog).filter(key => key.startsWith(`column:${table}.`)).map(key => key.slice(table.length + 8));
        await f.pool.query(`GRANT SELECT(${columns.map(column => `"${column}"`).join(",")}) ON "${table}" TO "${role}"`);
      }
      for (const [table, writes] of Object.entries(webWrites)) {
        for (const [operation, columns] of [["INSERT", writes.insert], ["UPDATE", writes.update ?? []]] as const) if (columns.length) await f.pool.query(`GRANT ${operation}(${columns.map(column => `"${column}"`).join(",")}) ON "${table}" TO "${role}"`);
        if (writes.delete) await f.pool.query(`GRANT DELETE ON "${table}" TO "${role}"`);
      }
      // Separate foundation/auth privileges isolate the chat column inventory.
      const otherTables = (await f.pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename NOT LIKE 'chat_%' AND tablename<>'account_group_notification_preference'", [f.schema])).rows;
      for (const { tablename } of otherTables) await f.pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON "${tablename}" TO "${role}"`);
      const roleEnv = { ...env, DATABASE_URL: roleUrl.toString(), NODE_ENV: "production", BETTER_AUTH_URL: "https://web.example.test", NEXT_PUBLIC_REALTIME_URL: "https://realtime.example.test" };
      const check = () => runPreflight({ ...options, service: "web" }, roleEnv);
      const healthy = await check(); assert.equal(healthy.exitCode, 0, JSON.stringify(healthy.checks.filter(check => check.status === "FAIL")));
      const webCommand = await npmPreflight(["--phase=after-migration", "--service=web", `--schema=${f.schema}`], roleUrl.toString(), roleEnv);
      assert.equal(webCommand.code, 0, webCommand.output); assert.match(webCommand.output, /Automated result: PASS/);
      const webJson = await npmPreflight(["--phase=after-migration", "--service=web", `--schema=${f.schema}`, "--json"], roleUrl.toString(), roleEnv, true);
      assert.equal(webJson.code, 0, webJson.output); assert.equal(JSON.parse(webJson.output).automatedResult, "PASS");
      const admin = await chatActorFor(await seedChatMember(f.pool, { role: "admin", noProfile: true }));
      const tutor = await chatActorFor(await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }));
      const member = await chatActorFor(await seedChatMember(f.pool));
      const administration = createChatRoomAdminRepository(pool), teaching = createTutorRoomRepository(pool), membership = createRoomMembershipRepository(pool), invitations = createRoomInvitationRepository(pool);
      for (let turn = 0; turn < 2; turn++) {
        assert.equal((await administration.rateLimit(admin, { action: "admin-write" })).allowed, true);
        assert.equal((await teaching.rateLimit(tutor, { action: "tutor-write" })).allowed, true);
        assert.equal((await membership.rateLimit(member)).allowed, true);
        assert.equal((await invitations.rateLimit(member, { action: "workflow-read" })).allowed, true);
      }
      await administration.createPlatformRoom(admin, { requestId: randomUUID(), name: "Disposable permission room", status: "draft", visibility: "private" });
      await teaching.createOwnedTutorRoom(tutor, { requestId: randomUUID(), name: "Disposable teaching room", status: "draft" });
      for (const [table, operation, column] of [
        ["chat_room_admin_rate_limit", "UPDATE", "requestCount"], ["chat_room_invitation", "UPDATE", "status"],
        ["chat_room_member", "UPDATE", "lastReadSequence"], ["chat_room_posting_mute", "INSERT", "reasonCode"],
        ["chat_room_content_acceptance", "UPDATE", "messageId"],
        ["chat_room_search_rate_limit", "UPDATE", "requestCount"],
        ["chat_room_moderation_case", "UPDATE", "category"], ["chat_room_audit_event","INSERT","pinMessageId"], ["chat_room_attachment","UPDATE","status"], ["chat_room_message","INSERT","attachmentIds"], ["chat_room_message_revision","INSERT","body"], ["chat_room_message_bookmark","UPDATE","active"], ["chat_room_message_reaction","INSERT","revision"], ["chat_room_message_reaction","UPDATE","active"], ["chat_room_message_pin", "INSERT", "revision"], ["chat_room_message_pin", "UPDATE", "active"], ["chat_room_message", "INSERT", "mentionSpans"], ["chat_room_message", "INSERT", "replyToMessageId"],
      ]) {
        await f.pool.query(`REVOKE ${operation}("${column}") ON "${table}" FROM "${role}"`);
        try {
          const report = await check(); assert.equal(report.exitCode, 1);
          assert.equal(report.checks.find(check => check.id === `permissions.web-write.${table}`)?.status, "FAIL");
          if (table === "chat_room_admin_rate_limit") await assert.rejects(administration.rateLimit(admin, { action: "admin-write" }));
          if (table === "chat_room_admin_rate_limit") {
            const command = await npmPreflight(["--service=web", `--schema=${f.schema}`, "--json"], roleUrl.toString(), roleEnv, true);
            assert.equal(command.code, 1); assert.equal(JSON.parse(command.output).automatedResult, "FAIL");
          }
        } finally { await f.pool.query(`GRANT ${operation}("${column}") ON "${table}" TO "${role}"`); }
        assert.equal((await check()).exitCode, 0);
      }
    } finally { await pool.end(); await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`); }
  });
  for (const [name, sql] of [
    ["missing protection retirement", "DROP TRIGGER chat_room_retire_protected_pin ON chat_room_moderation_case"],
    ["missing attachment outcome trigger", "DROP TRIGGER chat_attachment_record_failure ON chat_room_attachment"],
    ["missing failure window index", "DROP INDEX chat_attachment_recent_failure"],
    ["missing attachment guard", "DROP TRIGGER chat_attachment_guard ON chat_room_attachment"],
    ["missing revision guard", "DROP TRIGGER chat_room_revision_guard ON chat_room_message_revision"],
    ["missing report version guard", "DROP TRIGGER chat_room_report_revision_guard ON chat_room_message_report"],
    ["missing bookmark guard", "DROP TRIGGER chat_room_guard_active_bookmark ON chat_room_message_bookmark"],
    ["missing protected bookmark retirement", "DROP TRIGGER chat_room_retire_protected_bookmarks ON chat_room_moderation_case"],
    ["missing reaction guard", "DROP TRIGGER chat_room_guard_active_reaction ON chat_room_message_reaction"],
    ["missing reaction eligibility publication", "CREATE OR REPLACE FUNCTION chat_room_retire_reactions() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END $$"],
    ["missing protected reaction retirement", "DROP TRIGGER chat_room_retire_protected_reactions ON chat_room_moderation_case"],
    ["missing protected pin guard", "DROP TRIGGER chat_room_active_pin_guard ON chat_room_message_pin"],
    ["missing pin retirement guard", "DROP TRIGGER chat_room_retire_removed_pin ON chat_room_message_moderation"],
    ["missing mention guard", "DROP TRIGGER chat_room_message_mentions_guard ON chat_room_message"],
    ["missing reply guard", "DROP TRIGGER chat_room_message_reply_guard ON chat_room_message"],
    ["missing trigger", "DROP TRIGGER chat_room_000_posting_message_guard ON chat_room_message"],
    ["disabled trigger", "ALTER TABLE chat_room_posting_mute DISABLE TRIGGER chat_room_posting_mute_guard"],
    ["wrong function", "DROP TRIGGER chat_room_posting_mute_changed ON chat_room_posting_mute; CREATE TRIGGER chat_room_posting_mute_changed AFTER INSERT OR UPDATE ON chat_room_posting_mute FOR EACH ROW EXECUTE FUNCTION chat_room_live_membership_changed()"],
    ["wrong relation", "DROP TRIGGER chat_room_posting_mute_changed ON chat_room_posting_mute; CREATE TRIGGER chat_room_posting_mute_changed AFTER INSERT OR UPDATE ON chat_room_member FOR EACH ROW EXECUTE FUNCTION chat_room_live_posting_changed()"],
    ["missing table", "ALTER TABLE chat_room_posting_mute RENAME TO missing_posting_mute"],
    ["missing column", 'ALTER TABLE chat_room_posting_mute RENAME COLUMN "expiresAt" TO missing_expiry'],
    ["missing function", "ALTER FUNCTION chat_room_live_posting_changed() RENAME TO missing_posting_notification"],
    ["missing index", "DROP INDEX chat_room_posting_mute_effective_idx"],
    ["history gap", "DELETE FROM app_migration WHERE name LIKE '029_%'"],
    ["missing unread-limit constraint", "ALTER TABLE chat_room_message_rate_limit DROP CONSTRAINT chat_room_message_rate_limit_action_check"],
    ["changed targeted membership publisher", "CREATE OR REPLACE FUNCTION chat_room_publish_live_change(kind text,room_id uuid,message_id uuid DEFAULT NULL,user_id text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$"],
    ["disabled preference enforcement", "ALTER TABLE chat_room_notification_preference DISABLE TRIGGER chat_room_notification_preference_guard"],
    ["disabled removal enforcement", "ALTER TABLE chat_room_message_moderation DISABLE TRIGGER chat_room_message_moderation_guard"],
    ["disabled operation receipt enforcement", "ALTER TABLE chat_room_member_moderation_operation DISABLE TRIGGER chat_room_member_moderation_operation_guard"],
    ["wrong trigger operations", "DROP TRIGGER chat_room_posting_mute_changed ON chat_room_posting_mute; CREATE TRIGGER chat_room_posting_mute_changed AFTER DELETE ON chat_room_posting_mute FOR EACH ROW EXECUTE FUNCTION chat_room_live_posting_changed()"],
    ["missing ledger timestamps", "ALTER TABLE app_migration DROP COLUMN applied_at"],
    ["malformed ledger timestamps", "ALTER TABLE app_migration ALTER COLUMN applied_at DROP DEFAULT; ALTER TABLE app_migration ALTER COLUMN applied_at TYPE text USING applied_at::text"],
    ["infinite ledger timestamps", "UPDATE app_migration SET applied_at='infinity'"],
    ["null ledger timestamps", "ALTER TABLE app_migration ALTER COLUMN applied_at DROP NOT NULL; UPDATE app_migration SET applied_at=NULL"],
  ]) await t.test(name, async () => {
    const broken = await chatFixture(undefined);
    try {
      await broken.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
      for (const migration of source.names) await broken.pool.query("INSERT INTO app_migration(name) VALUES($1)", [migration]);
      await broken.pool.query(sql);
      const report = await runPreflight({ ...options, schema: broken.schema }, { DATABASE_URL: broken.connectionString });
      assert.equal(report.exitCode, 1, `${name} must fail the real preflight`);
      assert(report.checks.some(check => check.status === "FAIL"));
    } finally { await broken.close(); }
  });
  await t.test("supported before migration and pending after migration", async () => {
    const pre = await chatFixture(t, { through016: true }); await pre.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    for (const name of source.names.filter(name => name < "017_")) await pre.pool.query("INSERT INTO app_migration(name) VALUES($1)", [name]);
    const before = await runPreflight({ ...options, schema: pre.schema, phase: "before-migration" }, { DATABASE_URL: pre.connectionString }); assert.equal(before.exitCode, 0);
    const beforeCommand = await cli(["--service=database", "--phase=before-migration", `--schema=${pre.schema}`, "--json"], pre.connectionString);
    assert.equal(beforeCommand.code, 0, beforeCommand.output);
    assert(JSON.parse(beforeCommand.output).checks.some((check: { id: string; status: string }) => check.id === "migrations.pending" && check.status === "WARNING"));
    const npmBefore = await npmPreflight(["--phase=before-migration", "--service=database", `--schema=${pre.schema}`], pre.connectionString);
    assert.equal(npmBefore.code, 0, npmBefore.output); assert.match(npmBefore.output, /WARNING migrations.pending/);
    const after = await runPreflight({ ...options, schema: pre.schema }, { DATABASE_URL: pre.connectionString }); assert.equal(after.exitCode, 1); assert(after.checks.some(check => check.id === "migrations.pending" && check.status === "FAIL"));
    const migrated = await command(["scripts/migrate.mjs"], pre.connectionString); assert.equal(migrated.code, 0, migrated.output);
    const completed = await runPreflight({ ...options, schema: pre.schema }, { DATABASE_URL: pre.connectionString });
    assert.equal(completed.exitCode, 0);
    assert.equal(completed.checks.find(check => check.id === "migrations.order-evidence")?.status, "UNVERIFIED", "Actual migration-runner transaction timestamp groups remain supported");
  });
  await t.test("actual CLI JSON, exit codes and bounded connection failure", async () => {
    const ok = await cli(["--service=database", `--schema=${f.schema}`, "--json"], f.connectionString); assert.equal(ok.code, 0, ok.output); assert.equal(JSON.parse(ok.output).automatedResult, "PASS");
    const absentEnv = await command([`--env-file-if-exists=${resolve(tmpdir(), `deployment-absent-${randomUUID()}.env`)}`, "--import", "tsx", "scripts/deploy-preflight.ts", "--service=database", `--schema=${f.schema}`, "--json"], f.connectionString);
    assert.equal(absentEnv.code, 0); assert.equal(JSON.parse(absentEnv.output).automatedResult, "PASS");
    assert.match(absentEnv.errorOutput, /not found/, "Optional env-file diagnostics stay separate from machine-readable stdout");
    const npmAfter = await npmPreflight(["--phase=after-migration", "--service=database", `--schema=${f.schema}`], f.connectionString);
    assert.equal(npmAfter.code, 0, npmAfter.output); assert.match(npmAfter.output, /Automated result: PASS/);
    const badArgs = await cli(["--apply", "--json"], f.connectionString); assert.equal(badArgs.code, 2); assert.equal(JSON.parse(badArgs.output).exitCode, 2);
    const down = await cli(["--service=database", "--json"], "postgresql://private:secret@127.0.0.1:1/missing"); assert.equal(down.code, 1); assert.doesNotMatch(down.output + down.errorOutput, /private:secret/);
  });
  await t.test("R29 demonstrable migration chronology inversion", async () => {
    const original = (await f.pool.query<{ name: string; timestamp: string }>('SELECT name,applied_at::text AS timestamp FROM app_migration')).rows;
    try {
      await f.pool.query("UPDATE app_migration SET applied_at='2026-01-01T00:00:00Z'");
      await f.pool.query("UPDATE app_migration SET applied_at='2026-01-01T00:01:00Z' WHERE name=$1", [source.names[0]]);
      const report = await runPreflight(options, env);
      assert.equal(report.exitCode, 1);
      assert(report.checks.some(check => check.id === "migrations.order" && check.status === "FAIL"));
    } finally { for (const row of original) await f.pool.query("UPDATE app_migration SET applied_at=$2::timestamptz WHERE name=$1", [row.name, row.timestamp]); }
  });
  for (const [name, timestamps, valid, limited] of [
    ["sequential", ["2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z"], true, false],
    ["partial inversion", ["2026-01-01T00:00:00Z", "2026-01-01T00:02:00Z", "2026-01-01T00:01:00Z"], false, false],
    ["one transaction", ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"], true, true],
    ["valid transaction groups", ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z", "2026-01-01T00:01:00Z"], true, true],
    ["reversed transaction groups", ["2026-01-01T00:02:00Z", "2026-01-01T00:02:00Z", "2026-01-01T00:01:00Z", "2026-01-01T00:01:00Z"], false, true],
    ["sub-millisecond precision", ["2026-01-01T00:00:00.000002Z", "2026-01-01T00:00:00.000001Z"], false, false],
    ["equivalent timezone offsets", ["2026-01-01T01:00:00+01:00", "2025-12-31T19:00:00-05:00"], true, true],
  ] as const) await t.test(`R29 PostgreSQL ${name}`, async () => {
    const original = (await f.pool.query<{ name: string; timestamp: string }>('SELECT name,applied_at::text AS timestamp FROM app_migration')).rows;
    try {
      await f.pool.query("UPDATE app_migration SET applied_at='2026-01-01T00:00:00Z'::timestamptz+(array_position($1::text[],name)-1)*interval '1 minute'", [source.names]);
      for (let index = 0; index < timestamps.length; index++) await f.pool.query("UPDATE app_migration SET applied_at=$2::timestamptz WHERE name=$1", [source.names[index], timestamps[index]]);
      const report = await runPreflight(options, env); assert.equal(report.exitCode, valid ? 0 : 1);
      assert.equal(report.checks.find(check => check.id === "migrations.order")?.status, valid ? "PASS" : "FAIL");
      assert.equal(report.checks.find(check => check.id === "migrations.order-evidence")?.status, limited ? "UNVERIFIED" : "PASS");
      const json = await cli(["--service=database", `--schema=${f.schema}`, "--json"], f.connectionString);
      assert.equal(json.code, valid ? 0 : 1); assert.equal(JSON.parse(json.output).checks.find((check: { id: string }) => check.id === "migrations.order").status, valid ? "PASS" : "FAIL");
      const human = await cli(["--service=database", `--schema=${f.schema}`], f.connectionString); assert.match(human.output, /migrations.order/);
    } finally { for (const row of original) await f.pool.query("UPDATE app_migration SET applied_at=$2::timestamptz WHERE name=$1", [row.name, row.timestamp]); }
  });
  await t.test("R29 empty ledger before and after migration", async () => {
    const empty = await chatFixture(t); await empty.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    assert.equal((await runPreflight({ ...options, schema: empty.schema, phase: "before-migration" }, { DATABASE_URL: empty.connectionString })).exitCode, 0);
    assert.equal((await runPreflight({ ...options, schema: empty.schema }, { DATABASE_URL: empty.connectionString })).exitCode, 1);
  });
  const clients = await f.pool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND application_name='tutorseekers-deployment-preflight'");
  assert.equal(clients.rows[0].count, 0, "Successful and failed preflight clients must all be released.");
  assert.deepEqual((await f.pool.query("SELECT name FROM app_migration ORDER BY name")).rows.map(row => row.name), source.names, "Read-only preflight preserves migration data.");
});
