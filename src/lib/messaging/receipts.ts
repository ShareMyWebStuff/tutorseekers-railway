import type { Pool, PoolClient } from "pg";
import { receiptConversationEligibilitySql } from "../../../shared/server/receipt-eligibility";
import { isMessagingReceiptSequence, isMessagingReceiptWitness, messagingReceiptLimits, type MessagingConversationReceipts, type MessagingReceiptRange, type MessagingReceiptWitness, type MessagingReceiptsInput, type MessagingReceiptsResponse } from "../../../shared/messaging-receipts";
import { publishRealtimeEvent } from "../../../shared/server/realtime-event-publisher";
import type { TrustedMessagingActor } from "./actor";
import { authorizeConversation } from "./eligibility";
import { withMessagingTransaction } from "./transactions";
import { MessagingError, type MessagingActorIdentity, type MessagingPolicyContext, type ConversationRecord } from "./types";
import { validateUuid } from "./validation";
import { decodeReceiptRanges, encodeReceiptRanges, intersectReceiptRanges, mergeReceiptRanges, receiptRangeContains } from "./receipt-ranges";
import type { ReceiptProofCodec } from "./receipt-proof";

type ConversationContext = MessagingPolicyContext & { conversation: ConversationRecord };
type ReceiptScope = { available: boolean; identityId: string; policyGeneration: string; revision: string; readAccessGeneration: string; readReceiptGeneration: string; enabled: boolean };
export function validateReceiptWitnesses(value: unknown): readonly MessagingReceiptWitness[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > messagingReceiptLimits.proofs || !value.every(isMessagingReceiptWitness)) throw new MessagingError("INVALID_INPUT");
  return value;
}
export async function lockReceiptScope(client: PoolClient, identity: MessagingActorIdentity, context: ConversationContext): Promise<ReceiptScope> {
  const own = context.participants.find((participant) => participant.userId === identity.userId)!;
  // Before a private read UPDATE can lock its existing recovery head, serialize
  // consent against both API writers and supported direct SQL preference DML.
  await client.query('SELECT "userId" FROM account_presence_preference WHERE "userId"=$1 FOR SHARE', [identity.userId]);
  const row = (await client.query<ReceiptScope>(`SELECT ${receiptConversationEligibilitySql("$2", "c")} AS available,
    cp."identityId" AS "identityId",c."receiptPolicyGeneration"::text AS "policyGeneration",c."receiptRevision"::text AS revision,
    cp."readAccessGeneration"::text AS "readAccessGeneration",COALESCE(preference."readReceiptGeneration",0)::text AS "readReceiptGeneration",
    COALESCE(preference."sendReadReceipts",false) AS enabled
    FROM conversation c JOIN conversation_participant cp ON cp."conversationId"=c.id AND cp."identityId"=$3
    LEFT JOIN account_presence_preference preference ON preference."userId"=$2 WHERE c.id=$1`, [context.conversation.id, identity.userId, own.identityId])).rows[0];
  if (!row) throw new MessagingError("NOT_AUTHORIZED"); return row;
}
export async function issueMessageReceiptProof(client: PoolClient, identity: MessagingActorIdentity, context: ConversationContext, sequences: readonly string[], codec: ReceiptProofCodec) {
  if (!sequences.length) return undefined;
  const scope = await lockReceiptScope(client, identity, context);
  if (!scope.available) return undefined;
  return codec.issue({ ...identity, conversationId: context.conversation.id, readAccessGeneration: scope.readAccessGeneration,
    policyGeneration: scope.policyGeneration, readReceiptGeneration: scope.readReceiptGeneration, readSharingEnabled: scope.enabled },
  mergeReceiptRanges(sequences.map((sequence) => ({ fromSequence: sequence, toSequence: sequence }))));
}
function provedCoverage(codec: ReceiptProofCodec, witnesses: readonly MessagingReceiptWitness[], identity: MessagingActorIdentity, context: ConversationContext, scope: ReceiptScope, reading: boolean) {
  return mergeReceiptRanges(witnesses.flatMap((witness) => {
    const proof = codec.verify(witness, { ...identity, conversationId: context.conversation.id });
    if (!proof || proof.policyGeneration !== scope.policyGeneration || proof.readAccessGeneration !== scope.readAccessGeneration ||
        reading && (!scope.enabled || !proof.readSharingEnabled || proof.readReceiptGeneration !== scope.readReceiptGeneration)) return [];
    return proof.coverage;
  }));
}
async function compactOwnReadGaps(client: PoolClient, conversationId: string, identityId: string, ranges: readonly MessagingReceiptRange[]) {
  // Own-authored positions carry no public receipt meaning. Bridge only fully
  // populated own-message gaps, bounded to one page's width and 512 candidates.
  // The existing covering conversation/sequence index bounds all metadata work;
  // a missing or peer-authored position prevents bridging that entire gap.
  const gaps = ranges.slice(1).flatMap((range, index) => {
    const from = BigInt(ranges[index].toSequence) + BigInt(1), to = BigInt(range.fromSequence) - BigInt(1);
    return from <= to && to - from < BigInt(100) ? [{ fromSequence: String(from), toSequence: String(to) }] : [];
  }).slice(0, 512);
  if (!gaps.length) return [...ranges];
  const bridged = await client.query<MessagingReceiptRange>(`SELECT gap.first::text AS "fromSequence",gap.last::text AS "toSequence"
    FROM unnest($3::bigint[],$4::bigint[]) gap(first,last)
    LEFT JOIN message m ON m."conversationId"=$1 AND m.sequence>=gap.first AND m.sequence<=gap.last AND m."senderIdentityId"=$2
    GROUP BY gap.first,gap.last HAVING count(m.sequence)=gap.last-gap.first+1`,
  [conversationId, identityId, gaps.map((gap) => gap.fromSequence), gaps.map((gap) => gap.toSequence)]);
  return mergeReceiptRanges([...ranges, ...bridged.rows]);
}
async function saveCoverage(client: PoolClient, identity: MessagingActorIdentity, context: ConversationContext, scope: ReceiptScope, delivery: readonly MessagingReceiptRange[], reading: readonly MessagingReceiptRange[]) {
  // Signed pages can contain both authors. Only bodies incoming to this actor
  // are receipt evidence for the counterpart. Each verified page has at most
  // 100 bodies; bounded range joins use the conversation/sequence index rather
  // than scanning unrelated history between separated proof segments.
  const claimed = mergeReceiptRanges([...delivery, ...reading]);
  if (!claimed.length) return scope.revision;
  const incoming = (await client.query<{ delivered: string; read: string }>(`
    SELECT COALESCE(range_agg(int8range(m.sequence,CASE WHEN m.sequence=9223372036854775807 THEN NULL ELSE m.sequence+1 END,'[)')),'{}'::int8multirange)::text AS delivered,
      COALESCE(range_agg(int8range(m.sequence,CASE WHEN m.sequence=9223372036854775807 THEN NULL ELSE m.sequence+1 END,'[)')) FILTER(WHERE $4::int8multirange @> m.sequence),'{}'::int8multirange)::text AS read
    FROM unnest($3::int8multirange) coverage(value)
    JOIN message m ON m."conversationId"=$1 AND m.sequence>=lower(coverage.value)
      AND m.sequence<=COALESCE(upper(coverage.value)-1,9223372036854775807)
    WHERE m."senderIdentityId"<>$2`, [context.conversation.id, scope.identityId, encodeReceiptRanges(claimed), encodeReceiptRanges(reading)])).rows[0];
  const incomingDelivered = decodeReceiptRanges(incoming.delivered);
  reading = decodeReceiptRanges(incoming.read);
  if (!incomingDelivered.length) return scope.revision;
  // A genuinely mixed applied page keeps its exact signed full-body interval
  // as neutral internal compression. Own-only claims above cannot mutate it.
  const existing = (await client.query<{ policyGeneration: string; delivered: string; readReceiptGeneration: string; read: string }>(`SELECT "policyGeneration"::text AS "policyGeneration","deliveredRanges"::text AS delivered,
    "readReceiptGeneration"::text AS "readReceiptGeneration","readRanges"::text AS read FROM conversation_receipt WHERE "conversationId"=$1 AND "identityId"=$2 FOR UPDATE`, [context.conversation.id, scope.identityId])).rows[0];
  const samePolicy = existing?.policyGeneration === scope.policyGeneration;
  const oldDelivered = existing && samePolicy ? decodeReceiptRanges(existing.delivered) : [];
  const oldRead = existing && samePolicy && existing.readReceiptGeneration === scope.readReceiptGeneration ? decodeReceiptRanges(existing.read) : [];
  const readUnion = mergeReceiptRanges([...oldRead, ...reading]);
  const read = reading.length ? await compactOwnReadGaps(client, context.conversation.id, scope.identityId, readUnion) : readUnion;
  const delivered = mergeReceiptRanges([...oldDelivered, ...delivery, ...read]);
  // Retain confirmed evidence without inventing coverage or aborting a valid
  // private read when unusually fragmented acknowledgements reach the bound.
  if (delivered.length > messagingReceiptLimits.ranges || read.length > messagingReceiptLimits.ranges) return scope.revision;
  const deliveryChanged = JSON.stringify(delivered) !== JSON.stringify(oldDelivered);
  const readChanged = JSON.stringify(read) !== JSON.stringify(oldRead);
  if (!deliveryChanged && !readChanged) return scope.revision;
  await client.query(`INSERT INTO conversation_receipt ("conversationId","identityId","policyGeneration","deliveredRanges","readReceiptGeneration","readRanges") VALUES ($1,$2,$3,$4::int8multirange,$5,$6::int8multirange)
    ON CONFLICT ("conversationId","identityId") DO UPDATE SET "policyGeneration"=EXCLUDED."policyGeneration","deliveredRanges"=EXCLUDED."deliveredRanges","readReceiptGeneration"=EXCLUDED."readReceiptGeneration","readRanges"=EXCLUDED."readRanges"`,
  [context.conversation.id, scope.identityId, scope.policyGeneration, encodeReceiptRanges(delivered), scope.readReceiptGeneration, encodeReceiptRanges(read)]);
  const revision = (await client.query<{ revision: string }>('UPDATE conversation SET "receiptRevision"="receiptRevision"+1 WHERE id=$1 RETURNING "receiptRevision"::text AS revision', [context.conversation.id])).rows[0].revision;
  const peers = context.participants.flatMap((participant) => participant.userId && participant.userId !== identity.userId ? [participant.userId] : []);
  await client.query("SELECT messaging_append_receipt_sync_change(current_schema(),$1::text[],$2::uuid)", [peers, context.conversation.id]);
  await publishRealtimeEvent(client, { type: "message.receipts_changed", conversationId: context.conversation.id, userId: identity.userId });
  return revision;
}
export async function applyShareableRead(client: PoolClient, identity: MessagingActorIdentity, context: ConversationContext, scope: ReceiptScope, previous: string, current: string, witnesses: readonly MessagingReceiptWitness[], codec: ReceiptProofCodec) {
  if (!scope.available || !scope.enabled || BigInt(current) <= BigInt(previous)) return;
  const coverage = provedCoverage(codec, witnesses, identity, context, scope, true);
  const reading = intersectReceiptRanges(coverage, String(BigInt(previous) + BigInt(1)), current);
  if (reading.length) await saveCoverage(client, identity, context, scope, [], reading);
}
const unavailable = (conversationId: string): MessagingConversationReceipts => ({ conversationId, available: false, revision: "0", policyGeneration: "0", disclosureGeneration: "0", delivered: [], read: [], latestOutgoing: null });
export function createMessagingReceipts(pool: Pick<Pool, "connect">, codec: ReceiptProofCodec) {
  return {
    async acknowledge(actor: TrustedMessagingActor, conversationId: string, raw: unknown) {
      const id = validateUuid(conversationId), witnesses = validateReceiptWitnesses(raw);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, id, "read"), scope = await lockReceiptScope(client, identity, context);
        if (!scope.available) throw new MessagingError("NOT_AUTHORIZED");
        const coverage = provedCoverage(codec, witnesses, identity, context, scope, false);
        // Every supplied claim must be current valid body coverage. An invalid
        // token cannot partially succeed or fill a missing delivery interval.
        if (witnesses.some((witness) => !provedCoverage(codec, [witness], identity, context, scope, false).length) || !coverage.length) throw new MessagingError("INVALID_INPUT");
        const revision = await saveCoverage(client, identity, context, scope, coverage, []);
        return { accepted: true as const, revision };
      });
    },
    async projection(actor: TrustedMessagingActor, input: MessagingReceiptsInput): Promise<MessagingReceiptsResponse> {
      if (!Array.isArray(input.conversationIds) || input.conversationIds.length > 50 || new Set(input.conversationIds).size !== input.conversationIds.length) throw new MessagingError("INVALID_INPUT");
      const ids = input.conversationIds.map(validateUuid), window = input.window;
      if (window && (!ids.includes(validateUuid(window.conversationId)) || !isMessagingReceiptSequence(window.fromSequence) || !isMessagingReceiptSequence(window.toSequence) || BigInt(window.toSequence) < BigInt(window.fromSequence) || BigInt(window.toSequence) - BigInt(window.fromSequence) >= BigInt(300))) throw new MessagingError("INVALID_INPUT");
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const result = await client.query<{ id: string; available: boolean; revision: string; policyGeneration: string; disclosureGeneration: string; delivered: string; read: string; outgoingSequences: string[]; latestId: string | null; latestSequence: string | null; latestOwn: boolean }>(`
          WITH requested AS MATERIALIZED (SELECT id,ordinal FROM unnest($1::uuid[]) WITH ORDINALITY requested(id,ordinal)), allowed AS MATERIALIZED (
            SELECT c.id,c."receiptPolicyGeneration",c."receiptRevision",own."identityId" AS own,peer."identityId" AS peer
            FROM requested JOIN conversation c ON c.id=requested.id
            JOIN conversation_participant own ON own."conversationId"=c.id JOIN messaging_identity oi ON oi.id=own."identityId" AND oi."userId"=$2
            JOIN conversation_participant peer ON peer."conversationId"=c.id AND peer."identityId"<>own."identityId"
            WHERE ${receiptConversationEligibilitySql("$2", "c")}
          ) SELECT requested.id,allowed.id IS NOT NULL AS available,COALESCE(allowed."receiptRevision",0)::text AS revision,
            COALESCE(allowed."receiptPolicyGeneration",0)::text AS "policyGeneration",COALESCE(preference."readReceiptGeneration",0)::text AS "disclosureGeneration",
            CASE WHEN receipt."policyGeneration"=allowed."receiptPolicyGeneration" THEN receipt."deliveredRanges" ELSE '{}'::int8multirange END::text AS delivered,
            CASE WHEN receipt."policyGeneration"=allowed."receiptPolicyGeneration" AND preference."sendReadReceipts" IS TRUE AND receipt."readReceiptGeneration"=preference."readReceiptGeneration" THEN receipt."readRanges" ELSE '{}'::int8multirange END::text AS read,
            COALESCE(outgoing.sequences,ARRAY[]::text[]) AS "outgoingSequences",
            latest.id AS "latestId",latest.sequence::text AS "latestSequence",COALESCE(latest."senderIdentityId"=allowed.own,false) AS "latestOwn"
          FROM requested LEFT JOIN allowed ON allowed.id=requested.id
          LEFT JOIN conversation_receipt receipt ON receipt."conversationId"=allowed.id AND receipt."identityId"=allowed.peer
          LEFT JOIN messaging_identity pi ON pi.id=allowed.peer LEFT JOIN account_presence_preference preference ON preference."userId"=pi."userId"
          LEFT JOIN LATERAL (SELECT array_agg(m.sequence::text ORDER BY m.sequence) AS sequences FROM message m
            WHERE allowed.id=$3::uuid AND m."conversationId"=allowed.id AND m."senderIdentityId"=allowed.own
              AND m.sequence>=$4::bigint AND m.sequence<=$5::bigint) outgoing ON true
          LEFT JOIN LATERAL (SELECT id,sequence,"senderIdentityId" FROM message WHERE "conversationId"=allowed.id ORDER BY sequence DESC LIMIT 1) latest ON true
          ORDER BY requested.ordinal`, [ids, identity.userId, window?.conversationId ?? null, window?.fromSequence ?? null, window?.toSequence ?? null]);
        return { items: result.rows.map((row) => {
          if (!row.available) return unavailable(row.id);
          const delivered = decodeReceiptRanges(row.delivered), read = decodeReceiptRanges(row.read);
          const latestOutgoing = row.latestOwn && row.latestId && row.latestSequence ? { messageId: row.latestId, sequence: row.latestSequence,
            status: receiptRangeContains(read, row.latestSequence) ? "read" as const : receiptRangeContains(delivered, row.latestSequence) ? "delivered" as const : "sent" as const } : null;
          const selected = window && window.conversationId === row.id ? window : undefined;
          // Defense for historical/manual rows: expose activity only for this
          // viewer's outgoing messages, never for the counterpart's own bodies.
          const outgoingDelivered = mergeReceiptRanges(row.outgoingSequences.filter((sequence) => receiptRangeContains(delivered, sequence)).map((sequence) => ({ fromSequence: sequence, toSequence: sequence })));
          const outgoingRead = mergeReceiptRanges(row.outgoingSequences.filter((sequence) => receiptRangeContains(read, sequence)).map((sequence) => ({ fromSequence: sequence, toSequence: sequence })));
          return { conversationId: row.id, available: true, revision: row.revision, policyGeneration: row.policyGeneration, disclosureGeneration: row.disclosureGeneration,
            delivered: selected ? outgoingDelivered : [], read: selected ? outgoingRead : [], latestOutgoing };
        }) };
      });
    },
  };
}
