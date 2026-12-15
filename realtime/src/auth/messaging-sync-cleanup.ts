import type { Logger } from "../logger";
import type { AuthenticationStore } from "./store";

// Use the existing process and pool. Each pass has a finite budget and yields
// between batches so authentication and shutdown can make progress.
export function createMessagingSyncCleanup(store: AuthenticationStore, options: { logger: Logger; intervalMs?: number; batchSize?: number; maximumBatches?: number }) {
  const intervalMs = options.intervalMs ?? 15_000;
  const batchSize = options.batchSize ?? 1_000;
  const maximumBatches = options.maximumBatches ?? 8;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000 || !Number.isSafeInteger(maximumBatches) || maximumBatches < 1 || maximumBatches > 8) throw new Error("Invalid messaging recovery cleanup configuration.");
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  const pass = async () => {
    const start = performance.now();
    let deleted = 0;
    let batches = 0;
    try {
      for (; !stopped && batches < maximumBatches; ) {
        const count = await store.cleanupMessagingSyncChanges!(batchSize);
        batches++;
        if (!Number.isSafeInteger(count) || count < 0 || count > batchSize) throw new Error("Invalid cleanup result.");
        deleted += count;
        // A short batch can mean the SQL20-head fairness bound was reached,
        // rather than an empty journal. Continue within this pass's budget.
        if (count === 0) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (deleted) options.logger.info("messaging_sync_cleanup_completed", { deleted, batches, durationMs: Math.round(performance.now() - start), budgetExhausted: batches === maximumBatches });
    } catch { options.logger.warn("messaging_sync_cleanup_failed", { deleted, batches }); }
  };
  const schedule = () => {
    if (stopped || !store.cleanupMessagingSyncChanges) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = pass().finally(() => { running = undefined; schedule(); });
    }, intervalMs);
  };
  return {
    start() { if (!started && !stopped) { started = true; schedule(); } },
    async stop() { stopped = true; clearTimeout(timer); timer = undefined; await running; },
  };
}
