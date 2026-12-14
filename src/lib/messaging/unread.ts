import type { PoolClient } from "pg";
import { conversationAccessSql } from "./access-sql";
import type { UnreadCounts } from "./types";

type QueryClient = Pick<PoolClient, "query">;

// Archived conversations intentionally remain in these counts: archive is a
// personal organizational flag, not a read operation or authorization change.
export async function selectUnreadCounts(client: QueryClient, actorUserId: string): Promise<UnreadCounts> {
  const result = await client.query<UnreadCounts>(`
    SELECT count(m.id)::text AS "unreadMessages",count(DISTINCT m."conversationId")::text AS "unreadConversations"
    FROM messaging_identity viewer
    JOIN conversation_participant own ON own."identityId"=viewer.id
    JOIN conversation c ON c.id=own."conversationId"
    JOIN message m ON m."conversationId"=c.id AND m.sequence>own."lastReadSequence" AND m."senderIdentityId"<>viewer.id
    WHERE viewer."userId"=$1 AND ${conversationAccessSql("$1")}
  `, [actorUserId]);
  return Object.freeze(result.rows[0]);
}

export async function selectConversationUnreadCount(client: QueryClient, conversationId: string, viewerIdentityId: string): Promise<string> {
  const result = await client.query<{ count: string }>(`
    SELECT count(*)::text AS count FROM conversation_participant own
    JOIN message m ON m."conversationId"=own."conversationId" AND m.sequence>own."lastReadSequence" AND m."senderIdentityId"<>own."identityId"
    WHERE own."conversationId"=$1 AND own."identityId"=$2
  `, [conversationId, viewerIdentityId]);
  return result.rows[0].count;
}
