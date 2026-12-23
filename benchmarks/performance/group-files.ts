import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import sharp from "sharp";
import type { TestContext } from "node:test";
import type { isolatedServices } from "../../tests/attachment-services";
import { replySecret, type replyFixture } from "../../tests/chat-reply-test-helpers";
import { attachmentRepository } from "../../src/lib/chat-rooms/attachments/repository";
import { inspectFile } from "../../src/lib/chat-rooms/attachments/inspect";
import { digest } from "../../src/lib/chat-rooms/attachments/storage";
import { processFile, workOnce } from "../../src/lib/chat-rooms/attachments/worker";
import { monitorSettings } from "../../src/lib/chat-rooms/attachments/config";
import { queueSql, queueParams } from "../../src/lib/chat-rooms/attachments/queue";
import type { Scanner } from "../../src/lib/chat-rooms/attachments/scanner";

export async function qualifyFiles(
  t: TestContext,
  f: Awaited<ReturnType<typeof replyFixture>>,
  store: ReturnType<typeof isolatedServices>["store"],
  scanner: Scanner,
  stalled: Scanner,
) {
  const roomId = (await f.make()).id;
  const { context } = await f.web.openShell(f.v, { roomId });
  const files = attachmentRepository(f.pool, f.v, roomId, context, replySecret);
  const record = (key: string, n: number) => t.diagnostic("group-perf " + key + "=" + n.toFixed(2));
  async function time<T>(key: string, fn: () => Promise<T>) {
    const start = performance.now();
    const result = await fn();
    record(key, performance.now() - start);
    return result;
  }
  const text = (phase: string) =>
    time(phase, () =>
      f.web.send(f.v, { roomId, context, body: "Synthetic area " + randomUUID(), clientMessageId: randomUUID() }),
    );
  await text("warmup");
  for (let i = 0; i < 5; i++) await text("baseline");
  for (const width of [128, 640, 192]) {
    const image = await sharp(randomBytes(width * width * 3), { raw: { width, height: width, channels: 3 } })
      .png()
      .toBuffer();
    record("bytes", image.length);
    const start = performance.now();
    const { id } = await time("reserve", () =>
      files.initiate({ requestId: randomUUID(), name: "Plot.png", type: "image/png", bytes: image.length }),
    );
    try {
      const signal = AbortSignal.timeout(60000);
      await files.begin(id);
      await time("put", () => store.put(id, "source", image, image.length, signal));
      await time("complete", () => files.complete(id, digest(image)));
      let queued = performance.now();
      const run = async (failing: boolean) => {
        let concurrent: ReturnType<typeof text> | undefined;
        const result = await workOnce(f.pool, async (job) => {
          assert.equal(job.id, id);
          record(failing ? "outageQueue" : "queue", performance.now() - queued);
          concurrent = text(failing ? "duringOutage" : "duringScan");
          const scan = processFile(
            job,
            store,
            failing
              ? stalled
              : {
                  ready: (s) => scanner.ready(s),
                  scan: (bytes, s) => time("av", () => scanner.scan(bytes, s)),
                },
            signal,
          );
          const [proof] = await Promise.all([scan, concurrent]);
          return proof;
        });
        assert(concurrent);
        await concurrent;
        assert.equal(result, failing ? "processing_failure" : "approved");
      };
      if (width === 192) {
        await run(true);
        assert.equal((await files.status([id]))[0].status, "queued");
        queued = performance.now();
      }
      await run(false);
      assert.equal((await time("metadata", () => files.status([id])))[0].status, "ready");
      record(width === 192 ? "recoveredReady" : "ready", performance.now() - start);
      await time("monitor", () => f.pool.query(queueSql, queueParams(monitorSettings())));
      await time("inspect", () => inspectFile(image, "png"));
    } finally {
      for (const part of ["source", "download", "thumb", "preview"] as const)
        await store.remove(id, part, AbortSignal.timeout(10000));
    }
  }
  for (let i = 0; i < 5; i++) await text("afterRecovery");
}
