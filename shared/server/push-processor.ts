import { performance } from "node:perf_hooks";
import type { PushCredentialCodec } from "./push-subscription-security";
import type { PushOutboxStore, PushJob, PushOutcome } from "./push-outbox";
import { DEFAULT_PUSH_POLICY, type PushPolicy } from "./push-config";
import type { PushTransport } from "./push-transport";

export type PushCounters = { claimed: number; accepted: number; suppressed: number; expired: number; retried: number; failed: number; invalidSubscriptions: number; databaseFailures: number; maxConcurrent: number; rateLimited: number; temporaryErrors: number; configurationErrors: number; permanentErrors: number };
type PushLogger = Readonly<{ info(event: string, fields?: Readonly<Record<string, unknown>>): void; warn(event: string, fields?: Readonly<Record<string, unknown>>): void }>;
const counters = (): PushCounters => ({ claimed: 0, accepted: 0, suppressed: 0, expired: 0, retried: 0, failed: 0, invalidSubscriptions: 0, databaseFailures: 0, maxConcurrent: 0, rateLimited: 0, temporaryErrors: 0, configurationErrors: 0, permanentErrors: 0 });
export function pushRetryAt(attempt: number, now: number, retryAfter: string | undefined, random = Math.random): number {
  const base = Math.min(300_000, 2_000 * 2 ** Math.max(0, Math.min(4, attempt - 1)));
  const delay = base + Math.floor(base * 0.25 * Math.max(0, Math.min(1, random())));
  let provider = now;
  if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) provider = now + Math.min(Number(retryAfter), 86_400) * 1000;
  else if (retryAfter) { const parsed = Date.parse(retryAfter); if (Number.isFinite(parsed)) provider = parsed; }
  return Math.max(now + delay, provider);
}
export function createPushProcessor(options: Readonly<{
  store: PushOutboxStore; transport: PushTransport; codec: PushCredentialCodec; policy?: PushPolicy;
  logger?: PushLogger; now?: () => number; random?: () => number;
}>) {
  const policy = options.policy ?? DEFAULT_PUSH_POLICY, now = options.now ?? Date.now;
  if (![policy.concurrency, policy.batchSize].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 100) || policy.concurrency > 8 || policy.requestTimeoutMs >= policy.leaseMs || policy.maxAttempts > 5) throw new Error("Invalid push processor bounds.");
  const totals = counters(), active = new Set<AbortController>();
  let stopping = false, started = false, timer: ReturnType<typeof setTimeout> | undefined;
  let cycle: Promise<PushCounters & { durationMs: number }> | undefined, pauseUntil = 0, maintenanceAt = 0;
  let queueDepth = 0, oldestPendingAgeSeconds = 0, recentMailboxes = 0, cleanupDurationMs = 0, ready = false;
  const record = (cycleCounters: PushCounters, key: keyof PushCounters) => { cycleCounters[key]++; totals[key]++; };
  async function dispatch(job: PushJob, count: PushCounters): Promise<void | boolean> {
    const controller = new AbortController(); active.add(controller);
    count.maxConcurrent = Math.max(count.maxConcurrent, active.size); totals.maxConcurrent = Math.max(totals.maxConcurrent, active.size);
    const deadline = setTimeout(() => controller.abort(), policy.requestTimeoutMs); deadline.unref?.();
    const complete = async (outcome: PushOutcome, key: keyof PushCounters) => {
      if (stopping) return false;
      const owned = await options.store.finish(job, outcome, now(), policy);
      if (owned) record(count, key); return owned;
    };
    const retry = async (category: "temporary" | "rate_limit" | "configuration", retryAfter?: string) => {
      record(count, category === "rate_limit" ? "rateLimited" : category === "configuration" ? "configurationErrors" : "temporaryErrors");
      let retryAt = pushRetryAt(job.attemptCount, now(), retryAfter, options.random);
      if (category === "configuration") { pauseUntil = Math.max(pauseUntil, now() + 60_000); retryAt = Math.max(retryAt, pauseUntil); }
      if (retryAt >= job.expiresAt.getTime()) await complete({ status: "expired", category: "expired" }, "expired");
      else if (job.attemptCount >= policy.maxAttempts) await complete({ status: "failed", category }, "failed");
      else await complete({ status: "pending", category, retryAt }, "retried");
    };
    try {
      if (job.expiresAt.getTime() - now() < 1000) return await complete({ status: "expired", category: "expired" }, "expired");
      const permission = await options.store.authorize(job, now(), policy);
      if (!permission) return await complete({ status: "suppressed", category: "permission" }, "suppressed");
      let subscription;
      try { subscription = options.codec.decrypt(permission.credentialsCiphertext); }
      catch { return await retry("configuration"); }
      if (stopping || controller.signal.aborted) return;
      let response;
      try {
        response = await options.transport.send(subscription, { version: 1, type: "message", notificationId: job.notificationId, subscriptionGeneration: job.subscriptionGeneration, plural: permission.plural },
          Math.max(1, Math.min(3600, Math.floor((job.expiresAt.getTime() - now()) / 1000))), controller.signal,
          async () => {
            if (stopping || controller.signal.aborted) return false;
            const fresh = await options.store.authorize(job, now(), policy);
            return !!fresh && !stopping && !controller.signal.aborted && job.expiresAt.getTime() - now() >= 1000;
          });
      } catch { if (!stopping) await retry("temporary"); return; }
      if (response.statusCode === 0) await complete({ status: "suppressed", category: "permission" }, "suppressed");
      else if (response.statusCode >= 200 && response.statusCode < 300) await complete({ status: "completed" }, "accepted");
      else if (response.statusCode === 404 || response.statusCode === 410) {
        if (await complete({ status: "failed", category: "subscription", revokeSubscription: true }, "failed")) record(count, "invalidSubscriptions");
      } else if (response.statusCode === 401 || response.statusCode === 403) await retry("configuration");
      else if (response.statusCode === 429) await retry("rate_limit", response.retryAfter);
      else if (response.statusCode >= 500) await retry("temporary", response.retryAfter);
      else { record(count, "permanentErrors"); await complete({ status: "failed", category: "permanent" }, "failed"); }
    } catch { ready = false; record(count, "databaseFailures"); }
    finally { clearTimeout(deadline); active.delete(controller); }
  }
  function schedule() {
    if (!started || stopping || timer) return;
    timer = setTimeout(() => { timer = undefined; void runOnce().finally(schedule); }, policy.sweepMs); timer.unref?.();
  }
  function runOnce(): Promise<PushCounters & { durationMs: number }> {
    if (cycle) return cycle;
    const count = counters(), began = performance.now();
    cycle = (async () => {
      try {
        if (stopping || now() < pauseUntil) return { ...count, durationMs: performance.now() - began };
        if (now() >= maintenanceAt) {
          const cleanupStarted = performance.now(); await options.store.maintain(now(), policy); cleanupDurationMs = performance.now() - cleanupStarted; maintenanceAt = now() + 30_000;
          if (stopping) return { ...count, durationMs: performance.now() - began };
          const stats = await options.store.statistics(now()); queueDepth = stats.pending; oldestPendingAgeSeconds = stats.oldestAgeSeconds; recentMailboxes = stats.recentMailboxes;
          options.logger?.info("push_queue_snapshot", { queueDepth, oldestPendingAgeSeconds, recentMailboxes, cleanupDurationMs: Math.round(cleanupDurationMs) });
        }
        let remaining = policy.batchSize;
        while (!stopping && now() >= pauseUntil && remaining > 0) {
          const jobs = await options.store.claim(now(), { ...policy, batchSize: Math.min(policy.concurrency, remaining) });
          if (!jobs.length) break;
          count.claimed += jobs.length; totals.claimed += jobs.length; remaining -= jobs.length;
          await Promise.all(jobs.map((job) => dispatch(job, count)));
        }
        ready = count.databaseFailures === 0;
        if (count.claimed) options.logger?.info("push_processing_cycle", { ...count, durationMs: Math.round(performance.now() - began), queueDepth, oldestPendingAgeSeconds });
      } catch { ready = false; record(count, "databaseFailures"); options.logger?.warn("push_processing_unavailable", { category: "database" }); }
      return { ...count, durationMs: performance.now() - began };
    })().finally(() => { cycle = undefined; });
    return cycle;
  }
  return Object.freeze({
    runOnce,
    start() { if (started || stopping) return; started = true; void runOnce().finally(schedule); },
    wake() { if (started && !stopping && !cycle) { if (timer) clearTimeout(timer); timer = undefined; void runOnce().finally(schedule); } },
    async stop() { stopping = true; started = false; if (timer) clearTimeout(timer); timer = undefined; for (const controller of active) controller.abort(); await cycle; },
      get diagnostics() { return Object.freeze({ ...totals, ready: ready && now() >= pauseUntil && !stopping, running: !!cycle, inFlight: active.size, scheduled: !!timer, stopped: stopping, pauseUntil, queueDepth, oldestPendingAgeSeconds, recentMailboxes, cleanupDurationMs }); },
  });
}
