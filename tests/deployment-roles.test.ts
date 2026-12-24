import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { quote } from "../shared/server/deployment-role-catalog";
import { formatResult, roleConfiguration, runRoles } from "../shared/server/deployment-role-plan";
import { requirements, reviewedDigest, tableInventory } from "../shared/server/deployment-role-permissions";
import { migrationSources, type Manifest } from "../shared/server/deployment-preflight";

const staging = { RAILWAY_ENVIRONMENT_NAME: "staging", NODE_ENV: "production", DATABASE_URL: "postgresql://owner@postgres.railway.internal/tutorseekers" };
const apply = ["apply", "--confirm"];

test("explicit write gates distinguish staging, production and isolated loopback", () => {
  assert.deepEqual(roleConfiguration(apply, staging).target, { database: "tutorseekers", schema: "public", web: "web_service", realtime: "realtime_service" });
  assert.throws(() => roleConfiguration(["apply"], staging), /plan/);
  const production = { ...staging, RAILWAY_ENVIRONMENT_NAME: "production" };
  assert.throws(() => roleConfiguration(apply, production));
  assert(roleConfiguration([...apply, "--confirm-production=tutorseekers"], production).apply);
  for (const name of ["", "preview", "PRODUCTION", "prod"]) assert.throws(() => roleConfiguration(apply, { ...staging, RAILWAY_ENVIRONMENT_NAME: name }));
  const local = { DATABASE_URL: "postgres://owner@localhost/tutorseekers" };
  assert.throws(() => roleConfiguration(apply, local));
  assert(roleConfiguration(apply, { ...local, DB_ROLES_EXPECTED_DATABASE: "tutorseekers" }).apply);
  for (const args of [["plan", "--confirm"], ["verify", "--sql"], ["verify", "--json", "--json"], [...apply, "--confirm"]])
    assert.throws(() => roleConfiguration(args, staging));
});

test("identifier, role collision and URL override protection", () => {
  for (const key of ["DB_ROLES_SCHEMA", "DB_ROLES_WEB_ROLE", "DB_ROLES_REALTIME_ROLE", "DB_ROLES_EXPECTED_DATABASE"]) {
    for (const value of ["", "a".repeat(64), "pg_temp", "pg_catalog", "Ä", " Foo", "a.b", 'a"b', "x;grant", "current_user", "information_schema"])
      assert.throws(() => roleConfiguration(apply, { ...staging, [key]: value }));
  }
  assert.throws(() => roleConfiguration(apply, { ...staging, DB_ROLES_WEB_ROLE: "realtime_service" }));
  assert.throws(() => roleConfiguration(apply, { ...staging, DB_ROLES_REALTIME_ROLE: "public" }));
  for (const suffix of ["?host=other", "?options=-crole=other", "?database=other", "?user=x", "?statement_timeout=0", "#other", "/other"])
    assert.throws(() => roleConfiguration(apply, { ...staging, DATABASE_URL: staging.DATABASE_URL + suffix }));
  assert.equal(quote('a"b'), '"a""b"');
});

test("read-only and failed connection output never echoes input or driver detail", async () => {
  const report = await runRoles(["verify", "--json"], staging, () => { throw new Error("private detail"); });
  assert(!report.ok);
  for (const json of [false, true]) assert.doesNotMatch(formatResult(report, json), /private detail|railway.internal|postgresql:/);
  assert.equal(JSON.parse(formatResult(report, true)).ok, false);
  let connections = 0;
  await runRoles(["apply"], staging, () => { connections++; throw new Error(); });
  assert.equal(connections, 0);
});

test("reviewed grants resolve to existing fields and preserve sensitive boundaries", async () => {
  const { catalog, migrationDigest }: Manifest = JSON.parse(await readFile("scripts/deployment-manifest.json", "utf8"));
  assert.equal((await migrationSources()).digest, reviewedDigest);
  assert.equal(migrationDigest, reviewedDigest);
  const tables = tableInventory(catalog);
  for (const service of ["web", "realtime"] as const) {
    const matrix = requirements(catalog, service);
    assert.equal(new Set(matrix.map(row => JSON.stringify([row.table, row.operation, row.column]))).size, matrix.length);
    for (const { table, column, operation } of matrix) {
      assert(tables.has(table) && (!column || tables.get(table)?.includes(column)), `${table}.${column}`);
      if (service === "realtime") {
        assert(!["password", "accessToken", "body", "token", "email", "information", "protectedText"].includes(column ?? ""));
        if (operation !== "SELECT") assert(["realtime_auth_ticket", "realtime_ticket_rate_limit", "messaging_sync_change", "messaging_sync_state"].includes(table));
      }
      if (["chat_room_audit_event", "chat_room_member_moderation_operation", "chat_room_moderation_action", "message", "chat_room_message"].includes(table))
        assert(operation === "SELECT" || operation === "INSERT");
    }
  }
});
