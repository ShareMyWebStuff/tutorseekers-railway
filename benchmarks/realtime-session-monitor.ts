import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, platform, release } from "node:os";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { SocketData } from "../shared/realtime";
import type { AuthenticationStore } from "../realtime/src/auth/store";
import type { Logger } from "../realtime/src/logger";
import { createSessionMonitor as createBaselineMonitor } from "./fixtures/session-monitor-baseline";

type Diagnostics = Readonly<{
  socketCount: number;
  sessionCount: number;
  expiryCount: number;
  validationTimerActive: boolean;
  expiryTimerActive: boolean;
}>;
type BenchmarkMonitor = {
  add(socket: SimulatedSocket): void;
  validateNow(): Promise<void>;
  stop(): Promise<void>;
  batch?<Result>(operation: () => Result): Result;
  getDiagnostics?(): Diagnostics;
};
type MonitorFactory = (store: AuthenticationStore, options: { intervalMs: number; logger: Logger; now: () => number }) => BenchmarkMonitor;
type Sample = {
  registrationMs: number;
  individualRemovalMs: number;
  bulkRemovalMs: number;
  expiryUpdatesMs: number;
  simultaneousExpiryMs: number;
  databaseFailureMs: number;
  remainingTrackedConnections: number;
  remainingExpiryEntries: number;
  remainingDisconnectListeners: number;
  remainingTimerResources: number;
};

const baselineCommit = "a2c5e5864cc6f7719c50dc11b265738ec3d6d540";
const repositoryRoot = resolve(__dirname, "../../..");
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const sizes = [1_000, 2_000, 4_000, 8_000, 20_000];
const repetitions = 3;
const measurements = ["registrationMs", "individualRemovalMs", "bulkRemovalMs", "expiryUpdatesMs", "simultaneousExpiryMs", "databaseFailureMs"] as const;

class SimulatedSocket extends EventEmitter {
  connected = true;
  readonly data: SocketData;
  constructor(index: number, now: number) {
    super();
    this.data = {
      userId: `benchmark-user-${Math.floor(index / 2)}`,
      sessionId: `benchmark-session-${index}`,
      role: "tutor",
      sessionExpiresAt: now + 600_000 + index % 64,
      authenticatedAt: now,
    };
  }
  disconnect(): this {
    if (this.connected) {
      this.connected = false;
      this.emit("disconnect");
    }
    return this;
  }
}

function createHarness(factory: MonitorFactory, size: number) {
  const clock = { now: 1_800_000_000_000 };
  const sockets = Array.from({ length: size }, (_, index) => new SimulatedSocket(index, clock.now));
  const state = { fail: false, renew: false };
  const store: AuthenticationStore = {
    async consumeTicket() { return null; },
    async validateSessions(sessionIds) {
      if (state.fail) throw new Error("Synthetic authentication database outage");
      const result = new Map<string, SocketData>();
      for (const sessionId of sessionIds) {
        const index = Number(sessionId.slice("benchmark-session-".length));
        const data = sockets[index]?.data;
        if (data) result.set(sessionId, { ...data, sessionExpiresAt: data.sessionExpiresAt + (state.renew ? 600_000 : 0) });
      }
      return result;
    },
    async cleanupExpiredTickets() {},
    async readiness() { return true; },
    async close() {},
  };
  const monitor = factory(store, { intervalMs: 3_600_000, logger, now: () => clock.now });
  return { clock, sockets, state, monitor };
}

function elapsed(action: () => void): number {
  const start = performance.now();
  action();
  return performance.now() - start;
}

async function asyncElapsed(action: () => Promise<void>): Promise<number> {
  const start = performance.now();
  await action();
  return performance.now() - start;
}

function timerResources(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
}

async function assertReleased(harness: ReturnType<typeof createHarness>) {
  await harness.monitor.stop();
  await new Promise<void>((complete) => setImmediate(complete));
  const remainingListeners = harness.sockets.reduce((count, socket) => count + socket.listenerCount("disconnect"), 0);
  const diagnostics = harness.monitor.getDiagnostics?.();
  assert.equal(remainingListeners, 0);
  if (diagnostics) {
    assert.equal(diagnostics.socketCount, 0);
    assert.equal(diagnostics.sessionCount, 0);
    assert.equal(diagnostics.expiryCount, 0);
    assert.equal(diagnostics.validationTimerActive, false);
    assert.equal(diagnostics.expiryTimerActive, false);
  }
  const remainingTimers = timerResources();
  assert.equal(remainingTimers, 0);
  return {
    remainingTrackedConnections: diagnostics?.socketCount ?? remainingListeners,
    remainingExpiryEntries: diagnostics?.expiryCount ?? 0,
    remainingDisconnectListeners: remainingListeners,
    remainingTimerResources: remainingTimers,
  };
}

async function sample(factory: MonitorFactory, size: number): Promise<Sample> {
  const ordinary = createHarness(factory, size);
  let registrationMs = 0;
  let individualRemovalMs = 0;
  let expiryUpdatesMs = 0;
  let bulkRemovalMs = 0;
  try {
    registrationMs = elapsed(() => { for (const socket of ordinary.sockets) ordinary.monitor.add(socket); });
    individualRemovalMs = elapsed(() => ordinary.sockets[Math.floor(size / 2)].disconnect());
    ordinary.state.renew = true;
    expiryUpdatesMs = await asyncElapsed(() => ordinary.monitor.validateNow());
    bulkRemovalMs = elapsed(() => {
      const removeAll = () => { for (const socket of ordinary.sockets) socket.disconnect(); };
      if (ordinary.monitor.batch) ordinary.monitor.batch(removeAll);
      else removeAll();
    });
  } finally {
    await assertReleased(ordinary);
  }

  const expiring = createHarness(factory, size);
  let simultaneousExpiryMs = 0;
  try {
    for (const socket of expiring.sockets) expiring.monitor.add(socket);
    expiring.clock.now += 600_064;
    simultaneousExpiryMs = await asyncElapsed(() => expiring.monitor.validateNow());
    assert(expiring.sockets.every((socket) => !socket.connected));
  } finally {
    await assertReleased(expiring);
  }

  const failing = createHarness(factory, size);
  let databaseFailureMs = 0;
  let cleanup: Awaited<ReturnType<typeof assertReleased>>;
  try {
    for (const socket of failing.sockets) failing.monitor.add(socket);
    failing.state.fail = true;
    databaseFailureMs = await asyncElapsed(() => failing.monitor.validateNow());
    assert(failing.sockets.every((socket) => !socket.connected));
  } finally {
    cleanup = await assertReleased(failing);
  }
  return { registrationMs, individualRemovalMs, bulkRemovalMs, expiryUpdatesMs, simultaneousExpiryMs, databaseFailureMs, ...cleanup };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main(): Promise<void> {
  const selected = process.argv.find((argument) => argument.startsWith("--implementation="))?.slice("--implementation=".length) ?? "both";
  assert(["baseline", "current", "both"].includes(selected), "Use --implementation=baseline|current|both");
  const outputFlag = process.argv.find((argument) => argument.startsWith("--output="))?.slice("--output=".length);
  const outputPath = resolve(repositoryRoot, outputFlag ?? `dist/realtime-benchmark/results-${selected}.json`);
  const factories: { name: string; create: MonitorFactory }[] = [];
  if (selected !== "current") factories.push({ name: "baseline", create: createBaselineMonitor });
  if (selected !== "baseline") {
    const require = createRequire(__filename);
    const loaded = require(resolve(repositoryRoot, "dist/realtime/realtime/src/auth/session-monitor.js")) as { createSessionMonitor: MonitorFactory };
    factories.push({ name: "current", create: loaded.createSessionMonitor });
  }
  const results: { implementation: string; connections: number; medians: Record<typeof measurements[number], number>; samples: Sample[] }[] = [];
  const report = () => ({
    generatedAt: new Date().toISOString(),
    baselineCommit,
    runtime: process.version,
    platform: `${platform()} ${release()} ${process.arch}`,
    cpu: cpus()[0]?.model ?? "unknown",
    repetitions,
    notes: "Synthetic scheduler benchmark only; one session per simulated socket, two devices per user, no network/database load. Both algorithms compiled with the service TypeScript settings. The revised bulk-removal operation uses its batch API; baseline runs the same disconnect loop without that unavailable API. Baseline internals are unchanged; cleanup is verified by listener/timer teardown. Current diagnostics additionally verify exact tracked/indexed counts.",
    results,
  });
  await mkdir(dirname(outputPath), { recursive: true });
  for (const factory of factories) {
    for (const size of sizes) {
      const samples: Sample[] = [];
      for (let iteration = 0; iteration < repetitions; iteration++) {
        console.log(`${factory.name}: ${size} connections, sample ${iteration + 1}/${repetitions}`);
        samples.push(await sample(factory.create, size));
      }
      const medians = Object.fromEntries(measurements.map((measurement) => [measurement, median(samples.map((result) => result[measurement]))])) as Record<typeof measurements[number], number>;
      results.push({ implementation: factory.name, connections: size, medians, samples });
      await writeFile(outputPath, `${JSON.stringify(report(), null, 2)}\n`, "utf8");
      console.log(JSON.stringify({ implementation: factory.name, connections: size, medians }));
    }
  }
  console.log(`Benchmark results: ${outputPath}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Benchmark failed");
  process.exitCode = 1;
});
