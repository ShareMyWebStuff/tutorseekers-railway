import assert from "node:assert/strict";
import { availableParallelism, cpus, freemem, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { cleanupPerformanceDataset, createPerformanceContext, createPerformanceDataset } from "./context";
import { performanceDatabaseUrl, writePrivateJson } from "./safety";
import { groupConfig, GroupMetrics } from "./group-model";
import { inspectGroupPlans, seedRooms } from "./group-seed";
import { connectGroup, exercise } from "./group-workload";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { randomUUID } from "node:crypto";

async function run() {
  const options = groupConfig(process.argv.slice(2));
  performanceDatabaseUrl();
  const began = Date.now();
  assert(freemem() >= options.minFreeMb * 1048576);
  let owned: string | undefined;
  const handle = await createPerformanceDataset("small", "group-qualification", 10, undefined, (id) => {
    owned = id;
  }).catch(async (error) => {
    if (owned) await cleanupPerformanceDataset(owned);
    throw error;
  });
  const ctx = createPerformanceContext(options, handle, { groupChat: true });
  const abort = () => ctx.abort(Error("Interrupted"));
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  let peers: Awaited<ReturnType<typeof connectGroup>> = [];
  const phases: Awaited<ReturnType<typeof exercise>>[] = [];
  const report: Record<string, unknown> = {
    started: new Date(began).toISOString(),
    level: options.level,
    recipients: options.recipients,
    users: options.users,
    rampSeconds: options.rampSeconds,
    seconds: options.recipients.mode === "all" ? null : options.steadySeconds,
    offered: options.recipients.mode === "all" ? null : options.messagesPerSecond,
    node: process.version,
    platform: platform() + " " + release(),
    cpu: cpus()[0]?.model,
    logical: availableParallelism(),
    memory: totalmem(),
    free: freemem(),
    phases,
    build: "production",
    transport: "prepared Better Auth, real HTTP and Socket.IO, repository shell",
    realtimePool: 5,
    features: {
      moderation: true,
      replies: true,
      mentions: true,
      reactions: true,
      pins: true,
      bookmarks: true,
      edits: true,
      contentControls: true,
      spamControls: true,
      attachments: false,
      email: false,
      push: false,
    },
    status: "FAIL",
  };
  let stage = "initialize";
  const phase = (name: string) => {
    stage = name;
    console.log(name);
  };
  try {
    await ctx.assertOwned();
    const manifest = await ctx.runtimeManifest();
    Object.assign(report, {
      commit: manifest.git.commit,
      dirty: manifest.git.dirty,
      digest: manifest.sha256,
      buildId: manifest.buildId,
      postgres: (await ctx.pool.query("SELECT version(),current_setting('max_connections') AS connections")).rows[0],
    });
    phase("seed-rooms");
    const { rooms, buckets, cohort, sizes } = await seedRooms(ctx);
    report.dataset = sizes;
    phase("plans");
    report.plans = await inspectGroupPlans(ctx, rooms[0], cohort[0].identityId);
    phase("web");
    await ctx.startService("web");
    phase("realtime");
    await ctx.startService("realtime");
    phase("connect");
    peers = await connectGroup(ctx, cohort);
    phase("persistence");
    const repo = createChatRoomRepository(ctx.pool),
      setup = new GroupMetrics();
    const send = async (i: number) =>
      repo.persistMessage(await peers[i].trusted(), {
        roomId: rooms[0],
        expectedGeneration: "0",
        clientMessageId: randomUUID(),
        body: "Synthetic geometry answer " + randomUUID(),
      });
    await send(0);
    for (let j = 0; j < 3; j++)
      await Promise.all(peers.slice(0, 4).map((_, i) => setup.measure("contendedCommit", () => send(i))));
    const cycles = options.level === "soak" ? Math.max(1, Math.floor(options.steadySeconds / 180)) : 1;
    const length = options.steadySeconds / (cycles * 2);
    for (let index = 0; index < cycles * 2; index++) {
      const mode = index % 2 ? "popular" : "distributed";
      phase(mode);
      const result = await exercise(
        ctx,
        peers,
        rooms,
        buckets,
        mode,
        Math.floor(length * (index + 1)) - Math.floor(length * index),
        options.recipients,
      );
      phases.push(result);
      if (!result.valid) {
        process.exitCode = 1;
        break;
      }
      phase("recovery");
      const p = peers[0],
        id = p.room();
      p.client.disconnect();
      const message = await repo.persistMessage(await peers[mode === "popular" ? 1 : buckets].trusted(), {
        roomId: id,
        expectedGeneration: "0",
        clientMessageId: randomUUID(),
        body: "Synthetic recovery " + randomUUID(),
      });
      await setup.measure("reconnectAndVisible", async () => {
        await p.connect();
        await p.enter(id);
        assert((await p.history()).items.some((item) => item.id === message.message.id));
      });
      await p.read();
      const final = await p.request<{ unread: { count: string } }>("unread");
      assert.equal(final.unread.count, "0");
    }
    report.controls = setup.snapshot();
    const key = randomUUID(),
      body = "Synthetic retry " + key;
    const sent = await peers[0].send(key, body);
    assert.equal((await peers[0].send(key, body, undefined, true)).id, sent.id);
    assert.equal(
      (await ctx.pool.query('SELECT id FROM chat_room_message WHERE "clientMessageId"=$1', [key])).rowCount,
      1,
    );
    report.idempotent = true;
    phase("disconnect");
    peers.forEach((p) => p.client.close());
    report.disconnectAt = Date.now();
    await pause(Math.max(options.downSeconds, 5) * 1000, undefined, { signal: ctx.signal });
    const last = ctx
      .processSamples()
      .samples.filter((s) => s.kind === "realtime")
      .at(-1);
    report.recovered = last;
    assert(
      last &&
        last.connections === 0 &&
        last.subscriptions === 0 &&
        last.typingSources === 0 &&
        last.pending === 0 &&
        last.roomPending === 0 &&
        last.roomSubscriptions === 0 &&
        last.roomActive === 0,
    );
    phase("verify-runtime");
    await ctx.verifyRuntime();
    report.verified = true;
    report.correctness = phases.length === cycles * 2 && phases.every((p) => p.valid);
    report.status = !report.correctness
      ? "FAIL"
      : phases.some((p) => p.objectives.some((row) => row.result === "FAIL"))
        ? "PARTIAL"
        : "PASS";
  } finally {
    peers.forEach((p) => p.client.close());
    try {
      await ctx.close();
    } finally {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
      try {
        report.cleanup = await cleanupPerformanceDataset(handle.owner.runId);
      } finally {
        global.gc?.();
        await writePrivateJson(join(options.output, "group.json"), {
          ...report,
          status: report.cleanup && ctx.teardownDiagnostics().activeChildren === 0 ? report.status : "FAIL",
          stage,
          durationMs: Date.now() - began,
          heapAfterGc: process.memoryUsage().heapUsed,
          teardown: ctx.teardownDiagnostics(),
          resources: ctx.processSamples(),
        });
      }
    }
  }
}
run().catch((error) => {
  const first = error instanceof AggregateError ? error.errors[0] : error;
  const lines = String(first?.stack)
    .match(/[a-z-]+\.ts:\d+:\d+/gi)
    ?.slice(0, 5);
  console.error("Group qualification failed", first?.name, first?.code, first?.status, first?.constraint, lines);
  process.exitCode = 1;
});
