import type { Pool } from "pg";
import {
  notificationPreferenceRoomLimit, roomNotificationMuteSeconds,
  type GroupNotificationPreferences, type RoomNotificationPreference,
} from "../../../shared/chat-room-notification-preferences";
import { roomReadAccessSql } from "../../../shared/server/room-read-access-sql";
import type { TrustedMessagingActor } from "../messaging/actor";
import { roomMessageFence, sameRoomMessageFence } from "./message-repository";
import { createRoomMessageTokenCodec } from "./message-token";
import { canAccessRoomDirectory, canReadRoomMessages } from "./permissions";
import { withChatRoomTransaction, type ChatRoomTransaction } from "./transactions";
import { ChatRoomError } from "./types";
import { validateRoomFields, validateRoomUuid, validateRoomVersion } from "./validation";

export type GroupNotificationPreferenceUpdate = Readonly<{
  revision: string; enabled: boolean; sound: boolean; content: "generic" | "room_name";
}>;
export type RoomNotificationPreferenceUpdate = Readonly<{
  revision: string; mode: "inherit" | "enabled" | "mentions" | "muted";
  muteFor?: typeof roomNotificationMuteSeconds[number];
}>;
const invalid = (): never => { throw new ChatRoomError("INVALID_INPUT"); };
const conflict = (): never => { throw new ChatRoomError("CONFLICT"); };
const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const serverNow = `${utc("clock_timestamp()")} AS "serverNow"`;
const globalColumns = `enabled,sound,content,revision::text,${serverNow}`;
type RoomRow = Omit<RoomNotificationPreference, "context"> & {
  generation: string; admission: string; history: string; restriction: string;
};

export function validateGroupNotificationUpdate(value: unknown): GroupNotificationPreferenceUpdate {
  const body = validateRoomFields(value, ["revision", "enabled", "sound", "content"]);
  const revision = validateRoomVersion(body.revision);
  if (typeof body.enabled !== "boolean" || typeof body.sound !== "boolean" || !["generic", "room_name"].includes(body.content as string)) invalid();
  return { revision, enabled: body.enabled as boolean, sound: body.sound as boolean, content: body.content as GroupNotificationPreferenceUpdate["content"] };
}
export function validateRoomNotificationUpdate(value: unknown): RoomNotificationPreferenceUpdate {
  const body = validateRoomFields(value, ["revision", "mode", "muteFor"]), revision = validateRoomVersion(body.revision);
  if (!["inherit", "enabled", "mentions", "muted"].includes(body.mode as string)
    || body.muteFor !== undefined && (body.mode !== "muted" || !roomNotificationMuteSeconds.includes(body.muteFor as typeof roomNotificationMuteSeconds[number]))) invalid();
  return { revision, mode: body.mode as RoomNotificationPreferenceUpdate["mode"],
    ...(body.muteFor === undefined ? {} : { muteFor: body.muteFor as typeof roomNotificationMuteSeconds[number] }) };
}

export function createRoomNotificationPreferenceRepository(pool: Pick<Pool, "connect">, options: Readonly<{ secret?: string }> = {}) {
  validateRoomFields(options, ["secret"]);
  const codec = () => createRoomMessageTokenCodec(options.secret ?? process.env.BETTER_AUTH_SECRET ?? "");
  const eligible = (tx: ChatRoomTransaction) => {
    const decision = canAccessRoomDirectory(tx.actor);
    if (!decision.allowed) throw new ChatRoomError("NOT_AUTHORIZED", decision.reason);
  };
  const authorizeRoom = (tx: ChatRoomTransaction, actor: TrustedMessagingActor, roomId: string, context?: string) => {
    if (!canReadRoomMessages(tx.context).allowed) throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
    const fence = roomMessageFence(tx);
    if (context !== undefined) {
      const original = codec().decode(actor, roomId, "context", context);
      if (!sameRoomMessageFence(original, fence) || original.generation !== fence.generation) conflict();
    }
    return fence;
  };
  const project = (actor: TrustedMessagingActor, row: RoomRow): RoomNotificationPreference => ({
    roomId: row.roomId, mode: row.mode, muteUntil: row.muteUntil, muted: row.muted, revision: row.revision,
    context: codec().encode(actor, row.roomId, "context", {
      generation: row.generation, admission: row.admission, history: row.history, revision: row.restriction,
    }), serverNow: row.serverNow,
  });
  const roomRows = async (tx: ChatRoomTransaction, roomIds: readonly string[]) => (await tx.client.query<RoomRow>(`SELECT
    r.id AS "roomId",COALESCE(preference.mode,'inherit') AS mode,${utc('preference."muteUntil"')} AS "muteUntil",
    COALESCE((preference.mode='muted' AND preference."muteUntil" IS NULL) OR preference."muteUntil">clock_timestamp(),false) AS muted,
    COALESCE(preference.revision,0)::text AS revision,${serverNow},
    mine."membershipGeneration"::text AS generation,${utc('mine."joinedAt"')} AS admission,
    mine."historyStartSequence"::text AS history,mine."restrictionRevision"::text AS restriction
    FROM messaging_identity viewer JOIN "user" me ON me.id=viewer."userId"
    JOIN messaging_profile mp ON mp."userId"=me.id
    JOIN chat_room_member mine ON mine."identityId"=viewer.id JOIN chat_room r ON r.id=mine."roomId"
    LEFT JOIN messaging_identity oi ON oi.id=r."ownerIdentityId" LEFT JOIN "user" owner ON owner.id=oi."userId"
    LEFT JOIN messaging_profile op ON op."userId"=owner.id
    LEFT JOIN chat_room_notification_preference preference ON preference."roomId"=mine."roomId" AND preference."identityId"=mine."identityId"
      AND preference."admissionAt"=mine."joinedAt"
    WHERE me.id=$1 AND r.id=ANY($2::uuid[])
      AND ${roomReadAccessSql({ room: "r", member: "mine", user: "me", profile: "mp", owner: "owner", ownerProfile: "op", identity: 'mine."identityId"' })}
    ORDER BY r.id`, [tx.actor.userId, roomIds])).rows;

  return Object.freeze({
    rateLimit(actor: TrustedMessagingActor, input: Readonly<{ write: boolean }>) {
      const action = input.write ? "notification-write" : "notification-read", maximum = input.write ? 120 : 1_200;
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        eligible(tx);
        return (await tx.client.query<{ allowed: boolean; retryAfter: number }>(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() AS now), updated AS (
          INSERT INTO chat_room_message_rate_limit ("userId",action,"windowExpiresAt","requestCount") SELECT $1,$2,now+interval '60 seconds',1 FROM moment
          ON CONFLICT ("userId",action) DO UPDATE SET
            "windowExpiresAt"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN (SELECT now FROM moment)+interval '60 seconds' ELSE chat_room_message_rate_limit."windowExpiresAt" END,
            "requestCount"=CASE WHEN chat_room_message_rate_limit."windowExpiresAt"<=(SELECT now FROM moment) THEN 1 ELSE LEAST(chat_room_message_rate_limit."requestCount"+1,$3::int+1) END
          RETURNING "requestCount","windowExpiresAt"
        ) SELECT "requestCount"<=$3 AS allowed,GREATEST(1,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "retryAfter" FROM updated`,
        [tx.actor.userId, action, maximum])).rows[0];
      });
    },
    getGlobal(actor: TrustedMessagingActor): Promise<GroupNotificationPreferences> {
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        eligible(tx);
        return (await tx.client.query<GroupNotificationPreferences>(`SELECT COALESCE(preference.enabled,true) AS enabled,
          COALESCE(preference.sound,false) AS sound,COALESCE(preference.content,'generic') AS content,
          COALESCE(preference.revision,0)::text AS revision,${serverNow}
          FROM (SELECT $1::text AS "userId") account LEFT JOIN account_group_notification_preference preference ON preference."userId"=account."userId"`, [tx.actor.userId])).rows[0];
      });
    },
    updateGlobal(actor: TrustedMessagingActor, raw: GroupNotificationPreferenceUpdate): Promise<GroupNotificationPreferences> {
      const input = validateGroupNotificationUpdate(raw);
      return withChatRoomTransaction(pool, actor, { write: true }, async tx => {
        eligible(tx);
        // Lazily materialise and lock one own row; concurrent first writes do
        // not both pass a revision-0 check or reset another device's choice.
        await tx.client.query('INSERT INTO account_group_notification_preference ("userId") VALUES($1) ON CONFLICT DO NOTHING', [tx.actor.userId]);
        const previous = (await tx.client.query<GroupNotificationPreferences>(`SELECT ${globalColumns} FROM account_group_notification_preference WHERE "userId"=$1 FOR UPDATE`, [tx.actor.userId])).rows[0];
        const unchanged = previous.enabled === input.enabled && previous.sound === input.sound && previous.content === input.content;
        if (previous.revision !== input.revision && !unchanged) conflict();
        if (unchanged) return previous;
        return (await tx.client.query<GroupNotificationPreferences>(`UPDATE account_group_notification_preference SET enabled=$2,sound=$3,content=$4
          WHERE "userId"=$1 RETURNING ${globalColumns}`, [tx.actor.userId, input.enabled, input.sound, input.content])).rows[0];
      });
    },
    getRooms(actor: TrustedMessagingActor, rawRoomIds: readonly string[]): Promise<readonly RoomNotificationPreference[]> {
      if (!Array.isArray(rawRoomIds) || rawRoomIds.length > notificationPreferenceRoomLimit) invalid();
      const roomIds = rawRoomIds.map(validateRoomUuid);
      if (new Set(roomIds).size !== roomIds.length) invalid();
      return withChatRoomTransaction(pool, actor, {}, async tx => {
        eligible(tx);
        return (await roomRows(tx, roomIds)).map(row => project(actor, row));
      });
    },
    getRoom(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context?: string }>): Promise<RoomNotificationPreference> {
      validateRoomFields(input, ["roomId", "context"]);
      const roomId = validateRoomUuid(input.roomId);
      return withChatRoomTransaction(pool, actor, { roomId }, async tx => {
        authorizeRoom(tx, actor, roomId, input.context);
        const row = (await roomRows(tx, [roomId]))[0];
        if (!row) throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
        return project(actor, row);
      });
    },
    updateRoom(actor: TrustedMessagingActor, input: Readonly<{ roomId: string; context: string; preferences: RoomNotificationPreferenceUpdate }>): Promise<RoomNotificationPreference> {
      validateRoomFields(input, ["roomId", "context", "preferences"]);
      const roomId = validateRoomUuid(input.roomId), preferences = validateRoomNotificationUpdate(input.preferences);
      return withChatRoomTransaction(pool, actor, { roomId, write: true }, async tx => {
        if (typeof input.context !== "string") conflict();
        authorizeRoom(tx, actor, roomId, input.context);
        const member = tx.context.membership!;
        await tx.client.query(`INSERT INTO chat_room_notification_preference ("roomId","identityId","admissionAt") VALUES($1,$2,$3::timestamptz) ON CONFLICT DO NOTHING`,
        [roomId, tx.actor.identityId, member.joinedAt]);
        const previous = (await tx.client.query<{ revision: string; mode: RoomNotificationPreference["mode"]; muteUntil: string | null }>(`SELECT revision::text,mode,${utc('"muteUntil"')} AS "muteUntil"
          FROM chat_room_notification_preference WHERE "roomId"=$1 AND "identityId"=$2 AND "admissionAt"=$3::timestamptz FOR UPDATE`, [roomId, tx.actor.identityId, member.joinedAt])).rows[0];
        if (!previous) conflict();
        const unchanged = previous.mode === preferences.mode && previous.muteUntil === null && preferences.muteFor === undefined;
        if (previous.revision !== preferences.revision && !unchanged) conflict();
        if (!unchanged) await tx.client.query(`UPDATE chat_room_notification_preference SET mode=$3,"muteUntil"=CASE WHEN $4::int IS NULL THEN NULL ELSE clock_timestamp()+$4::int*interval '1 second' END
          WHERE "roomId"=$1 AND "identityId"=$2`, [roomId, tx.actor.identityId, previous.mode==="mentions" && preferences.muteFor ? "mentions" : preferences.mode, preferences.muteFor ?? null]);
        const row = (await roomRows(tx, [roomId]))[0];
        if (!row) throw new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE");
        return project(actor, row);
      });
    },
  });
}
