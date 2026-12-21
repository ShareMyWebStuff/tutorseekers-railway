/** Developer-owned SQL identifiers only; callers never pass request strings. */
export function roomMessageNotRemovedSql(messageAlias: string, materializedRemoved?: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(messageAlias) || materializedRemoved !== undefined && !/^[a-z_][a-z0-9_]*$/.test(materializedRemoved)) throw new Error("Invalid internal moderation relation.");
  // Both message.id and the materialised moderation messageId are NOT NULL
  // primary keys. An uncorrelated anti-set can be hashed once; a correlated
  // CTE scan otherwise revisits every removal for each unread message.
  return materializedRemoved
    ? `${messageAlias}.id NOT IN (SELECT removed_message."messageId" FROM ${materializedRemoved} removed_message)`
    : `NOT EXISTS (SELECT 1 FROM chat_room_message_moderation removed_message WHERE removed_message."messageId"=${messageAlias}.id AND removed_message.removed)`;
}

export const removedRoomMessageText = "This message has been removed by a moderator.";

/** Both history and replay project the removal in SQL before returning a row.
 * This never changes the immutable original, its sequence or its author. */
export function safeRoomMessageColumns(messageAlias = "message", moderationAlias = "moderation"): string {
  if (![messageAlias, moderationAlias].every(value => /^[a-z_][a-z0-9_]*$/.test(value))) throw new Error("Invalid internal message projection.");
  const m = messageAlias, s = moderationAlias;
  return `${m}.id,${m}."roomId",${m}."senderIdentityId",${m}."senderMembershipGeneration"::text,${m}."messageSequence"::text,
    CASE WHEN ${s}.removed IS TRUE THEN '${removedRoomMessageText}' ELSE ${m}.body END AS body,${m}."clientMessageId",
    to_char(${m}."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
    COALESCE(${s}.removed,false) AS removed,COALESCE(${s}.revision,0)::text AS "moderationRevision",${m}."replyToMessageId"`;
}
