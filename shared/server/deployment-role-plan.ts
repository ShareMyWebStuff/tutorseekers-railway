import { Client } from "pg";
import { inspectRole, inspectTarget, quote, RoleError, type Missing, type Target } from "./deployment-role-catalog";

type Environment = Readonly<Record<string, string | undefined>>;
type RoleReport = Awaited<ReturnType<typeof inspectRole>>["report"];
export type Result = {
  mode: string; ok: boolean; database?: string; schema?: string; admin?: string;
  roles: RoleReport[]; grants: number; message: string;
};

function identifier(value: string, kind: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(value) || value.startsWith("pg_") ||
      ["information_schema", "current_user", "session_user", "current_role", "none"].includes(value) ||
      (kind === "role" && ["public", "postgres"].includes(value)))
    throw new RoleError(`Invalid ${kind} identifier.`);
  return value;
}

export function roleConfiguration(args: string[], env: Environment) {
  const [mode, ...flags] = args;
  const target = {
    database: identifier(env.DB_ROLES_EXPECTED_DATABASE ?? "tutorseekers", "database"),
    schema: identifier(env.DB_ROLES_SCHEMA ?? "public", "schema"),
    web: identifier(env.DB_ROLES_WEB_ROLE ?? "web_service", "role"),
    realtime: identifier(env.DB_ROLES_REALTIME_ROLE ?? "realtime_service", "role"),
  };
  if (target.web === target.realtime) throw new RoleError("Runtime roles must be distinct.");
  const productionFlag = `--confirm-production=${target.database}`;
  const apply = mode === "apply";
  if (!["plan", "verify", "apply"].includes(mode) || new Set(flags).size !== flags.length ||
      flags.some(flag => flag !== "--json" && !(apply && ["--confirm", productionFlag].includes(flag))))
    throw new RoleError("Unexpected mode, confirmation or argument.");
  if (apply && !flags.includes("--confirm")) throw new RoleError("Run npm run db:roles:plan first, then db:roles:apply -- --confirm.");

  let url: URL;
  try { url = new URL(env.DATABASE_URL ?? ""); } catch { throw new RoleError("Invalid DATABASE_URL."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || url.hash ||
      url.pathname !== "/" + target.database || [...url.searchParams].some(([key, value]) =>
        key !== "sslmode" || !["require", "verify-full"].includes(value)) || url.searchParams.size > 1)
    throw new RoleError("Unexpected database URL, options or database name.");
  if (apply) {
    const environment = env.RAILWAY_ENVIRONMENT_NAME;
    const railway = Object.keys(env).some(key => key.startsWith("RAILWAY_") && env[key]);
    const local = !railway && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !!env.DB_ROLES_EXPECTED_DATABASE;
    const deployed = url.hostname === "postgres.railway.internal" && (environment === "staging" || environment === "production");
    if (!local && !deployed) throw new RoleError("Ambiguous write target. Check Railway environment and private host or explicit loopback database.");
    const production = environment === "production" || (local && env.NODE_ENV === "production");
    if (production !== flags.includes(productionFlag)) throw new RoleError("Production confirmation mismatch. Production also requires --confirm-production=<expected database>.");
  }
  return { target, url, mode, apply };
}

function statements(target: Target, role: string, missing: Missing[]) {
  const groups = new Map<string, string[]>();
  for (const { resource, operation, column } of missing) {
    const { kind, name, args } = resource;
    const prefix = kind === "DATABASE" || kind === "SCHEMA" ? "" : quote(target.schema) + ".";
    const object = `${kind} ${prefix}${quote(name)}${args === undefined ? "" : "(" + args + ")"}`;
    const key = `${operation}:${object}`;
    const columns = groups.get(key) ?? [];
    if (column) columns.push(quote(column));
    groups.set(key, columns);
  }
  return [...groups].map(([key, columns]) => {
    const [operation, object] = key.split(":");
    const fields = columns.length ? ` (${columns.sort().join(", ")})` : "";
    return `GRANT ${operation}${fields} ON ${object} TO ${quote(role)}`;
  }).sort();
}

async function calculate(client: Client, target: Target) {
  const inspection = await inspectTarget(client, target);
  const web = await inspectRole(client, inspection, "web", target.web);
  const realtime = await inspectRole(client, inspection, "realtime", target.realtime);
  const roles = [web.report, realtime.report];
  const blocked = roles.some(role => role.issues.length || role.prohibited.length);
  const grants = [...statements(target, target.web, web.missing), ...statements(target, target.realtime, realtime.missing)];
  return { roles, blocked, grants, admin: inspection.admin, web: web.oid, realtime: realtime.oid };
}

function connection(url: URL) {
  return new Client({
    connectionString: url.href, application_name: "tutorseekers-role-provisioning",
    connectionTimeoutMillis: 4000, statement_timeout: 5000, query_timeout: 6500,
    options: "-c search_path=pg_catalog -c lock_timeout=1500 -c idle_in_transaction_session_timeout=8000 -c transaction_timeout=30000",
  });
}

export async function runRoles(args: string[], env: Environment = process.env, connect = connection): Promise<Result> {
  let client: Client | undefined;
  const result: Result = { mode: ["apply", "verify", "plan"].includes(args[0]) ? args[0] : "invalid", ok: false, roles: [], grants: 0, message: "" };
  try {
    const { mode, apply, url, target } = roleConfiguration(args, env);
    client = connect(url);
    client.on("error", () => { /* Query failures are reported without driver details. */ });
    await client.connect();
    await client.query(apply ? "BEGIN" : "BEGIN READ ONLY");
    await client.query("SELECT pg_catalog.set_config('search_path',$1,true)", [`pg_catalog,${quote(target.schema)},pg_temp`]);
    if (apply && !(await client.query("SELECT pg_catalog.pg_try_advisory_xact_lock(816205422) AS acquired")).rows[0].acquired)
      throw new RoleError("Another migration or permission transaction holds the deployment lock.");
    const before = await calculate(client, target);
    Object.assign(result, { database: target.database, schema: target.schema, admin: before.admin, roles: before.roles });
    if (before.blocked) throw new RoleError("Review listed issues and excessive access manually with the owner. No automatic removals.");
    if (mode === "verify" && before.grants.length) throw new RoleError("Missing privileges. Review db:roles:plan.");
    if (apply) {
      for (const grant of before.grants) await client.query(grant);
      const after = await calculate(client, target);
      result.roles = after.roles;
      if (after.blocked || after.grants.length || before.web !== after.web || before.realtime !== after.realtime)
        throw new RoleError("Permission postconditions failed. Transaction aborted.");
      await client.query("COMMIT");
      result.grants = before.grants.length;
      result.message = "Committed verified grants.";
    } else {
      await client.query("ROLLBACK");
      result.message = "Read-only. No database changes made.";
    }
    result.ok = true;
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => undefined);
    result.message = error instanceof RoleError ? error.message : "Database operation failed. Check connectivity, owner permissions, schema, timeouts and PostgreSQL 17. Verify before retrying.";
  } finally {
    await client?.end().catch(() => undefined);
  }
  return result;
}

export function formatResult(result: Result, json: boolean) {
  const scope = "Catalog inspection only. Run restricted service preflights and application smoke tests separately.";
  if (json) return JSON.stringify({ ...result, scope });
  const lines = [`TutorSeekers database permissions — ${result.mode}`];
  if (result.admin) lines.push(`Database ${result.database}  Schema ${result.schema}  Connected role ${result.admin}`);
  for (const role of result.roles) {
    lines.push(`${role.name}  Existing ${role.existing}  Missing ${role.missing.length}  Prohibited ${role.prohibited.length}`);
    for (const issue of role.issues) lines.push("  Blocked  " + issue);
    for (const item of role.prohibited) lines.push("  Excess  " + item);
    for (const item of role.missing) lines.push("  Missing  " + item);
  }
  lines.push(`${result.ok ? "PASS" : "FAIL"}  ${result.message}  Grants committed ${result.grants}`, scope);
  return lines.join("\n");
}
