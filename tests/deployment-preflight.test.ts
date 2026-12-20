import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrationChronology, type MigrationRecord } from "../shared/server/deployment-migrations";
import { compareCatalog, configurationChecks, finish, formatPreflight, migrationHistory, migrationSources, parsePreflightArgs, preflightConnectionUrl, runPreflight } from "../shared/server/deployment-preflight";

const options = parsePreflightArgs([]);
for (const [name, timestamps, valid, limited, metadataValid] of [
  ["sequential", ["10", "20", "30"], true, false, true],
  ["reversed", ["30", "20", "10"], false, false, true],
  ["partial inversion", ["10", "30", "20"], false, false, true],
  ["one transaction", ["10", "10", "10"], true, true, true],
  ["transaction groups", ["10", "10", "20", "20"], true, true, true],
  ["reversed groups", ["20", "20", "10", "10"], false, true, true],
  ["sub-millisecond inversion", ["1767225600000002", "1767225600000001"], false, false, true],
  ["beyond JS integer precision", ["9007199254740993", "9007199254740992"], false, false, true],
  ["missing metadata", [null], false, false, false],
  ["malformed metadata", ["not-a-timestamp"], false, false, false],
  ["infinite metadata", ["Infinity"], false, false, false],
  ["empty", [], true, false, true],
] as const) test(`migration chronology: ${name}`, () => {
  const expected = ["001.sql", "002.sql", "003.sql", "004.sql"];
  const records: MigrationRecord[] = timestamps.map((appliedMicros, index) => ({ name: expected[index], appliedMicros }));
  assert.deepEqual(migrationChronology(expected, records), { valid, limited, metadataValid });
  assert.deepEqual(migrationChronology(expected, records.reverse()), { valid, limited, metadataValid }, "Database result row order is irrelevant");
});
test("migration reference identity survives Windows/Linux checkout line endings but detects SQL edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "deployment-sources-"));
  const file = join(directory, "001.sql");
  try {
    await writeFile(file, "SELECT 1;\nSELECT 2;\n"); const lf = await migrationSources(directory);
    await writeFile(file, "SELECT 1;\r\nSELECT 2;\r\n"); assert.deepEqual(await migrationSources(directory), lf);
    await writeFile(file, "SELECT 1;\nSELECT 3;\n"); assert.notEqual((await migrationSources(directory)).digest, lf.digest);
  } finally { await rm(file, { force: true }); await rmdir(directory); }
});
test("deployment arguments are bounded and reject unexpected/duplicate/injected input", () => {
  assert.deepEqual(options, { phase: "after-migration", service: "web", schema: "public", json: false });
  for (const args of [["--phase=unknown"], ["--schema=public;DROP TABLE x"], ["--json", "--json"], ["--service=web=other"], ["--repair"], ["--apply"]]) assert.throws(() => parsePreflightArgs(args));
  assert.equal(parsePreflightArgs(["--phase=before-migration", "--service=realtime", "--schema=test_schema", "--json"]).json, true);
});
for (const [name, installed, valid, pending] of [
  ["healthy", ["001.sql", "002.sql", "003.sql"], true, []],
  ["supported prefix", ["001.sql"], true, ["002.sql", "003.sql"]],
  ["empty before migration", [], true, ["001.sql", "002.sql", "003.sql"]],
  ["gap", ["001.sql", "003.sql"], false, ["002.sql"]],
  ["unknown future", ["001.sql", "004.sql"], false, ["002.sql", "003.sql"]],
  ["duplicate", ["001.sql", "001.sql"], false, ["002.sql", "003.sql"]],
] as const) test(`migration history distinguishes ${name}`, () => {
  const result = migrationHistory(["001.sql", "002.sql", "003.sql"], [...installed]); assert.equal(result.valid, valid); assert.deepEqual(result.pending, pending);
});
for (const kind of ["table", "column", "function", "trigger", "index", "constraint"]) test(`catalog detects missing ${kind}`, () => {
  assert.equal(compareCatalog({ [`${kind}:required`]: { valid: true } }, {})[0].status, "FAIL");
});
test("trigger binding, operation and enablement must match; ALWAYS is accepted", () => {
  const expected = { "trigger:room.guard": { enabled: "O", type: 23, function: "guard", localFunction: true } };
  for (const patch of [{ enabled: "D" }, { enabled: "R" }, { type: 17 }, { function: "wrong" }, { localFunction: false }]) assert.equal(compareCatalog(expected, { "trigger:room.guard": { ...expected["trigger:room.guard"], ...patch } })[0].status, "FAIL");
  assert.equal(compareCatalog(expected, { "trigger:room.guard": { ...expected["trigger:room.guard"], enabled: "A" } })[0].status, "PASS");
});
test("mandatory unverified checks fail, optional/operator checks never claim rollout approval", () => {
  const mandatory = finish(options, [{ id: "role", mandatory: true, status: "UNVERIFIED", description: "Not verified" }]); assert.equal(mandatory.exitCode, 1);
  const optional = finish(options, [{ id: "drain", mandatory: false, status: "MANUAL CHECK", description: "Confirm drain" }]); assert.equal(optional.exitCode, 0); assert.match(formatPreflight(optional), /REQUIRES OPERATOR CONFIRMATION/); assert.equal(JSON.parse(JSON.stringify(optional)).checks[0].id, "drain");
});
test("web and realtime configuration use service-specific requirements and permit local development", () => {
  const env = { DATABASE_URL: "postgresql://test@localhost/test", BETTER_AUTH_SECRET: "x".repeat(32), BETTER_AUTH_URL: "http://localhost:3000", NEXT_PUBLIC_REALTIME_URL: "http://localhost:3001" };
  assert(configurationChecks(options, env).every(check => check.status === "PASS"));
  for (const name of ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "NEXT_PUBLIC_REALTIME_URL"]) assert(configurationChecks(options, { ...env, [name]: "" }).some(check => check.status === "FAIL"));
  assert(configurationChecks(options, { ...env, CHAT_ROOM_MODERATION_ENABLED: "yes" }).some(check => check.status === "FAIL"));
  assert(configurationChecks(options, { ...env, NODE_ENV: "production" }).some(check => check.status === "FAIL"));
  assert.equal(configurationChecks({ ...options, service: "database" }, {}).length, 0);
  const rt = configurationChecks({ ...options, service: "realtime" }, { DATABASE_URL: "postgresql://test@localhost/test" }); assert(rt.every(check => check.status === "PASS"));
});
test("unavailable connection errors are sanitized and the failed client is closed", async () => {
  let ended = 0;
  const { Client } = await import("pg"); const client = new Client();
  client.connect = async () => { throw new Error("postgresql://private:secret@host/db secret-token"); };
  client.query = () => Promise.reject(new Error("Private detail"));
  client.end = async () => { ended++; };
  const report = await runPreflight({ ...options, service: "database" }, { DATABASE_URL: "postgresql://test@localhost/test" }, () => client);
  assert.equal(report.exitCode, 1); assert.equal(ended, 1); assert.doesNotMatch(JSON.stringify(report), /private:secret|secret-token|Private detail/);
});

test("driver URL overrides cannot remove deadlines or the read-only startup default", () => {
  const url = new URL(preflightConnectionUrl("postgresql://test@localhost/test?statement_timeout=0&query_timeout=0&connect_timeout=0&options=-c%20default_transaction_read_only%3Doff"));
  assert.equal(url.searchParams.get("statement_timeout"), "5000"); assert.equal(url.searchParams.get("query_timeout"), "6000");
  assert.equal(url.searchParams.get("connect_timeout"), "3"); assert.match(url.searchParams.get("options") ?? "", /default_transaction_read_only=on$/);
});
