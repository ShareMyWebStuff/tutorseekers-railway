import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createDirectoryCursorCodec } from "./directory-cursor";
import { canAccessRoomDirectory, canViewMemberRoomDetails } from "./directory-policy";
import { projectDirectoryRoomSummary } from "./directory-presentation";
import type { DirectoryAccess, DirectoryFilterOptions, DirectoryQuery, DirectoryRoomDetail, DirectoryRoomPage, DirectoryRoomSummary, DirectorySection } from "./directory-types";
import { directoryFilterOptionLimit, directoryQueryFingerprint, directoryRoomPageSize, effectiveDirectorySort, validateDirectoryQuery } from "./directory-validation";
import { canCreatePlatformRoom, canCreateTutorRoom } from "./permissions";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const hostName = `CASE WHEN r."ownershipType"='platform' THEN 'TutorSeekers Community'
  ELSE COALESCE(NULLIF(left(btrim(owner.name),100),''),'Tutor') END`;

/** Exactly the Unicode whitespace set used by JavaScript trim/\\s, followed
 * by NFC. This handles retained metadata without rewriting stored room data. */
export function normalizedDirectorySql(expression: string): string {
  return `normalize(btrim(regexp_replace(translate(COALESCE(${expression},''),
    U&'\\0009\\000A\\000B\\000C\\000D\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF',repeat(' ',24)),' +',' ','g')),NFC)`;
}

export function directoryQuerySqlValues(query: DirectoryQuery): readonly unknown[] {
  return [query.q ? query.q.split(" ") : null, query.subject ?? null, query.level ?? null,
    query.visibility ?? null, query.membership ?? null, query.availability ?? null];
}

/** Same authoritative actor/owner/audience/block gates as canonical discovery.
 * Section ownership and current membership restrictions are applied before
 * LIMIT. The parity integration test compares this SQL with the pure policies. */
export function directorySelectionSql(tab: DirectorySection, query?: DirectoryQuery): Readonly<{ from: string; where: string; key: string; direction: "ASC" | "DESC"; capacityCounted: boolean }> {
  const capacityCounted = query?.availability === "available" || query?.availability === "full";
  const from = `FROM chat_room r
    JOIN "user" me ON me.id=$1 JOIN messaging_profile mp ON mp."userId"=me.id
    LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId"
    LEFT JOIN "user" owner ON owner.id=oi."userId"
    LEFT JOIN messaging_profile op ON op."userId"=owner.id
    LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=$2
    ${capacityCounted ? `LEFT JOIN LATERAL (SELECT count(*)::int AS count FROM chat_room_member capacity_member
      WHERE capacity_member."roomId"=r.id AND capacity_member."membershipStatus"='active'
        AND capacity_member."leftAt" IS NULL) capacity ON true` : ""}`;
  let where = `r.status IN ('active','locked') AND r.audience<>'supervised'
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
  if (query) {
    // Literal strpos matches never interpret percent, underscore or backslash
    // as wildcard syntax. Every term must match an authorised public field.
    const searchable = `lower(${normalizedDirectorySql(`concat_ws(' ',r.name,r.description,r.subject,r."educationLevel",CASE WHEN r."ownershipType"='tutor' THEN ${hostName} ELSE NULL END)`)})`;
    where += ` AND ($5::text[] IS NULL OR NOT EXISTS (SELECT 1 FROM unnest($5::text[]) AS search_term(value)
      WHERE strpos(${searchable},lower(search_term.value))=0))
      AND ($6::text IS NULL OR lower(${normalizedDirectorySql("r.subject")})=lower($6))
      AND ($7::text IS NULL OR lower(${normalizedDirectorySql('r."educationLevel"')})=lower($7))
      AND ($8::text IS NULL OR r.visibility=$8)
      AND ($9::text IS NULL OR CASE WHEN $9='joined' THEN
        (mine."membershipStatus"='active' AND mine."leftAt" IS NULL) IS TRUE
        ELSE (mine."membershipStatus"='active' AND mine."leftAt" IS NULL) IS NOT TRUE END)
      AND ($10::text IS NULL OR ${capacityCounted
        ? `r.status='active' AND capacity.count${query.availability === "available" ? "<" : ">="}r."maxMembers"`
        : `r.status='locked'`})`;
  }
  const sort = effectiveDirectorySort({ ...query, tab });
  return { from, where, capacityCounted, key: sort.startsWith("name_") ? 'r.name COLLATE "C"' : 'r."createdAt"', direction: sort === "oldest" || sort === "name_asc" ? "ASC" : "DESC" };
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
        const fingerprint = directoryQueryFingerprint(query);
        const cursor = query.cursor ? codec().decode(scope, query.tab, query.cursor, fingerprint) : null;
        const { from, where, key, direction, capacityCounted } = directorySelectionSql(query.tab, query);
        const nameSort = effectiveDirectorySort(query).startsWith("name_");
        const revision = `md5(jsonb_build_array(r.id::text,${nameSort ? "r.name" : utc(key)})::text)`;
        const comparator = direction === "ASC" ? ">" : "<";
        const rows = (await tx.client.query<{
          room: SummaryRow | null; cursorRevision: string | null; anchorRevision: string | null;
        }>(`WITH anchor AS (
          SELECT ${key} AS key,r.id,${revision} AS revision ${from}
          WHERE ${where} AND r.id=$3::uuid
        ), selected AS MATERIALIZED (
          SELECT ${summaryColumns},${key} AS "sortKey",${revision} AS "cursorRevision"${capacityCounted ? ',capacity.count AS "capacityCount"' : ""}
          ${from} WHERE ${where}
            AND ($3::uuid IS NULL OR (${key},r.id)${comparator}(SELECT key,id FROM anchor))
          ORDER BY ${key} ${direction},r.id ${direction} LIMIT $4
        ) SELECT CASE WHEN selected.id IS NULL THEN NULL ELSE
          (to_jsonb(selected)-'sortKey'-'cursorRevision'-'capacityCount') || jsonb_build_object('activeMembers',${capacityCounted ? 'selected."capacityCount"' : "members.count"})
          END AS room,selected."cursorRevision",(SELECT revision FROM anchor) AS "anchorRevision"
        FROM (SELECT 1) guard LEFT JOIN selected ON true
        ${capacityCounted ? "" : `LEFT JOIN LATERAL (SELECT count(*)::int AS count FROM chat_room_member m
          WHERE m."roomId"=selected.id AND m."membershipStatus"='active' AND m."leftAt" IS NULL) members ON true`}
        ORDER BY selected."sortKey" ${nameSort ? 'COLLATE "C"' : ""} ${direction},selected.id ${direction}`,
        [tx.actor.userId, tx.actor.identityId, cursor?.id ?? null, directoryRoomPageSize + 1, ...directoryQuerySqlValues(query)])).rows;
        if (cursor && rows[0]?.anchorRevision !== cursor.revision) throw new ChatRoomError("INVALID_INPUT");
        const returned = rows.filter((row): row is typeof row & { room: SummaryRow; cursorRevision: string } => row.room !== null && row.cursorRevision !== null);
        const selected = returned.slice(0, directoryRoomPageSize), last = selected.at(-1);
        return {
          items: selected.map(row => projectDirectoryRoomSummary(row.room)),
          nextCursor: returned.length > directoryRoomPageSize && last
            ? codec().encode(scope, query.tab, { id: last.room.id, revision: last.cursorRevision }, fingerprint) : null,
        };
      });
    },

    getFilterOptions(actor: TrustedMessagingActor, input: Readonly<{ tab?: DirectorySection }> = {}): Promise<DirectoryFilterOptions> {
      validateRoomFields(input, ["tab"]);
      const query = validateDirectoryQuery(input);
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        requireEligible(tx);
        const { from, where } = directorySelectionSql(query.tab);
        const result = (await tx.client.query<{ kind: "subject" | "level"; label: string }>(`WITH eligible AS MATERIALIZED (
          SELECT ${normalizedDirectorySql("r.subject")} AS subject,${normalizedDirectorySql('r."educationLevel"')} AS level
          ${from} WHERE ${where}
        ) SELECT kind,label FROM (SELECT 'subject' AS kind,label FROM (
          SELECT min(subject COLLATE "C") AS label FROM eligible WHERE subject<>'' GROUP BY lower(subject)
          ORDER BY lower(subject) COLLATE "C" LIMIT $3
        ) subjects UNION ALL SELECT 'level' AS kind,label FROM (
          SELECT min(level COLLATE "C") AS label FROM eligible WHERE level<>'' GROUP BY lower(level)
          ORDER BY lower(level) COLLATE "C" LIMIT $3
        ) levels) option_values ORDER BY kind,lower(label) COLLATE "C",label COLLATE "C"`, [tx.actor.userId, tx.actor.identityId, directoryFilterOptionLimit + 1])).rows;
        const subjects = result.filter(row => row.kind === "subject").map(row => row.label);
        const levels = result.filter(row => row.kind === "level").map(row => row.label);
        return { subjects: subjects.slice(0, directoryFilterOptionLimit), levels: levels.slice(0, directoryFilterOptionLimit),
          subjectsTruncated: subjects.length > directoryFilterOptionLimit, levelsTruncated: levels.length > directoryFilterOptionLimit };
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
