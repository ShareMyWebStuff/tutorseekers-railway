import { validTiming, type Timing } from "./group-timing";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createECDH, createHmac, randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { freemem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { resolve, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { hashPassword } from "better-auth/crypto";
import { Client, Pool } from "pg";
import { capturePerformanceRuntime, verifyPerformanceRuntime, type PerformanceRuntimeManifest } from "./runtime-manifest.js";
import { stopOwnedProcess } from "./service-child.js";
import { createPerformanceTelemetry, type PerformanceTelemetryInstance } from "./telemetry.js";
import type { PushSigningConfig } from "../../shared/server/push-config.js";
import { performanceRoot, outputPath, performanceDatabaseUrl, newOwnership, assertOwnedSchema, writePrivateJson, readPrivateJson, ensurePerformanceDirectory, writeLatestPointer, runSchema, type PerformanceOwnership } from "./safety.js";
import { seedPerformanceDataset } from "./seed.js";
import type { PerformanceDatasetManifest, PerformanceProfile } from "./seed-model.js";
import type { PerformanceConfig } from "./config.js";

export type DatasetHandle = Readonly<{ owner: PerformanceOwnership; dataset: PerformanceDatasetManifest; password: string; secret: string; initialBuildId: string; seededAt: string }>;
export type ProcessSample = Readonly<{ type: "sample"; kind: "web" | "realtime" | "controller"; instance: string; pid: number; at: number; cpuCorePercent: number; rssBytes: number; heapUsedBytes: number; eventLoopP95Ms: number; eventLoopP99Ms: number; connections?: number;
  poolWaiting?: number; stages?: Timing; externalBytes?: number; timers?: number; listeners?: number; roomPending?: number; roomQueries?: number; roomActive?: number; roomSubscriptions?: number; subscriptions?: number; typingSources?: number; pending?: number }>;
export type OwnedPerformanceService = Readonly<{ origin: string; pid: number; kind: "web" | "realtime"; stop(): Promise<void>; crash(): Promise<void>; alive(): boolean }>;
export const scopedPerformanceUrl = (connectionString: string, owner: PerformanceOwnership, name: string) => {
  assert.equal(owner.schema, runSchema(owner.runId));
  assert(/^[a-z0-9-]{1,32}$/.test(name)); const url = new URL(connectionString);
  url.searchParams.set("options", `-c search_path=${owner.schema}`);
  url.searchParams.set("application_name", `perf_${owner.runId.replaceAll("-", "")}_${name}`); return url.toString();
};
const poolFor = (url: string, max = 2) => new Pool({ connectionString: url, max, connectionTimeoutMillis: 3000, statement_timeout: 60000, query_timeout: 65000, idleTimeoutMillis: 5000 });
const leaseKey = "SELECT pg_try_advisory_lock(hashtextextended($1,816205424)) AS locked";
async function endOwnedClient(client: Client) {
  let force: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    force = setTimeout(() => (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy(), 2000);
    await Promise.race([client.end(), new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Performance ownership lease cleanup exceeded its deadline.")), 4000); })]);
  } finally { clearTimeout(force); clearTimeout(deadline); }
}
async function datasetLease(connectionString: string, owner: PerformanceOwnership, name: string, lost: () => void = () => undefined) {
  // A dedicated session lock, never a transaction spanning a workload/network
  // wait. Cleanup and another run must obtain the same exclusive ownership.
  const client = new Client({ connectionString: scopedPerformanceUrl(connectionString, owner, name), connectionTimeoutMillis: 3000, query_timeout: 4000, statement_timeout: 3000 });
  let released = false;
  const onError = () => { if (!released) lost(); }; client.on("error", onError);
  try { await client.connect(); const result = await client.query<{ locked: boolean }>(leaseKey, [owner.runId]); assert.equal(result.rows[0]?.locked, true, "Another controller, seed or cleanup owns this performance dataset."); }
  catch (error) { released = true; try { await endOwnedClient(client).catch(() => undefined); } finally { client.off("error", onError); } throw error; }
  return { client, async release() { if (released) return; released = true; try { await endOwnedClient(client); } finally { client.off("error", onError); } } };
}
export async function createPerformanceDataset(profile: PerformanceProfile, seed: string, sampleUsers: number, signal?: AbortSignal, ephemeral?: (runId: string) => void): Promise<DatasetHandle> {
  const connectionString = performanceDatabaseUrl(), owner = newOwnership();
  const admin = poolFor(scopedPerformanceUrl(connectionString, owner, "seed-admin"), 1), pool = poolFor(scopedPerformanceUrl(connectionString, owner, "seed"));
  const ownershipAbort = new AbortController(), ownedSignal = signal ? AbortSignal.any([signal, ownershipAbort.signal]) : ownershipAbort.signal;
  const lease = await datasetLease(connectionString, owner, "lease-seed", () => ownershipAbort.abort(new Error("Performance seed ownership lease was lost.")));
  const password = randomBytes(24).toString("base64url"), secret = randomBytes(32).toString("hex");
  try {
    await ensurePerformanceDirectory(performanceRoot);
    // Save ownership before any schema DDL, including failed/aborted seeds.
    await writePrivateJson(outputPath(`datasets/${owner.runId}/owner.json`), owner);
    ephemeral?.(owner.runId);
    console.log(JSON.stringify({ stage: "dataset-owned", datasetRunId: owner.runId, profile }));
    ownedSignal.throwIfAborted();
    await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
    await admin.query("BEGIN");
    try {
      await admin.query(`CREATE SCHEMA "${owner.schema}"`);
      await admin.query(`CREATE TABLE "${owner.schema}"._performance_owner ("runId" text PRIMARY KEY,nonce text NOT NULL,"createdAt" timestamptz NOT NULL)`);
      await admin.query(`INSERT INTO "${owner.schema}"._performance_owner VALUES ($1,$2,$3)`, [owner.runId, owner.nonce, owner.createdAt]);
      await admin.query("COMMIT");
    } catch (error) { await admin.query("ROLLBACK"); throw error; }
    for (const migration of (await readdir(resolve("db/migrations"))).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort()) {
      ownedSignal.throwIfAborted(); const client = await pool.connect();
      try { await client.query("BEGIN"); await client.query(await readFile(resolve("db/migrations", migration), "utf8")); await client.query("COMMIT"); }
      catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    }
    await assertOwnedSchema(pool, owner);
    ownedSignal.throwIfAborted();
    const dataset = await seedPerformanceDataset(pool, { profile, seed, runId: owner.runId, sampleUsers, passwordHash: await hashPassword(password), signal: ownedSignal,
      onProgress: progress => console.log(JSON.stringify({ stage: "seed", profile, ...progress })) });
    const handle: DatasetHandle = { owner, dataset, password, secret, initialBuildId: (await readFile(resolve(".next/BUILD_ID"), "utf8")).trim(), seededAt: new Date().toISOString() };
    if (!ephemeral) {
      await writePrivateJson(outputPath(`datasets/${owner.runId}/dataset.private.json`), handle);
      await writeLatestPointer(owner.runId);
    }
    return handle;
  } finally { await Promise.allSettled([pool.end(), admin.end()]); await lease.release(); }
}
export async function loadPerformanceDataset(runId?: string): Promise<DatasetHandle> {
  const id = runId ?? (await readPrivateJson<{ runId: string }>(join(performanceRoot, "latest.json"))).runId;
  const handle = await readPrivateJson<DatasetHandle>(outputPath(`datasets/${id}/dataset.private.json`));
  assert.equal(handle.owner.runId, id); assert.equal(handle.dataset.schema, handle.owner.schema);
  const pool = poolFor(scopedPerformanceUrl(performanceDatabaseUrl(), handle.owner, "guard"));
  try { await assertOwnedSchema(pool, handle.owner); } finally { await pool.end(); }
  return handle;
}
export async function cleanupPerformanceDataset(runId: string) {
  const owner = await readPrivateJson<PerformanceOwnership>(outputPath(`datasets/${runId}/owner.json`));
  assert.equal(owner.runId, runId);
  const connectionString = performanceDatabaseUrl(), pool = poolFor(scopedPerformanceUrl(connectionString, owner, "cleanup"));
  const lease = await datasetLease(connectionString, owner, "lease-cleanup"), admin = lease.client;
  try {
    const exists = (await admin.query<{ exists: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS exists", [owner.schema])).rows[0].exists;
    if (!exists) return { runId, schemaRemoved: true, alreadyAbsent: true };
    await assertOwnedSchema(pool, owner);
    const active = await admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND left(application_name,length($1))=$1 AND pid<>pg_backend_pid() AND application_name<>$2`, [`perf_${runId.replaceAll("-", "")}_`, `perf_${runId.replaceAll("-", "")}_cleanup`]);
    assert.equal(active.rows[0].count, 0, "Stop owned service/load processes before dataset cleanup.");
    await pool.end(); await admin.query(`DROP SCHEMA "${owner.schema}" CASCADE`);
    return { runId, schemaRemoved: true };
  } finally { if (!pool.ended) await pool.end(); await lease.release(); }
}
async function requireFreePort(port: number) {
  await new Promise<void>((done, fail) => { const server = createServer(); server.once("error", () => fail(new Error("An owned performance service port is already occupied."))); server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(error => error ? fail(error) : done())); });
}
export type PerformanceResourceLimits = Readonly<{ childRssMb: number; aggregateRssMb: number; controllerRssMb: number; minFreeMb: number; staleSampleMs: number }>;
export function resourceCeilingReason(limits: PerformanceResourceLimits, observation: Readonly<{ controllerRss: number; childRss: readonly number[]; freeBytes: number; stale: boolean }>): string | null {
  const mb = 1024 * 1024;
  if (observation.stale) return "child-sample-stale";
  if (observation.controllerRss > limits.controllerRssMb * mb) return "controller-memory";
  if (observation.childRss.some(value => value > limits.childRssMb * mb)) return "child-memory";
  if (observation.controllerRss + observation.childRss.reduce((sum, value) => sum + value, 0) > limits.aggregateRssMb * mb) return "aggregate-memory";
  return observation.freeBytes < limits.minFreeMb * mb ? "host-memory" : null;
}
export function performanceNotificationFixture(secret: string): Readonly<{ signing: PushSigningConfig; encryptionKey: string; addressHashKey: string }> {
  const key = (label: string) => createHmac("sha256", secret).update("ts-rt-014/" + label).digest();
  const curve = createECDH("prime256v1");
  for (let counter = 0; ; counter++) { assert(counter < 10); try { curve.setPrivateKey(key("push-signing-" + counter)); break; } catch { /* Deterministic rejection of an out-of-range scalar. */ } }
  return { signing: { publicKey: curve.getPublicKey().toString("base64url"), privateKey: curve.getPrivateKey().toString("base64url"), subject: "mailto:synthetic@example.test" }, encryptionKey: key("push-storage").toString("base64url"), addressHashKey: key("email-address").toString("base64url") };
}
type ChildRecord = { kind: "web" | "realtime"; instance: string; pid: number; startedAt: number; lastSampleAt: number; rssBytes: number; expected: "none" | "graceful" | "crash"; expectedSignal: "SIGTERM" | null; outcome: "running" | "graceful" | "expected-crash" | "forced" | "unexpected" | "spawn-error"; forced: boolean; exited: boolean; exitCode: number | null; signal: string | null; listenersReleased: boolean };
export function classifyPerformanceChildExit(record: Pick<ChildRecord, "kind" | "expected" | "expectedSignal" | "forced">, code: number | null, signal: string | null): ChildRecord["outcome"] {
  if (record.expected === "crash") return "expected-crash";
  // Next deliberately exits143 after its SIGTERM cleanup; RT closes with0.
  // An OS signal exit or an unsolicited143 does not certify that cleanup.
  const completed = signal === null && (code === 0 || record.kind === "web" && record.expectedSignal === "SIGTERM" && code === 143);
  if (record.expected === "graceful" && completed && !record.forced) return "graceful";
  return record.forced ? "forced" : "unexpected";
}
type DatabaseResourceSample = Readonly<{ at: number; cpuPercent: number; memoryPercent: number; memoryLimitBytes: number; approximateMemoryBytes: number; pids: number }>;
export function parseDatabaseConfiguredCpuCores(nanoCpus: unknown): number | null {
  if (nanoCpus === undefined || nanoCpus === null || nanoCpus === 0) return null;
  assert(typeof nanoCpus === "number" && Number.isSafeInteger(nanoCpus) && nanoCpus > 0, "Invalid owned database CPU configuration.");
  return nanoCpus / 1_000_000_000;
}
export function parseDatabaseResourceSample(value: Readonly<{ cpu: string; memory: string; pids: string }>, memoryLimitBytes: number): DatabaseResourceSample {
  assert(/^[0-9]+(?:\.[0-9]+)?%$/.test(value.cpu) && /^[0-9]+(?:\.[0-9]+)?%$/.test(value.memory) && /^[0-9]+$/.test(value.pids) && Number.isSafeInteger(memoryLimitBytes) && memoryLimitBytes > 0);
  const memoryPercent = parseFloat(value.memory); assert(memoryPercent <= 100 && Number.isFinite(parseFloat(value.cpu)) && Number.isSafeInteger(Number(value.pids)));
  return { at: Date.now(), cpuPercent: parseFloat(value.cpu), memoryPercent, memoryLimitBytes, approximateMemoryBytes: memoryPercent / 100 * memoryLimitBytes, pids: Number(value.pids) };
}
async function dockerMetadata(args: string[]): Promise<unknown> {
  return new Promise((done, fail) => execFile("docker", args, { shell: false, windowsHide: true, timeout: 2500, maxBuffer: 32768, encoding: "utf8" }, (error, stdout) => {
    if (error) { fail(new Error("Owned database resource telemetry unavailable.")); return; }
    try { done(JSON.parse(stdout.trim())); } catch { fail(new Error("Owned database resource telemetry unavailable.")); }
  }));
}
export function createPerformanceContext(config: PerformanceConfig, handle: DatasetHandle, options: Readonly<{ groupChat?: boolean; resourceLimits?: Partial<PerformanceResourceLimits> }> = {}) {
  const connectionString = performanceDatabaseUrl(), prefix = "perf_" + handle.owner.runId.replaceAll("-", "") + "_";
  const pool = poolFor(scopedPerformanceUrl(connectionString, handle.owner, "controller"), 4);
  const limits: PerformanceResourceLimits = { childRssMb: config.maxRssMb, aggregateRssMb: config.maxRssMb, controllerRssMb: Math.min(512, config.maxRssMb), minFreeMb: config.minFreeMb, staleSampleMs: 10000, ...options.resourceLimits };
  assert(Object.values(limits).every(value => Number.isFinite(value) && value > 0));
  const services = new Set<OwnedPerformanceService>(), samples: ProcessSample[] = [], records: ChildRecord[] = [], children = new Set<ChildProcess>();
  const applicationTelemetry = createPerformanceTelemetry();
  const abort = new AbortController(); let droppedSamples = 0, closed = false, closing: Promise<void> | undefined, abortCategory: string | null = null;
  let lease: Awaited<ReturnType<typeof datasetLease>> | undefined, initializing: Promise<void> | undefined, before: PerformanceRuntimeManifest | undefined;
  const maxSamples = 50000, fixedInstances = new Set<string>();
  let controllerCpu = process.cpuUsage(), controllerAt = performance.now(), peakControllerRss = 0, peakAggregateRss = 0;
  const databaseResources: DatabaseResourceSample[] = []; let databaseDropped = 0, databaseState = "not-configured", memoryLimit = 0, highDatabaseSamples = 0, databaseNextAt = 0, databasePending: Promise<void> | undefined;
  let configuredCpuCores: number | null = null;
  const containerId = process.env.PERF_TASK_CONTAINER_ID;
  if (containerId) assert(/^[a-f0-9]{64}$/.test(containerId), "Provide only an exact owned task container ID.");
  const controllerLoop = monitorEventLoopDelay({ resolution: 20 }); controllerLoop.enable();
  const retain = (sample: ProcessSample) => { if (samples.length < maxSamples) samples.push(sample); else droppedSamples++; };
  const stopForFailure = (category: string) => {
    if (closed || abort.signal.aborted) return;
    abortCategory = category; abort.abort(new Error("Owned performance run aborted: " + category));
    // Independent of a controller SQL query or a client timeout/drain loop.
    for (const service of services) void service.stop().catch(() => undefined);
  };
  const observeDatabase = async () => {
    if (!containerId || closed) return;
    try {
      if (!memoryLimit) {
        const format = '{"id":{{json .Id}},"task":{{json (index .Config.Labels "codex.task")}},"running":{{json .State.Running}},"bindings":{{json .HostConfig.PortBindings}},"memory":{{json .HostConfig.Memory}},"nanoCpus":{{json .HostConfig.NanoCpus}}}';
        const value = await dockerMetadata(["container", "inspect", "--format", format, containerId]) as { id: string; task: string; running: boolean; bindings: Record<string, { HostIp: string; HostPort: string }[]>; memory: number; nanoCpus?: unknown };
        const binding = value.bindings?.["5432/tcp"];
        if (value.id !== containerId || value.task !== "TS-RT-014" || !value.running || Object.keys(value.bindings ?? {}).length !== 1 || binding?.length !== 1 || binding[0].HostIp !== "127.0.0.1" || binding[0].HostPort !== new URL(connectionString).port || !Number.isSafeInteger(value.memory) || value.memory <= 0) { databaseState = "identity-rejected"; stopForFailure("database-resource-identity"); return; }
        configuredCpuCores = parseDatabaseConfiguredCpuCores(value.nanoCpus);
        memoryLimit = value.memory;
      }
      const value = await dockerMetadata(["stats", "--no-stream", "--format", '{"cpu":{{json .CPUPerc}},"memory":{{json .MemPerc}},"pids":{{json .PIDs}}}', containerId]) as { cpu: string; memory: string; pids: string };
      if (closed) return;
      const sample = parseDatabaseResourceSample(value, memoryLimit); databaseState = "observed";
      if (databaseResources.length < 10000) databaseResources.push(sample); else databaseDropped++;
      highDatabaseSamples = sample.memoryPercent >= 90 ? highDatabaseSamples + 1 : 0;
      if (highDatabaseSamples >= 3) stopForFailure("database-memory");
    } catch { if (!closed) databaseState = "unavailable"; }
  };
  const watch = (recordController = true) => {
    if (closed) return;
    const now = performance.now(), cpu = process.cpuUsage(), memory = process.memoryUsage();
    const live = records.filter(record => !record.exited), childRss = live.map(record => record.rssBytes);
    if (recordController) {
      retain({ type: "sample", kind: "controller", instance: "controller", pid: process.pid, at: Date.now(), cpuCorePercent: Math.max(0, (cpu.user + cpu.system - controllerCpu.user - controllerCpu.system) / (Math.max(1, now - controllerAt) * 10)), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external, eventLoopP95Ms: controllerLoop.count ? controllerLoop.percentile(95) / 1e6 : 0, eventLoopP99Ms: controllerLoop.count ? controllerLoop.percentile(99) / 1e6 : 0 });
      controllerCpu = cpu; controllerAt = now; controllerLoop.reset();
    }
    peakControllerRss = Math.max(peakControllerRss, memory.rss); peakAggregateRss = Math.max(peakAggregateRss, memory.rss + childRss.reduce((sum, value) => sum + value, 0));
    const reason = resourceCeilingReason(limits, { controllerRss: memory.rss, childRss, freeBytes: freemem(), stale: live.some(record => now - record.lastSampleAt > limits.staleSampleMs) });
    if (reason) stopForFailure(reason);
    if (containerId && !databasePending && now >= databaseNextAt) { databaseNextAt = now + 5000; databasePending = observeDatabase().finally(() => { databasePending = undefined; }); }
  };
  const watchdog = setInterval(watch, 1000); watchdog.unref();
  const initialize = () => initializing ??= (async () => {
    lease = await datasetLease(connectionString, handle.owner, "lease-run", () => stopForFailure("dataset-lease-lost"));
    assert(!closed && !abort.signal.aborted, "The performance context was closed before ownership completed.");
    await assertOwnedSchema(pool, handle.owner);
    before = await capturePerformanceRuntime();
  })();
  const startService = async (kind: "web" | "realtime", index = 0): Promise<OwnedPerformanceService> => {
    assert(!closed && !abort.signal.aborted); assert(Number.isInteger(index) && index >= 0 && index < (kind === "web" ? 1 : 2));
    await initialize(); await assertOwnedSchema(pool, handle.owner); abort.signal.throwIfAborted();
    const instance = `${kind}-${index}` as PerformanceTelemetryInstance; assert(!fixedInstances.has(instance), "An owned service instance is already running.");
    const origin = kind === "web" ? config.webOrigin : config.realtimeOrigins[index]; assert(origin);
    const port = Number(new URL(origin).port); await requireFreePort(port);
    fixedInstances.add(instance);
    const environment: NodeJS.ProcessEnv = { NODE_ENV: "production" };
    for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]) if (process.env[key]) environment[key] = process.env[key];
    Object.assign(environment, { NODE_ENV: "production", DATABASE_URL: scopedPerformanceUrl(connectionString, handle.owner, kind === "web" ? "web" : "rt-" + index), BETTER_AUTH_URL: config.webOrigin, BETTER_AUTH_SECRET: handle.secret, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", NEXT_TELEMETRY_DISABLED: "1", PORT: String(port), REALTIME_PORT: String(port), REALTIME_ALLOWED_ORIGINS: config.webOrigin, REALTIME_DB_POOL_MAX: "5", REALTIME_LOG_LEVEL: "info", WEB_PUSH_ENABLED: kind === "web" ? "true" : "false", EMAIL_NOTIFICATIONS_ENABLED: kind === "web" ? "true" : "false", OPERATIONAL_METRICS_ENABLED: "true" });
    if (kind === "web") { const fixture = performanceNotificationFixture(handle.secret); environment.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY = fixture.signing.publicKey; environment.WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY = fixture.encryptionKey; }
    else environment.REALTIME_LISTENER_DATABASE_URL = scopedPerformanceUrl(connectionString, handle.owner, "listener-" + index);
    if (options.groupChat) Object.assign(environment, {
      WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false", WEB_PUSH_DATABASE_URL: "",
      PERF_ROOM_STAGES: "1", CHAT_ROOM_MODERATION_ENABLED: "true", CHAT_MESSAGE_REPLIES_ENABLED: "true",
      CHAT_MESSAGE_MENTIONS_ENABLED: "true", CHAT_MESSAGE_REACTIONS_ENABLED: "true",
      CHAT_MESSAGE_BOOKMARKS_ENABLED: "true", CHAT_ROOM_PINS_ENABLED: "true",
      CHAT_MESSAGE_EDITING_ENABLED: "true", CHAT_MESSAGE_EDIT_WINDOW_MINUTES: "15",
      CHAT_MESSAGE_EDIT_MAX_REVISIONS: "5", CHAT_MESSAGE_EDIT_LIMIT_PER_MINUTE: "20",
      CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_SPAM_FINGERPRINT_KEY: randomBytes(32).toString("hex"),
      CHAT_CONTENT_CONTROLS_ENABLED: "true", CHAT_CONTENT_CONTACT_POLICY: "students",
      CHAT_ATTACHMENTS_ENABLED: "false", CHAT_ATTACHMENT_DELIVERY_ENABLED: "false",
    });
    let child: ChildProcess;
    try { child = spawn(process.execPath, ["--import", "tsx", resolve("benchmarks/performance/service-child.ts"), kind, String(port), String(index)], { env: environment, cwd: resolve("."), windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe", "ipc"] }); }
    catch { fixedInstances.delete(instance); stopForFailure("owned-child-spawn"); throw new Error("Owned performance service could not start."); }
    const stdout = applicationTelemetry.stream(instance), stderr = applicationTelemetry.stream(instance);
    const collectStdout = (chunk: Buffer) => stdout.write(chunk), collectStderr = (chunk: Buffer) => stderr.write(chunk);
    children.add(child); child.stdout?.on("data", collectStdout); child.stderr?.on("data", collectStderr);
    const record: ChildRecord = { kind, instance, pid: child.pid ?? 0, startedAt: performance.now(), lastSampleAt: performance.now(), rssBytes: 0, expected: "none", expectedSignal: null, outcome: "running", forced: false, exited: false, exitCode: null, signal: null, listenersReleased: false };
    if (records.length >= 100) { const old = records.findIndex(row => row.exited); if (old >= 0) records.splice(old, 1); }
    records.push(record);
    let stopping: Promise<void> | undefined, spawnFailed = false;
    const exited = () => record.exited || spawnFailed || child.exitCode !== null || child.signalCode !== null;
    const kill = () => { try { if (!exited()) child.kill("SIGKILL"); } catch { /* Independent completion checks still run. */ } };
    const releaseListeners = () => {
      if (record.listenersReleased) return;
      record.listenersReleased = true; child.off("error", onError); child.off("exit", onExit); child.off("message", onMessage);
      stdout.close(); stderr.close(); child.stdout?.off("data", collectStdout); child.stderr?.off("data", collectStderr); child.stdout?.destroy(); child.stderr?.destroy();
    };
    const onError = () => { if (!child.pid) { spawnFailed = true; record.exited = true; record.outcome = "spawn-error"; fixedInstances.delete(instance); children.delete(child); releaseListeners(); } if (record.expected === "none") stopForFailure("owned-child-error"); else { record.forced = true; kill(); } };
    const onExit = (code: number | null, signal: string | null) => {
      record.exited = true; record.exitCode = code; record.signal = signal;
      record.outcome = classifyPerformanceChildExit(record, code, signal);
      fixedInstances.delete(instance); children.delete(child);
      releaseListeners();
      if (record.outcome === "unexpected") stopForFailure("unexpected-child-exit");
    };
    child.on("error", onError); child.on("exit", onExit);
    const onMessage = (message: unknown) => {
      if (closed || !message || typeof message !== "object" || !("type" in message) || message.type !== "sample") return;
      const value = message as ProcessSample;
      if (value.kind !== kind || value.instance !== instance || value.pid !== child.pid || ![value.at, value.cpuCorePercent, value.rssBytes, value.heapUsedBytes, value.eventLoopP95Ms, value.eventLoopP99Ms].every(number => Number.isFinite(number) && number >= 0)) return;
      record.lastSampleAt = performance.now(); record.rssBytes = value.rssBytes;
      const counters = ["externalBytes", "timers", "subscriptions", "typingSources", "pending", "listeners",
        "poolWaiting", "roomPending", "roomQueries", "roomActive", "roomSubscriptions"] as const;
      const extra: Partial<Record<typeof counters[number], number>> = {};
      for (const key of counters) {
        if (Number.isSafeInteger(value[key]) && value[key]! >= 0) extra[key] = value[key];
      }
      retain({ ...extra, ...(validTiming(value.stages) ? { stages:value.stages } : {}), type: "sample", kind, instance, pid: value.pid, at: value.at, cpuCorePercent: value.cpuCorePercent, rssBytes: value.rssBytes, heapUsedBytes: value.heapUsedBytes, eventLoopP95Ms: value.eventLoopP95Ms, eventLoopP99Ms: value.eventLoopP99Ms, ...(Number.isSafeInteger(value.connections) && value.connections! >= 0 ? { connections: value.connections } : {}) });
      watch(false);
    };
    child.on("message", onMessage);
    const stop = (crash = false) => stopping ??= (async () => {
      if (!exited()) { record.expected = crash ? "crash" : "graceful"; record.expectedSignal = kind === "web" && !crash ? "SIGTERM" : null; }
      await stopOwnedProcess(child, { crash, exited, forced: () => { record.forced = true; } });
      if (exited()) { services.delete(owned); children.delete(child); fixedInstances.delete(instance); releaseListeners(); }
      assert(crash ? record.outcome === "expected-crash" : record.outcome === "graceful", "An owned service did not complete its expected shutdown.");
    })();
    const owned: OwnedPerformanceService = { kind, origin, pid: child.pid ?? 0, stop: () => stop(), crash: () => stop(true), alive: () => !exited() }; services.add(owned);
    const until = performance.now() + 30000;
    try {
      for (;;) {
        assert(!exited(), "An owned production service exited during startup."); abort.signal.throwIfAborted();
        try { const response = await fetch(new URL(kind === "web" ? "/help" : "/ready", origin), { signal: AbortSignal.timeout(2000), redirect: "error" }); await response.arrayBuffer(); if (response.ok) break; } catch { /* Retry only the owned local startup. */ }
        assert(performance.now() < until, "Owned production service startup timed out."); await pause(100);
      }
      return owned;
    } catch (error) { await owned.stop().catch(() => undefined); throw error; }
  };
  const databaseSample = async () => {
    await initialize();
    const result = await pool.query<{ active: number; idle: number; total: number; lockWaits: number }>(`SELECT count(*) FILTER(WHERE state='active')::int AS active,count(*) FILTER(WHERE state='idle')::int AS idle,count(*)::int AS total,count(*) FILTER(WHERE wait_event_type='Lock')::int AS "lockWaits" FROM pg_stat_activity WHERE datname=current_database() AND left(application_name,length($1))=$1`, [prefix]);
    return result.rows[0];
  };
  const closePool = async () => {
    let force: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      force = setTimeout(() => { for (const client of ((pool as unknown as { _clients?: { connection?: { stream?: { destroy(): void } } }[] })._clients ?? [])) client.connection?.stream?.destroy(); }, 5000);
      await Promise.race([pool.end(), new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Performance controller pool cleanup exceeded its deadline.")), 7000); })]);
    } finally { clearTimeout(force); clearTimeout(deadline); }
  };
  return {
    config, handle, pool, signal: abort.signal, abort: (reason: Error) => { void reason; stopForFailure("operator-abort"); }, startService, databaseSample,
    assertOwned: async () => { await initialize(); abort.signal.throwIfAborted(); await assertOwnedSchema(pool, handle.owner); },
    notificationFixture: () => performanceNotificationFixture(handle.secret),
    runtimeManifest: async () => { if (!before) await initialize(); assert(before); return before; },
    verifyRuntime: async () => { assert(before, "Runtime was never initialized."); return verifyPerformanceRuntime(before); },
    teardownDiagnostics: () => ({ children: records.map(({ kind, instance, pid, expected, expectedSignal, outcome, forced, exited, exitCode, signal, listenersReleased }) => ({ kind, instance, pid, expected, expectedSignal, outcome, forced, exited, exitCode, signal, listenersReleased })), activeChildren: children.size, watchdogStopped: closed, leaseReleased: !lease, abortCategory }),
    processSamples: () => ({ samples: [...samples], droppedSamples, maximumRetainedSamples: maxSamples, limits, peakControllerRss, peakAggregateRss, abortCategory, applicationTelemetry: applicationTelemetry.snapshot(), database: { state: databaseState, samples: [...databaseResources], droppedSamples: databaseDropped, memoryLimitBytes: memoryLimit, configuredCpuCores, mutationCommands: 0 } }),
    close() {
      return closing ??= (async () => {
        closed = true; clearInterval(watchdog); controllerLoop.disable(); if (!abort.signal.aborted) abort.abort();
        const results = await Promise.allSettled([...services].reverse().map(service => service.stop()).concat(closePool()));
        applicationTelemetry.close();
        await Promise.allSettled([initializing, databasePending].filter((value): value is Promise<void> => !!value));
        try { await lease?.release(); } finally { lease = undefined; }
        assert(results.every(result => result.status === "fulfilled"), "Owned performance resource cleanup failed."); assert.equal(children.size, 0);
      })();
    },
  };
}
export type PerformanceContext = ReturnType<typeof createPerformanceContext>;
