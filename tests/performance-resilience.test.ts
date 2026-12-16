import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { assertLocalPerformanceDockerEndpoint, assertPerformanceTaskContainer, createPerformanceDatabasePauseLease, performanceDockerContainerArguments, preflightPerformanceDatabasePause, type PerformanceDockerControl } from "../benchmarks/performance/database-pause-child.js";
import { assertPerformanceResiliencePool, verifyPerformanceListenerRecovery } from "../benchmarks/performance/resilience.js";

const id = "a".repeat(64), port = "64870", url = `postgresql://synthetic:fictional@127.0.0.1:${port}/tutorseekers_performance_test`;
const environment: NodeJS.ProcessEnv = { NODE_ENV: "test", PERF_DATABASE_URL: url, PERF_TASK_CONTAINER_ID: id };
function container(paused = false) {
  return [{ Id: id, Config: { Labels: { "codex.task": "TS-RT-014" } }, HostConfig: { AutoRemove: true, PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: port }] } }, NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: port }] } }, State: { Running: true, Paused: paused } }];
}
function clock() {
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>(); let value = 0;
  return { now: () => value, advance(ms: number) { value += ms; }, schedule(callback: () => void, delay: number) { assert.equal(delay, 2500); const handle = {} as ReturnType<typeof setTimeout>; pending.set(handle, callback); return handle; }, cancel(handle: ReturnType<typeof setTimeout>) { pending.delete(handle); }, fire() { const entry = pending.entries().next().value; assert(entry); pending.delete(entry[0]); value += 2500; entry[1](); }, get pending() { return pending.size; } };
}
function fakeControl() {
  let paused = false; const calls: { method: string; id: string }[] = [];
  const control: PerformanceDockerControl = { async inspect(value) { calls.push({ method: "inspect", id: value }); return container(paused); }, async pause(value) { calls.push({ method: "pause", id: value }); paused = true; }, async unpause(value) { calls.push({ method: "unpause", id: value }); paused = false; } };
  return { control, calls, get paused() { return paused; } };
}

test("Docker disruption accepts only a local unix socket or Windows local pipe endpoint", () => {
  for (const value of ["unix:///var/run/docker.sock", "unix:///run/user/1000/docker.sock", "npipe:////./pipe/dockerDesktopLinuxEngine", "npipe:////./pipe/docker_engine"]) assert.doesNotThrow(() => assertLocalPerformanceDockerEndpoint(value));
  for (const value of ["ssh://remote", "tcp://127.0.0.1:2375", "tcp://remote:2376", "npipe:////remote/pipe/docker_engine", "http://localhost", "", undefined]) assert.throws(() => assertLocalPerformanceDockerEndpoint(value));
  assert.deepEqual(performanceDockerContainerArguments("pause", "unix:///var/run/docker.sock", id), ["--host", "unix:///var/run/docker.sock", "container", "pause", id]);
  assert.throws(() => performanceDockerContainerArguments("pause", "ssh://remote", id));
});

test("container ownership requires full ID, task label, --rm and matching exclusive loopback binding", () => {
  assert.deepEqual(assertPerformanceTaskContainer(container(), { id, port }), { paused: false });
  const changes: ((value: ReturnType<typeof container>) => void)[] = [
    value => { value[0].Id = "b".repeat(64); }, value => { value[0].Config.Labels["codex.task"] = "other-task"; }, value => { value[0].HostConfig.AutoRemove = false; },
    value => { value[0].State.Running = false; }, value => { value[0].State.Paused = true; },
    value => { value[0].HostConfig.PortBindings["5432/tcp"][0].HostIp = "0.0.0.0"; }, value => { value[0].HostConfig.PortBindings["5432/tcp"][0].HostPort = "5432"; },
    value => { value[0].NetworkSettings.Ports["5432/tcp"][0].HostPort = "64871"; }, value => { value[0].NetworkSettings.Ports["5432/tcp"].push({ HostIp: "::", HostPort: port }); },
  ];
  for (const change of changes) { const value = container(); change(value); assert.throws(() => assertPerformanceTaskContainer(value, { id, port })); }
  assert.throws(() => assertPerformanceTaskContainer(container(), { id: "a".repeat(12), port }));
  const additional = container() as unknown as { HostConfig: { PortBindings: Record<string, unknown> } }[];
  additional[0].HostConfig.PortBindings["8080/tcp"] = [{ HostIp: "127.0.0.1", HostPort: "64871" }];
  assert.throws(() => assertPerformanceTaskContainer(additional, { id, port }));
});

test("pause preflight never falls back to normal database settings or inspects an invalid container ID", async () => {
  const invalid: NodeJS.ProcessEnv[] = [{ NODE_ENV: "test", DATABASE_URL: url, PERF_TASK_CONTAINER_ID: id }, { ...environment, NODE_ENV: "production" }, { ...environment, PERF_DATABASE_URL: url.replace("127.0.0.1", "remote") }, { ...environment, PERF_DATABASE_URL: url.replace("tutorseekers_performance_test", "normal_database") }, { ...environment, PERF_TASK_CONTAINER_ID: "short" }];
  for (const input of invalid) {
    const fake = fakeControl(); await assert.rejects(preflightPerformanceDatabasePause(input, fake.control)); assert.equal(fake.calls.length, 0);
  }
  const fake = fakeControl(); assert.deepEqual(await preflightPerformanceDatabasePause(environment, fake.control), { id, port }); assert.equal(fake.calls[0].method, "inspect");
});

test("one independent pause watchdog restores the exact verified container within its budget", async () => {
  const fake = fakeControl(), time = clock(); let notifications = 0;
  const lease = await createPerformanceDatabasePauseLease(environment, { control: fake.control, now: time.now, schedule: time.schedule, cancel: time.cancel, onPaused() { notifications++; } });
  assert.equal(await lease.begin(), true); assert.equal(await lease.begin(), false); assert.equal(fake.paused, true); assert.equal(time.pending, 1);
  time.fire(); const result = await lease.done; assert.equal(result.restored, true); assert.equal(result.reason, "watchdog"); assert.equal(result.pausedConfirmed, true); assert.equal(result.budgetExceeded, false);
  assert.equal(result.elapsedMs, 2500); assert.equal(fake.paused, false); assert.equal(notifications, 1); assert(fake.calls.every(call => call.id === id));
  assert.equal(fake.calls.filter(call => call.method === "pause").length, 1); assert.equal(fake.calls.filter(call => call.method === "unpause").length, 1);
});

test("parent disconnect restoration is idempotent and clears the child watchdog", async () => {
  const fake = fakeControl(), time = clock(); const lease = await createPerformanceDatabasePauseLease(environment, { control: fake.control, now: time.now, schedule: time.schedule, cancel: time.cancel });
  await lease.begin(); time.advance(400); const first = lease.restore("parent-disconnect"), repeated = lease.restore("release"); assert.equal(first, repeated);
  const result = await first; assert.equal(result.reason, "parent-disconnect"); assert.equal(result.restored, true); assert.equal(time.pending, 0); assert.equal(fake.calls.filter(call => call.method === "unpause").length, 1);
});

test("failed or uncertain pause still attempts compensating unpause without exposing its error", async () => {
  const fake = fakeControl(), time = clock();
  const control = { ...fake.control, async pause(value: string) { await fake.control.pause(value); throw new Error("private credential and daemon stderr"); } };
  const lease = await createPerformanceDatabasePauseLease(environment, { control, now: time.now, schedule: time.schedule, cancel: time.cancel });
  assert.equal(await lease.begin(), false); const result = await lease.done;
  assert.equal(result.restored, true); assert.equal(result.pausedConfirmed, false); assert.equal(result.reason, "pause-error"); assert.equal(fake.paused, false); assert.equal(time.pending, 0);
  assert(!JSON.stringify(result).includes("private"));
});

test("a rejected unpause acknowledgement still requires an independent safe-state inspection", async () => {
  const fake = fakeControl(), time = clock(); let attempts = 0;
  const lease = await createPerformanceDatabasePauseLease(environment, { control: { ...fake.control,
    async pause() { throw new Error("pause did not reach the daemon"); }, async unpause() { attempts++; throw new Error("container is already unpaused"); } }, now: time.now, schedule: time.schedule, cancel: time.cancel });
  assert.equal(await lease.begin(), false); const result = await lease.done;
  assert.equal(result.restored, true); assert.equal(result.pausedConfirmed, false); assert.equal(attempts, 1);
  assert.equal(fake.calls.filter(call => call.method === "inspect").length, 2);
});

test("disconnect during a held pause waits for its result before unpausing", async () => {
  const fake = fakeControl(), time = clock(); let release!: () => void; const gate = new Promise<void>(done => { release = done; }); const order: string[] = [];
  const control = { ...fake.control, async pause(value: string) { order.push("pause-start"); await gate; await fake.control.pause(value); order.push("pause-end"); }, async unpause(value: string) { order.push("unpause"); await fake.control.unpause(value); } };
  const lease = await createPerformanceDatabasePauseLease(environment, { control, now: time.now, schedule: time.schedule, cancel: time.cancel });
  const beginning = lease.begin(); await Promise.resolve(); const cleanup = lease.restore("parent-disconnect"); release(); assert.equal(await beginning, false); assert.equal((await cleanup).restored, true);
  assert.deepEqual(order, ["pause-start", "pause-end", "unpause"]); assert.equal(fake.paused, false);
});

test("restoration failures and pause-budget overruns remain explicit failures", async () => {
  const fake = fakeControl(), time = clock(); let attempts = 0;
  const lease = await createPerformanceDatabasePauseLease(environment, { control: { ...fake.control, async unpause() { attempts++; throw new Error("private Docker failure"); } }, now: time.now, schedule: time.schedule, cancel: time.cancel });
  await lease.begin(); time.advance(4000); const result = await lease.restore("release");
  assert.equal(attempts, 2); assert.equal(result.restored, false); assert.equal(result.budgetExceeded, true); assert.equal(time.pending, 0); assert(!JSON.stringify(result).includes("private"));
});

test("prepared-but-not-started cancellation never performs a Docker mutation", async () => {
  const fake = fakeControl(), time = clock(); const lease = await createPerformanceDatabasePauseLease(environment, { control: fake.control, now: time.now, schedule: time.schedule, cancel: time.cancel });
  const result = await lease.restore("parent-disconnect"); assert.equal(result.restored, true); assert.equal(result.pausedConfirmed, false); assert.equal(await lease.begin(), false);
  assert.deepEqual(fake.calls.map(call => call.method), ["inspect"]);
});

test("listener interruption SQL is limited to exact application, PID, database and role", async () => {
  const name = `perf_${"a".repeat(32)}_listener-0`, calls: { sql: string; values: unknown[] }[] = []; let terminated = false, ownership = 0;
  const pool = { async query(sql: string, values: unknown[]) { calls.push({ sql, values }); if (sql.includes("pg_terminate_backend")) { terminated = true; return { rows: [{ terminated: true }] }; } return { rows: [{ pid: terminated ? 102 : 101 }] }; } } as unknown as Pool;
  const result = await verifyPerformanceListenerRecovery({ pool, applicationName: name, async assertOwned() { ownership++; }, async ready() { return true; } });
  assert.equal(result.status, "PASS"); assert.equal(result.previousPid, 101); assert.equal(result.replacementPid, 102); assert.equal(ownership, 1);
  const mutation = calls.find(call => call.sql.includes("pg_terminate_backend")); assert(mutation); assert.deepEqual(mutation.values, [101, name]);
  for (const guard of ["pid=$1", "datname=current_database()", "usename=current_user", "application_name=$2", "pid<>pg_backend_pid()", "backend_type='client backend'"]) assert(mutation.sql.includes(guard));
});

test("missing, ambiguous or unowned listeners are never terminated", async () => {
  for (const rows of [[], [{ pid: 101 }, { pid: 102 }], [{ pid: NaN }]]) {
    let writes = 0; const pool = { async query(sql: string) { if (sql.includes("pg_terminate_backend")) writes++; return { rows }; } } as unknown as Pool;
    const result = await verifyPerformanceListenerRecovery({ pool, applicationName: `perf_${"a".repeat(32)}_listener-0`, async assertOwned() {}, async ready() { return true; } }); assert.equal(result.status, "BLOCKED"); assert.equal(writes, 0);
  }
  let queries = 0; const pool = { async query() { queries++; return { rows: [] }; } } as unknown as Pool;
  await assert.rejects(verifyPerformanceListenerRecovery({ pool, applicationName: "tutorseekers-realtime-listener", async assertOwned() {}, async ready() { return true; } })); assert.equal(queries, 0);
  await assert.rejects(verifyPerformanceListenerRecovery({ pool, applicationName: `perf_${"a".repeat(32)}_listener-0`, async assertOwned() { throw new Error("ownership rejected"); }, async ready() { return true; } })); assert.equal(queries, 0);
});

test("abort during listener discovery prevents the subsequent backend termination", async () => {
  const controller = new AbortController(); let mutations = 0;
  const pool = { async query(sql: string) { if (sql.includes("pg_terminate_backend")) mutations++; else controller.abort(); return { rows: [{ pid: 101 }] }; } } as unknown as Pool;
  await assert.rejects(verifyPerformanceListenerRecovery({ pool, applicationName: `perf_${"a".repeat(32)}_listener-0`, signal: controller.signal, async assertOwned() {}, async ready() { return true; } }), { name: "AbortError" });
  assert.equal(mutations, 0);
});

test("resilience pool cannot point at a different endpoint or use connection overrides", () => {
  const pool = (value: string) => ({ options: { connectionString: value } }) as Pick<Pool, "options">;
  assert.doesNotThrow(() => assertPerformanceResiliencePool(pool(`${url}?options=-c%20search_path%3Dperf_test&application_name=owned-controller`), environment));
  for (const value of [url.replace(port, "64871"), url.replace("fictional", "different"), `${url}?host=remote`, `${url}?port=5432`]) assert.throws(() => assertPerformanceResiliencePool(pool(value), environment));
});
