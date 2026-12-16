import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DEFAULT_EMAIL_POLICY } from "../shared/server/email-config.js";
import { createEmailProcessor } from "../shared/server/email-processor.js";
import type { EmailJob, EmailOutboxStore, EmailOutcome } from "../shared/server/email-outbox.js";
import type { EmailProvider } from "../shared/server/email-provider.js";

const job = (): EmailJob => ({ id: randomUUID(), recipientUserId: randomUUID(), preferenceGeneration: "1", attemptCount: 0, leaseToken: randomUUID(), expiresAt: null });
function store(overrides: Partial<EmailOutboxStore> = {}): EmailOutboxStore {
  return {
    async claim() { return []; }, async authorize() { return { kind: "ready", email: "fictional@example.test", count: 1 }; },
    async prepare(value) { return { ...value, attemptCount: value.attemptCount + 1, expiresAt: new Date(Date.now() + 3_600_000) }; },
    async finish() { return true; }, async maintain() {},
    async statistics() { return { pending: 0, pendingCapped: false, oldestAgeSeconds: 0, uncertain: 0, uncertainCapped: false, cancelledRead: 0, cancelledPreference: 0, countsCap: 10000 }; },
    async recordWebhook() { return { duplicate: false, matched: false }; }, ...overrides,
  };
}
function worker(database: EmailOutboxStore, provider: EmailProvider) {
  return createEmailProcessor({ store: database, provider, from: "TutorSeekers <notifications@example.test>", baseUrl: "http://localhost:3000", addressHashKey: randomBytes(32).toString("base64url"),
    policy: { ...DEFAULT_EMAIL_POLICY, concurrency: 2, batchSize: 2, requestTimeoutMs: 30, leaseMs: 200, sweepMs: 10 }, random: () => 0 });
}
async function bounded<T>(promise: Promise<T>, timeout = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Email lifecycle exceeded its bound.")), timeout); })]); }
  finally { clearTimeout(timer); }
}
test("shutdown releases a hung claim without starting a provider or allowing wake to revive the processor", async () => {
  let entered!: () => void, sends = 0;
  const claimed = new Promise<void>((resolve) => { entered = resolve; });
  const database = store({ claim() { entered(); return new Promise<readonly EmailJob[]>(() => undefined); } });
  const value = worker(database, { async send() { sends++; return { kind: "captured" }; } });
  value.start(); await bounded(claimed);
  const current = value.runOnce(); assert.equal(value.runOnce(), current);
  value.wake(); await bounded(value.stop()); await bounded(current);
  value.wake(); value.start(); assert.equal(sends, 0); assert.equal(value.diagnostics.stopped, true); assert.equal(value.diagnostics.scheduled, false);
});
test("one hung recipient cannot prevent another from submitting and all attempts stay within the physical concurrency bound", async () => {
  const first = job(), second = job(), outcomes: { id: string; outcome: EmailOutcome }[] = [];
  let claims = 0, secondSubmitted = false;
  const database = store({ async claim() { return claims++ === 0 ? [first, second] : []; }, async finish(value, outcome) { outcomes.push({ id: value.id, outcome }); return true; } });
  const value = worker(database, { async send(request, signal, beforeSend) {
    assert(await beforeSend());
    if (request.idempotencyKey.endsWith(first.id)) return new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Controlled recipient timeout.")), { once: true }));
    secondSubmitted = true; return { kind: "accepted", providerMessageId: randomUUID() };
  } });
  try {
    const result = await bounded(value.runOnce());
    assert(secondSubmitted); assert.equal(result.accepted, 1); assert.equal(result.retried, 1); assert.equal(result.maxConcurrent, 2);
    assert.equal(outcomes.find((entry) => entry.id === second.id)?.outcome.status, "sent");
    assert.equal(outcomes.find((entry) => entry.id === first.id)?.outcome.status, "pending");
  } finally { await bounded(value.stop()); }
});
test("shutdown aborts an in-flight provider and prevents a delayed accepted result from completing old work", async () => {
  const pending = job(); let resolveProvider!: (value: { kind: "accepted"; providerMessageId: string }) => void, entered!: () => void, finished = 0;
  const started = new Promise<void>((resolve) => { entered = resolve; }); let claimed = false, observed: AbortSignal | undefined;
  const database = store({ async claim() { if (claimed) return []; claimed = true; return [pending]; }, async finish() { finished++; return true; } });
  const value = worker(database, { async send(_request, signal, beforeSend) { assert(await beforeSend()); observed = signal; entered(); return new Promise((resolve) => { resolveProvider = resolve; }); } });
  const cycle = value.runOnce(); await bounded(started); await bounded(value.stop());
  assert(observed?.aborted); resolveProvider({ kind: "accepted", providerMessageId: randomUUID() }); await bounded(cycle); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished, 0); assert.equal(value.diagnostics.inFlight, 0); assert.equal(value.diagnostics.scheduled, false);
});
