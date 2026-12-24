import { roomReadColumns } from "../../realtime/src/database";
import type { Catalog } from "./deployment-catalog";
import { realtimeProtected, webChatRequirements, type RequiredPrivilege } from "./deployment-permissions";

// Review this inventory alongside changes to the migration set. Never derive
// grants from live tables, including columns added to otherwise known tables.
export const reviewedDigest = "490492cdc0712b20cea8035fe6b3a0ced2eb5c474dca73d3b2605e8dce320286";
export const sequence = "chat_room_moderation_change_sequence";
const coreColumns = {
  account: "id accountId providerId userId accessToken refreshToken idToken accessTokenExpiresAt refreshTokenExpiresAt scope password createdAt updatedAt",
  account_presence_preference: "userId shareOnlinePresence version sendReadReceipts readReceiptGeneration browserNotificationsEnabled emailNotificationsEnabled emailNotificationGeneration shareRoomPresence shareRoomTyping",
  app_migration: "name applied_at",
  conversation: "id subject conversationType createdByIdentityId status createdAt updatedAt lastMessageAt nextMessageSequence receiptPolicyGeneration receiptRevision",
  conversation_participant: "conversationId identityId participantType status joinedAt lastReadSequence lastReadAt archivedAt leftAt readAccessGeneration",
  conversation_receipt: "conversationId identityId policyGeneration deliveredRanges readReceiptGeneration readRanges",
  email_notification_batch: "id recipientUserId preferenceGeneration status addressFingerprint requestFingerprint attemptCount availableAt leaseToken lastAttemptToken attemptTokens leaseUntil firstAttemptAt expiresAt acceptanceUncertain priorUncertain deliveryReservedAt priorReservedAt providerMessageId failureCategory createdAt updatedAt completedAt sentAt",
  email_notification_intent: "id recipientUserId messageId conversationId sequence preferenceGeneration dueAt status batchId createdAt completedAt suppressionReason",
  email_notification_recipient: "userId nextAvailableAt currentBatchId updatedAt",
  email_notification_suppression: "addressFingerprint reason createdAt updatedAt",
  email_notification_webhook_event: "id providerMessageId kind createdAt",
  guardian_student: "id guardianIdentityId studentIdentityId status createdAt verifiedAt revokedAt",
  message: "id conversationId senderIdentityId sequence body createdAt clientMessageId",
  messaging_api_rate_limit: "userId action windowExpiresAt requestCount",
  messaging_identity: "id userId createdAt",
  messaging_profile: "userId ageCategory tutorVerificationStatus messagingStatus createdAt updatedAt",
  messaging_sync_change: "userId version kind conversationId createdAt",
  messaging_sync_state: "userId version retainedThrough",
  push_endpoint_rate_limit: "endpointFingerprint windowExpiresAt requestCount",
  push_notification_job: "id notificationId subscriptionId subscriptionGeneration recipientUserId conversationId firstSequence lastSequence claimedThrough status attemptCount availableAt expiresAt leaseUntil leaseToken createdAt updatedAt processedAt lastAcceptedAt nextBatchCreatedAt failureCategory",
  push_subscription: "id deviceId userId sessionId endpointFingerprint credentialsCiphertext generation preferenceVersion createdAt updatedAt expiresAt revokedAt failureCount lastSuccessfulDeliveryAt",
  rateLimit: "id key count lastRequest",
  realtime_auth_ticket: "ticketHash sessionId createdAt expiresAt",
  realtime_ticket_rate_limit: "sessionId windowExpiresAt requestCount",
  session: "id expiresAt token createdAt updatedAt ipAddress userAgent userId impersonatedBy",
  user: "id name email emailVerified image createdAt updatedAt role banned banReason banExpires",
  user_block: "blockerIdentityId blockedIdentityId createdAt",
  verification: "id identifier value expiresAt createdAt updatedAt",
} as const;

type Core = keyof typeof coreColumns;
type Access = { select: string; insert?: string; update?: string; delete?: boolean };
const rate = { select: "windowExpiresAt requestCount", update: "windowExpiresAt requestCount" };
const preferences = "shareOnlinePresence sendReadReceipts shareRoomPresence shareRoomTyping browserNotificationsEnabled emailNotificationsEnabled";
const subscription = "deviceId userId sessionId endpointFingerprint credentialsCiphertext generation preferenceVersion expiresAt";
const job = "subscriptionId subscriptionGeneration recipientUserId conversationId firstSequence lastSequence availableAt expiresAt";
const receipt = "policyGeneration deliveredRanges readReceiptGeneration readRanges";

// Better Auth's adapter returns complete records. The admin plugin manages
// accounts and sessions. No changes to primary keys or creation timestamps.
const web: Record<Exclude<Core, "app_migration">, Access> = {
  user: { select: coreColumns.user, insert: coreColumns.user, update: "name email emailVerified image updatedAt role banned banReason banExpires", delete: true },
  session: { select: coreColumns.session, insert: coreColumns.session, update: "expiresAt updatedAt ipAddress userAgent", delete: true },
  account: { select: coreColumns.account, insert: coreColumns.account, update: "accessToken refreshToken idToken accessTokenExpiresAt refreshTokenExpiresAt scope password updatedAt", delete: true },
  verification: { select: coreColumns.verification, insert: coreColumns.verification, update: "value expiresAt updatedAt", delete: true },
  rateLimit: { select: coreColumns.rateLimit, insert: coreColumns.rateLimit, update: "count lastRequest", delete: true },
  realtime_auth_ticket: { select: "expiresAt", insert: coreColumns.realtime_auth_ticket },
  realtime_ticket_rate_limit: { ...rate, select: coreColumns.realtime_ticket_rate_limit, insert: coreColumns.realtime_ticket_rate_limit },

  // Row locks in eligibility.ts, transactions.ts and blocking.ts require
  // UPDATE on at least one column. Use a timestamp, never a policy field.
  messaging_identity: { select: "id userId", insert: "userId", update: "createdAt" },
  messaging_profile: { select: "userId ageCategory tutorVerificationStatus messagingStatus", update: "updatedAt" },
  guardian_student: { select: "id guardianIdentityId studentIdentityId status verifiedAt revokedAt", update: "createdAt" },
  user_block: { select: "blockerIdentityId blockedIdentityId", insert: "blockerIdentityId blockedIdentityId", update: "createdAt", delete: true },
  messaging_api_rate_limit: { ...rate, select: coreColumns.messaging_api_rate_limit, insert: coreColumns.messaging_api_rate_limit },
  conversation: { select: coreColumns.conversation, insert: "id subject conversationType createdByIdentityId", update: "nextMessageSequence updatedAt lastMessageAt receiptPolicyGeneration receiptRevision" },
  conversation_participant: { select: coreColumns.conversation_participant, insert: "conversationId identityId participantType", update: "lastReadSequence lastReadAt archivedAt readAccessGeneration" },
  message: { select: coreColumns.message, insert: "conversationId senderIdentityId sequence body clientMessageId" },
  conversation_receipt: { select: coreColumns.conversation_receipt, insert: coreColumns.conversation_receipt, update: receipt },
  messaging_sync_change: { select: coreColumns.messaging_sync_change, insert: "userId version kind conversationId", delete: true },
  messaging_sync_state: { select: coreColumns.messaging_sync_state, insert: "userId", update: "version retainedThrough" },
  account_presence_preference: { select: coreColumns.account_presence_preference, insert: `userId ${preferences}`, update: preferences },

  // Web registration, intent upserts and invoker-trigger cancellation only.
  // No processor, provider webhook, suppression or delivery permissions.
  push_endpoint_rate_limit: { ...rate, select: coreColumns.push_endpoint_rate_limit, insert: coreColumns.push_endpoint_rate_limit },
  push_subscription: { select: "id deviceId userId sessionId endpointFingerprint credentialsCiphertext generation revokedAt expiresAt", insert: subscription, update: `${subscription} revokedAt updatedAt failureCount` },
  push_notification_job: {
    select: `${job} status nextBatchCreatedAt notificationId attemptCount createdAt leaseToken leaseUntil claimedThrough lastAcceptedAt`,
    insert: job, update: "lastSequence updatedAt nextBatchCreatedAt firstSequence notificationId attemptCount createdAt expiresAt leaseToken leaseUntil claimedThrough processedAt failureCategory availableAt status",
  },
  email_notification_recipient: { select: "userId nextAvailableAt", insert: "userId nextAvailableAt", update: "nextAvailableAt currentBatchId updatedAt" },
  email_notification_batch: { select: "recipientUserId status", update: "status failureCategory leaseToken leaseUntil completedAt updatedAt" },
  email_notification_intent: { select: "recipientUserId messageId status", insert: "recipientUserId messageId conversationId sequence preferenceGeneration dueAt", update: "status suppressionReason completedAt" },
  email_notification_suppression: { select: "" },
  email_notification_webhook_event: { select: "" },
};

export const realtimeFoundation: Record<string, string[]> = {
  user: ["id", "role", "banned", "banExpires"], session: ["id", "userId", "expiresAt"],
  realtime_auth_ticket: ["ticketHash", "sessionId", "expiresAt"], realtime_ticket_rate_limit: ["sessionId", "windowExpiresAt"],
  message: ["id", "conversationId", "senderIdentityId", "sequence"], conversation: ["id", "status", "conversationType", "createdByIdentityId", "receiptPolicyGeneration"],
  conversation_participant: ["conversationId", "identityId", "participantType", "status", "leftAt", "lastReadSequence"],
  messaging_identity: ["id", "userId"], messaging_profile: ["userId", "ageCategory", "tutorVerificationStatus", "messagingStatus"],
  guardian_student: ["guardianIdentityId", "studentIdentityId", "status", "verifiedAt", "revokedAt"], user_block: ["blockerIdentityId", "blockedIdentityId"],
  messaging_sync_state: ["userId", "version", "retainedThrough"], messaging_sync_change: ["userId", "version", "kind", "conversationId", "createdAt"],
  account_presence_preference: ["userId", "shareOnlinePresence", "sendReadReceipts", "version"], conversation_receipt: ["conversationId", "identityId", "policyGeneration", "deliveredRanges"],
};

export function tableInventory(catalog: Catalog) {
  const tables = new Map<string, string[]>();
  for (const [table, columns] of Object.entries(coreColumns)) tables.set(table, columns.split(" "));
  for (const key of Object.keys(catalog)) {
    if (!key.startsWith("table:")) continue;
    const table = key.slice(6), prefix = `column:${table}.`;
    tables.set(table, Object.keys(catalog).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)));
  }
  return tables;
}

export type Service = "web" | "realtime";
export function requirements(catalog: Catalog, service: Service) {
  const grants: RequiredPrivilege[] = [{ table: "app_migration", operation: "SELECT", column: null }];
  if (service === "web") {
    grants.push(...webChatRequirements(catalog));
    for (const [table, access] of Object.entries(web)) {
      for (const op of ["select", "insert", "update"] as const) {
        for (const column of access[op]?.split(" ").filter(Boolean) ?? []) {
          grants.push({ table, operation: op.toUpperCase() as RequiredPrivilege["operation"], column });
        }
      }
      if (access.delete) grants.push({ table, operation: "DELETE", column: null });
    }
  } else {
    for (const [table, fields] of [...Object.entries(realtimeFoundation), ...Object.entries(roomReadColumns)]) {
      for (const column of fields) {
        if (realtimeProtected.some(p => p.table === table && (!p.column || p.column === column))) throw new Error("Protected projection");
        grants.push({ table, column, operation: "SELECT" });
      }
    }
    grants.push({ table: "messaging_sync_state", column: "retainedThrough", operation: "UPDATE" });
    for (const table of ["realtime_auth_ticket", "realtime_ticket_rate_limit", "messaging_sync_change"]) grants.push({ table, operation: "DELETE", column: null });
  }
  return grants;
}

export function requiresFunction(service: Service, name: string, trigger: boolean) {
  if (name === "messaging_cleanup_sync_changes") return service === "realtime";
  return service === "web" && (name.startsWith("chat_") || name === "messaging_record_sync_change" || !trigger);
}
