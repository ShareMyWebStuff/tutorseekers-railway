import type { Pool } from "pg";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomMemberActionCodec } from "./member-action-token";
import type { MemberActionFence, RoomDepartureAction, RoomMembershipAction, RoomMembershipActionResult, RoomMembershipActions } from "./membership-types";
import { canViewMemberRoomDetails } from "./directory-policy";
import { canJoinRoom, canLeaveRoom } from "./permissions";
import { createChatRoomRepository, joinRoomInTransaction, leaveRoomInTransaction } from "./repository";
import { roomColumns, unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoom, type ChatRoomAccount, type ChatRoomMember, type RoomPolicyContext } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

export const roomMembershipRateLimits = Object.freeze({ writeDefault: 20, writeMaximum: 60 });
const unavailable = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
const memberFence = (member: ChatRoomMember | null): MemberActionFence => member && (member.membershipStatus === "active" || member.membershipStatus === "left")
  ? { status: member.membershipStatus, generation: member.membershipGeneration, version: member.version } : null;
const sameFence = (member: ChatRoomMember | null, expected: MemberActionFence) => expected === null ? member === null
  : member?.membershipStatus === expected.status && member.membershipGeneration === expected.generation && member.version === expected.version;

/** Exact one-step completion is enough to recognise the original request:
 * every departure/rejoin/restriction/role change advances both fences. It can
 * never turn an old leave into authority over a later joined generation. */
function completed(member: ChatRoomMember | null, expected: MemberActionFence, action: RoomMembershipAction): boolean {
  if (!member || member.membershipStatus !== (action === "join" ? "active" : "left")) return false;
  if (expected === null) return action === "join" && member.membershipGeneration === "0" && member.version === "0";
  return expected.status === (action === "join" ? "left" : "active")
    && BigInt(member.membershipGeneration) === BigInt(expected.generation) + BigInt(1)
    && BigInt(member.version) === BigInt(expected.version) + BigInt(1);
}

async function activeCount(tx: ChatRoomTransaction): Promise<number> {
  return (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [tx.context.room!.id])).rows[0].count;
}

export function createRoomMembershipRepository(pool: Pick<Pool, "connect">, options: Readonly<{ secret?: string; writeLimit?: number }> = {}) {
  validateRoomFields(options, ["secret", "writeLimit"]);
  const limit = options.writeLimit ?? roomMembershipRateLimits.writeDefault;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > roomMembershipRateLimits.writeMaximum) throw new ChatRoomError("INVALID_INPUT");
  const codec = () => createRoomMemberActionCodec(options.secret ?? process.env.BETTER_AUTH_SECRET ?? "");
  const core = createChatRoomRepository(pool);
  const mutate = (actor: TrustedMessagingActor, input: Readonly<{ roomId: string; token: string }>, action: RoomMembershipAction): Promise<RoomMembershipActionResult> => {
    validateRoomFields(input, ["roomId", "token"]);
    const roomId = validateRoomUuid(input.roomId);
    const expected = codec().decode(actor, roomId, action, input.token);
    if ((action === "leave" && expected?.status !== "active") || (action === "join" && expected?.status === "active")) return conflict();
    return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
      if (!tx.context.room) return unavailable();
      const current = tx.context.membership;
      if (completed(current, expected, action)) {
        if (action === "join") {
          if (!canViewMemberRoomDetails(tx.context).allowed) return unavailable();
          return { membership: "joined", idempotent: true, activeMembers: await activeCount(tx) };
        }
        return { membership: "left", idempotent: true };
      }
      if (!sameFence(current, expected)) return conflict();
      if (action === "join") {
        await joinRoomInTransaction(tx, { roomId, ...(expected ? { expectedGeneration: expected.generation } : {}) });
        return { membership: "joined", idempotent: false, activeMembers: await activeCount(tx) };
      }
      if (!expected) return conflict();
      await leaveRoomInTransaction(tx, { roomId, expectedGeneration: expected.generation, expectedVersion: expected.version });
      // Departure remains useful after all ordinary content authority is lost.
      return { membership: "left", idempotent: false };
    });
  };
  return Object.freeze({
    getRoomActions(actor: TrustedMessagingActor, input: Readonly<{ roomIds: readonly string[] }>): Promise<Readonly<Record<string, RoomMembershipActions>>> {
      validateRoomFields(input, ["roomIds"]);
      if (!Array.isArray(input.roomIds) || input.roomIds.length > 12) throw new ChatRoomError("INVALID_INPUT");
      const ids = [...new Set(input.roomIds.map(validateRoomUuid))];
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        if (!ids.length) return {};
        const rows = (await tx.client.query<{
          room: ChatRoom; membership: ChatRoomMember | null; owner: ChatRoomAccount | null; blockConflict: boolean; activeMembers: number;
        }>(`SELECT row_to_json(room_row) AS room,
          CASE WHEN mine."roomId" IS NULL THEN NULL ELSE to_jsonb(mine) || jsonb_build_object(
            'membershipGeneration',mine."membershipGeneration"::text,'version',mine.version::text,
            'restrictionRevision',mine."restrictionRevision"::text,'historyStartSequence',mine."historyStartSequence"::text,'lastReadSequence',mine."lastReadSequence"::text) END AS membership,
          CASE WHEN r."ownershipType"='platform' THEN NULL ELSE jsonb_build_object(
            'identityId',oi.id,'userId',owner.id,'role',owner.role,'ageCategory',op."ageCategory",'tutorVerificationStatus',op."tutorVerificationStatus",'messagingStatus',op."messagingStatus",
            'activeBan',(owner.id IS NULL OR (owner.banned IS TRUE AND (owner."banExpires" IS NULL OR owner."banExpires">clock_timestamp())))) END AS owner,
          (r."ownerIdentityId" IS NOT NULL AND NOT (${unblockedIdentityPredicate('r."ownerIdentityId"', '$2')})) AS "blockConflict",
          (SELECT count(*)::int FROM chat_room_member c WHERE c."roomId"=r.id AND c."membershipStatus"='active') AS "activeMembers"
          FROM chat_room r CROSS JOIN LATERAL (SELECT ${roomColumns}) room_row
          LEFT JOIN chat_room_member mine ON mine."roomId"=r.id AND mine."identityId"=$2
          LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
          LEFT JOIN messaging_profile op ON op."userId"=owner.id WHERE r.id=ANY($1::uuid[])`, [ids, tx.actor.identityId])).rows;
        const result: Record<string, RoomMembershipActions> = {};
        for (const row of rows) {
          const context: RoomPolicyContext = { ...tx.context, room: row.room, membership: row.membership, owner: row.owner, blockConflict: row.blockConflict };
          if (!canViewMemberRoomDetails(context).allowed) continue;
          const fence = memberFence(row.membership);
          const owner = row.room.ownershipType === "tutor" && row.room.ownerIdentityId === tx.actor.identityId;
          result[row.room.id] = {
            joinToken: canJoinRoom(context).allowed && row.activeMembers < row.room.maxMembers ? codec().encode(actor, row.room.id, "join", fence) : null,
            leaveToken: canLeaveRoom(context).allowed ? codec().encode(actor, row.room.id, "leave", fence) : null,
            moderator: row.membership?.membershipRole === "moderator", requiresInvitation: row.room.visibility !== "public", owner,
          };
        }
        return result;
      });
    },
    async getDepartureAction(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<RoomDepartureAction> {
      const membership = await core.getMembershipForDeparture(actor, input);
      return { leaveToken: codec().encode(actor, membership.roomId, "leave", { status: "active", generation: membership.membershipGeneration, version: membership.version }), moderator: membership.membershipRole === "moderator" };
    },
    join: (actor: TrustedMessagingActor, input: Readonly<{ roomId: string; token: string }>) => mutate(actor, input, "join"),
    leave: (actor: TrustedMessagingActor, input: Readonly<{ roomId: string; token: string }>) => mutate(actor, input, "leave"),
    rateLimit(actor: TrustedMessagingActor): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_member_rate_limit ("userId","windowExpiresAt","requestCount") SELECT $1,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId") DO UPDATE SET
          "windowExpiresAt"=CASE WHEN chat_room_member_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_member_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_member_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_member_rate_limit."requestCount"+1,$2::int+1) END
        RETURNING "requestCount","windowExpiresAt"
      ) SELECT "requestCount"<=$2 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, limit])).rows[0]);
    },
  });
}
