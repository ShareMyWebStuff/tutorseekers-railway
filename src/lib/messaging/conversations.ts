import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { conversationAccessSql } from "./access-sql";
import type { ConversationRecord, ParticipantRecord, ConversationCursor } from "./types";

type QueryClient = Pick<PoolClient, "query">;
export type StoredConversation = ConversationRecord & Readonly<{
  lastReadSequence: string;
  lastReadAt: string | null;
  archivedAt: string | null;
}>;
export type StoredParticipant = ParticipantRecord;

// Preserve PostgreSQL's microseconds in the sort cursor. Converting a cursor
// timestamp through a JavaScript Date would lose ordering information.
const conversationColumns = `c.id,c.subject,c."conversationType",c.status,c."createdByIdentityId",creator."userId" AS "createdByUserId",
  to_char(c."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
  to_char(c."updatedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt",
  to_char(c."lastMessageAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastMessageAt",
  c."nextMessageSequence"::text,own."lastReadSequence"::text,
  to_char(own."lastReadAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastReadAt",
  to_char(own."archivedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "archivedAt"`;

export async function insertConversation(client: QueryClient, subject: string, conversationType: "direct" | "supervised", createdByIdentityId: string, participants: readonly { identityId: string; participantType: "member" | "supervising_guardian" }[]): Promise<string> {
  const result = await client.query<{ id: string }>(`
    INSERT INTO conversation (id,subject,"conversationType","createdByIdentityId") VALUES ($1,$2,$3,$4) RETURNING id
  `, [randomUUID(), subject, conversationType, createdByIdentityId]);
  const conversationId = result.rows[0].id;
  await client.query(`
    INSERT INTO conversation_participant ("conversationId","identityId","participantType")
    SELECT $1,member.identity,member.kind FROM unnest($2::uuid[],$3::text[]) AS member(identity,kind)
  `, [conversationId, participants.map((participant) => participant.identityId), participants.map((participant) => participant.participantType)]);
  return conversationId;
}

export async function selectConversation(client: QueryClient, conversationId: string, viewerIdentityId: string): Promise<StoredConversation | null> {
  const result = await client.query<StoredConversation>(`
    SELECT ${conversationColumns}
    FROM conversation c
    JOIN conversation_participant own ON own."conversationId"=c.id AND own."identityId"=$2
    JOIN messaging_identity creator ON creator.id=c."createdByIdentityId"
    WHERE c.id=$1
  `, [conversationId, viewerIdentityId]);
  return result.rows[0] ? Object.freeze(result.rows[0]) : null;
}

export async function selectParticipants(client: QueryClient, conversationId: string): Promise<StoredParticipant[]> {
  const result = await client.query<StoredParticipant>(`
    SELECT p."identityId",i."userId",p."participantType",p.status,
      to_char(p."joinedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "joinedAt",
      to_char(p."leftAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "leftAt"
    FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId"
    WHERE p."conversationId"=$1 ORDER BY p."identityId" LIMIT 4
  `, [conversationId]);
  return result.rows.map((participant) => Object.freeze(participant));
}

export async function selectConversations(client: QueryClient, actorUserId: string, limit: number, cursor?: ConversationCursor, includeArchived = false): Promise<StoredConversation[]> {
  const result = await client.query<StoredConversation>(`
    SELECT ${conversationColumns}
    FROM messaging_identity viewer
    JOIN conversation_participant own ON own."identityId"=viewer.id
    JOIN conversation c ON c.id=own."conversationId"
    JOIN messaging_identity creator ON creator.id=c."createdByIdentityId"
    WHERE viewer."userId"=$1 AND ($2::boolean OR own."archivedAt" IS NULL)
      AND ($3::timestamptz IS NULL OR (c."lastMessageAt",c.id)<($3::timestamptz,$4::uuid))
      AND ${conversationAccessSql("$1")}
    ORDER BY c."lastMessageAt" DESC,c.id DESC LIMIT $5
  `, [actorUserId, includeArchived, cursor?.lastMessageAt ?? null, cursor?.id ?? null, limit]);
  return result.rows.map((conversation) => Object.freeze(conversation));
}
