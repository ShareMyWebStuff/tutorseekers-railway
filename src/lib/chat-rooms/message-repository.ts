import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { safeRoomMessageColumns } from "../../../shared/server/room-message-visibility-sql";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createRoomMemberActionCodec } from "./member-action-token";
import { roomMessageLimits } from "./message-config";
import { createRoomMessageTokenCodec, type RoomMessageFence } from "./message-token";
import type { RoomChatBootstrap, RoomChatMessage, RoomChatRoom, RoomChatShell, RoomMessagePage, RoomMessageRateAction, RoomMessageReadInput, RoomMessageReconcileInput, RoomMessageReconciliation, RoomMessageSendResult, RoomMessageVisibility } from "./message-types";
import { canLeaveRoom, canManageRoom, canModerateRoom, canReadRoomMessages, canSendRoomMessage } from "./permissions";
import { listRoomMessagesInTransaction, persistRoomMessageInTransaction } from "./repository";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError, type ChatRoomMessage } from "./types";
import { validateRoomEnum, validateRoomFields, validateRoomMessageBody, validateRoomUuid } from "./validation";

const denied = (): never => { throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
export const roomMessageFence = (tx: ChatRoomTransaction): RoomMessageFence => {
  const member = tx.context.membership ?? denied();
  return { generation: member.membershipGeneration, history: member.historyStartSequence, revision: member.restrictionRevision, admission: member.joinedAt };
};
const fence = roomMessageFence;
// Role changes advance the canonical mutation generation, but preserve the
// database-managed joinedAt of a continuous admission. Leave/rejoin always
// replaces joinedAt, even when no message advanced the history boundary.
// Legacy contexts without admission retain the original exact-generation fence.
export const sameRoomMessageFence = (first: RoomMessageFence, second: RoomMessageFence) => first.history === second.history && first.revision === second.revision
  && (first.admission !== undefined ? first.admission === second.admission && BigInt(first.generation) <= BigInt(second.generation) : first.generation === second.generation);
const sameFence = sameRoomMessageFence;
function readable(tx: ChatRoomTransaction) {
  if (!canReadRoomMessages(tx.context).allowed) denied();
}
function pageLimit(value: unknown = roomMessageLimits.initialPage): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > roomMessageLimits.maximumPage) throw new ChatRoomError("INVALID_INPUT");
  return value;
}

export async function projectMessages(tx: ChatRoomTransaction, messages: readonly ChatRoomMessage[]): Promise<readonly RoomChatMessage[]> {
  if (!messages.length) return [];
  const authors = (await tx.client.query<{ id: string; displayName: string }>(`SELECT i.id,
    COALESCE(NULLIF(left(btrim(u.name),100),''),'Former member') AS "displayName"
    FROM messaging_identity i LEFT JOIN "user" u ON u.id=i."userId" WHERE i.id=ANY($1::uuid[])`, [[...new Set(messages.map(message => message.senderIdentityId))]])).rows;
  return messages.map(message => ({ id: message.id, body: message.body, createdAt: message.createdAt,
    displayName: message.removed ? "Participant" : authors.find(author => author.id === message.senderIdentityId)?.displayName ?? "Former member",
    isOwnMessage: message.senderIdentityId === tx.actor.identityId, removed: message.removed === true, moderationRevision: message.moderationRevision ?? "0" }));
}

/** A retained ID can stay readable while its original body is removed. Always
 * replace its projection, including targets outside the newly fetched page. */
async function retainedMessages(tx: ChatRoomTransaction, roomId: string, history: string, ids: readonly string[]): Promise<readonly RoomChatMessage[]> {
  if (!ids.length) return [];
  const rows = (await tx.client.query<ChatRoomMessage>(`SELECT ${safeRoomMessageColumns()} FROM chat_room_message message
    LEFT JOIN chat_room_message_moderation moderation ON moderation."messageId"=message.id
    WHERE message."roomId"=$1 AND message.id=ANY($2::uuid[]) AND message."messageSequence">=$3::bigint
      AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$4::uuid')}`, [roomId, ids, history, tx.actor.identityId])).rows;
  return projectMessages(tx, rows);
}

async function roomProjection(tx: ChatRoomTransaction): Promise<RoomChatRoom> {
  const room = tx.context.room ?? denied(), canSend = canSendRoomMessage(tx.context).allowed;
  const activeMembers = (await tx.client.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count;
  return { id: room.id, name: room.name, description: room.description, subject: room.subject, educationLevel: room.educationLevel,
    rules: room.rules, visibility: room.visibility, audience: room.audience, status: room.status as RoomChatRoom["status"], postingMode: room.postingMode,
    expiresAt: room.expiresAt, activeMembers, maxMembers: room.maxMembers, canSend,
    ...(tx.context.postingMute ? { postingMute: tx.context.postingMute } : {}),
    readOnlyMessage: canSend ? null : room.status === "locked" ? "This room is locked. You can still read available messages."
      : room.status === "archived" ? "This room is archived. You can still read permitted history."
        : tx.context.postingMute?.muted ? "You have been muted in this room. You can still read messages."
        : room.postingMode === "owner_only" ? "Only the room tutor can post messages." : "Only the room tutor and moderators can post messages.",
    canLeave: canLeaveRoom(tx.context).allowed, canManage: canManageRoom(tx.context).allowed,
    canManageMembers: canModerateRoom(tx.context).allowed,
    canModerateMessages: process.env.CHAT_ROOM_MODERATION_ENABLED === "true" && canModerateRoom(tx.context).allowed };
}

export async function roomMessageVisibilityKey(actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, secret: string, includeModeration = false): Promise<string> {
  const { digest } = (await tx.client.query<{ digest: string }>(`SELECT md5(COALESCE(string_agg("blockerIdentityId"::text||':'||"blockedIdentityId"::text,','
    ORDER BY "blockerIdentityId","blockedIdentityId"),'')) AS digest FROM user_block WHERE "blockerIdentityId"=$1 OR "blockedIdentityId"=$1`, [tx.actor.identityId])).rows[0];
  const current = fence(tx);
  const values: unknown[] = ["room-message-visibility-v1", getMessagingActorIdentity(actor), roomId,
    { admission: current.admission, history: current.history, revision: current.revision }, digest];
  if (includeModeration) {
    // Only the requesting viewer's visible peer targets affect this opaque
    // snapshot stamp. A room-global counter would reveal hidden activity.
    const content = (await tx.client.query<{ change: string }>(`SELECT COALESCE((SELECT moderation."changeSequence" FROM chat_room_message_moderation moderation
      JOIN chat_room_message message ON message.id=moderation."messageId" WHERE moderation."roomId"=$1
        AND message."messageSequence">=$2::bigint AND message."senderIdentityId"<>$3::uuid
        AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$3::uuid')}
      ORDER BY moderation."changeSequence" DESC LIMIT 1),0)::text AS change`, [roomId, current.history, tx.actor.identityId])).rows[0].change;
    values.push("visible-moderation-v1", content);
  }
  return createHmac("sha256", secret).update(JSON.stringify(values)).digest("base64url");
}

/** Shared by ordinary history and search; neither a token nor an elevated role
 * replaces the transaction's current canonical member-facing reading policy. */
export function requireRoomMessageContext(actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, secret: string, token: unknown) {
  readable(tx);
  const decoded = createRoomMessageTokenCodec(secret).decode(actor, roomId, "context", token);
  if (!sameFence(decoded, fence(tx))) conflict();
  return decoded;
}

export function createRoomMessageRepository(pool: Pick<Pool, "connect">, options: Readonly<{ secret?: string; readLimit?: number; sendLimit?: number }> = {}) {
  validateRoomFields(options, ["secret", "readLimit", "sendLimit"]);
  const readLimit = options.readLimit ?? roomMessageLimits.readDefault, sendLimit = options.sendLimit ?? roomMessageLimits.sendDefault;
  if (!Number.isSafeInteger(readLimit) || readLimit < 1 || readLimit > roomMessageLimits.readMaximum
    || !Number.isSafeInteger(sendLimit) || sendLimit < 1 || sendLimit > roomMessageLimits.sendMaximum) throw new ChatRoomError("INVALID_INPUT");
  const secret = () => options.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const codec = () => createRoomMessageTokenCodec(secret());
  const context = (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, original: unknown) => {
    return requireRoomMessageContext(actor, roomId, tx, secret(), original);
  };
  const visibilityKey = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction): Promise<string> => {
    // Existing readAccessGeneration belongs to private conversation participants
    // and misses room-only peers. Hash the caller's indexed block edges in SQL;
    // neither identifiers nor block counts leave the server.
    return roomMessageVisibilityKey(actor, roomId, tx, secret());
  };
  const page = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, input: Readonly<{ before?: string; after?: string; limit?: number }>, currentVisibilityKey?: string): Promise<RoomMessagePage> => {
    readable(tx);
    const hasBefore = input.before !== undefined, hasAfter = input.after !== undefined;
    const current = fence(tx), direction = hasBefore ? "older" : hasAfter ? "newer" : "initial";
    const cursor = hasBefore ? codec().decode(actor, roomId, "before", input.before) : hasAfter ? codec().decode(actor, roomId, "after", input.after) : null;
    if (cursor && !sameFence(cursor, current)) conflict();
    const upper = String(BigInt(tx.context.room!.nextMessageSequence) - BigInt(1));
    if (cursor && (BigInt(cursor.position!) < BigInt(current.history) - BigInt(1) || BigInt(cursor.position!) > BigInt(upper))) conflict();
    const result = await listRoomMessagesInTransaction(tx, { roomId, generation: current.generation, limit: pageLimit(input.limit), before: hasBefore ? cursor!.position! : null, after: hasAfter ? cursor!.position! : null });
    const first = result.items[0], last = result.items.at(-1);
    const encode = (kind: "before" | "after", position: string) => codec().encode(actor, roomId, kind, { ...current, position });
    return { direction, items: await projectMessages(tx, result.items),
      olderCursor: direction !== "newer" && result.nextCursor && first ? encode("before", first.messageSequence) : null,
      newerCursor: direction === "older" ? null : encode("after", direction === "newer" && result.nextCursor && last ? last.messageSequence : upper),
      hasMoreNewer: direction === "newer" && result.nextCursor !== null,
      rangeBeforeCursor: first ? encode("before", first.messageSequence) : null, rangeAfterCursor: last ? encode("after", last.messageSequence) : null,
      visibilityKey: currentVisibilityKey ?? await visibilityKey(actor, roomId, tx), room: await roomProjection(tx) };
  };
  const shell = (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction): RoomChatShell => {
    readable(tx); const member = tx.context.membership!;
    return { context: codec().encode(actor, roomId, "context", fence(tx)),
      departure: canLeaveRoom(tx.context).allowed ? { leaveToken: createRoomMemberActionCodec(secret()).encode(actor, roomId, "leave", { status: "active", generation: member.membershipGeneration, version: member.version }), moderator: member.membershipRole === "moderator" } : null };
  };
  return Object.freeze({
    openShell(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<RoomChatShell> {
      validateRoomFields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => shell(actor, roomId, tx));
    },
    open(actor: TrustedMessagingActor, input: Readonly<{ roomId: string }>): Promise<RoomChatBootstrap> {
      validateRoomFields(input, ["roomId"]); const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        readable(tx); const credentials = shell(actor, roomId, tx), initial = await page(actor, roomId, tx, {});
        return { room: initial.room, ...credentials, page: initial };
      });
    },
    read(actor: TrustedMessagingActor, input: RoomMessageReadInput): Promise<RoomMessagePage> {
      validateRoomFields(input, ["roomId", "context", "before", "after", "limit"]); const roomId = validateRoomUuid(input.roomId); pageLimit(input.limit);
      if (input.before !== undefined && input.after !== undefined) throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => { context(actor, roomId, tx, input.context); return page(actor, roomId, tx, input); });
    },
    reconcile(actor: TrustedMessagingActor, input: RoomMessageReconcileInput): Promise<RoomMessageReconciliation> {
      validateRoomFields(input, ["roomId", "context", "ids", "before", "after", "limit", "visibilityKey"]);
      const roomId = validateRoomUuid(input.roomId); pageLimit(input.limit);
      if (input.before !== undefined && input.after !== undefined || !Array.isArray(input.ids) || input.ids.length > roomMessageLimits.visibleIds
        || input.visibilityKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(input.visibilityKey)) throw new ChatRoomError("INVALID_INPUT");
      const ids = input.ids.map(validateRoomUuid);
      if (new Set(ids).size !== ids.length) throw new ChatRoomError("INVALID_INPUT");
      // Canonical actor, session, identity, room and admission locks also fence
      // block writes. Retained-ID authority and paging share that transaction;
      // a changed visibility stamp replaces the window without a second read.
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        const original = context(actor, roomId, tx, input.context), key = await visibilityKey(actor, roomId, tx);
        const reset = input.visibilityKey !== undefined && input.visibilityKey !== key;
        if (reset && (input.before !== undefined || input.after !== undefined)) {
          // A reset may discard a valid checkpoint, never bypass its actor,
          // session, direction, room or continuous-admission authentication.
          const cursor = codec().decode(actor, roomId, input.before !== undefined ? "before" : "after", input.before ?? input.after);
          const current = fence(tx);
          if (!sameFence(cursor, current) || BigInt(cursor.position!) < BigInt(current.history) - BigInt(1)
            || BigInt(cursor.position!) >= BigInt(tx.context.room!.nextMessageSequence)) conflict();
        }
        const updatedMessages = await retainedMessages(tx, roomId, original.history, ids);
        return { allowedIds: updatedMessages.map(row => row.id), updatedMessages, reset, page: await page(actor, roomId, tx, reset ? {} : input, key) };
      });
    },
    send(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string; body: string; clientMessageId: string }>): Promise<RoomMessageSendResult> {
      validateRoomFields(input, ["roomId", "context", "body", "clientMessageId"]); const roomId = validateRoomUuid(input.roomId), body = validateRoomMessageBody(input.body), key = validateRoomUuid(input.clientMessageId);
      return withChatRoomTransaction(pool, actor, { roomId, write: true, postingMute: true }, async tx => {
        const original = context(actor, roomId, tx, input.context);
        let saved: Awaited<ReturnType<typeof persistRoomMessageInTransaction>>;
        try {
          saved = await persistRoomMessageInTransaction(tx, { roomId, generation: fence(tx).generation, body, key,
            ...(original.admission === undefined ? {} : { replayGenerationFloor: original.generation }) });
        } catch (error) {
          // Canonical persistence retains its internal policy-denial contract.
          // Preserve the existing web send response while allowing safe,
          // already-committed replay to reach the canonical acknowledgement.
          if (error instanceof ChatRoomError && error.code === "UNAVAILABLE"
            && (error.reason === "POSTING_RESTRICTED" || error.reason === "ROOM_NOT_ACTIVE")) {
            throw new ChatRoomError("NOT_AUTHORIZED", "POSTING_RESTRICTED");
          }
          throw error;
        }
        return { message: (await projectMessages(tx, [saved.message]))[0], idempotent: saved.idempotent };
      });
    },
    validateVisible(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string; ids: readonly string[] }>): Promise<RoomMessageVisibility> {
      validateRoomFields(input, ["roomId", "context", "ids"]); const roomId = validateRoomUuid(input.roomId);
      if (!Array.isArray(input.ids) || input.ids.length > roomMessageLimits.visibleIds) throw new ChatRoomError("INVALID_INPUT");
      const ids = [...new Set(input.ids.map(validateRoomUuid))];
      return withChatRoomTransaction(pool, actor, { roomId, postingMute: true }, async tx => {
        const original = context(actor, roomId, tx, input.context);
        const updatedMessages = await retainedMessages(tx, roomId, original.history, ids);
        return { allowedIds: updatedMessages.map(row => row.id), updatedMessages, visibilityKey: await visibilityKey(actor, roomId, tx), room: await roomProjection(tx) };
      });
    },
    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: RoomMessageRateAction }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action"]); const action = validateRoomEnum(input.action, ["message-read", "message-send"] as const), maximum = action === "message-read" ? readLimit : sendLimit;
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_message_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId",action) DO UPDATE SET "windowExpiresAt"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_message_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_message_rate_limit."requestCount"+1,$3::int+1) END RETURNING "requestCount","windowExpiresAt"
      ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`, [tx.actor.userId, action, maximum])).rows[0]);
    },
  });
}
