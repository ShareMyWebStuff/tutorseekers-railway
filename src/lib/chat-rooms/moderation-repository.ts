import {cards,type Attachment} from "./attachments/data";
import {delivery} from "./attachments/config";
import {versions} from "./edits";
import {latestRevisionSql} from "../../../shared/server/room-message-visibility-sql";
import {canManageEvidencePin} from "./permissions";
import {changePin,nextPinRevision,pinLimit,pinTarget,PinCapacityError} from "./pins";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  isProtectedRoomReportCategory, roomModerationLimits, roomReportCategories,
  type RoomInvestigatorAuthority, type RoomModerationActionInput, type RoomModerationActionResult, type RoomModerationAuditItem,
  type RoomModerationCandidate, type RoomModerationCaseDetail, type RoomModerationCaseSummary, type RoomModerationEvidence,
  type SafeguardingSummary, type RoomModerationInspectionInput, type RoomModerationQueue, type RoomModerationQueueInput, type RoomModerationReporterDetails,
  type RoomReportAcknowledgement, type RoomReportInput,
} from "../../../shared/chat-room-moderation";
import { roomReadAccessSql } from "../../../shared/server/room-read-access-sql";
import { publishRealtimeEvent } from "../../../shared/server/realtime-event-publisher";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createDirectoryCursorCodec } from "./directory-cursor";
import { StaleModerationCursorError } from "./moderation-pagination";
import type { SafeguardingAlertSummary } from "../../../shared/chat-safeguarding-alerts";
import { safeguardingReminderSettings, safeguardingDeadlineSql, safeguardingLongDeadlineSql, safeguardingOutstandingSql, type SafeguardingReminderConfig } from "./safeguarding-reminders";
import { roomMessageFence, sameRoomMessageFence } from "./message-repository";
import { createRoomMessageTokenCodec } from "./message-token";
import { messageModerationAuthorityRank, moderationCaseAccessSql, roomCaseActions } from "./moderation-policy";
import { invalidModerationInput, validateModerationAction, validateModerationInspection, validateModerationQueue, validateRoomReport } from "./moderation-validation";
import { canAccessRoomDirectory, canCreatePlatformRoom, canReadRoomMessages, resolveRoomModerationAuthority } from "./permissions";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const activeStatuses = ["open", "under_review", "escalated"];
type CaseRow = RoomModerationCaseSummary & { authority: RoomInvestigatorAuthority; removed: boolean; moderationRevision: string; removalAuthority: RoomInvestigatorAuthority | null; protectedRemoval: boolean; duplicateOfCaseId: string | null; decisionAuthority: RoomInvestigatorAuthority | null };
const caseSummaryFields = `c.id,c."roomId",r.name AS "roomName",c."messageId",c.category,c.priority,c.status,c.protected,c."reportCount"::text,
  c."assignedIdentityId" AS "assigneeIdentityId",left(assignee.name,1000) AS "assigneeName",c.revision::text,
  ${utc('c."createdAt"')} AS "createdAt",${utc('c."updatedAt"')} AS "updatedAt",${utc('c."resolvedAt"')} AS "resolvedAt"`;
const caseFields = `${caseSummaryFields},
  CASE WHEN me.role='admin' THEN 'platform_admin' WHEN r."ownerIdentityId"=viewer.id THEN 'room_owner' ELSE 'room_moderator' END AS authority,
  COALESCE(state.removed,false) AS removed,COALESCE(state.revision,0)::text AS "moderationRevision",state."removalAuthority",COALESCE(state."protectedRemoval",false) AS "protectedRemoval",c."duplicateOfCaseId",c."decisionAuthority"`;
const caseAuthorityJoins = `FROM chat_room_moderation_case c JOIN chat_room_message message ON message.id=c."messageId"
  JOIN chat_room r ON r.id=c."roomId" JOIN messaging_identity viewer ON viewer.id=$1
  JOIN "user" me ON me.id=viewer."userId" LEFT JOIN messaging_profile mp ON mp."userId"=me.id
  LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=viewer.id
  LEFT JOIN chat_room_member author_member ON author_member."roomId"=r.id AND author_member."identityId"=message."senderIdentityId"
  LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id`;
const caseJoins = `${caseAuthorityJoins}
  LEFT JOIN messaging_identity ai ON ai.id=c."assignedIdentityId" LEFT JOIN "user" assignee ON assignee.id=ai."userId"
  LEFT JOIN chat_room_message_moderation state ON state."messageId"=message.id`;
function summary(row: RoomModerationCaseSummary): RoomModerationCaseSummary {
  return { id: row.id, roomId: row.roomId, roomName: row.roomName, messageId: row.messageId, category: row.category, priority: row.priority,
    status: row.status, protected: row.protected, reportCount: row.reportCount, assigneeIdentityId: row.assigneeIdentityId, assigneeName: row.assigneeName,
    revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt, resolvedAt: row.resolvedAt };
}
export class ModerationRateLimitError extends ChatRoomError {
  constructor(readonly retryAfter: number) { super("UNAVAILABLE"); }
}
export type RoomModerationRepositoryOptions = Readonly<{
  secret?: string; enabled?: boolean; ordinaryTenMinuteLimit?: number; ordinaryHourlyLimit?: number;
  safeguardingTenMinuteLimit?: number; safeguardingHourlyLimit?: number;
  reminderConfig?: () => SafeguardingReminderConfig;
}>;

export function createRoomModerationRepository(pool: Pick<Pool, "connect">, options: RoomModerationRepositoryOptions = {}) {
  validateRoomFields(options, ["secret", "enabled", "ordinaryTenMinuteLimit", "ordinaryHourlyLimit", "safeguardingTenMinuteLimit", "safeguardingHourlyLimit", "reminderConfig"]);
  if (options.enabled !== undefined && typeof options.enabled !== "boolean") invalidModerationInput();
  if (options.reminderConfig !== undefined && typeof options.reminderConfig !== "function") invalidModerationInput();
  const enabled = options.enabled ?? process.env.CHAT_ROOM_MODERATION_ENABLED === "true";
  const setting = (value: unknown, env: string, fallback: number) => {
    const result = value ?? (process.env[env] === undefined ? fallback : Number(process.env[env]));
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 1 || result > 10_000) invalidModerationInput();
    return result as number;
  };
  const limits = {
    ordinary: [setting(options.ordinaryTenMinuteLimit, "CHAT_REPORT_ORDINARY_TEN_MINUTE_LIMIT", 5), setting(options.ordinaryHourlyLimit, "CHAT_REPORT_ORDINARY_HOURLY_LIMIT", 20)],
    safeguarding: [setting(options.safeguardingTenMinuteLimit, "CHAT_REPORT_SAFEGUARDING_TEN_MINUTE_LIMIT", 10), setting(options.safeguardingHourlyLimit, "CHAT_REPORT_SAFEGUARDING_HOURLY_LIMIT", 40)],
  };
  const assertEnabled = () => { if (!enabled) throw new ChatRoomError("UNAVAILABLE"); };
  const secret = () => options.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const cursorScope = (actor: TrustedMessagingActor, suffix: unknown) => fingerprint(["chat-moderation-v1", getMessagingActorIdentity(actor), suffix]);
  const load = async (tx: ChatRoomTransaction, caseId: string): Promise<CaseRow> => {
    const row = (await tx.client.query<CaseRow>(`SELECT ${caseFields} ${caseJoins} WHERE c.id=$2 AND ${moderationCaseAccessSql}`, [tx.actor.identityId, caseId])).rows[0];
    if (!row) unavailable(); return row;
  };
  const readActions = async (tx: ChatRoomTransaction, caseId: string, inspected: boolean, page?: { actor: TrustedMessagingActor; revision: string; cursor?: string }): Promise<{ items: readonly RoomModerationAuditItem[]; nextCursor: string | null }> => {
    const codec = page ? createDirectoryCursorCodec(secret()) : null, scope = page ? cursorScope(page.actor, ["actions", caseId, page.revision]) : "";
    const cursor = page?.cursor ? codec!.decode(scope, "my-rooms", page.cursor) : null;
    if (cursor && cursor.revision !== createHash("md5").update(cursor.id).digest("hex")) invalidModerationInput();
    const rows = (await tx.client.query<RoomModerationAuditItem & { cursorRevision: string }>(`SELECT action.id,action.kind,
    CASE WHEN action.kind='report_submitted' THEN NULL ELSE left(actor.name,1000) END AS "actorName",CASE WHEN action.kind='report_submitted' THEN 'room_member' ELSE action.authority END AS authority,
    CASE WHEN $2::boolean AND action.kind<>'report_submitted' THEN action."protectedText" ELSE NULL END AS reason,${utc('action."createdAt"')} AS "createdAt",md5(action.id::text) AS "cursorRevision"
    FROM chat_room_moderation_action action LEFT JOIN messaging_identity identity ON identity.id=action."actorIdentityId" LEFT JOIN "user" actor ON actor.id=identity."userId"
    WHERE action."caseId"=$1 AND ($4::uuid IS NULL OR (action."createdAt",action.id)<(SELECT "createdAt",id FROM chat_room_moderation_action WHERE id=$4 AND "caseId"=$1))
    ORDER BY action."createdAt" DESC,action.id DESC LIMIT $3`, [caseId, inspected, roomModerationLimits.notes + (page ? 1 : 0), cursor?.id ?? null])).rows;
    const items = rows.slice(0, roomModerationLimits.notes), last = items.at(-1);
    return { items: items.map(item => ({ id: item.id, kind: item.kind, actorName: item.actorName, authority: item.authority, reason: item.reason, createdAt: item.createdAt })),
      nextCursor: page && rows.length > roomModerationLimits.notes && last ? codec!.encode(scope, "my-rooms", { id: last.id, revision: last.cursorRevision }) : null };
  };
  const detail = async (tx: ChatRoomTransaction, row: CaseRow): Promise<RoomModerationCaseDetail> => ({ case: summary(row), removed: row.removed, moderationRevision: row.moderationRevision,
    actions: (await readActions(tx, row.id, false)).items, capabilities: { inspect: true, reporterDetails: row.authority === "platform_admin", actions: roomCaseActions(row) } });
  const caseTransaction = async <Result>(actor: TrustedMessagingActor, rawId: string, write: boolean, operation: (tx: ChatRoomTransaction, row: CaseRow) => Promise<Result>, targetIdentityId?: string) => {
    assertEnabled(); const caseId = validateRoomUuid(rawId), connection = await pool.connect();
    let reference: { roomId: string; authorUserId: string | null } | undefined, targetUser: string | null = null;
    try {
      reference = (await connection.query<{ roomId: string; authorUserId: string | null }>(`SELECT c."roomId",author_identity."userId" AS "authorUserId"
        FROM chat_room_moderation_case c JOIN chat_room_message message ON message.id=c."messageId"
        JOIN messaging_identity author_identity ON author_identity.id=message."senderIdentityId" WHERE c.id=$1`, [caseId])).rows[0];
      if (targetIdentityId) targetUser = (await connection.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1', [targetIdentityId])).rows[0]?.userId ?? null;
    } finally { connection.release(); }
    if (!reference) unavailable();
    // Pin the original author's current account role before checking case
    // authority. The existing sorted lock order also handles assignment targets;
    // retired identities add no account and keep their captured historical floor.
    const targetUserIds = [reference.authorUserId, targetUser].filter((userId): userId is string => userId !== null);
    return withChatRoomTransaction(pool, actor, { roomId: reference.roomId, write, targetUserIds }, async tx => operation(tx, await load(tx, caseId)));
  };
  const audit = async (tx: ChatRoomTransaction, row: Pick<CaseRow, "id" | "roomId" | "messageId" | "status">, input: {
    kind: string; authority: "room_member" | RoomInvestigatorAuthority; reasonCode: string; text?: string; reportId?: string;
    resultingStatus?: string; clientActionId?: string; requestFingerprint?: string;
  }) => (await tx.client.query<{ id: string }>(`INSERT INTO chat_room_moderation_action
    ("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"previousStatus","resultingStatus","reasonCode","protectedText","clientActionId","requestFingerprint","correlationId")
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
  [row.id, row.roomId, row.messageId, input.reportId ?? null, tx.actor.identityId, input.authority, input.kind, row.status, input.resultingStatus ?? row.status,
    input.reasonCode, input.text ?? null, input.clientActionId ?? null, input.requestFingerprint ?? null, randomUUID()])).rows[0].id;
  const consumeReportBudget = async (tx: ChatRoomTransaction, safeguarding: boolean) => {
    const lane = safeguarding ? "safeguarding" : "ordinary";
    for (const [index, period] of ["short", "hour"].entries()) {
      const maximum = limits[lane][index], seconds = index === 0 ? 600 : 3_600;
      const row = (await tx.client.query<{ count: number; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), budget AS (
        INSERT INTO chat_room_moderation_rate_limit("userId",lane,period,"windowExpiresAt","requestCount") SELECT $1,$2,$3,now+$4::int*interval '1 second',1 FROM moment
        ON CONFLICT("userId",lane,period) DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_moderation_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+$4::int*interval '1 second' ELSE chat_room_moderation_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_moderation_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_moderation_rate_limit."requestCount"+1,$5::int+1) END
        RETURNING "requestCount","windowExpiresAt") SELECT "requestCount" AS count,GREATEST(1,ceil(extract(epoch FROM("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM budget`,
      [tx.actor.userId, lane, period, seconds, maximum])).rows[0];
      if (row.count > maximum) throw new ModerationRateLimitError(row.retryAfter);
    }
  };
  const candidates = async (tx: ChatRoomTransaction, row: CaseRow, identityId?: string): Promise<readonly RoomModerationCandidate[]> => (await tx.client.query<RoomModerationCandidate>(`SELECT viewer.id AS "identityId",left(me.name,1000) AS name,
    CASE WHEN me.role='admin' THEN 'platform_admin' WHEN r."ownerIdentityId"=viewer.id THEN 'room_owner' ELSE 'room_moderator' END AS authority
    ${caseJoins.replace('viewer.id=$1', 'viewer."userId" IS NOT NULL')}
    WHERE c.id=$1 AND ${moderationCaseAccessSql} AND ($2::boolean OR me.role<>'admin') AND ($4::uuid IS NULL OR viewer.id=$4) ORDER BY me.name,viewer.id LIMIT $3`, [row.id, row.authority === "platform_admin", identityId ? 1 : roomModerationLimits.candidates, identityId ?? null])).rows;

  return Object.freeze({
    async safeguardingSummary(actor: TrustedMessagingActor, roomId?: string): Promise<SafeguardingAlertSummary> {
      assertEnabled(); if (roomId !== undefined) validateRoomUuid(roomId);
      return withChatRoomTransaction(pool, actor, roomId ? { roomId } : {}, async tx => {
        if (!canCreatePlatformRoom(tx.actor).allowed) throw new ChatRoomError("NOT_AUTHORIZED", "ADMINISTRATION_REQUIRED");
        const { config, status } = safeguardingReminderSettings(options.reminderConfig);
        const rows = await tx.client.query<SafeguardingAlertSummary>(`WITH permitted AS MATERIALIZED (
          SELECT c.id,c.revision,c.status,c.priority,c."assignedIdentityId",c."createdAt" ${caseAuthorityJoins}
          WHERE c.protected AND ($2::uuid IS NULL OR c."roomId"=$2) AND ${moderationCaseAccessSql}
        ), deadlines AS MATERIALIZED (SELECT *,${safeguardingDeadlineSql} AS "unassignedAt",${safeguardingLongDeadlineSql} AS "longAt"
          FROM permitted WHERE ${safeguardingOutstandingSql}), moment AS MATERIALIZED (SELECT statement_timestamp() AS now)
        SELECT count(*)::text AS outstanding,count(*) FILTER(WHERE priority='urgent')::text AS urgent,
          count(*) FILTER(WHERE "assignedIdentityId" IS NULL)::text AS unassigned,
          count(*) FILTER(WHERE priority='urgent' AND "unassignedAt"<=moment.now)::text AS "urgentUnassigned",
          count(*) FILTER(WHERE priority='high' AND "unassignedAt"<=moment.now)::text AS "highUnassigned",
          count(*) FILTER(WHERE "longAt"<=moment.now)::text AS "longRunning",
          count(*) FILTER(WHERE "unassignedAt"<=moment.now OR "longAt"<=moment.now)::text AS attention,
          $7::text AS "reminderStatus",${utc('min(LEAST(CASE WHEN "unassignedAt">moment.now THEN "unassignedAt" END,CASE WHEN "longAt">moment.now THEN "longAt" END))')} AS "nextReminderAt",
          ${utc('(SELECT now FROM moment)')} AS "asOf",
          (SELECT md5(COALESCE(string_agg(id::text||':'||revision::text,',' ORDER BY id),'')) FROM permitted) AS change
          FROM deadlines CROSS JOIN moment`, [tx.actor.identityId, roomId ?? null, config.enabled, config.enabled ? config.urgentMinutes : null,
          config.enabled ? config.highMinutes : null, config.enabled ? config.outstandingMinutes : null, status]);
        return rows.rows[0];
      });
    },
    async rateLimit(actor: TrustedMessagingActor, write = false) {
      assertEnabled();
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        const action = write ? "moderation-write" : "moderation-read", maximum = write ? 120 : 600;
        const row = (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED(SELECT clock_timestamp() AS now), budget AS (
          INSERT INTO chat_room_message_rate_limit("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
          ON CONFLICT("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_message_rate_limit."windowExpiresAt" END,
            "requestCount"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_message_rate_limit."requestCount"+1,$3::int+1) END
          RETURNING "requestCount","windowExpiresAt") SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM budget`, [tx.actor.userId, action, maximum])).rows[0];
        return row;
      });
    },
    async report(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; messageId: string; context: string; report: RoomReportInput }>): Promise<RoomReportAcknowledgement> {
      assertEnabled(); validateRoomFields(input, ["roomId", "messageId", "context", "report"]);
      const roomId = validateRoomUuid(input.roomId), messageId = validateRoomUuid(input.messageId), report = validateRoomReport(input.report);
      const requestFingerprint = fingerprint([roomId, messageId, report.category, report.information,...(report.messageRevision?[report.messageRevision]:[])]);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        if (!canReadRoomMessages(tx.context).allowed) unavailable();
        const original = createRoomMessageTokenCodec(secret()).decode(actor, roomId, "context", input.context), current = roomMessageFence(tx);
        if (!sameRoomMessageFence(original, current) || original.generation !== current.generation) conflict();
        const message = (await tx.client.query<{ id: string;current:number }>(`SELECT message.id,COALESCE(edited.revision,0) AS current FROM chat_room_message message ${latestRevisionSql()} LEFT JOIN chat_room_message_moderation state ON state."messageId"=message.id
          WHERE message.id=$1 AND message."roomId"=$2 AND message."senderIdentityId"<>$3 AND message."messageSequence">=$4::bigint
            AND COALESCE(state.removed,false)=false AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$3::uuid')}`, [messageId, roomId, tx.actor.identityId, tx.context.membership!.historyStartSequence])).rows[0];
        if (!message) unavailable();
        const existing = (await tx.client.query<{ id: string; createdAt: string; requestFingerprint: string }>(`SELECT id,${utc('"createdAt"')} AS "createdAt","requestFingerprint" FROM chat_room_message_report WHERE "reporterIdentityId"=$1 AND "clientReportId"=$2`, [tx.actor.identityId, report.clientReportId])).rows[0];
        if (existing) { if (existing.requestFingerprint !== requestFingerprint) conflict(); return { id: existing.id, createdAt: existing.createdAt, idempotent: true }; }
        if(message.current!==(report.messageRevision??0))conflict();
        const active = (await tx.client.query<{ id: string; createdAt: string; requestFingerprint: string; category: RoomReportInput["category"] }>(`SELECT id,${utc('"createdAt"')} AS "createdAt","requestFingerprint",category FROM chat_room_message_report WHERE "messageId"=$1 AND "reporterIdentityId"=$2 AND active`, [messageId, tx.actor.identityId])).rows[0];
        const safeguarding = isProtectedRoomReportCategory(report.category);
        if (active) {
          if (active.requestFingerprint === requestFingerprint) return { id: active.id, createdAt: active.createdAt, idempotent: true };
          if (!safeguarding || isProtectedRoomReportCategory(active.category)) conflict();
        }
        await consumeReportBudget(tx, safeguarding);
        if (active) await tx.client.query('UPDATE chat_room_message_report SET active=false WHERE id=$1', [active.id]);
        const caseRow = (await tx.client.query<{ id: string; status: CaseRow["status"]; protected: boolean }>(`INSERT INTO chat_room_moderation_case("messageId","roomId",category,protected,priority,status)
          VALUES($1,$2,$3,$4,CASE WHEN $4 THEN 'high' ELSE 'normal' END,CASE WHEN $4 THEN 'escalated' ELSE 'open' END)
          ON CONFLICT("messageId") DO UPDATE SET "messageId"=chat_room_moderation_case."messageId" RETURNING id,status,protected`, [messageId, roomId, report.category, safeguarding])).rows[0];
        const receipt = (await tx.client.query<{ id: string; createdAt: string }>(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint","messageRevision") VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,${utc('"createdAt"')} AS "createdAt"`,
        [caseRow.id, messageId, tx.actor.identityId, report.category, report.information, report.clientReportId, requestFingerprint,report.messageRevision??0])).rows[0];
        const resultingStatus = caseRow.protected || safeguarding ? "escalated" : activeStatuses.includes(caseRow.status) ? caseRow.status : "open";
        await tx.client.query(`UPDATE chat_room_moderation_case SET "reportCount"="reportCount"+1,protected=protected OR $2,
          category=CASE WHEN $2 AND category<>ALL($5::text[]) THEN $4 ELSE category END,
          priority=CASE WHEN protected OR $2 THEN CASE WHEN priority='urgent' THEN 'urgent' ELSE 'high' END ELSE priority END,
          status=$3,"duplicateOfCaseId"=NULL,"assignedIdentityId"=CASE WHEN $2 AND NOT protected THEN NULL ELSE "assignedIdentityId" END WHERE id=$1`, [caseRow.id, safeguarding, resultingStatus, report.category, roomReportCategories.filter(isProtectedRoomReportCategory)]);
        const authority = tx.context.room!.ownerIdentityId === tx.actor.identityId ? "room_owner" : tx.context.membership!.membershipRole === "moderator" ? "room_moderator" : "room_member";
        await audit(tx, { id: caseRow.id, roomId, messageId, status: caseRow.status }, { kind: "report_submitted", authority, reasonCode: "report", reportId: receipt.id, resultingStatus });
        if (!activeStatuses.includes(caseRow.status)) await audit(tx, { id: caseRow.id, roomId, messageId, status: caseRow.status }, { kind: "reopened", authority, reasonCode: "reopen", resultingStatus });
        // Reporting creates a conflict of interest even for an investigator
        // who already has this case open on another device. Commit one own
        // cache withdrawal without disclosing a case or ongoing case activity.
        await publishRealtimeEvent(tx.client, { type: "chat.moderation.investigator_withdrawn", userId: tx.actor.userId! });
        return { ...receipt, idempotent: false };
      });
    },
    async queue(actor: TrustedMessagingActor, raw: RoomModerationQueueInput = {}): Promise<RoomModerationQueue> {
      assertEnabled(); const input = validateModerationQueue(raw), { cursor: token, ...filters } = input;
      return withChatRoomTransaction(pool, actor, input.roomId ? { roomId: input.roomId } : {}, async tx => {
        if (input.view === "safeguarding" && !canCreatePlatformRoom(tx.actor).allowed) throw new ChatRoomError("NOT_AUTHORIZED", "ADMINISTRATION_REQUIRED");
        const { config: reminderConfig } = safeguardingReminderSettings(options.reminderConfig);
        if (input.reminder && !reminderConfig.enabled) invalidModerationInput();
        if (tx.actor.role !== "admin") {
          const eligibility = canAccessRoomDirectory(tx.actor); if (!eligibility.allowed) throw new ChatRoomError("NOT_AUTHORIZED", eligibility.reason);
          if (input.roomId) { const authority = resolveRoomModerationAuthority(tx.context); if (!authority.allowed || authority.authority === "room_member") unavailable(); }
          else {
            const scope = (await tx.client.query<{ allowed: boolean }>(`SELECT EXISTS(SELECT 1 FROM messaging_identity viewer JOIN "user" me ON me.id=viewer."userId"
              JOIN messaging_profile mp ON mp."userId"=me.id JOIN chat_room_member mine ON mine."identityId"=viewer.id JOIN chat_room r ON r.id=mine."roomId"
              LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId" LEFT JOIN messaging_profile op ON op."userId"=owner.id
              WHERE viewer.id=$1 AND r.status='active' AND (r."ownerIdentityId"=viewer.id OR mine."membershipRole"='moderator') AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}) AS allowed`, [tx.actor.identityId])).rows[0];
            if (!scope.allowed) throw new ChatRoomError("NOT_AUTHORIZED", "MODERATION_REQUIRED");
          }
        }
        const scope = cursorScope(actor, "queue"), criteria = JSON.stringify(filters), codec = createDirectoryCursorCodec(secret());
        const cursor = token ? codec.decode(scope, "my-rooms", token, criteria) : null;
        const safeguarding = input.view === "safeguarding", prioritySort = input.sort === "priority";
        const direction = input.sort === "oldest" || prioritySort ? "ASC" : "DESC", comparison = direction === "ASC" ? ">" : "<";
        const statuses = input.status === "outstanding" ? activeStatuses : input.status === "resolved" ? ["resolved_removed", "resolved_no_action"] : input.status && input.status !== "all" ? [input.status] : null;
        const order = prioritySort ? '\"priorityRank\" ASC,' : "";
        const tuple = prioritySort ? '\"priorityRank\",\"createdAt\",id' : '\"createdAt\",id';
        // Counts and cursor validation need only authorised native keys. Format
        // timestamps and hydrate assignee metadata after the bounded page, in
        // this same statement/snapshot; detail/evidence joins stay independent.
        const rows = (await tx.client.query<{ item: (RoomModerationCaseSummary & { cursorRevision: string }) | null; total: string; outstanding: string; safeguarding: SafeguardingSummary; anchorRevision: string | null }>(`WITH permitted AS MATERIALIZED (
          SELECT c.id,c."roomId",c.status,c.category,c.priority,c."createdAt",c.revision,c.protected,c."assignedIdentityId",
            CASE c.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END AS "priorityRank" ${caseAuthorityJoins}
            WHERE ($2::uuid IS NULL OR c."roomId"=$2) AND (NOT $9::boolean OR c.protected) AND ${moderationCaseAccessSql}
        ), safeguarding_totals AS MATERIALIZED (
          SELECT count(*)::text AS outstanding,count(*) FILTER(WHERE "assignedIdentityId" IS NULL)::text AS unassigned,
            count(*) FILTER(WHERE priority='urgent')::text AS urgent,count(*) FILTER(WHERE status='under_review')::text AS "underReview",
            ${utc('min("createdAt")')} AS "oldestCreatedAt",${utc('statement_timestamp()')} AS "asOf"
          FROM permitted WHERE protected AND status IN ('open','under_review','escalated')
        ), selected AS MATERIALIZED (SELECT * FROM permitted WHERE ($3::text[] IS NULL OR status=ANY($3))
          AND ($10::text IS NULL OR ($11::boolean AND ${safeguardingOutstandingSql} AND CASE $10
            WHEN 'urgent_unassigned' THEN priority='urgent' AND "assignedIdentityId" IS NULL AND "createdAt"<=statement_timestamp()-$12::integer*interval '1 minute'
            WHEN 'high_unassigned' THEN priority='high' AND "assignedIdentityId" IS NULL AND "createdAt"<=statement_timestamp()-$13::integer*interval '1 minute'
            WHEN 'long_running' THEN "createdAt"<=statement_timestamp()-$14::integer*interval '1 minute'
            WHEN 'attention' THEN "createdAt"<=statement_timestamp()-$14::integer*interval '1 minute' OR "assignedIdentityId" IS NULL AND
              (priority='urgent' AND "createdAt"<=statement_timestamp()-$12::integer*interval '1 minute' OR priority='high' AND "createdAt"<=statement_timestamp()-$13::integer*interval '1 minute') END))
          AND ($8::text IS NULL OR $8='all' OR $8='unassigned' AND "assignedIdentityId" IS NULL OR $8='assigned' AND "assignedIdentityId" IS NOT NULL OR $8='mine' AND "assignedIdentityId"=$1)
          AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM chat_room_message_report category_report WHERE category_report."caseId"=permitted.id AND category_report.category=$4))
          AND ($5::text IS NULL OR priority=$5)), page AS (
          SELECT * FROM selected WHERE ($6::uuid IS NULL OR (${tuple})${comparison}(SELECT ${tuple} FROM selected WHERE id=$6))
          ORDER BY ${order}"createdAt" ${direction},id ${direction} LIMIT $7
        ), projected AS (
          SELECT ${caseSummaryFields},page."priorityRank",md5(c.id::text||':'||c.revision::text) AS "cursorRevision" FROM page
          JOIN chat_room_moderation_case c ON c.id=page.id JOIN chat_room r ON r.id=c."roomId"
          LEFT JOIN messaging_identity ai ON ai.id=c."assignedIdentityId" LEFT JOIN "user" assignee ON assignee.id=ai."userId"
        ) SELECT (SELECT count(*)::text FROM selected) AS total,(SELECT count(*)::text FROM permitted WHERE status IN ('open','under_review','escalated')) AS outstanding,
          (SELECT md5(id::text||':'||revision::text) FROM selected WHERE id=$6) AS "anchorRevision",(SELECT row_to_json(safeguarding_totals) FROM safeguarding_totals) AS safeguarding,row_to_json(projected) AS item FROM (SELECT 1) base LEFT JOIN projected ON true ORDER BY ${prioritySort ? 'projected."priorityRank" ASC,' : ""}projected."createdAt" ${direction},projected.id ${direction}`,
        [tx.actor.identityId, input.roomId ?? null, statuses, input.category ?? null, input.priority ?? null, cursor?.id ?? null, roomModerationLimits.page + 1, input.assignment ?? null, safeguarding,
          input.reminder ?? null, reminderConfig.enabled, reminderConfig.enabled ? reminderConfig.urgentMinutes : null, reminderConfig.enabled ? reminderConfig.highMinutes : null, reminderConfig.enabled ? reminderConfig.outstandingMinutes : null])).rows;
        if (cursor && rows[0]?.anchorRevision !== cursor.revision) throw new StaleModerationCursorError();
        const items = rows.flatMap(row => row.item ? [row.item] : []), page = items.slice(0, roomModerationLimits.page), last = page.at(-1);
        return { items: page.map(summary), total: rows[0]?.total ?? "0", outstanding: rows[0]?.outstanding ?? "0", ...(safeguarding ? { safeguarding: rows[0].safeguarding } : {}), nextCursor: items.length > roomModerationLimits.page && last ? codec.encode(scope, "my-rooms", { id: last.id, revision: last.cursorRevision }, criteria) : null };
      });
    },
    getCase(actor: TrustedMessagingActor, input: Readonly<{ caseId: string; roomId?: string }>): Promise<RoomModerationCaseDetail> {
      validateRoomFields(input, ["caseId", "roomId"]);
      return caseTransaction(actor, input.caseId, false, async (tx, row) => { if (input.roomId !== undefined && validateRoomUuid(input.roomId) !== row.roomId) unavailable(); return detail(tx, row); });
    },
    attachmentEvidence(actor:TrustedMessagingActor,input:{roomId:string;caseId:string;revision:string;id:string;reason:string},charge:boolean){
      const request=validateModerationInspection({revision:input.revision,reason:input.reason});
      return caseTransaction(actor,input.caseId,true,async(tx,row)=>{
        if(!delivery()||row.authority!=="platform_admin"||row.roomId!==input.roomId||row.revision!==request.revision)unavailable();
        const file=(await tx.client.query<Attachment>(`SELECT id,kind,name,artifacts FROM chat_room_attachment
          WHERE id=$1 AND "messageId"=$2 AND "roomId"=$3 AND status='attached'`,[input.id,row.messageId,row.roomId])).rows[0];
        if(!file)return unavailable();
        if(charge)await audit(tx,row,{kind:"evidence_inspected",authority:row.authority,reasonCode:"inspection",text:request.reason});
        return file;
      });
    },
    inspect(actor: TrustedMessagingActor, input: RoomModerationInspectionInput & Readonly<{ caseId: string }>): Promise<RoomModerationEvidence> {
      const { caseId, ...raw } = input; const request = validateModerationInspection(raw);
      return caseTransaction(actor, caseId, true, async (tx, row) => {
        if (request.revision !== row.revision) conflict();
        await audit(tx, row, { kind: "evidence_inspected", authority: row.authority, reasonCode: "inspection", text: request.reason });
        const message = (await tx.client.query<RoomModerationEvidence["message"]>(`SELECT message.id,CASE WHEN $3 THEN message.body ELSE COALESCE(edited.body,message.body) END AS body,${utc('message."createdAt"')} AS "createdAt",left(author.name,1000) AS "authorLabel",$2::boolean AS removed
          FROM chat_room_message message ${latestRevisionSql()} LEFT JOIN messaging_identity author_identity ON author_identity.id=message."senderIdentityId" LEFT JOIN "user" author ON author.id=author_identity."userId" WHERE message.id=$1`, [row.messageId, row.removed,row.authority==="platform_admin"])).rows[0];
        const history=row.authority==="platform_admin"?await versions(tx,row.messageId,true):undefined;
        if (!message) unavailable();
        const page = await readActions(tx, row.id, true, { actor, revision: row.revision, cursor: request.cursor });
        // Only the already inspected, unprotected case message can be pinned.
        // Never expose a room list or issue a participant context to an admin.
        const target=pinLimit() && !row.protected && !row.removed && row.authority==="platform_admin" &&
          canManageEvidencePin(tx.context) ? await pinTarget(tx,row.messageId,"1") : undefined;
        const pin=target ? {pinned:target.active,revision:createRoomMessageTokenCodec(secret()).encode(actor,
          row.roomId+"/"+row.id,"pins",{generation:row.revision,history:"1",revision:row.moderationRevision,position:await nextPinRevision(tx)})}:undefined;
        const attachments=row.authority==="platform_admin"?(await cards(tx,[row.messageId],true)).get(row.messageId):undefined;
        return { ...(attachments?{attachments}:{}),...(history && history.length>1?{versions:history}:{}),...(pin?{pin}:{}),caseId: row.id, revision: row.revision, message, actions: page.items, nextCursor: page.nextCursor };
      });
    },
    setEvidencePin(actor:TrustedMessagingActor,input:{caseId:string;revision:string;pinned:boolean}){
      validateRoomFields(input,["caseId","revision","pinned"]);
      if(typeof input.pinned!=="boolean" || typeof input.revision!=="string")throw new ChatRoomError("INVALID_INPUT");
      return caseTransaction(actor,input.caseId,true,async(tx,row)=>{
        if(!pinLimit() || row.protected || row.removed || row.authority!=="platform_admin" || !canManageEvidencePin(tx.context))unavailable();
        const token=createRoomMessageTokenCodec(secret()).decode(actor,row.roomId+"/"+row.id,"pins",input.revision);
        if(token.generation!==row.revision || token.revision!==row.moderationRevision)conflict();
        try{
          await changePin(tx,row.messageId,input.pinned,token.position!,"evidence");
          return {maximum:null};
        }catch(error){
          if(error instanceof PinCapacityError)return {maximum:error.maximum};
          throw error;
        }
      });
    },
    reporterDetails(actor: TrustedMessagingActor, input: RoomModerationInspectionInput & Readonly<{ caseId: string }>): Promise<RoomModerationReporterDetails> {
      const { caseId, ...raw } = input; const request = validateModerationInspection(raw);
      return caseTransaction(actor, caseId, true, async (tx, row) => {
        if (row.authority !== "platform_admin") unavailable(); if (request.revision !== row.revision) conflict();
        await audit(tx, row, { kind: "reporter_details_accessed", authority: row.authority, reasonCode: "reporter_access", text: request.reason });
        const codec = createDirectoryCursorCodec(secret()), scope = cursorScope(actor, ["reporters", row.id, row.revision]);
        const cursor = request.cursor ? codec.decode(scope, "my-rooms", request.cursor) : null;
        const rows = (await tx.client.query<RoomModerationReporterDetails["reports"][number] & { cursorRevision: string }>(`SELECT report.id,report."messageRevision",report.category,report.information,report."reporterIdentityId",left(account.name,1000) AS "reporterLabel",${utc('report."createdAt"')} AS "createdAt",md5(report.id::text) AS "cursorRevision"
          FROM chat_room_message_report report LEFT JOIN messaging_identity identity ON identity.id=report."reporterIdentityId" LEFT JOIN "user" account ON account.id=identity."userId"
          WHERE report."caseId"=$1 AND ($2::uuid IS NULL OR (report."createdAt",report.id)>(SELECT "createdAt",id FROM chat_room_message_report WHERE id=$2 AND "caseId"=$1))
          ORDER BY report."createdAt",report.id LIMIT $3`, [row.id, cursor?.id ?? null, roomModerationLimits.reporters + 1])).rows;
        if (cursor && cursor.revision !== createHash("md5").update(cursor.id).digest("hex")) invalidModerationInput();
        const page = rows.slice(0, roomModerationLimits.reporters), last = page.at(-1);
        return { caseId: row.id, revision: row.revision, reports: page.map(report => ({ ...(report.messageRevision?{messageRevision:report.messageRevision}:{}),id: report.id, category: report.category, information: report.information, reporterIdentityId: report.reporterIdentityId, reporterLabel: report.reporterLabel, createdAt: report.createdAt })), nextCursor: rows.length > roomModerationLimits.reporters && last ? codec.encode(scope, "my-rooms", { id: last.id, revision: last.cursorRevision }) : null };
      });
    },
    candidates(actor: TrustedMessagingActor, input: Readonly<{ caseId: string }>): Promise<readonly RoomModerationCandidate[]> {
      validateRoomFields(input, ["caseId"]); return caseTransaction(actor, input.caseId, false, candidates);
    },
    async act(actor: TrustedMessagingActor, input: Readonly<{ caseId: string; input: RoomModerationActionInput }>): Promise<RoomModerationActionResult> {
      validateRoomFields(input, ["caseId", "input"]); const request = validateModerationAction(input.input), requestFingerprint = fingerprint([input.caseId, request]);
      return caseTransaction(actor, input.caseId, true, async (tx, row) => {
        const existing = (await tx.client.query<{ caseId: string; requestFingerprint: string }>('SELECT "caseId","requestFingerprint" FROM chat_room_moderation_action WHERE "actorIdentityId"=$1 AND "clientActionId"=$2', [tx.actor.identityId, request.clientActionId])).rows[0];
        if (existing) { if (existing.caseId !== row.id || existing.requestFingerprint !== requestFingerprint) conflict(); return { detail: await detail(tx, row), withdrawn: false }; }
        if (request.revision !== row.revision) conflict();
        if (!roomCaseActions(row).includes(request.action)) conflict();
        let status = row.status, protectedCase = row.protected, assigned = row.assigneeIdentityId, duplicate: string | null = row.duplicateOfCaseId;
        const mapping = { assign: ["report_assigned", "assignment"], start_review: ["review_started", "review"], note: ["note_added", "note"], escalate: ["escalated", "escalation"], remove: ["message_removed", "removal"], restore: ["message_restored", "restoration"], resolve_no_action: ["resolved_no_action", "no_action"], close_duplicate: ["duplicate_closed", "duplicate"], reopen: ["reopened", "reopen"] } as const;
        if (request.action === "assign") {
          if (!(await candidates(tx, row, request.assigneeIdentityId)).some(candidate => candidate.identityId === request.assigneeIdentityId)) unavailable(); assigned = request.assigneeIdentityId!;
        } else if (request.action === "start_review") { status = "under_review"; assigned ??= tx.actor.identityId; }
        else if (request.action === "escalate") { status = "escalated"; protectedCase = true; assigned = null; }
        else if (request.action === "remove") status = "resolved_removed";
        else if (request.action === "restore" || request.action === "resolve_no_action") { status = "resolved_no_action"; duplicate = null; }
        else if (request.action === "reopen") { status = row.protected ? "escalated" : "open"; duplicate = null; }
        else if (request.action === "close_duplicate") {
          const target = await load(tx, request.duplicateOfCaseId!);
          if (target.id === row.id || target.roomId !== row.roomId || target.status === "closed_duplicate") unavailable();
          const dependants = (await tx.client.query<{ exists: boolean }>('SELECT EXISTS(SELECT 1 FROM chat_room_moderation_case WHERE "duplicateOfCaseId"=$1) AS exists', [row.id])).rows[0];
          if (dependants.exists) conflict(); status = "closed_duplicate"; duplicate = target.id;
        }
        const actionId = await audit(tx, row, { kind: mapping[request.action][0], authority: row.authority, reasonCode: mapping[request.action][1],
          text: request.reason ?? request.text, clientActionId: request.clientActionId, requestFingerprint, resultingStatus: status });
        if (request.action === "remove") await tx.client.query(`INSERT INTO chat_room_message_moderation("messageId","roomId",removed,"removalAuthority","protectedRemoval","removalActionId","lastActionId") VALUES($1,$2,true,$3,$4,$5,$5)
          ON CONFLICT("messageId") DO UPDATE SET removed=true,"removalAuthority"=EXCLUDED."removalAuthority","protectedRemoval"=EXCLUDED."protectedRemoval","removalActionId"=EXCLUDED."removalActionId","lastActionId"=EXCLUDED."lastActionId"`, [row.messageId, row.roomId, row.authority, protectedCase, actionId]);
        if (request.action === "restore") await tx.client.query('UPDATE chat_room_message_moderation SET removed=false,"lastActionId"=$2 WHERE "messageId"=$1', [row.messageId, actionId]);
        const decisive = ["remove", "restore", "resolve_no_action", "close_duplicate", "reopen"].includes(request.action);
        const decisionAuthority = decisive && (!row.decisionAuthority || messageModerationAuthorityRank[row.authority] >= messageModerationAuthorityRank[row.decisionAuthority]) ? row.authority : row.decisionAuthority;
        await tx.client.query('UPDATE chat_room_moderation_case SET status=$2,protected=$3,"assignedIdentityId"=$4,"duplicateOfCaseId"=$5,"decisionAuthority"=$6 WHERE id=$1', [row.id, status, protectedCase, assigned, duplicate, decisionAuthority]);
        if (!activeStatuses.includes(status)) await tx.client.query('UPDATE chat_room_message_report SET active=false WHERE "caseId"=$1 AND active', [row.id]);
        if (protectedCase && row.authority !== "platform_admin") return { detail: null, withdrawn: true };
        return { detail: await detail(tx, await load(tx, row.id)), withdrawn: false };
      }, request.assigneeIdentityId);
    },
  });
}
