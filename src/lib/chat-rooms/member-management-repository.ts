import type { Pool } from "pg";
import type { ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery, ManagedMemberSummary, MemberManagementAuthority, MemberManagementRoom } from "../../../shared/chat-room-member-management";
import { roomPresenceDisplayName } from "../../../shared/room-occupancy";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomWorkflowTokenCodec } from "./invitation-token";
import { requireMemberManagementAuthority, projectManagedMemberRestrictions } from "./member-management-policy";
import { managedMemberQueryFingerprint, validateManagedMemberQuery, validateManagedMemberTarget } from "./member-management-validation";
import { loadRestrictions, unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoomMember } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };
const unavailable = (): never => { throw new ChatRoomError("NOT_AUTHORIZED", "ROOM_UNAVAILABLE"); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
type MemberRow = Pick<ChatRoomMember, "identityId" | "membershipStatus" | "joinedAt" | "leftAt" | "membershipGeneration" | "restrictionRevision" | "version"> & Readonly<{
  displayName: string; roomRole: ManagedMemberSummary["roomRole"];
}>;

// Names use the existing approved bounded roster projection, including contact
// label protection. Search and ordering apply to this label, never an email or
// the original account label concealed behind a generic presentation.
// PostgreSQL's printable class excludes unassigned/control scalars. Explicit
// format/private-use ranges also exclude non-visible identity-search material
// that JavaScript's canonical roster \p{C} projection removes.
const concealedNameCharacters = "[^[:print:]]|[\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\u{110bd}\u{110cd}\u{13430}-\u{1343f}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0001}\u{e0020}-\u{e007f}\ue000-\uf8ff\u{f0000}-\u{ffffd}\u{100000}-\u{10fffd}]";
const nameWhitespace = "[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+";
const normalizedName = `left(btrim(regexp_replace(regexp_replace(normalize(left(COALESCE(u.name,''),1000),NFC),'${concealedNameCharacters}','','g'),'${nameWhitespace}',' ','g')),100)`;
const displayNameSql = `CASE WHEN u.id IS NULL THEN 'Former member'
  WHEN ${normalizedName}='' OR ${normalizedName} ~* '@|https?://|www\\.|([0-9][[:space:]().+\\-]*){7}' THEN 'Room member'
  ELSE ${normalizedName} END`;

/** All discovery paths use this same room-scoped bilateral concealment before
 * filters, aggregates and LIMIT. Existing known-target internal CAS metadata is
 * deliberately separate and is not a user directory or a dashboard bypass. */
export const memberManagementVisibleSql = `SELECT m."identityId",${displayNameSql} AS "displayName",
  CASE WHEN m."identityId"=r."ownerIdentityId" THEN 'owner' ELSE m."membershipRole" END AS "roomRole",
  m."membershipStatus",${utc('m."joinedAt"')} AS "joinedAt",${utc('m."leftAt"')} AS "leftAt",
  m."membershipGeneration"::text,m."restrictionRevision"::text,m.version::text
  FROM chat_room_member m JOIN chat_room r ON r.id=m."roomId"
  JOIN messaging_identity i ON i.id=m."identityId" LEFT JOIN "user" u ON u.id=i."userId"
  WHERE m."roomId"=$1 AND ${unblockedIdentityPredicate('m."identityId"', '$2::uuid')}
    AND ($3::boolean OR (u.role IS DISTINCT FROM 'admin'
      AND ($4::text<>'room_moderator' OR m."identityId" IS DISTINCT FROM r."ownerIdentityId")))`;

function roomProjection(tx: ChatRoomTransaction, authority: MemberManagementAuthority): MemberManagementRoom {
  const room = tx.context.room ?? unavailable();
  return { id: room.id, name: room.name, status: room.status, maxMembers: room.maxMembers, authority };
}

function authorityScope(tx: ChatRoomTransaction, authority: MemberManagementAuthority): string {
  const membership = tx.context.membership;
  return JSON.stringify(["member-management-v1", tx.context.room!.id, tx.actor.identityId, tx.actor.role, authority,
    membership?.membershipGeneration ?? null, membership?.version ?? null, tx.context.room!.version]);
}

export function createMemberManagementRepository(pool: Pick<Pool, "connect">, options: Readonly<{ cursorSecret?: string }> = {}) {
  validateRoomFields(options, ["cursorSecret"]);
  const codec = () => createRoomWorkflowTokenCodec(options.cursorSecret ?? process.env.BETTER_AUTH_SECRET ?? "");
  const memberReference = (actor: TrustedMessagingActor, scope: string, row: MemberRow) => codec().encode(actor, scope, "managed-member-reference", {
    identityId: row.identityId, generation: row.membershipGeneration, admission: row.joinedAt, restriction: row.restrictionRevision, version: row.version,
  });
  const memberProjection = (actor: TrustedMessagingActor, scope: string, row: MemberRow, reference?: string): ManagedMemberSummary => ({
    memberRef: reference ?? memberReference(actor, scope, row), displayName: row.displayName === "Former member" ? "Former member" : roomPresenceDisplayName(row.displayName),
    roomRole: row.roomRole, membershipStatus: row.membershipStatus, joinedAt: row.joinedAt,
  });
  return Object.freeze({
    getMemberManagementAccess(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<MemberManagementRoom> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => roomProjection(tx, requireMemberManagementAuthority(tx.context)));
    },

    listManagedMembers(actor: TrustedMessagingActor, input: ManagedMemberQuery): Promise<ManagedMemberPage> {
      const query = validateManagedMemberQuery(input);
      return withChatRoomTransaction(pool, actor, { roomId: query.roomId }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        const fingerprint = managedMemberQueryFingerprint(query);
        let anchorId: string | null = null, anchorRevision: string | null = null;
        if (query.cursor) {
          try {
            const cursor = codec().decode(actor, scope, "managed-member-page", query.cursor);
            if (Object.keys(cursor).sort().join(",") !== "criteria,identityId,revision" || cursor.criteria !== fingerprint || !cursor.identityId || !cursor.revision || !/^[a-f0-9]{32}$/.test(cursor.revision)) return invalid();
            anchorId = validateRoomUuid(cursor.identityId); anchorRevision = cursor.revision;
          } catch { return invalid(); }
        }
        const byName = query.sort === "name_asc" || query.sort === "name_desc";
        const key = byName ? '"displayName" COLLATE "C"' : '"joinedAt"';
        const direction = query.sort === "name_asc" || query.sort === "oldest" ? "ASC" : "DESC", comparator = direction === "ASC" ? ">" : "<";
        const revision = `md5(jsonb_build_array("identityId"::text,"displayName","joinedAt","membershipStatus","roomRole","membershipGeneration",version,"restrictionRevision")::text)`;
        const rows = (await tx.client.query<{
          member: MemberRow | null; revision: string | null; anchorRevision: string | null;
          summary: ManagedMemberPage["summary"];
        }>(`WITH visible AS MATERIALIZED (${memberManagementVisibleSql}), filtered AS MATERIALIZED (
          SELECT *,${revision} AS revision FROM visible
          WHERE ($5::text IS NULL OR strpos(lower("displayName"),lower($5))>0)
            AND ($6::text IS NULL OR "membershipStatus"=$6) AND ($7::text IS NULL OR "roomRole"=$7)
        ), anchor AS (SELECT ${key} AS key,"identityId",revision FROM filtered WHERE "identityId"=$8::uuid),
        selected AS (SELECT * FROM filtered WHERE ($8::uuid IS NULL OR (${key},"identityId")${comparator}(SELECT key,"identityId" FROM anchor))
          ORDER BY ${key} ${direction},"identityId" ${direction} LIMIT $9),
        counts AS (SELECT jsonb_build_object('total',count(*)::int,'active',count(*) FILTER (WHERE "membershipStatus"='active')::int,
          'left',count(*) FILTER (WHERE "membershipStatus"='left')::int,'restricted',count(*) FILTER (WHERE "membershipStatus"='restricted')::int,
          'removed',count(*) FILTER (WHERE "membershipStatus"='removed')::int,'banned',count(*) FILTER (WHERE "membershipStatus"='banned')::int) AS summary FROM filtered)
        SELECT CASE WHEN selected."identityId" IS NULL THEN NULL ELSE to_jsonb(selected)-'revision' END AS member,
          selected.revision,(SELECT revision FROM anchor) AS "anchorRevision",counts.summary
        FROM counts LEFT JOIN selected ON true ORDER BY selected.${byName ? '"displayName" COLLATE "C"' : '"joinedAt"'} ${direction},selected."identityId" ${direction}`,
        [query.roomId, tx.actor.identityId, authority === "platform_admin", authority, query.search ?? null, query.status ?? null, query.role ?? null, anchorId, query.limit + 1])).rows;
        if (query.cursor && rows[0]?.anchorRevision !== anchorRevision) return invalid();
        const returned = rows.filter((row): row is typeof row & { member: MemberRow; revision: string } => row.member !== null && row.revision !== null);
        const selected = returned.slice(0, query.limit), last = selected.at(-1);
        return {
          room: roomProjection(tx, authority), summary: rows[0].summary,
          items: selected.map(row => memberProjection(actor, scope, row.member)),
          nextCursor: returned.length > query.limit && last ? codec().encode(actor, scope, "managed-member-page", { criteria: fingerprint, identityId: last.member.identityId, revision: last.revision }) : null,
        };
      });
    },

    getManagedMember(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; memberRef: string }>): Promise<ManagedMemberDetail> {
      const target = validateManagedMemberTarget(input);
      return withChatRoomTransaction(pool, actor, { roomId: target.roomId }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        let reference: ReturnType<ReturnType<typeof createRoomWorkflowTokenCodec>["decode"]>;
        try { reference = codec().decode(actor, scope, "managed-member-reference", target.memberRef); } catch { return unavailable(); }
        if (Object.keys(reference).sort().join(",") !== "admission,generation,identityId,restriction,version" || !reference.identityId) return unavailable();
        let identityId: string;
        try { identityId = validateRoomUuid(reference.identityId); } catch { return unavailable(); }
        const row = (await tx.client.query<MemberRow>(`${memberManagementVisibleSql} AND m."identityId"=$5::uuid`,
          [target.roomId, tx.actor.identityId, authority === "platform_admin", authority, identityId])).rows[0];
        if (!row || row.membershipGeneration !== reference.generation || row.joinedAt !== reference.admission || row.restrictionRevision !== reference.restriction || row.version !== reference.version) return unavailable();
        const layers = await loadRestrictions(tx.client, target.roomId, row.identityId);
        return { ...memberProjection(actor, scope, row, target.memberRef), leftAt: row.leftAt, ...projectManagedMemberRestrictions(authority, layers) };
      });
    },
  });
}
