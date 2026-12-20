import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { chatActorFor, chatFixture, seedChatMember } from "../tests/chat-test-helpers";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { createRoomUnreadRepository } from "../src/lib/chat-rooms/unread-repository";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";
import { runUnreadReconciliationNative } from "./chat-room-unread-reconciliation";

/** Runs the unchanged R22 workload/one-second assertions, either alone or with
 * a disclosed, bounded second application workload. No production database or
 * browser is used, and the concurrent load is not a claim about C's old cause. */
export async function qualifyUnreadReconciliation(mode: "isolated" | "concurrent", output: string) {
  await ensureChatBenchmarkOutput(output);
  const report: Record<string, unknown> = { mode, status: "FAIL", startedAt: new Date().toISOString(), normalDelayTargetMs: 1_000 };
  const failures: { stage: string; type: string; message: string }[] = [];
  const retainFailure = (stage: string, error: unknown) => failures.push({ stage, type: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error && error.name === "AssertionError" ? error.message.slice(0, 500) : "Controlled qualification stage failed." });
  const load = { requests: 0, failures: 0, active: 0, maximumActive: 0, maximumReadMs: 0, durationMs: 0, workerStopped: mode === "isolated", schemaCleaned: mode === "isolated" };
  let concurrent: Awaited<ReturnType<typeof chatFixture>> | undefined, worker: Worker | undefined;
  let workerCompletion: Promise<void> | undefined, input: Promise<void> | undefined, stopped = false, loadBegan: number | undefined;
  try {
    if (mode === "concurrent") {
      concurrent = await chatFixture(undefined, { maxConnections: 4 });
      const owner = await seedChatMember(concurrent.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const actor = await chatActorFor(owner), rooms = createChatRoomRepository(concurrent.pool);
      const room = await rooms.createTutorRoom(actor, { name: "Fictional concurrent R22 read workload", visibility: "public", status: "active" });
      const unread = createRoomUnreadRepository(concurrent.pool, { secret: "isolated-015d-concurrent-read-secret-32" });
      await concurrent.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body)
        SELECT $1,$2,0,'A synthetic concurrent workload contribution.' FROM generate_series(1,1000)`, [room.id, owner.identityId]);
      // Separate worker consumes at most approximately 25% of one logical CPU.
      // The main event loop is never deliberately blocked to force a failure.
      worker = new Worker(`const {parentPort}=require('node:worker_threads');let stopped=false;
        parentPort.once('message',()=>{stopped=true});function turn(){if(stopped){parentPort.close();return}
        const end=performance.now()+12.5;while(performance.now()<end){};setTimeout(turn,37.5)}turn()`, { eval: true });
      workerCompletion = new Promise<void>((done, fail) => { worker!.once("exit", code => code === 0 ? done() : fail(new Error("Controlled worker exited abnormally."))); worker!.once("error", fail); });
      void workerCompletion.catch(() => undefined);
      const began = loadBegan = performance.now();
      input = (async () => {
        while (!stopped) {
          const at = performance.now(); load.active += 2; load.maximumActive = Math.max(load.maximumActive, load.active);
          try {
            const results = await Promise.allSettled([rooms.getRoom(actor, { roomId: room.id }), unread.summary(actor)]);
            assert(results.every(result => result.status === "fulfilled"), "The controlled concurrent application reads failed."); load.requests += 2;
          }
          catch { load.failures++; throw new Error("The controlled concurrent application reads failed."); }
          finally { load.active -= 2; load.maximumReadMs = Math.max(load.maximumReadMs, performance.now() - at); }
          await new Promise<void>(done => setTimeout(done, Math.max(0, 100 - (performance.now() - at))));
        }
        load.durationMs = performance.now() - began;
      })();
      // Observe immediately; a rejected background request must not become an
      // unhandled rejection while primary qualification still owns resources.
      void input.catch(() => undefined);
      report.concurrentLoad = { targetReadRequestsPerSecond: 20, syntheticMessages: 1000, workerDutyCycle: .25, logicalWorkerCpus: 1 };
      worker.once("exit", code => { load.workerStopped = code === 0; });
    }
    report.primary = await runUnreadReconciliationNative({ onDiagnostic(diagnostic) { report.primaryDiagnostic = diagnostic; } });
  } catch (error) {
    retainFailure("primary", error);
  } finally {
    stopped = true;
    try { if (input) await input; } catch (error) { retainFailure("concurrent-input", error); }
    if (loadBegan !== undefined) load.durationMs = performance.now() - loadBegan;
    try { if (worker) { worker.postMessage("stop"); await workerCompletion; } } catch (error) { retainFailure("worker-shutdown", error); }
    try { if (concurrent) { await concurrent.close(); load.schemaCleaned = true; } } catch (error) { retainFailure("database-cleanup", error); }
    try { assert.equal(load.failures, 0); assert.equal(load.active, 0); assert(load.workerStopped && load.schemaCleaned); }
    catch (error) { retainFailure("cleanup-verification", error); }
    report.load = load; report.failures = failures; report.status = failures.length ? "FAIL" : "PASS"; report.endedAt = new Date().toISOString();
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  assert.equal(failures.length, 0, "R22 qualification failed; retained diagnostics include every failed stage.");
  console.log(JSON.stringify(report));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) {
  const args = process.argv.slice(2);
  assert(args.length === 4 && args[0] === "--mode" && ["isolated", "concurrent"].includes(args[1]) && args[2] === "--output");
  void qualifyUnreadReconciliation(args[1] as "isolated" | "concurrent", chatBenchmarkOutputPath(args[3])).catch(() => { console.error("R22 qualification failed; retained diagnostics contain the measured outcome."); process.exitCode = 1; });
}
