// Shared production SQL. statement_timestamp() is one authoritative, stable
// boundary per operation; qualify native timestamps to avoid sorting text aliases.
export const contentCleanupSelection = `WITH candidates AS MATERIALIZED (
  SELECT c."messageId",c.revision FROM chat_room_content_acceptance c
  WHERE c."expiresAt"<=statement_timestamp()
  ORDER BY c."expiresAt",c."messageId" LIMIT $1)
  SELECT a."messageId",a.revision FROM chat_room_content_acceptance a
  WHERE (a."messageId",a.revision) IN (SELECT "messageId",revision FROM candidates)
    AND a."expiresAt"<=statement_timestamp()
  ORDER BY a."expiresAt",a."messageId" FOR UPDATE OF a SKIP LOCKED`;
// Materialise the exact locked pairs before DELETE. A second concurrent
// worker must never wait for a skipped row, or delete another revision.
export const contentCleanupDelete = `WITH locked(id,rev) AS MATERIALIZED (${contentCleanupSelection})
  DELETE FROM chat_room_content_acceptance d USING locked
  WHERE d."messageId"=locked.id AND d.revision=locked.rev AND d."expiresAt"<=statement_timestamp()`;
/** @param {boolean} duplicate */
export function contentAllowanceSql(duplicate) {
  return `SELECT a."acceptedAt"::text AS "acceptedAt" FROM chat_room_content_acceptance a
    WHERE a."identityId"=$1 AND a."acceptedAt">$2::timestamptz-($3::int*interval '1 second')
    ${duplicate ? 'AND a."roomId"=$5 AND a.fingerprint=$6' : ''}
    ORDER BY a."acceptedAt" DESC LIMIT $4`;
}
