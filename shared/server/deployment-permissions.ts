import type { Client } from "pg";

type Writes = Readonly<{ insert: readonly string[]; update?: readonly string[]; delete?: boolean }>;
const fields = (value: string) => value.split(" ");
const rate = (keys: string): Writes => ({ insert: fields(`${keys} windowExpiresAt requestCount`), update: fields("windowExpiresAt requestCount") });

/** Explicit SQL target columns, including invoker-trigger writes. No runtime grants
 * are applied here. Sources: src/lib/chat-rooms repositories, posting-mutes.ts,
 * and migrations 017/018 (sequence/restriction sync), 023 and 030 (workflow/expiry).
 * Assignments to trigger NEW fields do not require separate column privileges. */
export const webWrites: Readonly<Record<string, Writes>> = {
  chat_room: { insert: fields("ownershipType ownerIdentityId createdByIdentityId name description rules subject educationLevel visibility audience status postingMode maxMembers expiresAt"), update: fields("name description rules subject educationLevel visibility audience status postingMode maxMembers expiresAt nextMessageSequence") },
  chat_room_member: { insert: fields("roomId identityId membershipRole"), update: fields("membershipRole membershipStatus restrictionRevision lastReadSequence") },
  chat_room_message: { insert: fields("roomId senderIdentityId senderMembershipGeneration body clientMessageId replyToMessageId mentionSpans attachmentIds") },
  chat_room_attachment: { insert: fields("roomId ownerId admission sessionHash requestId name kind bytes expires"), update: fields("status checksum messageId ordinal published") },
  chat_attachment_rate_limit: { insert: fields("ownerId action until_at requests"), update: fields("until_at requests") },
  chat_room_message_revision: { insert: fields("messageId roomId revision actorIdentityId clientEditId body mentionSpans") },
  chat_room_content_acceptance: { insert: fields("messageId identityId roomId fingerprint acceptedAt expiresAt revision"), update: ["messageId"], delete: true },
  chat_room_audit_event: { insert: fields("roomId actorIdentityId eventType targetIdentityId metadata pinMessageId") },
  chat_room_message_bookmark: { insert: fields("roomId messageId ownerIdentityId admissionAt"), update: fields("active revision admissionAt savedAt") },
  chat_room_message_reaction: { insert: fields("roomId messageId reactorIdentityId admissionAt reactionCode revision"), update: fields("active revision routeId") },
  chat_room_message_pin: { insert: fields("roomId messageId pinnedByIdentityId revision"), update: fields("pinnedByIdentityId createdAt active revision") },
  chat_room_restriction: { insert: fields("roomId identityId authority restrictionStatus imposedByIdentityId source"), update: fields("restrictionStatus active imposedByIdentityId source clearedByIdentityId") },
  chat_room_admin_rate_limit: rate("userId action"),
  chat_room_admin_create_request: { insert: fields("actorIdentityId requestId payload roomId") },
  chat_room_member_rate_limit: rate("userId"),
  chat_room_tutor_rate_limit: rate("userId action"),
  chat_room_tutor_create_request: { insert: fields("actorIdentityId requestId payload roomId") },
  chat_room_workflow_rate_limit: rate("userId action"),
  chat_room_invitation: { insert: fields("id roomId inviterIdentityId recipientIdentityId expiresAt originalGeneration originalVersion originalRestrictionRevision"), update: fields("status decidedByIdentityId admittedGeneration admittedVersion") },
  chat_room_membership_request: { insert: fields("id roomId applicantIdentityId originalGeneration originalVersion originalRestrictionRevision"), update: fields("status decidedByIdentityId admittedGeneration admittedVersion") },
  chat_room_message_rate_limit: rate("userId action"),
  chat_room_search_rate_limit: rate("userId"),
  chat_room_moderation_rate_limit: rate("userId lane period"),
  chat_room_moderation_case: { insert: fields("messageId roomId category protected priority status"), update: fields("messageId category reportCount protected priority status assignedIdentityId duplicateOfCaseId decisionAuthority") },
  chat_room_message_report: { insert: fields("caseId messageId reporterIdentityId category information clientReportId requestFingerprint messageRevision"), update: ["active"] },
  chat_room_moderation_action: { insert: fields("caseId roomId messageId reportId actorIdentityId authority kind previousStatus resultingStatus reasonCode protectedText clientActionId requestFingerprint correlationId") },
  chat_room_message_moderation: { insert: fields("messageId roomId removed removalAuthority protectedRemoval removalActionId lastActionId"), update: fields("removed removalAuthority protectedRemoval removalActionId lastActionId") },
  chat_room_member_moderation_operation: { insert: fields("roomId targetIdentityId actorIdentityId authority action reasonCode protectedNotes clientActionId requestFingerprint restrictionAuthority previousStatus resultingStatus previousGeneration resultingGeneration previousVersion resultingVersion resultingRestrictionRevision resultingAdmission auditIds postingMuteVersion previousPostingMute resultingPostingMute durationOption postingMuteExpiresAt") },
  chat_room_posting_mute: { insert: fields("roomId identityId authority imposedByIdentityId expiresAt reasonCode"), update: fields("imposedByIdentityId expiresAt reasonCode revokedAt revokedByIdentityId") },
  account_group_notification_preference: { insert: ["userId"], update: fields("enabled sound content") },
  chat_room_notification_preference: { insert: fields("roomId identityId admissionAt"), update: fields("mode muteUntil"), delete: true },
};

/** These projections deliberately omit unused bookkeeping columns. Other chat
 * projections use complete room/member/state records from the existing loaders. */
export const webReadColumns: Readonly<Record<string, readonly string[]>> = {
  chat_room_attachment: fields("id roomId ownerId admission sessionHash requestId name kind bytes status created expires received reason artifacts messageId ordinal"),
  chat_room_audit_event: fields("id roomId actorIdentityId eventType targetIdentityId metadata createdAt"),
  chat_room_message_pin: fields("roomId messageId createdAt active revision"),
  // ON CONFLICT arbiters and EXCLUDED expressions also require SELECT access.
  ...Object.fromEntries(Object.entries(webWrites).filter(([table]) => table.endsWith("_rate_limit")).map(([table, writes]) => [table, writes.insert])),
  chat_room_admin_create_request: fields("actorIdentityId requestId payload roomId"),
  chat_room_tutor_create_request: fields("actorIdentityId requestId payload roomId"),
  chat_room_invitation: fields("id roomId inviterIdentityId recipientIdentityId status createdAt expiresAt decidedAt version originalGeneration originalVersion originalRestrictionRevision admittedGeneration admittedVersion"),
  chat_room_membership_request: fields("id roomId applicantIdentityId status requestedAt decidedAt version originalGeneration originalVersion originalRestrictionRevision admittedGeneration admittedVersion"),
  chat_room_member_moderation_operation: fields("actorIdentityId clientActionId requestFingerprint resultingGeneration resultingVersion resultingRestrictionRevision resultingAdmission postingMuteVersion"),
  chat_room_posting_mute: fields("roomId identityId authority imposedByIdentityId imposedAt expiresAt reasonCode revokedAt version"),
  account_group_notification_preference: fields("userId enabled sound content revision"),
  chat_room_notification_preference: fields("roomId identityId admissionAt mode muteUntil revision"),
};

type Protection = Readonly<{ table: string; column: string | null; category: string }>;
const columns = (table: string, names: string, category: string): Protection[] => fields(names).map(column => ({ table, column, category }));
/** Reviewed against realtime room-store, room-group-store, room-moderation-store,
 * shared room visibility SQL and the canonical readiness grant matrix. Keep routing
 * identifiers, protected/authorAuthority, removed/revision/changeSequence available.
 * This is an explicit sensitivity inventory, not the complement of a column list. */
export const realtimeProtected: readonly Protection[] = [
  ...columns("chat_room_content_acceptance", "messageId identityId roomId fingerprint acceptedAt expiresAt revision", "accepted-message policy metadata"),
  ...columns("chat_room_moderation_action", "protectedText reasonCode authority previousStatus resultingStatus reportId correlationId clientActionId requestFingerprint createdAt", "moderation evidence"),
  ...columns("chat_room_message_report", "messageRevision information category clientReportId requestFingerprint id messageId active createdAt", "report evidence"),
  ...columns("chat_room_moderation_case", "category priority status reportCount assignedIdentityId duplicateOfCaseId decisionAuthority createdAt updatedAt resolvedAt revision", "case investigation metadata"),
  ...columns("chat_room_message_moderation", "decisionAuthority removalAuthority protectedRemoval removalActionId lastActionId updatedAt", "moderation decision provenance"),
  ...columns("chat_room_posting_mute", "reasonCode imposedByIdentityId revokedByIdentityId authority imposedAt createdAt updatedAt version", "posting moderation provenance"),
  ...columns("chat_room_member", "lastReadSequence lastReadAt", "private room read activity"),
  ...columns("chat_room_message_reaction", "reactionCode active revision admissionAt", "private reaction state"),
  ...columns("chat_room_message", "body clientMessageId senderMembershipGeneration replyToMessageId mentionSpans attachmentIds", "stored message content and client metadata"),
  ...columns("message", "body", "stored private message content"),
  ...columns("session", "token ipAddress userAgent impersonatedBy", "authentication and session metadata"),
  ...columns("user", "email emailVerified image banReason", "private account information"),
  ...["account", "verification"].map(table => ({ table, column: null, category: "authentication credentials" })),
  ...["chat_attachment_rate_limit", "chat_room_attachment", "chat_room_message_revision", "chat_room_message_bookmark", "chat_room_message_pin", "chat_room_audit_event", "chat_room_restriction", "chat_room_member_moderation_operation"].map(table => ({ table, column: null, category: "membership evidence and audit history" })),
  ...["chat_room_admin_create_request", "chat_room_tutor_create_request", "chat_room_invitation", "chat_room_membership_request",
    ...Object.keys(webWrites).filter(table => table.endsWith("_rate_limit"))].map(table => ({ table, column: null, category: "private workflow and operation metadata" })),
];

export type RequiredPrivilege = Readonly<{ table: string; column: string | null; operation: "SELECT" | "INSERT" | "UPDATE" | "DELETE" }>;
/** PostgreSQL effective privilege inspection includes table, column, inherited,
 * PUBLIC and owner privileges. One bounded query for the entire requirement set. */
export function webChatRequirements(catalog: Record<string, unknown>): RequiredPrivilege[] {
  const reads: RequiredPrivilege[] = Object.keys(catalog).filter(key => key.startsWith("table:")).flatMap(key => {
    const table = key.slice(6), columns = webReadColumns[table] ?? Object.keys(catalog).filter(key => key.startsWith("column:" + table + ".")).map(key => key.slice(table.length + 8));
    return columns.map(column => ({ table, column, operation: "SELECT" as const }));
  });
  const writes: RequiredPrivilege[] = Object.entries(webWrites).flatMap(([table, grants]) => [
    ...grants.insert.map(column => ({ table, column, operation: "INSERT" as const })),
    ...(grants.update ?? []).map(column => ({ table, column, operation: "UPDATE" as const })),
    ...(grants.delete ? [{ table, column: null, operation: "DELETE" as const }] : []),
  ]);
  return [...reads, ...writes];
}

export async function missingPrivileges(client: Pick<Client, "query">, schema: string, requirements: readonly RequiredPrivilege[]) {
  const result = await client.query<RequiredPrivilege>(`SELECT r.* FROM jsonb_to_recordset($2::jsonb) AS r("table" text,"column" text,operation text)
    WHERE NOT CASE WHEN r."column" IS NULL THEN pg_catalog.has_table_privilege(current_user,format('%I.%I',$1::text,r."table"),r.operation)
      ELSE pg_catalog.has_column_privilege(current_user,format('%I.%I',$1::text,r."table"),r."column",r.operation) END`, [schema, JSON.stringify(requirements)]);
  return result.rows;
}
export async function realtimeLeaks(client: Pick<Client, "query">, schema: string) {
  const result = await client.query<Protection>(`SELECT r.* FROM jsonb_to_recordset($2::jsonb) AS r("table" text,"column" text,category text)
    WHERE CASE WHEN r."column" IS NULL THEN pg_catalog.has_any_column_privilege(current_user,format('%I.%I',$1::text,r."table"),'SELECT')
      ELSE pg_catalog.has_column_privilege(current_user,format('%I.%I',$1::text,r."table"),r."column",'SELECT') END`, [schema, JSON.stringify(realtimeProtected)]);
  return result.rows;
}
