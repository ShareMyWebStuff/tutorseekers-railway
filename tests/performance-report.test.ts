import assert from "node:assert/strict";
import test from "node:test";
import { parsePerformanceConfig } from "../benchmarks/performance/config.js";
import { performanceReportRow, summarizePerformanceReports } from "../benchmarks/performance/report.js";

function evidence() {
  const manifest = { version: 1, execution: "production-next-and-compiled-realtime", buildId: "fixture-build", sha256: "a".repeat(64) };
  return {
    version: 1, measuredAt: "2026-12-16T12:00:00.000Z",
    summary: { scenario: "load", success: true, buildId: "fixture-build", configuredUsers: 1000, connectedAtScenarioStart: 1000, steadySeconds: 900, dataset: { users: 10000, conversations: 50000, messages: 200000 }, observedDatasetBeforeRun: { users: 10000, conversations: 50000, messages: 200100 } },
    config: { users: 1000, steadySeconds: 900, connectionSeconds: 60 },
    result: {
      successful: true, partial: false, correctnessVerification: "VERIFIED", configuredSteadySeconds: 900, measuredSteadySeconds: 900,
      maximumConnectedUsers: 1000, minimumConnectedUsers: 1000, completedMessagesPerSecond: 50, acceptedMessagesPerSecondInWindow: 51,
      httpRequests: 10000, unexpectedHttpFailures: 0, typingTimeouts: 0, reconnectFailures: 0,
      correctness: { verification: "VERIFIED", missingSuccessfulCommits: 0, duplicatePersisted: 0, unauthorizedDeliveries: 0, invalidRealtimeEvents: 0, missingAfterReconciliation: 0, unreadDiscrepancies: 0, verificationErrors: 0, deliveryTimeouts: 0, assertionFailures: 0, reconnectFailures: 0 },
    },
    runtimeBefore: manifest, runtimeAfter: { verified: true, before: manifest, after: manifest },
    teardown: { activeChildren: 0, watchdogStopped: true, leaseReleased: true, abortCategory: null as string | null, children: [{ kind: "web", expected: "graceful", expectedSignal: "SIGTERM", outcome: "graceful", forced: false, exited: true, exitCode: 143, signal: null, listenersReleased: true }] },
  };
}

test("capacity requires complete explicit consistency, runtime verification and expected closed resources", () => {
  const row = performanceReportRow(evidence(), "dist/performance/runs/actual/result.json");
  assert.equal(row.exactCorrectnessVerified, true);
  assert.deepEqual(row.qualificationFailures, []);
  assert.equal(row.submittedPerSecond, 51);
  assert.equal(row.durationSeconds, 900);
  assert.equal(row.initialMessages, 200100);
  assert.equal(row.datasetCountScope, "observed-before-run");
  assert.equal(row.usersObservationScope, "sampled-steady-peak");
  const summary = summarizePerformanceReports([row]);
  assert.equal(summary.maximumVerifiedSteadyConcurrentUsers, 1000);
  assert.equal(summary.maximumVerifiedCommittedMessagesPerSecond, 50);
  assert.equal(summary.attemptedFifteenMinuteThousandUserRuns, 1);
  assert.equal(summary.qualifiedFifteenMinuteThousandUserRuns, 1);
});

test("legacy zero counters, missing verification and partial or failed evidence never qualify capacity", () => {
  const partial = evidence(); partial.result.partial = true;
  const failed = evidence(); failed.summary.success = false;
  const resultFailed = evidence(); resultFailed.result.successful = false;
  const unverified = evidence(); unverified.result.correctnessVerification = "NOT VERIFIED";
  const legacy = evidence();
  const legacyResult = { ...legacy.result, successful: undefined, partial: undefined, correctnessVerification: undefined, correctness: { missingSuccessfulCommits: 0, duplicatePersisted: 0, unauthorizedDeliveries: 0, missingAfterReconciliation: 0, unreadDiscrepancies: 0, assertionFailures: 0 } };
  const rows = [partial, failed, resultFailed, unverified, { ...legacy, result: legacyResult }].map((source, index) => performanceReportRow(source, `case-${index}`));
  assert(rows.every(row => !row.exactCorrectnessVerified && row.users === 1000 && row.committedPerSecond === 50));
  assert.equal(rows[1].status, "FAIL");
  const summary = summarizePerformanceReports(rows);
  assert.equal(summary.maximumObservedConcurrentUsers, 1000);
  assert.equal(summary.maximumVerifiedSteadyConcurrentUsers, 0);
  assert.equal(summary.maximumVerifiedCommittedMessagesPerSecond, 0);
  assert.equal(summary.attemptedFifteenMinuteThousandUserRuns, 5);
  assert.equal(summary.qualifiedFifteenMinuteThousandUserRuns, 0);
});

test("protocol errors, failed delivery and unavailable verification disqualify otherwise successful rows", () => {
  for (const key of ["invalidRealtimeEvents", "verificationErrors", "deliveryTimeouts", "reconnectFailures"] as const) {
    const source = evidence(); source.result.correctness[key] = 1;
    const row = performanceReportRow(source, key);
    assert.equal(row.exactCorrectnessVerified, false, key);
    assert(row.qualificationFailures.includes("exact-correctness-counters-incomplete-or-nonzero"));
  }
  const source = evidence(); source.result.typingTimeouts = 1;
  assert.equal(performanceReportRow(source, "typing-failed").exactCorrectnessVerified, false);
});

test("missing, false or inconsistent runtime proofs cannot qualify measured results", () => {
  const source = evidence();
  const cases = [
    { ...source, runtimeAfter: undefined },
    { ...source, runtimeAfter: { ...source.runtimeAfter, verified: false } },
    { ...source, runtimeAfter: { ...source.runtimeAfter, after: { ...source.runtimeAfter.after, sha256: "b".repeat(64) } } },
    { ...source, runtimeBefore: { ...source.runtimeBefore, buildId: "different-build" } },
  ];
  for (const value of cases) assert(performanceReportRow(value, "invalid-runtime").qualificationFailures.includes("runtime-not-verified"));
});

test("cleanup requires released ownership and every expected child exit rather than zero active count alone", () => {
  const source = evidence();
  const cases = [
    { ...source, teardown: undefined },
    { ...source, teardown: { ...source.teardown, watchdogStopped: false } },
    { ...source, teardown: { ...source.teardown, leaseReleased: false } },
    { ...source, teardown: { ...source.teardown, activeChildren: 1 } },
    { ...source, teardown: { ...source.teardown, abortCategory: "unexpected-child-exit" } },
    ...[{ forced: true }, { exited: false }, { listenersReleased: false }, { outcome: "unexpected" }, { expected: "none" }].map(patch => ({ ...source, teardown: { ...source.teardown, children: [{ ...source.teardown.children[0], ...patch }] } })),
  ];
  for (const value of cases) assert(performanceReportRow(value, "failed-cleanup").qualificationFailures.includes("owned-resources-not-closed"));
  const expectedCrash = { ...source, teardown: { ...source.teardown, children: [{ ...source.teardown.children[0], kind: "realtime", expected: "crash", outcome: "expected-crash", exitCode: null }] } };
  assert.equal(performanceReportRow(expectedCrash, "intentional-owned-crash").exactCorrectnessVerified, true);
});

test("requested duration is distinct from exact measured duration and qualified full executions", () => {
  const short = evidence(); short.result.measuredSteadySeconds = 899.999;
  const underconnected = evidence(); underconnected.result.minimumConnectedUsers = 999;
  const soak = evidence(); soak.summary.scenario = "soak"; soak.result.configuredSteadySeconds = 3600; soak.result.measuredSteadySeconds = 3599.999;
  const rows = [short, underconnected, soak].map(value => performanceReportRow(value, "short-target"));
  const summary = summarizePerformanceReports(rows);
  assert.equal(summary.attemptedFifteenMinuteThousandUserRuns, 2);
  assert.equal(summary.qualifiedFifteenMinuteThousandUserRuns, 0);
  assert.equal(summary.attemptedHourSoakRuns, 1);
  assert.equal(summary.qualifiedHourSoakRuns, 0);
  soak.result.measuredSteadySeconds = 3600;
  assert.equal(summarizePerformanceReports([performanceReportRow(soak, "full-soak")]).qualifiedHourSoakRuns, 1);
  const missingDuration = performanceReportRow({ ...evidence(), result: { ...evidence().result, measuredSteadySeconds: undefined } }, "unmeasured");
  assert.equal(missingDuration.durationSeconds, null);
  assert.equal(missingDuration.exactCorrectnessVerified, false);
  assert.equal(summarizePerformanceReports([missingDuration]).maximumVerifiedSteadyConcurrentUsers, 0);
  assert.equal(summarizePerformanceReports([missingDuration]).qualifiedFifteenMinuteThousandUserRuns, 0);
});

test("legacy observations retain their start-only scope without fabricating current rate or HTTP denominator", () => {
  const original = evidence();
  const source = { ...original, summary: { ...original.summary, observedDatasetBeforeRun: undefined }, result: { ...original.result, maximumConnectedUsers: undefined, acceptedMessagesPerSecondInWindow: undefined, acceptedMessagesPerSecond: 99, httpRequests: undefined, requests: 1000, unexpectedFailures: 10 } };
  const row = performanceReportRow(source, "legacy-observation");
  assert.equal(row.users, 1000);
  assert.equal(row.usersObservationScope, "scenario-start-only");
  assert.equal(row.submittedPerSecond, null);
  assert.equal(row.failureRatePercent, null);
  assert.equal(row.initialMessages, 200000);
  assert.equal(row.datasetCountScope, "seed-manifest");
});

test("idle long-duration opt-in applies to the connection window actually executed", () => {
  const idle = ["--scenario", "idle", "--users", "10", "--steady-seconds", "10"];
  assert.equal(parsePerformanceConfig([...idle, "--connection-seconds", "900"]).connectionSeconds, 900);
  assert.throws(() => parsePerformanceConfig([...idle, "--connection-seconds", "901"]), /--high-load/);
  assert.throws(() => parsePerformanceConfig([...idle, "--connection-seconds", "86400"]), /--high-load/);
  assert.equal(parsePerformanceConfig([...idle, "--connection-seconds", "86400", "--high-load"]).connectionSeconds, 86400);
  // Idle ignores steady-seconds, while ordinary scenarios ignore connection-seconds.
  assert.equal(parsePerformanceConfig([...idle.slice(0, 4), "--steady-seconds", "86400", "--connection-seconds", "10"]).connectionSeconds, 10);
  assert.equal(parsePerformanceConfig(["--scenario", "smoke", "--connection-seconds", "86400"]).steadySeconds, 10);
  assert.throws(() => parsePerformanceConfig(["--scenario", "smoke", "--steady-seconds", "901"]), /--high-load/);
});
