import type { PoolClient } from "pg";
import type { MessageRecord } from "./types";

export type StoredMessage = MessageRecord;

type MessageRow = Omit<StoredMessage, "createdAt"> & { createdAt: Date };
type QueryClient = Pick<PoolClient, "query">;

const messageColumns = `m.id, m."conversationId", m."senderIdentityId", i."userId" AS "senderUserId",
  m.sequence::text, m.body, m."createdAt", m."clientMessageId"`;

const messageRecord = (row: MessageRow): StoredMessage => Object.freeze({ ...row, createdAt: row.createdAt.toISOString() });

// Internal persistence primitives. The repository first authorizes its trusted
// actor and locks the participants/conversation in the same transaction.
export async function findIdempotentMessage(client: QueryClient, senderIdentityId: string, clientMessageId: string): Promise<StoredMessage | null> {
  const result = await client.query<MessageRow>(`
    SELECT ${messageColumns}
    FROM message m JOIN messaging_identity i ON i.id=m."senderIdentityId"
    WHERE m."senderIdentityId"=$1 AND m."clientMessageId"=$2
  `, [senderIdentityId, clientMessageId]);
  return result.rows[0] ? messageRecord(result.rows[0]) : null;
}

export async function insertMessage(client: QueryClient, conversationId: string, senderIdentityId: string, body: string, clientMessageId?: string): Promise<StoredMessage> {
  const allocation = await client.query<{ sequence: string }>(`
    UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1
    WHERE id=$1 AND status='active' AND "nextMessageSequence"<9223372036854775807
    RETURNING ("nextMessageSequence"-1)::text AS sequence
  `, [conversationId]);
  const sequence = allocation.rows[0]?.sequence;
  if (!sequence) throw new Error("Message ordering is unavailable.");
  const inserted = await client.query<MessageRow>(`
    WITH m AS (
      INSERT INTO message ("conversationId","senderIdentityId",sequence,body,"clientMessageId")
      VALUES ($1,$2,$3::bigint,$4,$5)
      RETURNING *
    )
    SELECT ${messageColumns} FROM m JOIN messaging_identity i ON i.id=m."senderIdentityId"
  `, [conversationId, senderIdentityId, sequence, body, clientMessageId ?? null]);
  return messageRecord(inserted.rows[0]);
}

export async function selectMessages(client: QueryClient, conversationId: string, limit: number, beforeSequence?: string): Promise<StoredMessage[]> {
  const result = await client.query<MessageRow>(`
    SELECT ${messageColumns}
    FROM message m JOIN messaging_identity i ON i.id=m."senderIdentityId"
    WHERE m."conversationId"=$1 AND ($2::bigint IS NULL OR m.sequence<$2::bigint)
    ORDER BY m.sequence DESC LIMIT $3
  `, [conversationId, beforeSequence ?? null, limit]);
  return result.rows.map(messageRecord);
}
