import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";
import { createEmailOutboxStore } from "../../shared/server/email-outbox.js";
import { createEmailProcessor } from "../../shared/server/email-processor.js";
import { DEFAULT_EMAIL_POLICY, type EmailNotificationPolicy } from "../../shared/server/email-config.js";
import type { EmailProvider, EmailResult } from "../../shared/server/email-provider.js";
import { createPushOutboxStore } from "../../shared/server/push-outbox.js";
import { createPushProcessor } from "../../shared/server/push-processor.js";
import { DEFAULT_PUSH_POLICY, type PushPolicy } from "../../shared/server/push-config.js";
import type { PushTransport } from "../../shared/server/push-transport.js";
import type { PushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createWebPushTransport } from "../../shared/server/push-transport.js";
import { createControlledPushProvider } from "../../tests/push-test-provider.js";
import { isBrowserPushStatus } from "../../shared/browser-push.js";
import { isEmailNotificationPreference } from "../../shared/email-notifications.js";
import type { PerformanceContext } from "./context.js";
import type { PerformanceClient } from "./client.js";

export type PerformanceProviderOutcome = "accepted" | "temporary" | "rate_limit" | "permanent" | "timeout";
/** Aggregate-only programmatic provider. No SDK, address/body retention, network,
 * public provider flag, or production runtime dependency exists. */
export function createPerformanceEmailProvider(options: Readonly<{ maxAcceptedKeys?: number; maxPhysicalRequests?: number; latencyMs?: number; outcomes?: readonly PerformanceProviderOutcome[] }> = {}) {
  const capacity = options.maxAcceptedKeys ?? 100_000, maximumRequests = options.maxPhysicalRequests ?? 1_000_000, latency = options.latencyMs ?? 0;
  if (![capacity, maximumRequests, latency].every(Number.isSafeInteger) || capacity < 1 || capacity > 200_000 || maximumRequests < 1 || maximumRequests > 2_000_000 || latency < 0 || latency > 60_000 || (options.outcomes?.length ?? 0) > 1000) throw new Error("Invalid bounded synthetic email provider settings.");
  const secret = randomBytes(32), accepted = new Map<string, { fingerprint: string; providerMessageId: string }>();
  let physicalRequests = 0, active = 0, maximumActive = 0, replays = 0, cancelled = 0, outcomeIndex = 0, ceilingBreaches = 0;
  const holds: { release(): void; entered(): void; promise: Promise<void> }[] = [], activeHolds = new Set<{ release(): void }>();
  const provider: EmailProvider = { async send(request, signal, beforeSend): Promise<EmailResult> {
    if (signal.aborted || !await beforeSend()) { cancelled++; return { kind: "cancelled" }; }
    if (physicalRequests >= maximumRequests) { ceilingBreaches++; throw new Error("Synthetic provider physical-request ceiling exceeded."); }
    physicalRequests++;
    active++; maximumActive = Math.max(maximumActive, active);
    try {
      const hold = holds.shift();
      if (hold) {
        activeHolds.add(hold); hold.entered(); let abort!: () => void;
        try { await Promise.race([hold.promise, new Promise<void>(resolve => { abort = resolve; signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) resolve(); })]); }
        finally { signal.removeEventListener("abort", abort); activeHolds.delete(hold); }
      }
      if (signal.aborted) return { kind: "retry", category: "temporary" };
      if (latency) await pause(latency, undefined, { signal });
      const key = createHmac("sha256", secret).update(request.idempotencyKey).digest("hex");
      const fingerprint = createHmac("sha256", secret).update(JSON.stringify({ ...request, idempotencyKey: undefined })).digest("hex");
      const known = accepted.get(key);
      if (known) { if (known.fingerprint !== fingerprint) throw new Error("Synthetic idempotent request changed after acceptance."); replays++; return { kind: "accepted", providerMessageId: known.providerMessageId }; }
      const outcome = options.outcomes?.[outcomeIndex++] ?? "accepted";
      if (outcome === "temporary") return { kind: "retry", category: "temporary" };
      if (outcome === "rate_limit") return { kind: "retry", category: "rate_limit", retryAfter: "2" };
      if (outcome === "permanent") return { kind: "failed", category: "permanent" };
      if (outcome === "timeout") { if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })); return { kind: "retry", category: "temporary" }; }
      if (accepted.size >= capacity) { ceilingBreaches++; throw new Error("Synthetic provider idempotency ledger ceiling exceeded."); }
      const providerMessageId = randomUUID(); accepted.set(key, { fingerprint, providerMessageId }); return { kind: "accepted", providerMessageId };
    } finally { active--; }
  } };
  return {
    provider,
    holdNext() { if (holds.length + activeHolds.size >= 100) throw new Error("Too many controlled provider holds."); let release!: () => void, enter!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }), reached = new Promise<void>(resolve => { enter = resolve; }); const hold = { release, entered: enter, promise }; holds.push(hold); return { reached, release }; },
    diagnostics: () => ({ physicalRequests, accepted: accepted.size, idempotentReplays: replays, active, maximumActive, cancelled, ceilingBreaches, retainedRawRequests: 0, externalNetworkRequests: 0, externalProviderDelivery: false }),
    close() { for (const hold of [...holds, ...activeHolds]) hold.release(); holds.length = 0; },
  };
}

export type NotificationQueueSnapshot = Readonly<{ pushPending: number; pushLeased: number; emailPendingIntents: number; emailProcessingIntents: number; emailPendingBatches: number; emailLeasedBatches: number; oldestEligiblePushAgeSeconds: number; oldestEligibleEmailAgeSeconds: number }>;
export async function performanceNotificationQueue(pool: Pool, now = Date.now()): Promise<NotificationQueueSnapshot> {
  const result = await pool.query<NotificationQueueSnapshot>(`SELECT
    (SELECT count(*)::int FROM push_notification_job WHERE status='pending') AS "pushPending",
    (SELECT count(*)::int FROM push_notification_job WHERE status='leased') AS "pushLeased",
    (SELECT count(*)::int FROM email_notification_intent WHERE status='pending') AS "emailPendingIntents",
    (SELECT count(*)::int FROM email_notification_intent WHERE status='processing') AS "emailProcessingIntents",
    (SELECT count(*)::int FROM email_notification_batch WHERE status='pending') AS "emailPendingBatches",
    (SELECT count(*)::int FROM email_notification_batch WHERE status='leased') AS "emailLeasedBatches",
    (SELECT COALESCE(GREATEST(0,extract(epoch FROM ($1::timestamptz-min("availableAt")))),0)::float8 FROM push_notification_job WHERE status='pending' AND "availableAt"<=$1::timestamptz) AS "oldestEligiblePushAgeSeconds",
    (SELECT COALESCE(GREATEST(0,extract(epoch FROM ($1::timestamptz-min(GREATEST(intent."dueAt",recipient."nextAvailableAt",batch."availableAt"))))),0)::float8
      FROM email_notification_intent intent JOIN email_notification_recipient recipient ON recipient."userId"=intent."recipientUserId"
      LEFT JOIN email_notification_batch batch ON batch.id=intent."batchId"
      WHERE intent.status IN('pending','processing') AND (batch.id IS NULL OR batch.status='pending')
      AND GREATEST(intent."dueAt",recipient."nextAvailableAt",batch."availableAt")<=$1::timestamptz) AS "oldestEligibleEmailAgeSeconds"`, [new Date(now)]);
  return result.rows[0];
}
export type ControlledNotificationClock = Readonly<{ now(): number; advanceTo(value: number): void }>;
export type PerformanceNotificationOptions = Readonly<{
  pool: Pool; workerPools?: readonly Pool[]; workers?: number; signal?: AbortSignal;
  clock?: ControlledNotificationClock; maxCycles?: number; maxDurationMs?: number; maxPending?: number;
  email?: Readonly<{ provider: EmailProvider; addressHashKey: string; from: string; baseUrl: string; policy?: EmailNotificationPolicy }>;
  push?: Readonly<{ transport: PushTransport; codec: PushCredentialCodec; policy?: PushPolicy }>;
  sample?(snapshot: NotificationQueueSnapshot): void;
}>;

/** Actual bounded processors over caller-owned pools. This measures independent
 * processor owners, not separate OS processes or third-party provider delivery. */
export function createPerformanceNotificationWorkers(options: PerformanceNotificationOptions) {
  const count = options.workers ?? 2, maxCycles = options.maxCycles ?? 10_000, maxDuration = options.maxDurationMs ?? 120_000, maxPending = options.maxPending ?? 200_000;
  if (![count, maxCycles, maxDuration, maxPending].every(Number.isSafeInteger) || count < 1 || count > 4 || maxCycles < 1 || maxCycles > 100_000 || maxDuration < 1 || maxDuration > 3_600_000 || maxPending < 1 || maxPending > 2_000_000 || !options.email && !options.push) throw new Error("Invalid notification workload ceilings.");
  if (options.workerPools && options.workerPools.length !== count) throw new Error("Each explicit worker must have one caller-owned pool.");
  const now = () => options.clock ? options.clock.now() : Date.now();
  const outstanding = (row: NotificationQueueSnapshot) => (options.push ? row.pushPending + row.pushLeased : 0) + (options.email ? row.emailPendingIntents + row.emailProcessingIntents + row.emailPendingBatches + row.emailLeasedBatches : 0);
  const email = options.email ? Array.from({ length: count }, (_, index) => createEmailProcessor({ store: createEmailOutboxStore(options.workerPools?.[index] ?? options.pool, { controlledClock: !!options.clock }), provider: options.email!.provider, addressHashKey: options.email!.addressHashKey, from: options.email!.from, baseUrl: options.email!.baseUrl, policy: options.email!.policy ?? DEFAULT_EMAIL_POLICY, now, random: () => 0 })) : [];
  const push = options.push ? Array.from({ length: count }, (_, index) => createPushProcessor({ store: createPushOutboxStore(options.workerPools?.[index] ?? options.pool), transport: options.push!.transport, codec: options.push!.codec, policy: options.push!.policy ?? DEFAULT_PUSH_POLICY, now, random: () => 0 })) : [];
  let stopped = false, cycles = 0, stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => { stopped = true; const results = await Promise.allSettled([...email, ...push].map(worker => worker.stop())); if (results.some(result => result.status === "rejected")) throw new Error("One or more independent notification owners failed to stop."); })();
  return {
    async runCycle() { if (stopped) throw new Error("Notification owners have stopped."); options.signal?.throwIfAborted(); cycles++; return Promise.all([...push.map(worker => worker.runOnce()), ...email.map(worker => worker.runOnce())]); },
    async drain() {
      const started = performance.now(), initialNow = now();
      try {
        const initial = await performanceNotificationQueue(options.pool, initialNow);
        if (outstanding(initial) > maxPending) throw new Error("Synthetic notification backlog exceeds the explicit ceiling.");
        let snapshot = initial;
        while (outstanding(snapshot) > 0) {
          options.signal?.throwIfAborted(); if (stopped || cycles >= maxCycles || performance.now() - started >= maxDuration) throw new Error("Notification workload exceeded its explicit cycle/time budget.");
          await Promise.all([...push.map(worker => worker.runOnce()), ...email.map(worker => worker.runOnce())]); cycles++;
          snapshot = await performanceNotificationQueue(options.pool, now()); options.sample?.(snapshot);
          if (!outstanding(snapshot)) break;
          if (outstanding(snapshot) > maxPending) throw new Error("Notification backlog grew beyond its explicit ceiling.");
          if (options.clock) {
            const next = await options.pool.query<{ next: Date | null }>(`SELECT min(due) AS next FROM (
              SELECT CASE WHEN status='leased' THEN "leaseUntil" ELSE "availableAt" END AS due FROM push_notification_job WHERE status IN('pending','leased')
              UNION ALL SELECT CASE WHEN status='leased' THEN "leaseUntil" ELSE "availableAt" END FROM email_notification_batch WHERE status IN('pending','leased')
              UNION ALL SELECT GREATEST(intent."dueAt",recipient."nextAvailableAt") FROM email_notification_intent intent JOIN email_notification_recipient recipient ON recipient."userId"=intent."recipientUserId" WHERE intent.status='pending' AND intent."batchId" IS NULL
            ) pending WHERE due>$1::timestamptz`, [new Date(now())]);
            options.clock.advanceTo(Math.max(now() + 1, next.rows[0].next?.getTime() ?? now() + 5000));
          } else await pause(25, undefined, { signal: options.signal });
        }
        const elapsed = performance.now() - started;
        const emailCounts = email.map(worker => worker.diagnostics), pushCounts = push.map(worker => worker.diagnostics);
        const completed = emailCounts.reduce((sum, value) => sum + value.accepted + value.captured + value.failed + value.suppressed + value.cancelled, 0) + pushCounts.reduce((sum, value) => sum + value.accepted + value.failed + value.suppressed + value.expired, 0);
        return { workerModel: "independent-processors-caller-owned-pools", workersPerChannel: count, durationMs: elapsed, completedLogicalBatches: completed, logicalBatchesPerSecond: completed / Math.max(elapsed / 1000, 0.001), cycles, controlledSchedulingClock: !!options.clock, scheduledMillisecondsAdvanced: now() - initialNow, initial, final: snapshot, email: emailCounts, push: pushCounts, externalDeliveryMeasured: false };
      } finally { await stop(); }
    },
    stop,
    diagnostics: () => ({ stopped, cycles, email: email.map(worker => worker.diagnostics), push: push.map(worker => worker.diagnostics) }),
  };
}

/** Real HTTP notification setup before a timed burst, followed by controlled
 * production-processor recovery. Private fixture material is never returned. */
export async function preparePerformanceBurstNotifications(context: PerformanceContext, clients: ReadonlyMap<string, PerformanceClient>, recipientIds: readonly string[]) {
  await context.assertOwned();
  const material = context.notificationFixture(), codec = createPushCredentialCodec(material.encryptionKey);
  const push = createControlledPushProvider(material.signing.publicKey, material.signing.subject, { retainPayloads: 0 });
  const email = createPerformanceEmailProvider({ maxAcceptedKeys: 200_000, maxPhysicalRequests: 2_000_000 });
  const records: { client: PerformanceClient; originalEmail: boolean; originalPush: boolean; deviceId: string; generation?: string }[] = [];
  let owners: ReturnType<typeof createPerformanceNotificationWorkers> | undefined, closing: Promise<{ restored: number; failures: number }> | undefined;
  const visit = async <Item>(items: readonly Item[], action: (item: Item) => Promise<void>) => {
    let next = 0, failed = false;
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, items.length) }, async () => { while (!failed) { const index = next++; if (index >= items.length) return; try { await action(items[index]); } catch (error) { failed = true; throw error; } } }));
    if (outcomes.some(result => result.status === "rejected")) throw new Error("Owned HTTP notification setup did not complete.");
  };
  const close = () => closing ??= (async () => {
    let failures = 0, restored = 0;
    try { await owners?.stop(); } catch { failures++; }
    push.close(); email.close();
    await visit(records, async record => {
      const outcomes: PromiseSettledResult<unknown>[] = [];
      // Both channel preferences share CAS. Restore sequentially per account,
      // while independent accounts still use the bounded four-way visitor.
      outcomes.push(await Promise.allSettled([(async () => { if (record.generation) await record.client.requestJson("/api/notifications/push/subscriptions/current", { method: "DELETE", body: { deviceId: record.deviceId, generation: record.generation } }, (value): value is { revoked: true } => !!value && typeof value === "object" && "revoked" in value && value.revoked === true);
          const current = await record.client.requestJson("/api/notifications/push/status", {}, isBrowserPushStatus); if (current.browserNotificationsEnabled !== record.originalPush) await record.client.requestJson("/api/notifications/push/preferences", { method: "PATCH", body: { version: current.version, browserNotificationsEnabled: record.originalPush } }, isBrowserPushStatus); })(),
      ]).then(values => values[0]));
      outcomes.push(await Promise.allSettled([(async () => { const current = await record.client.requestJson("/api/notifications/email/preferences", {}, isEmailNotificationPreference); if (current.emailNotificationsEnabled !== record.originalEmail) await record.client.requestJson("/api/notifications/email/preferences", { method: "PATCH", body: { version: current.version, emailNotificationsEnabled: record.originalEmail } }, isEmailNotificationPreference); })()]).then(values => values[0]));
      if (outcomes.every(result => result.status === "fulfilled")) restored++; else failures++;
    });
    return { restored, failures };
  })();
  try {
    const ids = [...new Set(recipientIds)]; if (ids.length > 5000) throw new Error("Notification recipient setup exceeds its bounded cohort.");
    await visit(ids, async id => {
      const client = clients.get(id); if (!client) throw new Error("Notification setup requires its already authenticated actor.");
      const currentEmail = await client.requestJson("/api/notifications/email/preferences", {}, isEmailNotificationPreference);
      const currentPush = await client.requestJson("/api/notifications/push/status", {}, isBrowserPushStatus);
      if (!currentEmail.eligible || !currentEmail.emailVerified || !currentPush.eligible) return;
      if (!currentEmail.configured || !currentPush.configured || currentPush.vapidPublicKey !== material.signing.publicKey) throw new Error("Owned notification fixture keys must configure the actual web application.");
      const record = { client, originalEmail: currentEmail.emailNotificationsEnabled, originalPush: currentPush.browserNotificationsEnabled, deviceId: randomUUID(), generation: undefined as string | undefined }; records.push(record);
      // Reset only generated synthetic registrations/generations in this owned
      // fixture. A prior run's receiver private keys deliberately are not kept.
      const disabledPush = await client.requestJson("/api/notifications/push/subscriptions", { method: "DELETE", body: { version: currentPush.version } }, isBrowserPushStatus);
      let emailState = await client.requestJson("/api/notifications/email/preferences", {}, isEmailNotificationPreference);
      if (emailState.emailNotificationsEnabled) emailState = await client.requestJson("/api/notifications/email/preferences", { method: "PATCH", body: { version: emailState.version, emailNotificationsEnabled: false } }, isEmailNotificationPreference);
      emailState = await client.requestJson("/api/notifications/email/preferences", { method: "PATCH", body: { version: emailState.version, emailNotificationsEnabled: true } }, isEmailNotificationPreference);
      const enabled = await client.requestJson("/api/notifications/push/preferences", { method: "PATCH", body: { version: emailState.version, browserNotificationsEnabled: true } }, isBrowserPushStatus);
      const registered = await client.requestJson("/api/notifications/push/subscriptions", { method: "POST", body: { deviceId: record.deviceId, expectedGeneration: null, version: enabled.version, subscription: push.createReceiver() } }, isBrowserPushStatus);
      if (!registered.currentDevice || disabledPush.deviceCount !== 0) throw new Error("Controlled fake registration did not replace the owned synthetic receiver state."); record.generation = registered.currentDevice.generation;
    });
    if (!records.length) throw new Error("No eligible authenticated synthetic recipients were configured for notification measurement.");
    return {
      configuredRecipients: records.length,
      diagnostics: () => ({ configuredRecipients: records.length, pushProvider: push.diagnostics(), emailProvider: email.diagnostics(), owners: owners?.diagnostics() }),
      snapshot: () => performanceNotificationQueue(context.pool),
      async drain() {
        let time = Date.now();
        owners = createPerformanceNotificationWorkers({ pool: context.pool, workers: 2, signal: context.signal, clock: { now: () => time, advanceTo: value => { time = Math.max(time, value); } }, maxPending: 400_000, maxDurationMs: 180_000,
          push: { codec, transport: createWebPushTransport(material.signing, { sender: push.send }) }, email: { provider: email.provider, addressHashKey: material.addressHashKey, from: "Synthetic notifications <capture@example.test>", baseUrl: context.config.webOrigin } });
        const result = await owners.drain();
        if (email.diagnostics().ceilingBreaches) throw new Error("Controlled provider resource ceiling exceeded.");
        return { ...result, schedulingScope: "notification-delay-and-frequency-windows-advanced-only-by-trusted-test-clock", pushProvider: push.diagnostics(), emailProvider: email.diagnostics(), externalProviderCalls: 0 };
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
