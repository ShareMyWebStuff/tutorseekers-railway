import { roomMessageNotRemovedSql, safeRoomMessageColumns } from "./room-message-visibility-sql";
import { unblockedRoomIdentitySql } from "./room-read-access-sql";

const searchPredicate = `message."roomId"=$1::uuid AND message."messageSequence">=$3::bigint
    AND message."messageSequence"<=$4::bigint AND ($5::bigint IS NULL OR message."messageSequence"<$5::bigint)
    AND to_tsvector('simple'::regconfig,message.body) @@ plainto_tsquery('simple'::regconfig,$6)
    AND ($7::timestamptz IS NULL OR message."createdAt">=$7::timestamptz)
    AND ($8::timestamptz IS NULL OR message."createdAt"<$8::timestamptz)
    AND (NOT $9::boolean OR message."senderIdentityId"=$2::uuid)
    AND ${roomMessageNotRemovedSql("message")}
    AND ${unblockedRoomIdentitySql('message."senderIdentityId"', '$2::uuid')}`;

// A bounded, unordered candidate stage lets rare terms use GIN without the
// ORDER BY/LIMIT row-goal choosing a long sequence scan. Common terms stop at
// 101 eligible IDs, then retain the efficient ordinary ordered index path.
// The internal count examines at most 101 IDs; it is never a room-wide total.
// This exact production SQL is also imported by plan qualification.
export const roomSearchSql = `WITH candidates AS MATERIALIZED (
  SELECT message.id,message."messageSequence" FROM chat_room_message message WHERE ${searchPredicate} LIMIT 101
), population AS MATERIALIZED (SELECT count(*)::int AS n FROM candidates), selected AS (
  (SELECT id,"messageSequence" FROM candidates WHERE (SELECT n FROM population)<=100 ORDER BY "messageSequence" DESC LIMIT $10)
  UNION ALL
  (SELECT message.id,message."messageSequence" FROM chat_room_message message WHERE (SELECT n FROM population)>100
    AND ${searchPredicate} ORDER BY message."messageSequence" DESC LIMIT $10)
)
SELECT message.id,message."messageSequence"::text,
  left(ts_headline('simple'::regconfig,message.body,plainto_tsquery('simple'::regconfig,$6),
    'StartSel=, StopSel=, MaxFragments=1, MinWords=12, MaxWords=35, FragmentDelimiter= … '),240) AS preview,
  COALESCE(NULLIF(left(btrim(author.name),100),''),'Former member') AS "displayName",
  to_char(message."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
  message."senderIdentityId"=$2::uuid AS "isOwnMessage"
  FROM selected JOIN chat_room_message message ON message.id=selected.id
  LEFT JOIN messaging_identity identity ON identity.id=message."senderIdentityId"
  LEFT JOIN "user" author ON author.id=identity."userId"
  ORDER BY message."messageSequence" DESC`;

export function roomSearchWindowSql(direction:"target"|"older"|"newer") {
  const condition=direction==="target"?'message.id=$5::uuid':`message."messageSequence"${direction==="older"?"<":">"}$5::bigint`;
  return `SELECT ${safeRoomMessageColumns()} FROM chat_room_message message
    LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
    WHERE message."roomId"=$1::uuid AND message."messageSequence">=$3::bigint AND message."messageSequence"<=$4::bigint
      AND ${roomMessageNotRemovedSql("message")}
      AND ${unblockedRoomIdentitySql('message."senderIdentityId"','$2::uuid')} AND ${condition}
    ORDER BY message."messageSequence" ${direction==="older"?"DESC":"ASC"} LIMIT $6`;
}
