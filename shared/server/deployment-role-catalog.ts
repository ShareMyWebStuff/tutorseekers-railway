import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "pg";
import { deploymentCatalog } from "./deployment-catalog";
import { migrationChronology, type MigrationRecord } from "./deployment-migrations";
import { compareCatalog, migrationHistory, migrationSources, root, type Manifest } from "./deployment-preflight";
import { requirements, requiresFunction, reviewedDigest, sequence, tableInventory, type Service } from "./deployment-role-permissions";

export class RoleError extends Error {}
export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
export type Target = { database: string; schema: string; web: string; realtime: string };
type Kind = "DATABASE" | "SCHEMA" | "TABLE" | "SEQUENCE" | "FUNCTION";
type Resource = { kind: Kind; oid: number; name: string; owner: number; args?: string };
type Relation = { oid: number; owner: number; name: string; kind: string; columns: string[]; unsafe: boolean };
type Routine = { oid: number; owner: number; name: string; identity: string; args: string; trigger: boolean };

export async function inspectTarget(client: Client, target: Target) {
  const { rows: [info] } = await client.query(`
    SELECT current_database() AS db, current_user AS admin, session_user AS login,
      d.oid AS database_oid, d.datdba AS database_owner, n.oid AS schema_oid, n.nspowner AS schema_owner,
      has_schema_privilege(n.oid,'USAGE') AS usable,
      EXISTS (SELECT FROM pg_extension WHERE extname='postgis') AS postgis
    FROM pg_database d LEFT JOIN pg_namespace n ON n.nspname=$1 WHERE d.datname=current_database()`, [target.schema]);
  if (info.db !== target.database || !info.usable || !info.schema_oid) throw new RoleError("Database or schema mismatch. Check the expected database, schema and administrative USAGE.");
  if (!info.postgis) throw new RoleError("PostGIS is missing.");
  if (info.login !== info.admin || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(info.admin)) throw new RoleError("Unexpected administrative principal.");
  if ([target.web, target.realtime].includes(info.admin)) throw new RoleError("A runtime role matches the administrator.");

  const source = await migrationSources();
  const { catalog, migrationDigest }: Manifest = JSON.parse(await readFile(resolve(root, "scripts/deployment-manifest.json"), "utf8"));
  if (migrationDigest !== source.digest || migrationDigest !== reviewedDigest) throw new RoleError("Migration sources, reference manifest and reviewed inventory must match.");
  const ledger = await client.query(`SELECT count(*)=2 AS valid FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    WHERE c.relnamespace=$1 AND c.relname='app_migration' AND c.relkind='r' AND NOT c.relrowsecurity
    AND NOT a.attisdropped AND a.attnotnull AND ((attname='name' AND atttypid='text'::regtype)
    OR (attname='applied_at' AND atttypid='timestamptz'::regtype))`, [info.schema_oid]);
  if (!ledger.rows[0].valid) throw new RoleError("Missing or invalid migration ledger.");
  const records = (await client.query<MigrationRecord>(`SELECT name,CASE WHEN isfinite(applied_at)
    THEN trunc(extract(epoch FROM applied_at)*1000000)::text END AS "appliedMicros"
    FROM ${quote(target.schema)}.app_migration LIMIT ${source.names.length + 1}`)).rows;
  const history = migrationHistory(source.names, records.map(row => row.name));
  if (!history.valid || history.pending.length || !migrationChronology(source.names, records).valid)
    throw new RoleError("Incomplete, unknown or out-of-order migrations. Run database preflight.");

  const observed = await deploymentCatalog(client, target.schema);
  const mismatch = compareCatalog(catalog, observed).find(check => check.status !== "PASS");
  if (mismatch) throw new RoleError(`Missing or changed definition ${mismatch.id}. Run database preflight.`);
  if (Object.keys(observed).length !== Object.keys(catalog).length) throw new RoleError("Unknown catalog definitions. Review schema drift.");

  // Exclude extension-owned spatial objects, never application objects by name.
  const tables = tableInventory(catalog);
  const relations = (await client.query<Relation>(`
    SELECT c.oid,c.relowner AS owner,c.relname AS name,c.relkind AS kind,
      c.relrowsecurity OR c.relforcerowsecurity OR c.relpersistence<>'p' AS unsafe,
      ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped) AS columns
    FROM pg_class c WHERE c.relnamespace=$1 AND c.relkind IN ('r','p','v','m','f','S')
    AND NOT EXISTS(SELECT FROM pg_depend d JOIN pg_extension e ON d.refobjid=e.oid
      WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e' AND e.extname IN ('postgis','postgis_topology'))`, [info.schema_oid])).rows;
  if (relations.length !== tables.size + 1) throw new RoleError("Missing or unexpected table, view or sequence.");
  const resources: Resource[] = [
    { kind: "DATABASE", name: target.database, oid: info.database_oid, owner: info.database_owner },
    { kind: "SCHEMA", name: target.schema, oid: info.schema_oid, owner: info.schema_owner },
  ];
  for (const { oid, owner, name, kind, columns, unsafe } of relations) {
    const expected = tables.get(name);
    if (unsafe || (name === sequence ? kind !== "S" : kind !== "r" || !expected ||
      expected.length !== columns.length || columns.some(column => !expected.includes(column))))
      throw new RoleError("Unknown or changed application relation or column.");
    resources.push({ kind: kind === "S" ? "SEQUENCE" : "TABLE", oid, owner, name });
  }
  const routines = (await client.query<Routine>(`
    SELECT p.oid,p.proowner AS owner,p.proname AS name,pg_get_function_identity_arguments(p.oid) AS identity,
      oidvectortypes(p.proargtypes) AS args,p.prorettype='trigger'::regtype AS trigger
    FROM pg_proc p WHERE p.pronamespace=$1 AND NOT EXISTS (
      SELECT FROM pg_depend d JOIN pg_extension e ON d.refobjid=e.oid WHERE d.classid='pg_proc'::regclass
      AND d.objid=p.oid AND d.deptype='e' AND e.extname IN ('postgis','postgis_topology'))`, [info.schema_oid])).rows;
  const functionNames = new Set<string>();
  for (const { oid, owner, name, identity, args } of routines) {
    const spec = catalog[`function:${name}(${identity})`];
    if (!spec || spec.securityDefiner || functionNames.has(name) || !/^[a-z0-9_, \[\]]*$/.test(args))
      throw new RoleError("Unexpected function or signature.");
    functionNames.add(name);
    resources.push({ kind: "FUNCTION", oid, owner, name, args });
  }
  const triggers = await client.query(`SELECT c.relname||'.'||t.tgname AS name FROM pg_trigger t JOIN pg_class c
    ON c.oid=t.tgrelid WHERE c.relnamespace=$1 AND NOT t.tgisinternal`, [info.schema_oid]);
  if (triggers.rows.some(row => !catalog[`trigger:${row.name}`])) throw new RoleError("Unknown application trigger.");

  return { admin: info.admin as string, resources, tables, routines, catalog };
}

export type Inspection = Awaited<ReturnType<typeof inspectTarget>>;
type Probe = { kind: Kind; oid: number; operation: string; col: string | null };
const operations = {
  DATABASE: ["CONNECT", "CREATE", "TEMPORARY"],
  SCHEMA: ["USAGE", "CREATE"],
  TABLE: ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"],
  SEQUENCE: ["USAGE", "SELECT", "UPDATE"],
  FUNCTION: ["EXECUTE"],
};

function probes(inspection: Inspection) {
  const result: Probe[] = [];
  for (const { kind, oid, name } of inspection.resources) {
    for (const operation of operations[kind]) result.push({ kind, oid, operation, col: null });
    if (kind === "TABLE") {
      for (const col of inspection.tables.get(name)!) {
        for (const operation of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) result.push({ kind, oid, operation, col });
      }
    }
  }
  return result;
}

// PostgreSQL resolves PUBLIC, table-to-column coverage and inherited ACLs for
// each named OID. The connected principal is used only to check grantability.
function check(principal: string, option = false) {
  const params = `${principal},p.oid,`;
  const op = option ? "(p.operation || ' WITH GRANT OPTION')" : "p.operation";
  return `CASE WHEN p.col IS NOT NULL THEN has_column_privilege(${params}p.col,${op})
    WHEN p.kind='TABLE' THEN has_table_privilege(${params}${op})
    WHEN p.kind='FUNCTION' THEN has_function_privilege(${params}${op})
    WHEN p.kind='SEQUENCE' THEN has_sequence_privilege(${params}${op})
    WHEN p.kind='SCHEMA' THEN has_schema_privilege(${params}${op})
    WHEN p.kind='DATABASE' THEN has_database_privilege(${params}${op}) END`;
}

export type Missing = { resource: Resource; operation: string; column: string | null };
export function describe({ resource, operation, column }: Missing) {
  return `${operation} ${resource.kind} ${resource.name}${column ? "." + column : ""}${resource.args === undefined ? "" : "(" + resource.args + ")"}`;
}

type Effective = Probe & { held: boolean; delegated: boolean; grantable: boolean; common: boolean };
export async function inspectRole(client: Client, inspection: Inspection, service: Service, name: string) {
  const issues: string[] = [], prohibited: string[] = [], missing: Missing[] = [];
  const required = new Set<string>();
  const key = (table: string, operation: string, column: string | null) => [table, operation, column].join(":");
  for (const { table, operation, column } of requirements(inspection.catalog, service))
    required.add(key(table, operation, column));
  const { rows: [role] } = await client.query(`SELECT r.oid,
    NOT rolcanlogin OR rolconnlimit=0 OR rolvaliduntil<=now() AS disabled,
    rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls AS elevated,
    EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid) AS membership
    FROM pg_roles r WHERE rolname=$1`, [name]);
  if (!role) issues.push("Missing login. Follow docs/database-role-provisioning.md to create the restricted login privately with psql.");
  if (role?.disabled) issues.push("Login disabled or expired.");
  if (role?.elevated) issues.push("Elevated runtime attributes.");
  // Reject even NOINHERIT edges. They can convey SET ROLE or ADMIN rights.
  if (role?.membership) issues.push("Unexpected role membership. Use a dedicated login without memberships.");
  const resources = new Map<string, Resource>();
  for (const resource of inspection.resources) {
    resources.set(`${resource.kind}:${resource.oid}`, resource);
    if (resource.owner === role?.oid) issues.push(`Owns ${resource.kind} ${resource.name}`);
  }
  let existing = 0;
  if (role) {
    // The application publishes changes using the built-in notification
    // function. A hardened cluster may require its owner to restore access.
    if (service === "web" && !(await client.query(
      "SELECT has_function_privilege($1::oid,'pg_catalog.pg_notify(text,text)','EXECUTE') AS permitted", [role.oid]
    )).rows[0].permitted) issues.push("Missing EXECUTE on pg_catalog.pg_notify(text,text). Review with the database owner.");
    const rows = (await client.query<Effective>(`SELECT p.*,
      ${check("$1::oid")} AS held, ${check("$1::oid", true)} AS delegated,
      ${check("current_user", true)} AS grantable, ${check("0::oid")} AS common
      FROM jsonb_to_recordset($2::jsonb) AS p(kind text,oid oid,operation text,col text)
      ORDER BY kind,oid,operation,col`, [role.oid, JSON.stringify(probes(inspection))])).rows;
    for (const row of rows) {
      const { operation, col: column, kind } = row;
      const resource = resources.get(`${kind}:${row.oid}`)!;
      const item = { resource, operation, column };
      const needed = kind === "TABLE" ? required.delete(key(resource.name, operation, column))
        : kind === "FUNCTION" ? requiresFunction(service, resource.name, inspection.routines.find(r => r.oid === resource.oid)!.trigger)
        : kind === "SEQUENCE" ? service === "web" && operation === "USAGE"
        : operation === "CONNECT" || operation === "USAGE";
      if (row.held == null || row.grantable == null || row.delegated == null || row.common == null)
        throw new RoleError("Object changed during permission inspection.");
      if (needed && row.held) existing++;
      if (needed && !row.held) {
        missing.push(item);
        if (!row.grantable) issues.push(`Administrator cannot grant ${describe(item)}`);
      }
      // The ledger uses a table grant. Older messaging functions ship with
      // PUBLIC EXECUTE, are manifest-checked and run as the caller.
      const legacy = row.common && kind === "FUNCTION" && !resource.name.startsWith("chat_");
      const ledgerRead = resource.name === "app_migration" && operation === "SELECT";
      const defaultAccess = row.common && (legacy || (kind === "DATABASE" && ["CONNECT", "TEMPORARY"].includes(operation)) ||
        (kind === "SCHEMA" && operation === "USAGE"));
      if (row.delegated) prohibited.push(`Grant option ${describe(item)}`);
      if (row.common && !defaultAccess)
        prohibited.push(`PUBLIC ${describe(item)}`);
      else if (row.held && !needed && !defaultAccess && !ledgerRead) prohibited.push(describe(item));
    }
    if (required.size) throw new RoleError("Permission inventory references an unknown table or column.");
  }
  const report = { name, existing, missing: missing.map(describe).sort(), prohibited: prohibited.sort(), issues: issues.sort() };
  return { report, missing, oid: role?.oid as number | undefined };
}
