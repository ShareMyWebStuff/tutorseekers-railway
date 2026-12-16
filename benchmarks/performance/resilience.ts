import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";
import type { DatasetHandle } from "./context.js";
import type { PerformanceClient } from "./client.js";
import { assertOwnedSchema, localOrigin, performanceDatabaseUrl } from "./safety.js";
import { performanceEventually, verifyPerformanceUnread } from "./reliability.js";
import { assertPerformanceTaskContainer, createPerformanceDockerControl, preflightPerformanceDatabasePause, PerformancePauseBlocked, type DatabasePauseResult } from "./database-pause-child.js";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export function assertPerformanceResiliencePool(pool: Pick<Pool, "options">, environment: NodeJS.ProcessEnv = process.env) {
  const target = new URL(performanceDatabaseUrl(environment)), configured = pool.options.connectionString;
  assert(typeof configured === "string", "Resilience requires its explicit owned database URL."); const actual = new URL(configured);
  assert(actual.protocol === target.protocol && actual.hostname === target.hostname && actual.port === target.port && actual.pathname === target.pathname && actual.username === target.username && actual.password === target.password && [...actual.searchParams.keys()].every(key => ["options", "application_name"].includes(key)), "Resilience database scope differs from the guarded local target.");
}
async function status(origin: string, path: "/ready" | "/api/health/live" | "/api/health/ready", signal?: AbortSignal) {
  try { const response = await fetch(new URL(path, origin), { signal: AbortSignal.any([AbortSignal.timeout(1600), ...(signal ? [signal] : [])]), redirect: "error", cache: "no-store" }); await response.body?.cancel(); return response.status; }
  catch { return 0; }
}

/** The SQL target is rechecked at termination, never a broad listener kill. */
export async function verifyPerformanceListenerRecovery(options: Readonly<{
  pool: Pick<Pool, "query">; applicationName: string; assertOwned(): Promise<void>; ready(): Promise<boolean>; signal?: AbortSignal;
}>) {
  assert(/^perf_[a-f0-9]{32}_listener-0$/.test(options.applicationName), "Only the exact owned first listener may be disrupted.");
  await options.assertOwned(); options.signal?.throwIfAborted();
  const select = `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND application_name=$1
    AND backend_type='client backend' AND pid<>pg_backend_pid() ORDER BY pid LIMIT 2`;
  const candidates = (await options.pool.query<{ pid: number }>(select, [options.applicationName])).rows;
  if (candidates.length !== 1 || !Number.isSafeInteger(candidates[0].pid) || candidates[0].pid < 1) return { status: "BLOCKED" as const, reason: "owned-listener-not-unique" as const };
  const previousPid = candidates[0].pid;
  options.signal?.throwIfAborted();
  const result = await options.pool.query<{ terminated: boolean }>(`SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
    WHERE pid=$1 AND datname=current_database() AND usename=current_user AND application_name=$2 AND backend_type='client backend' AND pid<>pg_backend_pid()`, [previousPid, options.applicationName]);
  assert(result.rows.length === 1 && result.rows[0].terminated, "Owned listener termination was not confirmed.");
  let replacementPid = 0;
  await performanceEventually(async () => {
    try {
      const current = (await options.pool.query<{ pid: number }>(select, [options.applicationName])).rows;
      if (current.length !== 1 || !Number.isSafeInteger(current[0].pid) || current[0].pid === previousPid || !await options.ready()) return false;
      replacementPid = current[0].pid; return true;
    } catch { return false; }
  }, { timeoutMs: 20_000, signal: options.signal, description: "The exact owned listener did not reconnect and recover readiness." });
  return { status: "PASS" as const, previousPid, replacementPid, readyRecovered: true as const };
}

async function bounded<Result>(operation: Promise<Result>, timeoutMs: number): Promise<Result | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function pauseResult(value: unknown): value is DatabasePauseResult {
  return object(value) && typeof value.restored === "boolean" && typeof value.pausedConfirmed === "boolean" && typeof value.elapsedMs === "number" && Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0 && value.maximumPauseBudgetMs === 3500 && typeof value.budgetExceeded === "boolean" && ["release", "watchdog", "parent-disconnect", "signal", "pause-error"].includes(String(value.reason));
}
async function startPauseChild(signal?: AbortSignal) {
  const control = createPerformanceDockerControl(), target = await preflightPerformanceDatabasePause(process.env, control), nonce = randomUUID();
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test" };
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) if (process.env[key]) environment[key] = process.env[key];
  Object.assign(environment, { NODE_ENV: "test", PERF_DATABASE_URL: performanceDatabaseUrl(), PERF_TASK_CONTAINER_ID: target.id, PERF_DATABASE_PAUSE_CHILD: "true", PERF_DATABASE_PAUSE_NONCE: nonce });
  const child = spawn(process.execPath, ["--import", "tsx", resolve(__dirname, "database-pause-child.ts")], { env: environment, cwd: resolve(__dirname, "../.."), windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  let startSent = false, sawPaused = false, terminal: DatabasePauseResult | undefined, blockedReason: string | undefined, startAt = performance.now();
  let markPaused!: (paused: boolean) => void, markDone!: (result: DatabasePauseResult | undefined) => void;
  const paused = new Promise<boolean>(done => { markPaused = done; }), done = new Promise<DatabasePauseResult | undefined>(complete => { markDone = complete; });
  const send = (type: "start" | "release") => { if (child.connected) { try { child.send({ type, nonce }, () => undefined); } catch { /* IPC disconnect invokes the independent child watchdog. */ } } };
  const abort = () => send("release"); signal?.addEventListener("abort", abort, { once: true });
  child.on("message", value => {
    if (!object(value) || value.nonce !== nonce) return;
    if (value.type === "prepared") { if (signal?.aborted) send("release"); else { startSent = true; startAt = performance.now(); send("start"); } }
    else if (value.type === "paused") { sawPaused = true; markPaused(true); }
    else if (value.type === "restored" && pauseResult(value.result)) { terminal = value.result; markDone(terminal); markPaused(false); }
    else if (value.type === "blocked") { blockedReason = ["docker-unavailable", "container-ownership-rejected", "container-id-missing"].includes(String(value.reason)) ? String(value.reason) : "child-control-unavailable"; markDone(undefined); markPaused(false); }
  });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  child.once("error", () => { blockedReason = "child-control-unavailable"; markDone(undefined); markPaused(false); });
  child.once("exit", () => { markDone(terminal); markPaused(false); });
  const confirmed = await bounded(paused, 8_000) ?? false;
  return {
    paused: confirmed && sawPaused,
    async restore() {
      send("release"); let result = await bounded(done, 8_000);
      if (!result?.restored && startSent) {
        // Independent compensating cleanup if child acknowledgement was lost.
        // Never kill the recovery child while a pause could still be active.
        let restored = false;
        for (let attempt = 0; attempt < 2 && !restored; attempt++) {
          try { await control.unpause(target.id); } catch { /* Verify the actual state even when acknowledgement failed. */ }
          try { restored = !assertPerformanceTaskContainer(await control.inspect(target.id), target, true).paused; } catch { /* Finite Docker adapter deadline. */ }
        }
        result = { restored, pausedConfirmed: sawPaused, elapsedMs: performance.now() - startAt, maximumPauseBudgetMs: 3500, budgetExceeded: true, reason: "release" };
      }
      signal?.removeEventListener("abort", abort);
      if (child.connected) child.disconnect();
      await bounded(new Promise<void>(resolve => { if (exited()) resolve(); else child.once("exit", () => resolve()); }), 2_000);
      if (!exited() && result?.restored) {
        child.kill("SIGTERM");
        await bounded(new Promise<void>(resolve => { if (exited()) resolve(); else child.once("exit", () => resolve()); }), 1_000);
      }
      // A hard kill or unavailable Docker daemon can defeat any JS watchdog.
      // Do not hide that state or kill a still-needed independent restorer.
      if (!exited()) { child.unref(); child.channel?.unref(); }
      return { result, blockedReason, helperExited: exited() };
    },
  };
}

/** Deliberate fault evidence, excluded from normal capacity error/latency metrics. */
export async function runPerformanceResilience(options: Readonly<{
  pool: Pool; handle: DatasetHandle; sender: PerformanceClient; recipient: PerformanceClient; conversationId: string;
  webOrigin: string; realtimeOrigin: string; assertOwned(): Promise<void>; signal?: AbortSignal; allowDatabasePause: boolean;
}>) {
  const started = performance.now(), { pool, sender, recipient, conversationId, signal } = options;
  const web = localOrigin(options.webOrigin), realtime = localOrigin(options.realtimeOrigin);
  assertPerformanceResiliencePool(pool); await options.assertOwned(); await assertOwnedSchema(pool, options.handle.owner);
  assert(sender.userId !== recipient.userId && options.handle.dataset.pairs.some(pair => pair.conversationId === conversationId && [pair.senderUserId, pair.recipientUserId].includes(sender.userId) && [pair.senderUserId, pair.recipientUserId].includes(recipient.userId)), "Resilience needs its authorized synthetic conversation pair.");
  await Promise.all([sender.connect(realtime), recipient.connect(realtime)]); await recipient.sync();
  const proveRecovery = async (phase: "listener" | "database") => {
    signal?.throwIfAborted(); const before = await recipient.unread(), key = randomUUID(), body = `Synthetic TS-RT-014 ${phase} recovery message.`;
    const sent = await sender.send(conversationId, body, key), replay = await sender.send(conversationId, body, key);
    assert(replay.idempotent && replay.message.id === sent.message.id, "Recovery idempotency persisted a duplicate message.");
    await recipient.waitForMessage(sent.message.id, 15_000);
    const history = await recipient.history(conversationId); assert(history.items.some(item => item.id === sent.message.id && item.body === body), "Committed recovery body was not available through authorized HTTP history.");
    let recoveryPages = 0, reconciled = false;
    for (;;) { const page = await recipient.sync(); recoveryPages++; reconciled ||= page.requiresFullSync || page.changes.some(change => change.conversationId === null || change.conversationId === conversationId); if (!page.hasMore) break; assert(recoveryPages < 20, "Recovery exceeded its bounded journal sample."); }
    assert(reconciled, "Durable recovery did not account for the committed recovery message.");
    const stored = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM message m JOIN messaging_identity sender ON sender.id=m."senderIdentityId"
      WHERE m."conversationId"=$1 AND m."clientMessageId"=$2 AND sender."userId"=$3 AND m.id=$4`, [conversationId, key, sender.userId, sent.message.id]);
    assert(stored.rows[0]?.count === 1, "The committed recovery identifier was lost or duplicated.");
    const unread = await verifyPerformanceUnread(pool, recipient); assert(BigInt(unread.unreadMessages) === BigInt(before.unreadMessages) + BigInt(1), "Recovery changed the private unread count inconsistently.");
    return { committedMessages: 1, persistedExactlyOnce: true, realEventObserved: true, authorizedBodyRetrieved: true, durableRecoveryPages: recoveryPages, privateUnreadVerified: true, renderedDomDeduplication: "not-measured-node-client" };
  };
  const applicationName = `perf_${options.handle.owner.runId.replaceAll("-", "")}_listener-0`;
  const listener = await verifyPerformanceListenerRecovery({ pool, applicationName, assertOwned: options.assertOwned, ready: async () => await status(realtime, "/ready", signal) === 200, signal });
  const listenerResult = listener.status === "PASS" ? { ...listener, integrity: await proveRecovery("listener") } : listener;
  let databasePause: Record<string, unknown> = { status: "BLOCKED", reason: "explicit-database-pause-flag-disabled" };
  if (options.allowDatabasePause) {
    const [live, ready] = await Promise.all([status(web, "/api/health/live", signal), status(web, "/api/health/ready", signal)]);
    const readyObservedAt = performance.now();
    if (live !== 200 || ready !== 200) databasePause = { status: "BLOCKED", reason: "candidate-web-health-preflight-unavailable", live, ready };
    else {
      let lease: Awaited<ReturnType<typeof startPauseChild>> | undefined, restored: Awaited<ReturnType<Awaited<ReturnType<typeof startPauseChild>>["restore"]>> | undefined;
      let observedLive = 0, observedReady = 0;
      try {
        await options.assertOwned(); lease = await startPauseChild(signal);
        if (lease.paused) {
          // Docker preflights already consume part of the one-second cache
          // lifetime. Wait only its remainder, preserving the bounded outage
          // window instead of needlessly extending the observation delay.
          const remainingCacheMs = Math.max(0, 1_100 - (performance.now() - readyObservedAt));
          if (remainingCacheMs) await pause(remainingCacheMs, undefined, { signal });
          [observedLive, observedReady] = await Promise.all([status(web, "/api/health/live", signal), status(web, "/api/health/ready", signal)]);
        }
      } catch (error) {
        if (!(error instanceof PerformancePauseBlocked)) throw error;
        databasePause = { status: "BLOCKED", reason: error.reason };
      } finally { if (lease) restored = await lease.restore(); }
      if (lease) {
        assert(restored?.result?.restored || !lease.paused && !restored?.result, "Owned task database unpause could not be verified; stop further load and reconcile the owned container.");
        if (!lease.paused) databasePause = { status: "BLOCKED", reason: restored?.blockedReason ?? "pause-not-confirmed", restored: restored?.result?.restored ?? true, helperExited: restored?.helperExited };
        else {
          await performanceEventually(async () => await status(web, "/api/health/ready", signal) === 200 && await status(realtime, "/ready", signal) === 200, { timeoutMs: 20_000, signal, description: "Owned services did not recover database readiness after unpause." });
          await recipient.reconnect(realtime); await sender.reconnect(realtime);
          const integrity = await proveRecovery("database");
          databasePause = { status: observedLive === 200 && observedReady === 503 && restored?.result?.restored && !restored.result.budgetExceeded && restored.helperExited ? "PASS" : "FAIL",
            liveWhilePaused: observedLive, readyWhilePaused: observedReady, ...restored?.result, helperExited: restored?.helperExited, integrity };
        }
      }
    }
  }
  return { kind: "controlled-resilience", deliberateFaultsExcludedFromCapacityMetrics: true, elapsedMs: performance.now() - started, listener: listenerResult, databasePause,
    limitations: "A hard-killed restorer or unavailable Docker daemon can prevent compensating unpause. No general production outage or rendered-DOM capacity claim." };
}
