import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { cpus, freemem, totalmem, platform, release } from "node:os";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parsePerformanceConfig } from "./config.js";
import { createPerformanceDataset, loadPerformanceDataset, cleanupPerformanceDataset, createPerformanceContext } from "./context.js";
import { performanceProfiles } from "./seed-model.js";
import { preparePerformanceCohort, runMixedPerformance, runLargeHistory, runOwnedReliability } from "./runner.js";
import { runPerformanceNotificationScenario } from "./notification-scenario.js";
import { runBrowserPerformance } from "./browser.js";
import { ensurePerformanceDirectory } from "./safety.js";
import { runPerformanceSqlScenario } from "./plans-scenario.js";
import { runPerformanceResilience } from "./resilience.js";

async function main() {
  const command = process.argv[2] ?? "run";
  assert(["seed", "run", "plans", "cleanup", "report"].includes(command), "Use seed, run, plans, cleanup or report.");
  const argumentsList = process.argv.slice(3);
  if (command === "plans" && !argumentsList.includes("--scenario")) argumentsList.push("--scenario", "plans");
  const config = parsePerformanceConfig(argumentsList);
  if (command === "seed") {
    assert(config.profile === "small" || config.highLoad, "Medium/large seed requires explicit --high-load.");
    const handle = await createPerformanceDataset(config.profile, config.seed, Math.min(5000, performanceProfiles[config.profile].users));
    console.log(JSON.stringify({ seeded: true, runId: handle.owner.runId, profile: handle.dataset.profile, counts: handle.dataset.counts, distribution: handle.dataset.distribution, credentials: "private-local-file-not-report-output" })); return;
  }
  if (command === "cleanup") { const runId = config.runId ?? (await loadPerformanceDataset()).owner.runId; console.log(JSON.stringify(await cleanupPerformanceDataset(runId))); return; }
  if (command === "report") { const value = JSON.parse(await readFile(join(config.output, "result.json"), "utf8")) as { summary: unknown }; console.log(JSON.stringify(value.summary, null, 2)); return; }
  const handle = await loadPerformanceDataset(config.runId); assert.equal(handle.dataset.profile, config.profile, "Select the profile actually seeded for this run.");
  await ensurePerformanceDirectory(config.output);
  const resultPath = join(config.output, "result.json");
  try { await readFile(resultPath); throw new Error("Result evidence already exists; use a new --output path."); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  const context = createPerformanceContext(config, handle);
  const cancel = () => context.abort(new Error("Operator cancelled the owned load run."));
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  const began = performance.now(); let result: unknown, failure: string | undefined, successful = false;
  let assertionDiagnostic: Readonly<{ check: string; source?: string; actual?: number | boolean; expected?: number | boolean }> | undefined;
  let phase = "ownership-and-runtime", runtimeBefore: unknown, runtimeAfter: unknown, connectedAtScenarioStart = 0;
  let observedDataset: Readonly<{ users: number; conversations: number; messages: number }> | undefined;
  let databaseConfiguration: Record<string, number | boolean> | undefined;
  let cohort: Awaited<ReturnType<typeof preparePerformanceCohort>> | undefined;
  const commit = execFileSync("git", ["-c", "safe.directory=D:/projects/railway/tutorseekers-railway", "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
  const buildId = (await readFile(resolve(".next/BUILD_ID"), "utf8")).trim();
  console.log(JSON.stringify({ phase: "start", scenario: config.scenario, requestedUsers: config.users, profile: config.profile, buildId }));
  try {
    runtimeBefore = await context.runtimeManifest();
    await context.assertOwned();
    databaseConfiguration = (await context.pool.query<Record<string, number | boolean>>(`SELECT current_setting('server_version_num')::int AS "serverVersionNumber",
      current_setting('max_connections')::int AS "maxConnections",pg_size_bytes(current_setting('shared_buffers'))::float8 AS "sharedBuffersBytes",
      pg_size_bytes(current_setting('work_mem'))::float8 AS "workMemBytes",pg_size_bytes(current_setting('maintenance_work_mem'))::float8 AS "maintenanceWorkMemBytes",
      pg_size_bytes(current_setting('effective_cache_size'))::float8 AS "effectiveCacheBytes",current_setting('max_parallel_workers_per_gather')::int AS "maxParallelWorkersPerGather",
      current_setting('jit')='on' AS "jitEnabled",current_setting('jit_above_cost')::float8 AS "jitAboveCost"`)).rows[0];
    observedDataset = (await context.pool.query<{ users: number; conversations: number; messages: number }>(`SELECT (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages`)).rows[0];
    if (config.scenario === "plans") {
      phase = "actual-production-sql-sampling";
      const sql = await runPerformanceSqlScenario({ pool: context.pool, handle, signal: context.signal, includeWriteSamples: true }); result = sql; successful = sql.status === "passed";
    } else if (config.scenario === "notifications") {
      phase = "notification-setup-and-processing";
      const notifications = await runPerformanceNotificationScenario({ pool: context.pool, dataset: handle.dataset, password: handle.password, secret: handle.secret, baseUrl: config.webOrigin, assertOwned: context.assertOwned, signal: context.signal, recipientLimit: config.profile === "small" ? 10 : 1000, workers: 2, maxDurationMs: 180000, progress: value => console.log(JSON.stringify({ ...value, phase: `notifications.${value.phase}` })) }); result = notifications; successful = notifications.workerSqlPlanStatus === "passed";
    } else {
      phase = "production-service-startup";
      await context.startService("web"); const realtime = await context.startService("realtime");
      phase = "credential-preparation-and-connection-ramp";
      cohort = await preparePerformanceCohort(context);
      connectedAtScenarioStart = [...cohort.clients.values()].filter(client => client.diagnostics().connected).length;
      console.log(JSON.stringify({ phase: "authenticated-and-connected", scenario: config.scenario, users: cohort.clients.size, mode: cohort.setup.authentication }));
      phase = `scenario-${config.scenario}`;
      if (config.scenario === "resilience") {
        const pair = cohort.pairs[0]; assert(pair, "Resilience requires a current authorized conversation pair.");
        const recovered = await runPerformanceResilience({ pool: context.pool, handle, sender: cohort.clients.get(pair.senderUserId)!, recipient: cohort.clients.get(pair.recipientUserId)!, conversationId: pair.conversationId, webOrigin: config.webOrigin, realtimeOrigin: realtime.origin, assertOwned: context.assertOwned, signal: context.signal, allowDatabasePause: config.allowChaos });
        result = recovered; successful = recovered.listener.status === "PASS" && (!config.allowChaos || recovered.databasePause.status === "PASS");
      }
      else if (["multi-instance", "reconnect", "sessions"].includes(config.scenario)) { result = await runOwnedReliability(context, cohort, realtime); successful = true; }
      else if (config.scenario === "history") { const history = await runLargeHistory(context, cohort); result = history; successful = history.successful; }
      else if (config.scenario === "browser") { const browser = await runBrowserPerformance(context, cohort); result = browser; successful = browser.successful; }
      else { const mixed = await runMixedPerformance(context, cohort); result = mixed; successful = mixed.successful; }
      phase = "connection-ramp-down";
      const downStart = performance.now(), clients = [...cohort.clients.values()];
      for (const [index, client] of clients.entries()) { const wait = config.downSeconds * 1000 * index / Math.max(1, clients.length - 1) - (performance.now() - downStart); if (wait > 0) await pause(wait); client.close(); }
    }
  } catch (error) {
    successful = false; failure = context.signal.aborted ? "resource-ceiling-or-operator-abort" : error instanceof Error && error.name === "AssertionError" ? "correctness-assertion-failed" : error instanceof Error && error.name === "PerformanceClientError" ? "authenticated-application-request-failed" : "performance-scenario-failed";
    if (error instanceof assert.AssertionError) {
      const safe = (value: unknown) => typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) ? value : undefined;
      const check = error.message.split("\n")[0].replace(/\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi, "[identifier]").replace(/\b(?:https?|postgres(?:ql)?):\/\/\S+/gi, "[address]").replace(/\b[^\s@]+@[^\s@]+\b/g, "[address]").replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[opaque]").slice(0, 200);
      const source = error.stack?.match(/benchmarks[\\/]performance[\\/][A-Za-z0-9_.-]+\.ts:\d+:\d+/)?.[0].replaceAll("\\", "/");
      assertionDiagnostic = { check, source, actual: safe(error.actual), expected: safe(error.expected) };
    }
  }
  finally {
    cohort?.close();
    try { runtimeAfter = await context.verifyRuntime(); } catch { successful = false; failure = "executed-runtime-or-source-changed"; }
    try { await context.close(); } catch { successful = false; failure = "owned-resource-cleanup-failed"; }
    process.off("SIGINT", cancel); process.off("SIGTERM", cancel);
  }
  const samples = context.processSamples(), commandLine = process.argv.slice(2);
  const authentication = config.scenario === "notifications" ? "worker-fixture-credential-verification-outside-processing" : config.scenario === "plans" ? "internal-production-credential-verification-not-http" : cohort?.setup.authentication ?? (config.preparedSessions ? "credential-verified-server-api" : "public-http-signin");
  const summary = { scenario: config.scenario, success: successful && !failure, ...(failure ? { failure, failurePhase: phase, assertionDiagnostic } : {}), durationMs: performance.now() - began, profile: handle.dataset.profile, dataset: handle.dataset.counts, observedDatasetBeforeRun: observedDataset, configuredUsers: config.users, connectedAtScenarioStart, requestedMessagesPerSecond: config.messagesPerSecond, steadySeconds: config.steadySeconds, authPreparation: authentication, buildId, commit, noExternalProviderCalls: true, productionDeployment: false };
  const report = { version: 1, measuredAt: new Date().toISOString(), summary, config: { ...config, output: undefined, runId: undefined }, environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model, logicalCPUs: cpus().length, totalMemoryBytes: totalmem(), freeMemoryBytes: freemem(), postgres: databaseConfiguration }, command: [process.execPath, "--import", "tsx", "benchmarks/performance/cli.ts", ...commandLine], commandSha256: createHash("sha256").update(JSON.stringify(commandLine)).digest("hex"), result, resources: samples, runtimeBefore, runtimeAfter, teardown: context.teardownDiagnostics(), correctnessFailure: failure, rawSourceIdentifiersIncluded: false, limitation: "Node HTTP/socket clients do not certify rendered DOM deduplication or external notification delivery." };
  await writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  await writeFile(join(config.output, "summary.md"), `# ${config.scenario} performance result\n\nStatus: **${summary.success ? "PASS" : "FAIL"}**\n\nProduction build: ${buildId}; commit: ${commit}.\n\nDataset: ${handle.dataset.counts.users} users, ${handle.dataset.counts.conversations} conversations, ${handle.dataset.counts.messages} initial messages.\n\nRequested concurrency: ${config.users}. See result.json for measured connections, throughput, conservative1ms p50/p95/p99, correctness and resource evidence.\n\nAuthentication mode: ${summary.authPreparation}; preparation is excluded from steady-state throughput. No external notification provider was called.\n`, { flag: "wx" });
  console.log(JSON.stringify(summary)); if (!summary.success) process.exitCode = 1;
}
void main().catch(error => { console.error(JSON.stringify({ failure: "performance-command-rejected", category: error instanceof Error ? error.name : "unknown", detail: error instanceof Error && error.name === "AssertionError" ? error.message.split("\n")[0] : "Inspect the guarded command configuration and retained evidence." })); process.exitCode = 1; });
