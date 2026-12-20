import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { managedMemberReasonCodes, type ManagedMemberAction, type ManagedMemberActionCapability, type ManagedMemberActionInput, type ManagedMemberActionResult, type ManagedMemberActionReview, type ManagedMemberDetail, type ManagedMemberPage, type ManagedMemberQuery, type ManagedMemberSummary, type MemberManagementAuthority, type MemberManagementRoom } from "../../../shared/chat-room-member-management";
import { roomPresenceDisplayName } from "../../../shared/room-occupancy";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomWorkflowTokenCodec } from "./invitation-token";
import { requireMemberManagementAuthority, projectManagedMemberRestrictions } from "./member-management-policy";
import { managedMemberQueryFingerprint, validateManagedMemberActionInput, validateManagedMemberQuery, validateManagedMemberTarget } from "./member-management-validation";
import { loadMember, loadRestrictions, unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { canChangeMembership, canClearMembershipRestriction, canManageRoomPostingMute } from "./permissions";
import { assertMembershipRestorationInTransaction, changeMembershipInTransaction, clearMembershipRestrictionInTransaction, removeDeletedMemberInTransaction } from "./repository";
import { ChatRoomError, roomModerationAuthorities, roomRestrictionAuthorities, type ChatRoomMember, type ChatRoomRestriction, type RoomRestrictionAuthority } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";
import { postingMuteDurations, type PostingMuteStatus, type PostingMuteAction, type ManagedPostingMuteCapability, type ManagedPostingMuteReview, type ManagedPostingMuteInput, type ManagedPostingMuteResult } from "../../../shared/chat-room-posting-mutes";
import { loadPostingMuteStates, loadPostingMuteLayers, mutatePostingMuteInTransaction, postingMuteRevision, type PostingMuteLayer } from "./posting-mutes";
import { validateManagedPostingMuteInput } from "./member-posting-validation";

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

function roomProjection(tx: ChatRoomTransaction, authority: MemberManagementAuthority, postingMutesEnabled = false): MemberManagementRoom {
  const room = tx.context.room ?? unavailable();
  return { id: room.id, name: room.name, status: room.status, maxMembers: room.maxMembers, authority, ...(postingMutesEnabled ? { postingMutesEnabled: true } : {}) };
}

function authorityScope(tx: ChatRoomTransaction, authority: MemberManagementAuthority): string {
  const membership = tx.context.membership;
  return JSON.stringify(["member-management-v1", tx.context.room!.id, tx.actor.identityId, tx.actor.role, authority,
    membership?.membershipGeneration ?? null, membership?.version ?? null, tx.context.room!.version]);
}

export function createMemberManagementRepository(pool: Pick<Pool, "connect">, options: Readonly<{ cursorSecret?: string; postingMutesEnabled?: boolean }> = {}) {
  validateRoomFields(options, ["cursorSecret", "postingMutesEnabled"]);
  const postingMutesEnabled = options.postingMutesEnabled ?? process.env.CHAT_ROOM_POSTING_MUTES_ENABLED === "true";
  if (typeof postingMutesEnabled !== "boolean") return invalid();
  const codec = () => createRoomWorkflowTokenCodec(options.cursorSecret ?? process.env.BETTER_AUTH_SECRET ?? "");
  const memberReference = (actor: TrustedMessagingActor, scope: string, row: MemberRow) => codec().encode(actor, scope, "managed-member-reference", {
    identityId: row.identityId, generation: row.membershipGeneration, admission: row.joinedAt, restriction: row.restrictionRevision, version: row.version,
  });
  const memberProjection = (actor: TrustedMessagingActor, scope: string, row: MemberRow, reference?: string): ManagedMemberSummary => ({
    memberRef: reference ?? memberReference(actor, scope, row), displayName: row.displayName === "Former member" ? "Former member" : roomPresenceDisplayName(row.displayName),
    roomRole: row.roomRole, membershipStatus: row.membershipStatus, joinedAt: row.joinedAt,
  });
  const decodeReference = (actor: TrustedMessagingActor, scope: string, reference: string) => {
    const value = codec().decode(actor, scope, "managed-member-reference", reference);
    if (Object.keys(value).sort().join(",") !== "admission,generation,identityId,restriction,version" || !value.identityId) return unavailable();
    validateRoomUuid(value.identityId); return value;
  };
  const sameReference = (row: MemberRow, value: ReturnType<typeof decodeReference>) => row.identityId === value.identityId
    && row.membershipGeneration === value.generation && row.joinedAt === value.admission && row.restrictionRevision === value.restriction && row.version === value.version;
  const visibleTarget = async (tx: ChatRoomTransaction, authority: MemberManagementAuthority, identityId: string) =>
    (await tx.client.query<MemberRow>(`${memberManagementVisibleSql} AND m."identityId"=$5::uuid`,
      [tx.context.room!.id, tx.actor.identityId, authority === "platform_admin", authority, identityId])).rows[0] ?? unavailable();
  const detailProjection = (actor: TrustedMessagingActor, scope: string, authority: MemberManagementAuthority, row: MemberRow, layers: readonly ChatRoomRestriction[], reference?: string): ManagedMemberDetail =>
    ({ ...memberProjection(actor, scope, row, reference), leftAt: row.leftAt, ...projectManagedMemberRestrictions(authority, layers) });
  // Action authorization is always recalculated from the canonical complete
  // member/layer snapshot. Tokens contain fences, never permission decisions.
  const reviewProjection = async (actor: TrustedMessagingActor, tx: ChatRoomTransaction, authority: MemberManagementAuthority, row: MemberRow,
    member: ChatRoomMember, layers: readonly ChatRoomRestriction[], targetUserId: string | null, reference?: string): Promise<ManagedMemberActionReview> => {
    const scope = authorityScope(tx, authority), actions: ManagedMemberActionCapability[] = [];
    const active = layers.filter(layer => layer.active), self = row.identityId === tx.actor.identityId;
    const token = (action: ManagedMemberAction, layer?: ChatRoomRestriction) => codec().encode(actor, tx.context.room!.id, "managed-member-operation", {
      identityId: row.identityId, generation: row.membershipGeneration, admission: row.joinedAt, restriction: row.restrictionRevision, version: row.version,
      managerScope: scope, action, layerAuthority: layer?.authority ?? null, layerVersion: layer?.version ?? null,
    });
    let restorationAllowed = false;
    if (!self && targetUserId !== null && member.membershipStatus !== "active") {
      const target = tx.account(targetUserId) ?? unavailable();
      try { await assertMembershipRestorationInTransaction(tx, target); restorationAllowed = true; }
      catch (error) { if (!(error instanceof ChatRoomError)) throw error; }
    }
    if (!self) {
      for (const [action, status] of [["remove", "removed"], ["restrict", "restricted"], ["ban", "banned"]] as const) {
        const own = active.find(layer => layer.authority === authority);
        if ((targetUserId !== null || action === "remove") && !(own?.restrictionStatus === status)
          && canChangeMembership(tx.context, member, { membershipStatus: status }, layers).allowed) {
          actions.push({ action, token: token(action), restoresMembership: false, remainingRestrictions: false });
        }
      }
      if (targetUserId !== null) {
        for (const layer of active) {
          if ((active.length > 1 || restorationAllowed) && canClearMembershipRestriction(tx.context, member, layers, layer.authority).allowed) {
            const restoresMembership = active.length === 1;
            actions.push({ action: restoresMembership ? "reinstate" : "clear", token: token(restoresMembership ? "reinstate" : "clear", layer),
              restrictionAuthority: layer.authority, restrictionStatus: layer.restrictionStatus, restoresMembership, remainingRestrictions: !restoresMembership });
          }
        }
        if (restorationAllowed && member.membershipStatus === "left" && !active.length && canChangeMembership(tx.context, member, { membershipStatus: "active" }, layers).allowed)
          actions.push({ action: "reinstate", token: token("reinstate"), restoresMembership: true, remainingRestrictions: false });
      }
    }
    return { detail: await withPostingStatus(tx, row.identityId, detailProjection(actor, scope, authority, row, layers, reference)), actions,
      reasonCodes: managedMemberReasonCodes.filter(reason => authority === "platform_admin" || reason !== "safeguarding_concern") };
  };
  const targetUser = async (identityId: string): Promise<string | null> => {
    const client = await pool.connect();
    try {
      const row = (await client.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1', [identityId])).rows[0];
      return row ? row.userId : unavailable();
    } finally { client.release(); }
  };
  const currentTargetUser = async (tx: ChatRoomTransaction, identityId: string, expectedUserId: string | null) => {
    const row = (await tx.client.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1 FOR SHARE', [identityId])).rows[0];
    if (!row || row.userId !== expectedUserId || expectedUserId !== null && tx.account(expectedUserId)?.identityId !== identityId) throw new ChatRoomError("CONFLICT");
    return row.userId;
  };
  // One indexed set lookup for the bounded page, never one query per member.
  const postingStatuses = async (tx: ChatRoomTransaction, identities: readonly string[]) => {
    if (!postingMutesEnabled || !identities.length) return new Map<string, PostingMuteStatus>();
    return loadPostingMuteStates(tx.client, tx.context.room!.id, identities);
  };
  const withPostingStatus = async (tx: ChatRoomTransaction, identityId: string, detail: ManagedMemberDetail): Promise<ManagedMemberDetail> => {
    const postingMute = (await postingStatuses(tx, [identityId])).get(identityId);
    return { ...detail, ...(postingMute ? { postingMute } : {}) };
  };
  const postingReviewProjection = async (actor: TrustedMessagingActor, tx: ChatRoomTransaction, authority: MemberManagementAuthority,
    row: MemberRow, member: ChatRoomMember, restrictionLayers: readonly ChatRoomRestriction[], muteLayers: readonly PostingMuteLayer[], targetUserId: string | null, reference?: string): Promise<ManagedPostingMuteReview> => {
    const scope = authorityScope(tx, authority), rank = roomModerationAuthorities.indexOf(authority), actions: ManagedPostingMuteCapability[] = [];
    const postingMute = (await postingStatuses(tx, [row.identityId])).get(row.identityId) ?? unavailable();
    const token = (action: PostingMuteAction, layerAuthority: RoomRestrictionAuthority, layer?: PostingMuteLayer) => codec().encode(actor, tx.context.room!.id, "managed-posting-mute-operation", {
      identityId: row.identityId, generation: row.membershipGeneration, admission: row.joinedAt, restriction: row.restrictionRevision, version: row.version,
      managerScope: scope, action, layerAuthority, layerVersion: layer?.version ?? null, muteRevision: postingMuteRevision(muteLayers),
    });
    if (targetUserId !== null && tx.account(targetUserId)?.role !== "admin") {
      const own = muteLayers.find(layer => layer.authority === authority);
      if (!own?.active && canManageRoomPostingMute(tx.context, member, { action: "mute", authority }).allowed)
        actions.push({ action: "mute", token: token("mute", authority, own), authority });
      for (const layer of muteLayers.filter(value => value.active)) {
        if (layer.expiresAt !== null && canManageRoomPostingMute(tx.context, member, { action: "extend", authority: layer.authority }).allowed)
          actions.push({ action: "extend", token: token("extend", layer.authority, layer), authority: layer.authority, expiresAt: layer.expiresAt });
        if (canManageRoomPostingMute(tx.context, member, { action: "revoke", authority: layer.authority }).allowed)
          actions.push({ action: "revoke", token: token("revoke", layer.authority, layer), authority: layer.authority, expiresAt: layer.expiresAt });
      }
    }
    return { detail: { ...detailProjection(actor, scope, authority, row, restrictionLayers, reference), postingMute }, postingMute,
      layers: muteLayers.filter(layer => layer.active && roomModerationAuthorities.indexOf(layer.authority) <= rank)
        .map(layer => ({ authority: layer.authority, imposedAt: layer.imposedAt, expiresAt: layer.expiresAt })),
      higherAuthorityMute: muteLayers.some(layer => layer.active && roomModerationAuthorities.indexOf(layer.authority) > rank), actions,
      reasonCodes: managedMemberReasonCodes.filter(reason => authority === "platform_admin" || reason !== "safeguarding_concern"), durations: postingMuteDurations };
  };
  return Object.freeze({
    async reviewManagedPostingMute(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; memberRef: string }>): Promise<ManagedPostingMuteReview> {
      if (!postingMutesEnabled) return unavailable();
      const target = validateManagedMemberTarget(input);
      const identityId = await withChatRoomTransaction(pool, actor, { roomId: target.roomId }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), reference = decodeReference(actor, authorityScope(tx, authority), target.memberRef);
        const row = await visibleTarget(tx, authority, reference.identityId!);
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        return row.identityId;
      });
      const targetUserId = await targetUser(identityId);
      return withChatRoomTransaction(pool, actor, { roomId: target.roomId, ...(targetUserId ? { targetUserIds: [targetUserId] } : {}) }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), reference = decodeReference(actor, authorityScope(tx, authority), target.memberRef);
        const row = await visibleTarget(tx, authority, identityId);
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        await currentTargetUser(tx, identityId, targetUserId);
        const member = await loadMember(tx.client, target.roomId, identityId) ?? unavailable();
        return postingReviewProjection(actor, tx, authority, row, member, await loadRestrictions(tx.client, target.roomId, identityId),
          await loadPostingMuteLayers(tx.client, target.roomId, identityId), targetUserId, target.memberRef);
      });
    },
    async actManagedPostingMute(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; memberRef: string; input: ManagedPostingMuteInput }>): Promise<ManagedPostingMuteResult> {
      if (!postingMutesEnabled) return unavailable();
      validateRoomFields(input, ["roomId", "memberRef", "input"]);
      const target = validateManagedMemberTarget({ roomId: input.roomId, memberRef: input.memberRef }), request = validateManagedPostingMuteInput(input.input);
      const operation = codec().decode(actor, target.roomId, "managed-posting-mute-operation", request.token);
      if (Object.keys(operation).sort().join(",") !== "action,admission,generation,identityId,layerAuthority,layerVersion,managerScope,muteRevision,restriction,version"
        || !["mute", "extend", "revoke"].includes(operation.action ?? "") || !roomRestrictionAuthorities.includes(operation.layerAuthority as RoomRestrictionAuthority)
        || !operation.identityId || operation.muteRevision === null) throw new ChatRoomError("CONFLICT");
      const identityId = validateRoomUuid(operation.identityId), action = operation.action as PostingMuteAction, layerAuthority = operation.layerAuthority as RoomRestrictionAuthority;
      const targetUserId = await targetUser(identityId);
      const requestFingerprint = createHash("sha256").update(JSON.stringify([target.memberRef, request.token, request.reasonCode, request.notes ?? "", request.duration ?? null])).digest("hex");
      return withChatRoomTransaction(pool, actor, { roomId: target.roomId, write: true, ...(targetUserId ? { targetUserIds: [targetUserId] } : {}) }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        if (scope !== operation.managerScope) throw new ChatRoomError("CONFLICT");
        const reference = decodeReference(actor, scope, target.memberRef);
        for (const field of ["identityId", "generation", "admission", "restriction", "version"] as const)
          if (reference[field] !== operation[field]) throw new ChatRoomError("CONFLICT");
        await currentTargetUser(tx, identityId, targetUserId);
        const row = await visibleTarget(tx, authority, identityId);
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        const result = await mutatePostingMuteInTransaction(tx, { identityId, action, authority: layerAuthority,
          expectedMuteVersion: operation.layerVersion, expectedMuteRevision: operation.muteRevision!, expectedGeneration: row.membershipGeneration,
          expectedVersion: row.version, expectedAdmission: row.joinedAt, clientActionId: request.clientActionId, requestFingerprint,
          reasonCode: request.reasonCode, ...(request.notes === undefined ? {} : { notes: request.notes }), ...(request.duration === undefined ? {} : { duration: request.duration }) });
        const member = await loadMember(tx.client, target.roomId, identityId) ?? unavailable();
        const review = await postingReviewProjection(actor, tx, authority, row, member, await loadRestrictions(tx.client, target.roomId, identityId),
          await loadPostingMuteLayers(tx.client, target.roomId, identityId), targetUserId, target.memberRef);
        return { ...result, review, detail: review.detail };
      });
    },
    async actManagedMember(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; memberRef: string; input: ManagedMemberActionInput }>): Promise<ManagedMemberActionResult> {
      validateRoomFields(input, ["roomId", "memberRef", "input"]);
      const target = validateManagedMemberTarget({ roomId: input.roomId, memberRef: input.memberRef }), request = validateManagedMemberActionInput(input.input);
      const operation = codec().decode(actor, target.roomId, "managed-member-operation", request.token);
      if (Object.keys(operation).sort().join(",") !== "action,admission,generation,identityId,layerAuthority,layerVersion,managerScope,restriction,version"
        || !operation.identityId || !["remove", "restrict", "ban", "clear", "reinstate"].includes(operation.action ?? "")) throw new ChatRoomError("CONFLICT");
      const identityId = validateRoomUuid(operation.identityId), action = operation.action as ManagedMemberAction;
      const targetUserId = await targetUser(identityId);
      const requestFingerprint = createHash("sha256").update(JSON.stringify([target.memberRef, request.token, request.reasonCode, request.notes ?? ""])).digest("hex");
      const outcome = (value: ManagedMemberAction): ManagedMemberActionResult["outcome"] => ({ remove: "removed", restrict: "restricted", ban: "banned", clear: "cleared", reinstate: "reinstated" } as const)[value];
      return withChatRoomTransaction(pool, actor, { roomId: target.roomId, write: true, ...(targetUserId ? { targetUserIds: [targetUserId] } : {}) }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        if (scope !== operation.managerScope) throw new ChatRoomError("CONFLICT");
        const reference = decodeReference(actor, scope, target.memberRef);
        for (const field of ["identityId", "generation", "admission", "restriction", "version"] as const)
          if (reference[field] !== operation[field]) throw new ChatRoomError("CONFLICT");
        if (identityId === tx.actor.identityId || request.reasonCode === "safeguarding_concern" && authority !== "platform_admin") return unavailable();
        await currentTargetUser(tx, identityId, targetUserId);
        const row = await visibleTarget(tx, authority, identityId), member = await loadMember(tx.client, target.roomId, identityId) ?? unavailable();
        const layers = await loadRestrictions(tx.client, target.roomId, identityId);
        const receipt = (await tx.client.query<{
          requestFingerprint: string; resultingGeneration: string; resultingVersion: string; resultingRestrictionRevision: string; resultingAdmission: string;
        }>(`SELECT "requestFingerprint","resultingGeneration"::text,"resultingVersion"::text,"resultingRestrictionRevision"::text,
          ${utc('"resultingAdmission"')} AS "resultingAdmission" FROM chat_room_member_moderation_operation
          WHERE "actorIdentityId"=$1 AND "clientActionId"=$2`, [tx.actor.identityId, request.clientActionId])).rows[0];
        if (receipt) {
          if (receipt.requestFingerprint !== requestFingerprint || row.membershipGeneration !== receipt.resultingGeneration || row.version !== receipt.resultingVersion
            || row.restrictionRevision !== receipt.resultingRestrictionRevision || row.joinedAt !== receipt.resultingAdmission) throw new ChatRoomError("CONFLICT");
          const review = await reviewProjection(actor, tx, authority, row, member, layers, targetUserId);
          return { detail: review.detail, review, idempotent: true, outcome: outcome(action), remainingRestrictions: layers.some(layer => layer.active) };
        }
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        // An issued reinstatement can lose capacity after its confirmation was
        // opened. Preserve the canonical capacity/eligibility failure instead
        // of misclassifying that recoverable race as a missing target.
        if (action === "reinstate" && targetUserId !== null) await assertMembershipRestorationInTransaction(tx, tx.account(targetUserId) ?? unavailable());
        const before = await reviewProjection(actor, tx, authority, row, member, layers, targetUserId, target.memberRef);
        const capability = before.actions.find(value => value.action === action && (value.restrictionAuthority ?? null) === operation.layerAuthority);
        if (!capability) return unavailable();
        const layer = operation.layerAuthority === null ? undefined : layers.find(value => value.active && value.authority === operation.layerAuthority);
        if ((layer?.version ?? null) !== operation.layerVersion) throw new ChatRoomError("CONFLICT");
        const auditIds: string[] = [], audited = { ...tx, auditIds };
        const fence = { roomId: target.roomId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version };
        if (action === "remove" || action === "restrict" || action === "ban") {
          if (targetUserId === null) await removeDeletedMemberInTransaction(audited, { ...fence, identityId });
          else await changeMembershipInTransaction(audited, { ...fence, userId: targetUserId, membershipStatus: ({ remove: "removed", restrict: "restricted", ban: "banned" } as const)[action] });
        } else if (layer && targetUserId !== null) {
          await clearMembershipRestrictionInTransaction(audited, { ...fence, userId: targetUserId, authority: layer.authority, expectedRestrictionVersion: layer.version });
        } else if (action === "reinstate" && targetUserId !== null && member.membershipStatus === "left") {
          await changeMembershipInTransaction(audited, { ...fence, userId: targetUserId, membershipStatus: "active" });
        } else return unavailable();
        const updated = await loadMember(tx.client, target.roomId, identityId) ?? unavailable();
        const afterRow = await visibleTarget(tx, authority, identityId), afterLayers = await loadRestrictions(tx.client, target.roomId, identityId);
        await tx.client.query(`INSERT INTO chat_room_member_moderation_operation
          ("roomId","targetIdentityId","actorIdentityId",authority,action,"reasonCode","protectedNotes","clientActionId","requestFingerprint","restrictionAuthority",
           "previousStatus","resultingStatus","previousGeneration","resultingGeneration","previousVersion","resultingVersion","resultingRestrictionRevision","resultingAdmission","auditIds")
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::bigint,$14::bigint,$15::bigint,$16::bigint,$17::bigint,$18::timestamptz,$19::uuid[])`,
          [target.roomId, identityId, tx.actor.identityId, authority, action, request.reasonCode, request.notes ?? null, request.clientActionId, requestFingerprint,
            layer?.authority ?? (action === "reinstate" ? null : authority), member.membershipStatus, updated.membershipStatus, member.membershipGeneration,
            updated.membershipGeneration, member.version, updated.version, updated.restrictionRevision, updated.joinedAt, auditIds]);
        const review = await reviewProjection(actor, tx, authority, afterRow, updated, afterLayers, targetUserId);
        return { detail: review.detail, review, idempotent: false, outcome: outcome(action), remainingRestrictions: afterLayers.some(value => value.active) };
      });
    },

    async reviewManagedMember(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; memberRef: string }>): Promise<ManagedMemberActionReview> {
      const target = validateManagedMemberTarget(input);
      const identityId = await withChatRoomTransaction(pool, actor, { roomId: target.roomId }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        const reference = decodeReference(actor, scope, target.memberRef);
        const row = await visibleTarget(tx, authority, reference.identityId!);
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        return row.identityId;
      });
      const targetUserId = await targetUser(identityId);
      return withChatRoomTransaction(pool, actor, { roomId: target.roomId, ...(targetUserId ? { targetUserIds: [targetUserId] } : {}) }, async tx => {
        const authority = requireMemberManagementAuthority(tx.context), scope = authorityScope(tx, authority);
        const reference = decodeReference(actor, scope, target.memberRef), row = await visibleTarget(tx, authority, identityId);
        if (!sameReference(row, reference)) throw new ChatRoomError("CONFLICT");
        await currentTargetUser(tx, identityId, targetUserId);
        const member = await loadMember(tx.client, target.roomId, identityId) ?? unavailable();
        const layers = await loadRestrictions(tx.client, target.roomId, identityId);
        return reviewProjection(actor, tx, authority, row, member, layers, targetUserId, target.memberRef);
      });
    },

    getMemberManagementAccess(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<MemberManagementRoom> {
      validateRoomFields(input, ["roomId"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => roomProjection(tx, requireMemberManagementAuthority(tx.context), postingMutesEnabled));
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
        const posting = await postingStatuses(tx, selected.map(row => row.member.identityId));
        return {
          room: roomProjection(tx, authority, postingMutesEnabled), summary: rows[0].summary,
          items: selected.map(row => ({ ...memberProjection(actor, scope, row.member), ...(posting.has(row.member.identityId) ? { postingMute: posting.get(row.member.identityId)! } : {}) })),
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
        return withPostingStatus(tx, identityId, { ...memberProjection(actor, scope, row, target.memberRef), leftAt: row.leftAt, ...projectManagedMemberRestrictions(authority, layers) });
      });
    },
  });
}
