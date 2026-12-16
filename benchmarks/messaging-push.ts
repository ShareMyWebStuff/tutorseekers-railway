import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, platform } from "node:os";
import { resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createPushRepository } from "../src/lib/push/repository.js";
import { DEFAULT_PUSH_POLICY, validatePushSigningConfig } from "../shared/server/push-config.js";
import { createPushCredentialCodec } from "../shared/server/push-subscription-security.js";
import { createPushOutboxStore, type PushJob, type PushOutboxStore } from "../shared/server/push-outbox.js";
import { createPushProcessor } from "../shared/server/push-processor.js";
import { createWebPushTransport } from "../shared/server/push-transport.js";
import { messagingActorFor, messagingFixture, seedMessagingMember } from "../tests/messaging-test-helpers.js";
import { createControlledPushProvider } from "../tests/push-test-provider.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "../tests/browser/browser-test-cleanup.js";

const round = (value: number) => Number(value.toFixed(3));
const memory = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
const evidenceDirectory = resolve(__dirname, "../dist/messaging-push-benchmark");
const benchmarkResults: Record<string, unknown>[] = [];
let currentWorkload = "setup";
let planOnlyMode = false;
let continuation: { artifact: string; artifactSha256: string; sourceSnapshot: string; sourceSha256: string; preservedWorkloads: number } | null = null;
let preservedResults = "";
async function stage(name: string) {
  currentWorkload = name; await mkdir(evidenceDirectory, { recursive: true });
  await writeFile(resolve(evidenceDirectory, planOnlyMode ? "plan-progress.json" : "progress.json"), JSON.stringify({ status: "running", currentWorkload, completed: benchmarkResults }, null, 2) + "\n");
  console.log("PUSH_BENCHMARK_STAGE", name);
}
type CapturedQuery = { text: string; values: readonly unknown[] };
function instrument(pool: Pool) {
  let statements = 0;
  const timings = new Map<string, { count: number; totalMs: number; maximumMs: number }>();
  const captured = new Map<string, CapturedQuery>();
  const wrap = <Target extends object>(target: Target): Target => new Proxy(target, { get(owned, property) {
    const value: unknown = Reflect.get(owned, property);
    if (property === "query" && typeof value === "function") return (...args: unknown[]) => {
      statements++;
      const text = typeof args[0] === "string" ? args[0] : "";
      if (/WITH candidates AS/.test(text) && /UPDATE push_notification_job/.test(text)) captured.set("claim", { text, values: Array.isArray(args[1]) ? args[1] : [] });
      if (/SELECT subscription\."credentialsCiphertext"/.test(text)) captured.set("authorization", { text, values: Array.isArray(args[1]) ? args[1] : [] });
      const category = /INSERT INTO push_notification_job/.test(text) ? "enqueue" : /WITH candidates AS/.test(text) ? "claim" : /SELECT subscription\."credentialsCiphertext"/.test(text) ? "authorization" : /WITH owned AS/.test(text) ? "finish" : "other";
      const began = performance.now();
      return (Reflect.apply(value, owned, args) as Promise<unknown>).then((result) => {
        const elapsed = performance.now() - began, previous = timings.get(category) ?? { count: 0, totalMs: 0, maximumMs: 0 };
        timings.set(category, { count: previous.count + 1, totalMs: previous.totalMs + elapsed, maximumMs: Math.max(previous.maximumMs, elapsed) }); return result;
      });
    };
    if (property === "connect" && typeof value === "function") return async () => wrap(await Reflect.apply(value, owned, []) as PoolClient);
    return typeof value === "function" ? value.bind(owned) : value;
  } });
  return { pool: wrap(pool), count: () => statements, captured, timings: () => Object.fromEntries([...timings].map(([name, value]) => [name, { count: value.count, totalMs: round(value.totalMs), meanMs: round(value.totalMs / value.count), maximumMs: round(value.maximumMs) }])) };
}
function nodes(input: unknown): unknown[] {
  if (!input || typeof input !== "object") return [];
  const item = input as Record<string, unknown>;
  return [{ type: item["Node Type"], relation: item["Relation Name"], index: item["Index Name"], estimatedRows: item["Plan Rows"], actualRows: item["Actual Rows"], loops: item["Actual Loops"], sharedHitBlocks: item["Shared Hit Blocks"], sharedReadBlocks: item["Shared Read Blocks"] }, ...(Array.isArray(item.Plans) ? item.Plans.flatMap(nodes) : [])];
}

async function main() {
  const url = new URL(process.env.MESSAGING_TEST_DATABASE_URL ?? "");
  assert(url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.port === "64850" && url.username === "rt012_test" && url.pathname === "/tutorseekers_messaging_test" && !url.search && !url.hash, "This benchmark requires the explicit disposable TS-RT-012 database.");
  const signing = validatePushSigningConfig({ publicKey: process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY ?? "", privateKey: process.env.WEB_PUSH_VAPID_PRIVATE_KEY ?? "", subject: process.env.WEB_PUSH_VAPID_SUBJECT ?? "" });
  const codec = createPushCredentialCodec(process.env.WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY ?? "");
  planOnlyMode = process.argv.length === 3 && process.argv[2] === "--plan-only";
  if (process.argv.length > 2 && !planOnlyMode) {
    const expected = resolve(__dirname, "../dist/ts-rt-012/benchmark-first-two-manifest.json");
    assert(process.argv.length === 4 && process.argv[2] === "--continue-first-two" && resolve(process.argv[3]) === expected, "Use only the explicit pinned TS-RT-012 benchmark continuation.");
    const pin = JSON.parse(await readFile(expected, "utf8")) as { version: number; task: string; artifact: string; artifactSha256: string; sourceSnapshot: string; sourceSha256: string; completedWorkloads: number };
    assert(pin.version === 1 && pin.task === "TS-RT-012" && pin.completedWorkloads === 2 && pin.artifact === "dist/ts-rt-012/benchmark-diagnostic-initial/failure.json" && pin.sourceSnapshot === "dist/ts-rt-012/benchmark-diagnostic-initial/messaging-push.original.ts");
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const artifact = await readFile(resolve(__dirname, "..", pin.artifact)); assert.equal(hash(artifact), pin.artifactSha256);
    assert.equal(hash(await readFile(resolve(__dirname, "..", pin.sourceSnapshot))), pin.sourceSha256);
    const previous = JSON.parse(artifact.toString("utf8")) as { completed: Record<string, unknown>[] };
    assert.equal(previous.completed.length, 2);
    for (let index = 0; index < 2; index++) {
      const record = previous.completed[index], jobs = index === 0 ? 1000 : 10000;
      const provider = record.provider as { requests: number; accepted: number; encryptedVerified: number; vapidVerified: number; maximumActive: number; externalNetworkRequests: number };
      assert(record.name === (index === 0 ? "1000-pending-jobs-one-consumer" : "10000-pending-jobs-four-consumers") && record.pendingJobs === jobs && provider.requests === jobs && provider.accepted === jobs && provider.encryptedVerified === jobs && provider.vapidVerified === jobs && provider.externalNetworkRequests === 0 && provider.maximumActive === (index === 0 ? 4 : 16));
    }
    benchmarkResults.push(...previous.completed); preservedResults = JSON.stringify(previous.completed);
    continuation = { artifact: pin.artifact, artifactSha256: pin.artifactSha256, sourceSnapshot: pin.sourceSnapshot, sourceSha256: pin.sourceSha256, preservedWorkloads: 2 };
    console.log("PUSH_BENCHMARK_CONTINUATION", "Preserving two immutable actual workloads; executing remaining seven in a fresh owned schema.");
  }
  const fixture = await messagingFixture(undefined, { maxConnections: 12, statementTimeoutMs: 60_000 });
  const workers: ReturnType<typeof createPushProcessor>[] = [];
  const providers: ReturnType<typeof createControlledPushProvider>[] = [];
  return withBrowserCleanup(async () => {
    const counted = instrument(fixture.pool);
    const results = benchmarkResults;
    let offset = 0;
    const now = () => Date.now() + offset;
    const store = createPushOutboxStore(counted.pool);
    const moveToNext = async () => {
      const value = (await fixture.pool.query<{ due: Date | null }>(`SELECT min(CASE WHEN status='leased' THEN "leaseUntil" ELSE "availableAt" END) AS due FROM push_notification_job WHERE status IN('pending','leased')`)).rows[0].due;
      if (value) offset = Math.max(offset, value.getTime() - Date.now() + 2);
    };
    const processor = (provider: ReturnType<typeof createControlledPushProvider>, ownerStore: PushOutboxStore = store) => {
      const worker = createPushProcessor({ store: ownerStore, codec, transport: createWebPushTransport(signing, { sender: provider.send }), policy: DEFAULT_PUSH_POLICY, now, random: () => 0 }); workers.push(worker); return worker;
    };
    const dataset = async (conversations: number, devices: number, existingProvider?: ReturnType<typeof createControlledPushProvider>) => {
      const provider = existingProvider ?? createControlledPushProvider(signing.publicKey, signing.subject, { retainPayloads: 0 }); if (!existingProvider) providers.push(provider);
      const sender = await seedMessagingMember(fixture.pool), recipient = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      // Authentication remains authoritative while controlled notification-clock
      // advancement is used for retry/lease tests, rather than expiring sessions.
      await fixture.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'2 days\' WHERE id=ANY($1::text[])', [[sender.sessionId, recipient.sessionId]]);
      const senderActor = await messagingActorFor(sender), recipientActor = await messagingActorFor(recipient);
      const subscriptions = createPushRepository(counted.pool, { configured: true, vapidPublicKey: signing.publicKey, codec });
      const setting = await subscriptions.preference(recipientActor, { browserNotificationsEnabled: true, version: "0" });
      for (let device = 0; device < devices; device++) await subscriptions.register(recipientActor, { deviceId: randomUUID(), expectedGeneration: null, version: setting.version, subscription: provider.createReceiver() });
      const repository = createMessagingRepository(counted.pool, { pushNotifications: { enabled: true, policy: DEFAULT_PUSH_POLICY } });
      const ids: string[] = [], createLatencies: number[] = [];
      const creationStart = performance.now(), beforeQueries = counted.count();
      for (let index = 0; index < conversations; index++) {
        const began = performance.now(); const created = await repository.createConversation(senderActor, { tutorUserId: recipient.userId, subject: "Synthetic push benchmark", initialMessage: "Synthetic authorised benchmark body.", clientMessageId: randomUUID() });
        ids.push(created.conversation.id); createLatencies.push(performance.now() - began);
      }
      const amount = (await fixture.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM push_notification_job WHERE "recipientUserId"=$1 AND status=\'pending\'', [recipient.userId])).rows[0].amount;
      assert.equal(amount, conversations * devices);
      return { provider, repository, subscriptions, senderActor, recipientActor, recipient, ids, devices, creationMs: performance.now() - creationStart, creationQueries: counted.count() - beforeQueries, createLatencies };
    };
    const drain = async (owners: readonly ReturnType<typeof createPushProcessor>[]) => {
      let cycles = 0;
      while ((await store.statistics(now())).pending > 0) {
        assert(++cycles <= 10_000, "The bounded benchmark did not drain its notification queue.");
        await moveToNext(); await Promise.all(owners.map((worker) => worker.runOnce()));
      }
      return cycles;
    };
    const processDataset = async (name: string, conversations: number, devices: number, consumers: number) => {
      await stage(name);
      const data = await dataset(conversations, devices); const owners = Array.from({ length: consumers }, () => processor(data.provider));
      const beforeHeap = memory(), beforeQueries = counted.count(), began = performance.now();
      await moveToNext();
      const initial = (await fixture.pool.query<{ pending: number; eligible: number; lastDue: Date }>('SELECT count(*)::int AS pending,count(*) FILTER(WHERE "availableAt"<=GREATEST($2::timestamptz,clock_timestamp()))::int AS eligible,max("availableAt") AS "lastDue" FROM push_notification_job WHERE "recipientUserId"=$1 AND status=\'pending\'', [data.recipient.userId, new Date(now())])).rows[0];
      assert.equal(initial.pending, conversations * devices);
      offset = Math.max(offset, initial.lastDue.getTime() - Date.now() + 2);
      const ready = (await fixture.pool.query<{ eligible: number }>('SELECT count(*)::int AS eligible FROM push_notification_job WHERE "recipientUserId"=$1 AND status=\'pending\' AND "availableAt"<=GREATEST($2::timestamptz,clock_timestamp())', [data.recipient.userId, new Date(now())])).rows[0].eligible;
      assert.equal(ready, conversations * devices, "The measured first wave did not start from its actual fully due backlog.");
      // Bounded controlled holds make the admitted physical concurrency visible;
      // no real provider latency or capacity is inferred from this fixture.
      const holds = Array.from({ length: consumers * DEFAULT_PUSH_POLICY.concurrency }, () => data.provider.holdNext());
      const firstCycles = Promise.all(owners.map((worker) => worker.runOnce()));
      const deadline = performance.now() + 10_000;
      while (data.provider.diagnostics().active < holds.length) { assert(performance.now() < deadline, "The controlled consumers did not establish their bounded first wave."); await new Promise<void>((done) => setImmediate(done)); }
      for (const hold of holds) hold.release(); await firstCycles;
      const cycles = await drain(owners);
      const elapsed = performance.now() - began, expected = conversations * devices;
      assert.equal(data.provider.diagnostics().accepted, expected); assert.equal(data.provider.diagnostics().requests, expected);
      assert(data.provider.diagnostics().maximumActive <= consumers * DEFAULT_PUSH_POLICY.concurrency);
      results.push({ name, pendingJobs: expected, distinctRecipients: 1, devicesPerRecipient: devices, consumers, creationMs: round(data.creationMs), creationStatements: data.creationQueries,
        processingMs: round(elapsed), jobsPerSecond: round(expected / (elapsed / 1000)), processingStatements: counted.count() - beforeQueries, cycles, initialDueJobs: initial.eligible, fullyDueJobsBeforeControlledWave: ready, controlledClockOnly: true, heapDeltaBytes: memory() - beforeHeap, provider: data.provider.diagnostics() });
      await Promise.all(owners.map((worker) => worker.stop()));
    };

    if (planOnlyMode) {
      await stage("representative-10000-row-plans-and-storage-only");
      const data = await dataset(1000, 10);
      await fixture.pool.query("ANALYZE push_notification_job; ANALYZE push_subscription; ANALYZE conversation; ANALYZE conversation_participant; ANALYZE message");
      const last = (await fixture.pool.query<{ due: Date }>('SELECT max("availableAt") AS due FROM push_notification_job')).rows[0].due;
      offset = Math.max(offset, last.getTime() - Date.now() + 2);
      const claimed = await store.claim(now(), { ...DEFAULT_PUSH_POLICY, batchSize: 4 }); assert.equal(claimed.length, 4);
      assert(await store.authorize(claimed[0], now(), DEFAULT_PUSH_POLICY));
      assert(counted.captured.has("claim") && counted.captured.has("authorization"), "The plan fixture did not capture both exact production queries.");
      const plans: Record<string, unknown> = {};
      const client = await fixture.pool.connect();
      try {
        await client.query("BEGIN");
        for (const [name, query] of counted.captured) {
          const result = await client.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query.text}`, [...query.values]);
          const plan = (result.rows[0]["QUERY PLAN"] as { Plan: unknown; "Planning Time": number; "Execution Time": number }[])[0];
          plans[name] = { type: "actual-analyze-rolled-back", planningMs: plan["Planning Time"], executionMs: plan["Execution Time"], nodes: nodes(plan.Plan) };
        }
      } finally { await client.query("ROLLBACK"); client.release(); }
      const storage = (await fixture.pool.query(`SELECT (SELECT count(*) FROM push_notification_job)::int AS jobs,(SELECT count(*) FROM push_subscription)::int AS subscriptions,pg_total_relation_size('push_notification_job')::text AS "jobRelationBytes",pg_total_relation_size('push_subscription')::text AS "subscriptionRelationBytes"`)).rows[0];
      assert(storage.jobs === 10_000 && storage.subscriptions === 10); assert.equal(data.provider.diagnostics().requests, 0);
      const report = { status: "passed", planningOnly: true, countsAsAdditionalMeasuredWorkload: false, productionCapacityClaim: false, benchmarkSourceSha256: createHash("sha256").update(await readFile(__filename)).digest("hex"),
        actualConversations: 1000, actualDeviceSubscriptions: 10, actualJobRows: 10_000, genuineCanonicalMessageTransactions: 1000, creationMs: round(data.creationMs), providerRequests: 0, providerDeliveriesReplayed: false, plans, storage };
      await writeFile(resolve(evidenceDirectory, "large-plans-and-storage.json"), JSON.stringify(report, null, 2) + "\n");
      await writeFile(resolve(evidenceDirectory, "plan-progress.json"), JSON.stringify({ status: "passed", actualJobRows: 10_000, providerRequests: 0 }, null, 2) + "\n");
      console.log(JSON.stringify({ planningOnly: true, actualJobRows: 10_000, providerRequests: 0, result: "dist/messaging-push-benchmark/large-plans-and-storage.json" })); return;
    }

    if (!continuation) {
      await processDataset("1000-pending-jobs-one-consumer", 1000, 1, 1);
      await processDataset("10000-pending-jobs-four-consumers", 1000, 10, 4);
    }
    await processDataset("multiple-subscriptions-per-recipient", 25, 3, 2);

    {
      await stage("rapid-message-burst-consolidation");
      const data = await dataset(1, 3); const began = performance.now(), before = counted.count();
      for (let index = 0; index < 100; index++) await data.repository.sendMessage(data.senderActor, { conversationId: data.ids[0], body: "Synthetic rapid incoming message.", clientMessageId: randomUUID() });
      const queued = (await fixture.pool.query<{ amount: number; bounded: boolean }>('SELECT count(*)::int AS amount,bool_and("availableAt"<="createdAt"+$2::double precision*interval \'1 millisecond\') AS bounded FROM push_notification_job WHERE "recipientUserId"=$1 AND status=\'pending\'', [data.recipient.userId, DEFAULT_PUSH_POLICY.consolidationMs])).rows[0];
      assert(queued.amount === 3 && queued.bounded);
      const owner = processor(data.provider); await drain([owner]); assert.equal(data.provider.diagnostics().accepted, 3);
      results.push({ name: "rapid-message-burst-consolidation", committedMessages: 101, queuedJobs: 3, devices: 3, originalDeadlineBounded: true, elapsedMs: round(performance.now() - began), statements: counted.count() - before, provider: data.provider.diagnostics() }); await owner.stop();
    }
    {
      await stage("large-invalid-subscription-backlog");
      const provider = createControlledPushProvider(signing.publicKey, signing.subject, { retainPayloads: 0 }); providers.push(provider);
      const recipients: string[] = [];
      for (let account = 0; account < 100; account++) { const data = await dataset(1, 10, provider); recipients.push(data.recipient.userId); }
      const owner = processor(provider);
      provider.queue(...Array.from({ length: 1000 }, (_, index) => ({ statusCode: index % 2 ? 410 : 404 })));
      const began = performance.now(), before = counted.count(); await drain([owner]);
      const active = (await fixture.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM push_subscription WHERE "userId"=ANY($1::text[]) AND "revokedAt" IS NULL', [recipients])).rows[0].amount;
      assert.equal(active, 0); assert.equal(provider.diagnostics().accepted, 0); assert.equal(provider.diagnostics().requests, 1000);
      results.push({ name: "large-invalid-subscription-backlog", pendingJobs: 1000, distinctRecipients: 100, distinctInvalidDevices: 1000, activeDevicesAfter: active, elapsedMs: round(performance.now() - began), statements: counted.count() - before, provider: provider.diagnostics() }); await owner.stop();
    }
    {
      await stage("provider-rate-limits-and-temporary-outage");
      const data = await dataset(100, 1), owner = processor(data.provider);
      data.provider.queue(...Array.from({ length: 100 }, () => ({ statusCode: 429, retryAfter: "2" })), ...Array.from({ length: 100 }, () => ({ statusCode: 503 })));
      const began = performance.now(), before = counted.count(); await drain([owner]);
      assert.equal(data.provider.diagnostics().accepted, 100); assert.equal(data.provider.diagnostics().requests, 300);
      results.push({ name: "provider-rate-limits-and-temporary-outage", jobs: 100, exactAttempts: 300, retryAfterSeconds: 2, controlledClockOnly: true, elapsedMs: round(performance.now() - began), statements: counted.count() - before, provider: data.provider.diagnostics() }); await owner.stop();
    }
    {
      await stage("worker-interruption-and-expired-lease-recovery");
      const data = await dataset(100, 1); const oldJobs: PushJob[] = [];
      const observed: PushOutboxStore = { ...store, async claim(moment, policy) { const jobs = await store.claim(moment, policy); oldJobs.push(...jobs); return jobs; } };
      const obsolete = processor(data.provider, observed); await moveToNext(); const holds = Array.from({ length: 4 }, () => data.provider.holdNext()); const interrupted = obsolete.runOnce();
      const deadline = performance.now() + 10_000;
      while (data.provider.diagnostics().active !== 4) { assert(performance.now() < deadline, "The interruption fixture did not reach its bounded active wave."); await new Promise<void>((done) => setImmediate(done)); }
      await obsolete.stop(); await interrupted; for (const hold of holds) hold.release();
      const began = performance.now(), replacement = processor(data.provider); await drain([replacement]);
      assert.equal(data.provider.diagnostics().accepted, 100); assert.equal(await store.finish(oldJobs[0], { status: "completed" }, now(), DEFAULT_PUSH_POLICY), false);
      results.push({ name: "worker-interruption-and-expired-lease-recovery", jobs: 100, interruptedPhysicalRequests: 4, allJobsAcceptedAfterRecovery: true, staleOwnerRejected: true, controlledClockOnly: true, leaseRecoveryProcessingMs: round(performance.now() - began), provider: data.provider.diagnostics() }); await replacement.stop();
    }
    {
      await stage("additional-message-transaction-overhead");
      const data = await dataset(1, 3);
      const disabled = createMessagingRepository(counted.pool, { pushNotifications: { enabled: false } });
      const samples: { enabled: boolean; milliseconds: number }[] = [];
      for (const enabled of [false, true]) for (let index = 0; index < 30; index++) {
        const began = performance.now(); await (enabled ? data.repository : disabled).sendMessage(data.senderActor, { conversationId: data.ids[0], body: "Synthetic transaction overhead sample.", clientMessageId: randomUUID() }); samples.push({ enabled, milliseconds: performance.now() - began });
      }
      const medians = [false, true].map((enabled) => { const values = samples.filter((item) => item.enabled === enabled).map((item) => item.milliseconds).sort((a, b) => a - b); return { enabled, samples: values.length, medianMs: round((values[14] + values[15]) / 2), p95Ms: round(values[Math.ceil(values.length * .95) - 1]) }; });
      assert.equal(data.provider.diagnostics().requests, 0);
      results.push({ name: "additional-message-transaction-overhead", sequentialUnpairedSamples: true, medians, medianDifferenceMs: round(medians[1].medianMs - medians[0].medianMs), externalCallsInsideTransactions: 0, jobMailboxes: 3 });
      const current = await data.subscriptions.get(data.recipientActor); await data.subscriptions.disableAll(data.recipientActor, current.version);
    }
    {
      await stage("bounded-notification-retention-cleanup");
      const data = await dataset(100, 1), owner = processor(data.provider); await drain([owner]); await owner.stop();
      const business = async () => (await fixture.pool.query(`SELECT (SELECT count(*) FROM message)::text AS messages,(SELECT count(*) FROM conversation)::text AS conversations,(SELECT count(*) FROM conversation_participant)::text AS participants,(SELECT count(*) FROM "user")::text AS users,(SELECT count(*) FROM session)::text AS sessions,(SELECT count(*) FROM account_presence_preference)::text AS preferences,(SELECT count(*) FROM messaging_sync_change)::text AS journal`)).rows[0];
      const before = await business();
      await fixture.pool.query('UPDATE push_notification_job SET "processedAt"=clock_timestamp()-interval \'15 days\' WHERE "recipientUserId"=$1', [data.recipient.userId]);
      await fixture.pool.query('UPDATE push_subscription SET "revokedAt"=clock_timestamp()-interval \'8 days\' WHERE "userId"=$1', [data.recipient.userId]);
      const began = performance.now(), beforeQueries = counted.count(); await store.maintain(now(), DEFAULT_PUSH_POLICY);
      assert.deepEqual(await business(), before);
      assert.equal((await fixture.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM push_notification_job WHERE "recipientUserId"=$1', [data.recipient.userId])).rows[0].amount, 0);
      results.push({ name: "bounded-notification-retention-cleanup", expiredCompletedJobs: 100, revokedDevices: 1, cleanupMs: round(performance.now() - began), statements: counted.count() - beforeQueries, genuineApplicationRecordCountsUnchanged: true });
    }

    assert.equal(results.length, 9);
    if (continuation) assert.equal(JSON.stringify(results.slice(0, 2)), preservedResults, "A preserved measured workload was modified by the continuation.");
    const plans: Record<string, unknown> = {};
    for (const [name, query] of counted.captured) {
      const result = await fixture.pool.query(`EXPLAIN (FORMAT JSON) ${query.text}`, [...query.values]);
      const plan = (result.rows[0]["QUERY PLAN"] as { Plan: unknown }[])[0]; plans[name] = { type: "estimated-plan-no-mutation", nodes: nodes(plan.Plan) };
    }
    const storage = (await fixture.pool.query(`SELECT (SELECT count(*) FROM push_notification_job)::int AS jobs,(SELECT count(*) FROM push_subscription)::int AS subscriptions,pg_total_relation_size('push_notification_job')::text AS "jobRelationBytes",pg_total_relation_size('push_subscription')::text AS "subscriptionRelationBytes"`)).rows[0];
    const acceptedSamples = providers.reduce((total, provider) => total + provider.diagnostics().encryptedBytes, 0), requests = providers.reduce((total, provider) => total + provider.diagnostics().encryptedVerified, 0);
    const averageEncryptedBytes = requests ? acceptedSamples / requests : 0;
    const report = { synthetic: true, externalProviderDelivery: false, productionCapacityClaim: false, continuation, benchmarkSourceSha256: createHash("sha256").update(await readFile(__filename)).digest("hex"), representativePlansArtifact: continuation ? "dist/messaging-push-benchmark/large-plans-and-storage.json" : null,
      storageAndEstimatedPlansScope: continuation ? "Fresh continuation schema for workloads3–9; first two original measured datasets were independently cleaned and their exact metrics remain hash-pinned. Separate plan-only 10000-job fixture is required for representative large storage/plans." : "All nine workloads in one independently cleaned schema.",
      observedQueryTimingsScope: continuation ? "This continuation execution only, workloads3–9." : "All nine workloads.", runtime: { node: process.version, platform: platform(), logicalCpus: cpus().length }, policy: DEFAULT_PUSH_POLICY,
      measured: results, observedQueryEndToEndTimings: counted.timings(), estimatedPlans: plans, measuredStorage: storage,
      estimates: { assumptions: "Five generic notifications per active device per day; encrypted payload bytes only, excluding HTTP/TLS, retries and provider overhead. Registered users are not active subscribers.",
        volumes: [1000, 10000, 100000].map((devices) => ({ activeDevices: devices, notificationsPerDay: devices * 5, encryptedPayloadBytesPerDay: Math.ceil(devices * 5 * averageEncryptedBytes) })) },
      cleanup: "The owned random schema and pool are closed independently before successful process completion." };
    await mkdir(evidenceDirectory, { recursive: true }); await writeFile(resolve(evidenceDirectory, "results.json"), JSON.stringify(report, null, 2) + "\n");
    await writeFile(resolve(evidenceDirectory, "progress.json"), JSON.stringify({ status: "passed", completed: results }, null, 2) + "\n");
    console.log(JSON.stringify({ workloads: results.length, preservedWorkloads: continuation ? 2 : 0, executedWorkloads: continuation ? 7 : 9, controlledProviderRequestsThisExecution: requests, externalNetworkRequests: 0, result: "dist/messaging-push-benchmark/results.json" }));
  }, [
    { name: "push benchmark workers", run: () => cleanupBrowserFixture(workers.map((worker) => ({ name: "push benchmark worker", run: () => worker.stop() }))) },
    { name: "push benchmark controlled providers", run: () => { for (const provider of providers) provider.close(); } },
    { name: "push benchmark database fixture", run: () => fixture.close() },
  ]);
}

void main().catch(async (error: unknown) => {
  const diagnostic = { status: "failed", currentWorkload, category: error instanceof Error ? error.name : "Error", completed: benchmarkResults,
    stackLocations: error instanceof Error ? error.stack?.split("\n").filter((line) => /^\s+at /.test(line)).slice(0, 8) : [],
    sqlState: error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : null };
  await mkdir(evidenceDirectory, { recursive: true }); await writeFile(resolve(evidenceDirectory, planOnlyMode ? "plan-failure.json" : "failure.json"), JSON.stringify(diagnostic, null, 2) + "\n");
  console.error("Push benchmark failed:", diagnostic.category, currentWorkload); process.exitCode = 1;
});
