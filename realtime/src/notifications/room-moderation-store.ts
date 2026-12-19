import type { Pool } from "pg";
import type { AccountRole } from "../../../shared/account-roles";
import { roomReadAccessSql, unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import { moderationBeforeAuthorPromotionAccessSql, moderationCaseAccessSql } from "../../../src/lib/chat-rooms/moderation-policy";

export type RoomModerationBatch = Readonly<{ messages: readonly string[]; cases: readonly string[]; withdrawals: readonly string[]; rooms: readonly string[]; users: readonly string[]; withdrawnUsers?: readonly string[] }>;
export type RoomModerationTarget = Readonly<{
  userId: string; role: AccountRole; sessionIds: readonly string[]; roomId: string; messageId: string;
  revision: string; removed: boolean; own: boolean; fence: string; expiresAt: number; ownerUserId: string | null;
}>;
export type RoomModerationInvestigatorTarget = Readonly<{
  userId: string; reset: boolean; sessionIds: readonly string[]; expiresAt: number;
  roomIds: readonly string[]; caseIds: readonly string[]; ownerUserIds: readonly string[];
  authorUserIds: readonly string[]; authorMemberships: readonly string[];
}>;
export type RoomModerationTargets = Readonly<{ messages: readonly RoomModerationTarget[]; investigators: readonly RoomModerationInvestigatorTarget[] }>;

// A previously ordinary case may withdraw metadata already visible to ordinary
// investigators. Keep every canonical gate except its newly protected flag.
// This is only used with a confirmed ordinary -> protected transition; a new
// protected case never enters this branch and needs no metadata-view ledger.
const beforeProtectionAccessSql = moderationCaseAccessSql.replace("NOT c.protected AND", "");

/** Metadata-only current authority. One statement per bounded message batch,
 * plus one protected queue-audience statement when that lane has work. The
 * longest current session keeps another device's update alive; exact socket
 * delivery still rejects each expired session independently. */
export function createRoomModerationStore(pool: Pick<Pool, "connect">) {
  return {
    async targets(batch: RoomModerationBatch, users: readonly string[], sessions: readonly string[]): Promise<RoomModerationTargets> {
      const withdrawnUsers = batch.withdrawnUsers ?? [];
      if (users.length > 1000 || sessions.length > 10000 || batch.messages.length > 32 || batch.cases.length + batch.rooms.length + batch.users.length + withdrawnUsers.length > 512) throw new Error("Moderation batch exceeded.");
      if (!users.length) return { messages: [], investigators: [] };
      const client = await pool.connect();
      try {
        const messages = batch.messages.length ? (await client.query<Omit<RoomModerationTarget, "expiresAt"> & { expiresAt: string }>(`WITH connected AS MATERIALIZED (
          SELECT s."userId",array_agg(s.id) AS sessions,max(s."expiresAt") AS expiry FROM "session" s
          WHERE s."userId"=ANY($2::text[]) AND s.id=ANY($3::text[]) AND s."expiresAt">clock_timestamp() GROUP BY s."userId"
        ) SELECT me.id AS "userId",me.role,connected.sessions AS "sessionIds",r.id AS "roomId",message.id AS "messageId",
          state.revision::text,state.removed,message."senderIdentityId"=mine."identityId" AS own,oi."userId" AS "ownerUserId",
          to_char(mine."joinedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')||'|'||mine."historyStartSequence"::text||'|'||mine."restrictionRevision"::text AS fence,
          (extract(epoch FROM LEAST(connected.expiry,r."expiresAt",clock_timestamp()+interval '30 seconds'))*1000)::text AS "expiresAt"
          FROM chat_room_message message JOIN chat_room_message_moderation state ON state."messageId"=message.id
          JOIN chat_room r ON r.id=message."roomId" JOIN chat_room_member mine ON mine."roomId"=r.id
          JOIN messaging_identity viewer ON viewer.id=mine."identityId" JOIN "user" me ON me.id=viewer."userId"
          JOIN connected ON connected."userId"=me.id JOIN messaging_profile mp ON mp."userId"=me.id
          LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
          LEFT JOIN messaging_profile op ON op."userId"=owner.id
          WHERE message.id=ANY($1::uuid[]) AND message."messageSequence">=mine."historyStartSequence"
            AND ${unblockedRoomIdentitySql('message."senderIdentityId"', 'mine."identityId"')}
            AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}
          ORDER BY state."changeSequence",me.id`, [batch.messages, users, sessions])).rows.map(row => ({ ...row, expiresAt: Number(row.expiresAt) })) : [];
        const investigators = batch.cases.length || batch.rooms.length || batch.users.length || withdrawnUsers.length ? (await client.query<Omit<RoomModerationInvestigatorTarget, "expiresAt"> & { expiresAt: string }>(`WITH connected AS MATERIALIZED (
            SELECT s."userId",array_agg(s.id) AS sessions,max(s."expiresAt") AS expiry FROM "session" s
            WHERE s."userId"=ANY($1::text[]) AND s.id=ANY($5::text[]) AND s."expiresAt">clock_timestamp() GROUP BY s."userId"
          ), candidates AS MATERIALIZED (
            SELECT candidate.id AS "caseId",NULL::text AS "targetUserId" FROM chat_room_moderation_case candidate WHERE candidate.id=ANY($2::uuid[])
            UNION SELECT candidate.id,NULL::text FROM chat_room_moderation_case candidate WHERE candidate."roomId"=ANY($4::uuid[])
          ), authored AS MATERIALIZED (
            SELECT candidate.id,candidate."roomId",changed_message."senderIdentityId",changed_message."messageSequence"
              FROM messaging_identity changed_author JOIN "user" changed_account ON changed_account.id=changed_author."userId"
              JOIN chat_room_message changed_message ON changed_message."senderIdentityId"=changed_author.id
              JOIN chat_room_moderation_case candidate ON candidate."messageId"=changed_message.id
              LEFT JOIN chat_room_member changed_member ON changed_member."roomId"=candidate."roomId" AND changed_member."identityId"=changed_author.id
              WHERE changed_author."userId"=ANY($6::text[]) AND NOT candidate.protected AND candidate."authorAuthority"<>'platform_admin'
                AND (changed_account.role='admin' OR (changed_member."membershipRole"='moderator' AND candidate."authorAuthority"<>'room_moderator'))
          ), author_scopes AS MATERIALIZED (
            SELECT "roomId","senderIdentityId",max("messageSequence") AS latest FROM authored GROUP BY "roomId","senderIdentityId"
          ), author_withdrawals AS MATERIALIZED (
            SELECT DISTINCT me.id AS "userId" FROM author_scopes scope JOIN chat_room r ON r.id=scope."roomId"
              CROSS JOIN connected JOIN "user" me ON me.id=connected."userId" JOIN messaging_identity viewer ON viewer."userId"=me.id
              LEFT JOIN messaging_profile mp ON mp."userId"=me.id
              LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=viewer.id
              LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
              LEFT JOIN messaging_profile op ON op."userId"=owner.id
              JOIN LATERAL (SELECT 1 FROM authored changed_case JOIN chat_room_moderation_case c ON c.id=changed_case.id
                JOIN chat_room_message message ON message.id=c."messageId"
                LEFT JOIN chat_room_member author_member ON author_member."roomId"=r.id AND author_member."identityId"=message."senderIdentityId"
                WHERE changed_case."roomId"=scope."roomId" AND changed_case."senderIdentityId"=scope."senderIdentityId"
                  AND NOT (${moderationCaseAccessSql}) AND (${moderationBeforeAuthorPromotionAccessSql}) LIMIT 1) permitted_change ON true
              WHERE me.role<>'admin' AND scope."senderIdentityId"<>viewer.id AND scope.latest>=mine."historyStartSequence"
                AND (r."ownerIdentityId"=viewer.id OR mine."membershipRole"='moderator')
                AND ${unblockedRoomIdentitySql('scope."senderIdentityId"', 'mine."identityId"')}
                AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}
          ), reset_users AS MATERIALIZED (
            SELECT connected."userId" FROM connected WHERE connected."userId"=ANY($7::text[])
            UNION SELECT connected."userId" FROM connected JOIN messaging_identity changed_viewer ON changed_viewer."userId"=connected."userId"
              WHERE connected."userId"=ANY($6::text[]) AND EXISTS(SELECT 1 FROM chat_room_moderation_action former
                WHERE former."actorIdentityId"=changed_viewer.id AND former.kind='evidence_inspected')
            UNION SELECT "userId" FROM author_withdrawals
          ), case_audience AS (SELECT me.id AS "userId",connected.sessions AS "sessionIds",
            (extract(epoch FROM LEAST(connected.expiry,clock_timestamp()+interval '30 seconds'))*1000)::text AS "expiresAt",
            COALESCE(array_agg(DISTINCT r.id) FILTER(WHERE (c.id=ANY($2::uuid[]) OR r.id=ANY($4::uuid[])) AND NOT me.id=ANY($6::text[])),ARRAY[]::uuid[]) AS "roomIds",
            COALESCE(array_agg(DISTINCT c.id) FILTER(WHERE c.id=ANY($2::uuid[]) AND NOT me.id=ANY($6::text[])),ARRAY[]::uuid[]) AS "caseIds",
            COALESCE(array_agg(DISTINCT owner_identity."userId") FILTER(WHERE owner_identity."userId" IS NOT NULL AND (c.id=ANY($2::uuid[]) OR r.id=ANY($4::uuid[])) AND NOT me.id=ANY($6::text[])),ARRAY[]::text[]) AS "ownerUserIds",
            COALESCE(array_agg(DISTINCT author_identity."userId") FILTER(WHERE author_identity."userId" IS NOT NULL AND c.id=ANY($2::uuid[]) AND NOT me.id=ANY($6::text[])),ARRAY[]::text[]) AS "authorUserIds",
            COALESCE(array_agg(DISTINCT '['||to_json(author_identity."userId")::text||','||to_json(r.id)::text||']') FILTER(WHERE author_identity."userId" IS NOT NULL AND c.id=ANY($2::uuid[]) AND NOT me.id=ANY($6::text[])),ARRAY[]::text[]) AS "authorMemberships",
            bool_or(NOT (${moderationCaseAccessSql}) OR (c.protected AND c.id=ANY($3::uuid[])) OR me.id=ANY($6::text[]) OR r.id=ANY($4::uuid[])) AS reset
          FROM candidates candidate JOIN chat_room_moderation_case c ON c.id=candidate."caseId"
          JOIN connected ON candidate."targetUserId" IS NULL OR candidate."targetUserId"=connected."userId"
          JOIN "user" me ON me.id=connected."userId" JOIN messaging_identity viewer ON viewer."userId"=me.id
          LEFT JOIN messaging_profile mp ON mp."userId"=me.id
          JOIN chat_room r ON r.id=c."roomId" JOIN chat_room_message message ON message.id=c."messageId"
          JOIN messaging_identity author_identity ON author_identity.id=message."senderIdentityId"
          LEFT JOIN "user" author_account ON author_account.id=author_identity."userId"
          LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=viewer.id
          LEFT JOIN chat_room_member author_member ON author_member."roomId"=r.id AND author_member."identityId"=message."senderIdentityId"
          LEFT JOIN messaging_identity owner_identity ON owner_identity.id=r."ownerIdentityId"
          LEFT JOIN "user" owner ON owner.id=owner_identity."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id
          WHERE (((c.id=ANY($2::uuid[]) OR r.id=ANY($4::uuid[]) OR me.id=ANY($6::text[])) AND ((${moderationCaseAccessSql}) OR (c.protected AND c.id=ANY($3::uuid[]) AND (${beforeProtectionAccessSql})) OR (
              (me.id=ANY($6::text[]) OR c.id=ANY($3::uuid[]) OR (r.id=ANY($4::uuid[]) AND mine."membershipStatus"='active' AND mine."leftAt" IS NULL
                AND (mine."membershipRole"='moderator' OR r."ownerIdentityId"=viewer.id)))
              AND EXISTS(SELECT 1 FROM chat_room_moderation_action inspected WHERE inspected."caseId"=c.id
                AND inspected."actorIdentityId"=viewer.id AND inspected.kind='evidence_inspected')
            ))))
            GROUP BY me.id,connected.sessions,connected.expiry)
          SELECT * FROM case_audience WHERE NOT EXISTS(SELECT 1 FROM reset_users reset WHERE reset."userId"=case_audience."userId")
          UNION ALL SELECT connected."userId",connected.sessions,
            (extract(epoch FROM LEAST(connected.expiry,clock_timestamp()+interval '30 seconds'))*1000)::text,
            ARRAY[]::uuid[],ARRAY[]::uuid[],ARRAY[]::text[],ARRAY[]::text[],ARRAY[]::text[],true FROM connected JOIN reset_users reset ON reset."userId"=connected."userId"`,
        [users, batch.cases, batch.withdrawals, batch.rooms, sessions, batch.users, withdrawnUsers])).rows.map(row => ({ ...row, expiresAt: Number(row.expiresAt) })) : [];
        return { messages, investigators };
      } finally { client.release(); }
    },
  };
}
export type RoomModerationStore = ReturnType<typeof createRoomModerationStore>;
