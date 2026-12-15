import { conversationAccessSql } from "../../../shared/server/messaging-access-sql";
import type { Queryable } from "../auth/store";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUser = (value: string) => value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
const validSequence = (value: string) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");

// Uses the existing bounded authentication query pool. The dedicated LISTEN
// connection never performs business queries, and no message content is read.
export function createMessagingNotificationStore(database: Queryable) {
  return {
    async messageCreatedRecipients(conversationId: string, messageId: string): Promise<readonly string[]> {
      if (!uuid.test(conversationId) || !uuid.test(messageId)) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId"
        FROM message m JOIN conversation c ON c.id=m."conversationId"
        JOIN messaging_identity sender ON sender.id=m."senderIdentityId"
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND m.id=$2 AND sender."userId" IS NOT NULL
          AND participant."identityId"<>m."senderIdentityId"
          AND ${conversationAccessSql({ userAlias: "recipient" })}
        ORDER BY recipient.id LIMIT 2`, [conversationId, messageId]);
      return result.rows.map((row) => row.userId);
    },
    async messageReadRecipient(conversationId: string, userId: string, sequence: string): Promise<string | null> {
      if (!uuid.test(conversationId) || !validUser(userId) || !validSequence(sequence)) return null;
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId"
        FROM conversation c JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND recipient.id=$2 AND participant."lastReadSequence">=$3::bigint
          AND EXISTS(SELECT 1 FROM message m WHERE m."conversationId"=c.id AND m.sequence=$3::bigint)
          AND ${conversationAccessSql({ userAlias: "recipient" })}
        LIMIT 1`, [conversationId, userId, sequence]);
      return result.rows[0]?.userId ?? null;
    },
  };
}

export type MessagingNotificationStore = ReturnType<typeof createMessagingNotificationStore>;
