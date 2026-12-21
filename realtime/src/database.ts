import { createRoomGroupNotificationStore } from "./notifications/room-group-store";
import { createRoomModerationStore } from "./notifications/room-moderation-store";
import { Pool, type Client } from "pg";
import type { RealtimeConfig } from "./config";
import type { Logger } from "./logger";
import type { AuthenticationStore } from "./auth/store";
import { consumeTicket } from "./auth/consume-ticket";
import { validateSessions } from "./auth/session-validator";
import { cleanupExpiredTickets } from "./auth/ticket-cleanup";
import { createMessagingNotificationStore } from "./notifications/messaging-store";
import { createRoomNotificationStore } from "./notifications/room-store";

// The probe checks actual query access and delete privileges without modifying
// data. Column grants suffice; credentials need no user/account write access.
export const readinessQuery = `
  SELECT
    CASE WHEN to_regclass('chat_room') IS NULL THEN true ELSE
      NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('chat_room_message','chat_room_live_message_changed'),
          ('chat_room','chat_room_live_configuration_changed'),
          ('chat_room_member','chat_room_live_membership_changed'),
          ('chat_room_posting_mute','chat_room_posting_mute_changed'),
          ('user_block','chat_room_live_block_changed'),
          ('messaging_identity','chat_room_live_identity_changed'),
          ('account_group_notification_preference','account_group_notification_preference_changed'),
          ('chat_room_notification_preference','chat_room_notification_preference_changed'),
          ('account_group_notification_preference','account_group_notification_preference_guard'),
          ('chat_room_notification_preference','chat_room_notification_preference_guard'),
          ('chat_room_member','chat_notification_membership_admission_changed'),
          ('messaging_identity','chat_notification_identity_retired')
          ,('chat_room_moderation_case','chat_room_moderation_case_guard'),('chat_room_moderation_case','chat_room_moderation_case_changed')
          ,('chat_room_message_report','chat_room_message_report_guard'),('chat_room_moderation_action','chat_room_moderation_action_guard')
          ,('chat_room_message_moderation','chat_room_message_moderation_guard'),('chat_room_message_moderation','chat_room_message_moderation_changed')
        ) required(relation,trigger_name)
        WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass(required.relation) AND tgname=required.trigger_name AND tgenabled IN ('O','A'))
      ) AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('chat_room','id'),('chat_room','ownershipType'),('chat_room','ownerIdentityId'),('chat_room','createdByIdentityId'),
          ('chat_room','visibility'),('chat_room','audience'),('chat_room','status'),('chat_room','postingMode'),
          ('chat_room','maxMembers'),('chat_room','nextMessageSequence'),('chat_room','version'),('chat_room','expiresAt'),
          ('chat_room_member','roomId'),('chat_room_member','identityId'),('chat_room_member','membershipRole'),
          ('chat_room_member','membershipStatus'),('chat_room_member','leftAt'),('chat_room_member','joinedAt'),('chat_room_member','membershipGeneration'),
          ('chat_room_member','restrictionRevision'),('chat_room_member','historyStartSequence'),
          ('chat_room_posting_mute','roomId'),('chat_room_posting_mute','identityId'),
          ('chat_room_posting_mute','expiresAt'),('chat_room_posting_mute','revokedAt'),
          ('chat_room','name'),('chat_room_message','createdAt'),('chat_room_message','mentionRecipients'),
          ('account_group_notification_preference','userId'),('account_group_notification_preference','enabled'),
          ('account_group_notification_preference','sound'),('account_group_notification_preference','content'),
          ('account_group_notification_preference','revision'),('account_group_notification_preference','updatedAt'),
          ('chat_room_notification_preference','roomId'),('chat_room_notification_preference','identityId'),
          ('chat_room_notification_preference','admissionAt'),('chat_room_notification_preference','mode'),('chat_room_notification_preference','muteUntil'),
          ('chat_room_notification_preference','revision'),('chat_room_notification_preference','updatedAt'),
          ('chat_room_message_reaction','roomId'),('chat_room_message_reaction','messageId'),
          ('chat_room_message_reaction','routeId'),('chat_room_message_reaction','reactorIdentityId'),
          ('chat_room_message_moderation','messageId'),('chat_room_message_moderation','roomId'),('chat_room_message_moderation','removed'),
          ('chat_room_message_moderation','revision'),('chat_room_message_moderation','changeSequence'),
          ('chat_room_moderation_case','id'),('chat_room_moderation_case','roomId'),('chat_room_moderation_case','messageId'),('chat_room_moderation_case','protected'),('chat_room_moderation_case','authorAuthority'),
          ('chat_room_message_report','caseId'),('chat_room_message_report','reporterIdentityId'),
          ('chat_room_moderation_action','caseId'),('chat_room_moderation_action','actorIdentityId'),('chat_room_moderation_action','kind'),
          ('chat_room_message','id'),('chat_room_message','roomId'),('chat_room_message','senderIdentityId'),('chat_room_message','messageSequence'),
          ('account_presence_preference','shareRoomPresence'),('account_presence_preference','shareRoomTyping'),('"user"','name')
        ) required(relation,column_name)
        WHERE NOT has_column_privilege(current_user,required.relation,required.column_name,'SELECT')
      )
    END AND
    has_table_privilege(current_user, 'realtime_auth_ticket', 'DELETE') AND
    has_table_privilege(current_user, 'realtime_ticket_rate_limit', 'DELETE') AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'session'::regclass AND tgname = 'realtime_session_revoked' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = '"user"'::regclass AND tgname = 'realtime_user_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'messaging_profile'::regclass AND tgname = 'messaging_profile_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'guardian_student'::regclass AND tgname = 'messaging_guardian_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'conversation_participant'::regclass AND tgname = 'messaging_participant_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'user_block'::regclass AND tgname = 'messaging_block_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'conversation'::regclass AND tgname = 'messaging_conversation_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = '"user"'::regclass AND tgname = 'messaging_user_unread_access_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = '"user"'::regclass AND tgname = 'messaging_user_unread_before_delete' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'user_block'::regclass AND tgname = 'messaging_block_reply_permission_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'conversation'::regclass AND tgname = 'messaging_conversation_reply_permission_changed' AND tgenabled IN ('O', 'A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid='conversation_participant'::regclass AND attname='readAccessGeneration' AND atttypid='bigint'::regtype AND attnotnull AND NOT attisdropped) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='messaging_profile'::regclass AND tgname='messaging_profile_access_owner_guard' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='user_block'::regclass AND tgname='messaging_block_access_owner_guard' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='messaging_profile'::regclass AND tgname='messaging_profile_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='"user"'::regclass AND tgname='messaging_user_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='messaging_identity'::regclass AND tgname='messaging_identity_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='conversation_participant'::regclass AND tgname='messaging_participant_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='guardian_student'::regclass AND tgname='messaging_guardian_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='user_block'::regclass AND tgname='messaging_block_read_generation' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='conversation'::regclass AND tgname='messaging_conversation_read_generation' AND tgenabled IN ('O','A')) AND
    has_column_privilege(current_user, 'messaging_sync_state', 'retainedThrough', 'UPDATE') AND
    has_table_privilege(current_user, 'messaging_sync_change', 'DELETE') AND
    has_function_privilege(current_user, 'messaging_cleanup_sync_changes(text,integer)', 'EXECUTE') AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='account_presence_preference'::regclass AND tgname='account_presence_preference_guard' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='account_presence_preference'::regclass AND tgname='account_presence_preference_changed' AND tgenabled IN ('O','A')) AND
    EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='account_presence_preference'::regclass AND tgname='messaging_receipt_preference_changed' AND tgenabled IN ('O','A')) AND
    NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('message','messaging_message_sync_changed'),
        ('conversation_participant','messaging_participant_sync_changed'),
        ('messaging_profile','messaging_profile_sync_changed'),
        ('guardian_student','messaging_guardian_sync_changed'),
        ('user_block','messaging_block_sync_changed'),
        ('conversation','messaging_conversation_sync_changed'),
        ('"user"','messaging_user_sync_changed'),
        ('"user"','messaging_user_sync_before_delete'),
        ('conversation','messaging_receipt_conversation_policy'),
        ('messaging_profile','messaging_receipt_profile_policy'),
        ('"user"','messaging_receipt_user_policy'),
        ('"user"','messaging_receipt_user_delete_policy'),
        ('messaging_identity','messaging_receipt_identity_policy'),
        ('conversation_participant','messaging_receipt_participant_policy'),
        ('user_block','messaging_receipt_block_policy')
      ) required(relation,trigger_name)
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=to_regclass(required.relation) AND tgname=required.trigger_name AND tgenabled IN ('O','A'))
    ) AS permitted,
    EXISTS (SELECT 1 FROM messaging_sync_state WHERE false AND "userId"='' AND version>=0 AND "retainedThrough">=0) AS sync_state_probe,
    EXISTS (SELECT 1 FROM messaging_sync_change WHERE false AND "userId"='' AND version>0 AND kind='' AND "conversationId" IS NULL AND "createdAt"<now()) AS sync_change_probe,
    EXISTS (SELECT 1 FROM account_presence_preference WHERE false AND "userId"='' AND "shareOnlinePresence" IS TRUE AND version>=0) AS presence_preference_probe,
    EXISTS (SELECT 1 FROM account_presence_preference WHERE false AND "userId"='' AND "sendReadReceipts" IS TRUE) AS receipt_preference_probe,
    EXISTS (SELECT 1 FROM conversation_receipt WHERE false AND "conversationId" IS NOT NULL AND "identityId" IS NOT NULL AND "policyGeneration">=0 AND isempty("deliveredRanges")) AS receipt_probe,
    EXISTS (SELECT 1 FROM conversation WHERE false AND id IS NOT NULL AND "receiptPolicyGeneration">=0) AS receipt_policy_probe,
    EXISTS (SELECT 1 FROM realtime_auth_ticket WHERE false AND "ticketHash" = '' AND "sessionId" = '' AND "expiresAt" > now()) AS ticket_probe,
    EXISTS (SELECT 1 FROM realtime_ticket_rate_limit WHERE false AND "sessionId" = '' AND "windowExpiresAt" > now()) AS rate_probe,
    EXISTS (SELECT 1 FROM "session" WHERE false AND "id" = '' AND "userId" = '' AND "expiresAt" > now()) AS session_probe,
    EXISTS (SELECT 1 FROM "user" WHERE false AND "id" = '' AND "role" = '' AND "banned" IS TRUE AND "banExpires" > now()) AS user_probe,
    EXISTS (SELECT 1 FROM message WHERE false AND id IS NOT NULL AND "conversationId" IS NOT NULL AND "senderIdentityId" IS NOT NULL AND sequence>0) AS message_probe,
    EXISTS (SELECT 1 FROM conversation WHERE false AND id IS NOT NULL AND status='' AND "conversationType"='' AND "createdByIdentityId" IS NOT NULL) AS conversation_probe,
    EXISTS (SELECT 1 FROM conversation_participant WHERE false AND "conversationId" IS NOT NULL AND "identityId" IS NOT NULL AND "participantType"='' AND status='' AND "leftAt" IS NULL AND "lastReadSequence">=0) AS participant_probe,
    EXISTS (SELECT 1 FROM messaging_identity WHERE false AND id IS NOT NULL AND "userId"='') AS identity_probe,
    EXISTS (SELECT 1 FROM messaging_profile WHERE false AND "userId"='' AND "ageCategory"='' AND "tutorVerificationStatus"='' AND "messagingStatus"='') AS profile_probe,
    EXISTS (SELECT 1 FROM guardian_student WHERE false AND "guardianIdentityId" IS NOT NULL AND "studentIdentityId" IS NOT NULL AND status='' AND "verifiedAt" IS NOT NULL AND "revokedAt" IS NULL) AS guardian_probe,
    EXISTS (SELECT 1 FROM user_block WHERE false AND "blockerIdentityId" IS NOT NULL AND "blockedIdentityId" IS NOT NULL) AS block_probe
`;

export function createAuthenticationStore(config: RealtimeConfig, logger: Logger): AuthenticationStore {
  // Pool creation is lazy: builds never connect, and /health stays independent
  // of PostgreSQL. One pool is shared by all sockets and background jobs.
  const queryTimeout = Math.min(config.authTimeoutMs, 2_000);
  // pg's connection-string values override its configuration object. Keep the
  // driver deadline authoritative even when a deployment URL has extra options.
  const connectionUrl = new URL(config.databaseUrl);
  connectionUrl.searchParams.set("query_timeout", String(queryTimeout + 100));
  connectionUrl.searchParams.set("statement_timeout", String(queryTimeout));
  const connections = new Set<Client>();
  const pool = new Pool({
    connectionString: connectionUrl.toString(),
    max: config.dbPoolMax,
    connectionTimeoutMillis: Math.min(config.authTimeoutMs, 2_000),
    idleTimeoutMillis: 30_000,
    statement_timeout: queryTimeout,
    query_timeout: queryTimeout + 100,
    application_name: "tutorseekers-realtime",
    // Startup options can override PostgreSQL GUCs too. Reset the limits before
    // the pool makes a new connection available to authentication queries.
    onConnect: async (client) => {
      const connection = client as Client;
      connections.add(connection);
      connection.once("end", () => connections.delete(connection));
      await client.query("SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)", [String(queryTimeout)]);
    },
  });
  pool.on("remove", (client) => connections.delete(client));
  pool.on("error", () => logger.error("database_pool_error"));
  let closing: Promise<void> | undefined;
  return {
    getPoolDiagnostics: () => Object.freeze({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, max: config.dbPoolMax }),
    messaging: createMessagingNotificationStore(pool),
    rooms: createRoomNotificationStore(pool),
    groupNotifications: createRoomGroupNotificationStore(pool),
    moderation: createRoomModerationStore(pool),
    consumeTicket: (ticketHash) => consumeTicket(pool, ticketHash),
    validateSessions: (sessionIds) => validateSessions(pool, sessionIds),
    cleanupExpiredTickets: (batchSize) => cleanupExpiredTickets(pool, batchSize),
    async cleanupMessagingSyncChanges(batchSize) {
      if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) throw new Error("Invalid messaging recovery cleanup batch size.");
      const result = await pool.query<{ deleted: number }>(`SELECT messaging_cleanup_sync_changes(n.nspname,$1) AS deleted FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE c.oid='messaging_sync_state'::regclass`, [batchSize]);
      return result.rows[0]?.deleted ?? 0;
    },
    async readiness() {
      try {
        const result = await pool.query<{ permitted: boolean }>(readinessQuery);
        return result.rows[0]?.permitted === true;
      } catch {
        return false;
      }
    },
    close: () => closing ??= pool.end(),
    forceClose() {
      // At the global shutdown deadline terminate active queries/connections,
      // including connections still running their bounded initialization hook.
      for (const client of connections) void client.end().catch(() => undefined);
      connections.clear();
    },
  };
}
