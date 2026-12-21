import type { Pool } from "pg";
import { roomReadAccessSql, unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import type { RoomNotificationEvent } from "../../../shared/realtime/room-notification-events";
import { roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";

export type RoomNotificationTarget = Readonly<{ userId: string; sessionIds: readonly string[]; ownerUserId?: string | null; committedAt: number; payload: RoomNotificationEvent }>;
/** SELECT-only, one statement per bounded batch. No preference cache or fanout writes. */
export function createRoomGroupNotificationStore(pool: Pick<Pool, "connect">) {
  return {
    async recipients(messageIds: readonly string[], connectedUsers: readonly string[], connectedSessionIds?: readonly string[]): Promise<readonly RoomNotificationTarget[]> {
      if (!messageIds.length || !connectedUsers.length) return [];
      if (messageIds.length > 32 || connectedUsers.length > 1_000 || (connectedSessionIds?.length ?? 0) > 10_000) throw new Error("Group notification batch exceeded.");
      const client = await pool.connect();
      try {
        const rows = (await client.query<{
          mentioned:boolean; userId: string; sessionIds: string[]; committedAt: string; roomId: string; messageId: string;
          sequence: string; roomName: string | null; sound: boolean; expiresAt: string; issuedAt: string; authorityExpiresAt: string; ownerUserId: string | null;
        }>(`WITH connected AS MATERIALIZED (
          SELECT s."userId",array_agg(s.id) AS sessions,min(s."expiresAt") AS expiry FROM "session" s
          WHERE s."userId"=ANY($2::text[]) AND s."expiresAt">clock_timestamp()
            AND ($3::text[] IS NULL OR s.id=ANY($3::text[])) GROUP BY s."userId"
        ) SELECT mine."identityId"=ANY(message."mentionRecipients") AS mentioned,me.id AS "userId",c.sessions AS "sessionIds",
          (extract(epoch FROM message."createdAt")*1000)::text AS "committedAt",r.id AS "roomId",message.id AS "messageId",
          message."messageSequence"::text AS sequence,oi."userId" AS "ownerUserId",
          CASE WHEN gp.content='room_name' THEN left(r.name,200) ELSE NULL END AS "roomName",COALESCE(gp.sound,false) AS sound,
          (extract(epoch FROM statement_timestamp())*1000)::text AS "issuedAt",
          (extract(epoch FROM statement_timestamp()+interval '6 seconds')*1000)::text AS "expiresAt",
          (extract(epoch FROM LEAST(statement_timestamp()+interval '30 seconds',c.expiry,r."expiresAt"))*1000)::text AS "authorityExpiresAt"
        FROM chat_room_message message JOIN chat_room r ON r.id=message."roomId"
        JOIN chat_room_member mine ON mine."roomId"=r.id
        JOIN messaging_identity viewer ON viewer.id=mine."identityId"
        JOIN "user" me ON me.id=viewer."userId" JOIN connected c ON c."userId"=me.id
        JOIN messaging_profile mp ON mp."userId"=me.id
        LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
        LEFT JOIN messaging_profile op ON op."userId"=owner.id
        LEFT JOIN account_group_notification_preference gp ON gp."userId"=me.id
        LEFT JOIN chat_room_notification_preference rp ON rp."roomId"=r.id AND rp."identityId"=mine."identityId" AND rp."admissionAt"=mine."joinedAt"
        WHERE message.id=ANY($1::uuid[]) AND message."createdAt">clock_timestamp()-interval '10 seconds'
          AND ${roomMessageNotRemovedSql("message")}
          -- A restored original is never a new incoming message, even if a
          -- delayed creation hint arrives after removal/restoration commits.
          AND NOT EXISTS (SELECT 1 FROM chat_room_message_moderation previous_moderation WHERE previous_moderation."messageId"=message.id)
          AND message."createdAt"<=clock_timestamp() AND message."createdAt">=mine."joinedAt"
          AND message."messageSequence">=mine."historyStartSequence" AND message."senderIdentityId"<>mine."identityId"
          AND COALESCE(gp.enabled,true)
          -- Preference changes establish a fresh optional-alert baseline. A
          -- delayed batch cannot replay messages from a preceding opt-out or
          -- mute after it is restored. Lazy unchanged defaults (revision 0)
          -- do not discard legitimate new work.
          AND (COALESCE(gp.revision,0)=0 OR message."createdAt">=gp."updatedAt")
          AND (COALESCE(rp.revision,0)=0 OR message."createdAt">=rp."updatedAt")
          AND (rp.mode IS DISTINCT FROM 'muted' OR rp."muteUntil" IS NOT NULL)
          AND (rp."muteUntil" IS NULL OR rp."muteUntil"<=message."createdAt")
          AND (rp.mode IS DISTINCT FROM 'mentions' OR mine."identityId"=ANY(message."mentionRecipients"))
          AND ${unblockedRoomIdentitySql('message."senderIdentityId"', 'mine."identityId"')}
          AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}
        ORDER BY message."createdAt",message."messageSequence",me.id`, [messageIds, connectedUsers, connectedSessionIds ?? null])).rows;
        return rows.map(row => ({ userId: row.userId, sessionIds: row.sessionIds, ownerUserId: row.ownerUserId, committedAt: Number(row.committedAt), payload: {
          ...(row.mentioned?{version:2 as const,kind:"mention" as const}:{version:1 as const}), roomId: row.roomId, messageId: row.messageId, sequence: row.sequence,
          roomName: row.roomName, sound: row.sound, expiresAt: Math.floor(Number(row.expiresAt)), issuedAt: Math.floor(Number(row.issuedAt)), authorityExpiresAt: Math.floor(Number(row.authorityExpiresAt)),
        } }));
      } finally { client.release(); }
    },
  };
}
export type RoomGroupNotificationStore = ReturnType<typeof createRoomGroupNotificationStore>;
