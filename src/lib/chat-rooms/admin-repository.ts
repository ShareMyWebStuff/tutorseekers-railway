import type { Pool } from "pg";
import type { TrustedMessagingActor } from "../messaging/actor";
import type { AdminAuditEvent, AdminCreateRoomInput, AdminCreateRoomResult, AdminRoomConfiguration, AdminRoomDetail, AdminRoomMembershipSummary, AdminRoomPage, AdminRoomQuery, AdminRoomStatistics, AdminRoomSummary } from "./admin-types";
import { getAdminRoomAvailability, isAdminRoomOwnerEligible, presentAdminAuditEvent } from "./admin-presentation";
import { adminRoomPageSize, decodeAdminAuditCursor, decodeAdminRoomCursor, encodeAdminAuditCursor, encodeAdminRoomCursor, validateAdminPageLimit, validateAdminRoomQuery } from "./admin-validation";
import { canChangeRoomStatus, canCreatePlatformRoom } from "./permissions";
import { changeRoomStatusInTransaction, createRoomInTransaction, updateRoomInTransaction } from "./repository";
import { loadRoom, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, roomStatuses, type ChatRoom, type ChatRoomPage, type RoomStatus } from "./types";
import { validateCreateRoom, validateRoomEnum, validateRoomFields, validateRoomUuid } from "./validation";

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ownerJoins = `LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
  LEFT JOIN "user" owner ON owner.id=oi."userId"
  LEFT JOIN messaging_profile op ON op."userId"=owner.id`;
const ownerEligibleSql = `(r."ownershipType"='platform' OR COALESCE(owner.role='tutor' AND op."ageCategory"='adult'
  AND op."tutorVerificationStatus"='verified' AND op."messagingStatus"='enabled'
  AND (owner.banned IS DISTINCT FROM TRUE OR owner."banExpires"<=clock_timestamp()),false))`;
/** Matches the pure effective-availability presenter; contains only trusted
 * SQL aliases and constants, and never references individual member blocks. */
export const adminRoomAvailabilitySql = `CASE
  WHEN r.audience='supervised' THEN 'unsupported_audience'
  WHEN r."expiresAt" IS NOT NULL AND r."expiresAt"<=clock_timestamp() THEN 'expired'
  WHEN NOT ${ownerEligibleSql} THEN 'owner_unavailable'
  WHEN r.status='active' THEN 'available' ELSE r.status END`;
const configurationColumns = `r.id,r."ownershipType",r.name,r.description,r.subject,r."educationLevel",r.visibility,r.audience,r.status,r."postingMode",r."maxMembers",r.rules,r.version::text,
  ${utc('r."createdAt"')} AS "createdAt",${utc('r."updatedAt"')} AS "updatedAt",${utc('r."archivedAt"')} AS "archivedAt",${utc('r."expiresAt"')} AS "expiresAt"`;
const summaryColumns = `${configurationColumns},CASE WHEN r."ownershipType"='platform' THEN NULL ELSE COALESCE(NULLIF(left(btrim(owner.name),100),''),'Former tutor') END AS "ownerDisplayName",
  ${ownerEligibleSql} AS "ownerEligible",${adminRoomAvailabilitySql} AS availability`;
const createFields = ["requestId", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "status", "postingMode", "maxMembers", "expiresAt"];

function requireAdministrator(tx: ChatRoomTransaction): void {
  const decision = canCreatePlatformRoom(tx.actor);
  if (!decision.allowed) {
    throw new ChatRoomError("NOT_AUTHORIZED", decision.reason);
  }
}
function requireRoom(tx: ChatRoomTransaction): ChatRoom {
  if (!tx.context.room) {
    throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
  }
  return tx.context.room;
}
export function projectAdminRoomConfiguration(room: ChatRoom): AdminRoomConfiguration {
  return {
    id: room.id, ownershipType: room.ownershipType, name: room.name,
    description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    visibility: room.visibility, audience: room.audience, status: room.status,
    postingMode: room.postingMode, maxMembers: room.maxMembers, rules: room.rules,
    version: room.version, createdAt: room.createdAt, updatedAt: room.updatedAt,
    archivedAt: room.archivedAt, expiresAt: room.expiresAt,
  };
}
async function membershipSummary(tx: ChatRoomTransaction, room: ChatRoom): Promise<AdminRoomMembershipSummary> {
  const counts = (await tx.client.query<Omit<AdminRoomMembershipSummary, "maxMembers">>(`SELECT
    count(*) FILTER (WHERE "membershipStatus"='active')::int AS "activeMembers",
    count(*) FILTER (WHERE "membershipStatus"='active' AND "membershipRole"='moderator')::int AS moderators,
    count(*) FILTER (WHERE "membershipStatus" IN ('removed','restricted','banned'))::int AS "restrictedMembers"
    FROM chat_room_member WHERE "roomId"=$1`, [room.id])).rows[0];
  return { ...counts, maxMembers: room.maxMembers };
}

/** All administrator operations authorize the current locked account and
 * session independently. Management authority never invokes participant body
 * permissions or enrolls the administrator. No room/member/message list is
 * loaded to authorize one operation. */
export function createChatRoomAdminRepository(pool: Pick<Pool, "connect">) {
  return Object.freeze({
    assertAdministrator(actor: TrustedMessagingActor): Promise<void> {
      return withChatRoomTransaction(pool, actor, {}, async tx => requireAdministrator(tx));
    },

    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: "admin-read" | "admin-write"; limit?: number }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action", "limit"]);
      const action = validateRoomEnum(input.action, ["admin-read", "admin-write"] as const);
      const limit = input.limit ?? (action === "admin-read" ? 120 : 30);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 120) {
        throw new ChatRoomError("INVALID_INPUT");
      }
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        requireAdministrator(tx);
        return (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
          INSERT INTO chat_room_admin_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
          ON CONFLICT ("userId",action) DO UPDATE SET
            "windowExpiresAt"=CASE WHEN chat_room_admin_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_admin_rate_limit."windowExpiresAt" END,
            "requestCount"=CASE WHEN chat_room_admin_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_admin_rate_limit."requestCount"+1,$3::int+1) END
          RETURNING "requestCount","windowExpiresAt"
        ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, action, limit])).rows[0];
      });
    },

    getAdminRoomStatistics(actor: TrustedMessagingActor): Promise<AdminRoomStatistics> {
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireAdministrator(tx);
        // Overall authorized dataset, independent of list filters; one scan.
        return (await tx.client.query<AdminRoomStatistics>(`SELECT count(*)::int AS "totalRooms",
          count(*) FILTER (WHERE status='active')::int AS "activeRooms",
          count(*) FILTER (WHERE "ownershipType"='platform')::int AS "platformRooms",
          count(*) FILTER (WHERE "ownershipType"='tutor')::int AS "tutorRooms",
          count(*) FILTER (WHERE status='suspended')::int AS "suspendedRooms",
          count(*) FILTER (WHERE status='draft')::int AS "draftRooms" FROM chat_room`)).rows[0];
      });
    },

    listRoomsForAdministration(actor: TrustedMessagingActor, input: AdminRoomQuery = {}): Promise<AdminRoomPage> {
      const query = validateAdminRoomQuery(input);
      const limit = query.limit ?? adminRoomPageSize;
      const cursor = query.cursor ? decodeAdminRoomCursor(query.cursor) : null;
      const sort = query.sort ?? "updated_desc";
      const sortColumn = sort === "updated_desc" ? 'r."updatedAt"' : sort.startsWith("created_") ? 'r."createdAt"' : 'r.name COLLATE "C"';
      const ascending = sort === "created_asc" || sort === "name_asc";
      const direction = ascending ? "ASC" : "DESC";
      const comparator = ascending ? ">" : "<";
      const cursorKey = sort.startsWith("name_") ? '$8::text COLLATE "C"' : "$8::timestamptz";
      const selectKey = sort.startsWith("name_") ? "r.name" : utc(sortColumn);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireAdministrator(tx);
        const rows = (await tx.client.query<AdminRoomSummary & { _sortKey: string }>(`WITH selected AS MATERIALIZED (
          SELECT ${summaryColumns},${selectKey} AS "_sortKey" FROM chat_room r ${ownerJoins}
          WHERE ($1::text IS NULL OR strpos(lower(r.name),lower($1))>0 OR strpos(lower(COALESCE(r.subject,'')),lower($1))>0
            OR strpos(lower(COALESCE(r."educationLevel",'')),lower($1))>0 OR strpos(lower(COALESCE(owner.name,'')),lower($1))>0)
            AND ($2::text IS NULL OR r."ownershipType"=$2) AND ($3::text IS NULL OR r.status=$3)
            AND ($4::text IS NULL OR r.visibility=$4) AND ($5::text IS NULL OR r.audience=$5)
            AND ($6::text IS NULL OR (${adminRoomAvailabilitySql})=$6)
            AND ($7::uuid IS NULL OR (${sortColumn},r.id)${comparator}(${cursorKey},$7::uuid))
          ORDER BY ${sortColumn} ${direction},r.id ${direction} LIMIT $9
        ) SELECT selected.*,members."activeMembers" FROM selected LEFT JOIN LATERAL (
          SELECT count(*)::int AS "activeMembers" FROM chat_room_member m WHERE m."roomId"=selected.id AND m."membershipStatus"='active'
        ) members ON true ORDER BY selected."_sortKey" COLLATE "C" ${direction},selected.id ${direction}`, [query.search ?? null, query.ownership ?? null, query.status ?? null, query.visibility ?? null, query.audience ?? null, query.availability ?? null, cursor?.id ?? null, cursor?.key ?? null, limit + 1])).rows;
        const selected = rows.slice(0, limit);
        const items = selected.map(({ _sortKey: ignored, ...item }) => { void ignored; return item; });
        const last = selected.at(-1);
        return { items, nextCursor: rows.length > limit && last ? encodeAdminRoomCursor(query, last._sortKey, last.id) : null };
      });
    },

    getRoomForManagement(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<AdminRoomDetail> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireAdministrator(tx);
        const room = requireRoom(tx);
        const labels = (await tx.client.query<{ ownerDisplayName: string | null; creatorDisplayName: string }>(`SELECT
          CASE WHEN r."ownershipType"='platform' THEN NULL ELSE COALESCE(NULLIF(left(btrim(owner.name),100),''),'Former tutor') END AS "ownerDisplayName",
          COALESCE(NULLIF(left(btrim(creator.name),100),''),'Former member') AS "creatorDisplayName"
          FROM chat_room r ${ownerJoins} LEFT JOIN messaging_identity ci ON ci.id=r."createdByIdentityId" LEFT JOIN "user" creator ON creator.id=ci."userId" WHERE r.id=$1`, [roomId])).rows[0];
        const summary = await membershipSummary(tx, room);
        return { ...projectAdminRoomConfiguration(room), ...labels,
          ownerEligible: isAdminRoomOwnerEligible(room.ownershipType, tx.context.owner),
          availability: getAdminRoomAvailability(tx.context), activeMembers: summary.activeMembers,
          membershipSummary: summary,
          availableTransitions: roomStatuses.filter(status => status !== room.status && canChangeRoomStatus(tx.context, status).allowed),
        };
      });
    },

    getRoomMembershipSummary(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<AdminRoomMembershipSummary> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireAdministrator(tx);
        return membershipSummary(tx, requireRoom(tx));
      });
    },

    listAudit(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; limit?: number; cursor?: string }>): Promise<ChatRoomPage<AdminAuditEvent>> {
      validateRoomFields(input, ["roomId", "limit", "cursor"]);
      const roomId = validateRoomUuid(input.roomId);
      const limit = validateAdminPageLimit(input.limit);
      const cursor = input.cursor === undefined ? null : decodeAdminAuditCursor(input.cursor, roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireAdministrator(tx);
        requireRoom(tx);
        const rows = (await tx.client.query<Omit<AdminAuditEvent, "description">>(`SELECT a.id,a."roomId",a."eventType",
          CASE WHEN a."actorIdentityId" IS NULL THEN 'System' ELSE COALESCE(NULLIF(left(btrim(actor.name),100),''),'Former member') END AS "actorDisplayName",
          a.metadata->>'previousStatus' AS "previousStatus",a.metadata->>'status' AS status,${utc('a."createdAt"')} AS "createdAt"
          FROM chat_room_audit_event a LEFT JOIN messaging_identity ai ON ai.id=a."actorIdentityId" LEFT JOIN "user" actor ON actor.id=ai."userId"
          WHERE a."roomId"=$1 AND ($2::uuid IS NULL OR (a."createdAt",a.id)<($3::timestamptz,$2::uuid))
          ORDER BY a."createdAt" DESC,a.id DESC LIMIT $4`, [roomId, cursor?.id ?? null, cursor?.key ?? null, limit + 1])).rows;
        const items = rows.slice(0, limit).map(item => ({ ...item, description: presentAdminAuditEvent(item.eventType, item.previousStatus, item.status) }));
        const last = items.at(-1);
        return { items, nextCursor: rows.length > limit && last ? encodeAdminAuditCursor(roomId, last.createdAt, last.id) : null };
      });
    },

    createPlatformRoom(actor: TrustedMessagingActor, input: AdminCreateRoomInput): Promise<AdminCreateRoomResult> {
      validateRoomFields(input, createFields);
      const { requestId: rawRequestId, ...configuration } = input;
      const requestId = validateRoomUuid(rawRequestId);
      // Normalize retries independently of elapsed expiry time. Only a new
      // request reaches canonical creation, which checks current database time.
      const canonical = validateCreateRoom(configuration, "platform", 0);
      if (canonical.audience === "supervised") {
        throw new ChatRoomError("INVALID_INPUT", "PARTICIPATION_NOT_SUPPORTED");
      }
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        requireAdministrator(tx);
        await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`chat-admin-create:${tx.actor.identityId}:${requestId}`]);
        const existing = (await tx.client.query<{ roomId: string; matches: boolean }>('SELECT "roomId",payload=$3::jsonb AS matches FROM chat_room_admin_create_request WHERE "actorIdentityId"=$1 AND "requestId"=$2', [tx.actor.identityId, requestId, JSON.stringify(canonical)])).rows[0];
        if (existing) {
          if (!existing.matches) {
            throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
          }
          const room = await loadRoom(tx.client, existing.roomId);
          if (!room) {
            throw new ChatRoomError("UNAVAILABLE");
          }
          return { room: projectAdminRoomConfiguration(room), idempotent: true };
        }
        const room = await createRoomInTransaction(tx, canonical, "platform");
        await tx.client.query('INSERT INTO chat_room_admin_create_request ("actorIdentityId","requestId",payload,"roomId") VALUES ($1,$2,$3::jsonb,$4)', [tx.actor.identityId, requestId, JSON.stringify(canonical), room.id]);
        return { room: projectAdminRoomConfiguration(room), idempotent: false };
      });
    },

    updateRoom(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; expectedVersion: string }> & Readonly<Record<string, unknown>>): Promise<AdminRoomConfiguration> {
      validateRoomFields(input, ["roomId", "expectedVersion", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "expiresAt"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        requireAdministrator(tx);
        if (input.audience === "supervised") {
          throw new ChatRoomError("INVALID_INPUT", "PARTICIPATION_NOT_SUPPORTED");
        }
        return projectAdminRoomConfiguration(await updateRoomInTransaction(tx, input));
      });
    },

    changeRoomStatus(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; expectedVersion: string; status: RoomStatus }>): Promise<AdminRoomConfiguration> {
      validateRoomFields(input, ["roomId", "expectedVersion", "status"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        requireAdministrator(tx);
        return projectAdminRoomConfiguration(await changeRoomStatusInTransaction(tx, input));
      });
    },
  });
}
