import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";
import { roomUnreadLimits, type RoomUnreadRoom, type RoomUnreadRoomPage, type RoomUnreadState, type RoomUnreadSummary } from "../../../shared/chat-room-unread";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { createDirectoryCursorCodec } from "./directory-cursor";
import { roomMessageFence, roomMessageVisibilityKey, sameRoomMessageFence } from "./message-repository";
import { createRoomMessageTokenCodec } from "./message-token";
import { canAccessRoomDirectory, canReadRoomMessages } from "./permissions";
import { advanceRoomReadInTransaction } from "./repository";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { unreadRoomsPageSql, unreadSummarySql } from "./unread-sql";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid } from "./validation";

const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
const peerVisibility = `message."roomId"=$1 AND message."messageSequence">=$2::bigint
  AND message."senderIdentityId"<>$3::uuid
  AND ${roomMessageNotRemovedSql("message")}
  AND ${unblockedIdentityPredicate('message."senderIdentityId"', '$3::uuid')}`;

export type RoomUnreadAdvanceInput = Readonly<{ roomId: string; context: string; ids?: readonly string[]; markAll?: string }>;

export function createRoomUnreadRepository(pool: Pick<Pool, "connect">, options: Readonly<{ secret?: string }> = {}) {
  validateRoomFields(options, ["secret"]);
  const secret = () => options.secret ?? process.env.BETTER_AUTH_SECRET ?? "";
  const codec = () => createRoomMessageTokenCodec(secret());
  const authorize = (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction, context: string, mutation = false) => {
    if (!canReadRoomMessages(tx.context).allowed) throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
    const original = codec().decode(actor, roomId, "context", context), current = roomMessageFence(tx);
    if (!sameRoomMessageFence(original, current) || mutation && original.generation !== current.generation) conflict();
    return current;
  };
  const state = async (actor: TrustedMessagingActor, roomId: string, tx: ChatRoomTransaction): Promise<RoomUnreadState> => {
    const member = tx.context.membership!, current = roomMessageFence(tx);
    const result = (await tx.client.query<{ count: string; first: string | null; last: string | null; firstId: string | null }>(`WITH bounds AS (
      SELECT count(*)::text AS count,min(message."messageSequence") AS first,max(message."messageSequence") AS last
      FROM chat_room_message message WHERE ${peerVisibility} AND message."messageSequence">$4::bigint
    ) SELECT count,first::text,last::text,
      (SELECT id FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence"=bounds.first) AS "firstId" FROM bounds`,
    [roomId, member.historyStartSequence, tx.actor.identityId, member.lastReadSequence])).rows[0];
    const key = result.last === null ? null : await roomMessageVisibilityKey(actor, roomId, tx, secret(), true);
    return { roomId, count: result.count, readContext: codec().encode(actor, roomId, "context", current), firstUnreadMessageId: result.firstId,
      firstUnreadCursor: result.first === null ? null : codec().encode(actor, roomId, "after", { ...current, position: String(BigInt(result.first) - BigInt(1)) }),
      readToken: result.last === null ? null : codec().encode(actor, roomId, "read", { ...current, position: result.last, visibility: key! }) };
  };
  return Object.freeze({
    list(actor: TrustedMessagingActor, input: Readonly<{ cursor?: string }> = {}): Promise<RoomUnreadRoomPage> {
      validateRoomFields(input, ["cursor"]);
      if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 1_504)) invalid();
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const allowed = canAccessRoomDirectory(tx.actor);
        if (!allowed.allowed) throw new ChatRoomError("NOT_AUTHORIZED", allowed.reason);
        const scope = createHash("sha256").update(JSON.stringify(["room-unread-list-v1", getMessagingActorIdentity(actor), tx.actor.identityId,
          tx.actor.role, tx.actor.ageCategory, tx.actor.tutorVerificationStatus, tx.actor.messagingStatus])).digest("hex");
        const cursorCodec = createDirectoryCursorCodec(secret()), criteria = "unread-room-list-v1";
        const cursor = input.cursor ? cursorCodec.decode(scope, "my-rooms", input.cursor, criteria) : null;
        const rows = (await tx.client.query<{ item: RoomUnreadRoom | null; cursorRevision: string | null; anchorRevision: string | null }>(unreadRoomsPageSql,
          [tx.actor.userId, cursor?.id ?? null])).rows;
        if (cursor && rows[0]?.anchorRevision !== cursor.revision) invalid();
        const current = rows.filter((row): row is typeof row & { item: RoomUnreadRoom; cursorRevision: string } => row.item !== null && row.cursorRevision !== null);
        const selected = current.slice(0, 12), last = selected.at(-1);
        return { items: selected.map(row => row.item), nextCursor: current.length > 12 && last
          ? cursorCodec.encode(scope, "my-rooms", { id: last.item.roomId, revision: last.cursorRevision }, criteria) : null };
      });
    },
    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ action: "unread-summary" | "unread-read" }>): Promise<Readonly<{ allowed: boolean; retryAfter: number }>> {
      validateRoomFields(input, ["action"]);
      if (!["unread-summary", "unread-read"].includes(input.action)) invalid();
      // The summary lane also serves the active room's private anchor. Four
      // sustained tabs at bounded client cadences fit without consuming the
      // distinct history/send/private or presentation-backed read budgets.
      const maximum = input.action === "unread-summary" ? 2_400 : 600;
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
        INSERT INTO chat_room_message_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
        ON CONFLICT ("userId",action) DO UPDATE SET
          "windowExpiresAt"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_message_rate_limit."windowExpiresAt" END,
          "requestCount"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_message_rate_limit."requestCount"+1,$3::int+1) END
        RETURNING "requestCount","windowExpiresAt"
      ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`,
      [tx.actor.userId, input.action, maximum])).rows[0]);
    },
    summary(actor: TrustedMessagingActor, input: Readonly<{ roomIds?: readonly string[] }> = {}): Promise<RoomUnreadSummary> {
      validateRoomFields(input, ["roomIds"]);
      if (input.roomIds !== undefined && (!Array.isArray(input.roomIds) || input.roomIds.length > roomUnreadLimits.rooms)) invalid();
      const roomIds = (input.roomIds ?? []).map(validateRoomUuid);
      if (new Set(roomIds).size !== roomIds.length) invalid();
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        const allowed = canAccessRoomDirectory(tx.actor);
        if (!allowed.allowed) throw new ChatRoomError("NOT_AUTHORIZED", allowed.reason);
        return (await tx.client.query<RoomUnreadSummary>(unreadSummarySql, [tx.actor.userId, roomIds])).rows[0];
      });
    },
    get(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string }>): Promise<RoomUnreadState> {
      validateRoomFields(input, ["roomId", "context"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        authorize(actor, roomId, tx, input.context);
        return state(actor, roomId, tx);
      });
    },
    advance(actor: TrustedMessagingActor, input: RoomUnreadAdvanceInput): Promise<RoomUnreadState> {
      validateRoomFields(input, ["roomId", "context", "ids", "markAll"]);
      const roomId = validateRoomUuid(input.roomId);
      if ((input.ids === undefined) === (input.markAll === undefined)) invalid();
      if (input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > roomUnreadLimits.visibleIds)) invalid();
      const ids = input.ids?.map(validateRoomUuid);
      if (ids && new Set(ids).size !== ids.length) invalid();
      return withChatRoomTransaction(pool, actor, { roomId, readCursor: true }, async tx => {
        const current = authorize(actor, roomId, tx, input.context, true), member = tx.context.membership!;
        let target: string;
        if (input.markAll !== undefined) {
          const snapshot = codec().decode(actor, roomId, "read", input.markAll);
          if (!sameRoomMessageFence(snapshot, current) || snapshot.generation !== current.generation
            || snapshot.visibility !== await roomMessageVisibilityKey(actor, roomId, tx, secret(), true)) conflict();
          target = snapshot.position!;
        } else {
          // Submitted visible IDs are merely claims. The server independently
          // requires the entire currently eligible unseen peer prefix before
          // advancing a single monotonic cursor. Own sends cannot bridge it.
          const claimed = (await tx.client.query<{ id: string; sequence: string }>(`SELECT message.id,message."messageSequence"::text AS sequence
            FROM chat_room_message message WHERE ${peerVisibility} AND message.id=ANY($4::uuid[])`,
          [roomId, member.historyStartSequence, tx.actor.identityId, ids])).rows;
          if (claimed.length !== ids!.length) invalid();
          target = claimed.reduce((highest, row) => BigInt(row.sequence) > BigInt(highest) ? row.sequence : highest, "0");
          const required = (await tx.client.query<{ id: string }>(`SELECT message.id FROM chat_room_message message WHERE ${peerVisibility}
            AND message."messageSequence">$4::bigint AND message."messageSequence"<=$5::bigint
            ORDER BY message."messageSequence" LIMIT $6`, [roomId, member.historyStartSequence, tx.actor.identityId,
          member.lastReadSequence, target, roomUnreadLimits.visibleIds + 1])).rows;
          const seen = new Set(ids);
          if (required.some(message => !seen.has(message.id))) conflict();
        }
        const updated = await advanceRoomReadInTransaction(tx, { roomId, generation: current.generation, sequence: target });
        return state(actor, roomId, { ...tx, context: { ...tx.context, membership: updated } });
      });
    },
  });
}
