import { isRoomSubscriptionInput } from "./room-events";
import { roomPresenceDisplayName } from "../room-occupancy";
import { typingTiming } from "./typing-events";

/** Room activity uses the private timing budget, never its identity projection. */
export const roomTypingTiming = Object.freeze({ ...typingTiming, coalesceMs: 40 });
export const roomTypingLimits = Object.freeze({ maximumAccounts: 1_000, maximumNames: 3, maximumSources: 20_000 });
export type RoomTypingInput = Readonly<{ version: 1; roomId: string; subscriptionId: string }>;
export type RoomTypingChanged = RoomTypingInput & Readonly<{
  revision: string; displayNames: readonly string[]; additionalCount: number; canPublish: boolean; validUntil: number;
}>;
export type RoomTypingAcknowledgement = Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: "INVALID_INPUT" | "NOT_AVAILABLE" | "UNAVAILABLE" }>
  | Readonly<{ ok: false; code: "RATE_LIMITED"; retryAfterMs: number }>;

function fields(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && keys.length === expected.length
    && keys.every(key => typeof key === "string" && expected.includes(key));
}
const scope = (value: Record<string, unknown>) => isRoomSubscriptionInput({ roomId: value.roomId, subscriptionId: value.subscriptionId });
export function isRoomTypingInput(value: unknown): value is RoomTypingInput {
  return fields(value, ["version", "roomId", "subscriptionId"]) && value.version === 1 && scope(value);
}
export function isRoomTypingChanged(value: unknown): value is RoomTypingChanged {
  if (!fields(value, ["version", "roomId", "subscriptionId", "revision", "displayNames", "additionalCount", "canPublish", "validUntil"])
    || value.version !== 1 || !scope(value) || typeof value.revision !== "string" || !/^[1-9]\d{0,39}$/.test(value.revision)
    || typeof value.canPublish !== "boolean" || typeof value.validUntil !== "number" || !Number.isSafeInteger(value.validUntil) || value.validUntil <= 0
    || typeof value.additionalCount !== "number" || !Number.isSafeInteger(value.additionalCount) || value.additionalCount < 0 || value.additionalCount > roomTypingLimits.maximumAccounts - 2
    || !Array.isArray(value.displayNames) || value.displayNames.length > roomTypingLimits.maximumNames
    || Array.from(value.displayNames).some(name => typeof name !== "string" || roomPresenceDisplayName(name) !== name)) return false;
  return value.additionalCount === 0 || value.additionalCount >= 2 && value.displayNames.length === 2;
}
export function isRoomTypingAcknowledgement(value: unknown): value is RoomTypingAcknowledgement {
  return fields(value, ["ok"]) && value.ok === true
    || fields(value, ["ok", "code"]) && value.ok === false && ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE"].includes(String(value.code))
    || fields(value, ["ok", "code", "retryAfterMs"]) && value.ok === false && value.code === "RATE_LIMITED"
      && typeof value.retryAfterMs === "number" && Number.isSafeInteger(value.retryAfterMs) && value.retryAfterMs >= 1 && value.retryAfterMs <= roomTypingTiming.minAcceptedRefreshMs;
}
