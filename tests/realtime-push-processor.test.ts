import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { generateVAPIDKeys } from "web-push";
import { DEFAULT_PUSH_POLICY, loadPushProcessorConfig, validatePushSigningConfig } from "../shared/server/push-config.js";
import { createPushProcessor, pushRetryAt } from "../shared/server/push-processor.js";
import { createPushCredentialCodec } from "../shared/server/push-subscription-security.js";
import type { PushJob, PushOutcome, PushOutboxStore } from "../shared/server/push-outbox.js";
import { createWebPushTransport } from "../shared/server/push-transport.js";
import { createControlledPushProvider } from "./push-test-provider.js";

const signing = { ...generateVAPIDKeys(), subject: "mailto:push-tests@example.test" };
function fixture(count = 1) {
  let clock = Date.now(), claims = 0, allowed = true;
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), provider = createControlledPushProvider(signing.publicKey, signing.subject);
  const subscription = provider.createReceiver(), ciphertext = codec.encrypt(subscription);
  const jobs: PushJob[] = Array.from({ length: count }, () => ({ id: randomUUID(), notificationId: randomUUID(), subscriptionId: randomUUID(), subscriptionGeneration: randomUUID(), recipientUserId: randomUUID(), conversationId: randomUUID(), firstSequence: "1", claimedThrough: "2", attemptCount: 1, leaseToken: randomUUID(), expiresAt: new Date(clock + 3_600_000) }));
  const finishes: { job: PushJob; outcome: PushOutcome }[] = [];
  let claimOverride: ((now: number) => void) | undefined, authorizeCalls = 0, finishOwned = true;
  let authorizeOverride: (() => { credentialsCiphertext: string; plural: boolean } | null) | undefined;
  const store: PushOutboxStore = {
    async claim(now, policy) { claims++; claimOverride?.(now); return jobs.splice(0, policy?.batchSize ?? 20); },
    async authorize() { authorizeCalls++; return authorizeOverride ? authorizeOverride() : allowed ? { credentialsCiphertext: ciphertext, plural: true } : null; },
    async finish(job, outcome) { finishes.push({ job, outcome }); return finishOwned; }, async maintain() {},
    async statistics() { return { pending: jobs.length, oldestAgeSeconds: 0, recentMailboxes: jobs.length }; },
  };
  const transport = createWebPushTransport(signing, { sender: provider.send });
  const processor = createPushProcessor({ store, transport, codec, now: () => clock, random: () => 0 });
  return { codec, provider, jobs, finishes, store, transport, processor, setAllowed: (value: boolean) => { allowed = value; },
    get clock() { return clock; }, advance: (ms: number) => { clock += ms; }, get claims() { return claims; }, get authorizeCalls() { return authorizeCalls; },
    setFinishOwned: (value: boolean) => { finishOwned = value; }, onClaim: (value: (now: number) => void) => { claimOverride = value; }, setAuthorize: (value: typeof authorizeOverride) => { authorizeOverride = value; } };
}
test("push is disabled safely without optional configuration and refuses mismatched VAPID keys", () => {
  assert.deepEqual(loadPushProcessorConfig({}), { enabled: false, reason: "disabled" });
  assert.deepEqual(loadPushProcessorConfig({ WEB_PUSH_ENABLED: "true" }), { enabled: false, reason: "configuration" });
  assert.throws(() => validatePushSigningConfig({ ...signing, privateKey: generateVAPIDKeys().privateKey }));
  const config = loadPushProcessorConfig({ WEB_PUSH_ENABLED: "true", NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY: signing.publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: signing.privateKey, WEB_PUSH_VAPID_SUBJECT: signing.subject, WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY: randomBytes(32).toString("base64url"), DATABASE_URL: "postgresql://fixture@127.0.0.1/disposable" });
  assert(config.enabled); assert.equal(config.policy.concurrency, 4); assert.equal(config.policy.maxAttempts, 5);
});
test("push retries respect seconds/date Retry-After, exponential backoff and bounded jitter", () => {
  const now = Date.now(); assert.equal(pushRetryAt(1, now, "10", () => 0), now + 10_000);
  assert.equal(pushRetryAt(2, now, undefined, () => 0), now + 4000);
  assert.equal(pushRetryAt(5, now, undefined, () => 1), now + 40_000);
  const date = new Date(Math.ceil(now / 1000) * 1000 + 60_000).toUTCString(); assert.equal(pushRetryAt(1, now, date), Date.parse(date));
  assert(pushRetryAt(1, now, "invalid", () => 0) >= now + 2000);
});
test("provider acceptance uses real encryption/VAPID, fresh authority and no message/read mutation API", async () => {
  const f = fixture(); const result = await f.processor.runOnce();
  assert.equal(result.accepted, 1); assert.equal(f.authorizeCalls, 2); assert.equal(f.finishes[0].outcome.status, "completed");
  assert.equal(f.provider.diagnostics().encryptedVerified, 1); assert.equal(f.provider.diagnostics().vapidVerified, 1);
  assert.deepEqual(Object.keys(f.provider.deliveries()[0].payload).sort(), ["notificationId", "plural", "subscriptionGeneration", "type", "version"]);
  await f.processor.stop(); f.provider.close();
});
test("changed permission immediately before the encrypted provider call suppresses it", async () => {
  const f = fixture(); let calls = 0; f.setAuthorize(() => ++calls === 1 ? { credentialsCiphertext: f.codec.encrypt(f.provider.createReceiver()), plural: false } : null);
  const result = await f.processor.runOnce(); assert.equal(result.suppressed, 1); assert.equal(f.provider.diagnostics().requests, 0);
  await f.processor.stop(); f.provider.close();
});
for (const statusCode of [404, 410]) test(`definitive ${statusCode} revokes only the owned subscription`, async () => {
  const f = fixture(); f.provider.queue({ statusCode }); const result = await f.processor.runOnce();
  assert.equal(result.invalidSubscriptions, 1); assert.equal(f.finishes[0].outcome.revokeSubscription, true); assert.equal(f.finishes[0].outcome.status, "failed");
  await f.processor.stop(); f.provider.close();
});
for (const statusCode of [429, 500, 503]) test(`temporary ${statusCode} is finitely rescheduled without revoking the device`, async () => {
  const f = fixture(); f.provider.queue({ statusCode, retryAfter: "12" }); const result = await f.processor.runOnce();
  assert.equal(result.retried, 1); assert.equal(f.finishes[0].outcome.status, "pending"); assert.equal(f.finishes[0].outcome.retryAt, f.clock + 12_000); assert(!f.finishes[0].outcome.revokeSubscription);
  await f.processor.stop(); f.provider.close();
});
test("configuration rejection pauses the processor and preserves valid subscriptions", async () => {
  const f = fixture(); f.provider.queue({ statusCode: 401 }); await f.processor.runOnce();
  assert.equal(f.finishes[0].outcome.category, "configuration"); assert(!f.finishes[0].outcome.revokeSubscription); assert(!f.processor.diagnostics.ready);
  const claims = f.claims; await f.processor.runOnce(); assert.equal(f.claims, claims); assert(f.processor.diagnostics.pauseUntil >= f.clock + 60_000);
  await f.processor.stop(); f.provider.close();
});
test("expired work and exhausted retries never become provider-accepted work", async () => {
  const f = fixture(2); f.jobs[0] = { ...f.jobs[0], expiresAt: new Date(f.clock - 1) }; f.jobs[1] = { ...f.jobs[1], attemptCount: 5 };
  f.provider.queue({ statusCode: 503 }); const result = await f.processor.runOnce();
  assert.equal(result.expired, 1); assert.equal(result.failed, 1); assert.equal(f.provider.diagnostics().requests, 1);
  await f.processor.stop(); f.provider.close();
});
test("Retry-After beyond the original lifetime expires work without extending its deadline", async () => {
  const f = fixture(); f.jobs[0] = { ...f.jobs[0], expiresAt: new Date(f.clock + 20_000) }; f.provider.queue({ statusCode: 429, retryAfter: "60" });
  const result = await f.processor.runOnce(); assert.equal(result.expired, 1); assert.equal(f.finishes[0].outcome.status, "expired"); await f.processor.stop(); f.provider.close();
});
test("one single-flight cycle and concurrency-sized claims keep live requests bounded", async () => {
  const f = fixture(10), hold = f.provider.holdNext(); const first = f.processor.runOnce(), second = f.processor.runOnce(); assert.equal(first, second);
  while (f.provider.diagnostics().active === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  assert(f.processor.diagnostics.inFlight <= DEFAULT_PUSH_POLICY.concurrency); hold.release(); const result = await first;
  assert.equal(result.accepted, 10); assert(result.maxConcurrent <= 4); assert(f.provider.diagnostics().maximumActive <= 4);
  await f.processor.stop(); f.provider.close();
});
test("shutdown aborts held provider work, stops claims and leaves its lease recoverable", async () => {
  const f = fixture(1); f.provider.holdNext(); const pending = f.processor.runOnce();
  while (f.provider.diagnostics().active === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  await f.processor.stop(); await pending; assert.equal(f.finishes.length, 0); assert.equal(f.provider.diagnostics().active, 0); assert.equal(f.provider.diagnostics().aborted, 1);
  const claims = f.claims; await f.processor.runOnce(); assert.equal(f.claims, claims); assert.equal(f.processor.diagnostics.inFlight, 0); f.provider.close();
});
test("a stale lease result does not increment accepted diagnostics", async () => {
  const f = fixture(); f.setFinishOwned(false); const result = await f.processor.runOnce(); assert.equal(result.accepted, 0); await f.processor.stop(); f.provider.close();
});
test("authority that completes after the remaining lifetime cannot contact the provider", async () => {
  const f = fixture(); f.jobs[0] = { ...f.jobs[0], expiresAt: new Date(f.clock + 2000) }; let calls = 0;
  const credentialsCiphertext = f.codec.encrypt(f.provider.createReceiver());
  f.setAuthorize(() => { if (++calls === 2) f.advance(2000); return { credentialsCiphertext, plural: false }; });
  const result = await f.processor.runOnce(); assert.equal(calls, 2); assert.equal(result.suppressed, 1); assert.equal(f.provider.diagnostics().requests, 0);
  await f.processor.stop(); f.provider.close();
});
test("startup sweeps missed wakeups, repeated wakes stay single-flight and stop removes every schedule", async () => {
  const f = fixture(1), original = f.jobs.shift(); assert(original);
  const worker = createPushProcessor({ store: f.store, transport: f.transport, codec: f.codec, policy: { ...DEFAULT_PUSH_POLICY, batchSize: 1, concurrency: 1, sweepMs: 10 } });
  const until = async (condition: () => boolean) => { const deadline = Date.now() + 2000; while (!condition()) { assert(Date.now() < deadline, "The real bounded worker schedule did not progress."); await new Promise<void>((resolve) => setTimeout(resolve, 2)); } };
  try {
    worker.start(); await until(() => worker.diagnostics.ready && !worker.diagnostics.running);
    f.jobs.push(original); // No wake signal: the real periodic sweep must find it.
    await until(() => f.provider.diagnostics().accepted === 1);
    f.provider.holdNext(); f.jobs.push({ ...original, id: randomUUID(), notificationId: randomUUID(), leaseToken: randomUUID() });
    for (let wake = 0; wake < 20; wake++) worker.wake();
    await until(() => f.provider.diagnostics().active === 1);
    assert.equal(worker.diagnostics.inFlight, 1); assert.equal(f.provider.diagnostics().maximumActive, 1);
    await worker.stop(); const claims = f.claims; await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.equal(f.claims, claims); assert.equal(worker.diagnostics.scheduled, false); assert.equal(worker.diagnostics.inFlight, 0); assert.equal(f.provider.diagnostics().active, 0);
  } finally { await worker.stop(); await f.processor.stop(); f.provider.close(); }
});
