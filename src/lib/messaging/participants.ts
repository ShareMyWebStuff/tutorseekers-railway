import type { PoolClient } from "pg";

type QueryClient = Pick<PoolClient, "query">;

export async function advanceParticipantRead(client: QueryClient, conversationId: string, identityId: string, sequence: string): Promise<string | null> {
  const result = await client.query<{ lastReadSequence: string }>(`
    UPDATE conversation_participant participant SET
      "lastReadSequence"=GREATEST(participant."lastReadSequence",$3::bigint),
      "lastReadAt"=CASE WHEN $3::bigint>participant."lastReadSequence" THEN clock_timestamp() ELSE participant."lastReadAt" END
    WHERE participant."conversationId"=$1 AND participant."identityId"=$2
      AND ($3::bigint=0 OR EXISTS(SELECT 1 FROM message WHERE "conversationId"=$1 AND sequence=$3::bigint))
    RETURNING "lastReadSequence"::text
  `, [conversationId, identityId, sequence]);
  return result.rows[0]?.lastReadSequence ?? null;
}

export async function setParticipantArchive(client: QueryClient, conversationId: string, identityId: string, archived: boolean): Promise<boolean> {
  const result = await client.query(`
    UPDATE conversation_participant SET "archivedAt"=CASE WHEN $3::boolean THEN COALESCE("archivedAt",clock_timestamp()) ELSE NULL END
    WHERE "conversationId"=$1 AND "identityId"=$2
      AND ("archivedAt" IS NOT NULL) IS DISTINCT FROM $3::boolean
  `, [conversationId, identityId, archived]);
  return result.rowCount === 1;
}

// The caller has authorized and locked these current conversation participants.
// Restore only their archive flags; membership and read positions stay intact.
export async function restoreArchivedConversationParticipants(client: QueryClient, conversationId: string, authorizedIdentityIds: readonly string[]): Promise<void> {
  await client.query(`
    UPDATE conversation_participant SET "archivedAt"=NULL
    WHERE "conversationId"=$1 AND "identityId"=ANY($2::uuid[])
      AND status='active' AND "leftAt" IS NULL AND "archivedAt" IS NOT NULL
  `, [conversationId, authorizedIdentityIds]);
}
