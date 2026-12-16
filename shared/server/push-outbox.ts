import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pushConversationEligibilitySql } from "./push-eligibility";
import { DEFAULT_PUSH_POLICY, type PushPolicy } from "./push-config";

type Query = Pick<Pool, "query"> | Pick<PoolClient, "query">;
export type PushJob = Readonly<{ id: string; notificationId: string; subscriptionId: string; subscriptionGeneration: string; recipientUserId: string; conversationId: string; firstSequence: string; claimedThrough: string; attemptCount: number; leaseToken: string; expiresAt: Date }>;
export type PushDispatch = Readonly<{ credentialsCiphertext: string; plural: boolean }>;
export type PushOutcome = Readonly<{ status: "completed" | "suppressed" | "expired" | "failed" | "pending"; category?: "permission" | "expired" | "subscription" | "rate_limit" | "temporary" | "configuration" | "permanent" | "cancelled"; retryAt?: number; revokeSubscription?: boolean }>;

// Invoked only for a newly inserted message, using its EXISTING transaction.
// No bodies, names, subjects, external calls or journal operations are added.
export async function enqueuePushNotificationIntents(client: Query, message: Readonly<{ conversationId: string; sequence: string; senderUserId: string }>, policy: PushPolicy = DEFAULT_PUSH_POLICY): Promise<number> {
  const active = `(push_notification_job.status IN ('pending','leased') AND push_notification_job."expiresAt">statement_timestamp())`;
  const leased = `(${active} AND push_notification_job.status='leased')`;
  const result = await client.query(`
    INSERT INTO push_notification_job ("subscriptionId","subscriptionGeneration","recipientUserId","conversationId","firstSequence","lastSequence","availableAt","expiresAt")
    SELECT subscription.id,subscription.generation,push_account.id,c.id,$2::bigint,$2::bigint,
      clock_timestamp()+$4::double precision*interval '1 millisecond',clock_timestamp()+$5::double precision*interval '1 millisecond'
    FROM conversation c JOIN conversation_participant participant ON participant."conversationId"=c.id
    JOIN messaging_identity identity ON identity.id=participant."identityId"
    JOIN "user" push_account ON push_account.id=identity."userId"
    JOIN messaging_profile push_profile ON push_profile."userId"=push_account.id
    JOIN account_presence_preference preference ON preference."userId"=push_account.id AND preference."browserNotificationsEnabled"
    JOIN push_subscription subscription ON subscription."userId"=push_account.id AND subscription."revokedAt" IS NULL
    JOIN "session" session_owner ON session_owner.id=subscription."sessionId" AND session_owner."userId"=push_account.id AND session_owner."expiresAt">clock_timestamp()
    WHERE c.id=$1 AND push_account.id<>$3 AND participant.status='active' AND participant."leftAt" IS NULL
      AND participant."lastReadSequence"<$2::bigint AND (subscription."expiresAt" IS NULL OR subscription."expiresAt">clock_timestamp())
      AND ${pushConversationEligibilitySql()}
    ORDER BY subscription.id
    ON CONFLICT ("subscriptionId","subscriptionGeneration","conversationId") DO UPDATE SET
      "lastSequence"=EXCLUDED."lastSequence","updatedAt"=clock_timestamp(),
      "nextBatchCreatedAt"=CASE WHEN ${leased} THEN COALESCE(push_notification_job."nextBatchCreatedAt",clock_timestamp()) ELSE NULL END,
      "firstSequence"=CASE WHEN ${active} THEN push_notification_job."firstSequence" ELSE EXCLUDED."firstSequence" END,
      "notificationId"=CASE WHEN ${active} THEN push_notification_job."notificationId" ELSE gen_random_uuid() END,
      "attemptCount"=CASE WHEN ${active} THEN push_notification_job."attemptCount" ELSE 0 END,
      "createdAt"=CASE WHEN ${active} THEN push_notification_job."createdAt" ELSE clock_timestamp() END,
      "expiresAt"=CASE WHEN ${active} THEN push_notification_job."expiresAt" ELSE EXCLUDED."expiresAt" END,
      "leaseToken"=CASE WHEN ${leased} THEN push_notification_job."leaseToken" ELSE NULL END,
      "leaseUntil"=CASE WHEN ${leased} THEN push_notification_job."leaseUntil" ELSE NULL END,
      "claimedThrough"=CASE WHEN ${active} THEN push_notification_job."claimedThrough" ELSE NULL END,
      "processedAt"=NULL,"failureCategory"=NULL,
      "availableAt"=CASE WHEN ${leased} THEN push_notification_job."availableAt"
        ELSE GREATEST(COALESCE(push_notification_job."lastAcceptedAt"+$7::double precision*interval '1 millisecond','-infinity'::timestamptz),
          CASE WHEN ${active} THEN LEAST(EXCLUDED."availableAt",push_notification_job."createdAt"+$6::double precision*interval '1 millisecond') ELSE EXCLUDED."availableAt" END) END,
      status=CASE WHEN ${leased} THEN 'leased' ELSE 'pending' END
    WHERE EXCLUDED."lastSequence">push_notification_job."lastSequence"
  `, [message.conversationId, message.sequence, message.senderUserId, policy.initialDelayMs, policy.maxAgeMs, policy.consolidationMs, policy.minimumIntervalMs]);
  return result.rowCount ?? 0;
}

export function createPushOutboxStore(pool: Query) {
  return Object.freeze({
    async claim(now: number, policy: PushPolicy = DEFAULT_PUSH_POLICY): Promise<readonly PushJob[]> {
      const result = await pool.query<PushJob>(`
        WITH candidates AS (
          SELECT id FROM push_notification_job WHERE "expiresAt">$1 AND "attemptCount"<$4
            AND ((status='pending' AND "availableAt"<=$1) OR (status='leased' AND "leaseUntil"<=$1))
          ORDER BY "availableAt",id FOR UPDATE SKIP LOCKED LIMIT $2
        ) UPDATE push_notification_job job SET status='leased',"leaseToken"=$3,"leaseUntil"=$1+$5::double precision*interval '1 millisecond',
          "claimedThrough"=job."lastSequence","nextBatchCreatedAt"=NULL,"attemptCount"=job."attemptCount"+1,"updatedAt"=$1
        FROM candidates WHERE job.id=candidates.id
        RETURNING job.id,job."notificationId",job."subscriptionId",job."subscriptionGeneration",job."recipientUserId",job."conversationId",
          job."firstSequence"::text,job."claimedThrough"::text,job."attemptCount",job."leaseToken",job."expiresAt"
      `, [new Date(now), policy.batchSize, randomUUID(), policy.maxAttempts, policy.leaseMs]);
      return result.rows;
    },
    async authorize(job: PushJob, now: number, policy: PushPolicy = DEFAULT_PUSH_POLICY): Promise<PushDispatch | null> {
      const current = "GREATEST($2::timestamptz,clock_timestamp())";
      const result = await pool.query<PushDispatch>(`
        SELECT subscription."credentialsCiphertext",(SELECT count(*)>1 FROM (
          SELECT 1 FROM message m WHERE m."conversationId"=c.id AND m.sequence>=job."firstSequence" AND m.sequence<=job."claimedThrough"
            AND m.sequence>participant."lastReadSequence" AND m."senderIdentityId"<>participant."identityId"
            AND m."createdAt">${current}-$4::double precision*interval '1 millisecond' LIMIT 2
        ) unread) AS plural
        FROM push_notification_job job JOIN push_subscription subscription ON subscription.id=job."subscriptionId"
        JOIN "user" push_account ON push_account.id=subscription."userId" AND push_account.id=job."recipientUserId"
        JOIN messaging_profile push_profile ON push_profile."userId"=push_account.id
        JOIN account_presence_preference preference ON preference."userId"=push_account.id AND preference."browserNotificationsEnabled"
        JOIN "session" session_owner ON session_owner.id=subscription."sessionId" AND session_owner."userId"=push_account.id AND session_owner."expiresAt">${current}
        JOIN conversation c ON c.id=job."conversationId"
        JOIN messaging_identity identity ON identity."userId"=push_account.id
        JOIN conversation_participant participant ON participant."conversationId"=c.id AND participant."identityId"=identity.id
        WHERE job.id=$1 AND job.status='leased' AND job."leaseToken"=$3 AND job."leaseUntil">${current} AND job."expiresAt">${current}
          AND subscription."revokedAt" IS NULL AND subscription.generation=job."subscriptionGeneration"
          AND (subscription."expiresAt" IS NULL OR subscription."expiresAt">${current})
          AND EXISTS (SELECT 1 FROM message m WHERE m."conversationId"=c.id AND m.sequence>=job."firstSequence" AND m.sequence<=job."claimedThrough"
            AND m.sequence>participant."lastReadSequence" AND m."senderIdentityId"<>participant."identityId" AND m."createdAt">${current}-$4::double precision*interval '1 millisecond')
          AND ${pushConversationEligibilitySql()}
      `, [job.id, new Date(now), job.leaseToken, policy.maxAgeMs]);
      return result.rows[0] ?? null;
    },
    async finish(job: PushJob, outcome: PushOutcome, now: number, policy: PushPolicy = DEFAULT_PUSH_POLICY): Promise<boolean> {
      const terminal = outcome.status !== "pending";
      const result = await pool.query<{ id: string }>(`
        WITH owned AS (SELECT * FROM push_notification_job WHERE id=$1 AND status='leased' AND "leaseToken"=$2 AND "leaseUntil">GREATEST($3::timestamptz,clock_timestamp()) FOR UPDATE),
        subscription_result AS (
          UPDATE push_subscription subscription SET
            "lastSuccessfulDeliveryAt"=CASE WHEN $4='completed' THEN $3 ELSE subscription."lastSuccessfulDeliveryAt" END,
            "failureCount"=CASE WHEN $4='completed' THEN 0 WHEN $5::text IN ('rate_limit','temporary','configuration','permanent','subscription') THEN LEAST(subscription."failureCount"+1,2147483647) ELSE subscription."failureCount" END,
            "revokedAt"=CASE WHEN $6 THEN $3 ELSE subscription."revokedAt" END,
            generation=CASE WHEN $6 THEN gen_random_uuid() ELSE subscription.generation END
          FROM owned WHERE subscription.id=owned."subscriptionId" AND subscription.generation=owned."subscriptionGeneration" RETURNING subscription.id
        ) UPDATE push_notification_job target SET
          status=CASE WHEN $6 THEN 'cancelled' WHEN target."lastSequence">target."claimedThrough" AND $7 THEN 'pending' ELSE $4 END,
          "firstSequence"=CASE WHEN NOT $6 AND target."lastSequence">target."claimedThrough" AND $7 THEN target."claimedThrough"+1 ELSE target."firstSequence" END,
          "notificationId"=CASE WHEN NOT $6 AND target."lastSequence">target."claimedThrough" AND $7 THEN gen_random_uuid() ELSE target."notificationId" END,
          "attemptCount"=CASE WHEN NOT $6 AND target."lastSequence">target."claimedThrough" AND $7 THEN 0 ELSE target."attemptCount" END,
          "createdAt"=CASE WHEN NOT $6 AND target."lastSequence">target."claimedThrough" AND $7 THEN COALESCE(target."nextBatchCreatedAt",$3) ELSE target."createdAt" END,
          "expiresAt"=CASE WHEN NOT $6 AND target."lastSequence">target."claimedThrough" AND $7 THEN COALESCE(target."nextBatchCreatedAt",$3)+$10::double precision*interval '1 millisecond' ELSE target."expiresAt" END,
          "availableAt"=CASE WHEN target."lastSequence">target."claimedThrough" AND $7 THEN GREATEST($3+$11::double precision*interval '1 millisecond',COALESCE(CASE WHEN $4='completed' THEN $3 ELSE target."lastAcceptedAt" END+$9::double precision*interval '1 millisecond',$3)) ELSE COALESCE($8,$3) END,
          "lastAcceptedAt"=CASE WHEN target.id=owned.id AND $4='completed' THEN $3 ELSE target."lastAcceptedAt" END,
          "leaseToken"=NULL,"leaseUntil"=NULL,"nextBatchCreatedAt"=NULL,"updatedAt"=$3,
          "processedAt"=CASE WHEN NOT $6 AND (target."lastSequence">target."claimedThrough" AND $7 OR $4='pending') THEN NULL ELSE $3 END,
          "failureCategory"=CASE WHEN $6 THEN 'subscription' ELSE $5 END
        FROM owned WHERE (target.id=owned.id OR ($6 AND target."subscriptionId"=owned."subscriptionId" AND target.status IN ('pending','leased')))
          AND (NOT $6 OR EXISTS (SELECT 1 FROM subscription_result)) RETURNING target.id
      `, [job.id, job.leaseToken, new Date(now), outcome.status, outcome.category ?? null, outcome.revokeSubscription ?? false, terminal,
        outcome.retryAt === undefined ? null : new Date(outcome.retryAt), policy.minimumIntervalMs, policy.maxAgeMs, policy.initialDelayMs]);
      return result.rows.some((row) => row.id === job.id);
    },
    async maintain(now: number, policy: PushPolicy = DEFAULT_PUSH_POLICY): Promise<void> {
      // Every mutation has an indexed, fixed-size candidate set. Retention
      // never deletes genuine messages, private cursors, receipts or journals.
      await pool.query(`WITH expired AS (SELECT id FROM push_notification_job WHERE status IN ('pending','leased') AND ("expiresAt"<=$1 OR ("attemptCount">=$3 AND (status='pending' OR "leaseUntil"<=$1))) ORDER BY "expiresAt",id LIMIT $2 FOR UPDATE SKIP LOCKED)
        UPDATE push_notification_job job SET status=CASE WHEN job."expiresAt"<=$1 THEN 'expired' ELSE 'failed' END,"failureCategory"=CASE WHEN job."expiresAt"<=$1 THEN 'expired' ELSE 'temporary' END,"leaseToken"=NULL,"leaseUntil"=NULL,"processedAt"=$1,"updatedAt"=$1 FROM expired WHERE job.id=expired.id`,[new Date(now),policy.cleanupBatchSize,policy.maxAttempts]);
      await pool.query(`DELETE FROM push_notification_job WHERE id IN (SELECT id FROM push_notification_job WHERE "processedAt" IS NOT NULL AND "processedAt"<$1::timestamptz-CASE WHEN status='failed' THEN $3 ELSE $2 END::double precision*interval '1 millisecond' ORDER BY "processedAt",id LIMIT $4 FOR UPDATE SKIP LOCKED)`,[new Date(now),policy.completedRetentionMs,policy.failedRetentionMs,policy.cleanupBatchSize]);
      await pool.query(`DELETE FROM push_subscription WHERE id IN (SELECT subscription.id FROM push_subscription subscription WHERE subscription."revokedAt"<$1::timestamptz-$2::double precision*interval '1 millisecond' OR subscription."expiresAt"<$1::timestamptz-$2::double precision*interval '1 millisecond' OR NOT EXISTS(SELECT 1 FROM "session" owner WHERE owner.id=subscription."sessionId" AND owner."userId"=subscription."userId" AND owner."expiresAt">$1::timestamptz-$2::double precision*interval '1 millisecond') ORDER BY subscription.id LIMIT $3 FOR UPDATE SKIP LOCKED)`,[new Date(now),policy.completedRetentionMs,policy.cleanupBatchSize]);
      await pool.query(`DELETE FROM push_endpoint_rate_limit WHERE "endpointFingerprint" IN (SELECT "endpointFingerprint" FROM push_endpoint_rate_limit WHERE "windowExpiresAt"<$1 ORDER BY "windowExpiresAt" LIMIT $2 FOR UPDATE SKIP LOCKED)`,[new Date(now),policy.cleanupBatchSize]);
    },
    async statistics(now: number): Promise<Readonly<{ pending: number; oldestAgeSeconds: number; recentMailboxes: number }>> {
      const result = await pool.query<{ pending: number; oldestAgeSeconds: number; recentMailboxes: number }>(`SELECT count(*)::integer AS pending,COALESCE(EXTRACT(epoch FROM ($1::timestamptz-min("createdAt"))),0)::double precision AS "oldestAgeSeconds",(SELECT count(*)::integer FROM push_notification_job WHERE "createdAt">$1::timestamptz-interval '1 minute') AS "recentMailboxes" FROM push_notification_job WHERE status IN ('pending','leased')`,[new Date(now)]);
      return result.rows[0];
    },
  });
}
export type PushOutboxStore = ReturnType<typeof createPushOutboxStore>;
