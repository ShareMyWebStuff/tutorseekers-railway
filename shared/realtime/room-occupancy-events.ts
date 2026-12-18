import { isRoomSubscriptionInput, type RoomSubscriptionInput } from "./room-events";

export const roomOccupancyLimits = Object.freeze({ pageSize: 50, maximumOnline: 10_000, maximumCursorLength: 2_048 });
export type RoomOccupancyVisibility = RoomSubscriptionInput & Readonly<{ visible: boolean }>;
export type RoomVisibilityAcknowledgement =
  | (RoomOccupancyVisibility & Readonly<{ ok: true }>)
  | Readonly<{ ok: false; code: "RATE_LIMITED"; retryAfterMs: number }>
  | Readonly<{ ok: false; code: "INVALID_INPUT" | "NOT_AVAILABLE" | "UNAVAILABLE" }>;
export type RoomParticipant = Readonly<{ participantId: string; displayName: string; roomRole: "owner" | "moderator" | "member"; isSelf: boolean }>;
export type RoomOccupancySummary = RoomSubscriptionInput & Readonly<{ version: 1; revision: string; onlineCount: number; sharing: boolean; validUntil: number }>;
export type RoomOccupancyUnavailableEvent = RoomSubscriptionInput & Readonly<{ version: 1 }>;
export type RoomParticipantsInput = RoomSubscriptionInput & Readonly<{ revision: string; cursor?: string; limit?: number }>;
export type RoomParticipantsAcknowledgement =
  | (RoomSubscriptionInput & Readonly<{ ok: true; revision: string; onlineCount: number; participants: readonly RoomParticipant[]; nextCursor: string | null; validUntil: number }>)
  | Readonly<{ ok: false; code: "INVALID_INPUT" | "NOT_AVAILABLE" | "UNAVAILABLE" | "RATE_LIMITED" | "STALE" }>;

function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value), actual = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && required.every(key => actual.includes(key))
    && actual.every(key => typeof key === "string" && (required.includes(key) || optional.includes(key)));
}
const scope = (value: Record<string, unknown>) => isRoomSubscriptionInput({ roomId: value.roomId, subscriptionId: value.subscriptionId });
const revision = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= roomOccupancyLimits.maximumOnline;
const expiry = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const cursor = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._-]{16,2048}$/.test(value);
export function isRoomOccupancyVisibility(value: unknown): value is RoomOccupancyVisibility {
  return fields(value, ["roomId", "subscriptionId", "visible"]) && scope(value) && typeof value.visible === "boolean";
}
export function isRoomVisibilityAcknowledgement(value: unknown): value is RoomVisibilityAcknowledgement {
  if (fields(value, ["ok", "roomId", "subscriptionId", "visible"]) && value.ok === true) return scope(value) && typeof value.visible === "boolean";
  if (fields(value, ["ok", "code", "retryAfterMs"]) && value.ok === false && value.code === "RATE_LIMITED") return typeof value.retryAfterMs === "number" && Number.isSafeInteger(value.retryAfterMs) && value.retryAfterMs >= 1 && value.retryAfterMs <= 2_000;
  return fields(value, ["ok", "code"]) && value.ok === false && ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE"].includes(String(value.code));
}
export function isRoomOccupancySummary(value: unknown): value is RoomOccupancySummary {
  return fields(value, ["version", "roomId", "subscriptionId", "revision", "onlineCount", "sharing", "validUntil"])
    && value.version === 1 && scope(value) && revision(value.revision) && count(value.onlineCount) && typeof value.sharing === "boolean" && expiry(value.validUntil);
}
export function isRoomOccupancyUnavailableEvent(value: unknown): value is RoomOccupancyUnavailableEvent {
  return fields(value, ["version", "roomId", "subscriptionId"]) && value.version === 1 && scope(value);
}
export function isRoomParticipant(value: unknown): value is RoomParticipant {
  return fields(value, ["participantId", "displayName", "roomRole", "isSelf"])
    && typeof value.participantId === "string" && /^[A-Za-z0-9_-]{22,128}$/.test(value.participantId)
    && typeof value.displayName === "string" && [...value.displayName].length > 0 && [...value.displayName].length <= 100
    && !/\p{C}/u.test(value.displayName) && ["owner", "moderator", "member"].includes(String(value.roomRole)) && typeof value.isSelf === "boolean";
}
export function isRoomParticipantsInput(value: unknown): value is RoomParticipantsInput {
  return fields(value, ["roomId", "subscriptionId", "revision"], ["cursor", "limit"]) && scope(value) && revision(value.revision)
    && (!Object.hasOwn(value, "cursor") || cursor(value.cursor))
    && (!Object.hasOwn(value, "limit") || typeof value.limit === "number" && Number.isSafeInteger(value.limit) && value.limit >= 1 && value.limit <= roomOccupancyLimits.pageSize);
}
export function isRoomParticipantsAcknowledgement(value: unknown): value is RoomParticipantsAcknowledgement {
  if (fields(value, ["ok", "code"]) && value.ok === false) return ["INVALID_INPUT", "NOT_AVAILABLE", "UNAVAILABLE", "RATE_LIMITED", "STALE"].includes(String(value.code));
  if (!fields(value, ["ok", "roomId", "subscriptionId", "revision", "onlineCount", "participants", "nextCursor", "validUntil"]) || value.ok !== true) return false;
  return scope(value) && revision(value.revision) && count(value.onlineCount) && expiry(value.validUntil)
    && Array.isArray(value.participants) && value.participants.length <= roomOccupancyLimits.pageSize && value.participants.length <= value.onlineCount
    && value.participants.every(isRoomParticipant) && new Set(value.participants.map(item => item.participantId)).size === value.participants.length
    && value.participants.filter(item => item.isSelf).length <= 1 && (value.nextCursor === null || cursor(value.nextCursor));
}
