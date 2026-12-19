import { blockedRoomIdentitiesSql, roomReadAccessSql, unblockedRoomIdentitySql } from "../../../shared/server/room-read-access-sql";
import { roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";

// The measured 500,000-message plan previously rescanned user_block once per
// message, even when empty. Materialize the one requesting identity and its
// canonical bilateral block relation once for both owner and author gates.
const callerBlocks = `unread_viewer AS MATERIALIZED (SELECT id,"userId" FROM messaging_identity WHERE "userId"=$1),
  unread_blocked AS MATERIALIZED (${blockedRoomIdentitiesSql("(SELECT id FROM unread_viewer)")}),
  unread_removed AS MATERIALIZED (SELECT moderation."messageId" FROM chat_room_message_moderation moderation
    JOIN chat_room_member relevant_membership ON relevant_membership."roomId"=moderation."roomId"
      AND relevant_membership."identityId"=(SELECT id FROM unread_viewer) WHERE moderation.removed)`;

/** One statement covers every eligible joined room. Returned room rows are only
 * a bounded caller-requested subset; search/paging never limits global totals.
 * The room/sequence index bounds each scan to the unread tail. */
export const unreadSummarySql = `WITH ${callerBlocks}, room_counts AS MATERIALIZED (
  SELECT r.id, unread.count
  FROM unread_viewer viewer
  JOIN "user" me ON me.id=viewer."userId"
  JOIN messaging_profile mp ON mp."userId"=me.id
  JOIN chat_room_member mine ON mine."identityId"=viewer.id
  JOIN chat_room r ON r.id=mine."roomId"
  LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
  LEFT JOIN "user" owner ON owner.id=oi."userId"
  LEFT JOIN messaging_profile op ON op."userId"=owner.id
  CROSS JOIN LATERAL (SELECT count(*) AS count FROM chat_room_message message
    WHERE message."roomId"=r.id AND message."messageSequence">mine."lastReadSequence"
      AND message."messageSequence">=mine."historyStartSequence"
      AND message."senderIdentityId"<>mine."identityId"
      AND ${roomMessageNotRemovedSql("message", "unread_removed")}
      AND ${unblockedRoomIdentitySql('message."senderIdentityId"', 'mine."identityId"', "unread_blocked")}) unread
  WHERE me.id=$1 AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"', blockedIdentities: "unread_blocked" })}
) SELECT COALESCE(sum(count),0)::text AS total,
  (count(*) FILTER (WHERE count>0))::text AS "unreadRooms",
  COALESCE(jsonb_agg(jsonb_build_object('roomId',id,'count',count::text) ORDER BY id)
    FILTER (WHERE id=ANY($2::uuid[])),'[]'::jsonb) AS rooms FROM room_counts`;

/** A separate joined-only unread list makes readable archived conversations
 * reachable without broadening active room discovery. The opaque anchor must
 * still be readable in the same admission; reading its last unread item does
 * not invalidate pagination. No message content or peer identity is selected. */
export const unreadRoomsPageSql = `WITH ${callerBlocks}, eligible AS MATERIALIZED (
  SELECT r.id,r.name,r.status,mine."identityId",mine."lastReadSequence",mine."historyStartSequence",
    md5(jsonb_build_array(r.name,mine."joinedAt",mine."historyStartSequence",mine."restrictionRevision")::text) AS revision
  FROM unread_viewer viewer JOIN "user" me ON me.id=viewer."userId"
  JOIN messaging_profile mp ON mp."userId"=me.id
  JOIN chat_room_member mine ON mine."identityId"=viewer.id JOIN chat_room r ON r.id=mine."roomId"
  LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
  LEFT JOIN messaging_profile op ON op."userId"=owner.id
  WHERE me.id=$1 AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"', blockedIdentities: "unread_blocked" })}
), anchor AS (SELECT id,name,revision FROM eligible WHERE id=$2::uuid), selected AS (
  SELECT eligible.id AS "roomId",eligible.name,eligible.status,unread.count::text AS count,eligible.revision
  FROM eligible CROSS JOIN LATERAL (SELECT count(*) AS count FROM chat_room_message message
    WHERE message."roomId"=eligible.id AND message."messageSequence">eligible."lastReadSequence"
      AND message."messageSequence">=eligible."historyStartSequence" AND message."senderIdentityId"<>eligible."identityId"
      AND ${roomMessageNotRemovedSql("message", "unread_removed")}
      AND ${unblockedRoomIdentitySql('message."senderIdentityId"', 'eligible."identityId"', "unread_blocked")}) unread
  WHERE unread.count>0 AND ($2::uuid IS NULL OR (eligible.name COLLATE "C",eligible.id)>(SELECT name COLLATE "C",id FROM anchor))
  ORDER BY eligible.name COLLATE "C",eligible.id LIMIT 13
) SELECT CASE WHEN selected."roomId" IS NULL THEN NULL ELSE to_jsonb(selected)-'revision' END AS item,
  selected.revision AS "cursorRevision",(SELECT revision FROM anchor) AS "anchorRevision"
  FROM (SELECT 1) guard LEFT JOIN selected ON true ORDER BY selected.name COLLATE "C",selected."roomId"`;
