/** Account-private, newly committed authorised activity. No author or body. */
export type RoomNotificationEvent = Readonly<{
  version: 1 | 2; kind?:"mention"; roomId: string; messageId: string; sequence: string;
  roomName: string | null; sound: boolean; expiresAt: number; issuedAt: number; authorityExpiresAt: number;
}>;
export type RoomNotificationsReset = Readonly<{ version: 1; roomId: string | null }>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function isRoomNotificationEvent(value: unknown): value is RoomNotificationEvent {
  return record(value) && (value.version===1 && Reflect.ownKeys(value).length===9 && !Object.hasOwn(value,"kind")
      || value.version===2 && value.kind==="mention" && Reflect.ownKeys(value).length===10)
    && Reflect.ownKeys(value).every(key => typeof key === "string" && ["version","roomId","messageId","sequence","roomName","sound","expiresAt","issuedAt","authorityExpiresAt","kind"].includes(key))
    && typeof value.roomId === "string" && uuid.test(value.roomId)
    && typeof value.messageId === "string" && uuid.test(value.messageId)
    && typeof value.sequence === "string" && /^[1-9][0-9]{0,18}$/.test(value.sequence)
    && BigInt(value.sequence) <= BigInt("9223372036854775807")
    && (value.roomName === null || typeof value.roomName === "string" && value.roomName.length > 0 && value.roomName.length <= 200)
    && typeof value.sound === "boolean" && typeof value.expiresAt === "number" && Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0
    && typeof value.issuedAt === "number" && Number.isSafeInteger(value.issuedAt) && value.issuedAt > 0
    && value.expiresAt >= value.issuedAt && value.expiresAt - value.issuedAt <= 6000
    && typeof value.authorityExpiresAt === "number" && Number.isSafeInteger(value.authorityExpiresAt)
    && value.authorityExpiresAt >= value.issuedAt && value.authorityExpiresAt - value.issuedAt <= 30000;
}
export function isRoomNotificationsReset(value: unknown): value is RoomNotificationsReset {
  return record(value) && Reflect.ownKeys(value).length === 2
    && Reflect.ownKeys(value).every(key => key === "version" || key === "roomId") && value.version === 1
    && (value.roomId === null || typeof value.roomId === "string" && uuid.test(value.roomId));
}
