import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { relative, resolve, join } from "node:path";
import { performanceRoot, workspaceRoot, outputPath, ensurePerformanceDirectory, readPrivateJson } from "./safety.js";
import { scenarioNames } from "./config.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown) => typeof value === "string" ? value.replace(/[|`\r\n<>]/g, " ").slice(0, 200) : "—";
export type PerformanceReportRow = Readonly<{
  scenario: string; status: "PASS" | "FAIL"; measuredAt: string; users: number | null;
  usersObservationScope: "sampled-steady-peak" | "scenario-start-only" | "not-recorded";
  configuredUsers: number | null; minimumUsers: number | null; configuredDurationSeconds: number | null; durationSeconds: number | null;
  submittedPerSecond: number | null; committedPerSecond: number | null;
  messageP95Ms: number | null; historyP95Ms: number | null; unreadP95Ms: number | null;
  failures: number | null; failureRatePercent: number | null;
  initialUsers: number | null; initialConversations: number | null; initialMessages: number | null;
  datasetCountScope: "observed-before-run" | "seed-manifest";
  evidence: string; productionBuild: string; exactCorrectnessVerified: boolean; qualificationFailures: readonly string[];
}>;

const correctnessCounters = ["missingSuccessfulCommits", "duplicatePersisted", "unauthorizedDeliveries", "invalidRealtimeEvents", "missingAfterReconciliation", "unreadDiscrepancies", "verificationErrors", "deliveryTimeouts", "assertionFailures", "reconnectFailures"] as const;

function runtimeVerified(source: ObjectValue, summary: ObjectValue) {
  const original = source.runtimeBefore, verification = source.runtimeAfter;
  if (!object(original) || !object(verification) || verification.verified !== true || !object(verification.before) || !object(verification.after)) return false;
  const before = verification.before, after = verification.after;
  return [original, before, after].every(manifest => manifest.version === 1 && manifest.execution === "production-next-and-compiled-realtime" && manifest.buildId === summary.buildId && typeof manifest.sha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.sha256)) && original.sha256 === before.sha256 && before.sha256 === after.sha256;
}

function teardownClosed(value: unknown) {
  if (!object(value) || value.watchdogStopped !== true || value.leaseReleased !== true || value.activeChildren !== 0 || value.abortCategory !== null || !Array.isArray(value.children)) return false;
  // The owned lifecycle classifies intentional Next SIGTERM/143 shutdowns.
  // A raw exit code cannot establish that a child completed its expected stop.
  return value.children.every(child => object(child) && child.exited === true && child.listenersReleased === true && child.forced === false && (child.expected === "graceful" && child.outcome === "graceful" || child.expected === "crash" && child.outcome === "expected-crash"));
}

export function performanceReportRow(source: unknown, evidence: string): PerformanceReportRow {
  assert(object(source) && source.version === 1 && object(source.summary), "Only actual structured load reports may be aggregated.");
  const summary = source.summary, result = object(source.result) ? source.result : {}, config = object(source.config) ? source.config : {};
  const observedDataset = object(summary.observedDatasetBeforeRun), dataset = observedDataset ? summary.observedDatasetBeforeRun as ObjectValue : object(summary.dataset) ? summary.dataset : {};
  assert(typeof summary.scenario === "string" && (scenarioNames as readonly string[]).includes(summary.scenario));
  const metrics = object(result.metrics) ? result.metrics : {}, metric = (key: string) => object(metrics[key]) ? metrics[key] as ObjectValue : {};
  const requestCount = number(result.httpRequests), failures = number(result.unexpectedHttpFailures);
  const correctness = object(result.correctness) ? result.correctness : {}, qualificationFailures: string[] = [];
  const peak = number(result.maximumConnectedUsers), start = number(summary.connectedAtScenarioStart), minimum = number(result.minimumConnectedUsers), measuredSeconds = number(result.measuredSteadySeconds ?? result.observedSteadySeconds);
  if (summary.success !== true || result.successful !== true || source.correctnessFailure != null) qualificationFailures.push("scenario-not-successful");
  if (result.partial !== false || result.executionFailure != null) qualificationFailures.push("complete-result-not-explicit");
  if (result.correctnessVerification !== "VERIFIED" || correctness.verification !== "VERIFIED") qualificationFailures.push("correctness-not-explicitly-verified");
  if (!correctnessCounters.every(key => correctness[key] === 0) || result.typingTimeouts !== 0 || result.reconnectFailures !== 0) qualificationFailures.push("exact-correctness-counters-incomplete-or-nonzero");
  if (measuredSeconds === null || measuredSeconds <= 0 || peak === null || minimum === null || minimum > peak) qualificationFailures.push("steady-measurement-incomplete-or-inconsistent");
  if (!runtimeVerified(source, summary)) qualificationFailures.push("runtime-not-verified");
  if (!teardownClosed(source.teardown)) qualificationFailures.push("owned-resources-not-closed");
  const configuredDuration = result.configuredSteadySeconds ?? (summary.scenario === "idle" ? config.connectionSeconds : config.steadySeconds) ?? summary.steadySeconds;
  return {
    scenario: summary.scenario, status: summary.success === true ? "PASS" : "FAIL", measuredAt: text(source.measuredAt),
    users: peak ?? start, usersObservationScope: peak !== null ? "sampled-steady-peak" : start !== null ? "scenario-start-only" : "not-recorded",
    configuredUsers: number(summary.configuredUsers ?? config.users), minimumUsers: minimum, configuredDurationSeconds: number(configuredDuration), durationSeconds: measuredSeconds,
    submittedPerSecond: number(result.acceptedMessagesPerSecondInWindow), committedPerSecond: number(result.completedMessagesPerSecond ?? result.committedMessagesPerSecond),
    messageP95Ms: number(metric("http.send").p95Ms), historyP95Ms: number(metric("http.history").p95Ms), unreadP95Ms: number(metric("http.unread").p95Ms),
    failures, failureRatePercent: requestCount && failures !== null ? failures / requestCount * 100 : null,
    initialUsers: number(dataset.users), initialConversations: number(dataset.conversations), initialMessages: number(dataset.messages), datasetCountScope: observedDataset ? "observed-before-run" : "seed-manifest",
    evidence: text(evidence), productionBuild: text(summary.buildId), exactCorrectnessVerified: qualificationFailures.length === 0, qualificationFailures,
  };
}

export function summarizePerformanceReports(rows: readonly PerformanceReportRow[]) {
  const verified = rows.filter(row => row.exactCorrectnessVerified);
  const requestedLoad = (row: PerformanceReportRow) => row.scenario === "load" && (row.configuredUsers ?? 0) >= 1000 && (row.configuredDurationSeconds ?? 0) >= 900;
  const requestedSoak = (row: PerformanceReportRow) => row.scenario === "soak" && (row.configuredDurationSeconds ?? 0) >= 3600;
  return {
    maximumObservedConcurrentUsers: Math.max(0, ...rows.map(row => row.users ?? 0)),
    maximumVerifiedSteadyConcurrentUsers: Math.max(0, ...verified.map(row => row.minimumUsers ?? 0)),
    maximumVerifiedCommittedMessagesPerSecond: Math.max(0, ...verified.map(row => row.committedPerSecond ?? 0)),
    attemptedFifteenMinuteThousandUserRuns: rows.filter(requestedLoad).length,
    qualifiedFifteenMinuteThousandUserRuns: verified.filter(row => requestedLoad(row) && (row.minimumUsers ?? 0) >= 1000 && (row.durationSeconds ?? 0) >= 900).length,
    attemptedHourSoakRuns: rows.filter(requestedSoak).length,
    qualifiedHourSoakRuns: verified.filter(row => requestedSoak(row) && (row.durationSeconds ?? 0) >= 3600).length,
  };
}
async function locateResults() {
  const files: string[] = []; let folders = 0;
  const visit = async (folder: string, depth: number) => {
    assert(++folders <= 1000 && depth <= 12, "Performance report directory bound exceeded.");
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ["datasets", "reports", "private"].includes(entry.name)) continue;
      const child = join(folder, entry.name);
      if (entry.isDirectory()) await visit(child, depth + 1);
      else if (entry.isFile() && entry.name === "result.json") { assert(files.length < 1000); files.push(child); }
    }
  };
  await visit(performanceRoot, 0); return files.sort();
}
export async function collectPerformanceReports(): Promise<PerformanceReportRow[]> {
  await ensurePerformanceDirectory(performanceRoot); const rows: PerformanceReportRow[] = [];
  for (const file of await locateResults()) rows.push(performanceReportRow(await readPrivateJson<unknown>(file), relative(workspaceRoot, file).replaceAll("\\", "/")));
  return rows;
}
async function main() {
  const args = process.argv.slice(2); assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Use only --output for the aggregate report.");
  const destination = outputPath(args[1] ?? `reports/${Date.now()}`); await ensurePerformanceDirectory(destination);
  const rows = await collectPerformanceReports(); assert(rows.length, "Execute an owned performance scenario before reporting capacity.");
  const demonstrated = summarizePerformanceReports(rows);
  const data = { version: 1, generatedAt: new Date().toISOString(), rows, demonstrated, capacityQualification: "Only explicitly complete, successful runs with exact verified consistency, matching runtime manifests and expected closed owned resources qualify for capacity. Observed failed/partial/legacy rows and requested-duration attempts remain separate; configured duration is never measured duration.", externalProviderDelivery: "NOT TESTED", productionDeployment: "NOT TESTED" };
  await writeFile(join(destination, "results.json"), `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
  const markdown = [
    "# Actual performance executions", "", "All rows are executed workloads, including failed and unqualified legacy runs. Public login and preauthenticated preparation remain separate in each source result. Observed users may be a sampled peak or only the scenario-start count; each JSON row labels its scope.", "",
    "| Scenario | Status | Capacity qualified | Observed users | Minimum users | Measured seconds | Completed messages/s | Send p95 ms | History p95 ms | Unread p95 ms | Unexpected HTTP failure % | Evidence |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...rows.map(row => `| ${row.scenario} | ${row.status} | ${row.exactCorrectnessVerified ? "YES" : "NO"} | ${row.users ?? "NOT TESTED"} | ${row.minimumUsers ?? "NOT TESTED"} | ${row.durationSeconds ?? "NOT TESTED"} | ${row.committedPerSecond?.toFixed(3) ?? "NOT TESTED"} | ${row.messageP95Ms ?? "NOT TESTED"} | ${row.historyP95Ms ?? "NOT TESTED"} | ${row.unreadP95Ms ?? "NOT TESTED"} | ${row.failureRatePercent?.toFixed(4) ?? "NOT TESTED"} | ${row.evidence} |`), "",
    `Maximum observed concurrency: ${demonstrated.maximumObservedConcurrentUsers}. Maximum qualified steady concurrency: ${demonstrated.maximumVerifiedSteadyConcurrentUsers}.`, "",
    `Requested 15-minute/1000-user runs: ${demonstrated.attemptedFifteenMinuteThousandUserRuns}; qualified full runs: ${demonstrated.qualifiedFifteenMinuteThousandUserRuns}. Requested hour soaks: ${demonstrated.attemptedHourSoakRuns}; qualified full soaks: ${demonstrated.qualifiedHourSoakRuns}.`, "",
    "This aggregate does not certify Railway sizing, external email/push delivery, physical devices or unexecuted targets.", "",
  ].join("\n");
  await writeFile(join(destination, "results.md"), markdown, { flag: "wx" });
  console.log(JSON.stringify({ executions: rows.length, demonstrated, reportDirectory: relative(workspaceRoot, destination).replaceAll("\\", "/") }));
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(() => { console.error("Performance aggregation rejected invalid evidence or output ownership."); process.exitCode = 1; });
