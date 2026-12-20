import type { Client } from "pg";

export type Catalog = Record<string, Record<string, unknown>>;
/** Metadata only. The caller owns the read-only transaction and trusted search path. */
export async function deploymentCatalog(client: Pick<Client, "query">, schema: string): Promise<Catalog> {
  const result: Catalog = {};
  const queries: Record<string, string> = {
    table: `SELECT c.relname AS name, jsonb_build_object('kind',c.relkind,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity) AS spec FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p') AND ((c.relname LIKE 'chat_%' AND c.relname <> 'chat_fixture_owner') OR c.relname='account_group_notification_preference')`,
    column: `SELECT c.relname||'.'||a.attname AS name, jsonb_build_object('type',pg_catalog.format_type(a.atttypid,a.atttypmod),'required',a.attnotnull) AS spec FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND a.attnum>0 AND NOT a.attisdropped AND c.relkind IN ('r','p') AND ((c.relname LIKE 'chat_%' AND c.relname <> 'chat_fixture_owner') OR c.relname='account_group_notification_preference')`,
    constraint: `SELECT c.relname||'.'||k.conname AS name,jsonb_build_object('type',k.contype,'valid',k.convalidated,'definition',pg_catalog.pg_get_constraintdef(k.oid)) AS spec FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid=k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND ((c.relname LIKE 'chat_%' AND c.relname <> 'chat_fixture_owner') OR c.relname='account_group_notification_preference')`,
    index: `SELECT x.relname AS name,jsonb_build_object('valid',i.indisvalid,'ready',i.indisready,'definition',pg_catalog.pg_get_indexdef(i.indexrelid)) AS spec FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indrelid JOIN pg_catalog.pg_class x ON x.oid=i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND ((c.relname LIKE 'chat_%' AND c.relname <> 'chat_fixture_owner') OR c.relname='account_group_notification_preference')`,
    function: `SELECT p.proname||'('||pg_catalog.pg_get_function_identity_arguments(p.oid)||')' AS name,jsonb_build_object('body',p.prosrc,'securityDefiner',p.prosecdef,'settings',p.proconfig,'volatility',p.provolatile,'result',pg_catalog.pg_get_function_result(p.oid)) AS spec FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND (p.proname LIKE 'chat_%' OR p.proname LIKE 'messaging_%' OR p.proname LIKE 'realtime_%' OR p.proname LIKE 'account_presence_%')`,
    trigger: `SELECT c.relname||'.'||t.tgname AS name,jsonb_build_object('enabled',t.tgenabled,'type',t.tgtype,'attributes',t.tgattr::text,'condition',pg_catalog.pg_get_triggerdef(t.oid),'function',p.proname,'localFunction',pn.nspname=n.nspname,'arguments',encode(t.tgargs,'hex')) AS spec FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid=p.pronamespace WHERE n.nspname=$1 AND NOT t.tgisinternal AND (t.tgname LIKE 'chat_%' OR t.tgname LIKE 'messaging_%' OR t.tgname LIKE 'realtime_%' OR t.tgname LIKE 'account_presence_%' OR (c.relname LIKE 'chat_%' AND c.relname <> 'chat_fixture_owner') OR c.relname='account_group_notification_preference')`,
  };
  for (const [kind, sql] of Object.entries(queries)) {
    const { rows } = await client.query<{ name: string; spec: Record<string, unknown> }>(sql, [schema]);
    for (const row of rows) {
      if (kind === "function" && typeof row.spec.body === "string") row.spec.body = row.spec.body.replaceAll("\r\n", "\n");
      // Index DDL qualifies the owning relation even with a trusted search_path.
      if (kind === "index" && typeof row.spec.definition === "string") row.spec.definition = row.spec.definition.replaceAll(` ON ${schema}.`, " ON ").replaceAll(` ON "${schema}".`, " ON ");
      if (kind === "trigger" && typeof row.spec.condition === "string") row.spec.condition = row.spec.condition.replaceAll(`${schema}.`, "__schema__.").replaceAll(`"${schema}".`, "__schema__.");
      result[`${kind}:${row.name}`] = row.spec;
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}
