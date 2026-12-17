import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createDirectoryCursorCodec } from "./directory-cursor";
import { canAccessRoomDirectory, canViewMemberRoomDetails } from "./directory-policy";
import { projectDirectoryRoomSummary } from "./directory-presentation";
import type { DirectoryAccess, DirectoryQuery, DirectoryRoomDetail, DirectoryRoomPage, DirectoryRoomSummary, DirectorySection } from "./directory-types";
import { directoryRoomPageSize, validateDirectoryQuery } from "./directory-validation";
import { canCreatePlatformRoom, canCreateTutorRoom } from "./permissions";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const hostName = `CASE WHEN r."ownershipType"='platform' THEN 'TutorSeekers Community'
  ELSE COALESCE(NULLIF(left(btrim(owner.name),100),''),'Tutor') END`;

/** Same authoritative actor/owner/audience/block gates as canonical discovery.
 * Section ownership and current membership restrictions are applied before
 * LIMIT. The parity integration test compares this SQL with the pure policies. */
export function directorySelectionSql(tab: DirectorySection): Readonly<{ from: string; where: string; key: string; direction: "ASC" | "DESC" }> {
  const from = `FROM chat_room r
    JOIN "user" me ON me.id=$1 JOIN messaging_profile mp ON mp."userId"=me.id
    LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
    LEFT JOIN "user" owner ON owner.id=oi."userId"
    LEFT JOIN messaging_profile op ON op."userId"=owner.id
    LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=$2`;
  const where = `r.status IN ('active','locked') AND r.audience<>'supervised'
    AND (r."expiresAt" IS NULL OR r."expiresAt">clock_timestamp())
    AND me.role IN ('student','parent_guardian','tutor') AND mp."ageCategory"='adult' AND mp."messagingStatus"='enabled'
    AND (me.banned IS DISTINCT FROM TRUE OR me."banExpires"<=clock_timestamp())
    AND (me.role<>'tutor' OR mp."tutorVerificationStatus"='verified')
    AND (r."ownershipType"='platform' OR (owner.role='tutor' AND op."ageCategory"='adult'
      AND op."tutorVerificationStatus"='verified' AND op."messagingStatus"='enabled'
      AND (owner.banned IS DISTINCT FROM TRUE OR owner."banExpires"<=clock_timestamp())))
    AND (r.audience='adults' OR (r.audience='verified_tutors' AND me.role='tutor')
      OR (r.audience='adult_students' AND me.role='student')
      OR (r.audience='adult_guardians' AND me.role='parent_guardian') OR r."ownerIdentityId"=$2)
    AND (mine."membershipStatus" IS NULL OR mine."membershipStatus" NOT IN ('removed','restricted','banned'))
    AND (r."ownerIdentityId" IS NULL OR ${unblockedIdentityPredicate('r."ownerIdentityId"', '$2')})
    AND ${tab === "my-rooms"
      ? `mine."membershipStatus"='active' AND mine."leftAt" IS NULL`
      : `r."ownershipType"='${tab === "community" ? "platform" : "tutor"}' AND r.visibility IN ('public','approval_required')`}`;
  return { from, where, key: tab === "tutors" ? 'r."createdAt"' : 'r.name COLLATE "C"', direction: tab === "tutors" ? "DESC" : "ASC" };
}

type SummaryRow = Omit<DirectoryRoomSummary, "availability">;
const summaryColumns = `r.id,r.name,r.description,r.subject,r."educationLevel",r."ownershipType",
  ${hostName} AS "hostName",r.visibility,r.status,r."maxMembers",
  (mine."membershipStatus"='active' AND mine."leftAt" IS NULL) IS TRUE AS joined`;

function requireEligible(tx: ChatRoomTransaction): void {
  const result = canAccessRoomDirectory(tx.actor);
  if (!result.allowed) throw new ChatRoomError("NOT_AUTHORIZED", result.reason);
}

export function createRoomDirectoryRepository(pool: Pick<Pool, "connect">, options: Readonly<{ cursorSecret?: string }> = {}) {
  validateRoomFields(options, ["cursorSecret"]);
  const codec = () => createDirectoryCursorCodec(options.cursorSecret ?? process.env.BETTER_AUTH_SECRET ?? "");
  return Object.freeze({
    async getDirectoryAccess(actor: TrustedMessagingActor): Promise<DirectoryAccess> {
      try {
        return await withChatRoomTransaction(pool, actor, {}, async tx => ({
          eligible: canAccessRoomDirectory(tx.actor).allowed,
          canManageTutorRooms: canCreateTutorRoom(tx.actor).allowed,
          canManagePlatformRooms: canCreatePlatformRoom(tx.actor).allowed,
        }));
      } catch (error) {
        if (error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED" && error.reason === "ACCOUNT_RESTRICTED") {
          return { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: false };
        }
        throw error;
      }
    },

    listRooms(actor: TrustedMessagingActor, input: DirectoryQuery = {}): Promise<DirectoryRoomPage> {
      const query = validateDirectoryQuery(input);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireEligible(tx);
        const identity = getMessagingActorIdentity(actor);
        const scope = createHash("sha256").update(JSON.stringify([
          identity.userId, identity.sessionId, tx.actor.identityId, tx.actor.role, tx.actor.ageCategory,
          tx.actor.tutorVerificationStatus, tx.actor.messagingStatus,
        ])).digest("hex");
        const cursor = query.cursor ? codec().decode(scope, query.tab, query.cursor) : null;
        const { from, where, key, direction } = directorySelectionSql(query.tab);
        const revision = `md5(jsonb_build_array(r.id::text,${query.tab === "tutors" ? utc(key) : "r.name"})::text)`;
        const comparator = direction === "ASC" ? ">" : "<";
        const rows = (await tx.client.query<{
          room: SummaryRow | null; cursorRevision: string | null; anchorRevision: string | null;
        }>(`WITH anchor AS (
          SELECT ${key} AS key,r.id,${revision} AS revision ${from}
          WHERE ${where} AND r.id=$3::uuid
        ), selected AS MATERIALIZED (
          SELECT ${summaryColumns},${key} AS "sortKey",${revision} AS "cursorRevision"
          ${from} WHERE ${where}
            AND ($3::uuid IS NULL OR (${key},r.id)${comparator}(SELECT key,id FROM anchor))
          ORDER BY ${key} ${direction},r.id ${direction} LIMIT $4
        ) SELECT CASE WHEN selected.id IS NULL THEN NULL ELSE
          (to_jsonb(selected)-'sortKey'-'cursorRevision') || jsonb_build_object('activeMembers',members.count)
          END AS room,selected."cursorRevision",(SELECT revision FROM anchor) AS "anchorRevision"
        FROM (SELECT 1) guard LEFT JOIN selected ON true
        LEFT JOIN LATERAL (SELECT count(*)::int AS count FROM chat_room_member m
          WHERE m."roomId"=selected.id AND m."membershipStatus"='active' AND m."leftAt" IS NULL) members ON true
        ORDER BY selected."sortKey" ${query.tab === "tutors" ? "" : 'COLLATE "C"'} ${direction},selected.id ${direction}`,
        [tx.actor.userId, tx.actor.identityId, cursor?.id ?? null, directoryRoomPageSize + 1])).rows;
        if (cursor && rows[0]?.anchorRevision !== cursor.revision) throw new ChatRoomError("INVALID_INPUT");
        const returned = rows.filter((row): row is typeof row & { room: SummaryRow; cursorRevision: string } => row.room !== null && row.cursorRevision !== null);
        const selected = returned.slice(0, directoryRoomPageSize), last = selected.at(-1);
        return {
          items: selected.map(row => projectDirectoryRoomSummary(row.room)),
          nextCursor: returned.length > directoryRoomPageSize && last
            ? codec().encode(scope, query.tab, { id: last.room.id, revision: last.cursorRevision }) : null,
        };
      });
    },

    getRoomDetails(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<DirectoryRoomDetail> {
      validateRoomFields(input, ["roomId"]);
      let roomId: string;
      try { roomId = validateRoomUuid(input.roomId); } catch { return unavailable(); }
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        if (!canViewMemberRoomDetails(tx.context).allowed || !tx.context.room) return unavailable();
        const room = tx.context.room;
        const metadata = (await tx.client.query<{ hostName: string; activeMembers: number }>(`SELECT ${hostName} AS "hostName",
          (SELECT count(*)::int FROM chat_room_member m WHERE m."roomId"=r.id AND m."membershipStatus"='active' AND m."leftAt" IS NULL) AS "activeMembers"
          FROM chat_room r LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
          LEFT JOIN "user" owner ON owner.id=oi."userId" WHERE r.id=$1`, [room.id])).rows[0];
        if (!metadata) return unavailable();
        return {
          ...projectDirectoryRoomSummary({
            id: room.id, name: room.name, description: room.description, subject: room.subject, educationLevel: room.educationLevel,
            ownershipType: room.ownershipType, hostName: metadata.hostName, visibility: room.visibility,
            status: room.status as "active" | "locked", activeMembers: metadata.activeMembers, maxMembers: room.maxMembers,
            joined: tx.context.membership?.membershipStatus === "active" && tx.context.membership.leftAt === null,
          }),
          audience: room.audience, postingMode: room.postingMode, rules: room.rules, expiresAt: room.expiresAt,
          canManage: room.ownershipType === "tutor" && room.ownerIdentityId === tx.actor.identityId && canCreateTutorRoom(tx.actor).allowed,
        };
      });
    },
  });
}
