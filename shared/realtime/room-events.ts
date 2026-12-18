/** Content-free hints. The current HTTP workspace context remains the sole
 * authority for history; the realtime service pins its own original fence. */
export type RoomSubscriptionInput = Readonly<{ roomId: string; subscriptionId: string }>;
export type RoomSubscriptionAcknowledgement =
  | Readonly<{ ok: true; roomId: string; subscriptionId: string }>
  | Readonly<{ ok: false; code: "INVALID_INPUT" | "NOT_AVAILABLE" | "UNAVAILABLE" | "RATE_LIMITED" }>;
export type RoomChangedEvent = Readonly<{ version: 1; roomId: string; subscriptionId: string }>;
export type RoomUnavailableEvent = RoomChangedEvent & Readonly<{ reason: "access" | "temporary" }>;
export const roomRealtimeTiming = Object.freeze({ coalesceMs: 40, permissionLeaseMs: 30_000 });

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value), actual = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && actual.length === keys.length && actual.every(key => typeof key === "string" && keys.includes(key));
}
const id = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
export function isRoomSubscriptionInput(value: unknown): value is RoomSubscriptionInput {
  return fields(value, ["roomId", "subscriptionId"]) && id(value.roomId) && id(value.subscriptionId);
}
export function isRoomSubscriptionAcknowledgement(value: unknown): value is RoomSubscriptionAcknowledgement {
  return fields(value, ["ok", "roomId", "subscriptionId"]) && value.ok === true && id(value.roomId) && id(value.subscriptionId)
    || fields(value, ["ok", "code"]) && value.ok === false && ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE", "RATE_LIMITED"].includes(String(value.code));
}
export function isRoomChangedEvent(value: unknown): value is RoomChangedEvent {
  return fields(value, ["version", "roomId", "subscriptionId"]) && value.version === 1 && id(value.roomId) && id(value.subscriptionId);
}
export function isRoomUnavailableEvent(value: unknown): value is RoomUnavailableEvent {
  return fields(value, ["version", "roomId", "subscriptionId", "reason"]) && value.version === 1 && id(value.roomId) && id(value.subscriptionId) && ["access", "temporary"].includes(String(value.reason));
}
