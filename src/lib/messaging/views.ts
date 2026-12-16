import type { Pool, PoolClient } from "pg";
import { Buffer } from "node:buffer";
import { encodeMessagingConversationCursor } from "../../../shared/messaging-cursor";
import type { MessagingCapabilities, MessagingConversation, MessagingConversationSummary, MessagingConversationSummaryResponse, MessagingDraftAccessResponse, MessagingFolder, MessagingMessage, MessagingPage, MessagingParticipant, MessagingRecipient } from "../../../shared/messaging";
import { isAccountRole } from "../../../shared/account-roles";
import type { TrustedMessagingActor } from "./actor";
import { withMessagingTransaction } from "./transactions";
import { authorizeConversation } from "./eligibility";
import { canSendMessage } from "./permissions";
import { conversationAccessSql } from "./access-sql";
import { MessagingError, type ConversationCursor, type MessagingActorIdentity } from "./types";
import { validateConversationCursor, validateSequence, validateUserId, validateUuid } from "./validation";
import type { ReceiptProofCodec } from "./receipt-proof";
import { issueMessageReceiptProof } from "./receipts";

export type MessagingRateAction = "browse" | "recipients" | "create" | "send" | "read" | "archive" | "unread" | "draft-access" | "sync" | "delivery" | "receipts";
export const messagingRateLimits: Readonly<Record<MessagingRateAction, number>> = Object.freeze({ browse: 180, recipients: 60, create: 10, send: 30, read: 120, archive: 60, unread: 600, "draft-access": 180, sync: 120, delivery: 180, receipts: 180 });
type RateResult = Readonly<{ allowed: boolean; retryAfter: number }>;
type LinkedMember = Readonly<{ userId: string; name: string }>;
type SummaryRow = {
  id: string; subject: string; conversationType: "direct" | "supervised"; status: "active" | "closed" | "restricted";
  participants: unknown; preview: unknown; lastMessageAt: string | null; unreadCount: string; archived: boolean; lastReadSequence: string; readAccessGeneration: string;
};
type MessageRow = { id: string; conversationId: string; sequence: string; body: string; createdAt: string; userId: string | null; name: string; role: unknown; clientMessageId: string | null };

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const activeAccount = (alias: string) => `(${alias}.banned IS DISTINCT FROM TRUE OR ${alias}."banExpires"<=clock_timestamp())`;
const pattern = (search: string) => `%${search.replace(/[\\%_]/g, "\\$&")}%`;
const unavailable: MessagingCapabilities = Object.freeze({ canStart: false, mode: "unavailable", linkedStudents: [], guardians: [], message: "Messaging is not yet available for this account." });
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function participant(value: unknown): MessagingParticipant {
  if (!record(value)) throw new MessagingError("UNAVAILABLE");
  return Object.freeze({ userId: typeof value.userId === "string" ? value.userId : null, name: typeof value.name === "string" ? value.name : "Unavailable member",
    role: isAccountRole(value.role) ? value.role : null, isCurrentUser: value.isCurrentUser === true });
}
function summary(row: SummaryRow, includeReceipts = false): MessagingConversationSummary {
  if (!Array.isArray(row.participants)) throw new MessagingError("UNAVAILABLE");
  const preview = record(row.preview) && typeof row.preview.body === "string" && typeof row.preview.createdAt === "string"
    ? { body: row.preview.body, isOwn: row.preview.isOwn === true, createdAt: row.preview.createdAt,
      ...(includeReceipts && typeof row.preview.messageId === "string" && typeof row.preview.sequence === "string" ? { messageId: row.preview.messageId, sequence: row.preview.sequence } : {}) } : null;
  return Object.freeze({ id: row.id, subject: row.subject, conversationType: row.conversationType, status: row.status,
    participants: Object.freeze(row.participants.map(participant)), preview, lastMessageAt: row.lastMessageAt,
    unreadCount: row.unreadCount, archived: row.archived });
}
function message(row: MessageRow, userId: string, includeReceipts = false): MessagingMessage {
  return Object.freeze({ id: row.id, conversationId: row.conversationId, sequence: row.sequence, body: row.body, createdAt: row.createdAt,
    sender: Object.freeze({ userId: row.userId, name: row.name, role: isAccountRole(row.role) ? row.role : null, isCurrentUser: row.userId === userId }),
    ...(includeReceipts && row.userId === userId && row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}) });
}

function encodeCursor(value: unknown): string { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function decodeCursor(value: string): unknown {
  if (value.length > 2_048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new MessagingError("INVALID_INPUT");
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error();
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch { throw new MessagingError("INVALID_INPUT"); }
}
export function parseMessagingConversationCursor(value?: string): ConversationCursor | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeCursor(value);
  if (!record(decoded) || Reflect.ownKeys(decoded).length !== 2 || typeof decoded.lastMessageAt !== "string" || typeof decoded.id !== "string") throw new MessagingError("INVALID_INPUT");
  return validateConversationCursor({ lastMessageAt: decoded.lastMessageAt, id: decoded.id });
}
function recipientCursor(value?: string): string | undefined {
  if (value === undefined) return undefined;
  const decoded = decodeCursor(value);
  if (!record(decoded) || Reflect.ownKeys(decoded).length !== 1 || !("userId" in decoded)) throw new MessagingError("INVALID_INPUT");
  return validateUserId(decoded.userId);
}

async function capabilities(client: PoolClient, identity: MessagingActorIdentity): Promise<MessagingCapabilities> {
  const own = await client.query<{ role: string; ageCategory: string | null; tutorVerificationStatus: string | null; messagingStatus: string | null }>(`
    SELECT u.role,p."ageCategory",p."tutorVerificationStatus",p."messagingStatus"
    FROM "user" u LEFT JOIN messaging_profile p ON p."userId"=u.id WHERE u.id=$1 AND ${activeAccount("u")}`, [identity.userId]);
  const member = own.rows[0];
  if (!member || member.messagingStatus !== "enabled") return unavailable;
  if (member.role === "tutor" && member.ageCategory === "adult" && member.tutorVerificationStatus === "verified") {
    return { canStart: false, mode: "reply-only", linkedStudents: [], guardians: [], message: "You can reply to your existing conversations." };
  }
  if (member.role === "student" && member.ageCategory === "adult") return { canStart: true, mode: "adult", linkedStudents: [], guardians: [], message: null };
  const guardian = member.role === "parent_guardian" && member.ageCategory === "adult";
  const minor = member.role === "student" && member.ageCategory === "under_18";
  if (!guardian && !minor) return unavailable;
  const links = await client.query<LinkedMember>(`
    SELECT other.id AS "userId",left(other.name,120) AS name
    FROM messaging_identity own JOIN guardian_student relationship ON ${guardian ? 'relationship."guardianIdentityId"=own.id' : 'relationship."studentIdentityId"=own.id'}
    JOIN messaging_identity linked ON linked.id=${guardian ? 'relationship."studentIdentityId"' : 'relationship."guardianIdentityId"'}
    JOIN "user" other ON other.id=linked."userId" JOIN messaging_profile p ON p."userId"=other.id
    WHERE own."userId"=$1 AND relationship.status='verified' AND relationship."verifiedAt" IS NOT NULL AND relationship."revokedAt" IS NULL
      AND other.role=$2 AND p."ageCategory"=$3 AND p."messagingStatus"='enabled' AND ${activeAccount("other")}
      AND NOT EXISTS(SELECT 1 FROM user_block b WHERE (b."blockerIdentityId"=own.id AND b."blockedIdentityId"=linked.id) OR (b."blockerIdentityId"=linked.id AND b."blockedIdentityId"=own.id))
    ORDER BY other.name,other.id LIMIT 100`, [identity.userId, guardian ? "student" : "parent_guardian", guardian ? "under_18" : "adult"]);
  if (guardian) return { canStart: true, mode: "guardian", linkedStudents: links.rows, guardians: [], message: null };
  return links.rows.length ? { canStart: true, mode: "minor", linkedStudents: [], guardians: links.rows, message: null } : unavailable;
}

const summaryColumns = `c.id,c.subject,c."conversationType",c.status,${utc('c."lastMessageAt"')} AS "lastMessageAt",own."lastReadSequence"::text,own."readAccessGeneration"::text,
  (own."archivedAt" IS NOT NULL) AS archived,
  (SELECT count(*)::text FROM message unread WHERE unread."conversationId"=c.id AND unread.sequence>own."lastReadSequence" AND unread."senderIdentityId"<>viewer.id) AS "unreadCount",
  (SELECT jsonb_agg(jsonb_build_object('userId',u.id,'name',left(coalesce(nullif(trim(u.name),''),'Unavailable member'),120),'role',u.role,'isCurrentUser',coalesce(u.id=$1,false)) ORDER BY p."participantType",u.name,p."identityId")
    FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" LEFT JOIN "user" u ON u.id=i."userId" WHERE p."conversationId"=c.id) AS participants,
  (SELECT jsonb_build_object('body',left(m.body,180),'isOwn',m."senderIdentityId"=viewer.id,'createdAt',${utc('m."createdAt"')},'messageId',m.id,'sequence',m.sequence::text) FROM message m WHERE m."conversationId"=c.id ORDER BY m.sequence DESC LIMIT 1) AS preview`;
const summaryFrom = `FROM messaging_identity viewer JOIN conversation_participant own ON own."identityId"=viewer.id JOIN conversation c ON c.id=own."conversationId"`;
const searchPredicate = `($3='' OR c.subject ILIKE $4 OR EXISTS(SELECT 1 FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" JOIN "user" participant ON participant.id=i."userId" WHERE p."conversationId"=c.id AND participant.name ILIKE $4))`;

async function conversationSummary(client: PoolClient, identity: MessagingActorIdentity, id: string, search: string, includeReceipts = false): Promise<MessagingConversationSummaryResponse> {
  const context = await authorizeConversation(client, identity, id, "read");
  const result = await client.query<SummaryRow & { matchesSearch: boolean; latestSequence: string }>(`SELECT ${summaryColumns},
    ${searchPredicate} AS "matchesSearch",
    COALESCE((SELECT m.sequence::text FROM message m WHERE m."conversationId"=c.id ORDER BY m.sequence DESC LIMIT 1),'0') AS "latestSequence"
    ${summaryFrom} WHERE viewer."userId"=$1 AND c.id=$2 AND ${conversationAccessSql("$1")}`, [identity.userId, id, search, pattern(search)]);
  const row = result.rows[0];
  if (!row) throw new MessagingError("NOT_AUTHORIZED", "NOT_A_PARTICIPANT");
  return Object.freeze({ conversation: Object.freeze({ ...summary(row, includeReceipts), canReply: canSendMessage(context).allowed, lastReadSequence: row.lastReadSequence, readAccessGeneration: row.readAccessGeneration }), matchesSearch: row.matchesSearch, latestSequence: row.latestSequence });
}

const messageColumns = `m.id,m."conversationId",m.sequence::text,m.body,${utc('m."createdAt"')} AS "createdAt",u.id AS "userId",left(coalesce(nullif(trim(u.name),''),'Unavailable member'),120) AS name,u.role,m."clientMessageId"`;
const messageFrom = `FROM message m JOIN messaging_identity sender ON sender.id=m."senderIdentityId" LEFT JOIN "user" u ON u.id=sender."userId"`;

export function createMessagingViews(pool: Pick<Pool, "connect">, options: { receiptProofCodec?: ReceiptProofCodec } = {}) {
  return Object.freeze({
    capabilities: (actor: TrustedMessagingActor) => withMessagingTransaction(pool, actor, capabilities),
    draftAccess(actor: TrustedMessagingActor, conversationIds: readonly string[]): Promise<MessagingDraftAccessResponse> {
      if (!Array.isArray(conversationIds) || conversationIds.length > 20) throw new MessagingError("INVALID_INPUT");
      const ids = [...new Set(conversationIds.map(validateUuid))];
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const result = await client.query<MessagingDraftAccessResponse["items"][number]>(`
          WITH requested AS (SELECT id,position FROM unnest($2::uuid[]) WITH ORDINALITY AS input(id,position)),
          authoritative AS MATERIALIZED (
            SELECT requested.id,requested.position,own."readAccessGeneration",
              COALESCE(${conversationAccessSql("$1")},false) AS allowed
            FROM requested LEFT JOIN messaging_identity viewer ON viewer."userId"=$1
            LEFT JOIN conversation_participant own ON own."identityId"=viewer.id AND own."conversationId"=requested.id
            LEFT JOIN conversation c ON c.id=own."conversationId"
          ) SELECT id::text AS "conversationId",allowed AS "canRead",
            CASE WHEN allowed THEN "readAccessGeneration"::text ELSE NULL END AS "readAccessGeneration"
          FROM authoritative ORDER BY position`, [identity.userId, ids]);
        return { items: result.rows };
      });
    },
    rateLimit(actor: TrustedMessagingActor, action: MessagingRateAction, limit: number): Promise<RateResult> {
      if (!Object.hasOwn(messagingRateLimits, action) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new MessagingError("INVALID_INPUT");
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const result = await client.query<RateResult>(`
          WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
            INSERT INTO messaging_api_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
            ON CONFLICT ("userId",action) DO UPDATE SET
              "windowExpiresAt"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE messaging_api_rate_limit."windowExpiresAt" END,
              "requestCount"=CASE WHEN messaging_api_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(messaging_api_rate_limit."requestCount"+1,$3::int+1) END
            RETURNING "requestCount","windowExpiresAt"
          ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [identity.userId, action, limit]);
        return result.rows[0];
      });
    },
    listConversations(actor: TrustedMessagingActor, input: { search: string; folder: MessagingFolder; limit: number; cursor?: string; direction?: "older" | "newer"; inclusive?: boolean; includeReceipts?: boolean }) {
      const cursor = parseMessagingConversationCursor(input.cursor);
      const direction = input.direction ?? "older";
      if (!["older", "newer"].includes(direction) || direction === "newer" && !cursor) throw new MessagingError("INVALID_INPUT");
      if (input.inclusive !== undefined && typeof input.inclusive !== "boolean" || input.inclusive && !cursor) throw new MessagingError("INVALID_INPUT");
      const newer = direction === "newer";
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const result = await client.query<SummaryRow>(`
          SELECT ${summaryColumns} ${summaryFrom}
          WHERE viewer."userId"=$1 AND ${conversationAccessSql("$1")}
            AND (($2='archived' AND own."archivedAt" IS NOT NULL) OR ($2 IN ('all','unread') AND own."archivedAt" IS NULL))
            AND ($2<>'unread' OR EXISTS(SELECT 1 FROM message unread WHERE unread."conversationId"=c.id AND unread.sequence>own."lastReadSequence" AND unread."senderIdentityId"<>viewer.id))
            AND ${searchPredicate}
            AND ($5::timestamptz IS NULL OR (c."lastMessageAt",c.id)${newer ? ">" : "<"}${input.inclusive ? "=" : ""}($5::timestamptz,$6::uuid))
          ORDER BY c."lastMessageAt" ${newer ? "ASC" : "DESC"},c.id ${newer ? "ASC" : "DESC"} LIMIT $7`, [identity.userId, input.folder, input.search, pattern(input.search), cursor?.lastMessageAt ?? null, cursor?.id ?? null, input.limit + 1]);
        const rows = result.rows.slice(0, input.limit);
        if (newer) rows.reverse();
        const first = rows[0];
        const last = rows.at(-1);
        const more = result.rows.length > input.limit;
        return { items: rows.map((row) => summary(row, input.includeReceipts)), nextCursor: last?.lastMessageAt && (newer ? !!cursor : more) ? encodeMessagingConversationCursor({ lastMessageAt: last.lastMessageAt, id: last.id }) : newer && !last ? input.cursor ?? null : null,
          previousCursor: first?.lastMessageAt && (newer ? more : !!cursor) ? encodeMessagingConversationCursor({ lastMessageAt: first.lastMessageAt, id: first.id }) : !newer && !first ? input.cursor ?? null : null,
          capabilities: await capabilities(client, identity) };
      });
    },
    getConversation: (actor: TrustedMessagingActor, id: string, includeReceipts = false): Promise<MessagingConversation> => withMessagingTransaction(pool, actor, async (client, identity) => (await conversationSummary(client, identity, validateUuid(id), "", includeReceipts)).conversation),
    getConversationSummary: (actor: TrustedMessagingActor, id: string, search: string, includeReceipts = false) => withMessagingTransaction(pool, actor, (client, identity) => conversationSummary(client, identity, validateUuid(id), search, includeReceipts)),
    listMessages(actor: TrustedMessagingActor, id: string, input: { limit: number; beforeSequence?: string; afterSequence?: string; includeReceipts?: boolean }): Promise<MessagingPage<MessagingMessage>> {
      const conversationId = validateUuid(id);
      const before = input.beforeSequence === undefined ? undefined : validateSequence(input.beforeSequence, false);
      const after = input.afterSequence === undefined ? undefined : validateSequence(input.afterSequence);
      if (before !== undefined && after !== undefined) throw new MessagingError("INVALID_INPUT");
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const context = await authorizeConversation(client, identity, conversationId, "read");
        const result = await client.query<MessageRow>(`SELECT ${messageColumns} ${messageFrom}
          WHERE m."conversationId"=$1 AND ($2::bigint IS NULL OR m.sequence<$2::bigint) AND ($3::bigint IS NULL OR m.sequence>$3::bigint)
          ORDER BY m.sequence ${after === undefined ? "DESC" : "ASC"} LIMIT $4`, [conversationId, before ?? null, after ?? null, input.limit + 1]);
        const rows = result.rows.slice(0, input.limit);
        const nextCursor = result.rows.length > input.limit ? rows.at(-1)?.sequence ?? null : null;
        if (after === undefined) rows.reverse();
        const receiptProof = input.includeReceipts && options.receiptProofCodec ? await issueMessageReceiptProof(client, identity, context, rows.map((row) => row.sequence), options.receiptProofCodec) : undefined;
        return { items: rows.map((row) => message(row, identity.userId, input.includeReceipts)), nextCursor, ...(receiptProof ? { receiptProof } : {}) };
      });
    },
    savedMessage(actor: TrustedMessagingActor, conversationId: string, messageId: string): Promise<MessagingMessage> {
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        await authorizeConversation(client, identity, validateUuid(conversationId), "read");
        const result = await client.query<MessageRow>(`SELECT ${messageColumns} ${messageFrom} WHERE m."conversationId"=$1 AND m.id=$2`, [conversationId, validateUuid(messageId)]);
        if (!result.rows[0]) throw new MessagingError("NOT_AUTHORIZED", "NOT_A_PARTICIPANT");
        return message(result.rows[0], identity.userId);
      });
    },
    searchRecipients(actor: TrustedMessagingActor, input: { search: string; limit: number; cursor?: string; studentUserId?: string; guardianUserId?: string }) {
      const cursor = recipientCursor(input.cursor);
      return withMessagingTransaction(pool, actor, async (client, identity) => {
        const settings = await capabilities(client, identity);
        if (!settings.canStart || [...input.search].length < 2) return { items: [], nextCursor: null, capabilities: settings };
        let studentId: string | null = null;
        let guardianId: string | null = null;
        if (settings.mode === "guardian" && input.studentUserId !== undefined) {
          studentId = validateUserId(input.studentUserId); guardianId = identity.userId;
          if (!settings.linkedStudents.some((student) => student.userId === studentId) || (input.guardianUserId !== undefined && input.guardianUserId !== guardianId)) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
        } else if (settings.mode === "minor") {
          if (input.guardianUserId === undefined) return { items: [], nextCursor: null, capabilities: settings };
          studentId = identity.userId; guardianId = validateUserId(input.guardianUserId);
          if (!settings.guardians.some((guardian) => guardian.userId === guardianId) || (input.studentUserId !== undefined && input.studentUserId !== studentId)) throw new MessagingError("NOT_AUTHORIZED", "CONTACT_RESTRICTED");
        } else if (input.studentUserId !== undefined || input.guardianUserId !== undefined) throw new MessagingError("INVALID_INPUT");
        const result = await client.query<MessagingRecipient>(`
          SELECT tutor.id AS "userId",left(tutor.name,120) AS name,'tutor'::text AS role
          FROM "user" tutor JOIN messaging_profile tp ON tp."userId"=tutor.id
          JOIN "user" me ON me.id=$1 JOIN messaging_profile mp ON mp."userId"=me.id
          LEFT JOIN messaging_identity ti ON ti."userId"=tutor.id LEFT JOIN messaging_identity mi ON mi."userId"=me.id
          LEFT JOIN "user" child ON child.id=$4 LEFT JOIN messaging_profile cp ON cp."userId"=child.id LEFT JOIN messaging_identity ci ON ci."userId"=child.id
          LEFT JOIN "user" guardian ON guardian.id=$5 LEFT JOIN messaging_profile gp ON gp."userId"=guardian.id LEFT JOIN messaging_identity gi ON gi."userId"=guardian.id
          WHERE tutor.role='tutor' AND tutor.id<>me.id AND tp."ageCategory"='adult' AND tp."tutorVerificationStatus"='verified' AND tp."messagingStatus"='enabled' AND ${activeAccount("tutor")}
            AND mp."messagingStatus"='enabled' AND ${activeAccount("me")} AND tutor.name ILIKE $2 AND ($3::text IS NULL OR tutor.id>$3)
            AND (($4::text IS NULL AND $5::text IS NULL AND me.role IN ('student','parent_guardian') AND mp."ageCategory"='adult')
              OR (child.role='student' AND cp."ageCategory"='under_18' AND cp."messagingStatus"='enabled' AND ${activeAccount("child")}
                AND guardian.role='parent_guardian' AND gp."ageCategory"='adult' AND gp."messagingStatus"='enabled' AND ${activeAccount("guardian")}
                AND ((me.id=child.id AND me.role='student') OR (me.id=guardian.id AND me.role='parent_guardian'))
                AND EXISTS(SELECT 1 FROM guardian_student relationship WHERE relationship."guardianIdentityId"=gi.id AND relationship."studentIdentityId"=ci.id AND relationship.status='verified' AND relationship."verifiedAt" IS NOT NULL AND relationship."revokedAt" IS NULL)))
            AND NOT EXISTS(SELECT 1 FROM user_block b WHERE b."blockerIdentityId" IN (ti.id,mi.id,ci.id,gi.id) AND b."blockedIdentityId" IN (ti.id,mi.id,ci.id,gi.id))
          ORDER BY tutor.id LIMIT $6`, [identity.userId, pattern(input.search), cursor ?? null, studentId, guardianId, input.limit + 1]);
        const rows = result.rows.slice(0, input.limit);
        return { items: rows.map((row) => ({ userId: row.userId, name: row.name, role: "tutor" as const })),
          nextCursor: result.rows.length > input.limit && rows.length ? encodeCursor({ userId: rows.at(-1)!.userId }) : null, capabilities: settings };
      });
    },
  });
}
