import type { PoolClient } from "pg";
import { MessagingError } from "./types";

type QueryClient = Pick<PoolClient, "query">;

export async function lockBlockingIdentities(client: QueryClient, actorUserId: string, targetUserId: string): Promise<readonly [string, string]> {
  if (actorUserId === targetUserId) throw new MessagingError("INVALID_INPUT");
  const members = await client.query<{ id: string }>('SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE', [[actorUserId, targetUserId]]);
  if (members.rowCount !== 2) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
  await client.query(`
    INSERT INTO messaging_identity ("userId") SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id
    ON CONFLICT ("userId") DO NOTHING
  `, [[actorUserId, targetUserId]]);
  // This matches the authorization loader's global lock order. Foreign-key
  // checks on new blocks wait behind a send's identity locks, closing the
  // otherwise un-lockable "there is no block row" authorization race.
  const identities = await client.query<{ id: string; userId: string }>('SELECT id,"userId" FROM messaging_identity WHERE "userId"=ANY($1::text[]) ORDER BY id FOR UPDATE', [[actorUserId, targetUserId]]);
  const actorId = identities.rows.find((row) => row.userId === actorUserId)?.id;
  const targetId = identities.rows.find((row) => row.userId === targetUserId)?.id;
  if (!actorId || !targetId) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
  return [actorId, targetId];
}

export async function insertBlock(client: QueryClient, actorIdentityId: string, targetIdentityId: string): Promise<void> {
  await client.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2) ON CONFLICT DO NOTHING', [actorIdentityId, targetIdentityId]);
}

export async function removeBlock(client: QueryClient, actorIdentityId: string, targetIdentityId: string): Promise<void> {
  await client.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [actorIdentityId, targetIdentityId]);
}
