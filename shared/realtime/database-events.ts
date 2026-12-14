import type { DatabaseEventParseResult, DatabaseRealtimeEvent } from "./database-event-types";

export const realtimeNotificationChannel = "tutorseekers_realtime";
export const maximumDatabaseEventBytes = 2_048;

const envelopeKeys = ["version", "eventId", "occurredAt", "type"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIdentifier(value: unknown): value is string {
  // Match the existing authenticated room identifier rules. IDs are opaque;
  // punctuation and Unicode are preserved rather than rewritten or interpreted.
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !utcTimestamp.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function databaseEventPayloadBytes(payload: string): number {
  return new TextEncoder().encode(payload).byteLength;
}

export function validateDatabaseRealtimeEvent(value: unknown): DatabaseRealtimeEvent | null {
  if (!isRecord(value) || value.version !== 1 || typeof value.eventId !== "string" || !uuid.test(value.eventId) || !isTimestamp(value.occurredAt)) return null;
  const identifierKey = value.type === "session.revoked" ? "sessionId" : value.type === "user.access_changed" ? "userId" : null;
  if (!identifierKey || !isIdentifier(value[identifierKey])) return null;
  const keys = Reflect.ownKeys(value);
  const allowed = [...envelopeKeys, identifierKey];
  if (keys.length !== allowed.length || keys.some((key) => typeof key !== "string" || !allowed.includes(key))) return null;
  const envelope = { version: 1 as const, eventId: value.eventId, occurredAt: value.occurredAt };
  // Copy only allowlisted primitive fields. Inherited fields, custom toJSON
  // behavior and later caller mutations cannot change a validated event.
  return value.type === "session.revoked"
    ? Object.freeze({ ...envelope, type: "session.revoked", sessionId: value.sessionId as string })
    : Object.freeze({ ...envelope, type: "user.access_changed", userId: value.userId as string });
}

export function parseDatabaseRealtimeNotification(channel: unknown, payload: unknown): DatabaseEventParseResult {
  if (channel !== realtimeNotificationChannel) return { ok: false, reason: "unexpected_channel" };
  if (typeof payload !== "string" || payload.length === 0) return { ok: false, reason: "empty_payload" };
  if (payload.length > maximumDatabaseEventBytes || databaseEventPayloadBytes(payload) > maximumDatabaseEventBytes) return { ok: false, reason: "oversized_payload" };
  let parsed: unknown;
  try { parsed = JSON.parse(payload); }
  catch { return { ok: false, reason: "invalid_json" }; }
  if (isRecord(parsed)) {
    if (parsed.version !== undefined && parsed.version !== 1) return { ok: false, reason: "unsupported_version" };
    if (parsed.type !== undefined && parsed.type !== "session.revoked" && parsed.type !== "user.access_changed") return { ok: false, reason: "unsupported_type" };
  }
  const event = validateDatabaseRealtimeEvent(parsed);
  return event ? { ok: true, event } : { ok: false, reason: "invalid_event" };
}
