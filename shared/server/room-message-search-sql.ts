import { latestRevisionSql, roomMessageNotRemovedSql, safeRoomMessageColumns } from "./room-message-visibility-sql";
import { unblockedRoomIdentitySql } from "./room-read-access-sql";

const searchPredicate = `message."roomId"=$1::uuid AND message."messageSequence">=$3::bigint
    AND message."messageSequence"<=$4::bigint AND ($5::bigint IS NULL OR message."messageSequence"<$5::bigint)
    AND ($7::timestamptz IS NULL OR message."createdAt">=$7::timestamptz)
    AND ($8::timestamptz IS NULL OR message."createdAt"<$8::timestamptz)
    AND (NOT $9::boolean OR message."senderIdentityId"=$2::uuid)
    AND ${roomMessageNotRemovedSql("message")}
    AND ${unblockedRoomIdentitySql('message."senderIdentityId"', '$2::uuid')}`;

// Qualify each GIN index separately before merging two bounded ordered pages.
// Exclude stale versions before applying the row goal or generating a headline.
function matchingPage(edited:boolean) {
  const source=edited?`chat_room_message_revision candidate JOIN chat_room_message message ON message.id=candidate."messageId"`:"chat_room_message message";
  const matches=`${searchPredicate}
    AND to_tsvector('simple'::regconfig,${edited?"candidate":"message"}.body) @@ plainto_tsquery('simple'::regconfig,$6)
    AND NOT EXISTS (SELECT FROM chat_room_message_revision newer WHERE newer."messageId"=message.id
      ${edited?"AND newer.revision>candidate.revision":""})`;
  return `WITH candidates AS MATERIALIZED (
    SELECT message.id,message."messageSequence" FROM ${source} WHERE ${matches} LIMIT 101
  ), population AS MATERIALIZED (SELECT count(*)::int AS n FROM candidates)
  (SELECT id,"messageSequence" FROM candidates WHERE (SELECT n FROM population)<=100 ORDER BY "messageSequence" DESC LIMIT $10)
  UNION ALL
  (SELECT message.id,message."messageSequence" FROM ${source} WHERE (SELECT n FROM population)>100
    AND ${matches} ORDER BY message."messageSequence" DESC LIMIT $10)`;
}
export const messageSearchSql = (files:boolean) => `WITH selected AS MATERIALIZED (
  (${matchingPage(false)}) UNION${files?"":" ALL"} (${matchingPage(true)})
  ${files?`UNION (SELECT message.id,message."messageSequence" FROM chat_room_message message
    JOIN chat_room_attachment file ON file."messageId"=message.id AND file.status='attached'
    WHERE ${searchPredicate} AND to_tsvector('simple'::regconfig,file.name||' '||replace(file.name,'.',' ')) @@ plainto_tsquery('simple'::regconfig,$6)
      AND NOT EXISTS(SELECT FROM chat_room_moderation_case c WHERE c."messageId"=message.id AND c.protected)
    GROUP BY message.id ORDER BY message."messageSequence" DESC LIMIT $10)`:""}
  ORDER BY "messageSequence" DESC LIMIT $10
)
SELECT message.id,message."messageSequence"::text,
  left(ts_headline('simple'::regconfig,COALESCE(edited.body,message.body)${files?`||coalesce((SELECT ' '||string_agg(a.name,' ' ORDER BY ordinal)
    FROM chat_room_attachment a WHERE a."messageId"=message.id AND a.status='attached'
    AND NOT EXISTS(SELECT FROM chat_room_moderation_case c WHERE c."messageId"=message.id AND c.protected)),'')`:""},plainto_tsquery('simple'::regconfig,$6),
    'StartSel=, StopSel=, MaxFragments=1, MinWords=12, MaxWords=35, FragmentDelimiter= … '),240) AS preview,
  COALESCE(NULLIF(left(btrim(author.name),100),''),'Former member') AS "displayName",
  to_char(message."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
  message."senderIdentityId"=$2::uuid AS "isOwnMessage"
  FROM selected JOIN chat_room_message message ON message.id=selected.id ${latestRevisionSql()}
  LEFT JOIN messaging_identity identity ON identity.id=message."senderIdentityId"
  LEFT JOIN "user" author ON author.id=identity."userId"
  ORDER BY message."messageSequence" DESC`;
export const roomSearchSql=messageSearchSql(false);
export const attachmentSearchSql=messageSearchSql(true);

export function roomSearchWindowSql(direction:"target"|"older"|"newer") {
  const condition=direction==="target"?'message.id=$5::uuid':`message."messageSequence"${direction==="older"?"<":">"}$5::bigint`;
  return `SELECT ${safeRoomMessageColumns()} FROM chat_room_message message ${latestRevisionSql()}
    LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
    WHERE message."roomId"=$1::uuid AND message."messageSequence">=$3::bigint AND message."messageSequence"<=$4::bigint
      AND ${roomMessageNotRemovedSql("message")}
      AND ${unblockedRoomIdentitySql('message."senderIdentityId"','$2::uuid')} AND ${condition}
    ORDER BY message."messageSequence" ${direction==="older"?"DESC":"ASC"} LIMIT $6`;
}
