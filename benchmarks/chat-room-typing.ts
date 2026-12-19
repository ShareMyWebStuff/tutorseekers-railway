import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { createRoomTypingManager, RoomTypingSource } from "../realtime/src/messaging/room-typing";
import type { RoomOccupancySnapshot } from "../realtime/src/notifications/room-store";
import type { RoomTypingChanged } from "../shared/realtime/room-typing-events";
import { isRoomTypingChanged } from "../shared/realtime/room-typing-events";

type Factory = typeof createRoomTypingManager;
type Source = { -readonly [K in keyof RoomTypingSource]: RoomTypingSource[K] };
const options = process.argv.slice(2);
const continuousMode = options.includes("--continuous");
function option(name: string, fallback: string) {
  const index = options.indexOf(name);
  return index < 0 ? fallback : options[index + 1] ?? fallback;
}
const sizes = option("--sizes", "3,10,25,50,100,250,500,1000").split(",").map(Number);
const iterations = Number(option("--iterations", "3")), warmup = Number(option("--warmup", "1"));
assert(sizes.every(size => Number.isSafeInteger(size) && size >= 3 && size <= 1_000));
assert(continuousMode || Number.isSafeInteger(iterations) && iterations >= 2 && iterations <= 20);
assert(continuousMode || Number.isSafeInteger(warmup) && warmup >= 1 && warmup <= 10);
const modulePath = resolve(option("--module", "realtime/src/messaging/room-typing.ts"));
const output = resolve(option("--output", `dist/ts-chat-011a/room-typing-benchmark-${Date.now()}.json`));
const label = option("--label", "working-tree");
const allScenarios = ["one-active", "ten-percent", "half-active", "fully-active", "one-stopping", "one-starting", "continuous-refresh", "sparse-blocks", "dense-blocks", "non-sharing", "multiple-devices", "multiple-rooms", "security-revocation", "complete-departure"] as const;
type Scenario = (typeof allScenarios)[number];
const requested = option("--scenarios", "all");
const scenarios = requested === "all" ? [...allScenarios] : requested.split(",") as Scenario[];
assert(continuousMode || scenarios.length && scenarios.every(scenario => allScenarios.includes(scenario)));

// The controlled clock measures real callback execution, while eight-second
// activity leases advance deterministically instead of waiting in real time.
class Clock {
  time = 1_000_000;
  next = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  maximumSynchronousMs = 0;
  private immediates = new Set<ReturnType<typeof setImmediate>>();
  get immediateCount() { return this.immediates.size; }
  now = () => this.time;
  execute(callback: () => void) {
    const start = performance.now();
    try { callback(); } finally { this.maximumSynchronousMs = Math.max(this.maximumSynchronousMs, performance.now() - start); }
  }
  setTimeout = (callback: () => void, delay: number) => {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + delay, callback });
    return id;
  };
  clearTimeout = (id: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); };
  setImmediate = (callback: () => void) => {
    const handle = setImmediate(() => { this.immediates.delete(handle); this.execute(callback); });
    this.immediates.add(handle); return handle;
  };
  clearImmediate = (handle: ReturnType<typeof setImmediate>) => { clearImmediate(handle); this.immediates.delete(handle); };
  advance(milliseconds: number) {
    const target = this.time + milliseconds;
    for (let count = 0; ; count++) {
      assert(count < 100_000, "The owned scheduler must make progress.");
      let first: [number, { at: number; callback: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= target && (!first || entry[1].at < first[1].at)) first = entry;
      if (!first) break;
      this.time = first[1].at; this.timers.delete(first[0]); this.execute(first[1].callback);
    }
    this.time = target;
  }
}

// A real event-loop probe runs between publication turns, independently of the
// controlled activity clock. It records callback latency, not network latency.
class Heartbeat {
  maximumDelayMs = 0;
  samples = 0;
  private active = true;
  private handle: ReturnType<typeof setImmediate> | undefined;
  constructor() { this.queue(); }
  private queue() {
    const start = performance.now();
    this.handle = setImmediate(() => {
      this.handle = undefined;
      this.maximumDelayMs = Math.max(this.maximumDelayMs, performance.now() - start); this.samples++;
      if (this.active) this.queue();
    });
  }
  stop() { this.active = false; if (this.handle) clearImmediate(this.handle); this.handle = undefined; }
}

async function settle(clock: Clock) {
  const deadline = performance.now() + 300_000;
  for (;;) {
    const next = Math.min(...[...clock.timers.values()].map(timer => timer.at));
    if (!clock.immediateCount && next > clock.now() + 40) return;
    assert(performance.now() < deadline, "The benchmark work queue failed to drain.");
    if (next <= clock.now() + 40) clock.advance(Math.max(0, next - clock.now()));
    await yieldTurn();
  }
}
const roomId = (index: number) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
const input = (source: Source) => ({ version: 1 as const, roomId: source.roomId, subscriptionId: source.subscriptionId });

function fixture(factory: Factory, size: number, scenario: Scenario) {
  const clock = new Clock(), live = new Map<string, Source>(), enabled = new Set<string>();
  const frames = new Map<string, RoomTypingChanged>(), byRoom = new Map<string, Source[]>();
  const members = new Map<string, RoomOccupancySnapshot["members"][number]>();
  const blocks = new Map<string, Set<string>>(), snapshots = new Map<string, RoomOccupancySnapshot>();
  const sources: Source[] = [], accepted = new Set<string>();
  const postRevocation: { source: Source; value: RoomTypingChanged }[] = [];
  const roomFirstEventMs = new Map<string, number>();
  let revokeOnEmit: (() => void) | undefined, revoked = false, workloadStart = 0;
  const roomSizes = scenario === "multiple-rooms" ? [size, 3, 3] : [size];
  for (const [roomIndex, count] of roomSizes.entries()) {
    const local: Source[] = [];
    for (let account = 0; account < count; account++) {
      const userId = `synthetic-account-${roomIndex}-${account}`;
      members.set(userId, { userId, displayName: `Member ${String(account).padStart(4, "0")}`, roomRole: "member", shareRoomPresence: true,
        shareRoomTyping: scenario !== "non-sharing" || account % 3 !== 0 });
      for (let device = 0; device < (scenario === "multiple-devices" ? 2 : 1); device++) {
        const index = sources.length, socketId = `synthetic-socket-${index}`;
        const source: Source = { socketId, userId, sessionId: `synthetic-session-${index}`, roomId: roomId(roomIndex),
          subscriptionId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, fence: "admission-1",
          canSend: true, sessionExpiresAt: clock.now() + 3_600_000, expiresAt: null, stamp: { revision: 0n }, current: () => enabled.has(socketId) };
        enabled.add(socketId); live.set(socketId, source); sources.push(source); local.push(source);
      }
    }
    byRoom.set(roomId(roomIndex), local);
    const users = [...new Set(local.map(source => source.userId))], blockedPairs: [string, string][] = [];
    const addBlock = (first: string, second: string) => {
      blockedPairs.push([first, second]);
      if (!blocks.has(first)) blocks.set(first, new Set());
      if (!blocks.has(second)) blocks.set(second, new Set());
      blocks.get(first)!.add(second); blocks.get(second)!.add(first);
    };
    if (scenario === "sparse-blocks") for (let index = 0; index + 1 < users.length; index += 10) addBlock(users[index], users[index + 1]);
    if (scenario === "dense-blocks") {
      // The actual snapshot reader rejects more than 20,000 block rows.
      for (let distance = 1; distance < users.length && blockedPairs.length < 20_000; distance++)
        for (let index = 0; index + distance < users.length && blockedPairs.length < 20_000; index++) addBlock(users[index], users[index + distance]);
    }
    snapshots.set(roomId(roomIndex), { members: users.map(userId => members.get(userId)!),
      grants: local.map(source => ({ userId: source.userId, sessionId: source.sessionId, fence: source.fence, sessionExpiresAt: source.sessionExpiresAt, canSend: true })),
      blockedPairs, expiresAt: null });
  }
  const manager = factory({ clock, source: id => live.get(id), sources: id => byRoom.get(id) ?? [], isHealthy: () => true,
    emit: (socketId, _event, value) => {
      frames.set(socketId, value);
      const source = live.get(socketId);
      if (workloadStart && !roomFirstEventMs.has(value.roomId)) roomFirstEventMs.set(value.roomId, performance.now() - workloadStart);
      if (revoked && source) postRevocation.push({ source, value });
      if (revokeOnEmit) { const revoke = revokeOnEmit; revokeOnEmit = undefined; revoke(); revoked = true; }
    } });
  for (const [id, snapshot] of snapshots) manager.updateRoom(id, snapshot, clock.now());
  function start(source: Source) {
    manager.start(source.socketId, input(source), (reply: { ok: boolean }) => { if (reply.ok) accepted.add(source.socketId); });
  }
  function stop(source: Source) { manager.stopSource(source.socketId, input(source)); accepted.delete(source.socketId); }
  function revoke(source: Source) {
    for (const current of sources) if (current.userId === source.userId) { enabled.delete(current.socketId); accepted.delete(current.socketId); }
    manager.invalidateUser(source.userId, [source.roomId]);
  }
  function depart(source: Source) {
    enabled.delete(source.socketId); accepted.delete(source.socketId); live.delete(source.socketId);
    const local = byRoom.get(source.roomId)!; local.splice(local.indexOf(source), 1);
    manager.forget(source);
  }
  return { clock, live, enabled, frames, sources, manager, members, blocks, snapshots, accepted, byRoom, postRevocation, roomFirstEventMs, start, stop, revoke, depart,
    begin: () => { workloadStart = performance.now(); roomFirstEventMs.clear(); },
    revokeDuringPublication: (source: Source) => { revokeOnEmit = () => revoke(source); } };
}

function retainedProjection(sources: Source[]) {
  let characters = 0, bytes = 0;
  for (const source of sources) for (const [key, value] of Object.entries(source.stamp)) {
    if ((key === "projection" || key === "fingerprint") && typeof value === "string") { characters += value.length; bytes += Buffer.byteLength(value); }
  }
  return { characters, bytes };
}

type Fixture = ReturnType<typeof fixture>;
function verify(f: Fixture, scenario: Scenario) {
  const expected = new Map<string, { id: string; name: string }[]>();
  for (const id of f.byRoom.keys()) {
    const accounts = new Set([...f.live.values()].filter(source => source.roomId === id && f.accepted.has(source.socketId) && source.current()).map(source => source.userId));
    expected.set(id, [...accounts].map(userId => ({ id: userId, name: f.members.get(userId)!.displayName ?? "Room member" }))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id)));
  }
  function check(source: Source, frame: RoomTypingChanged) {
    const permitted = expected.get(source.roomId)!.filter(actor => actor.id !== source.userId && !f.blocks.get(source.userId)?.has(actor.id));
    assert(isRoomTypingChanged(frame), "Every payload must obey the strict existing wire contract.");
    assert.deepEqual(frame.displayNames, permitted.slice(0, permitted.length >= 4 ? 2 : 3).map(actor => actor.name));
    assert.equal(frame.additionalCount, permitted.length >= 4 ? permitted.length - 2 : 0);
    assert(!JSON.stringify(frame).includes("synthetic-"), "Internal identifiers must stay on the server.");
  }
  for (const source of f.live.values()) {
    if (!source.current()) continue;
    const frame = f.frames.get(source.socketId);
    assert(frame, "Every current viewer must have an authorised frame.");
    check(source, frame);
  }
  if (scenario === "security-revocation") for (const frame of f.postRevocation) if (frame.source.current()) check(frame.source, frame.value);
}

async function measure(factory: Factory, size: number, scenario: Scenario) {
  const f = fixture(factory, size, scenario);
  f.clock.advance(40); await settle(f.clock);
  if (["one-stopping", "continuous-refresh", "complete-departure"].includes(scenario)) {
    for (const source of f.sources) f.start(source);
    f.clock.advance(40); await settle(f.clock);
  }
  if (scenario === "one-starting") {
    for (const source of f.sources.slice(0, -1)) f.start(source);
    f.clock.advance(40); await settle(f.clock);
  }
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed, cpuBefore = process.cpuUsage(), before = f.manager.getDiagnostics();
  f.clock.maximumSynchronousMs = 0;
  const heartbeat = new Heartbeat();
  f.begin();
  const started = performance.now();
  const problems: string[] = [];
  try {
    if (scenario === "one-stopping") f.clock.execute(() => f.stop(f.sources[0]));
    else if (scenario === "one-starting") f.clock.execute(() => f.start(f.sources.at(-1)!));
    else if (scenario === "complete-departure") f.clock.execute(() => { for (const source of f.sources) f.depart(source); });
    else if (scenario === "continuous-refresh") {
      for (let round = 0; round < 3; round++) {
        f.clock.advance(3_000);
        f.clock.execute(() => { for (const source of f.sources) f.start(source); });
        f.clock.advance(40); await settle(f.clock);
      }
    } else {
      if (scenario === "security-revocation") f.revokeDuringPublication(f.sources.at(-1)!);
      const count = scenario === "one-active" ? 1 : scenario === "ten-percent" ? Math.max(1, Math.round(size * 0.1)) : scenario === "half-active" ? Math.max(1, Math.round(size * 0.5)) : f.sources.length;
      f.clock.execute(() => { for (const source of f.sources.slice(0, count)) f.start(source); });
    }
    f.clock.advance(40); await settle(f.clock);
    if (scenario === "multiple-devices") {
      f.clock.execute(() => { for (let index = 0; index < f.sources.length; index += 2) f.stop(f.sources[index]); });
      f.clock.advance(40); await settle(f.clock);
    }
  } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  const durationMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuBefore), memoryAfter = process.memoryUsage(), heapAfter = memoryAfter.heapUsed;
  await yieldTurn(); heartbeat.stop();
  const eventLoopDelayMs = heartbeat.maximumDelayMs;
  const state = f.manager.getDiagnostics(), retained = retainedProjection([...f.live.values()]);
  const maximumSynchronousMs = f.clock.maximumSynchronousMs;
  global.gc?.();
  const retainedHeapAfterGcBytes = global.gc ? process.memoryUsage().heapUsed : null;
  // Oracles, serialization/storage accounting, and cleanup run after the timed
  // publication window. Fixture construction and warmups are also excluded.
  try {
    verify(f, scenario);
    assert.equal(state.databaseOperations - before.databaseOperations, 0);
    assert.equal(state.sources, f.accepted.size);
    assert.equal(state.pending, 0); assert.equal(state.active, 0);
    if (scenario === "complete-departure") {
      assert.equal(state.sources, 0); assert.equal(state.accounts, 0); assert.equal(state.accountViews, 0);
      assert.equal(state.rooms, 0); assert.equal(state.expiryEntries, 0); assert.equal(state.timerCount, 0);
    }
  } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  f.manager.stop();
  const cleanup = f.manager.getDiagnostics();
  const remaining = { sources: cleanup.sources, accounts: cleanup.accounts, accountIndexes: cleanup.accountIndexes ?? 0,
    viewerProjections: cleanup.accountViews, rooms: cleanup.rooms, roomWorkIndexes: cleanup.roomWorkIndexes ?? 0,
    expiryEntries: cleanup.expiryEntries, timers: cleanup.timerCount, pending: cleanup.pending, active: cleanup.active,
    clockTimers: f.clock.timers.size, clockImmediates: f.clock.immediateCount };
  const clean = Object.values(remaining).every(count => count === 0);
  if (!clean) problems.push("Owned typing resources remained after shutdown.");
  return { durationMs, maximumSynchronousMs, eventLoopDelayMs,
    cpuUserMs: cpu.user / 1_000, cpuSystemMs: cpu.system / 1_000, heapBeforeBytes: heapBefore, heapAfterBytes: heapAfter,
    heapDeltaBytes: heapAfter - heapBefore, rssBytes: memoryAfter.rss, retainedHeapAfterGcBytes,
    retainedHeapDeltaBytes: retainedHeapAfterGcBytes === null ? null : retainedHeapAfterGcBytes - heapBefore,
    retainedProjectionCharacters: retained.characters, retainedProjectionBytes: retained.bytes,
    activeSources: state.sources, distinctAccounts: new Set([...f.accepted].map(socketId => f.live.get(socketId)!.userId)).size,
    viewerSubscriptions: f.live.size, rooms: f.byRoom.size, blockRelationships: [...f.snapshots.values()].reduce((total, snapshot) => total + snapshot.blockedPairs.length, 0),
    outgoingEvents: state.outgoing - before.outgoing,
    coalescedEvents: state.coalesced - before.coalesced, databaseOperations: state.databaseOperations - before.databaseOperations,
    outstandingTimers: state.timerCount, pending: state.pending, active: state.active, diagnostics: state,
    firstRoomEventMs: Object.fromEntries(f.roomFirstEventMs), heartbeatSamples: heartbeat.samples,
    correctness: problems.length ? "FAIL" : "PASS", cleanup: clean ? "PASS" : "FAIL", problems, remaining };
}

function percentile(values: number[], fraction: number) { return [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)]; }
type Sample = Awaited<ReturnType<typeof measure>>;
type BenchmarkRecord = {
  scenario: Scenario; size: number; activeTypists: number; medianMs: number; p95Ms: number; maximumMs: number;
  maximumSynchronousMs: number; maximumEventLoopDelayMs: number; correctness: "PASS" | "FAIL"; cleanup: "PASS" | "FAIL";
  warmupSamples: Sample[]; samples: Sample[];
};
async function main() {
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  const loadedModule = loaded as { createRoomTypingManager?: Factory; default?: { createRoomTypingManager?: Factory } };
  const factory = loadedModule.createRoomTypingManager ?? loadedModule.default?.createRoomTypingManager;
  assert.equal(typeof factory, "function", "The benchmark must load the actual production manager.");
  const records: BenchmarkRecord[] = [];
  const result = { label, modulePath, recordedAt: new Date().toISOString(), runtime: process.version,
    moduleSha256: createHash("sha256").update(await readFile(modulePath)).digest("hex"),
    harnessSha256: createHash("sha256").update(await readFile(resolve("benchmarks/chat-room-typing.ts"))).digest("hex"),
    platform: platform(), release: release(), arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(), gcExposed: typeof global.gc === "function", configuration: { sizes, scenarios, iterations, warmup }, records };
  await mkdir(dirname(output), { recursive: true });
  // Reserve a fresh evidence file; a later execution must not erase an earlier
  // failed run or the reviewed implementation's before measurements.
  await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  for (const size of sizes) {
    for (const scenario of scenarios) {
      const warmupSamples: Sample[] = [], samples: Sample[] = [];
      for (let index = 0; index < warmup; index++) warmupSamples.push(await measure(factory!, size, scenario));
      for (let index = 0; index < iterations; index++) samples.push(await measure(factory!, size, scenario));
      const durations = samples.map(sample => sample.durationMs), all = [...warmupSamples, ...samples];
      const record: BenchmarkRecord = { scenario, size, activeTypists: samples[0].distinctAccounts, medianMs: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95),
        maximumMs: Math.max(...durations), maximumSynchronousMs: Math.max(...samples.map(s => s.maximumSynchronousMs)), maximumEventLoopDelayMs: Math.max(...samples.map(s => s.eventLoopDelayMs)),
        correctness: all.every(s => s.correctness === "PASS") ? "PASS" : "FAIL", cleanup: all.every(s => s.cleanup === "PASS") ? "PASS" : "FAIL", warmupSamples, samples };
      records.push(record); console.log(JSON.stringify({ label, ...record, warmupSamples: undefined, samples: undefined }));
      await writeFile(output, JSON.stringify(result, null, 2) + "\n");
    }
  }
  await writeFile(output, JSON.stringify({ ...result, completedAt: new Date().toISOString() }, null, 2) + "\n");
  if (records.some(record => record.correctness !== "PASS" || record.cleanup !== "PASS")) process.exitCode = 1;
  console.log(`Benchmark evidence: ${output}`);
}
if (continuousMode) {
  void import("./chat-room-typing-continuous").then(module => module.runContinuousBenchmark()).catch(error => { console.error(error); process.exitCode = 1; });
} else void main().catch(error => { console.error(error); process.exitCode = 1; });
