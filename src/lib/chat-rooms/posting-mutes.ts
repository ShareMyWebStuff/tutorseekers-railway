import type { PoolClient } from "pg";
import { postingMuteDurations, type PostingMuteAction, type PostingMuteDuration, type PostingMuteStatus } from "../../../shared/chat-room-posting-mutes";
import type { ManagedMemberReasonCode } from "../../../shared/chat-room-member-management";
import { managedMemberReasonCodes } from "../../../shared/chat-room-member-management";
import { canManageRoomPostingMute, resolveRoomModerationAuthority } from "./permissions";
import { loadMember, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type RoomRestrictionAuthority } from "./types";

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const postingMuteDurationSeconds: Readonly<Record<PostingMuteDuration, number | null>> = Object.freeze({
  "5_minutes": 300, "15_minutes": 900, "1_hour": 3600, "8_hours": 28800, "24_hours": 86400, "7_days": 604800, indefinite: null,
});
export type PostingMuteLayer = Readonly<{
  roomId: string; identityId: string; authority: RoomRestrictionAuthority; imposedByIdentityId: string;
  imposedAt: string; expiresAt: string | null; revokedAt: string | null; version: string; active: boolean;
}>;

/** One clock sample and one indexed set lookup, including unmuted candidates.
 * Callers expose only their permitted identity/status projection. */
export async function loadPostingMuteStates(client: PoolClient, roomId: string, identityIds: readonly string[]): Promise<Map<string, PostingMuteStatus>> {
  if (!identityIds.length) return new Map();
  const rows = (await client.query<PostingMuteStatus & { identityId: string }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now),
    targets AS (SELECT DISTINCT unnest($2::uuid[]) AS id)
    SELECT targets.id AS "identityId",count(mute."identityId")>0 AS muted,
      CASE WHEN bool_or(mute."expiresAt" IS NULL AND mute."identityId" IS NOT NULL) THEN NULL ELSE ${utc('max(mute."expiresAt")')} END AS "expiresAt",
      ${utc('moment.now')} AS "serverNow"
    FROM targets CROSS JOIN moment LEFT JOIN chat_room_posting_mute mute
      ON mute."roomId"=$1 AND mute."identityId"=targets.id AND mute."revokedAt" IS NULL
      AND (mute."expiresAt" IS NULL OR mute."expiresAt">moment.now)
    GROUP BY targets.id,moment.now`, [roomId, [...identityIds]])).rows;
  return new Map(rows.map(({ identityId, ...status }) => [identityId, status]));
}

export async function loadPostingMuteLayers(client: PoolClient, roomId: string, identityId: string): Promise<readonly PostingMuteLayer[]> {
  return (await client.query<PostingMuteLayer>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now)
    SELECT "roomId","identityId",authority,"imposedByIdentityId",${utc('"imposedAt"')} AS "imposedAt",${utc('"expiresAt"')} AS "expiresAt",
      ${utc('"revokedAt"')} AS "revokedAt",version::text,"revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt">moment.now) AS active
    FROM chat_room_posting_mute CROSS JOIN moment WHERE "roomId"=$1 AND "identityId"=$2 ORDER BY authority`, [roomId, identityId])).rows;
}

export function effectivePostingMute(layers: readonly PostingMuteLayer[], now: number): PostingMuteStatus {
  const active = layers.filter(layer => layer.revokedAt === null && (layer.expiresAt === null || Date.parse(layer.expiresAt)>now));
  return { muted: active.length>0, expiresAt: active.some(layer => layer.expiresAt===null) ? null
    : active.reduce<string | null>((latest, layer) => latest===null || Date.parse(layer.expiresAt!)>Date.parse(latest) ? layer.expiresAt : latest, null), serverNow: new Date(now).toISOString() };
}

export type PostingMuteMutation = Readonly<{
  identityId: string; action: PostingMuteAction; authority: RoomRestrictionAuthority; expectedMuteVersion: string | null;
  expectedGeneration: string; expectedVersion: string; expectedAdmission: string; duration?: PostingMuteDuration;
  clientActionId: string; requestFingerprint: string; reasonCode: ManagedMemberReasonCode; notes?: string;
  expectedMuteRevision?: string;
}>;

export const postingMuteRevision = (layers: readonly PostingMuteLayer[]) => layers.map(layer=>`${layer.authority}:${layer.version}`).sort().join("|");

/** The caller has already locked current target accounts through the canonical
 * transaction. This repeats current authority and all lifecycle/mute fences. */
export async function mutatePostingMuteInTransaction(tx: ChatRoomTransaction, input: PostingMuteMutation): Promise<Readonly<{ idempotent: boolean; outcome: "muted" | "extended" | "revoked" }>> {
  const roomId = tx.context.room?.id;
  if (!roomId) throw new ChatRoomError("NOT_AUTHORIZED");
  const target = await loadMember(tx.client, roomId, input.identityId);
  const permission = canManageRoomPostingMute(tx.context, target, input);
  if (!permission.allowed) throw new ChatRoomError("NOT_AUTHORIZED", permission.reason);
  const authority = resolveRoomModerationAuthority(tx.context);
  if (!authority.allowed || authority.authority === "room_member") throw new ChatRoomError("NOT_AUTHORIZED");
  const account = (await tx.client.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1 FOR SHARE', [input.identityId])).rows[0];
  if (!account?.userId || tx.account(account.userId)?.identityId !== input.identityId || tx.account(account.userId)?.role === "admin") throw new ChatRoomError("NOT_AUTHORIZED");
  if (!managedMemberReasonCodes.includes(input.reasonCode) || input.reasonCode === "safeguarding_concern" && authority.authority !== "platform_admin"
    || input.notes !== undefined && (!input.notes.trim() || [...input.notes].length>2000 || /\u0000|[\uD800-\uDFFF]/u.test(input.notes))
    || input.reasonCode === "other" && !input.notes?.trim()) throw new ChatRoomError("INVALID_INPUT");
  if (input.action !== "revoke" && (!input.duration || !postingMuteDurations.includes(input.duration))
    || input.action === "revoke" && input.duration !== undefined) throw new ChatRoomError("INVALID_INPUT");
  const outcome = ({ mute: "muted", extend: "extended", revoke: "revoked" } as const)[input.action];
  const existingReceipt = (await tx.client.query<{ requestFingerprint: string; postingMuteVersion: string; resultingGeneration: string; resultingVersion: string; resultingAdmission: string }>(`SELECT "requestFingerprint","postingMuteVersion"::text,"resultingGeneration"::text,"resultingVersion"::text,${utc('"resultingAdmission"')} AS "resultingAdmission"
    FROM chat_room_member_moderation_operation WHERE "actorIdentityId"=$1 AND "clientActionId"=$2`, [tx.actor.identityId, input.clientActionId])).rows[0];
  const layers = await loadPostingMuteLayers(tx.client, roomId, input.identityId), layer = layers.find(value => value.authority===input.authority);
  if (existingReceipt) {
    if (existingReceipt.requestFingerprint!==input.requestFingerprint || layer?.version!==existingReceipt.postingMuteVersion
      || target!.membershipGeneration!==existingReceipt.resultingGeneration || target!.version!==existingReceipt.resultingVersion || target!.joinedAt!==existingReceipt.resultingAdmission) throw new ChatRoomError("CONFLICT");
    return { idempotent: true, outcome };
  }
  if (target!.membershipGeneration!==input.expectedGeneration || target!.version!==input.expectedVersion || target!.joinedAt!==input.expectedAdmission
    || (layer?.version??null)!==input.expectedMuteVersion || input.expectedMuteRevision!==undefined && postingMuteRevision(layers)!==input.expectedMuteRevision) throw new ChatRoomError("CONFLICT");
  if (input.action === "mute" && layer?.active || input.action!=="mute" && !layer?.active) throw new ChatRoomError("CONFLICT");
  const before = (await loadPostingMuteStates(tx.client, roomId, [input.identityId])).get(input.identityId)!;
  const seconds = input.duration ? postingMuteDurationSeconds[input.duration] : null;
  if (input.action === "extend" && (layer!.expiresAt===null || seconds!==null
    && Date.parse(layer!.expiresAt!)>=Date.parse(before.serverNow)+seconds*1000)) throw new ChatRoomError("INVALID_INPUT");
  if (input.action === "revoke") {
    await tx.client.query('UPDATE chat_room_posting_mute SET "revokedByIdentityId"=$4 WHERE "roomId"=$1 AND "identityId"=$2 AND authority=$3', [roomId, input.identityId, input.authority, tx.actor.identityId]);
  } else {
    await tx.client.query(`INSERT INTO chat_room_posting_mute ("roomId","identityId",authority,"imposedByIdentityId","expiresAt","reasonCode")
      VALUES ($1,$2,$3,$4,CASE WHEN $5::int IS NULL THEN NULL ELSE clock_timestamp()+make_interval(secs=>$5::int) END,$6)
      ON CONFLICT ("roomId","identityId",authority) DO UPDATE SET "imposedByIdentityId"=EXCLUDED."imposedByIdentityId","expiresAt"=EXCLUDED."expiresAt","reasonCode"=EXCLUDED."reasonCode","revokedAt"=NULL,"revokedByIdentityId"=NULL`,
      [roomId, input.identityId, input.authority, tx.actor.identityId, seconds, input.reasonCode]);
  }
  const after = (await loadPostingMuteStates(tx.client, roomId, [input.identityId])).get(input.identityId)!;
  const updated = (await loadPostingMuteLayers(tx.client, roomId, input.identityId)).find(value=>value.authority===input.authority)!;
  const eventType = ({ mute: "posting_mute_applied", extend: "posting_mute_extended", revoke: "posting_mute_revoked" } as const)[input.action];
  const audit = (await tx.client.query<{ id: string }>('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","targetIdentityId","eventType",metadata) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id',
    [roomId, tx.actor.identityId, input.identityId, eventType, JSON.stringify({ authority: authority.authority })])).rows[0];
  await tx.client.query(`INSERT INTO chat_room_member_moderation_operation
    ("roomId","targetIdentityId","actorIdentityId",authority,action,"reasonCode","protectedNotes","clientActionId","requestFingerprint","restrictionAuthority",
     "previousStatus","resultingStatus","previousGeneration","resultingGeneration","previousVersion","resultingVersion","resultingRestrictionRevision","resultingAdmission","auditIds",
     "postingMuteVersion","previousPostingMute","resultingPostingMute","durationOption","postingMuteExpiresAt")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12::bigint,$12::bigint,$13::bigint,$13::bigint,$14::bigint,$15::timestamptz,$16::uuid[],$17::bigint,$18::jsonb,$19::jsonb,$20,$21::timestamptz)`,
    [roomId, input.identityId, tx.actor.identityId, authority.authority, eventType, input.reasonCode, input.notes??null, input.clientActionId, input.requestFingerprint, input.authority,
      target!.membershipStatus, target!.membershipGeneration, target!.version, target!.restrictionRevision, target!.joinedAt, [audit.id], updated.version,
      JSON.stringify({ muted: before.muted, expiresAt: before.expiresAt }), JSON.stringify({ muted: after.muted, expiresAt: after.expiresAt }), input.duration??null, updated.expiresAt]);
  return { idempotent: false, outcome };
}
