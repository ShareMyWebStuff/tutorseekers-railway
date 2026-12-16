import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";

type CapturedQuery = Readonly<{ label: string; category: string; text: string; values: readonly unknown[]; writes: boolean }>;
export type PerformanceSqlMetric = Readonly<{ label: string; statements: number; totalMs: number; maximumMs: number }>;
export type PerformancePlanNode = Readonly<{
  node: string; relation?: string; index?: string; estimatedRows?: number; actualRows?: number; loops?: number;
  totalCost?: number; actualTotalMs?: number; sharedHitBlocks?: number; sharedReadBlocks?: number;
  sharedDirtiedBlocks?: number; sharedWrittenBlocks?: number; tempReadBlocks?: number; tempWrittenBlocks?: number;
  sortSpaceKb?: number;
}>;
export type PerformanceSqlPlan = Readonly<{
  label: string; category: string; statementSha256: string; analyzed: boolean; status: "passed" | "failed";
  planningMs?: number; executionMs?: number; nodes: readonly PerformancePlanNode[];
  triggers?: readonly Readonly<{ name: string; calls?: number; timeMs?: number }>[]; errorCode?: string;
  jit?: Readonly<{ functions?: number; generationMs?: number; inliningMs?: number; optimizationMs?: number; emissionMs?: number; totalMs?: number }>;
}>;
const safeName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Deliberately omit raw SQL, conditions, identifiers, parameters and worker payloads. */
export function sanitizePerformancePlan(value: unknown): Pick<PerformanceSqlPlan, "planningMs" | "executionMs" | "nodes" | "triggers" | "jit"> {
  const root = Array.isArray(value) ? value[0] : undefined;
  if (!record(root) || !record(root.Plan)) throw new Error("PostgreSQL returned an invalid execution plan.");
  const nodes: PerformancePlanNode[] = [];
  const visit = (input: unknown, depth = 0) => {
    if (depth > 64 || nodes.length >= 2_000) throw new Error("Execution plan exceeded its bounded report size.");
    if (!record(input) || typeof input["Node Type"] !== "string" || !/^[A-Za-z ]{1,80}$/.test(input["Node Type"])) return;
    const metrics: Record<string, number> = {};
    for (const [source, target] of [["Plan Rows", "estimatedRows"], ["Actual Rows", "actualRows"], ["Actual Loops", "loops"], ["Total Cost", "totalCost"], ["Actual Total Time", "actualTotalMs"], ["Shared Hit Blocks", "sharedHitBlocks"], ["Shared Read Blocks", "sharedReadBlocks"], ["Shared Dirtied Blocks", "sharedDirtiedBlocks"], ["Shared Written Blocks", "sharedWrittenBlocks"], ["Temp Read Blocks", "tempReadBlocks"], ["Temp Written Blocks", "tempWrittenBlocks"], ["Sort Space Used", "sortSpaceKb"]] as const) if (finite(input[source])) metrics[target] = input[source];
    nodes.push({ node: input["Node Type"], ...(safeName(input["Relation Name"]) ? { relation: input["Relation Name"] } : {}), ...(safeName(input["Index Name"]) ? { index: input["Index Name"] } : {}), ...metrics });
    if (Array.isArray(input.Plans)) for (const child of input.Plans) visit(child, depth + 1);
  };
  visit(root.Plan);
  if (!nodes.length) throw new Error("PostgreSQL returned no safe plan nodes.");
  const triggers = Array.isArray(root.Triggers) ? root.Triggers.flatMap((entry: unknown) => record(entry) && safeName(entry["Trigger Name"]) ? [{ name: entry["Trigger Name"], ...(finite(entry.Calls) ? { calls: entry.Calls } : {}), ...(finite(entry.Time) ? { timeMs: entry.Time } : {}) }] : []) : [];
  const jit: NonNullable<PerformanceSqlPlan["jit"]> = {};
  if (record(root.JIT)) {
    if (finite(root.JIT.Functions)) Object.assign(jit, { functions: root.JIT.Functions });
    if (record(root.JIT.Timing)) for (const [source, target] of [["Generation", "generationMs"], ["Inlining", "inliningMs"], ["Optimization", "optimizationMs"], ["Emission", "emissionMs"], ["Total", "totalMs"]] as const) if (finite(root.JIT.Timing[source])) Object.assign(jit, { [target]: root.JIT.Timing[source] });
  }
  return { nodes, ...(finite(root["Planning Time"]) ? { planningMs: root["Planning Time"] } : {}), ...(finite(root["Execution Time"]) ? { executionMs: root["Execution Time"] } : {}), ...(triggers.length ? { triggers } : {}), ...(Object.keys(jit).length ? { jit } : {}) };
}
function category(text: string): string {
  if (/INSERT INTO messaging_api_rate_limit/i.test(text)) return "rate-limit";
  if (/email_notification_/i.test(text)) return "email-outbox";
  if (/push_notification_job|push_subscription/i.test(text)) return "push-outbox";
  if (/conversation_receipt|receiptPolicyGeneration/i.test(text)) return "receipts";
  if (/count\(m\.id\)[\s\S]*unreadMessages/i.test(text)) return "unread-total";
  if (/jsonb_agg[\s\S]*participants/i.test(text) && /lastMessageAt/.test(text)) return "conversation-summary";
  if (/FROM message m/i.test(text) && /ORDER BY m\.sequence/i.test(text)) return "message-history";
  if (/UPDATE conversation SET "nextMessageSequence"/i.test(text)) return "message-allocation";
  if (/INSERT INTO message\s/i.test(text)) return "message-insert";
  if (/UPDATE conversation_participant/i.test(text)) return "participant-update";
  if (/messaging_sync_/i.test(text)) return "recovery";
  return "authorization-or-metadata";
}
const explainable = (text: string) => /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(text);
const writes = (text: string) => /\bINSERT\s+INTO\b|\bUPDATE\s+(?!OF\b|SKIP\b|NOWAIT\b)"?[A-Za-z_][A-Za-z0-9_]*"?|\bDELETE\s+FROM\b/i.test(text) || /\b(?:messaging_append_[a-z_]+|messaging_cleanup_[a-z_]+|pg_notify|set_config)\s*\(/i.test(text);

/** Instrument the actual repository/Views calls; this is not a rewritten approximation of their SQL. */
export function createPerformanceQueryCapture(pool: Pool, options: Readonly<{ maxQueries?: number }> = {}) {
  const maxQueries = options.maxQueries ?? 128;
  if (!Number.isInteger(maxQueries) || maxQueries < 1 || maxQueries > 512) throw new Error("Invalid performance SQL capture bound.");
  const captured = new Map<string, CapturedQuery>(), metrics = new Map<string, { statements: number; totalMs: number; maximumMs: number }>();
  let label = "unlabelled", running = false, truncated = false;
  const wrap = <Target extends object>(target: Target): Target => new Proxy(target, { get(owned, property) {
    const method: unknown = Reflect.get(owned, property);
    if (property === "query" && typeof method === "function") return (...args: unknown[]) => {
      const currentLabel = label, first = args[0];
      const text = typeof first === "string" ? first : record(first) && typeof first.text === "string" ? first.text : "";
      const values = Array.isArray(args[1]) ? args[1] : record(first) && Array.isArray(first.values) ? first.values : [];
      if (running && explainable(text)) {
        const key = `${currentLabel}:${text}`;
        if (!captured.has(key)) { if (captured.size < maxQueries) captured.set(key, { label: currentLabel, category: category(text), text, values: [...values], writes: writes(text) }); else truncated = true; }
      }
      const began = performance.now();
      const result: unknown = Reflect.apply(method, owned, args);
      if (!result || typeof result !== "object" || !("then" in result) || typeof result.then !== "function") throw new Error("SQL capture requires the repository's promise query interface.");
      return Promise.resolve(result).finally(() => {
        if (currentLabel === "unlabelled") return;
        const elapsed = performance.now() - began, previous = metrics.get(currentLabel) ?? { statements: 0, totalMs: 0, maximumMs: 0 };
        metrics.set(currentLabel, { statements: previous.statements + 1, totalMs: previous.totalMs + elapsed, maximumMs: Math.max(previous.maximumMs, elapsed) });
      });
    };
    if (property === "connect" && typeof method === "function") return async () => wrap(await Reflect.apply(method, owned, []) as PoolClient);
    return typeof method === "function" ? method.bind(owned) : method;
  } });
  return {
    pool: wrap(pool),
    async run<Result>(name: string, operation: () => Promise<Result>): Promise<Result> {
      if (running || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error("SQL samples require a bounded label and sequential execution.");
      running = true; label = name;
      try { return await operation(); } finally { running = false; label = "unlabelled"; }
    },
    metrics: (): readonly PerformanceSqlMetric[] => [...metrics].map(([name, sample]) => ({ label: name, ...sample })),
    get truncated() { return truncated; },
    // This snapshot is private in-memory input to EXPLAIN. Never serialize it.
    privateQueries: (): readonly CapturedQuery[] => [...captured.values()],
  };
}

/** Writes default to plan-only. ANALYZE of a write requires a rollback-safe prepared fixture. */
export async function collectPerformanceSqlPlans(pool: Pick<Pool, "connect">, capture: ReturnType<typeof createPerformanceQueryCapture>, options: Readonly<{ schema: string; analyzeWrites?: boolean; signal?: AbortSignal }>): Promise<readonly PerformanceSqlPlan[]> {
  if (!/^perf_[a-f0-9]{32}$/.test(options.schema)) throw new Error("Execution plans require a private performance schema.");
  if (capture.truncated) throw new Error("SQL capture reached its bound; narrow the workload before collecting complete plans.");
  const reports: PerformanceSqlPlan[] = [];
  for (const query of capture.privateQueries()) {
    options.signal?.throwIfAborted();
    const analyzed = !query.writes || options.analyzeWrites === true;
    const base = { label: query.label, category: query.category, statementSha256: createHash("sha256").update(query.text).digest("hex"), analyzed };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const scope = (await client.query<{ schema: string; replicationRole: string }>(`SELECT current_schema() AS schema,current_setting('session_replication_role') AS "replicationRole"`)).rows[0];
      if (scope?.schema !== options.schema || scope.replicationRole !== "origin") throw new Error("Execution plan scope does not match the owned performance schema.");
      await client.query(`SET LOCAL search_path="${options.schema}",pg_catalog`);
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'");
      const result = await client.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (${analyzed ? "ANALYZE, BUFFERS, " : ""}FORMAT JSON) ${query.text}`, [...query.values]);
      reports.push({ ...base, status: "passed", ...sanitizePerformancePlan(result.rows[0]?.["QUERY PLAN"]) });
    } catch (error) {
      const code = record(error) && typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : "PLAN_UNAVAILABLE";
      reports.push({ ...base, status: "failed", nodes: [], errorCode: code });
    } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
  }
  return reports;
}
