import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { isAccountRole, type AccountRole } from "../../../shared/account-roles";
import { canReadRoomMessages, canSendRoomMessage } from "../../../src/lib/chat-rooms/permissions";
import type { ChatRoom, ChatRoomAccount, ChatRoomMember, RoomPolicyContext } from "../../../src/lib/chat-rooms/types";

export type RoomPermissionState = Readonly<{
  role: AccountRole; fence: string; sessionExpiresAt: number; expiresAt: number | null;
  visibilityKey: string; visibleSequence: string; canSend: boolean;
  messageVisible?: boolean; relatedUserIds: readonly string[];
}>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = (value: string) => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** SELECT-only policy projection. Names, rules, bodies and private read positions
 * are never selected. Unused presentation fields are placeholders, not records
 * exposed to callers. The same canonical read/send decisions authorize HTTP. */
export function createRoomNotificationStore(pool: Pick<Pool, "connect">) {
  return Object.freeze({
    async lookup(roomId: string, userId: string, sessionId: string, messageId?: string): Promise<RoomPermissionState | null> {
      if (!uuid.test(roomId) || !identifier(userId) || !identifier(sessionId) || (messageId !== undefined && !uuid.test(messageId))) return null;
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const session = (await client.query<{ expires: string; now: string }>(`SELECT extract(epoch FROM "expiresAt")::text AS expires,
          extract(epoch FROM clock_timestamp())::text AS now FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp()`, [sessionId, userId])).rows[0];
        if (!session) { await client.query("COMMIT"); return null; }
        const room = (await client.query<ChatRoom>(`SELECT r.id,r."ownershipType",r."ownerIdentityId",r."createdByIdentityId",
          r.visibility,r.audience,r.status,r."postingMode",r."maxMembers",r."nextMessageSequence"::text,r.version::text,
          ${utc('r."expiresAt"')} AS "expiresAt",'' AS name,NULL::text AS description,NULL::text AS subject,NULL::text AS "educationLevel",NULL::text AS rules,
          '' AS "createdAt",'' AS "updatedAt",NULL::text AS "archivedAt" FROM chat_room r WHERE r.id=$1`, [roomId])).rows[0];
        if (!room) { await client.query("COMMIT"); return null; }
        const accounts = (await client.query<ChatRoomAccount>(`SELECT i.id AS "identityId",u.id AS "userId",u.role,
          (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp())) AS "activeBan",
          p."ageCategory",p."tutorVerificationStatus",p."messagingStatus" FROM messaging_identity i
          JOIN "user" u ON u.id=i."userId" LEFT JOIN messaging_profile p ON p."userId"=u.id
          WHERE u.id=$1 OR i.id=$2::uuid`, [userId, room.ownerIdentityId])).rows;
        const actor = accounts.find(account => account.userId === userId) ?? null;
        const owner = accounts.find(account => account.identityId === room.ownerIdentityId) ?? null;
        if (!actor || !isAccountRole(actor.role)) { await client.query("COMMIT"); return null; }
        const member = (await client.query<ChatRoomMember>(`SELECT "roomId","identityId","membershipRole","membershipStatus",
          ${utc('"leftAt"')} AS "leftAt",${utc('"joinedAt"')} AS "joinedAt","membershipGeneration"::text,"restrictionRevision"::text,"historyStartSequence"::text,
          '0' AS version,'0' AS "lastReadSequence",NULL::text AS "lastReadAt",'' AS "createdAt",'' AS "updatedAt"
          FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [roomId, actor.identityId])).rows[0] ?? null;
        const blocks = (await client.query<{ digest: string; conflict: boolean }>(`SELECT
          md5(COALESCE(string_agg("blockerIdentityId"::text||':'||"blockedIdentityId"::text,',' ORDER BY "blockerIdentityId","blockedIdentityId"),'')) AS digest,
          CASE WHEN $1::uuid=$2::uuid OR $2::uuid IS NULL THEN false ELSE COALESCE(bool_or("blockerIdentityId"=$2::uuid OR "blockedIdentityId"=$2::uuid),false) END AS conflict
          FROM user_block WHERE "blockerIdentityId"=$1 OR "blockedIdentityId"=$1`, [actor.identityId, room.ownerIdentityId])).rows[0];
        const context: RoomPolicyContext = { actor, room, owner, membership: member, blockConflict: blocks.conflict, now: Number(session.now) * 1000 };
        if (!canReadRoomMessages(context).allowed || !member) { await client.query("COMMIT"); return null; }
        const visible = (await client.query<{ sequence: string | null; messageVisible: boolean }>(`SELECT
          (SELECT m."messageSequence"::text FROM chat_room_message m WHERE m."roomId"=$1 AND m."messageSequence">=$2::bigint
            AND NOT EXISTS (SELECT 1 FROM user_block b WHERE (b."blockerIdentityId"=$3 AND b."blockedIdentityId"=m."senderIdentityId")
              OR (b."blockedIdentityId"=$3 AND b."blockerIdentityId"=m."senderIdentityId")) ORDER BY m."messageSequence" DESC LIMIT 1) AS sequence,
          EXISTS (SELECT 1 FROM chat_room_message m WHERE m."roomId"=$1 AND m.id=$4::uuid AND m."messageSequence">=$2::bigint
            AND NOT EXISTS (SELECT 1 FROM user_block b WHERE (b."blockerIdentityId"=$3 AND b."blockedIdentityId"=m."senderIdentityId")
              OR (b."blockedIdentityId"=$3 AND b."blockerIdentityId"=m."senderIdentityId"))) AS "messageVisible"`,
        [roomId, member.historyStartSequence, actor.identityId, messageId ?? null])).rows[0];
        await client.query("COMMIT");
        // A session/expiry could elapse during a queued query; never extend it.
        const expiresAt = room.expiresAt === null ? null : Date.parse(room.expiresAt);
        const sessionExpiresAt = Number(session.expires) * 1000;
        if (sessionExpiresAt <= Date.now() || (expiresAt !== null && expiresAt <= Date.now())) return null;
        return { role: actor.role, fence: [member.joinedAt, member.historyStartSequence, member.restrictionRevision].join("|"),
          sessionExpiresAt, expiresAt, canSend: canSendRoomMessage(context).allowed,
          visibleSequence: visible.sequence ?? (BigInt(member.historyStartSequence) - BigInt(1)).toString(),
          visibilityKey: createHash("sha256").update(blocks.digest).digest("base64url"),
          ...(messageId === undefined ? {} : { messageVisible: visible.messageVisible }),
          relatedUserIds: [...new Set([userId, ...(owner?.userId ? [owner.userId] : [])])] };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined); throw error;
      } finally { client.release(); }
    },
  });
}
export type RoomNotificationStore = ReturnType<typeof createRoomNotificationStore>;
