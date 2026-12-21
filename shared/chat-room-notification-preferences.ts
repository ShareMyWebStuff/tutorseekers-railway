/** Private, account-owned preferences. These are never participant metadata. */
export type GroupNotificationPreferences = Readonly<{
  enabled: boolean; sound: boolean; content: "generic" | "room_name";
  revision: string; serverNow: string;
}>;
export type RoomNotificationPreference = Readonly<{
  roomId: string; mode: "inherit" | "enabled" | "mentions" | "muted";
  muteUntil: string | null; muted: boolean; revision: string;
  context: string; serverNow: string;
}>;
export const roomNotificationMuteSeconds = [3_600, 28_800, 86_400, 604_800] as const;
export const notificationPreferenceRoomLimit = 100;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timestamp = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(value) && Number.isFinite(Date.parse(value));
export function isNotificationPreferenceRevision(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
}
function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}
export function isGroupNotificationPreferences(value: unknown): value is GroupNotificationPreferences {
  return exact(value, ["enabled", "sound", "content", "revision", "serverNow"])
    && typeof value.enabled === "boolean" && typeof value.sound === "boolean"
    && ["generic", "room_name"].includes(value.content as string)
    && isNotificationPreferenceRevision(value.revision) && timestamp(value.serverNow);
}
export function isRoomNotificationPreference(value: unknown): value is RoomNotificationPreference {
  return exact(value, ["roomId", "mode", "muteUntil", "muted", "revision", "context", "serverNow"])
    && typeof value.roomId === "string" && uuid.test(value.roomId)
    && ["inherit", "enabled", "mentions", "muted"].includes(value.mode as string)
    && (value.muteUntil === null || timestamp(value.muteUntil))
    && (value.mode === "muted" || value.mode==="mentions" || value.muteUntil === null)
    && typeof value.muted === "boolean" && (value.mode === "muted" || value.mode==="mentions" && value.muteUntil!==null || value.muted === false)
    && isNotificationPreferenceRevision(value.revision)
    && typeof value.context === "string" && /^[A-Za-z0-9._-]{16,4096}$/.test(value.context)
    && timestamp(value.serverNow);
}
