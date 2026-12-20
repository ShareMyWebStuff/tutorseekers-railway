import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "pg";
import { loadRealtimeConfig } from "../../realtime/src/config";
import { readinessQuery } from "../../realtime/src/database";
import { trustedEmailBaseUrl } from "./email-config";
import { deploymentCatalog, type Catalog } from "./deployment-catalog";
import { readAuthEnvironment } from "./web-auth-config";
import { migrationChronology, type MigrationRecord } from "./deployment-migrations";
import { missingPrivileges, realtimeLeaks, webReadColumns, webWrites, type RequiredPrivilege } from "./deployment-permissions";

export type Status = "PASS" | "FAIL" | "WARNING" | "NOT APPLICABLE" | "UNVERIFIED" | "MANUAL CHECK";
export type Check = { id: string; status: Status; description: string; mandatory: boolean };
export type Options = { phase: "before-migration" | "after-migration"; service: "web" | "realtime" | "database"; schema: string; json: boolean };
export type Report = { phase: Options["phase"]; service: Options["service"]; checks: Check[]; automatedResult: "PASS" | "FAIL"; productionRollout: "REQUIRES OPERATOR CONFIRMATION"; exitCode: number };
export type Manifest = { migrationDigest: string; catalog: Catalog };
type Environment = Readonly<Record<string, string | undefined>>;
export const root = resolve(__dirname, "../..");
export async function migrationSources(directory = resolve(root, "db/migrations")) {
  const names = (await readdir(directory)).filter(name => name.endsWith(".sql")).sort();
  const hash = createHash("sha256");
  // Git may check out SQL as CRLF on Windows. Reference identity must survive
  // the same reviewed files being checked out with LF on deployment/CI hosts.
  for (const name of names) hash.update(name).update("\0").update((await readFile(resolve(directory, name), "utf8")).replaceAll("\r\n", "\n"));
  return { names, digest: hash.digest("hex") };
}
export function migrationHistory(expected: string[], installed: string[]) {
  const unknown = installed.filter(name => !expected.includes(name));
  const pending = expected.filter(name => !installed.includes(name));
  const last = Math.max(-1, ...installed.map(name => expected.indexOf(name)));
  const gaps = expected.slice(0, last + 1).filter(name => !installed.includes(name));
  return { pending, unknown, gaps, valid: !unknown.length && !gaps.length && new Set(installed).size === installed.length };
}
export function parsePreflightArgs(args: string[]): Options {
  const options: Options = { phase: "after-migration", service: "web", schema: "public", json: false };
  const seen = new Set<string>();
  for (const arg of args) {
    const [key, value] = arg.split("=");
    if (seen.has(key)) throw new Error("Invalid arguments"); seen.add(key);
    if (arg === "--json") options.json = true;
    else if (key === "--phase" && (value === "before-migration" || value === "after-migration") && arg === `${key}=${value}`) options.phase = value;
    else if (key === "--service" && (value === "web" || value === "realtime" || value === "database") && arg === `${key}=${value}`) options.service = value;
    else if (key === "--schema" && /^[a-z_][a-z0-9_]{0,62}$/.test(value ?? "") && arg === `${key}=${value}`) options.schema = value;
    else throw new Error("Invalid arguments");
  }
  return options;
}
export function compareCatalog(expected: Catalog, actual: Catalog): Check[] {
  return Object.entries(expected).map(([id, spec]) => {
    const observed = actual[id];
    // ALWAYS triggers also enforce ordinary-origin writes.
    const normalized = observed && id.startsWith("trigger:") && observed.enabled === "A" ? { ...observed, enabled: "O" } : observed;
    return { id: `schema.${id}`, status: normalized && JSON.stringify(normalized) === JSON.stringify(spec) ? "PASS" : "FAIL", mandatory: true,
      description: normalized && JSON.stringify(normalized) === JSON.stringify(spec) ? "Required catalog definition matches." : "Required object is missing or its enforcement definition differs; review approved migrations, do not repair automatically." };
  });
}
export function configurationChecks(options: Options, env: Environment): Check[] {
  const checks: Check[] = [];
  const add = (id: string, valid: boolean, description: string) => checks.push({ id, status: valid ? "PASS" : "FAIL", description, mandatory: true });
  if (options.service === "database") return checks;
  for (const name of ["CHAT_ROOM_MODERATION_ENABLED", "CHAT_ROOM_POSTING_MUTES_ENABLED"]) add(`config.${name}`, env[name] === undefined || ["true", "false"].includes(env[name]!), "Optional feature switch must be absent, true or false. Disabled controls do not make old binaries compatible.");
  if (options.service === "realtime") {
    try {
      const config = loadRealtimeConfig(env); add("config.realtime", true, "Existing realtime configuration validator passed.");
      if (env.WEB_PUSH_ENABLED === "true") add("config.push", config.push?.enabled === true, "Explicitly enabled push requires valid existing processor configuration.");
      if (env.EMAIL_NOTIFICATIONS_ENABLED === "true") add("config.email", config.email?.enabled === true, "Explicitly enabled email requires valid existing processor configuration.");
    }
    catch { add("config.realtime", false, "Existing realtime configuration validator rejected required settings; check service-specific variables."); }
  } else {
    try { readAuthEnvironment(env); add("config.web-auth", true, "Existing web authentication environment validation passed."); }
    catch { add("config.web-auth", false, "Configure web DATABASE_URL, BETTER_AUTH_URL and BETTER_AUTH_SECRET of at least 32 characters; preserve established secrets."); }
    try { trustedEmailBaseUrl(env.BETTER_AUTH_URL ?? "", env.NODE_ENV === "production"); add("config.web-origin", true, "Application origin is valid."); }
    catch { add("config.web-origin", false, "BETTER_AUTH_URL must be an explicit application origin (HTTPS in production; loopback HTTP in development)."); }
    try { trustedEmailBaseUrl(env.NEXT_PUBLIC_REALTIME_URL ?? "", env.NODE_ENV === "production"); add("config.realtime-origin", true, "Realtime origin is valid; verify the same value was used in the deployed web build."); }
    catch { add("config.realtime-origin", false, "NEXT_PUBLIC_REALTIME_URL is missing or invalid for the selected environment."); }
  }
  return checks;
}
export function finish(options: Options, checks: Check[]): Report {
  const failed = checks.some(check => check.mandatory && (check.status === "FAIL" || check.status === "UNVERIFIED"));
  return { phase: options.phase, service: options.service, checks, automatedResult: failed ? "FAIL" : "PASS", productionRollout: "REQUIRES OPERATOR CONFIRMATION", exitCode: failed ? 1 : 0 };
}
export function preflightConnectionUrl(url: string) {
  const bounded = new URL(url);
  // pg connection-string fields override constructor fields. Make deadlines
  // authoritative even when operators use URLs containing driver options.
  bounded.searchParams.set("connect_timeout", "3");
  bounded.searchParams.set("statement_timeout", "5000");
  bounded.searchParams.set("query_timeout", "6000");
  bounded.searchParams.set("options", `${bounded.searchParams.get("options") ?? ""} -c default_transaction_read_only=on`.trim());
  return bounded.toString();
}
export function preflightClient(url: string) {
  return new Client({ connectionString: preflightConnectionUrl(url), connectionTimeoutMillis: 3000, statement_timeout: 5000, query_timeout: 6000, application_name: "tutorseekers-deployment-preflight" });
}
export async function runPreflight(options: Options, env: Environment = process.env,
  connect = preflightClient) {
  const checks = configurationChecks(options, env);
  const add = (id: string, status: Status, description: string, mandatory = true) => checks.push({ id, status, description, mandatory });
  let client: Client | undefined;
  try {
    const url = new URL(env.DATABASE_URL ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error();
    client = connect(env.DATABASE_URL!); await client.connect();
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT pg_catalog.set_config('statement_timeout','5000',true), pg_catalog.set_config('lock_timeout','1000',true), pg_catalog.set_config('search_path',$1,true)", [`"${options.schema}",pg_catalog`]);
    add("database.connectivity", "PASS", "Connected in a bounded read-only transaction.");
    const schema = await client.query("SELECT has_schema_privilege(current_user,$1,'USAGE') AS permitted", [options.schema]);
    add("permissions.schema", schema.rows[0]?.permitted ? "PASS" : "FAIL", "Current connection requires USAGE on the selected application schema.");
    const source = await migrationSources();
    const ledger = await client.query("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present", [`"${options.schema}".app_migration`]);
    const ledgerPresent = ledger.rows[0].present === true;
    const metadata = ledgerPresent ? await client.query("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass($1) AND attname='applied_at' AND atttypid='timestamptz'::regtype AND attnotnull AND NOT attisdropped) AS valid", [`"${options.schema}".app_migration`]) : undefined;
    const metadataValid = metadata?.rows[0]?.valid === true;
    const records: MigrationRecord[] = ledgerPresent ? (await client.query<MigrationRecord>(`SELECT name,${metadataValid ? "CASE WHEN pg_catalog.isfinite(applied_at) THEN trunc(extract(epoch FROM applied_at)*1000000)::text ELSE NULL END" : "NULL::text"} AS "appliedMicros" FROM "${options.schema}".app_migration`)).rows : [];
    const installed = records.map(row => row.name);
    const chronology = migrationChronology(source.names, records);
    add("migrations.order", ledgerPresent && (!metadataValid || !chronology.metadataValid) ? "FAIL" : !chronology.valid ? "FAIL" : records.length ? "PASS" : "NOT APPLICABLE",
      ledgerPresent && (!metadataValid || !chronology.metadataValid) ? "Migration ledger requires non-null finite applied_at timestamptz metadata; review the existing ledger without rewriting history."
        : !chronology.valid ? "Migration applied_at timestamps demonstrate an inversion of repository execution order; investigate the deployment history without rewriting records."
          : "No chronological inversion in exact PostgreSQL microsecond evidence; database row order is not used.");
    add("migrations.order-evidence", ledgerPresent && (!metadataValid || !chronology.metadataValid) || chronology.limited ? "UNVERIFIED" : records.length ? "PASS" : "NOT APPLICABLE",
      ledgerPresent && (!metadataValid || !chronology.metadataValid) ? "Required chronological evidence is unavailable; the mandatory ordering check fails." : chronology.limited ? "Identical transaction timestamps cannot establish execution order within each timestamp group."
        : "Chronology uses available applied_at evidence only; it is not a historical execution or checksum certificate.", false);
    const history = migrationHistory(source.names, installed);
    add("migrations.history", history.valid ? "PASS" : "FAIL", history.valid ? `Installed repository migrations: ${installed.join(", ") || "none"}.` : "Unknown migration records, duplicates or gaps: review migration history against repository sources.");
    add("migrations.pending", history.pending.length ? options.phase === "before-migration" ? "WARNING" : "FAIL" : "PASS", history.pending.length ? `Pending repository migrations: ${history.pending.join(", ")}` : "All repository migrations are installed.");
    add("migrations.integrity", "UNVERIFIED", "The existing ledger stores names, not checksums; historical SQL execution integrity cannot be proven from it.", false);
    const manifest: Manifest = JSON.parse(await readFile(resolve(root, "scripts/deployment-manifest.json"), "utf8"));
    add("manifest.sources", manifest.migrationDigest === source.digest ? "PASS" : "FAIL", "Reference catalog must be regenerated from current migrations in the isolated fixture when migration sources change.");
    if (history.valid && !history.pending.length) {
      const catalogChecks = compareCatalog(manifest.catalog, await deploymentCatalog(client, options.schema));
      checks.push(...catalogChecks);
      add("catalog.summary", catalogChecks.every(check => check.status === "PASS") ? "PASS" : "FAIL", `Compared ${catalogChecks.length} required table/column/constraint/index/function/trigger definitions with the migration-derived reference.`);
      if (options.service === "realtime") {
        const probe = await client.query(readinessQuery); add("permissions.realtime", probe.rows[0]?.permitted ? "PASS" : "FAIL", "Existing realtime readiness SQL checks actual decision-column access and foundation permissions.");
        const leaks = await realtimeLeaks(client, options.schema);
        add("permissions.realtime-private", !leaks.length ? "PASS" : env.NODE_ENV === "production" ? "FAIL" : "WARNING",
          leaks.length ? "Excessive effective reads: " + leaks.map(row => row.category + ": " + row.table + (row.column ? "." + row.column : " (any column)")).join("; ") + ". Review table, column, inherited, PUBLIC and owner privileges. Local owner diagnostics cannot qualify production least privilege."
            : "No prohibited protected evidence, credential or private workflow reads are available.");
        const mutations = await client.query(`SELECT NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND c.relname LIKE 'chat_%' AND c.relname<>'chat_fixture_owner' AND (has_any_column_privilege(current_user,c.oid,'INSERT') OR has_any_column_privilege(current_user,c.oid,'UPDATE') OR has_table_privilege(current_user,c.oid,'DELETE') OR has_table_privilege(current_user,c.oid,'TRUNCATE'))) AS restricted`, [options.schema]);
        add("permissions.realtime-writes", mutations.rows[0]?.restricted ? "PASS" : env.NODE_ENV === "production" ? "FAIL" : "WARNING", "Realtime must not have direct chat membership/message/moderation write privileges.");
      } else if (options.service === "web") {
        const reads: RequiredPrivilege[] = Object.keys(manifest.catalog).filter(key => key.startsWith("table:")).flatMap(key => {
          const table = key.slice(6), columns = webReadColumns[table] ?? Object.keys(manifest.catalog).filter(key => key.startsWith("column:" + table + ".")).map(key => key.slice(table.length + 8));
          return columns.map(column => ({ table, column, operation: "SELECT" as const }));
        });
        const writes: RequiredPrivilege[] = Object.entries(webWrites).flatMap(([table, grants]) => [
          ...grants.insert.map(column => ({ table, column, operation: "INSERT" as const })),
          ...(grants.update ?? []).map(column => ({ table, column, operation: "UPDATE" as const })),
          ...(grants.delete ? [{ table, column: null, operation: "DELETE" as const }] : []),
        ]);
        const missing = await missingPrivileges(client, options.schema, [...reads, ...writes]);
        const readMissing = missing.filter(row => row.operation === "SELECT");
        add("permissions.web-read", readMissing.length ? "FAIL" : "PASS", readMissing.length ? "Missing effective SELECT: " + readMissing.map(row => row.table + "." + row.column).join(", ") : "Current chat query projections are readable with table-level or column-level grants.");
        for (const table of Object.keys(webWrites)) {
          const absent = missing.filter(row => row.table === table && row.operation !== "SELECT");
          add(`permissions.web-write.${table}`, absent.length ? "FAIL" : "PASS", absent.length ? "Missing effective " + absent.map(row => row.operation + (row.column ? "(" + row.column + ")" : "")).join(", ") + "; review approved runtime grants." : "Required SQL target-column and invoker-trigger operations are available.");
        }
        const managementMissing = missing.some(row => row.operation === "INSERT" && ["chat_room_member_moderation_operation", "chat_room_posting_mute"].includes(row.table) || row.table === "chat_room" && row.column === "nextMessageSequence" && row.operation === "UPDATE");
        add("permissions.management", managementMissing ? "FAIL" : "PASS", "Management receipt/mute insert columns and room serialization fence are required; function execution is checked separately.");
        add("permissions.posting-update", missing.some(row => row.table === "chat_room_posting_mute" && row.operation === "UPDATE") ? "FAIL" : "PASS", "Posting managers require each documented mutable slot column.");
        const sequences = await client.query(`SELECT NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='S' AND c.relname LIKE 'chat_%' AND NOT has_sequence_privilege(current_user,c.oid,'USAGE')) AS permitted`, [options.schema]);
        add("permissions.sequences", sequences.rows[0]?.permitted ? "PASS" : "FAIL", "Required chat sequence usage is available.");
        const appendOnly = await client.query(`SELECT bool_and(NOT has_any_column_privilege(current_user,format('%I.%I',$1::text,t),'UPDATE') AND NOT has_table_privilege(current_user,format('%I.%I',$1::text,t),'DELETE') AND NOT has_table_privilege(current_user,format('%I.%I',$1::text,t),'TRUNCATE')) AS restricted FROM unnest($2::text[]) AS t`, [options.schema, ["chat_room_audit_event", "chat_room_member_moderation_operation", "chat_room_moderation_action"]]);
        add("permissions.append-only", appendOnly.rows[0]?.restricted ? "PASS" : env.NODE_ENV === "production" ? "FAIL" : "WARNING", "Runtime principals must not mutate/delete/truncate append-only audit and operation records; local owner checks are diagnostic only.");
        const functions = await client.query(`SELECT bool_and(has_function_privilege(current_user,p.oid,'EXECUTE')) AS permitted FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname LIKE 'chat_%'`, [options.schema]);
        add("permissions.web-functions", functions.rows[0]?.permitted ? "PASS" : "FAIL", "Current web principal can execute required chat functions.");
        add("permissions.web-other", "UNVERIFIED", "Authentication and non-chat business grants require their separate role tests and operator review; targeted chat checks do not bootstrap an application role.", false);
      }
    } else add("schema.verification", options.phase === "before-migration" && history.valid ? "NOT APPLICABLE" : "UNVERIFIED", "Final-schema checks require the complete supported migration set; before migration, pending objects are expected.", options.phase !== "before-migration");
    const elevated = await client.query("SELECT rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication AS elevated FROM pg_catalog.pg_roles WHERE rolname=current_user");
    add("permissions.elevated", elevated.rows[0]?.elevated ? env.NODE_ENV === "production" && options.service !== "database" ? "FAIL" : "WARNING" : "PASS", "Production runtime connections must not have superuser, BYPASSRLS, role/database creation or replication privileges; migration-owner checks do not verify runtime grants.");
    await client.query("ROLLBACK");
  } catch {
    add("execution.database", "FAIL", "Database/configuration/catalog verification could not complete. Check connectivity, timeouts, schema, ledger and required read grants; raw driver errors are withheld.");
  } finally { if (client) { await client.query("ROLLBACK").catch(() => undefined); await client.end().catch(() => undefined); } }
  add("operations.drain", "MANUAL CHECK", "Confirm old web readers/writers and realtime consumers are drained, backups/restoration are approved, automatic deploys paused and compatible commit versions selected.", false);
  add("operations.other-services", "UNVERIFIED", "Run preflight in each runtime service environment; verify live realtime /ready and notification subscription, web build origin and controlled smoke checks separately.", false);
  return finish(options, checks);
}
export function formatPreflight(report: Report) {
  return ["TutorSeekers deployment preflight", `Phase: ${report.phase}; service: ${report.service}`, ...report.checks.filter(check => check.status !== "PASS" || !check.id.startsWith("schema.")).map(check => `${check.status} ${check.id}: ${check.description}`), `Automated result: ${report.automatedResult}`, `Production rollout: ${report.productionRollout}`].join("\n");
}
