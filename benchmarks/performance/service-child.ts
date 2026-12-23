import { sampleRoomStages } from "./group-timing";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import type { createRealtimeServer } from "../../realtime/src/server.js";
import type { loadRealtimeConfig } from "../../realtime/src/config.js";

type ChildEvent = "message" | "disconnect" | "exit";
type LifecycleOptions = Readonly<{
  connected(): boolean;
  send(message: object, callback: (error: Error | null) => void): void;
  subscribe(event: ChildEvent, callback: (message?: unknown) => void): () => void;
  shutdown(): Promise<void>;
  exit(code: number): void;
  stopSampler(): void;
  shutdownMs?: number;
}>;

// Shared private shutdown ownership and at most one outstanding IPC sample.
export function createOwnedChildLifecycle(options: LifecycleOptions) {
  let stopping = false, disposed = false, pending = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const disposers: (() => void)[] = [];
  const dispose = () => {
    if (disposed) return;
    disposed = true; clearTimeout(deadline); options.stopSampler();
    for (const remove of disposers.splice(0)) remove();
  };
  const finish = (code: number) => { if (!disposed) { dispose(); options.exit(code); } };
  const shutdown = (orphan = false) => {
    if (stopping || disposed) return;
    stopping = true; options.stopSampler();
    // Referenced deadline: loss of parent IPC cannot leave a listener alive.
    deadline = setTimeout(() => finish(1), options.shutdownMs ?? 8000);
    void Promise.resolve().then(options.shutdown).then(
      () => finish(orphan ? 1 : 0),
      () => finish(1),
    );
  };
  disposers.push(options.subscribe("message", message => {
    if (message && typeof message === "object" && "type" in message && message.type === "shutdown") shutdown();
  }));
  disposers.push(options.subscribe("disconnect", () => shutdown(true)));
  disposers.push(options.subscribe("exit", dispose));
  return {
    shutdown,
    dispose,
    sendSample(message: object) {
      if (stopping || disposed || pending) return false;
      if (!options.connected()) { shutdown(true); return false; }
      pending = true;
      try { options.send(message, error => { pending = false; if (error) shutdown(true); }); }
      catch { pending = false; shutdown(true); return false; }
      return true;
    },
    diagnostics: () => ({ stopping, disposed, pending, subscriptions: disposers.length, deadlineActive: !!deadline && !disposed }),
  };
}

// Independent of workload SQL and report sampling. Only the exact ChildProcess
// returned by spawn is signalled; never a name, port or discovered PID.
export async function stopOwnedProcess(child: Pick<ChildProcess, "connected" | "send" | "kill">, options: Readonly<{ crash: boolean; exited(): boolean; forced(): void; graceMs?: number; forceMs?: number }>) {
  const force = () => {
    if (options.exited()) return;
    if (!options.crash) options.forced();
    try { child.kill("SIGKILL"); } catch { /* Completion remains independently checked. */ }
  };
  if (!options.exited()) {
    if (!options.crash && child.connected) {
      try { child.send({ type: "shutdown" }, error => { if (error) force(); }); }
      catch { force(); }
    } else force();
    const until = performance.now() + (options.graceMs ?? 10000);
    while (!options.exited() && performance.now() < until) await pause(10);
    if (!options.exited()) { options.forced(); force(); }
    const forceUntil = performance.now() + (options.forceMs ?? 3000);
    while (!options.exited() && performance.now() < forceUntil) await pause(10);
  }
  assert(options.exited(), "An owned service failed to stop.");
}

export function requestOwnedWebShutdown(channel: Readonly<{ emit(event: "SIGTERM", signal: "SIGTERM"): unknown }> = process) {
  // Installed Next 16.5 passes this argument to its completed-cleanup exit-code
  // switch. An event without its signal argument takes the failure fallback128.
  channel.emit("SIGTERM", "SIGTERM");
}

export function runOwnedPerformanceChild() {
  const kind = process.argv[2], port = Number(process.argv[3]), index = Number(process.argv[4]);
  assert(["web", "realtime"].includes(kind) && Number.isInteger(port) && port >= 1024 && port <= 65535 && process.send && Number.isInteger(index) && index >= 0 && index < (kind === "web" ? 1 : 2), "An owned performance child is required.");
  const instance = `${kind}-${index}`, loadModule = createRequire(resolve("package.json"));
  let service: ReturnType<typeof createRealtimeServer> | undefined;
  const loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();
  let lastCpu = process.cpuUsage(), lastTime = performance.now();
  const lifecycle = createOwnedChildLifecycle({
    connected: () => !!process.connected,
    send: (message, callback) => { process.send!(message, callback); },
    subscribe: (event, callback) => { process.on(event, callback); return () => { process.off(event, callback); }; },
    stopSampler: () => { clearInterval(sampler); stages?.close(); loop.disable(); },
    exit: code => process.exit(code),
    shutdown: async () => {
      if (service) await service.close();
      else {
        // Next owns its signal handlers; successful shutdown exits itself.
        requestOwnedWebShutdown();
        await new Promise<void>(() => undefined);
      }
    },
  });
  const stages = kind === "realtime" && process.env.PERF_ROOM_STAGES === "1" ? sampleRoomStages() : undefined;
  const sampler = setInterval(() => {
    const now = performance.now(), cpu = process.cpuUsage(), memory = process.memoryUsage();
    const room = service?.rooms.getDiagnostics();
    const occupancy = service?.rooms.getOccupancyDiagnostics();
    const typing = service?.rooms.getTypingDiagnostics();
    lifecycle.sendSample({ stages: stages?.read(), externalBytes: memory.external, timers: process.getActiveResourcesInfo().filter(item => item === "Timeout").length,
      listeners: process.eventNames().reduce((count, event) => count + process.listenerCount(event), 0),
      poolWaiting: service?.getPoolDiagnostics()?.waiting, roomPending: room?.pending, roomQueries: room?.queries, roomActive: room?.active, roomSubscriptions: room?.subscriptions,
      subscriptions: occupancy?.subscriptions, typingSources: typing?.sources, pending: typing && occupancy ? typing.pending + occupancy.pending : undefined,
      type: "sample", kind, instance, pid: process.pid, at: Date.now(), cpuCorePercent: Math.max(0, (cpu.user + cpu.system - lastCpu.user - lastCpu.system) / (Math.max(1, now - lastTime) * 10)), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, eventLoopP95Ms: loop.count ? loop.percentile(95) / 1e6 : 0, eventLoopP99Ms: loop.count ? loop.percentile(99) / 1e6 : 0, ...(service ? { connections: service.io.engine.clientsCount } : {}) });
    lastTime = now; lastCpu = cpu; loop.reset();
  }, 1000); sampler.unref();
  try {
    if (kind === "realtime") {
      const runtime = loadModule(resolve("dist/realtime/realtime/src/server.js")) as { createRealtimeServer: typeof createRealtimeServer };
      const configuration = loadModule(resolve("dist/realtime/realtime/src/config.js")) as { loadRealtimeConfig: typeof loadRealtimeConfig };
      service = runtime.createRealtimeServer(configuration.loadRealtimeConfig(process.env));
      void service.listen().catch(() => lifecycle.shutdown(true));
    } else {
      process.argv = [process.execPath, resolve("node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)];
      loadModule(resolve("node_modules/next/dist/bin/next"));
    }
  } catch { lifecycle.shutdown(true); }
  return lifecycle;
}

if (require.main === module) runOwnedPerformanceChild();
