import type { Pool } from "pg";
import type { MessagingSyncChange, MessagingSyncResponse } from "../../../shared/messaging-sync";
import { conversationAccessSql } from "./access-sql";
import type { TrustedMessagingActor } from "./actor";
import { createMessagingSyncCursorCodec } from "./sync-cursor";
import { withMessagingTransaction } from "./transactions";
import { MessagingError } from "./types";
import { receiptConversationEligibilitySql } from "../../../shared/server/receipt-eligibility";

export type MessagingRecoveryDiagnostic = Readonly<{ event: "messaging_sync_full_reconciliation"; reason: "initial" | "invalid_cursor" | "expired_cursor" | "journal_gap" | "policy_deadline" }>;

export function createMessagingRecovery(pool: Pick<Pool, "connect">, options: Readonly<{ secret: string; diagnostic?(event: MessagingRecoveryDiagnostic): void }>) {
  const codec = createMessagingSyncCursorCodec(options.secret);
  return Object.freeze({
    read(actor: TrustedMessagingActor, input: Readonly<{ cursor?: string; limit?: number; version?: 2 }> = {}): Promise<MessagingSyncResponse> {
      const limit = input.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || input.version !== undefined && input.version !== 2 || input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 2048)) throw new MessagingError("INVALID_INPUT");
      const version = input.version ?? 1;
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        // The writer and cleaner both lock this same per-recipient head before
        // changing the journal. SHARE holds a stable floor/page until commit.
        const state = await client.query<{ version: string | null; retainedThrough: string | null; nowMs: string }>(`WITH head AS MATERIALIZED (
          SELECT version,"retainedThrough" FROM messaging_sync_state WHERE "userId"=$1 FOR SHARE
        ) SELECT head.version,head."retainedThrough",floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text AS "nowMs"
          FROM (VALUES (1)) seed(value) LEFT JOIN head ON true`, [identity.userId]);
        const head = BigInt(state.rows[0]?.version ?? "0");
        const floor = BigInt(state.rows[0]?.retainedThrough ?? "0");
        const deadline = async (): Promise<bigint | undefined> => {
          // Ban expiry can restore a hidden conversation without any SQL write.
          // This is a policy recheck deadline, never the journal ordering key.
          // Include currently inaccessible memberships so restoration is found.
          const result = await client.query<{ recheckAt: string | null }>(`SELECT ceil(extract(epoch FROM min(account."banExpires"))*1000)::bigint::text AS "recheckAt"
            FROM messaging_identity owner_identity
            JOIN conversation_participant owner ON owner."identityId"=owner_identity.id
            JOIN conversation_participant member ON member."conversationId"=owner."conversationId"
            JOIN messaging_identity member_identity ON member_identity.id=member."identityId"
            JOIN "user" account ON account.id=member_identity."userId"
            WHERE owner_identity."userId"=$1 AND owner.status='active' AND owner."leftAt" IS NULL
              AND member.status='active' AND member."leftAt" IS NULL
              AND account.banned IS TRUE AND isfinite(account."banExpires") AND account."banExpires">clock_timestamp()`, [identity.userId]);
          return result.rows[0]?.recheckAt == null ? undefined : BigInt(result.rows[0].recheckAt);
        };
        const full = async (reason: MessagingRecoveryDiagnostic["reason"]): Promise<MessagingSyncResponse> => {
          const response: MessagingSyncResponse = { version, nextCursor: codec.encode(identity, { position: head, upper: null, recheckAt: await deadline() }), hasMore: false, requiresFullSync: true, changes: [] };
          try { options.diagnostic?.({ event: "messaging_sync_full_reconciliation", reason }); } catch { /* Diagnostics cannot authorize or interrupt recovery. */ }
          return response;
        };
        const decoded = input.cursor === undefined ? null : codec.decode(identity, input.cursor);
        if (input.cursor === undefined) return full("initial");
        if (!decoded || decoded.position > head || decoded.upper !== null && decoded.upper > head) return full("invalid_cursor");
        if (decoded.position < floor) return full("expired_cursor");
        if (decoded.recheckAt !== undefined && decoded.recheckAt <= BigInt(state.rows[0].nowMs)) return full("policy_deadline");
        const upper = decoded.upper ?? head;
        const page = await client.query<{ version: string; kind: string; conversationId: string | null }>('SELECT version,kind,"conversationId" FROM messaging_sync_change WHERE "userId"=$1 AND version>$2 AND version<=$3 ORDER BY version LIMIT $4', [identity.userId, String(decoded.position), String(upper), limit + 1]);
        const rows = page.rows.slice(0, limit);
        let position = decoded.position;
        for (const row of rows) {
          if (BigInt(row.version) !== position + BigInt(1) || !["conversation", "workspace", "receipts"].includes(row.kind) || (row.kind !== "workspace" && row.conversationId === null)) return full("journal_gap");
          position++;
        }
        const hasMore = page.rows.length > limit;
        if (!hasMore && position !== upper) return full("journal_gap");
        const ids = [...new Set(rows.flatMap((row) => row.conversationId === null ? [] : [row.conversationId]))];
        const allowed = ids.length ? new Set((await client.query<{ id: string }>(`SELECT c.id FROM conversation c WHERE c.id=ANY($2::uuid[]) AND ${conversationAccessSql("$1", "c")}`, [identity.userId, ids])).rows.map((row) => row.id)) : new Set<string>();
        const receiptIds = [...new Set(rows.filter((row) => row.kind === "receipts" && row.conversationId !== null).map((row) => row.conversationId!))];
        const receiptAllowed = version === 2 && receiptIds.length ? new Set((await client.query<{ id: string }>(`SELECT c.id FROM conversation c WHERE c.id=ANY($2::uuid[]) AND ${receiptConversationEligibilitySql("$1", "c")}`, [identity.userId, receiptIds])).rows.map((row) => row.id)) : new Set<string>();
        const generic = rows.some((row) => row.conversationId === null || !allowed.has(row.conversationId) || version === 2 && row.kind === "receipts" && !receiptAllowed.has(row.conversationId));
        const changes: MessagingSyncChange[] = generic ? [{ type: "conversation.changed", conversationId: null }] : [...new Map(rows.map((row) => {
          const change: MessagingSyncChange = { type: version === 2 && row.kind === "receipts" ? "receipts.changed" : "conversation.changed", conversationId: row.conversationId! };
          return [`${change.type}:${change.conversationId}`, change] as const;
        })).values()];
        const futureDeadline = rows.length ? await deadline() : decoded.recheckAt;
        // An existing deadline can pass after the head read but before this
        // query. Retain it until a full snapshot actually repairs all views.
        const recheckAt = decoded.recheckAt === undefined ? futureDeadline : futureDeadline === undefined || decoded.recheckAt < futureDeadline ? decoded.recheckAt : futureDeadline;
        return { version, nextCursor: codec.encode(identity, { position, upper: hasMore ? upper : null, recheckAt }), hasMore, requiresFullSync: false, changes };
      });
    },
  });
}
