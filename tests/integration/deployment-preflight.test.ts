import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Socket } from "node:net";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { readinessQuery } from "../../realtime/src/database";
import { chatFixture } from "../chat-test-helpers";
import { deploymentCatalog } from "../../shared/server/deployment-catalog";
import { migrationSources, parsePreflightArgs, preflightClient, root, runPreflight, type Manifest } from "../../shared/server/deployment-preflight";

test("deployment preflight qualifies isolated catalog, roles, read-only execution and negative fixtures", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), source = await migrationSources();
  await f.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY,applied_at timestamptz DEFAULT now())");
  for (const name of source.names) await f.pool.query("INSERT INTO app_migration(name) VALUES($1)", [name]);
  const options = { ...parsePreflightArgs(["--service=database"]), schema: f.schema };
  const env = { DATABASE_URL: f.connectionString, BETTER_AUTH_SECRET: "x".repeat(32), BETTER_AUTH_URL: "http://localhost:3000", NEXT_PUBLIC_REALTIME_URL: "http://localhost:3001" };
  const cli = (args: string[], databaseUrl: string) => new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/deploy-preflight.ts", ...args], { cwd: root, env: { ...process.env, ...env, DATABASE_URL: databaseUrl }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); let output = "";
    child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; }); child.on("error", fail); child.on("close", code => done({ code, output }));
  });
  const healthy = await runPreflight(options, env); assert.equal(healthy.exitCode, 0, JSON.stringify(healthy.checks.filter(check => check.status === "FAIL")));
  const c = await f.pool.connect();
  try { const manifest: Manifest = JSON.parse(await readFile(resolve(root, "scripts/deployment-manifest.json"), "utf8")); assert.deepEqual(await deploymentCatalog(c, f.schema), manifest.catalog, "Regenerate the reference after adding/changing migrations."); }
  finally { c.release(); }
  const snapshot = async () => (await f.pool.query("SELECT count(*)::int AS count FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1", [f.schema])).rows;
  const before = await snapshot(); await runPreflight(options, env); assert.deepEqual(await snapshot(), before);
  await t.test("healthy web principal and enforced read-only writes", async () => {
    const web = await runPreflight({ ...options, service: "web" }, env); assert.equal(web.exitCode, 0, JSON.stringify(web.checks.filter(check => check.status === "FAIL")));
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
  await t.test("arbitrarily named restricted web role and missing effective grant", async () => {
    const role = `deploy_test_${f.schema.slice(-32)}`; assert.match(role, /^deploy_test_[a-f0-9]{32}$/);
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${f.schema}" TO "${role}"; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${f.schema}" TO "${role}"; REVOKE UPDATE,DELETE,TRUNCATE ON chat_room_audit_event,chat_room_moderation_action,chat_room_member_moderation_operation FROM "${role}"`);
      const url = new URL(f.connectionString); url.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
      const restrictedEnv = { ...env, DATABASE_URL: url.toString(), NODE_ENV: "production", BETTER_AUTH_URL: "https://web.example.test", NEXT_PUBLIC_REALTIME_URL: "https://realtime.example.test" };
      const good = await runPreflight({ ...options, service: "web" }, restrictedEnv); assert.equal(good.exitCode, 0, JSON.stringify(good.checks.filter(check => check.status === "FAIL")));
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
      for (const [privilege, column, table, checkId] of [
        ["SELECT", "reasonCode", "chat_room_member_moderation_operation", "permissions.realtime-private"],
        ["UPDATE", "expiresAt", "chat_room_posting_mute", "permissions.realtime-writes"],
      ]) {
        await f.pool.query(`GRANT ${privilege}("${column}") ON ${table} TO "${role}"`);
        const excessive = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
        assert(excessive.checks.some(check => check.id === checkId && check.status === "FAIL"), "Column-only excess privileges must not escape table-level checks");
        await f.pool.query(`REVOKE ${privilege}("${column}") ON ${table} FROM "${role}"`);
      }
      await f.pool.query(`REVOKE SELECT("expiresAt") ON chat_room_posting_mute FROM "${role}"`);
      const rtMissing = await runPreflight({ ...options, service: "realtime" }, { ...restrictedEnv, PORT: "3001", REALTIME_ALLOWED_ORIGINS: "https://web.example.test" });
      assert.equal(rtMissing.exitCode, 1);
    } finally { await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`); }
  });
  for (const [name, sql] of [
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
  ]) await t.test(name, async () => {
    const broken = await chatFixture(undefined);
    try {
      await broken.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY)");
      for (const migration of source.names) await broken.pool.query("INSERT INTO app_migration(name) VALUES($1)", [migration]);
      await broken.pool.query(sql);
      const report = await runPreflight({ ...options, schema: broken.schema }, { DATABASE_URL: broken.connectionString });
      assert.equal(report.exitCode, 1, `${name} must fail the real preflight`);
      assert(report.checks.some(check => check.status === "FAIL"));
    } finally { await broken.close(); }
  });
  await t.test("supported before migration and pending after migration", async () => {
    const pre = await chatFixture(t, { through016: true }); await pre.pool.query("CREATE TABLE app_migration(name text PRIMARY KEY)");
    for (const name of source.names.filter(name => name < "017_")) await pre.pool.query("INSERT INTO app_migration(name) VALUES($1)", [name]);
    const before = await runPreflight({ ...options, schema: pre.schema, phase: "before-migration" }, { DATABASE_URL: pre.connectionString }); assert.equal(before.exitCode, 0);
    const command = await cli(["--service=database", "--phase=before-migration", `--schema=${pre.schema}`, "--json"], pre.connectionString);
    assert.equal(command.code, 0, command.output);
    assert(JSON.parse(command.output).checks.some((check: { id: string; status: string }) => check.id === "migrations.pending" && check.status === "WARNING"));
    const after = await runPreflight({ ...options, schema: pre.schema }, { DATABASE_URL: pre.connectionString }); assert.equal(after.exitCode, 1); assert(after.checks.some(check => check.id === "migrations.pending" && check.status === "FAIL"));
  });
  await t.test("actual CLI JSON, exit codes and bounded connection failure", async () => {
    const ok = await cli(["--service=database", `--schema=${f.schema}`, "--json"], f.connectionString); assert.equal(ok.code, 0, ok.output); assert.equal(JSON.parse(ok.output).automatedResult, "PASS");
    const badArgs = await cli(["--apply", "--json"], f.connectionString); assert.equal(badArgs.code, 2); assert.equal(JSON.parse(badArgs.output).exitCode, 2);
    const down = await cli(["--service=database", "--json"], "postgresql://private:secret@127.0.0.1:1/missing"); assert.equal(down.code, 1); assert.doesNotMatch(down.output, /private:secret/);
  });
  const clients = await f.pool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND application_name='tutorseekers-deployment-preflight'");
  assert.equal(clients.rows[0].count, 0, "Successful and failed preflight clients must all be released.");
  assert.deepEqual((await f.pool.query("SELECT name FROM app_migration ORDER BY name")).rows.map(row => row.name), source.names, "Read-only preflight preserves migration data.");
});
