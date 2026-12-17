import type { Pool, PoolClient } from "pg";
import { isAccountRole } from "../../../shared/account-roles";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { assertMessagingSession } from "../messaging/transactions";
import type { AgeCategory, MessagingStatus, TutorVerificationStatus } from "../messaging/types";
import { ChatRoomError, type ChatRoom, type ChatRoomAccount, type ChatRoomMember, type RoomPolicyContext } from "./types";

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const roomColumns = `r.id,r."ownershipType",r."ownerIdentityId",r."createdByIdentityId",r.name,r.description,r.subject,r."educationLevel",r.visibility,r.audience,r.status,r."postingMode",r."maxMembers",r.rules,r."nextMessageSequence"::text,r.version::text,${utc('r."createdAt"')} AS "createdAt",${utc('r."updatedAt"')} AS "updatedAt",${utc('r."archivedAt"')} AS "archivedAt",${utc('r."expiresAt"')} AS "expiresAt"`;
export const memberColumns = `m."roomId",m."identityId",m."membershipRole",m."membershipStatus",${utc('m."joinedAt"')} AS "joinedAt",${utc('m."leftAt"')} AS "leftAt",m."membershipGeneration"::text,m.version::text,m."historyStartSequence"::text,m."lastReadSequence"::text,${utc('m."lastReadAt"')} AS "lastReadAt",${utc('m."createdAt"')} AS "createdAt",${utc('m."updatedAt"')} AS "updatedAt"`;
export const memberSummaryColumns = `m."roomId",m."identityId",m."membershipRole",m."membershipStatus",${utc('m."joinedAt"')} AS "joinedAt",${utc('m."leftAt"')} AS "leftAt",m."membershipGeneration"::text,m.version::text`;
export const messageColumns = `id,"roomId","senderIdentityId","senderMembershipGeneration"::text,"messageSequence"::text,body,"clientMessageId",${utc('"createdAt"')} AS "createdAt"`;

type AccountRow = { id: string; role: string; activeBan: boolean };
type ProfileRow = { userId: string; ageCategory: AgeCategory; tutorVerificationStatus: TutorVerificationStatus; messagingStatus: MessagingStatus };
type IdentityRow = { id: string; userId: string | null };
export type ChatRoomTransaction = Readonly<{
  client: PoolClient; context: RoomPolicyContext; actor: ChatRoomAccount;
  account(userId: string): ChatRoomAccount | null;
}>;

/** Only the actor's/owner's block edges are probed, then matched through the
 * membership primary key. Historical memberships are included so leaving does
 * not accidentally expose a blocked author's retained messages. */
export async function hasRoomBlockConflict(client: PoolClient, roomId: string, sourceIds: readonly string[]): Promise<boolean> {
  const result = await client.query<{ blocked: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM (
      SELECT "blockedIdentityId" AS peer FROM user_block WHERE "blockerIdentityId"=ANY($2::uuid[])
      UNION ALL SELECT "blockerIdentityId" FROM user_block WHERE "blockedIdentityId"=ANY($2::uuid[])
    ) blocked JOIN chat_room_member peer ON peer."roomId"=$1 AND peer."identityId"=blocked.peer
  ) AS blocked`, [roomId, [...new Set(sourceIds)]]);
  return result.rows[0].blocked;
}

export async function loadMember(client: PoolClient, roomId: string, identityId: string): Promise<ChatRoomMember | null> {
  return (await client.query<ChatRoomMember>(`SELECT ${memberColumns} FROM chat_room_member m WHERE m."roomId"=$1 AND m."identityId"=$2`, [roomId, identityId])).rows[0] ?? null;
}
export async function loadRoom(client: PoolClient, roomId: string): Promise<ChatRoom | null> {
  return (await client.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=$1`, [roomId])).rows[0] ?? null;
}

/** Lock order: current accounts (sorted), profiles (sorted), protected identities
 * (sorted), actor session, room, membership. Account/identity SHARE locks are
 * compatible between readers and fence canonical profile/block/deletion writes.
 * No room-member list is loaded to authorize one participant. */
export async function withChatRoomTransaction<Result>(pool: Pick<Pool, "connect">, actor: TrustedMessagingActor,
  options: Readonly<{ roomId?: string; targetUserIds?: readonly string[]; write?: boolean; expectedGeneration?: string }>,
  operation: (transaction: ChatRoomTransaction) => Promise<Result>): Promise<Result> {
  let session;
  try { session = getMessagingActorIdentity(actor); } catch { throw new ChatRoomError("AUTHENTICATION_REQUIRED"); }
  for (let attempt = 0; ; attempt++) {
    let client: PoolClient;
    try { client = await pool.connect(); } catch { throw new ChatRoomError("UNAVAILABLE"); }
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SELECT set_config('statement_timeout','5000ms',true),set_config('lock_timeout','2000ms',true),set_config('idle_in_transaction_session_timeout','10000ms',true)");
      const ownerLink = options.roomId ? (await client.query<{ id: string; userId: string | null }>(`SELECT i.id,i."userId" FROM chat_room r JOIN messaging_identity i ON i.id=r."ownerIdentityId" WHERE r.id=$1`, [options.roomId])).rows[0] : undefined;
      const userIds = [...new Set([session.userId, ...(ownerLink?.userId ? [ownerLink.userId] : []), ...(options.targetUserIds ?? [])])].sort();
      const users = (await client.query<AccountRow>(`SELECT id,role,(banned IS TRUE AND ("banExpires" IS NULL OR "banExpires">clock_timestamp())) AS "activeBan" FROM "user" WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE`, [userIds])).rows;
      const current = users.find(user => user.id === session.userId);
      if (!current) throw new ChatRoomError("AUTHENTICATION_REQUIRED");
      if (current.activeBan) throw new ChatRoomError("NOT_AUTHORIZED", "ACCOUNT_RESTRICTED");
      const profiles = (await client.query<ProfileRow>(`SELECT "userId","ageCategory","tutorVerificationStatus","messagingStatus" FROM messaging_profile WHERE "userId"=ANY($1::text[]) ORDER BY "userId" FOR SHARE`, [userIds])).rows;
      const present = (await client.query<IdentityRow>('SELECT id,"userId" FROM messaging_identity WHERE "userId"=ANY($1::text[])', [userIds])).rows;
      const missing = users.filter(user => !present.some(identity => identity.userId === user.id)).map(user => user.id);
      if (missing.length) await client.query('INSERT INTO messaging_identity ("userId") SELECT id FROM "user" WHERE id=ANY($1::text[]) ORDER BY id ON CONFLICT ("userId") DO NOTHING', [missing]);
      const identities = (await client.query<IdentityRow>('SELECT id,"userId" FROM messaging_identity WHERE "userId"=ANY($1::text[]) OR id=$2::uuid ORDER BY id FOR SHARE', [userIds, ownerLink?.id ?? null])).rows;
      const account = (userId: string): ChatRoomAccount | null => {
        const user = users.find(row => row.id === userId), identity = identities.find(row => row.userId === userId);
        if (!user || !identity) return null;
        const profile = profiles.find(row => row.userId === userId);
        return { identityId: identity.id, userId, role: isAccountRole(user.role) ? user.role : null, activeBan: user.activeBan,
          ageCategory: profile?.ageCategory ?? null, tutorVerificationStatus: profile?.tutorVerificationStatus ?? null, messagingStatus: profile?.messagingStatus ?? null };
      };
      const caller = account(session.userId);
      if (!caller) throw new ChatRoomError("AUTHENTICATION_REQUIRED");
      await assertMessagingSession(client, session);
      let room: ChatRoom | null = null, membership: ChatRoomMember | null = null;
      if (options.roomId) {
        room = (await client.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=$1 FOR ${options.write ? "UPDATE" : "SHARE"}`, [options.roomId])).rows[0] ?? null;
        if (room) membership = await loadMember(client, room.id, caller.identityId!);
      }
      const owner = ownerLink?.userId ? account(ownerLink.userId) : ownerLink ? { identityId: ownerLink.id, userId: null, role: null, ageCategory: null, tutorVerificationStatus: null, messagingStatus: null, activeBan: true } as ChatRoomAccount : null;
      const now = Number((await client.query<{ now: string }>("SELECT (extract(epoch FROM clock_timestamp())*1000)::text AS now")).rows[0].now);
      const blockConflict = room ? await hasRoomBlockConflict(client, room.id, [caller.identityId!, ...(owner?.identityId ? [owner.identityId] : [])]) : false;
      const context: RoomPolicyContext = { actor: caller, room, owner, membership, now, blockConflict, ...(options.expectedGeneration !== undefined ? { expectedGeneration: options.expectedGeneration } : {}) };
      const result = await operation({ client, context, actor: caller, account });
      await assertMessagingSession(client, session);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if ((code === "40P01" || code === "40001") && attempt < 2) continue;
      if (error instanceof ChatRoomError) throw error;
      if (error instanceof Error && error.name === "MessagingError") throw new ChatRoomError("AUTHENTICATION_REQUIRED");
      if (code === "23505") throw new ChatRoomError("CONFLICT");
      if (code === "23514" || code === "23503") throw new ChatRoomError("CONFLICT");
      throw new ChatRoomError("UNAVAILABLE");
    } finally { client.release(); }
  }
}
