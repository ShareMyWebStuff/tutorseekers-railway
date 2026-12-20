/** These hints carry only routing identifiers already authorised for this
 * recipient. Report, reporter, evidence, reason and actor data never travel. */
export type RoomMessageModerated = Readonly<{ version: 1; roomId: string; subscriptionId: string; messageId: string; revision: string; removed: boolean }>;
export type RoomNotificationWithdrawn = Readonly<{ version: 1; roomId: string; messageId: string }>;
export type RoomModerationChanged = Readonly<{ version: 1; reset: boolean }>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const id = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value), actual = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key));
}
export function isRoomMessageModerated(value: unknown): value is RoomMessageModerated {
  return fields(value, ["version", "roomId", "subscriptionId", "messageId", "revision", "removed"]) && value.version === 1
    && id(value.roomId) && id(value.subscriptionId) && id(value.messageId) && typeof value.removed === "boolean"
    && typeof value.revision === "string" && /^[1-9][0-9]{0,18}$/.test(value.revision) && BigInt(value.revision) <= BigInt("9223372036854775807");
}
export function isRoomNotificationWithdrawn(value: unknown): value is RoomNotificationWithdrawn {
  return fields(value, ["version", "roomId", "messageId"]) && value.version === 1 && id(value.roomId) && id(value.messageId);
}
export function isRoomModerationChanged(value: unknown): value is RoomModerationChanged {
  return fields(value, ["version", "reset"]) && value.version === 1 && typeof value.reset === "boolean";
}
