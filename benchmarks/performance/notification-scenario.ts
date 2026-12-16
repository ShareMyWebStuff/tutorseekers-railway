import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import type { Pool } from "pg";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createEmailPreferenceRepository } from "../../src/lib/email-notifications/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { DEFAULT_PUSH_POLICY, validatePushSigningConfig } from "../../shared/server/push-config.js";
import { DEFAULT_EMAIL_POLICY } from "../../shared/server/email-config.js";
import { createPushOutboxStore } from "../../shared/server/push-outbox.js";
import { createEmailOutboxStore } from "../../shared/server/email-outbox.js";
import { createWebPushTransport } from "../../shared/server/push-transport.js";
import { createControlledPushProvider } from "../../tests/push-test-provider.js";
import { PerformanceCookieJar } from "./client.js";
import { createPerformanceEmailProvider, createPerformanceNotificationWorkers, performanceNotificationQueue } from "./notification-load.js";
import { performanceEventually } from "./reliability.js";
import type { PerformanceActor, PerformanceDatasetManifest, PerformancePair } from "./seed-model.js";
import { collectPerformanceSqlPlans, createPerformanceQueryCapture } from "./sql-plans.js";

export function selectPerformanceNotificationPairs(dataset: Pick<PerformanceDatasetManifest, "actors" | "pairs">, maximum: number): readonly PerformancePair[] {
  if (!Number.isSafeInteger(maximum) || maximum < 4 || maximum > 1500) throw new Error("Select between4 and1500 notification recipients.");
  const actors = new Map(dataset.actors.map(actor => [actor.userId, actor])), selected = new Map<string, PerformancePair>();
  for (const pair of dataset.pairs) for (const reverse of [false, true]) {
    const candidate = reverse ? { conversationId: pair.conversationId, senderUserId: pair.recipientUserId, recipientUserId: pair.senderUserId, senderIdentityId: pair.recipientIdentityId, recipientIdentityId: pair.senderIdentityId } : pair;
    const sender = actors.get(candidate.senderUserId), recipient = actors.get(candidate.recipientUserId);
    if (!sender || !recipient || sender.age !== "adult" || recipient.age !== "adult" || sender.messagingStatus !== "enabled" || recipient.messagingStatus !== "enabled" || selected.has(recipient.userId)) continue;
    selected.set(recipient.userId, candidate); if (selected.size >= maximum) return [...selected.values()];
  }
  return [...selected.values()];
}
export type PerformanceNotificationScenarioOptions = Readonly<{
  pool: Pool; dataset: PerformanceDatasetManifest; password: string; secret: string; baseUrl: string;
  assertOwned(): Promise<void>; signal?: AbortSignal; recipientLimit?: number; workers?: number; maxDurationMs?: number;
  progress?(value: Readonly<{ phase: string; completed: number; total: number; diagnostic?: Readonly<Record<string, unknown>> }>): void;
}>;

/** Inspect the held boundary only after every unrelated owner has finished its
 * bounded wave. Transient transactions belonging to active owners are not a
 * measurement of whether the held provider retained a database transaction. */
export async function verifyPerformanceHeldEmailBoundary(options: Readonly<{
  owners(): Readonly<{ email: readonly Readonly<{ running: boolean; inFlight: number }>[]; push: readonly Readonly<{ running: boolean; inFlight: number }>[] }>;
  emailActive(): number; pushAccepted(): number; idleTransactions(): Promise<number>; signal?: AbortSignal;
}>) {
  await performanceEventually(() => options.emailActive() > 0, { signal: options.signal, description: "The controlled email provider did not receive its held physical request." });
  await performanceEventually(() => options.pushAccepted() > 0, { signal: options.signal, description: "A held email channel indefinitely starved independent push work." });
  const heldAndQuiescent = () => {
    const owners = options.owners();
    return options.emailActive() === 1 && owners.email.filter(owner => owner.running).length === 1 &&
      owners.email.filter(owner => owner.running).every(owner => owner.inFlight === 1) &&
      owners.email.filter(owner => !owner.running).every(owner => owner.inFlight === 0) && owners.push.every(owner => !owner.running && owner.inFlight === 0);
  };
  await performanceEventually(heldAndQuiescent, { signal: options.signal, description: "The unrelated notification owners did not finish while the explicit email request remained held." });
  options.signal?.throwIfAborted();
  const idleTransactions = await options.idleTransactions();
  options.signal?.throwIfAborted();
  assert(heldAndQuiescent(), "The explicit email hold or unrelated-owner quiescence ended during the transaction inspection.");
  assert.equal(idleTransactions, 0, "A held external-provider boundary retained an owned database transaction.");
  return { idleTransactions, otherOwnersQuiescent: true, heldPhysicalEmailRequests: 1 };
}

/** Dedicated worker fixture. Real BetterAuth credentials and canonical repository
 * enqueue are preparation, NOT measured HTTP-login/message-submission throughput.
 * Providers are programmatic captures and never open an external connection. */
export async function runPerformanceNotificationScenario(options: PerformanceNotificationScenarioOptions) {
  await options.assertOwned();
  const url = new URL(options.baseUrl);
  assert(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash);
  assert(process.env.NODE_ENV !== "production" && !Object.keys(process.env).some(key => key.startsWith("RAILWAY_") && process.env[key]));
  const requested = options.recipientLimit ?? (options.dataset.profile === "small" ? 10 : 1000), pairs = selectPerformanceNotificationPairs(options.dataset, requested);
  assert(pairs.length >= 8, "The sampled fixture needs at least8 distinct authorized recipients for cancellation, abandoned-lease and held-provider controls.");
  if (options.dataset.profile !== "small" && options.dataset.actors.length >= 2500) assert.equal(pairs.length, requested, "The representative sample did not supply the requested distinct recipient backlog.");
  const actors = new Map(options.dataset.actors.map(actor => [actor.userId, actor]));
  const auth = betterAuth(createAuthOptions({ database: options.pool, baseURL: url.origin, secret: options.secret }));
  const resolveActor = createMessagingActorResolver(headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const authenticated = new Map<string, TrustedMessagingActor>();
  const actorFor = async (actor: PerformanceActor) => {
    const known = authenticated.get(actor.userId); if (known) return known;
    options.signal?.throwIfAborted(); await options.assertOwned();
    const response = await auth.api.signInEmail({ body: { email: actor.email, password: options.password }, asResponse: true });
    assert(response.ok, "Synthetic credential-verified worker preparation failed.");
    const jar = new PerformanceCookieJar(); jar.accept(response.headers); await response.body?.cancel();
    const trusted = await resolveActor(new Headers({ Cookie: jar.header() })); authenticated.set(actor.userId, trusted); return trusted;
  };
  const curve = createECDH("prime256v1"); curve.generateKeys();
  const signing = validatePushSigningConfig({ publicKey: curve.getPublicKey().toString("base64url"), privateKey: curve.getPrivateKey().toString("base64url"), subject: "mailto:rt014-capture@example.test" });
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url"));
  const pushProvider = createControlledPushProvider(signing.publicKey, signing.subject, { retainPayloads: 0 });
  pushProvider.queue({ statusCode: 500 }, { statusCode: 429, retryAfter: "2" }, { statusCode: 410 });
  const emailProvider = createPerformanceEmailProvider({ maxAcceptedKeys: requested + 10, maxPhysicalRequests: (requested + 10) * 10, outcomes: ["temporary", "rate_limit", "permanent", "timeout"] });
  const clock = { value: Date.now(), now() { return this.value; }, advanceTo(value: number) { this.value = Math.max(this.value, value); } };
  // Arrow functions preserve the trusted test clock when factories retain it.
  const controlledClock = { now: () => clock.value, advanceTo: (value: number) => clock.advanceTo(value) };
  const pushPolicy = DEFAULT_PUSH_POLICY, emailPolicy = DEFAULT_EMAIL_POLICY;
  const repository = createMessagingRepository(options.pool, { pushNotifications: { enabled: true, policy: pushPolicy }, emailNotifications: { enabled: true, policy: emailPolicy, now: controlledClock.now } });
  const pushPreferences = createPushRepository(options.pool, { configured: true, vapidPublicKey: signing.publicKey, codec });
  const emailPreferences = createEmailPreferenceRepository(options.pool, { configured: true, delayMinutes: 15 });
  const source: { pair: PerformancePair; recipient: TrustedMessagingActor; sequence: string; messageId: string }[] = [];
  const setupStarted = performance.now();
  let suspended: { userId: string; banned: boolean | null; banExpires: Date | null } | undefined;
  let owners: ReturnType<typeof createPerformanceNotificationWorkers> | undefined;
  let phase = "prepare", abandonedEmailCount = 0, abandonedPushCount = 0, idleTransactions: number | null = null, pendingControlCount: number | null = null, acceptedControlCount: number | null = null;
  const progress = (next: string, diagnostic?: Readonly<Record<string, unknown>>) => { phase = next; options.progress?.({ phase: next, completed: source.length, total: pairs.length, ...(diagnostic ? { diagnostic } : {}) }); };
  const makeOwners = (heldBoundary = false) => createPerformanceNotificationWorkers({ pool: options.pool, workers: options.workers ?? 2, signal: options.signal, clock: controlledClock, maxPending: (requested + 10) * 5, maxDurationMs: options.maxDurationMs ?? 120_000,
    email: { provider: emailProvider.provider, addressHashKey: randomHashKey, from: "Synthetic notifications <capture@example.test>", baseUrl: url.origin, policy: heldBoundary ? { ...emailPolicy, batchSize: 1, concurrency: 1 } : emailPolicy },
    push: { transport: createWebPushTransport(signing, { sender: pushProvider.send }), codec, policy: pushPolicy } });
  const randomHashKey = randomBytes(32).toString("base64url");
  try {
    for (let index = 0; index < pairs.length; index++) {
      options.signal?.throwIfAborted();
      const pair = pairs[index], sender = await actorFor(actors.get(pair.senderUserId)!), recipient = await actorFor(actors.get(pair.recipientUserId)!);
      const email = await emailPreferences.get(recipient); if (!email.emailNotificationsEnabled) await emailPreferences.update(recipient, { emailNotificationsEnabled: true, version: email.version });
      const push = await pushPreferences.get(recipient); const enabled = push.browserNotificationsEnabled ? push : await pushPreferences.preference(recipient, { browserNotificationsEnabled: true, version: push.version });
      await pushPreferences.register(recipient, { deviceId: randomUUID(), expectedGeneration: null, version: enabled.version, subscription: pushProvider.createReceiver() });
      controlledClock.advanceTo(Date.now());
      const result = await repository.sendMessage(sender, { conversationId: pair.conversationId, body: "Synthetic notification throughput source.", clientMessageId: randomUUID() });
      source.push({ pair, recipient, sequence: result.message.sequence, messageId: result.message.id });
      options.progress?.({ phase: "prepare", completed: index + 1, total: pairs.length });
    }
    const consolidated = source.at(-1)!;
    const consolidatedIds = [consolidated.messageId];
    for (let index = 0; index < 5; index++) {
      controlledClock.advanceTo(Date.now());
      const message = await repository.sendMessage(await actorFor(actors.get(consolidated.pair.senderUserId)!), { conversationId: consolidated.pair.conversationId, body: "Synthetic additional reply for bounded notification consolidation.", clientMessageId: randomUUID() });
      consolidatedIds.push(message.message.id);
    }
    // Canonical actions change eligibility; no queue terminal state is fabricated.
    progress("control-actions");
    await repository.advanceReadPosition(source[0].recipient, { conversationId: source[0].pair.conversationId, sequence: source[0].sequence });
    const optingOut = source[1].recipient;
    const push = await pushPreferences.get(optingOut); await pushPreferences.disableAll(optingOut, push.version);
    const email = await emailPreferences.get(optingOut); await emailPreferences.update(optingOut, { emailNotificationsEnabled: false, version: email.version });
    const suspension = await options.pool.query<{ userId: string; banned: boolean | null; banExpires: Date | null }>('SELECT id AS "userId",banned,"banExpires" FROM "user" WHERE id=$1', [source[2].pair.recipientUserId]); suspended = suspension.rows[0];
    await options.pool.query('UPDATE "user" SET banned=true,"banExpires"=NULL WHERE id=$1', [suspended.userId]);
    controlledClock.advanceTo(Date.now() + Math.max(emailPolicy.delayMs, pushPolicy.initialDelayMs) + 1);
    const before = await performanceNotificationQueue(options.pool, controlledClock.now());
    progress("abandoned-claims");
    const workerSqlCapture = createPerformanceQueryCapture(options.pool, { maxQueries: 128 });
    const emailStore = createEmailOutboxStore(workerSqlCapture.pool, { controlledClock: true });
    const claimEmail = () => workerSqlCapture.run("email-abandoned-claim", () => emailStore.claim(controlledClock.now(), { ...emailPolicy, batchSize: 1 }));
    let abandonedEmail = await claimEmail();
    // A genuine claim may first cancel a read/withdrawn/ineligible candidate
    // without returning a lease. Keep that canonical work, then find one of the
    // bounded remaining eligible recipients for the abandoned-owner exercise.
    for (let attempt = 1; !abandonedEmail.length && attempt < pairs.length; attempt++) abandonedEmail = await claimEmail();
    const abandonedPush = await workerSqlCapture.run("push-abandoned-claim", () => createPushOutboxStore(workerSqlCapture.pool).claim(controlledClock.now(), { ...pushPolicy, batchSize: 1 }));
    abandonedEmailCount = abandonedEmail.length; abandonedPushCount = abandonedPush.length;
    assert(abandonedEmail.length > 0 && abandonedPush.length > 0, "The bounded fixture did not leave genuine processing claims to recover.");
    const workerSqlSamplingStarted = performance.now();
    progress("worker-sql-plans");
    const workerSqlPlans = await collectPerformanceSqlPlans(options.pool, workerSqlCapture, { schema: options.dataset.schema, signal: options.signal });
    const workerSqlPlanSamplingMs = performance.now() - workerSqlSamplingStarted;
    const workerSqlPlanCoverage = [
      { area: "initial-abandoned-claim", status: "sampled", boundary: "Actual existing email/push claim SQL; mutations have estimated plans, reads replay in rollback after claims and may return no rows. No claim execution-cost percentile is implied." },
      { area: "expired-lease-recovery", status: "not-sampled", boundary: "The claim SQL contains a recovery branch, but these plans precede deliberate lease expiry. Subsequent existing recovery assertions are unchanged." },
      { area: "final-authority", status: "not-sampled", boundary: "Provider-time authorization runs only during the later timed processors and is outside this bounded preparation capture." },
    ];
    const setupMs = performance.now() - setupStarted, processingStarted = performance.now();
    progress("held-wave", { emailBatchSize: 1, emailConcurrency: 1, pushPolicy: "default" });
    owners = makeOwners(true);
    const hold = emailProvider.holdNext(), wave = owners.runCycle();
    let heldBoundary: Awaited<ReturnType<typeof verifyPerformanceHeldEmailBoundary>>;
    try {
      heldBoundary = await verifyPerformanceHeldEmailBoundary({ owners: () => owners!.diagnostics(), emailActive: () => emailProvider.diagnostics().active,
        pushAccepted: () => pushProvider.diagnostics().accepted, signal: options.signal,
        async idleTransactions() { const result = await options.pool.query<{ amount: number }>(`SELECT count(*)::int AS amount FROM pg_stat_activity WHERE datname=current_database() AND application_name LIKE $1 AND state='idle in transaction'`, [`perf_${options.dataset.runId.replaceAll("-", "")}_%`]); idleTransactions = result.rows[0].amount; return idleTransactions; } });
      progress("held-wave-quiescent", heldBoundary);
    } finally { hold.release(); await wave; }
    const beforeRestart = owners.diagnostics(); await owners.stop();
    progress("restart-default-owners");
    controlledClock.advanceTo(controlledClock.now() + Math.max(emailPolicy.leaseMs, pushPolicy.leaseMs) + 1);
    owners = makeOwners();
    progress("default-policy-drain");
    const processing = await owners.drain();
    options.progress?.({ phase: "processing", completed: pairs.length, total: pairs.length });
    progress("control-validation");
    const pendingControls = await options.pool.query<{ count: number }>(`SELECT (
      (SELECT count(*) FROM push_notification_job WHERE "recipientUserId"=ANY($1::text[]) AND status IN('pending','leased'))+
      (SELECT count(*) FROM email_notification_intent WHERE "recipientUserId"=ANY($1::text[]) AND status IN('pending','processing'))
      )::int AS count`, [source.slice(0, 3).map(item => item.pair.recipientUserId)]);
    pendingControlCount = pendingControls.rows[0].count;
    assert.equal(pendingControls.rows[0].count, 0, "Read, withdrawn or suspended recipients retained permanently pending work.");
    const acceptedControls = await options.pool.query<{ count: number }>(`SELECT (
      (SELECT count(*) FROM push_notification_job WHERE "recipientUserId"=ANY($1::text[]) AND status='completed')+
      (SELECT count(*) FROM email_notification_batch WHERE "recipientUserId"=ANY($1::text[]) AND "sentAt" IS NOT NULL)
      )::int AS count`, [source.slice(0, 3).map(item => item.pair.recipientUserId)]);
    acceptedControlCount = acceptedControls.rows[0].count;
    assert.equal(acceptedControls.rows[0].count, 0, "A read, withdrawn or suspended control was accepted by a fake provider.");
    const consolidation = await options.pool.query<{ intents: number; batches: number }>(`SELECT count(*)::int AS intents,count(DISTINCT "batchId")::int AS batches FROM email_notification_intent WHERE "recipientUserId"=$1 AND "messageId"=ANY($2::uuid[])`, [consolidated.pair.recipientUserId, consolidatedIds]);
    assert.equal(consolidation.rows[0].intents, consolidatedIds.length);
    assert.equal(consolidation.rows[0].batches, 1, "Rapid unread replies were not bound to one consolidated logical email.");
    assert.equal(pushProvider.diagnostics().externalNetworkRequests + emailProvider.diagnostics().externalNetworkRequests, 0);
    assert.equal(emailProvider.diagnostics().ceilingBreaches, 0, "The notification benchmark exhausted its synthetic provider resource budget.");
    assert(pushProvider.diagnostics().maximumActive <= (options.workers ?? 2) * pushPolicy.concurrency);
    assert(emailProvider.diagnostics().maximumActive <= (options.workers ?? 2) * emailPolicy.concurrency);
    const processingMs = performance.now() - processingStarted;
    progress("complete", { idleTransactions, pendingControlCount, acceptedControlCount });
    return { requestedRecipients: requested, distinctRecipients: pairs.length, profile: options.dataset.profile, setupMs, processingMs,
      workerSqlPlans, workerSqlPlanSamplingMs, workerSqlPlanCoverage, workerSqlPlanStatus: workerSqlPlans.every(plan => plan.status === "passed") ? "passed" : "failed",
      physicalProviderSubmissionsPerSecond: (pushProvider.diagnostics().requests + emailProvider.diagnostics().physicalRequests) / Math.max(0.001, processingMs / 1000),
      setupAuthentication: "official-credential-verified-BetterAuth-server-api-outside-measurement", measuredHttpSubmission: false,
      backlogBefore: before, controlledReadCancellation: true, controlledOptOutCancellation: true, controlledSuspension: true,
      consolidation: consolidation.rows[0], syntheticSources: pairs.length + 5,
      providerHeldWithoutDatabaseTransaction: true, crossChannelProgressDuringHold: true, heldBoundary: { ...heldBoundary, emailBatchSize: 1, emailConcurrency: 1, restartEmailPolicy: "default" },
      genuineAbandonedClaims: { email: abandonedEmail.length, push: abandonedPush.length }, restartModel: "fresh-independent-processor-owners-not-OS-crash",
      beforeRestart, processing, pushProvider: pushProvider.diagnostics(), emailProvider: emailProvider.diagnostics(), externalProviderDelivery: false };
  } catch (error) {
    const numeric = (value: unknown) => typeof value === "number" && Number.isFinite(value) || typeof value === "boolean" ? value : undefined;
    const diagnostic = { failedPhase: phase, category: options.signal?.aborted ? "cancelled" : error instanceof assert.AssertionError ? "assertion" : "operation", preparedSources: source.length,
      abandonedClaims: { email: abandonedEmailCount, push: abandonedPushCount }, idleTransactions, pendingControlCount, acceptedControlCount,
      ...(error instanceof assert.AssertionError ? { assertion: { actual: numeric(error.actual), expected: numeric(error.expected) } } : {}),
      owners: owners?.diagnostics(), emailProvider: emailProvider.diagnostics(), pushProvider: pushProvider.diagnostics() };
    try { options.progress?.({ phase: "failed", completed: source.length, total: pairs.length, diagnostic }); } catch { /* Preserve the original failure if the evidence sink is unavailable. */ }
    throw error;
  } finally {
    emailProvider.close(); pushProvider.close();
    const cleanup = await Promise.allSettled([owners?.stop(), ...(suspended ? [options.pool.query('UPDATE "user" SET banned=$2,"banExpires"=$3 WHERE id=$1', [suspended.userId, suspended.banned, suspended.banExpires])] : [])]);
    if (cleanup.some(item => item.status === "rejected")) throw new Error("One or more owned notification-scenario cleanup operations failed.");
  }
}
