import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { betterAuth } from "better-auth";
import type { Pool, PoolClient } from "pg";
import type { DatasetHandle } from "./context.js";
import { assertOwnedSchema } from "./safety.js";
import { collectPerformanceSqlPlans, createPerformanceQueryCapture, type PerformanceSqlMetric, type PerformanceSqlPlan } from "./sql-plans.js";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver, getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingReceipts } from "../../src/lib/messaging/receipts.js";
import { createReceiptProofCodec } from "../../src/lib/messaging/receipt-proof.js";
import { createMessagingRecovery } from "../../src/lib/messaging/recovery.js";
import { createMessagingSyncCursorCodec } from "../../src/lib/messaging/sync-cursor.js";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store.js";

const storageRelations = ["user", "account", "session", "rateLimit", "messaging_identity", "messaging_profile", "guardian_student", "user_block", "conversation", "conversation_participant", "message", "account_presence_preference", "messaging_sync_state", "messaging_sync_change", "conversation_receipt", "push_subscription", "push_notification_job", "email_notification_recipient", "email_notification_intent", "email_notification_batch", "email_notification_suppression", "email_notification_webhook_event",
  "user_pkey", "account_pkey", "session_pkey", "session_userId_idx", "account_userId_idx", "messaging_identity_pkey", "messaging_identity_userId_key", "messaging_profile_pkey", "guardian_student_active_pair_idx", "guardian_student_student_status_idx", "user_block_pkey", "user_block_reverse_idx", "conversation_pkey", "conversation_latest_idx", "conversation_participant_pkey", "conversation_participant_identity_status_idx", "message_pkey", "message_conversation_sequence_key", "message_sender_client_key_idx", "messaging_sync_state_pkey", "messaging_sync_change_pkey", "messaging_sync_change_retention_idx", "conversation_receipt_pkey", "conversation_receipt_identity_idx", "push_subscription_active_user_idx", "push_job_available_idx", "push_job_lease_idx", "push_job_expiry_idx", "push_job_recipient_idx", "push_job_retention_idx", "email_recipient_due_idx", "email_batch_active_recipient_idx", "email_batch_recipient_frequency_idx", "email_batch_retention_idx", "email_batch_lease_idx", "email_batch_uncertain_time_idx", "email_intent_recipient_pending_idx", "email_intent_pending_due_idx", "email_intent_batch_idx", "email_intent_message_idx", "email_intent_retention_idx", "email_intent_reason_idx", "email_webhook_provider_idx", "email_webhook_retention_idx"] as const;
export type PerformanceStorageRelation = Readonly<{ name: typeof storageRelations[number]; isIndex: boolean; relationBytes: number; totalBytes: number; indexBytes: number; estimatedRows: number }>;
export type PerformanceSqlCoverage = Readonly<{ area: string; status: "sampled" | "not-sampled"; boundary: string }>;
export type PerformanceSqlScenarioResult = Readonly<{
  kind: "internal-authenticated-sql"; httpCapacityClaim: false; status: "passed" | "failed"; elapsedMs: number;
  counts: Readonly<{ users: number; conversations: number; messages: number }>;
  authentication: Readonly<{ actors: number; elapsedMs: number; sessionsCleaned: true }>;
  rawPrivateUnreadCandidateMessages: number; unreadCandidateBoundary: string;
  operations: readonly PerformanceSqlMetric[]; plans: readonly PerformanceSqlPlan[]; sourceSqlFingerprints: readonly string[];
  postgres: Readonly<Record<string, number>>;
  storage: Readonly<{ relations: readonly PerformanceStorageRelation[]; allOwnedTableBytes: number; allOwnedIndexBytes: number; ownedTablesWithoutAnalyze: number }>;
  coverage: readonly PerformanceSqlCoverage[];
}>;

/** Used only around deliberate fixture writes; every repository COMMIT becomes ROLLBACK. */
function rollbackOnly(pool: Pool): Pool {
  return new Proxy(pool, { get(target, property) {
    const value: unknown = Reflect.get(target, property);
    if (property === "connect") return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, key) {
        const method: unknown = Reflect.get(owned, key);
        if (key === "query" && typeof method === "function") return (...args: unknown[]) => Reflect.apply(method, owned, typeof args[0] === "string" && /^\s*COMMIT\s*;?\s*$/i.test(args[0]) ? ["ROLLBACK"] : args);
        return typeof method === "function" ? method.bind(owned) : method;
      } }) as PoolClient;
    };
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

/** Caller owns setup/ANALYZE, exclusive DB execution, source pins and pool cleanup. */
export async function runPerformanceSqlScenario(options: Readonly<{ pool: Pool; handle: DatasetHandle; signal?: AbortSignal; includeWriteSamples?: boolean }>): Promise<PerformanceSqlScenarioResult> {
  const { pool, handle, signal } = options, began = performance.now(), schema = handle.owner.schema;
  signal?.throwIfAborted(); await assertOwnedSchema(pool, handle.owner);
  const scope = (await pool.query<{ schema: string; replicationRole: string }>(`SELECT current_schema() AS schema,current_setting('session_replication_role') AS "replicationRole"`)).rows[0];
  assert(scope?.schema === schema && scope.replicationRole === "origin", "SQL sampling requires its owned original-trigger schema.");
  const baseURL = "http://127.0.0.1:3100", auth = betterAuth(createAuthOptions({ database: pool, baseURL, secret: handle.secret }));
  const sessions: Headers[] = []; let authenticationMs = 0;
  let output: Omit<PerformanceSqlScenarioResult, "authentication"> | undefined;
  try {
    const signIn = async (userId: string) => {
      signal?.throwIfAborted(); const member = handle.dataset.actors.find(actor => actor.userId === userId);
      assert(member, "A sampled synthetic credential is unavailable.");
      const started = performance.now();
      const response = await auth.api.signInEmail({ headers: new Headers({ origin: baseURL }), body: { email: member.email, password: handle.password }, asResponse: true });
      assert(response.status === 200, "The genuine synthetic credential check failed."); await response.arrayBuffer();
      const headers = new Headers({ cookie: response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ") }); sessions.push(headers);
      const resolve = createMessagingActorResolver(requestHeaders => auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } }));
      const actor = await resolve(headers); authenticationMs += performance.now() - started; return actor;
    };
    const actor = await signIn(handle.dataset.hotConversation.senderUserId), guardian = await signIn(handle.dataset.controls.guardian.userId), outsider = await signIn(handle.dataset.controls.outsider.userId);
    const identity = getMessagingActorIdentity(actor), capture = createPerformanceQueryCapture(pool, { maxQueries: options.includeWriteSamples ? 384 : 512 });
    const views = createMessagingViews(capture.pool), repository = createMessagingRepository(capture.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
    const receipts = createMessagingReceipts(capture.pool, createReceiptProofCodec(handle.secret)), recovery = createMessagingRecovery(capture.pool, { secret: handle.secret });
    const notifications = createMessagingNotificationStore(capture.pool), hotId = handle.dataset.hotConversation.id;
    const sample = async <Result>(label: string, operation: () => Promise<Result>) => { signal?.throwIfAborted(); return capture.run(label, operation); };
    const list = await sample("list-all", () => views.listConversations(actor, { search: "", folder: "all", limit: 30 }));
    assert(list.items.length > 0, "The current fixture has no authorized inbox entries.");
    await sample("list-unread", () => views.listConversations(actor, { search: "", folder: "unread", limit: 30 }));
    await sample("list-search", () => views.listConversations(actor, { search: "performance", folder: "all", limit: 30 }));
    await sample("list-archived", () => views.listConversations(actor, { search: "", folder: "archived", limit: 30 }));
    if (list.nextCursor) await sample("list-older", () => views.listConversations(actor, { search: "", folder: "all", limit: 30, cursor: list.nextCursor! }));
    const latest = await sample("history-latest", () => views.listMessages(actor, hotId, { limit: 50 }));
    if (latest.nextCursor) await sample("history-older", () => views.listMessages(actor, hotId, { limit: 50, beforeSequence: latest.nextCursor! }));
    const boundary = latest.items[0]?.sequence;
    if (boundary) await sample("history-incremental", () => views.listMessages(actor, hotId, { limit: 50, afterSequence: boundary }));
    await sample("unread-total", () => repository.getUnreadCounts(actor));
    await sample("unread-conversation", () => repository.getConversationUnreadCount(actor, hotId));
    await sample("conversation-summary", () => views.getConversationSummary(actor, hotId, ""));
    await sample("recipients", () => views.searchRecipients(actor, { search: "Synthetic", limit: 10 }));
    const allowed = await sample("guardian-draft-access", () => views.draftAccess(guardian, [handle.dataset.controls.supervisedConversationId]));
    const denied = await sample("outsider-draft-access", () => views.draftAccess(outsider, [hotId]));
    assert(allowed.items[0]?.canRead === true && denied.items[0]?.canRead === false, "SQL samples did not preserve current safeguarding boundaries.");
    const ids = [hotId, ...list.items.filter(item => item.id !== hotId).map(item => item.id)].slice(0, 50);
    await sample("receipts-projection", () => receipts.projection(actor, { conversationIds: ids, window: { conversationId: hotId, fromSequence: latest.items[0]?.sequence ?? "1", toSequence: latest.items.at(-1)?.sequence ?? "1" } }));
    const initial = await sample("recovery-initial", () => recovery.read(actor, { version: 2, limit: 100 }));
    await sample("recovery-empty", () => recovery.read(actor, { version: 2, limit: 100, cursor: initial.nextCursor }));
    const head = (await pool.query<{ version: string; retainedThrough: string }>('SELECT version::text,"retainedThrough"::text FROM messaging_sync_state WHERE "userId"=$1', [identity.userId])).rows[0];
    const sampledRecoveryJournal = !!head && BigInt(head.version) > BigInt(head.retainedThrough);
    if (sampledRecoveryJournal) {
      const cursor = createMessagingSyncCursorCodec(handle.secret).encode(identity, { position: BigInt(head.retainedThrough), upper: BigInt(head.version) });
      await sample("recovery-journal-page", () => recovery.read(actor, { version: 2, limit: 100, cursor }));
    }
    const newest = latest.items.at(-1);
    if (newest) await sample("notification-message", () => notifications.messageCreatedState(hotId, newest.id));
    await sample("typing-permission", () => notifications.typingState(hotId, identity.userId, identity.sessionId));
    await sample("presence-permission", () => notifications.presenceState(ids, identity.userId, identity.sessionId));
    const readCandidate = list.items.find(item => item.unreadCount === "0");
    let sampledReadNotification = false;
    if (readCandidate) {
      const summary = await sample("read-candidate-summary", () => views.getConversationSummary(actor, readCandidate.id, ""));
      if (summary.conversation.lastReadSequence !== "0") { await sample("notification-private-read", () => notifications.messageReadState(readCandidate.id, identity.userId, summary.conversation.lastReadSequence)); sampledReadNotification = true; }
    }
    const coverage: PerformanceSqlCoverage[] = [
      { area: "inbox-summary-search-unread", status: "sampled", boundary: "Actual policy-checked Views/repository queries; single internal samples, not HTTP latency percentiles." },
      { area: "history-keyset", status: "sampled", boundary: latest.nextCursor ? "Latest, older and incremental pages of the current authorized history." : "The selected small history has no older page; medium/large fixtures provide the long-history case." },
      { area: "history-older-page", status: latest.nextCursor ? "sampled" : "not-sampled", boundary: latest.nextCursor ? "A real before-sequence cursor returned by the latest page." : "Current selected history fits one page; no older-page execution is claimed." },
      { area: "inbox-older-page", status: list.nextCursor ? "sampled" : "not-sampled", boundary: list.nextCursor ? "A real next-conversation cursor returned by the first page." : "Current inbox fits one page; no older-inbox execution is claimed." },
      { area: "receipts-recovery", status: "sampled", boundary: "Current receipt projection plus initial, empty and available journal-page recovery; no receipt mutation or browser application proof claimed." },
      { area: "recovery-journal-page", status: sampledRecoveryJournal ? "sampled" : "not-sampled", boundary: sampledRecoveryJournal ? "Official cursor codec bound to the real session and current retained journal floor; production recovery rechecks every returned scope." : "No retained journal entries exist for the current actor." },
      { area: "realtime-metadata", status: "sampled", boundary: "Actual message, typing and presence metadata lookups; this does not measure Socket.IO propagation or cross-instance activity." },
      { area: "private-read-notification", status: sampledReadNotification ? "sampled" : "not-sampled", boundary: sampledReadNotification ? "Actual currently read fixture state." : "No current read-position fixture was available; no successful-state plan is claimed." },
      { area: "worker-claim-lease-final-authority", status: "not-sampled", boundary: "Separate controlled notification-worker workload owns queue claiming, leases, provider latency and backlog recovery." },
      { area: "delivery-receipt-write", status: "not-sampled", boundary: "Requires controlled issued receipt proofs; separate authenticated reliability/receipt tests own this boundary." },
    ];
    if (options.includeWriteSamples) {
      const rolled = createPerformanceQueryCapture(rollbackOnly(pool), { maxQueries: 128 });
      const mutableViews = createMessagingViews(rolled.pool), mutableRepository = createMessagingRepository(rolled.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
      await rolled.run("rollback-rate-limit", () => mutableViews.rateLimit(actor, "browse", 180));
      if (newest) await rolled.run("rollback-private-read", () => mutableRepository.advanceReadPosition(actor, { conversationId: hotId, sequence: newest.sequence }));
      await rolled.run("rollback-send", () => mutableRepository.sendMessage(actor, { conversationId: hotId, body: "Synthetic TS-RT-014 rolled-back plan sample.", clientMessageId: randomUUID() }));
      await rolled.run("rollback-archive", () => mutableRepository.archiveConversation(actor, { conversationId: hotId, archived: true }));
      const writePlans = await collectPerformanceSqlPlans(pool, rolled, { schema, signal });
      coverage.push({ area: "send-read-rate-archive", status: "sampled", boundary: "Actual authorized mutations executed only in rollback-only transactions. Write statements have estimated EXPLAIN plans; no EXPLAIN ANALYZE write-cost claim or committed message/provider work." });
      // Keep the two bounded captures separate until their sanitized results
      // are collected; private SQL/values never enter the returned report.
      const readPlans = await collectPerformanceSqlPlans(pool, capture, { schema, signal });
      output = await report([...readPlans, ...writePlans], [...capture.metrics(), ...rolled.metrics()], coverage);
    } else {
      coverage.push({ area: "send-read-rate-archive", status: "not-sampled", boundary: "Default messaging sampling is read-only. Enable explicit rollback-only write samples for estimated write plans; authentication alone creates then removes its real sessions." });
      output = await report(await collectPerformanceSqlPlans(pool, capture, { schema, signal }), capture.metrics(), coverage);
    }
    async function report(plans: readonly PerformanceSqlPlan[], operations: readonly PerformanceSqlMetric[], coverage: readonly PerformanceSqlCoverage[]): Promise<Omit<PerformanceSqlScenarioResult, "authentication">> {
      signal?.throwIfAborted();
      const postgres = (await pool.query<Record<string, number>>(`SELECT current_setting('server_version_num')::int AS "serverVersionNumber",current_setting('max_connections')::int AS "maxConnections",
        pg_size_bytes(current_setting('shared_buffers'))::float8 AS "sharedBuffersBytes",pg_size_bytes(current_setting('work_mem'))::float8 AS "workMemBytes",
        pg_size_bytes(current_setting('maintenance_work_mem'))::float8 AS "maintenanceWorkMemBytes",pg_size_bytes(current_setting('effective_cache_size'))::float8 AS "effectiveCacheBytes",
        current_setting('max_parallel_workers')::int AS "maxParallelWorkers",current_setting('max_parallel_workers_per_gather')::int AS "maxParallelWorkersPerGather",
        current_setting('effective_io_concurrency')::int AS "effectiveIoConcurrency",current_setting('random_page_cost')::float8 AS "randomPageCost",current_setting('seq_page_cost')::float8 AS "sequentialPageCost"`)).rows[0];
      const relations = (await pool.query<PerformanceStorageRelation>(`SELECT c.relname AS name,c.relkind IN ('i','I') AS "isIndex",pg_relation_size(c.oid)::float8 AS "relationBytes",
        pg_total_relation_size(c.oid)::float8 AS "totalBytes",CASE WHEN c.relkind='r' THEN pg_indexes_size(c.oid)::float8 ELSE 0 END AS "indexBytes",GREATEST(0,c.reltuples)::float8 AS "estimatedRows"
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','i','I') ORDER BY c.relname`, [schema, [...storageRelations]])).rows;
      assert(relations.every(row => (storageRelations as readonly string[]).includes(row.name)), "Storage sampling returned an unexpected relation.");
      const storage = (await pool.query<{ allOwnedTableBytes: number; allOwnedIndexBytes: number; ownedTablesWithoutAnalyze: number }>(`SELECT
        COALESCE(sum(pg_total_relation_size(c.oid)) FILTER(WHERE c.relkind='r'),0)::float8 AS "allOwnedTableBytes",
        COALESCE(sum(pg_relation_size(c.oid)) FILTER(WHERE c.relkind IN ('i','I')),0)::float8 AS "allOwnedIndexBytes",
        count(*) FILTER(WHERE c.relkind='r' AND stats.last_analyze IS NULL AND stats.last_autoanalyze IS NULL)::int AS "ownedTablesWithoutAnalyze"
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_stat_all_tables stats ON stats.relid=c.oid WHERE n.nspname=$1 AND c.relkind IN ('r','i','I')`, [schema])).rows[0];
      const counts = (await pool.query<{ users: number; conversations: number; messages: number; candidates: number }>(`SELECT (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages,
        (SELECT count(*)::int FROM conversation_participant p JOIN message m ON m."conversationId"=p."conversationId" AND m.sequence>p."lastReadSequence" AND m."senderIdentityId"<>p."identityId") AS candidates`)).rows[0];
      return { kind: "internal-authenticated-sql", httpCapacityClaim: false, status: plans.every(plan => plan.status === "passed") ? "passed" : "failed", elapsedMs: performance.now() - began,
        counts: { users: counts.users, conversations: counts.conversations, messages: counts.messages }, rawPrivateUnreadCandidateMessages: counts.candidates,
        unreadCandidateBoundary: "Raw private-cursor candidates across fixture memberships, including inaccessible/inactive conversations; this is not the canonical policy-filtered UI unread count.",
        operations, plans, sourceSqlFingerprints: [...new Set(plans.map(plan => plan.statementSha256))], postgres, storage: { relations, ...storage }, coverage };
    }
  } finally {
    const cleaned = await Promise.allSettled(sessions.map(headers => auth.api.signOut({ headers })));
    assert(cleaned.every(result => result.status === "fulfilled"), "A SQL-validation authentication session failed to clean up.");
  }
  assert(output, "SQL validation produced no report.");
  return { ...output, elapsedMs: performance.now() - began, authentication: { actors: sessions.length, elapsedMs: authenticationMs, sessionsCleaned: true } };
}
