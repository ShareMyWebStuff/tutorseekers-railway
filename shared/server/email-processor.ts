import { createHmac } from "node:crypto";
import { performance } from "node:perf_hooks";
import { DEFAULT_EMAIL_POLICY, type EmailNotificationPolicy } from "./email-config";
import type { EmailJob, EmailOutboxStore, EmailOutcome, EmailAuthorization } from "./email-outbox";
import type { EmailProvider, EmailProviderLogger, EmailRequest } from "./email-provider";
import { renderMessageNotificationEmail } from "./email-template";

export type EmailCounters = { claimed: number; accepted: number; captured: number; suppressed: number; cancelled: number; readCancelled: number; deferred: number; frequencyDeferred: number; retried: number; failed: number; databaseFailures: number; maxConcurrent: number; consolidatedMessages: number };
const counters = (): EmailCounters => ({ claimed: 0, accepted: 0, captured: 0, suppressed: 0, cancelled: 0, readCancelled: 0, deferred: 0, frequencyDeferred: 0, retried: 0, failed: 0, databaseFailures: 0, maxConcurrent: 0, consolidatedMessages: 0 });
export function emailAddressFingerprint(email: string, secret: string): string {
  return createHmac("sha256", Buffer.from(secret, "base64url")).update("tutorseekers-email-address-v1\0").update(email.trim().toLowerCase()).digest("hex");
}
export function emailRequestFingerprint(request: Omit<EmailRequest, "idempotencyKey">, secret: string): string {
  return createHmac("sha256", Buffer.from(secret, "base64url")).update("tutorseekers-email-request-v1\0").update(JSON.stringify(request)).digest("hex");
}
export function emailRetryAt(attempt: number, now: number, retryAfter?: string, random: () => number = Math.random): number {
  const delays = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];
  const base = delays[Math.min(delays.length - 1, Math.max(0, attempt - 1))];
  const jitter = Math.floor(base * 0.1 * Math.min(1, Math.max(0, random())));
  let provider = now;
  if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) provider = now + Math.min(86_400, Number(retryAfter)) * 1000;
  else if (retryAfter) { const date = Date.parse(retryAfter); if (Number.isFinite(date)) provider = date; }
  return Math.max(now + base + jitter, provider);
}
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new DOMException("Email processing stopped.", "AbortError");
  let aborted!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => { aborted = () => reject(new DOMException("Email processing stopped.", "AbortError")); signal.addEventListener("abort", aborted, { once: true }); });
  try { return await Promise.race([promise, stopped]); }
  finally { signal.removeEventListener("abort", aborted); }
}
function validAddress(value: string) { return value.length <= 254 && !/[\p{C}\s<>]/u.test(value) && /^[^@]+@[^@]+\.[^@]+$/.test(value); }

export function createEmailProcessor(options: Readonly<{
  store: EmailOutboxStore; provider: EmailProvider; from: string; baseUrl: string; addressHashKey: string;
  policy?: EmailNotificationPolicy; now?: () => number; random?: () => number; logger?: EmailProviderLogger;
}>) {
  const policy = options.policy ?? DEFAULT_EMAIL_POLICY, now = options.now ?? Date.now;
  if (![policy.batchSize, policy.concurrency, policy.maxAttempts, policy.intentLimit].every((value) => Number.isSafeInteger(value) && value > 0) || policy.batchSize > 100 || policy.concurrency > 4 || policy.intentLimit > 500 || policy.maxAttempts > 10 || policy.requestTimeoutMs <= 0 || policy.requestTimeoutMs >= policy.leaseMs || policy.maxAgeMs <= 0 || policy.maxAgeMs > 23 * 3_600_000 || policy.sweepMs <= 0) throw new Error("Invalid email processor bounds.");
  if (!/^[A-Za-z0-9_-]{43}$/.test(options.addressHashKey) || Buffer.from(options.addressHashKey, "base64url").length !== 32) throw new Error("Invalid email fingerprint configuration.");
  const template = renderMessageNotificationEmail(options.baseUrl), totals = counters();
  const active = new Set<AbortController>();
  let stopping = false, started = false, ready = false, timer: ReturnType<typeof setTimeout> | undefined;
  let cycle: Promise<EmailCounters & { durationMs: number }> | undefined, cycleController: AbortController | undefined;
  let pauseUntil = 0, maintenanceAt = 0, queueDepth = 0, oldestPendingAgeSeconds = 0;
  const record = (count: EmailCounters, key: keyof EmailCounters, amount = 1) => { count[key] += amount; totals[key] += amount; };
  const log = (event: string, fields: Readonly<Record<string, unknown>>) => { try { options.logger?.info(event, fields); } catch { /* Aggregate logging cannot change delivery ownership. */ } };

  async function dispatch(initial: EmailJob, count: EmailCounters, parent: AbortSignal) {
    const controller = new AbortController(), signal = controller.signal; active.add(controller);
    const abort = () => controller.abort(); parent.addEventListener("abort", abort, { once: true }); if (parent.aborted) controller.abort();
    const deadline = setTimeout(abort, policy.requestTimeoutMs); deadline.unref?.();
    count.maxConcurrent = Math.max(count.maxConcurrent, active.size); totals.maxConcurrent = Math.max(totals.maxConcurrent, active.size);
    let job = initial;
    const finish = async (outcome: EmailOutcome, key: keyof EmailCounters) => {
      if (stopping) return false;
      const changed = await abortable(options.store.finish(job, outcome, now(), policy), parent);
      if (changed) record(count, key); return changed;
    };
    const authorityResult = async (result: EmailAuthorization, definiteRejection = false) => {
      if (result.kind === "stale") return;
      if (result.kind === "deferred") {
        await finish({ status: "pending", category: result.reason, retryAt: result.retryAt, definiteRejection }, "deferred");
        if (result.reason === "frequency") record(count, "frequencyDeferred");
      } else if (result.kind === "suppressed") {
        await finish({ status: "suppressed", category: result.reason, definiteRejection }, "suppressed");
        if (result.reason === "read") record(count, "readCancelled");
      }
    };
    const retry = async (category: "temporary" | "rate_limit" | "configuration", retryAfter?: string, definiteRejection = false) => {
      if (category === "configuration") pauseUntil = Math.max(pauseUntil, now() + 60_000);
      const retryAt = Math.max(emailRetryAt(job.attemptCount, now(), retryAfter, options.random), pauseUntil);
      if (job.attemptCount >= policy.maxAttempts || job.expiresAt && retryAt >= job.expiresAt.getTime()) await finish({ status: "failed", category, definiteRejection }, "failed");
      else await finish({ status: "pending", category, retryAt, definiteRejection }, "retried");
    };
    try {
      const authorisation = await abortable(options.store.authorize(job, now(), policy), signal);
      if (authorisation.kind !== "ready") { await authorityResult(authorisation); return; }
      const email = authorisation.email.trim();
      if (!validAddress(email)) { await finish({ status: "failed", category: "recipient" }, "failed"); return; }
      const addressFingerprint = emailAddressFingerprint(email, options.addressHashKey);
      const payload = { to: email, from: options.from, subject: template.subject, html: template.html, text: template.text };
      const requestFingerprint = emailRequestFingerprint(payload, options.addressHashKey);
      const prepared = await abortable(options.store.prepare(job, { addressFingerprint, requestFingerprint }, now(), policy), signal);
      if (!prepared) { record(count, "suppressed"); return; }
      job = prepared;
      if (stopping || signal.aborted) return;
      let latestAuthority: EmailAuthorization = authorisation;
      const finalAuthority = (): EmailAuthorization => latestAuthority;
      const result = await abortable(options.provider.send({ ...payload, idempotencyKey: `ts-rt-013/${job.id}` }, signal, async () => {
        if (stopping || signal.aborted) return false;
        latestAuthority = await abortable(options.store.authorize(job, now(), policy), signal);
        return latestAuthority.kind === "ready" && emailAddressFingerprint(latestAuthority.email, options.addressHashKey) === addressFingerprint && !stopping && !signal.aborted && (!job.expiresAt || job.expiresAt.getTime() > now());
      }), signal);
      if (stopping) return;
      if (result.kind === "accepted") {
        if (await finish({ status: "sent", providerMessageId: result.providerMessageId }, "accepted")) record(count, "consolidatedMessages", authorisation.count);
      } else if (result.kind === "captured") await finish({ status: "captured" }, "captured");
      else if (result.kind === "cancelled") {
        const current = finalAuthority();
        if (current.kind === "ready" || current.kind === "stale") await finish({ status: "cancelled", category: current.kind === "ready" ? "address_changed" : "cancelled", definiteRejection: true }, "cancelled");
        else await authorityResult(current, true);
      } else if (result.kind === "failed") await finish({ status: "failed", category: result.category, definiteRejection: true }, "failed");
      else await retry(result.category, result.retryAfter, result.category !== "temporary");
    } catch {
      if (!stopping && !parent.aborted) {
        try { await retry("temporary"); } catch { ready = false; record(count, "databaseFailures"); }
      }
    } finally {
      clearTimeout(deadline); parent.removeEventListener("abort", abort); active.delete(controller);
    }
  }
  function schedule() {
    if (!started || stopping || timer) return;
    timer = setTimeout(() => { timer = undefined; void runOnce().finally(schedule); }, policy.sweepMs); timer.unref?.();
  }
  function runOnce(): Promise<EmailCounters & { durationMs: number }> {
    if (cycle) return cycle;
    const count = counters(), began = performance.now(), controller = new AbortController(); cycleController = controller;
    cycle = (async () => {
      try {
        if (stopping || now() < pauseUntil) return { ...count, durationMs: performance.now() - began };
        if (now() >= maintenanceAt) {
          await abortable(options.store.maintain(now(), policy), controller.signal); maintenanceAt = now() + 30_000;
          const stats = await abortable(options.store.statistics(now()), controller.signal); queueDepth = stats.pending; oldestPendingAgeSeconds = stats.oldestAgeSeconds;
          log("email_queue_snapshot", { queueDepth, queueDepthCapped: stats.pendingCapped, oldestPendingAgeSeconds, uncertainAcceptances: stats.uncertain, uncertainCountCapped: stats.uncertainCapped, cancelledRead: stats.cancelledRead, cancelledPreference: stats.cancelledPreference, countsCap: stats.countsCap });
        }
        let remaining = policy.batchSize;
        while (!stopping && now() >= pauseUntil && remaining > 0) {
          const jobs = await abortable(options.store.claim(now(), { ...policy, batchSize: Math.min(policy.concurrency, remaining) }), controller.signal);
          if (!jobs.length) break;
          record(count, "claimed", jobs.length); remaining -= jobs.length;
          await Promise.all(jobs.map((job) => dispatch(job, count, controller.signal)));
        }
        ready = count.databaseFailures === 0;
      } catch { if (!stopping) { ready = false; record(count, "databaseFailures"); } }
      const result = { ...count, durationMs: performance.now() - began };
      if (count.claimed || count.databaseFailures) log("email_processing_cycle", { ...result });
      return result;
    })().finally(() => { cycle = undefined; if (cycleController === controller) cycleController = undefined; });
    return cycle;
  }
  return Object.freeze({
    runOnce,
    start() { if (started || stopping) return; started = true; void runOnce().finally(schedule); },
    wake() { if (started && !stopping && !cycle) { if (timer) clearTimeout(timer); timer = undefined; void runOnce().finally(schedule); } },
    async stop() { stopping = true; started = false; if (timer) clearTimeout(timer); timer = undefined; cycleController?.abort(); for (const controller of active) controller.abort(); await cycle; },
    get diagnostics() { return Object.freeze({ ...totals, ready: ready && !stopping && now() >= pauseUntil, running: !!cycle, stopped: stopping, inFlight: active.size, scheduled: !!timer, pauseUntil, queueDepth, oldestPendingAgeSeconds }); },
  });
}
