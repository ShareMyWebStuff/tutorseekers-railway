import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setImmediate as tick, setTimeout as pause } from "node:timers/promises";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import { classifyPerformanceChildExit, parseDatabaseConfiguredCpuCores, parseDatabaseResourceSample, performanceNotificationFixture, resourceCeilingReason } from "../benchmarks/performance/context.js";
import { capturePerformanceRuntime, verifyPerformanceRuntime } from "../benchmarks/performance/runtime-manifest.js";
import { createOwnedChildLifecycle, requestOwnedWebShutdown, stopOwnedProcess } from "../benchmarks/performance/service-child.js";

function lifecycleFixture(overrides: Partial<Parameters<typeof createOwnedChildLifecycle>[0]> = {}) {
  const events = new EventEmitter(), exits: number[] = [], callbacks: ((error: Error | null) => void)[] = [];
  let stops = 0, sends = 0, shutdowns = 0;
  const lifecycle = createOwnedChildLifecycle({
    connected: () => true,
    send: (_message, callback) => { sends++; callbacks.push(callback); },
    subscribe: (event, callback) => { events.on(event, callback); return () => { events.off(event, callback); }; },
    shutdown: async () => { shutdowns++; },
    exit: code => { exits.push(code); },
    stopSampler: () => { stops++; },
    shutdownMs: 50,
    ...overrides,
  });
  return { lifecycle, events, exits, callbacks, diagnostics: () => ({ stops, sends, shutdowns }) };
}

test("owned child coalesces resource IPC until its one outstanding callback settles", () => {
  const fixture = lifecycleFixture();
  try {
    for (let index = 0; index < 10000; index++) fixture.lifecycle.sendSample({ type: "sample" });
    assert.equal(fixture.diagnostics().sends, 1);
    fixture.callbacks.shift()!(null);
    assert.equal(fixture.lifecycle.sendSample({ type: "sample" }), true);
    assert.equal(fixture.diagnostics().sends, 2);
  } finally { fixture.lifecycle.dispose(); }
  assert.equal(fixture.events.eventNames().length, 0);
});

test("owned child handles repeated shutdown exactly once and retires all handlers", async () => {
  const fixture = lifecycleFixture();
  fixture.events.emit("message", { type: "shutdown" }); fixture.events.emit("message", { type: "shutdown" });
  await tick();
  assert.deepEqual(fixture.exits, [0]); assert.equal(fixture.diagnostics().shutdowns, 1);
  assert.equal(fixture.events.eventNames().length, 0);
  assert.equal(fixture.lifecycle.diagnostics().deadlineActive, false);
  assert.equal(fixture.lifecycle.sendSample({}), false);
});

test("parent disconnect independently closes an owned ephemeral listener", async () => {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise<void>(done => server.listen({ port: 0, host: "127.0.0.1" }, done));
  const fixture = lifecycleFixture({ shutdown: () => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())) });
  try {
    fixture.events.emit("disconnect");
    for (let index = 0; index < 20 && !fixture.exits.length; index++) await pause(5);
    assert.equal(server.listening, false); assert.deepEqual(fixture.exits, [1]);
    assert.equal(fixture.events.eventNames().length, 0);
  } finally { fixture.lifecycle.dispose(); if (server.listening) await new Promise<void>(done => server.close(() => done())); }
});

test("orphan shutdown deadline remains independent of a hung application close", async () => {
  let complete!: () => void;
  const fixture = lifecycleFixture({ shutdownMs: 15, shutdown: () => new Promise<void>(done => { complete = done; }) });
  fixture.events.emit("disconnect"); await pause(30);
  assert.deepEqual(fixture.exits, [1]); assert.equal(fixture.events.eventNames().length, 0);
  complete(); await tick(); assert.deepEqual(fixture.exits, [1], "A late close must not exit twice.");
});

test("synchronous and asynchronous IPC failures use the same bounded orphan shutdown", async () => {
  for (const synchronous of [true, false]) {
    const fixture = lifecycleFixture({ send: (_message, callback) => { if (synchronous) throw new Error("private transport"); callback(new Error("private transport")); } });
    fixture.lifecycle.sendSample({}); await tick();
    assert.deepEqual(fixture.exits, [1]); assert.equal(fixture.events.eventNames().length, 0);
  }
});

test("application close rejection exits unsuccessfully and releases child controls", async () => {
  const fixture = lifecycleFixture({ shutdown: async () => { throw new Error("private close"); } });
  fixture.events.emit("message", { type: "shutdown" }); await tick();
  assert.deepEqual(fixture.exits, [1]); assert.equal(fixture.events.eventNames().length, 0);
});

test("owned web shutdown forwards the signal argument required by Next's cleanup contract", async () => {
  const channel = new EventEmitter(), frameworkExits: number[] = [];
  const fixture = lifecycleFixture({ shutdown: async () => { requestOwnedWebShutdown(channel); await new Promise<void>(() => undefined); } });
  // Match the installed Next completed-cleanup signal switch without loading a
  // server, touching a build, sending an OS signal or terminating the test.
  channel.once("SIGTERM", (signal: unknown) => { frameworkExits.push(signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 128); fixture.events.emit("exit"); });
  fixture.events.emit("message", { type: "shutdown" }); await tick();
  assert.deepEqual(frameworkExits, [143]); assert.deepEqual(fixture.exits, []);
  assert.equal(fixture.lifecycle.diagnostics().disposed, true); assert.equal(fixture.lifecycle.diagnostics().deadlineActive, false);
  assert.equal(fixture.events.eventNames().length, 0); assert.equal(channel.eventNames().length, 0);
});

test("web143 is graceful only for an explicit unforced owned SIGTERM; realtime still requires0", () => {
  const expected = { kind: "web", expected: "graceful", expectedSignal: "SIGTERM", forced: false } as const;
  assert.equal(classifyPerformanceChildExit(expected, 143, null), "graceful");
  assert.equal(classifyPerformanceChildExit({ ...expected, kind: "realtime", expectedSignal: null }, 0, null), "graceful");
  for (const code of [1, 128, 130, 137, 255]) assert.equal(classifyPerformanceChildExit(expected, code, null), "unexpected");
  assert.equal(classifyPerformanceChildExit({ ...expected, kind: "realtime" }, 143, null), "unexpected");
  assert.equal(classifyPerformanceChildExit({ ...expected, expected: "none" }, 143, null), "unexpected");
  assert.equal(classifyPerformanceChildExit({ ...expected, expectedSignal: null }, 143, null), "unexpected");
  assert.equal(classifyPerformanceChildExit({ ...expected, forced: true }, 143, null), "forced");
  assert.equal(classifyPerformanceChildExit(expected, 143, "SIGTERM"), "unexpected");
});

test("parent cleanup force-signals only its provided child when graceful IPC fails", async () => {
  let exited = false, forced = 0;
  const signals: string[] = [];
  const child = { connected: true, send: () => { throw new Error("closed IPC"); }, kill: (signal: string) => { signals.push(signal); exited = true; return true; } } as unknown as Pick<ChildProcess, "connected" | "send" | "kill">;
  await stopOwnedProcess(child, { crash: false, exited: () => exited, forced: () => { forced++; }, graceMs: 10, forceMs: 10 });
  assert.equal(forced, 1); assert.deepEqual(signals, ["SIGKILL"]);
});

test("expected crash bypasses graceful IPC while a failed kill fails cleanup within its deadline", async () => {
  let exited = false, sends = 0, forced = 0;
  const child = { connected: true, send: () => { sends++; return true; }, kill: () => { exited = true; return true; } } as unknown as Pick<ChildProcess, "connected" | "send" | "kill">;
  await stopOwnedProcess(child, { crash: true, exited: () => exited, forced: () => { forced++; }, graceMs: 10, forceMs: 10 });
  assert.equal(sends, 0); assert.equal(forced, 0);
  const unkillable = { ...child, connected: false, kill: () => false };
  await assert.rejects(stopOwnedProcess(unkillable, { crash: false, exited: () => false, forced: () => undefined, graceMs: 10, forceMs: 10 }), /failed to stop/);
});

test("resource ceilings distinguish controller, individual, aggregate, host and stale samples", () => {
  const mb = 1024 * 1024, limits = { childRssMb: 100, controllerRssMb: 50, aggregateRssMb: 200, minFreeMb: 10, staleSampleMs: 10000 };
  const normal = { controllerRss: 50 * mb, childRss: [75 * mb, 75 * mb], freeBytes: 10 * mb, stale: false };
  assert.equal(resourceCeilingReason(limits, normal), null);
  assert.equal(resourceCeilingReason(limits, { ...normal, controllerRss: 51 * mb }), "controller-memory");
  assert.equal(resourceCeilingReason(limits, { ...normal, childRss: [101 * mb] }), "child-memory");
  assert.equal(resourceCeilingReason(limits, { ...normal, childRss: [76 * mb, 75 * mb] }), "aggregate-memory");
  assert.equal(resourceCeilingReason(limits, { ...normal, freeBytes: 10 * mb - 1 }), "host-memory");
  assert.equal(resourceCeilingReason(limits, { ...normal, stale: true }), "child-sample-stale");
});

test("task notification fixture is stable across controllers and separates private keys", () => {
  const first = performanceNotificationFixture("task-only-fixture");
  assert.deepEqual(first, performanceNotificationFixture("task-only-fixture"));
  assert.notDeepEqual(first, performanceNotificationFixture("another-task-only-fixture"));
  assert.equal(Buffer.from(first.signing.publicKey, "base64url").length, 65);
  assert.equal(Buffer.from(first.signing.privateKey, "base64url").length, 32);
  assert.equal(Buffer.from(first.encryptionKey, "base64url").length, 32);
  assert.notEqual(first.addressHashKey, first.encryptionKey);
});

test("Docker resource parser bounds numeric data without inspecting containers", () => {
  const sample = parseDatabaseResourceSample({ cpu: "125.5%", memory: "90.25%", pids: "9" }, 512 * 1024 * 1024);
  assert.equal(sample.cpuPercent, 125.5); assert.equal(sample.memoryPercent, 90.25); assert.equal(sample.pids, 9);
  assert.equal(sample.approximateMemoryBytes, sample.memoryLimitBytes * .9025);
  for (const invalid of [{ cpu: "NaN%", memory: "10%", pids: "9" }, { cpu: "2%", memory: "101%", pids: "9" }, { cpu: "2%", memory: "1%", pids: "9\nprivate" }]) assert.throws(() => parseDatabaseResourceSample(invalid, 512));
});

test("configured database CPU quota is distinct from measured use and rejects malformed limits", () => {
  assert.equal(parseDatabaseConfiguredCpuCores(2_000_000_000), 2);
  assert.equal(parseDatabaseConfiguredCpuCores(8_000_000_000), 8);
  assert.equal(parseDatabaseConfiguredCpuCores(500_000_000), .5);
  for (const unset of [0, null, undefined]) assert.equal(parseDatabaseConfiguredCpuCores(unset), null);
  for (const invalid of [-1, .5, "8000000000", {}, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => parseDatabaseConfiguredCpuCores(invalid), /Invalid owned database CPU configuration/);
});

async function manifestFixture() {
  const directory = await mkdtemp(join(tmpdir(), "ts014-runtime-")), root = join(directory, "workspace");
  for (const path of [".next/server", ".next/static", "dist/realtime", "benchmarks/performance", "docs"]) await mkdir(join(root, path), { recursive: true });
  for (const [path, content] of Object.entries({ ".next/BUILD_ID": "fixture-build", ".next/server/page.js": "server", ".next/static/client.js": "client", "dist/realtime/server.js": "compiled", "benchmarks/performance/fixture.ts": "source", "docs/report.md": "draft" })) await writeFile(join(root, path), content);
  const options = { root, sourcePaths: ["benchmarks/performance/fixture.ts"], gitState: { commit: "a".repeat(40), dirty: true, changedPaths: ["benchmarks/performance/fixture.ts"] } };
  return { directory, root, options, async close() { const absolute = resolve(directory), local = relative(resolve(tmpdir()), absolute); assert(local.startsWith("ts014-runtime-") && !isAbsolute(local) && !local.startsWith("..")); await rm(absolute, { recursive: true, force: true }); } };
}

test("runtime evidence reconciles actual production artifacts and excludes report/cache churn", async () => {
  const fixture = await manifestFixture();
  try {
    const before = await capturePerformanceRuntime(fixture.options);
    assert.equal(before.runtime.length, 4); assert.equal(before.source.length, 1); assert.equal(before.buildId, "fixture-build");
    await mkdir(join(fixture.root, ".next/cache")); await writeFile(join(fixture.root, ".next/cache/transient"), "mutable");
    await mkdir(join(fixture.root, ".next/server/route-cache/APP_PAGE"), { recursive: true });
    await writeFile(join(fixture.root, ".next/server/route-cache/APP_PAGE/response.rsc"), "runtime promotion");
    await writeFile(join(fixture.root, "docs/report.md"), "completed");
    assert.equal((await verifyPerformanceRuntime(before, fixture.options)).verified, true);
    await mkdir(join(fixture.root, ".next/server/app"));
    await writeFile(join(fixture.root, ".next/server/app/page.rsc"), "new immutable build seed");
    await assert.rejects(verifyPerformanceRuntime(before, fixture.options), /changed during performance/);
  } finally { await fixture.close(); }
});

test("runtime verification rejects compiled code, BUILD_ID, source and file-membership changes", async () => {
  const fixture = await manifestFixture();
  try {
    const before = await capturePerformanceRuntime(fixture.options);
    for (const [path, original] of [["dist/realtime/server.js", "compiled"], [".next/BUILD_ID", "fixture-build"], ["benchmarks/performance/fixture.ts", "source"]]) {
      await writeFile(join(fixture.root, path), "changed");
      await assert.rejects(verifyPerformanceRuntime(before, fixture.options), /changed during performance/);
      await writeFile(join(fixture.root, path), original);
    }
    await writeFile(join(fixture.root, ".next/server/extra.js"), "new runtime membership");
    await assert.rejects(verifyPerformanceRuntime(before, fixture.options), /changed during performance/);
  } finally { await fixture.close(); }
});

test("runtime snapshots reject linked execution directories escaping the workspace", async () => {
  const fixture = await manifestFixture();
  try {
    const outside = join(fixture.directory, "outside"); await mkdir(outside); await writeFile(join(outside, "external.js"), "external");
    await symlink(outside, join(fixture.root, ".next/server/linked"), "junction");
    await assert.rejects(capturePerformanceRuntime(fixture.options));
  } finally { await fixture.close(); }
});
