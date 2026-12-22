import {latestRevisionSql} from "../../../shared/server/room-message-visibility-sql";
import type { Pool } from "pg";
import { roomReplyPreview } from "../../../shared/chat-room-replies";
import { roomMessageNotRemovedSql } from "../../../shared/server/room-message-visibility-sql";
import type { TrustedMessagingActor } from "../messaging/actor";
import { createRoomMessageTokenCodec } from "./message-token";
import { canManagePlatformPins } from "./permissions";
import { changePin, nextPinRevision, orderedPinsSql, pinLimit } from "./pins";
import { unblockedIdentityPredicate, withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { validateRoomUuid } from "./validation";

// Bound the window BEFORE filtering. A blocked or reported message cannot
// cause older history to enter the selection. Case access stays in moderation.
const eligible = `${roomMessageNotRemovedSql("m")}
  AND NOT EXISTS (SELECT 1 FROM chat_room_moderation_case c WHERE c."messageId"=m.id)
  AND ${unblockedIdentityPredicate('m."senderIdentityId"', '$2::uuid')}`;

function requirePlatformRoom(tx: ChatRoomTransaction) {
  if (!pinLimit() || !canManagePlatformPins(tx.context)) throw new ChatRoomError("NOT_AUTHORIZED");
  return tx.context.room!;
}

export function platformPinOperations(pool: Pick<Pool, "connect">, secret: string) {
  return {
    async reviewPins(actor: TrustedMessagingActor, roomId: string, purpose: unknown) {
      if (purpose !== "platform_pin_review") throw new ChatRoomError("INVALID_INPUT");
      return withChatRoomTransaction(pool, actor, { roomId: validateRoomUuid(roomId), write: true }, async tx => {
        const room = requirePlatformRoom(tx);
        await tx.client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType") VALUES ($1,$2,$3)',
          [roomId, tx.actor.identityId, purpose]);
        const { rows } = await tx.client.query<{ id: string; body: string; pinned: boolean; createdAt: Date }>(`
          WITH recent AS MATERIALIZED (
            SELECT id FROM chat_room_message WHERE "roomId"=$1
            ORDER BY "messageSequence" DESC LIMIT 10
          ), active AS MATERIALIZED (${orderedPinsSql})
          SELECT m.id,COALESCE(edited.body,m.body) AS body,m."createdAt",a."messageId" IS NOT NULL AS pinned
          FROM (SELECT id FROM recent UNION SELECT "messageId" FROM active) candidates
          JOIN chat_room_message m ON m.id=candidates.id AND m."roomId"=$1
          ${latestRevisionSql("m")}
          LEFT JOIN active a ON a."messageId"=m.id
          WHERE (a."messageId" IS NOT NULL OR m."createdAt">=statement_timestamp()-interval '24 hours')
            AND ${eligible}
          ORDER BY pinned DESC,m."messageSequence" DESC`, [roomId, tx.actor.identityId]);
        const codec = createRoomMessageTokenCodec(secret);
        const position = await nextPinRevision(tx);
        const expires = Math.floor(Math.min(tx.context.now + 120_000, room.expiresAt ? Date.parse(room.expiresAt) : Infinity));
        return { expires, items: rows.map(row => ({
          preview: roomReplyPreview(row.body), createdAt: row.createdAt.toISOString(), pinned: row.pinned,
          selection: codec.platformSelection(actor, roomId, {
            messageId: row.id, pinned: !row.pinned, position, version: room.version, expires
          })
        })) };
      });
    },

    async applyPinSelection(actor: TrustedMessagingActor, roomId: string, selection: unknown) {
      return withChatRoomTransaction(pool, actor, { roomId: validateRoomUuid(roomId), write: true }, async tx => {
        const room = requirePlatformRoom(tx);
        const token = createRoomMessageTokenCodec(secret).readPlatformSelection(actor, roomId, selection);
        if (token.expires <= tx.context.now || token.version !== room.version) throw new ChatRoomError("CONFLICT");
        const target = await tx.client.query(`SELECT 1 FROM chat_room_message m
          WHERE m."roomId"=$1 AND m.id=$3 AND ${eligible}`, [roomId, tx.actor.identityId, token.messageId]);
        if (!target.rowCount) throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
        return changePin(tx, token.messageId, token.pinned, token.position, "platform");
      });
    },
  };
}
