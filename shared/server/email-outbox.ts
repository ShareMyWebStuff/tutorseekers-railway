import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DEFAULT_EMAIL_POLICY, type EmailNotificationPolicy } from "./email-config";
import { presencePublisherEligibilitySql } from "./presence-eligibility";
import { conversationAccessSql } from "./messaging-access-sql";
import type { VerifiedEmailWebhook } from "./email-webhook";

export type EmailFailureCategory = "read" | "preference" | "eligibility" | "suppression" | "address_changed" | "configuration_changed" | "temporary" | "rate_limit" | "configuration" | "recipient" | "permanent" | "expired" | "cancelled" | "frequency" | "delay";
export type EmailJob = Readonly<{ id: string; recipientUserId: string; preferenceGeneration: string; attemptCount: number; leaseToken: string; expiresAt: Date | null }>;
export type EmailAuthorization = Readonly<{ kind: "ready"; email: string; count: number }> | Readonly<{ kind: "deferred"; retryAt: number; reason: "delay" | "frequency" }> | Readonly<{ kind: "suppressed"; reason: EmailFailureCategory }> | Readonly<{ kind: "stale" }>;
export type EmailOutcome = Readonly<{ status: "sent" | "captured" | "pending" | "suppressed" | "cancelled" | "failed"; category?: EmailFailureCategory; providerMessageId?: string; retryAt?: number; definiteRejection?: boolean }>;
type Database = Pick<Pool, "connect" | "query">;
type Query = Pick<Pool, "query"> | Pick<PoolClient, "query">;
type Intent = { id: string; dueAt: Date; eligible: boolean; alreadyRead: boolean };
type Batch = EmailJob & { status: string; availableAt: Date; leaseUntil: Date | null; addressFingerprint: string | null; requestFingerprint: string | null; firstAttemptAt: Date | null };
const jobColumns = `id,"recipientUserId","preferenceGeneration"::text,"attemptCount","leaseToken"::text,"expiresAt"`;
const policyEligibility = `(${presencePublisherEligibilitySql("email_account", "email_profile")} AND ${conversationAccessSql({ userAlias: "email_account" }, "c", "send")})`;
const intentJoins = `JOIN message source ON source.id=intent."messageId" AND source."conversationId"=intent."conversationId" AND source.sequence=intent.sequence
  JOIN conversation c ON c.id=intent."conversationId"
  JOIN messaging_identity identity ON identity."userId"=intent."recipientUserId"
  JOIN conversation_participant participant ON participant."conversationId"=c.id AND participant."identityId"=identity.id
  JOIN "user" email_account ON email_account.id=intent."recipientUserId"
  LEFT JOIN messaging_profile email_profile ON email_profile."userId"=email_account.id
  LEFT JOIN account_presence_preference preference ON preference."userId"=email_account.id`;
const eligibleIntent = `COALESCE(email_account."emailVerified" IS TRUE AND preference."emailNotificationsEnabled"
  AND preference."emailNotificationGeneration"=intent."preferenceGeneration"
  AND participant.status='active' AND participant."leftAt" IS NULL
  AND participant."lastReadSequence"<intent.sequence AND source."senderIdentityId"<>identity.id AND ${policyEligibility},false)`;

export async function enqueueEmailNotificationIntents(client: Query, message: Readonly<{ id: string; conversationId: string; sequence: string; senderUserId: string }>, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY, controlledNow?: number): Promise<number> {
  const result = await client.query(`WITH eligible AS MATERIALIZED (
    SELECT email_account.id AS "userId",preference."emailNotificationGeneration",COALESCE($6::timestamptz,source."createdAt")+$5::double precision*interval '1 millisecond' AS due
    FROM message source JOIN conversation c ON c.id=source."conversationId"
    JOIN conversation_participant participant ON participant."conversationId"=c.id
    JOIN messaging_identity identity ON identity.id=participant."identityId"
    JOIN "user" email_account ON email_account.id=identity."userId"
    JOIN messaging_profile email_profile ON email_profile."userId"=email_account.id
    JOIN account_presence_preference preference ON preference."userId"=email_account.id
    WHERE source.id=$1 AND c.id=$2 AND source.sequence=$3::bigint AND email_account.id<>$4
      AND email_account."emailVerified" IS TRUE AND preference."emailNotificationsEnabled"
      AND participant.status='active' AND participant."leftAt" IS NULL AND participant."lastReadSequence"<source.sequence
      AND ${policyEligibility} ORDER BY email_account.id FOR SHARE OF preference
  ), recipients AS (
    INSERT INTO email_notification_recipient("userId","nextAvailableAt") SELECT "userId",due FROM eligible
    ON CONFLICT("userId") DO UPDATE SET "nextAvailableAt"=LEAST(email_notification_recipient."nextAvailableAt",EXCLUDED."nextAvailableAt"),"updatedAt"=clock_timestamp()
    RETURNING "userId"
  ) INSERT INTO email_notification_intent("recipientUserId","messageId","conversationId",sequence,"preferenceGeneration","dueAt")
    SELECT eligible."userId",$1,$2,$3::bigint,eligible."emailNotificationGeneration",eligible.due FROM eligible JOIN recipients USING("userId")
    ON CONFLICT("recipientUserId","messageId") DO NOTHING`, [message.id, message.conversationId, message.sequence, message.senderUserId, policy.delayMs, controlledNow === undefined ? null : new Date(controlledNow)]);
  return result.rowCount ?? 0;
}

export function createEmailOutboxStore(pool: Database, options: Readonly<{ controlledClock?: boolean }> = {}) {
  async function transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SET LOCAL statement_timeout='5000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'"); await client.query("SET LOCAL idle_in_transaction_session_timeout='10000ms'");
      const result = await operation(client); await client.query("COMMIT"); return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  // Clock injection is an explicit factory dependency for isolated tests only.
  // Production due times, leases, expiry and frequency windows use PostgreSQL.
  const clock = async (client: Query, now: number) => (await client.query<{ now: Date }>(options.controlledClock
    ? `SELECT GREATEST($1::timestamptz,clock_timestamp()) AS now` : `SELECT clock_timestamp() AS now`, options.controlledClock ? [new Date(now)] : [])).rows[0].now;
  async function reschedule(client: PoolClient, userId: string) {
    await client.query(`UPDATE email_notification_recipient SET "currentBatchId"=NULL,"nextAvailableAt"=(SELECT min("dueAt") FROM email_notification_intent WHERE "recipientUserId"=$1 AND status='pending'),"updatedAt"=clock_timestamp() WHERE "userId"=$1`, [userId]);
  }
  async function lockOwned(client: PoolClient, job: EmailJob, now: Date): Promise<Batch | undefined> {
    const recipient = await client.query('SELECT "userId" FROM email_notification_recipient WHERE "userId"=$1 AND "currentBatchId"=$2 FOR UPDATE', [job.recipientUserId, job.id]);
    if (!recipient.rowCount) return;
    return (await client.query<Batch>(`SELECT ${jobColumns},status,"availableAt","leaseUntil","addressFingerprint","requestFingerprint","firstAttemptAt" FROM email_notification_batch
      WHERE id=$1 AND "recipientUserId"=$2 AND status='leased' AND "leaseToken"=$3 AND "leaseUntil">GREATEST($4::timestamptz,clock_timestamp()) FOR UPDATE`, [job.id, job.recipientUserId, job.leaseToken, now])).rows[0];
  }
  async function terminal(client: PoolClient, job: Pick<EmailJob, "id" | "recipientUserId">, status: "suppressed" | "cancelled" | "failed", reason: EmailFailureCategory, now: Date) {
    await client.query(`UPDATE email_notification_batch SET status=$2,"failureCategory"=$3,"leaseToken"=NULL,"leaseUntil"=NULL,"completedAt"=$4,"updatedAt"=$4 WHERE id=$1`, [job.id, status, reason, now]);
    await client.query(`UPDATE email_notification_intent SET status=$2,"suppressionReason"=$3,"completedAt"=$4 WHERE "batchId"=$1 AND status='processing'`, [job.id, status, reason === "frequency" || reason === "delay" ? "eligibility" : reason, now]);
    await reschedule(client, job.recipientUserId);
  }
  async function selectIntents(client: PoolClient, userId: string, batchId: string | null, limit: number): Promise<readonly Intent[]> {
    return (await client.query<Intent>(`SELECT intent.id,intent."dueAt",${eligibleIntent} AS eligible,participant."lastReadSequence">=intent.sequence AS "alreadyRead"
      FROM email_notification_intent intent ${intentJoins}
      WHERE intent."recipientUserId"=$1 AND ${batchId === null ? "intent.status='pending'" : "intent.status='processing' AND intent.\"batchId\"=$3"}
      ORDER BY intent."dueAt",intent.id LIMIT $2 FOR UPDATE OF intent`, batchId === null ? [userId, limit] : [userId, limit, batchId])).rows;
  }
  async function cancelInvalid(client: PoolClient, intents: readonly Intent[], now: Date) {
    for (const [read, reason] of [[true, "read"], [false, "eligibility"]] as const) {
      const ids = intents.filter((intent) => !intent.eligible && intent.alreadyRead === read).map((intent) => intent.id);
      if (ids.length) await client.query(`UPDATE email_notification_intent SET status='cancelled',"suppressionReason"=$2,"completedAt"=$3 WHERE id=ANY($1::uuid[])`, [ids, reason, now]);
    }
  }
  async function nextAllowed(client: PoolClient, job: EmailJob, now: Date, policy: EmailNotificationPolicy): Promise<number> {
    const result = await client.query<{ at: Date }>(`SELECT COALESCE("sentAt","deliveryReservedAt") AS at FROM email_notification_batch
      WHERE "recipientUserId"=$1 AND id<>$2 AND ("sentAt" IS NOT NULL OR "acceptanceUncertain")
      AND COALESCE("sentAt","deliveryReservedAt")>$3::timestamptz-interval '24 hours'
      ORDER BY COALESCE("sentAt","deliveryReservedAt") DESC LIMIT $4`, [job.recipientUserId, job.id, now, policy.maxPer24Hours]);
    return Math.max(now.getTime(), result.rows[0] ? result.rows[0].at.getTime() + policy.minIntervalMs : 0,
      result.rows.length >= policy.maxPer24Hours ? result.rows.at(-1)!.at.getTime() + 86_400_000 : 0);
  }
  async function applySuppression(client: PoolClient, fingerprint: string, reason: "bounced" | "complained" | "recipient", now: Date) {
    await client.query(`INSERT INTO email_notification_suppression("addressFingerprint",reason,"createdAt","updatedAt") VALUES($1,$2,$3,$3)
      ON CONFLICT("addressFingerprint") DO UPDATE SET reason=CASE WHEN email_notification_suppression.reason='complained' THEN 'complained' ELSE EXCLUDED.reason END,"updatedAt"=EXCLUDED."updatedAt"`, [fingerprint, reason, now]);
    // No recipient locks here: webhook/finish lock order remains independent.
    // Both prepare and the final pre-HTTP authority check read this exact key.
  }
  async function correlateReceipt(client: PoolClient, providerMessageId: string, fingerprint: string | null, now: Date) {
    if (!fingerprint) return;
    const event = (await client.query<{ kind: "bounced" | "complained" }>('SELECT kind FROM email_notification_webhook_event WHERE "providerMessageId"=$1 ORDER BY (kind=\'complained\') DESC LIMIT 1', [providerMessageId])).rows[0];
    if (event) await applySuppression(client, fingerprint, event.kind, now);
  }
  return Object.freeze({
    async claim(nowMs: number, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY): Promise<readonly EmailJob[]> {
      return transaction(async (client) => {
        const now = await clock(client, nowMs), jobs: EmailJob[] = [];
        const recipients = await client.query<{ userId: string; currentBatchId: string | null }>(`SELECT "userId","currentBatchId" FROM email_notification_recipient WHERE "nextAvailableAt"<=$1 ORDER BY "nextAvailableAt","userId" FOR UPDATE SKIP LOCKED LIMIT $2`, [now, policy.batchSize]);
        for (const recipient of recipients.rows) {
          if (recipient.currentBatchId) {
            const batch = (await client.query<Batch>(`SELECT ${jobColumns},status,"availableAt","leaseUntil","addressFingerprint","requestFingerprint","firstAttemptAt" FROM email_notification_batch WHERE id=$1 FOR UPDATE`, [recipient.currentBatchId])).rows[0];
            if (batch && (batch.status === "pending" || batch.status === "leased")) {
              if (batch.status === "leased" && batch.leaseUntil && batch.leaseUntil > now) { await client.query('UPDATE email_notification_recipient SET "nextAvailableAt"=$2 WHERE "userId"=$1', [recipient.userId, batch.leaseUntil]); continue; }
              if (batch.attemptCount >= policy.maxAttempts || batch.expiresAt && batch.expiresAt <= now) { await terminal(client, batch, "failed", "expired", now); continue; }
              const due = batch.status === "leased" ? batch.leaseUntil! : batch.availableAt;
              if (due > now) { await client.query('UPDATE email_notification_recipient SET "nextAvailableAt"=$2 WHERE "userId"=$1', [recipient.userId, due]); continue; }
              const job = (await client.query<EmailJob>(`UPDATE email_notification_batch SET status='leased',"leaseToken"=$2,"leaseUntil"=$3::timestamptz+$4::double precision*interval '1 millisecond',"updatedAt"=$3 WHERE id=$1 RETURNING ${jobColumns}`, [batch.id, randomUUID(), now, policy.leaseMs])).rows[0];
              await client.query('UPDATE email_notification_recipient SET "nextAvailableAt"=$2::timestamptz+$3::double precision*interval \'1 millisecond\' WHERE "userId"=$1', [recipient.userId, now, policy.leaseMs]); jobs.push(job); continue;
            }
            await reschedule(client, recipient.userId);
          }
          const intents = await selectIntents(client, recipient.userId, null, policy.intentLimit); await cancelInvalid(client, intents, now);
          const eligible = intents.filter((intent) => intent.eligible);
          if (!eligible.length || eligible[0].dueAt > now) { await reschedule(client, recipient.userId); continue; }
          const generation = (await client.query<{ generation: string }>('SELECT "emailNotificationGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1 AND "emailNotificationsEnabled"', [recipient.userId])).rows[0];
          if (!generation) { await reschedule(client, recipient.userId); continue; }
          const id = randomUUID(), token = randomUUID();
          const job = (await client.query<EmailJob>(`INSERT INTO email_notification_batch(id,"recipientUserId","preferenceGeneration",status,"availableAt","leaseToken","leaseUntil","createdAt","updatedAt")
            VALUES($1,$2,$3,'leased',$4,$5,$4::timestamptz+$6::double precision*interval '1 millisecond',$4,$4) RETURNING ${jobColumns}`, [id, recipient.userId, generation.generation, now, token, policy.leaseMs])).rows[0];
          await client.query(`UPDATE email_notification_intent SET status='processing',"batchId"=$2 WHERE id=ANY($1::uuid[]) AND status='pending'`, [eligible.map((intent) => intent.id), id]);
          await client.query('UPDATE email_notification_recipient SET "currentBatchId"=$2,"nextAvailableAt"=$3::timestamptz+$4::double precision*interval \'1 millisecond\',"updatedAt"=$3 WHERE "userId"=$1', [recipient.userId, id, now, policy.leaseMs]); jobs.push(job);
        }
        return jobs;
      });
    },
    async authorize(job: EmailJob, nowMs: number, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY): Promise<EmailAuthorization> {
      return transaction(async (client) => {
        const now = await clock(client, nowMs), batch = await lockOwned(client, job, now);
        if (!batch) return { kind: "stale" };
        if (batch.expiresAt && batch.expiresAt <= now) return { kind: "suppressed", reason: "expired" };
        if (batch.addressFingerprint && (await client.query('SELECT 1 FROM email_notification_suppression WHERE "addressFingerprint"=$1', [batch.addressFingerprint])).rowCount) return { kind: "suppressed", reason: "suppression" };
        const account = (await client.query<{ email: string; generation: string }>(`SELECT account.email,preference."emailNotificationGeneration"::text AS generation FROM "user" account
          JOIN messaging_profile profile ON profile."userId"=account.id JOIN account_presence_preference preference ON preference."userId"=account.id
          WHERE account.id=$1 AND account."emailVerified" IS TRUE AND preference."emailNotificationsEnabled" AND ${presencePublisherEligibilitySql()}`, [job.recipientUserId])).rows[0];
        if (!account || account.generation !== job.preferenceGeneration) return { kind: "suppressed", reason: "preference" };
        let intents = [...await selectIntents(client, job.recipientUserId, job.id, policy.intentLimit)];
        // Consolidate arrivals during frequency deferral until the first actual
        // provider attempt. Once sending starts, its source boundary is fixed.
        if (batch.attemptCount === 0 && intents.length < policy.intentLimit) {
          const waiting = await selectIntents(client, job.recipientUserId, null, policy.intentLimit - intents.length);
          await cancelInvalid(client, waiting, now);
          const additions = waiting.filter((intent) => intent.eligible);
          if (additions.length) await client.query(`UPDATE email_notification_intent SET status='processing',"batchId"=$2 WHERE id=ANY($1::uuid[]) AND status='pending'`, [additions.map((intent) => intent.id), job.id]);
          intents = [...intents, ...additions].sort((left, right) => left.dueAt.getTime() - right.dueAt.getTime());
        }
        await cancelInvalid(client, intents, now);
        const eligible = intents.filter((intent) => intent.eligible);
        if (!eligible.length) return { kind: "suppressed", reason: intents.some((intent) => intent.alreadyRead) ? "read" : "eligibility" };
        if (eligible[0].dueAt > now) return { kind: "deferred", reason: "delay", retryAt: eligible[0].dueAt.getTime() };
        const permittedAt = await nextAllowed(client, job, now, policy);
        if (permittedAt > now.getTime()) return { kind: "deferred", reason: "frequency", retryAt: permittedAt };
        return { kind: "ready", email: account.email, count: eligible.length };
      });
    },
    async prepare(job: EmailJob, fingerprints: Readonly<{ addressFingerprint: string; requestFingerprint: string }>, nowMs: number, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY): Promise<EmailJob | null> {
      if (![fingerprints.addressFingerprint, fingerprints.requestFingerprint].every((value) => /^[a-f0-9]{64}$/.test(value))) throw new Error("Invalid internal email request fingerprint.");
      return transaction(async (client) => {
        const now = await clock(client, nowMs), batch = await lockOwned(client, job, now);
        if (!batch) return null;
        if (batch.addressFingerprint && batch.addressFingerprint !== fingerprints.addressFingerprint) { await terminal(client, job, "cancelled", "address_changed", now); return null; }
        if (batch.requestFingerprint && batch.requestFingerprint !== fingerprints.requestFingerprint) { await terminal(client, job, "failed", "configuration_changed", now); return null; }
        if ((await client.query('SELECT 1 FROM email_notification_suppression WHERE "addressFingerprint"=$1', [fingerprints.addressFingerprint])).rowCount) { await terminal(client, job, "suppressed", "suppression", now); return null; }
        if (batch.attemptCount >= policy.maxAttempts || batch.expiresAt && batch.expiresAt <= now) { await terminal(client, job, "failed", "expired", now); return null; }
        return (await client.query<EmailJob>(`UPDATE email_notification_batch SET "addressFingerprint"=$2,"requestFingerprint"=$3,"attemptCount"="attemptCount"+1,
          "firstAttemptAt"=COALESCE("firstAttemptAt",$4),"expiresAt"=COALESCE("expiresAt",$4::timestamptz+$5::double precision*interval '1 millisecond'),
          "lastAttemptToken"="leaseToken","attemptTokens"=array_append("attemptTokens","leaseToken"),"priorUncertain"="acceptanceUncertain","priorReservedAt"="deliveryReservedAt","deliveryReservedAt"=$4::timestamptz+$6::double precision*interval '1 millisecond',"acceptanceUncertain"=true,"updatedAt"=$4
          WHERE id=$1 RETURNING ${jobColumns}`, [job.id, fingerprints.addressFingerprint, fingerprints.requestFingerprint, now, policy.maxAgeMs, policy.requestTimeoutMs])).rows[0];
      });
    },
    async finish(job: EmailJob, outcome: EmailOutcome, nowMs: number, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY): Promise<boolean> {
      return transaction(async (client) => {
        const now = await clock(client, nowMs), batch = await lockOwned(client, job, now);
        if (!batch) {
          // A withdrawal can retire a lease after its external request started.
          // Preserve known receipts (or proof of no send) for THAT attempt only;
          // never revive its intents or clear a replacement batch's ownership.
          await client.query('SELECT "userId" FROM email_notification_recipient WHERE "userId"=$1 FOR UPDATE', [job.recipientUserId]);
          const positive = outcome.status === "sent" && !!outcome.providerMessageId && /^[A-Za-z0-9_-]{1,200}$/.test(outcome.providerMessageId);
          const retired = (await client.query<{ addressFingerprint: string | null; providerMessageId: string | null }>(`SELECT "addressFingerprint","providerMessageId" FROM email_notification_batch
            WHERE id=$1 AND "recipientUserId"=$2 AND "preferenceGeneration"=$6::bigint AND
            (($5 AND $4::integer>0 AND "attemptCount">=$4 AND $3::uuid=ANY("attemptTokens")) OR
             (NOT $5 AND "lastAttemptToken"=$3 AND "attemptCount"=$4 AND status IN ('cancelled','suppressed','failed','captured'))) FOR UPDATE`, [job.id, job.recipientUserId, job.leaseToken, job.attemptCount, positive, job.preferenceGeneration])).rows[0];
          if (!retired) return false;
          if (positive && outcome.providerMessageId) {
            if (retired.providerMessageId && retired.providerMessageId !== outcome.providerMessageId) return false;
            await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('tutorseekers-email-provider:'||$1,0))`, [outcome.providerMessageId]);
            await client.query(`UPDATE email_notification_batch SET "providerMessageId"=$2,"sentAt"=COALESCE("sentAt",$3),"acceptanceUncertain"=false,"updatedAt"=$3 WHERE id=$1`, [job.id, outcome.providerMessageId, now]);
            await correlateReceipt(client, outcome.providerMessageId, retired.addressFingerprint, now);
          } else if (outcome.definiteRejection || outcome.status === "captured") {
            await client.query(`UPDATE email_notification_batch SET "acceptanceUncertain"="priorUncertain","deliveryReservedAt"=CASE WHEN "priorUncertain" THEN "priorReservedAt" ELSE NULL END,"updatedAt"=$2 WHERE id=$1`, [job.id, now]);
          }
          return false;
        }
        if (outcome.definiteRejection) await client.query(`UPDATE email_notification_batch SET "acceptanceUncertain"="priorUncertain","deliveryReservedAt"=CASE WHEN "priorUncertain" THEN "priorReservedAt" ELSE NULL END WHERE id=$1`, [job.id]);
        if (outcome.status === "pending") {
          const retryAt = Math.max(now.getTime(), outcome.retryAt ?? now.getTime() + 60_000);
          if (batch.expiresAt && retryAt >= batch.expiresAt.getTime() || batch.attemptCount >= policy.maxAttempts) { await terminal(client, job, "failed", "expired", now); return true; }
          await client.query(`UPDATE email_notification_batch SET status='pending',"availableAt"=$2,"leaseToken"=NULL,"leaseUntil"=NULL,"failureCategory"=$3,"updatedAt"=$4,
            "acceptanceUncertain"=CASE WHEN $5 THEN "priorUncertain" ELSE "acceptanceUncertain" END,
            "deliveryReservedAt"=CASE WHEN $5 AND NOT "priorUncertain" THEN NULL ELSE "deliveryReservedAt" END WHERE id=$1`, [job.id, new Date(retryAt), outcome.category ?? "temporary", now, outcome.definiteRejection ?? false]);
          await client.query('UPDATE email_notification_recipient SET "nextAvailableAt"=$2,"updatedAt"=$3 WHERE "userId"=$1', [job.recipientUserId, new Date(retryAt), now]); return true;
        }
        if (outcome.status === "sent" || outcome.status === "captured") {
          if (outcome.status === "sent" && (!outcome.providerMessageId || !/^[A-Za-z0-9_-]{1,200}$/.test(outcome.providerMessageId))) throw new Error("Invalid email provider receipt.");
          if (outcome.providerMessageId) await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('tutorseekers-email-provider:'||$1,0))`, [outcome.providerMessageId]);
          await client.query(`UPDATE email_notification_batch SET status=$2,"providerMessageId"=$3,"sentAt"=CASE WHEN $2='sent' THEN $4::timestamptz ELSE NULL END,
            "acceptanceUncertain"=false,"priorUncertain"=false,"leaseToken"=NULL,"leaseUntil"=NULL,"completedAt"=$4,"updatedAt"=$4,"failureCategory"=NULL WHERE id=$1`, [job.id, outcome.status, outcome.providerMessageId ?? null, now]);
          await client.query(`UPDATE email_notification_intent SET status=$2,"completedAt"=$3 WHERE "batchId"=$1 AND status='processing'`, [job.id, outcome.status === "sent" ? "covered" : "captured", now]);
          await reschedule(client, job.recipientUserId);
          if (outcome.providerMessageId) await correlateReceipt(client, outcome.providerMessageId, batch.addressFingerprint, now);
          return true;
        }
        await terminal(client, job, outcome.status, outcome.category ?? "cancelled", now); return true;
      });
    },
    async recordWebhook(event: VerifiedEmailWebhook): Promise<Readonly<{ duplicate: boolean; matched: boolean }>> {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(event.eventId) || !/^[A-Za-z0-9_-]{1,200}$/.test(event.providerMessageId) || !["bounced", "complained"].includes(event.kind)) throw new Error("Invalid verified email event.");
      return transaction(async (client) => {
        // Serialize the early-event/acceptance-commit boundary by provider ID.
        // Neither side can miss the other's uncommitted correlation record.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('tutorseekers-email-provider:'||$1,0))`, [event.providerMessageId]);
        const inserted = await client.query('INSERT INTO email_notification_webhook_event(id,"providerMessageId",kind) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [event.eventId, event.providerMessageId, event.kind]);
        const matches = await client.query<{ addressFingerprint: string }>('SELECT "addressFingerprint" FROM email_notification_batch WHERE "providerMessageId"=$1 AND "addressFingerprint" IS NOT NULL', [event.providerMessageId]);
        if (inserted.rowCount) for (const batch of matches.rows) await applySuppression(client, batch.addressFingerprint, event.kind, new Date());
        return { duplicate: !inserted.rowCount, matched: matches.rows.length > 0 };
      });
    },
    async maintain(nowMs: number, policy: EmailNotificationPolicy = DEFAULT_EMAIL_POLICY): Promise<void> {
      const cutoff = new Date((await clock(pool, nowMs)).getTime() - 90 * 86_400_000), limit = Math.min(500, policy.intentLimit);
      // Pending/leased work and all suppression rows are deliberately retained.
      for (const table of ["email_notification_intent", "email_notification_batch"] as const) await pool.query(`WITH old AS (SELECT id FROM ${table} WHERE "completedAt"<$1 ORDER BY "completedAt",id FOR UPDATE SKIP LOCKED LIMIT $2) DELETE FROM ${table} target USING old WHERE target.id=old.id`, [cutoff, limit]);
      await pool.query(`WITH old AS (SELECT id FROM email_notification_webhook_event WHERE "createdAt"<$1 ORDER BY "createdAt",id FOR UPDATE SKIP LOCKED LIMIT $2) DELETE FROM email_notification_webhook_event target USING old WHERE target.id=old.id`, [cutoff, limit]);
    },
    async statistics(nowMs: number): Promise<Readonly<{ pending: number; pendingCapped: boolean; oldestAgeSeconds: number; uncertain: number; uncertainCapped: boolean; cancelledRead: number; cancelledPreference: number; countsCap: number }>> {
      const observedNow = await clock(pool, nowMs);
      const result = await pool.query<{ pending: number; oldestAgeSeconds: number; uncertain: number; cancelledRead: number; cancelledPreference: number }>(`SELECT
        (SELECT count(*)::int FROM (SELECT 1 FROM email_notification_recipient WHERE "nextAvailableAt" IS NOT NULL LIMIT 10001) bounded) AS pending,
        COALESCE((SELECT GREATEST(0,EXTRACT(EPOCH FROM($1::timestamptz-"dueAt"))) FROM email_notification_intent WHERE status='pending' ORDER BY "dueAt",id LIMIT 1),0)::float8 AS "oldestAgeSeconds",
        (SELECT count(*)::int FROM (SELECT 1 FROM email_notification_batch WHERE "acceptanceUncertain" AND COALESCE("sentAt","deliveryReservedAt")>$1::timestamptz-interval '24 hours' LIMIT 10001) bounded) AS uncertain,
        (SELECT count(*)::int FROM (SELECT 1 FROM email_notification_intent WHERE "suppressionReason"='read' AND "completedAt">$1::timestamptz-interval '24 hours' LIMIT 10001) bounded) AS "cancelledRead",
        (SELECT count(*)::int FROM (SELECT 1 FROM email_notification_intent WHERE "suppressionReason"='preference' AND "completedAt">$1::timestamptz-interval '24 hours' LIMIT 10001) bounded) AS "cancelledPreference"`, [observedNow]);
      const row = result.rows[0];
      return { ...row, pending: Math.min(10000, row.pending), uncertain: Math.min(10000, row.uncertain), cancelledRead: Math.min(10000, row.cancelledRead), cancelledPreference: Math.min(10000, row.cancelledPreference), pendingCapped: row.pending > 10000, uncertainCapped: row.uncertain > 10000, countsCap: 10000 };
    },
  });
}
export type EmailOutboxStore = ReturnType<typeof createEmailOutboxStore>;
