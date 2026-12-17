import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { TrustedMessagingActor } from "../messaging/actor";
import { canChangeRoomStatus, canCreateTutorRoom, canManageRoom } from "./permissions";
import { changeRoomStatusInTransaction, createRoomInTransaction, updateRoomInTransaction } from "./repository";
import { roomColumns, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { getTutorRoomAvailability, projectTutorRoomConfiguration, projectTutorSuspendedRoom } from "./tutor-presentation";
import type { TutorCreateRoomInput, TutorCreateRoomResult, TutorDashboardEligibility, TutorDashboardIneligibilityReason, TutorRoomDetail, TutorRoomManagement, TutorRoomMembershipSummary, TutorRoomPage, TutorRoomQuery, TutorRoomStatistics, TutorRoomSummary } from "./tutor-types";
import { decodeTutorRoomCursor, encodeTutorRoomCursor, tutorRoomPageSize, validateTutorRoomQuery } from "./tutor-validation";
import { ChatRoomError, roomStatuses, type ChatRoom, type RoomPolicyContext, type RoomStatus } from "./types";
import { validateCreateRoom, validateRoomEnum, validateRoomFields, validateRoomUuid } from "./validation";

export const tutorRoomRateLimits = Object.freeze({ readDefault: 60, readMaximum: 120, writeDefault: 10, writeMaximum: 30 });
export type TutorRoomRepositoryOptions = Readonly<{ readLimit?: number; writeLimit?: number }>;
const createFields = ["requestId", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "status", "postingMode", "maxMembers", "expiresAt"];
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };

function requireEligibleTutor(tx: ChatRoomTransaction): void {
  const decision = canCreateTutorRoom(tx.actor);
  if (!decision.allowed) {
    throw new ChatRoomError("NOT_AUTHORIZED", decision.reason);
  }
}

function ownerContext(tx: ChatRoomTransaction, room: ChatRoom): RoomPolicyContext {
  return { ...tx.context, room, owner: tx.actor };
}

function requireOwnedRoom(tx: ChatRoomTransaction, room: ChatRoom | null = tx.context.room, allowSuspended = false): ChatRoom {
  if (!room || room.ownershipType !== "tutor" || room.ownerIdentityId !== tx.actor.identityId) {
    return unavailable();
  }
  if (room.status === "suspended") {
    return allowSuspended ? room : unavailable();
  }
  if (!canManageRoom(ownerContext(tx, room)).allowed) {
    return unavailable();
  }
  return room;
}

async function statistics(tx: ChatRoomTransaction): Promise<TutorRoomStatistics> {
  // Correlate each membership count to an owned room so unrelated membership
  // growth cannot turn the aggregate into a scan of every room's members.
  // Suspended rooms contribute no membership count or membership query.
  return (await tx.client.query<TutorRoomStatistics>(`WITH owned AS MATERIALIZED (
    SELECT id,status FROM chat_room WHERE "ownershipType"='tutor' AND "ownerIdentityId"=$1
  ) SELECT count(*)::int AS "totalRooms",
    count(*) FILTER (WHERE status='active')::int AS "activeRooms",
    count(*) FILTER (WHERE status='draft')::int AS "draftRooms",
    count(*) FILTER (WHERE status='archived')::int AS "archivedRooms",
    count(*) FILTER (WHERE status='suspended')::int AS "suspendedRooms",
    COALESCE(sum(CASE WHEN status='suspended' THEN 0 ELSE (
      SELECT count(*)::int FROM chat_room_member m
      WHERE m."roomId"=owned.id AND m."membershipStatus"='active'
    ) END),0)::int AS "activeMemberships"
    FROM owned`, [tx.actor.identityId])).rows[0];
}

async function membershipSummary(tx: ChatRoomTransaction, room: ChatRoom): Promise<TutorRoomMembershipSummary> {
  const counts = (await tx.client.query<{ activeMembers: number; moderators: number }>(`SELECT
    count(*) FILTER (WHERE "membershipStatus"='active')::int AS "activeMembers",
    count(*) FILTER (WHERE "membershipStatus"='active' AND "membershipRole"='moderator')::int AS moderators
    FROM chat_room_member WHERE "roomId"=$1`, [room.id])).rows[0];
  return { ...counts, maxMembers: room.maxMembers, remainingPlaces: Math.max(0, room.maxMembers - counts.activeMembers) };
}

async function detail(tx: ChatRoomTransaction, room: ChatRoom): Promise<TutorRoomDetail> {
  const configuration = projectTutorRoomConfiguration(room);
  const availability = getTutorRoomAvailability(room, tx.context.now);
  if (availability === "suspended") {
    return unavailable();
  }
  const summary = await membershipSummary(tx, room);
  return {
    ...configuration,
    kind: "manageable",
    availability,
    activeMembers: summary.activeMembers,
    membershipSummary: summary,
    availableTransitions: roomStatuses.filter(status => status !== room.status && canChangeRoomStatus(ownerContext(tx, room), status).allowed),
  };
}

function ownerCursorScope(tx: ChatRoomTransaction): string {
  return createHash("sha256").update(`owned-tutor-room-v1:${tx.actor.identityId}`).digest("hex");
}

function sortExpression(sort: string, alias: "r" | "a"): string {
  if (sort.startsWith("name_")) {
    return `${alias}.name COLLATE "C"`;
  }
  const timestamp = sort === "updated_desc" ? '"updatedAt"' : '"createdAt"';
  // A suspended summary exposes no timestamps, including through ordering or
  // its cursor. All suspended timestamps share a constant anchor key.
  return `CASE WHEN ${alias}.status='suspended' THEN 'epoch'::timestamptz ELSE ${alias}.${timestamp} END`;
}

function anchorRevisionExpression(sort: string, alias: "r" | "a"): string {
  const key = sort.startsWith("name_") ? `${alias}.name` : utc(sortExpression(sort, alias));
  // This detects an obsolete sorting position; it is never authority. A
  // suspended timestamp uses the same constant key as sorting, not hidden data.
  return `md5(jsonb_build_array(${alias}.id::text,${key})::text)`;
}

function rateLimitValue(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new ChatRoomError("INVALID_INPUT");
  }
  return value;
}

/** Tutor authority is independent from administrator access. Every entry point
 * reloads the current account/session and enforces eligibility and ownership.
 * No method returns messages, personal membership state or administrator audit. */
export function createTutorRoomRepository(pool: Pick<Pool, "connect">, options: TutorRoomRepositoryOptions = {}) {
  validateRoomFields(options, ["readLimit", "writeLimit"]);
  const readLimit = rateLimitValue(options.readLimit ?? tutorRoomRateLimits.readDefault, tutorRoomRateLimits.readMaximum);
  const writeLimit = rateLimitValue(options.writeLimit ?? tutorRoomRateLimits.writeDefault, tutorRoomRateLimits.writeMaximum);
  return Object.freeze({
    assertEligibleTutor(actor: TrustedMessagingActor): Promise<void> {
      return withChatRoomTransaction(pool, actor, {}, async tx => requireEligibleTutor(tx));
    },

    async getTutorDashboardEligibility(actor: TrustedMessagingActor): Promise<TutorDashboardEligibility> {
      try {
        return await withChatRoomTransaction<TutorDashboardEligibility>(pool, actor, {}, async tx => {
          if (tx.actor.role !== "tutor") {
            return { kind: "hidden" };
          }
          const decision = canCreateTutorRoom(tx.actor);
          if (!decision.allowed) {
            const safeReasons: readonly TutorDashboardIneligibilityReason[] = ["AGE_NOT_CONFIRMED", "TUTOR_NOT_VERIFIED", "MESSAGING_NOT_ENABLED", "ACCOUNT_RESTRICTED"];
            const reason = safeReasons.find(item => item === decision.reason) ?? "ACCOUNT_RESTRICTED";
            return { kind: "ineligible", reason };
          }
          return { kind: "eligible", statistics: await statistics(tx) };
        });
      } catch (error) {
        // The canonical transaction denies active bans before its callback.
        // Keep that fence intact and display no teaching-room controls.
        if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED" && error.reason === "ACCOUNT_RESTRICTED") {
          return { kind: "hidden" };
        }
        throw error;
      }
    },

    getTutorRoomStatistics(actor: TrustedMessagingActor): Promise<TutorRoomStatistics> {
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireEligibleTutor(tx);
        return statistics(tx);
      });
    },

    listOwnedTutorRooms(actor: TrustedMessagingActor, input: TutorRoomQuery = {}): Promise<TutorRoomPage> {
      const query = validateTutorRoomQuery(input);
      const cursor = query.cursor ? decodeTutorRoomCursor(query.cursor) : null;
      const limit = query.limit ?? tutorRoomPageSize;
      const sort = query.sort ?? "updated_desc";
      const ascending = sort === "created_asc" || sort === "name_asc";
      const direction = ascending ? "ASC" : "DESC";
      const comparator = ascending ? ">" : "<";
      const roomSort = sortExpression(sort, "r");
      const anchorSort = sortExpression(sort, "a");
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireEligibleTutor(tx);
        const scope = ownerCursorScope(tx);
        if (cursor && cursor.scope !== scope) {
          throw new ChatRoomError("INVALID_INPUT");
        }
        const rows = (await tx.client.query<{ room: TutorRoomSummary | null; anchorRevision: string | null; cursorRevision: string | null }>(`WITH anchor AS (
          SELECT ${anchorSort} AS key,a.id,${anchorRevisionExpression(sort, "a")} AS revision FROM chat_room a
          WHERE a."ownershipType"='tutor' AND a."ownerIdentityId"=$1 AND a.id=$5::uuid
        ), selected AS MATERIALIZED (
          SELECT r.id,r.status,${roomSort} AS "sortKey",${anchorRevisionExpression(sort, "r")} AS "cursorRevision",
            CASE WHEN r.status='suspended' THEN jsonb_build_object(
              'kind','suspended','id',r.id,'name',r.name,'status','suspended','availability','suspended'
            ) ELSE jsonb_build_object(
              'kind','manageable','id',r.id,'name',r.name,'description',r.description,'subject',r.subject,'educationLevel',r."educationLevel",
              'visibility',r.visibility,'audience',r.audience,'status',r.status,'postingMode',r."postingMode",'maxMembers',r."maxMembers",
              'version',r.version::text,'createdAt',${utc('r."createdAt"')},'updatedAt',${utc('r."updatedAt"')},
              'archivedAt',${utc('r."archivedAt"')},'expiresAt',${utc('r."expiresAt"')},
              'availability',CASE WHEN r.audience='supervised' THEN 'unsupported_audience'
                WHEN r."expiresAt" IS NOT NULL AND r."expiresAt"<=clock_timestamp() THEN 'expired'
                WHEN r.status='active' THEN 'available' ELSE r.status END
            ) END AS metadata
          FROM chat_room r WHERE r."ownershipType"='tutor' AND r."ownerIdentityId"=$1
            AND ($2::text IS NULL OR strpos(lower(r.name),lower($2))>0
              OR (r.status<>'suspended' AND (strpos(lower(COALESCE(r.subject,'')),lower($2))>0 OR strpos(lower(COALESCE(r."educationLevel",'')),lower($2))>0)))
            AND ($3::text IS NULL OR r.status=$3)
            AND ($4::text IS NULL OR (r.status<>'suspended' AND r.visibility=$4))
            AND ($5::uuid IS NULL OR (${roomSort},r.id)${comparator}(SELECT key,id FROM anchor))
          ORDER BY ${roomSort} ${direction},r.id ${direction} LIMIT $6
        ) SELECT CASE WHEN selected.id IS NULL THEN NULL WHEN selected.status='suspended' THEN selected.metadata
          ELSE selected.metadata || jsonb_build_object('activeMembers',members.count) END AS room,
          (SELECT revision FROM anchor) AS "anchorRevision",selected."cursorRevision"
          FROM (SELECT 1) guard LEFT JOIN selected ON true LEFT JOIN LATERAL (
            SELECT count(*)::int AS count FROM chat_room_member m
            WHERE selected.status<>'suspended' AND m."roomId"=selected.id AND m."membershipStatus"='active'
          ) members ON true ORDER BY selected."sortKey" ${sort.startsWith("name_") ? 'COLLATE "C"' : ""} ${direction},selected.id ${direction}`,
        [tx.actor.identityId, query.search ?? null, query.status ?? null, query.visibility ?? null, cursor?.id ?? null, limit + 1])).rows;
        if (cursor && rows[0]?.anchorRevision !== cursor.revision) {
          throw new ChatRoomError("INVALID_INPUT");
        }
        const returned = rows.filter((row): row is typeof row & { room: TutorRoomSummary; cursorRevision: string } => row.room !== null && row.cursorRevision !== null);
        const selected = returned.slice(0, limit);
        const items = selected.map(row => row.room);
        const last = selected.at(-1);
        return { items, nextCursor: returned.length > limit && last ? encodeTutorRoomCursor(query, scope, last.room.id, last.cursorRevision) : null };
      });
    },

    getTutorRoomForManagement(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<TutorRoomManagement> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireEligibleTutor(tx);
        const room = requireOwnedRoom(tx, tx.context.room, true);
        return room.status === "suspended" ? projectTutorSuspendedRoom(room) : detail(tx, room);
      });
    },

    getTutorRoomMembershipSummary(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<TutorRoomMembershipSummary> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        requireEligibleTutor(tx);
        return membershipSummary(tx, requireOwnedRoom(tx));
      });
    },

    createOwnedTutorRoom(actor: TrustedMessagingActor, input: TutorCreateRoomInput): Promise<TutorCreateRoomResult> {
      validateRoomFields(input, createFields);
      const { requestId: rawRequestId, ...configuration } = input;
      const requestId = validateRoomUuid(rawRequestId);
      const canonical = validateCreateRoom(configuration, "tutor", 0);
      if (canonical.audience === "supervised") {
        throw new ChatRoomError("INVALID_INPUT", "PARTICIPATION_NOT_SUPPORTED");
      }
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        requireEligibleTutor(tx);
        await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`tutor-room-create:${tx.actor.identityId}:${requestId}`]);
        const existing = (await tx.client.query<{ roomId: string; matches: boolean }>(`SELECT "roomId",payload=$3::jsonb AS matches
          FROM chat_room_tutor_create_request WHERE "actorIdentityId"=$1 AND "requestId"=$2`, [tx.actor.identityId, requestId, JSON.stringify(canonical)])).rows[0];
        if (existing) {
          if (!existing.matches) {
            throw new ChatRoomError("IDEMPOTENCY_CONFLICT");
          }
          const retained = (await tx.client.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=$1 FOR SHARE`, [existing.roomId])).rows[0] ?? null;
          const room = requireOwnedRoom(tx, retained, true);
          return { room: room.status === "suspended" ? projectTutorSuspendedRoom(room) : await detail(tx, room), idempotent: true };
        }
        const room = await createRoomInTransaction(tx, canonical, "tutor");
        await tx.client.query(`INSERT INTO chat_room_tutor_create_request ("actorIdentityId","requestId",payload,"roomId")
          VALUES ($1,$2,$3::jsonb,$4)`, [tx.actor.identityId, requestId, JSON.stringify(canonical), room.id]);
        return { room: await detail(tx, room), idempotent: false };
      });
    },

    updateOwnedTutorRoom(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; expectedVersion: string }> & Readonly<Record<string, unknown>>): Promise<TutorRoomDetail> {
      validateRoomFields(input, ["roomId", "expectedVersion", "name", "description", "rules", "subject", "educationLevel", "visibility", "audience", "postingMode", "maxMembers", "expiresAt"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        requireEligibleTutor(tx);
        requireOwnedRoom(tx);
        if (input.audience === "supervised") {
          throw new ChatRoomError("INVALID_INPUT", "PARTICIPATION_NOT_SUPPORTED");
        }
        return detail(tx, await updateRoomInTransaction(tx, input));
      });
    },

    changeOwnedTutorRoomStatus(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; expectedVersion: string; status: RoomStatus }>): Promise<TutorRoomDetail> {
      validateRoomFields(input, ["roomId", "expectedVersion", "status"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        requireEligibleTutor(tx);
        requireOwnedRoom(tx);
        return detail(tx, await changeRoomStatusInTransaction(tx, input));
      });
    },

    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: "tutor-read" | "tutor-write"; limit?: number }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action", "limit"]);
      const action = validateRoomEnum(input.action, ["tutor-read", "tutor-write"] as const);
      const limit = rateLimitValue(input.limit ?? (action === "tutor-read" ? readLimit : writeLimit), action === "tutor-read" ? tutorRoomRateLimits.readMaximum : tutorRoomRateLimits.writeMaximum);
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        requireEligibleTutor(tx);
        return (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
          INSERT INTO chat_room_tutor_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
          ON CONFLICT ("userId",action) DO UPDATE SET
            "windowExpiresAt"=CASE WHEN chat_room_tutor_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_tutor_rate_limit."windowExpiresAt" END,
            "requestCount"=CASE WHEN chat_room_tutor_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_tutor_rate_limit."requestCount"+1,$3::int+1) END
          RETURNING "requestCount","windowExpiresAt"
        ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, action, limit])).rows[0];
      });
    },
  });
}
