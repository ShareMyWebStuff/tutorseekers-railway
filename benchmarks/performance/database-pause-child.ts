import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { performanceDatabaseUrl } from "./safety.js";

export class PerformancePauseBlocked extends Error {
  constructor(readonly reason: "docker-unavailable" | "container-ownership-rejected" | "container-id-missing") { super(`Disposable database pause blocked: ${reason}.`); this.name = "PerformancePauseBlocked"; }
}
export type PerformanceDockerControl = Readonly<{ inspect(id: string): Promise<unknown>; pause(id: string): Promise<void>; unpause(id: string): Promise<void> }>;
export type DatabasePauseResult = Readonly<{ restored: boolean; pausedConfirmed: boolean; elapsedMs: number; maximumPauseBudgetMs: 3500; budgetExceeded: boolean; reason: "release" | "watchdog" | "parent-disconnect" | "signal" | "pause-error" }>;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const idPattern = /^[a-f0-9]{64}$/;
export function assertLocalPerformanceDockerEndpoint(value: unknown) {
  if (typeof value !== "string" || !(value.startsWith("unix:///") || /^npipe:\/{4}\.\/pipe\/[A-Za-z0-9_.-]+$/.test(value))) throw new PerformancePauseBlocked("container-ownership-rejected");
}
export function performanceDockerContainerArguments(action: "inspect" | "pause" | "unpause", endpoint: string, id: string) {
  assertLocalPerformanceDockerEndpoint(endpoint);
  if (!["inspect", "pause", "unpause"].includes(action) || !idPattern.test(id)) throw new PerformancePauseBlocked("container-ownership-rejected");
  return ["--host", endpoint, "container", action, id];
}

export function assertPerformanceTaskContainer(value: unknown, expected: Readonly<{ id: string; port: string }>, allowPaused = false) {
  const container = Array.isArray(value) && value.length === 1 ? value[0] : undefined;
  if (!idPattern.test(expected.id) || !/^\d{1,5}$/.test(expected.port) || !record(container) || container.Id !== expected.id || !record(container.Config) || !record(container.Config.Labels) || container.Config.Labels["codex.task"] !== "TS-RT-014" || !record(container.HostConfig) || container.HostConfig.AutoRemove !== true || !record(container.State) || container.State.Running !== true || typeof container.State.Paused !== "boolean" || !allowPaused && container.State.Paused !== false || !record(container.HostConfig.PortBindings) || !record(container.NetworkSettings) || !record(container.NetworkSettings.Ports)) throw new PerformancePauseBlocked("container-ownership-rejected");
  for (const bindings of [container.HostConfig.PortBindings, container.NetworkSettings.Ports]) {
    if (Object.values(bindings).some(entries => entries !== null && !Array.isArray(entries))) throw new PerformancePauseBlocked("container-ownership-rejected");
    const active = Object.entries(bindings).filter(([, entries]) => Array.isArray(entries) && entries.length > 0);
    const target = bindings["5432/tcp"];
    if (active.length !== 1 || active[0][0] !== "5432/tcp" || !Array.isArray(target) || target.length !== 1 || !record(target[0]) || target[0].HostIp !== "127.0.0.1" || target[0].HostPort !== expected.port) throw new PerformancePauseBlocked("container-ownership-rejected");
  }
  return { paused: container.State.Paused === true };
}

export function createPerformanceDockerControl(): PerformanceDockerControl {
  const execute = promisify(execFile);
  let local: Promise<string> | undefined;
  const ensureLocal = () => local ??= (async () => {
    if (process.env.DOCKER_HOST) assertLocalPerformanceDockerEndpoint(process.env.DOCKER_HOST);
    try {
      const selected = (await execute("docker", ["context", "show"], { timeout: 1_000, maxBuffer: 16_384, windowsHide: true, encoding: "utf8" })).stdout.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(selected)) throw new PerformancePauseBlocked("container-ownership-rejected");
      const value: unknown = JSON.parse((await execute("docker", ["context", "inspect", selected], { timeout: 1_000, maxBuffer: 262_144, windowsHide: true, encoding: "utf8" })).stdout);
      const context = Array.isArray(value) && value.length === 1 ? value[0] : undefined;
      if (!record(context) || !record(context.Endpoints) || !record(context.Endpoints.docker)) throw new PerformancePauseBlocked("container-ownership-rejected");
      assertLocalPerformanceDockerEndpoint(context.Endpoints.docker.Host);
      return context.Endpoints.docker.Host as string;
    } catch (error) { if (error instanceof PerformancePauseBlocked) throw error; throw new PerformancePauseBlocked("docker-unavailable"); }
  })();
  const command = async (action: "inspect" | "pause" | "unpause", id: string) => {
    if (!idPattern.test(id)) throw new PerformancePauseBlocked("container-ownership-rejected");
    const endpoint = await ensureLocal(), environment = { ...process.env }; delete environment.DOCKER_CONTEXT; delete environment.DOCKER_HOST;
    try { return (await execute("docker", performanceDockerContainerArguments(action, endpoint, id), { env: environment, timeout: 1_000, maxBuffer: 262_144, windowsHide: true, encoding: "utf8" })).stdout; }
    catch { throw new PerformancePauseBlocked("docker-unavailable"); }
  };
  return { async inspect(id) { try { return JSON.parse(await command("inspect", id)) as unknown; } catch (error) { if (error instanceof PerformancePauseBlocked) throw error; throw new PerformancePauseBlocked("docker-unavailable"); } },
    async pause(id) { await command("pause", id); }, async unpause(id) { await command("unpause", id); } };
}

export async function preflightPerformanceDatabasePause(environment: NodeJS.ProcessEnv, control: PerformanceDockerControl) {
  let url: URL;
  try { url = new URL(performanceDatabaseUrl(environment)); } catch { throw new PerformancePauseBlocked("container-ownership-rejected"); }
  const id = environment.PERF_TASK_CONTAINER_ID;
  if (!id || !idPattern.test(id)) throw new PerformancePauseBlocked("container-id-missing");
  const target = { id, port: url.port };
  assertPerformanceTaskContainer(await control.inspect(id), target);
  return Object.freeze(target);
}

/** One independently verified container, one pause attempt, bounded recovery.
 * A controller disconnect cannot cancel this child's restoration work. */
export async function createPerformanceDatabasePauseLease(environment: NodeJS.ProcessEnv, options: Readonly<{
  control: PerformanceDockerControl; now?(): number; onPaused?(): void;
  schedule?(callback: () => void, delay: number): ReturnType<typeof setTimeout>; cancel?(timer: ReturnType<typeof setTimeout>): void;
}>) {
  const target = await preflightPerformanceDatabasePause(environment, options.control), now = options.now ?? (() => performance.now());
  let began = 0, started = false, pausedConfirmed = false, timer: ReturnType<typeof setTimeout> | undefined;
  let pauseAttempt: Promise<void> | undefined, restoring: Promise<DatabasePauseResult> | undefined;
  let complete!: (result: DatabasePauseResult) => void;
  const done = new Promise<DatabasePauseResult>(resolve => { complete = resolve; });
  const restore = (reason: DatabasePauseResult["reason"]): Promise<DatabasePauseResult> => {
    if (restoring) return restoring;
    restoring = (async () => {
      if (timer) (options.cancel ?? clearTimeout)(timer); timer = undefined;
      await pauseAttempt?.catch(() => undefined);
      let restored = !started;
      // Even an uncertain failed pause must be compensated. Recovery targets
      // the same immutable full container ID already independently verified.
      if (started) for (let attempt = 0; attempt < 2 && !restored; attempt++) {
        try { await options.control.unpause(target.id); } catch { /* An already-unpaused daemon can reject the command. */ }
        try { const state = assertPerformanceTaskContainer(await options.control.inspect(target.id), target, true); restored = !state.paused; }
        catch { /* Retry once, with the Docker adapter's finite deadline. */ }
      }
      const elapsedMs = started ? Math.max(0, now() - began) : 0;
      const result: DatabasePauseResult = { restored, pausedConfirmed, elapsedMs, maximumPauseBudgetMs: 3500, budgetExceeded: started && elapsedMs > 3500, reason };
      complete(result); return result;
    })();
    return restoring;
  };
  return Object.freeze({
    done, restore,
    async begin() {
      if (started || restoring) return false;
      started = true; began = now();
      // Restore at 2.5s, reserving one bounded Docker-command interval inside
      // the 3.5s pause budget. The watchdog intentionally keeps the child alive.
      timer = (options.schedule ?? setTimeout)(() => { void restore("watchdog"); }, 2500);
      pauseAttempt = Promise.resolve().then(async () => { if (!restoring) await options.control.pause(target.id); });
      try { await pauseAttempt; if (restoring) return false; pausedConfirmed = true; options.onPaused?.(); return true; }
      catch { await restore("pause-error"); return false; }
    },
  });
}

async function runChild() {
  const nonce = process.env.PERF_DATABASE_PAUSE_NONCE;
  if (!nonce || !/^[a-f0-9-]{36}$/.test(nonce) || typeof process.send !== "function") { process.exitCode = 1; return; }
  let disconnected = !process.connected;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let lease: Awaited<ReturnType<typeof createPerformanceDatabasePauseLease>> | undefined;
  const send = (value: Record<string, unknown>) => { if (process.connected) { try { process.send?.({ ...value, nonce }, error => { if (error) { disconnected = true; void lease?.restore("parent-disconnect"); } }); } catch { disconnected = true; void lease?.restore("parent-disconnect"); } } };
  const disconnect = () => { disconnected = true; void lease?.restore("parent-disconnect"); };
  const signal = () => { disconnected = true; void lease?.restore("signal"); };
  const message = (value: unknown) => { if (!record(value) || value.nonce !== nonce) return; if (value.type === "start") { if (startupTimer) clearTimeout(startupTimer); startupTimer = undefined; void lease?.begin(); } else if (value.type === "release") void lease?.restore("release"); };
  process.once("disconnect", disconnect); process.once("SIGINT", signal); process.once("SIGTERM", signal); process.on("message", message);
  try {
    lease = await createPerformanceDatabasePauseLease(process.env, { control: createPerformanceDockerControl(), onPaused: () => send({ type: "paused" }) });
    startupTimer = setTimeout(() => { void lease?.restore("watchdog"); }, 5_000);
    if (disconnected) await lease.restore("parent-disconnect"); else send({ type: "prepared" });
    const result = await lease.done; send({ type: "restored", result }); process.exitCode = result.restored ? 0 : 1;
  } catch (error) {
    await lease?.restore("pause-error"); send({ type: "blocked", reason: error instanceof PerformancePauseBlocked ? error.reason : "docker-unavailable" }); process.exitCode = 1;
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    process.removeListener("disconnect", disconnect); process.removeListener("SIGINT", signal); process.removeListener("SIGTERM", signal); process.removeListener("message", message);
    if (process.connected) process.disconnect();
  }
}
if (process.env.PERF_DATABASE_PAUSE_CHILD === "true" && typeof process.send === "function") void runChild();
