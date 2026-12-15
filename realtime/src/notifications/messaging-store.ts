import { conversationAccessSql } from "../../../shared/server/messaging-access-sql";
import { isPositiveMessagingSequence } from "../../../shared/realtime/messaging-events";
import type { Queryable } from "../auth/store";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUser = (value: string) => value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
const validSequence = (value: string) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
export type MessageCreatedState = Readonly<{ conversationId: string; messageId: string; sequence: string; senderUserId: string; participantUserIds: readonly string[] }>;
export type MessageReadState = Readonly<{ conversationId: string; userId: string; sequence: string }>;

// One bounded query per notification, using the existing authentication pool.
// Only identifiers, sequences and current policy columns are read.
export function createMessagingNotificationStore(database: Queryable) {
  const messageCreatedState = async (conversationId: string, messageId: string): Promise<MessageCreatedState | null> => {
    if (!uuid.test(conversationId) || !uuid.test(messageId)) return null;
    const result = await database.query<{ conversationId: string; messageId: string; sequence: string; senderUserId: string; userId: string }>(`
      SELECT c.id AS "conversationId",m.id AS "messageId",m.sequence::text,
        sender."userId" AS "senderUserId",recipient.id AS "userId"
      FROM message m JOIN conversation c ON c.id=m."conversationId"
      JOIN messaging_identity sender ON sender.id=m."senderIdentityId"
      JOIN conversation_participant participant ON participant."conversationId"=c.id
      JOIN messaging_identity identity ON identity.id=participant."identityId"
      JOIN "user" recipient ON recipient.id=identity."userId"
      WHERE c.id=$1 AND m.id=$2 AND sender."userId" IS NOT NULL
        AND ${conversationAccessSql({ userAlias: "recipient" })}
      ORDER BY recipient.id LIMIT 3`, [conversationId, messageId]);
    const first = result.rows[0];
    if (!first || !isPositiveMessagingSequence(first.sequence) || !validUser(first.senderUserId)) return null;
    return Object.freeze({ conversationId: first.conversationId, messageId: first.messageId, sequence: first.sequence, senderUserId: first.senderUserId,
      participantUserIds: Object.freeze(result.rows.map((row) => row.userId).filter(validUser)) });
  };
  const messageReadState = async (conversationId: string, userId: string, sequence: string): Promise<MessageReadState | null> => {
    if (!uuid.test(conversationId) || !validUser(userId) || !validSequence(sequence)) return null;
    const result = await database.query<{ userId: string; sequence: string }>(`
      SELECT recipient.id AS "userId",participant."lastReadSequence"::text AS sequence
      FROM conversation c JOIN conversation_participant participant ON participant."conversationId"=c.id
      JOIN messaging_identity identity ON identity.id=participant."identityId"
      JOIN "user" recipient ON recipient.id=identity."userId"
      WHERE c.id=$1 AND recipient.id=$2 AND participant."lastReadSequence">=$3::bigint
        AND EXISTS(SELECT 1 FROM message m WHERE m."conversationId"=c.id AND m.sequence=$3::bigint)
        AND ${conversationAccessSql({ userAlias: "recipient" })}
      LIMIT 1`, [conversationId, userId, sequence]);
    const row = result.rows[0];
    return row && isPositiveMessagingSequence(row.sequence) ? Object.freeze({ conversationId, userId: row.userId, sequence: row.sequence }) : null;
  };
  return {
    messageCreatedState,
    messageReadState,
    async conversationCapabilityRecipients(conversationId: string): Promise<readonly string[]> {
      if (!uuid.test(conversationId)) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId" FROM conversation c
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND ${conversationAccessSql({ userAlias: "recipient" })}
        ORDER BY recipient.id LIMIT 3`, [conversationId]);
      return result.rows.map((row) => row.userId).filter(validUser);
    },
    // Compatibility entry points for existing callers/benchmarks. Live handlers
    // use the richer lookup once for both live and unread-count delivery.
    async messageCreatedRecipients(conversationId: string, messageId: string): Promise<readonly string[]> {
      const current = await messageCreatedState(conversationId, messageId);
      return current?.participantUserIds.filter((userId) => userId !== current.senderUserId) ?? [];
    },
    async messageReadRecipient(conversationId: string, userId: string, sequence: string): Promise<string | null> {
      return (await messageReadState(conversationId, userId, sequence))?.userId ?? null;
    },
    async archiveRecipient(conversationId: string, userId: string): Promise<string | null> {
      if (!uuid.test(conversationId) || !validUser(userId)) return null;
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId" FROM conversation c
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND recipient.id=$2 AND ${conversationAccessSql({ userAlias: "recipient" })} LIMIT 1`, [conversationId, userId]);
      return result.rows[0]?.userId ?? null;
    },
  };
}

export type MessagingNotificationStore = ReturnType<typeof createMessagingNotificationStore>;
