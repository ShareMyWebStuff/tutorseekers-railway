import { conversationAccessSql } from "../../../shared/server/messaging-access-sql";
import { isPositiveMessagingSequence } from "../../../shared/realtime/messaging-events";
import type { Queryable } from "../auth/store";
import { isAccountRole } from "../../../shared/account-roles";
import type { TypingPermissionState } from "../messaging/typing-manager";
import { presencePublisherEligibilitySql } from "../../../shared/server/presence-eligibility";
import { isAccountPrivacyVersion } from "../../../shared/account-privacy";
import type { AccountRole } from "../../../shared/account-roles";
import { receiptConversationEligibilitySql } from "../../../shared/server/receipt-eligibility";
import type { ReceiptPreference } from "../../../shared/realtime/receipt-events";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUser = (value: string) => value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
const validSequence = (value: string) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
export type MessageCreatedState = Readonly<{ conversationId: string; messageId: string; sequence: string; senderUserId: string; participantUserIds: readonly string[] }>;
export type MessageReadState = Readonly<{ conversationId: string; userId: string; sequence: string }>;
export type PresencePermissionState = Readonly<{
  role: AccountRole;
  sessionExpiresAt: number;
  eligible: boolean;
  shareOnlinePresence: boolean;
  preferenceVersion: string;
  // Internal invalidation dependencies, never an authorisation or browser DTO.
  // Optional only for legacy injected stores; production always supplies it.
  relationshipUserIds?: readonly string[];
  participants: readonly Readonly<{ conversationId: string; userId: string; preferenceVersion: string }>[];
}>;

// One bounded query per notification, using the existing authentication pool.
// Only identifiers, sequences and current policy columns are read.
export function createMessagingNotificationStore(database: Queryable) {
  const messageCreatedState = async (conversationId: string, messageId: string): Promise<MessageCreatedState | null> => {
    if (!uuid.test(conversationId) || !uuid.test(messageId)) return null;
    const result = await database.query<{ conversationId: string; messageId: string; sequence: string; senderUserId: string; userId: string }>(`
      SELECT c.id AS "conversationId",m.id AS "messageId",m.sequence::text,
        sender."userId" AS "senderUserId",recipient.id AS "userId"
      FROM message m JOIN conversation c ON c.id=m."conversationId"
      JOIN messaging_identity sender ON sender.id=m."senderIdentityId"
      JOIN conversation_participant participant ON participant."conversationId"=c.id
      JOIN messaging_identity identity ON identity.id=participant."identityId"
      JOIN "user" recipient ON recipient.id=identity."userId"
      WHERE c.id=$1 AND m.id=$2 AND sender."userId" IS NOT NULL
        AND ${conversationAccessSql({ userAlias: "recipient" })}
      ORDER BY recipient.id LIMIT 3`, [conversationId, messageId]);
    const first = result.rows[0];
    if (!first || !isPositiveMessagingSequence(first.sequence) || !validUser(first.senderUserId)) return null;
    return Object.freeze({ conversationId: first.conversationId, messageId: first.messageId, sequence: first.sequence, senderUserId: first.senderUserId,
      participantUserIds: Object.freeze(result.rows.map((row) => row.userId).filter(validUser)) });
  };
  const messageReadState = async (conversationId: string, userId: string, sequence: string): Promise<MessageReadState | null> => {
    if (!uuid.test(conversationId) || !validUser(userId) || !validSequence(sequence)) return null;
    const result = await database.query<{ userId: string; sequence: string }>(`
      SELECT recipient.id AS "userId",participant."lastReadSequence"::text AS sequence
      FROM conversation c JOIN conversation_participant participant ON participant."conversationId"=c.id
      JOIN messaging_identity identity ON identity.id=participant."identityId"
      JOIN "user" recipient ON recipient.id=identity."userId"
      WHERE c.id=$1 AND recipient.id=$2 AND participant."lastReadSequence">=$3::bigint
        AND EXISTS(SELECT 1 FROM message m WHERE m."conversationId"=c.id AND m.sequence=$3::bigint)
        AND ${conversationAccessSql({ userAlias: "recipient" })}
      LIMIT 1`, [conversationId, userId, sequence]);
    const row = result.rows[0];
    return row && isPositiveMessagingSequence(row.sequence) ? Object.freeze({ conversationId, userId: row.userId, sequence: row.sequence }) : null;
  };
  return {
    async receiptChangeRecipients(conversationId: string, userId: string): Promise<readonly string[]> {
      if (!uuid.test(conversationId) || !validUser(userId)) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT peer_identity."userId" AS "userId" FROM conversation c
        JOIN conversation_participant owner ON owner."conversationId"=c.id
        JOIN messaging_identity owner_identity ON owner_identity.id=owner."identityId" AND owner_identity."userId"=$2
        JOIN conversation_receipt receipt ON receipt."conversationId"=c.id AND receipt."identityId"=owner."identityId"
        JOIN conversation_participant peer ON peer."conversationId"=c.id AND peer."identityId"<>owner."identityId"
        JOIN messaging_identity peer_identity ON peer_identity.id=peer."identityId"
        WHERE c.id=$1 AND receipt."policyGeneration"=c."receiptPolicyGeneration"
          AND NOT isempty(receipt."deliveredRanges") AND ${receiptConversationEligibilitySql("$2", "c")}
        ORDER BY peer_identity."userId" LIMIT 1`, [conversationId, userId]);
      return result.rows.map((row) => row.userId).filter(validUser);
    },
    async receiptResetRecipients(conversationId: string): Promise<readonly string[]> {
      if (!uuid.test(conversationId)) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT identity."userId" AS "userId" FROM conversation c
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        WHERE c.id=$1 AND c."conversationType"='direct' AND participant.status='active' AND participant."leftAt" IS NULL AND identity."userId" IS NOT NULL
          AND EXISTS (SELECT 1 FROM conversation_receipt receipt WHERE receipt."conversationId"=c.id)
        ORDER BY identity."userId" LIMIT 2`, [conversationId]);
      // Revocation notifications disclose no conversation or activity. Current
      // active members must clear old metadata even when SEND is now denied.
      return result.rows.map((row) => row.userId).filter(validUser);
    },
    async receiptRelatedUserIds(userId: string, connectedUserIds: readonly string[]): Promise<readonly string[]> {
      if (!validUser(userId) || !connectedUserIds.length || connectedUserIds.some((id) => !validUser(id))) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT DISTINCT peer_identity."userId" AS "userId" FROM messaging_identity own_identity
        JOIN conversation_participant own ON own."identityId"=own_identity.id AND own.status='active' AND own."leftAt" IS NULL
        JOIN conversation c ON c.id=own."conversationId" AND c."conversationType"='direct'
        JOIN conversation_participant peer ON peer."conversationId"=c.id AND peer."identityId"<>own."identityId" AND peer.status='active' AND peer."leftAt" IS NULL
        JOIN messaging_identity peer_identity ON peer_identity.id=peer."identityId"
        WHERE own_identity."userId"=$1 AND peer_identity."userId"=ANY($2::text[])
          AND EXISTS (SELECT 1 FROM conversation_receipt receipt WHERE receipt."conversationId"=c.id)
        ORDER BY peer_identity."userId"`, [userId, [...connectedUserIds]]);
      return result.rows.map((row) => row.userId).filter(validUser);
    },
    async receiptPreferenceState(userId: string): Promise<ReceiptPreference | null> {
      if (!validUser(userId)) return null;
      const result = await database.query<{ eligible: boolean; enabled: boolean; preferenceVersion: string }>(`
        SELECT COALESCE(${presencePublisherEligibilitySql("account", "profile")},false) AS eligible,
          COALESCE(preference."sendReadReceipts",false) AS enabled,COALESCE(preference.version,0)::text AS "preferenceVersion"
        FROM "user" account LEFT JOIN messaging_profile profile ON profile."userId"=account.id
        LEFT JOIN account_presence_preference preference ON preference."userId"=account.id WHERE account.id=$1`, [userId]);
      const row = result.rows[0];
      return row && isAccountPrivacyVersion(row.preferenceVersion) ? Object.freeze({ version: 1, eligible: row.eligible, sendReadReceipts: row.eligible && row.enabled, preferenceVersion: row.preferenceVersion }) : null;
    },
    async presenceState(conversationIds: readonly string[], userId: string, sessionId: string): Promise<PresencePermissionState | null> {
      if (!Array.isArray(conversationIds) || conversationIds.length > 50 || conversationIds.some((id) => typeof id !== "string" || !uuid.test(id)) || !validUser(userId) || !validUser(sessionId)) return null;
      const ids = [...new Set(conversationIds)], startedAt = Date.now();
      const result = await database.query<{ role: string; remainingMs: number; eligible: boolean; savedShare: boolean; preferenceVersion: string; relationshipUserIds: string[]; participants: PresencePermissionState["participants"] }>(`
        WITH actor AS MATERIALIZED (
          SELECT viewer.id,viewer.role,(extract(epoch FROM (session."expiresAt"-clock_timestamp()))*1000)::double precision AS "remainingMs",
            COALESCE(${presencePublisherEligibilitySql("viewer", "viewer_profile")},false) AS eligible,
            COALESCE(viewer_preference."shareOnlinePresence",false) AS "savedShare",COALESCE(viewer_preference.version,0)::text AS "preferenceVersion"
          FROM "user" viewer JOIN session ON session."userId"=viewer.id AND session.id=$2 AND session."expiresAt">clock_timestamp()
          LEFT JOIN messaging_profile viewer_profile ON viewer_profile."userId"=viewer.id
          LEFT JOIN account_presence_preference viewer_preference ON viewer_preference."userId"=viewer.id
          WHERE viewer.id=$1 AND (viewer.banned IS DISTINCT FROM TRUE OR viewer."banExpires"<=clock_timestamp())
        ), allowed AS MATERIALIZED (
          SELECT c.id FROM conversation c CROSS JOIN actor
          WHERE c.id=ANY($3::uuid[]) AND ${conversationAccessSql("$1", "c", "send")}
        ), relationships AS MATERIALIZED (
          SELECT DISTINCT related_identity."userId" AS "userId"
          FROM actor JOIN messaging_identity viewer_identity ON viewer_identity."userId"=actor.id
          JOIN conversation_participant viewer_member ON viewer_member."identityId"=viewer_identity.id
            AND viewer_member."conversationId"=ANY($3::uuid[]) AND viewer_member.status='active' AND viewer_member."leftAt" IS NULL
          JOIN conversation_participant related_member ON related_member."conversationId"=viewer_member."conversationId"
            AND related_member.status='active' AND related_member."leftAt" IS NULL
          JOIN messaging_identity related_identity ON related_identity.id=related_member."identityId"
          WHERE related_identity."userId" IS NOT NULL AND related_identity."userId"<>actor.id
        ), targets AS (
          SELECT allowed.id AS "conversationId",recipient.id AS "userId",preference.version::text AS "preferenceVersion"
          FROM allowed JOIN conversation_participant participant ON participant."conversationId"=allowed.id
          JOIN messaging_identity identity ON identity.id=participant."identityId" JOIN "user" recipient ON recipient.id=identity."userId"
          JOIN messaging_profile profile ON profile."userId"=recipient.id
          JOIN account_presence_preference preference ON preference."userId"=recipient.id AND preference."shareOnlinePresence" IS TRUE
          WHERE recipient.id<>$1 AND participant.status='active' AND participant."leftAt" IS NULL AND ${presencePublisherEligibilitySql("recipient", "profile")}
        ) SELECT actor.role,actor."remainingMs",actor.eligible,actor."savedShare",actor."preferenceVersion",
          (SELECT COALESCE(jsonb_agg(relationships."userId" ORDER BY relationships."userId"),'[]'::jsonb) FROM relationships) AS "relationshipUserIds",
          COALESCE(jsonb_agg(jsonb_build_object('conversationId',targets."conversationId",'userId',targets."userId",'preferenceVersion',targets."preferenceVersion")
            ORDER BY targets."conversationId",targets."userId") FILTER(WHERE targets."userId" IS NOT NULL),'[]'::jsonb) AS participants
          FROM actor LEFT JOIN targets ON true GROUP BY actor.role,actor."remainingMs",actor.eligible,actor."savedShare",actor."preferenceVersion"`, [userId, sessionId, ids]);
      const row = result.rows[0];
      if (!row || !isAccountRole(row.role) || !Number.isFinite(row.remainingMs) || row.remainingMs <= 0 || !isAccountPrivacyVersion(row.preferenceVersion) || !Array.isArray(row.relationshipUserIds) || row.relationshipUserIds.length > 100 ||
          row.relationshipUserIds.some((id) => typeof id !== "string" || !validUser(id) || id === userId) || new Set(row.relationshipUserIds).size !== row.relationshipUserIds.length || !Array.isArray(row.participants) || row.participants.length > 100 ||
          row.participants.some((member) => !uuid.test(member.conversationId) || !ids.includes(member.conversationId) || !validUser(member.userId) || member.userId === userId || !isAccountPrivacyVersion(member.preferenceVersion))) return null;
      const sessionExpiresAt = startedAt + Math.floor(row.remainingMs);
      if (sessionExpiresAt <= Date.now()) return null;
      return Object.freeze({ role: row.role, sessionExpiresAt, eligible: row.eligible === true, shareOnlinePresence: row.eligible === true && row.savedShare === true,
        preferenceVersion: row.preferenceVersion, relationshipUserIds: Object.freeze([...row.relationshipUserIds]), participants: Object.freeze(row.participants.map((member) => Object.freeze({ ...member }))) });
    },
    async typingState(conversationId: string, userId: string, sessionId: string): Promise<TypingPermissionState | null> {
      if (!uuid.test(conversationId) || !validUser(userId) || !validUser(sessionId)) return null;
      const result = await database.query<{ userId: string; role: string; expiresAt: Date }>(`
        SELECT recipient.id AS "userId",sender.role,session."expiresAt"
        FROM conversation c
        JOIN "user" sender ON sender.id=$2
        JOIN session ON session."userId"=sender.id AND session.id=$3 AND session."expiresAt">clock_timestamp()
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND ${conversationAccessSql("$2", "c", "send")}
          AND participant.status='active' AND participant."leftAt" IS NULL
        ORDER BY recipient.id LIMIT 3`, [conversationId, userId, sessionId]);
      // The canonical send policy validates the complete 2/3-person arrangement:
      // every member must be linked, active, eligible and unbanned, with the
      // required roles/guardian link and no relevant block. For each joined
      // recipient, its only actor-dependent clause is that same membership.
      // Reusing it once therefore enforces send visibility for all recipients
      // without planning an identical whole-arrangement predicate twice.
      const first = result.rows[0];
      if (!first || !isAccountRole(first.role) || !(first.expiresAt instanceof Date) || !Number.isFinite(first.expiresAt.getTime())) return null;
      const participantUserIds = [...new Set(result.rows.map((row) => row.userId).filter(validUser))];
      return participantUserIds.includes(userId) ? Object.freeze({ role: first.role, sessionExpiresAt: first.expiresAt.getTime(), participantUserIds: Object.freeze(participantUserIds) }) : null;
    },
    messageCreatedState,
    messageReadState,
    async conversationCapabilityRecipients(conversationId: string): Promise<readonly string[]> {
      if (!uuid.test(conversationId)) return [];
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId" FROM conversation c
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND ${conversationAccessSql({ userAlias: "recipient" })}
        ORDER BY recipient.id LIMIT 3`, [conversationId]);
      return result.rows.map((row) => row.userId).filter(validUser);
    },
    // Compatibility entry points for existing callers/benchmarks. Live handlers
    // use the richer lookup once for both live and unread-count delivery.
    async messageCreatedRecipients(conversationId: string, messageId: string): Promise<readonly string[]> {
      const current = await messageCreatedState(conversationId, messageId);
      return current?.participantUserIds.filter((userId) => userId !== current.senderUserId) ?? [];
    },
    async messageReadRecipient(conversationId: string, userId: string, sequence: string): Promise<string | null> {
      return (await messageReadState(conversationId, userId, sequence))?.userId ?? null;
    },
    async archiveRecipient(conversationId: string, userId: string): Promise<string | null> {
      if (!uuid.test(conversationId) || !validUser(userId)) return null;
      const result = await database.query<{ userId: string }>(`
        SELECT recipient.id AS "userId" FROM conversation c
        JOIN conversation_participant participant ON participant."conversationId"=c.id
        JOIN messaging_identity identity ON identity.id=participant."identityId"
        JOIN "user" recipient ON recipient.id=identity."userId"
        WHERE c.id=$1 AND recipient.id=$2 AND ${conversationAccessSql({ userAlias: "recipient" })} LIMIT 1`, [conversationId, userId]);
      return result.rows[0]?.userId ?? null;
    },
  };
}

type OptionalNotificationMethods = "typingState" | "presenceState" | "receiptChangeRecipients" | "receiptResetRecipients" | "receiptRelatedUserIds" | "receiptPreferenceState";
export type MessagingNotificationStore = Omit<ReturnType<typeof createMessagingNotificationStore>, OptionalNotificationMethods> & Partial<Pick<ReturnType<typeof createMessagingNotificationStore>, OptionalNotificationMethods>>;
