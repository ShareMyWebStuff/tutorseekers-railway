import type { DatabaseEventParseResult, DatabaseRealtimeEvent } from "./database-event-types";

export const realtimeNotificationChannel = "tutorseekers_realtime";
export const maximumDatabaseEventBytes = 2_048;
export const databaseEventFields = Object.freeze({
  "chat.room.message_moderated": ["roomId", "messageId", "revision", "removed"],
  "chat.moderation.case_changed": ["caseId", "roomId", "protected", "wasProtected"],
  "chat.moderation.investigator_withdrawn": ["userId"],
  "chat.notifications.preference_changed": ["userId", "roomId"],
  "chat.bookmarks.changed": ["userId"],
  "chat.room.read_changed": ["userId"],
  "chat.room.attachment_withdrawn": ["roomId", "messageId"],
  "chat.room.message_edited": ["roomId", "messageId"],
  "chat.room.reaction_eligibility_changed": ["roomId", "messageId"],
  "chat.room.reactions_changed": ["roomId", "messageId", "routeId"],
  "chat.room.pins_changed": ["roomId", "messageId"],
  "chat.room.message_created": ["roomId", "messageId"],
  "chat.room.access_changed": ["roomId"],
  "chat.room.membership_changed": ["roomId", "userId"],
  "chat.room.posting_changed": ["roomId", "userId"],
  "chat.room.account_changed": ["userId"],
  "session.revoked": ["sessionId"],
  "user.access_changed": ["userId"],
  "message.created": ["conversationId", "messageId"],
  "message.read": ["conversationId", "userId", "sequence"],
  "conversation.archive_changed": ["conversationId", "userId"],
  "conversation.capabilities_changed": ["conversationId"],
  "presence.preference_changed": ["userId"],
  "receipts.preference_changed": ["userId"],
  "message.receipts_changed": ["conversationId", "userId"],
} as const);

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
  if (typeof value.type !== "string" || !Object.hasOwn(databaseEventFields, value.type)) return null;
  const fields = databaseEventFields[value.type as keyof typeof databaseEventFields];
  const keys = Reflect.ownKeys(value);
  const allowed: readonly string[] = [...envelopeKeys, ...fields];
  if (keys.length !== allowed.length || keys.some((key) => typeof key !== "string" || !allowed.includes(key))) return null;
  const envelope = { version: 1 as const, eventId: value.eventId, occurredAt: value.occurredAt };
  // Copy only allowlisted primitive fields. Inherited fields, custom toJSON
  // behavior and later caller mutations cannot change a validated event.
  switch (value.type) {
    case "chat.room.message_moderated": return typeof value.roomId === "string" && uuid.test(value.roomId) && typeof value.messageId === "string" && uuid.test(value.messageId)
      && typeof value.removed === "boolean" && typeof value.revision === "string" && /^[1-9][0-9]{0,18}$/.test(value.revision) && BigInt(value.revision) <= BigInt("9223372036854775807")
      ? Object.freeze({ ...envelope, type: "chat.room.message_moderated", roomId: value.roomId, messageId: value.messageId, revision: value.revision, removed: value.removed }) : null;
    case "chat.moderation.case_changed": return typeof value.caseId === "string" && uuid.test(value.caseId) && typeof value.roomId === "string" && uuid.test(value.roomId)
      && typeof value.protected === "boolean" && typeof value.wasProtected === "boolean"
      ? Object.freeze({ ...envelope, type: "chat.moderation.case_changed", caseId: value.caseId, roomId: value.roomId, protected: value.protected, wasProtected: value.wasProtected }) : null;
    case "chat.moderation.investigator_withdrawn": return isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "chat.moderation.investigator_withdrawn", userId: value.userId }) : null;
    case "chat.notifications.preference_changed": return isIdentifier(value.userId) && (value.roomId === null || typeof value.roomId === "string" && uuid.test(value.roomId))
      ? Object.freeze({ ...envelope, type: "chat.notifications.preference_changed", userId: value.userId, roomId: value.roomId }) : null;
    case "chat.bookmarks.changed": return isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type:"chat.bookmarks.changed", userId:value.userId }) : null;
    case "chat.room.read_changed": return isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "chat.room.read_changed", userId: value.userId }) : null;
    case "chat.room.reactions_changed": return typeof value.roomId==="string" && uuid.test(value.roomId)
      && typeof value.messageId==="string" && uuid.test(value.messageId) && typeof value.routeId==="string" && uuid.test(value.routeId)
      ? Object.freeze({...envelope,type:"chat.room.reactions_changed",roomId:value.roomId,messageId:value.messageId,routeId:value.routeId}) : null;
    case "chat.room.attachment_withdrawn":
    case "chat.room.message_edited":
    case "chat.room.reaction_eligibility_changed":
    case "chat.room.pins_changed": return typeof value.roomId === "string" && uuid.test(value.roomId) && typeof value.messageId === "string" && uuid.test(value.messageId)
      ? Object.freeze({ ...envelope, type: value.type, roomId: value.roomId, messageId: value.messageId }) : null;
    case "chat.room.message_created": return typeof value.roomId === "string" && uuid.test(value.roomId) && typeof value.messageId === "string" && uuid.test(value.messageId)
      ? Object.freeze({ ...envelope, type: "chat.room.message_created", roomId: value.roomId, messageId: value.messageId }) : null;
    case "chat.room.access_changed": return typeof value.roomId === "string" && uuid.test(value.roomId)
      ? Object.freeze({ ...envelope, type: "chat.room.access_changed", roomId: value.roomId }) : null;
    case "chat.room.membership_changed": return typeof value.roomId === "string" && uuid.test(value.roomId) && isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "chat.room.membership_changed", roomId: value.roomId, userId: value.userId }) : null;
    case "chat.room.posting_changed": return typeof value.roomId === "string" && uuid.test(value.roomId) && isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "chat.room.posting_changed", roomId: value.roomId, userId: value.userId }) : null;
    case "chat.room.account_changed": return isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "chat.room.account_changed", userId: value.userId }) : null;
    case "session.revoked": return isIdentifier(value.sessionId) ? Object.freeze({ ...envelope, type: "session.revoked", sessionId: value.sessionId }) : null;
    case "user.access_changed": return isIdentifier(value.userId) ? Object.freeze({ ...envelope, type: "user.access_changed", userId: value.userId }) : null;
    case "presence.preference_changed": return isIdentifier(value.userId) ? Object.freeze({ ...envelope, type: "presence.preference_changed", userId: value.userId }) : null;
    case "receipts.preference_changed": return isIdentifier(value.userId) ? Object.freeze({ ...envelope, type: "receipts.preference_changed", userId: value.userId }) : null;
    case "message.receipts_changed": return typeof value.conversationId === "string" && uuid.test(value.conversationId) && isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "message.receipts_changed", conversationId: value.conversationId, userId: value.userId }) : null;
    case "message.created": return typeof value.conversationId === "string" && uuid.test(value.conversationId) && typeof value.messageId === "string" && uuid.test(value.messageId)
      ? Object.freeze({ ...envelope, type: "message.created", conversationId: value.conversationId, messageId: value.messageId }) : null;
    case "message.read": return typeof value.conversationId === "string" && uuid.test(value.conversationId) && isIdentifier(value.userId) &&
      typeof value.sequence === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value.sequence) && BigInt(value.sequence) <= BigInt("9223372036854775807")
      ? Object.freeze({ ...envelope, type: "message.read", conversationId: value.conversationId, userId: value.userId, sequence: value.sequence }) : null;
    case "conversation.archive_changed": return typeof value.conversationId === "string" && uuid.test(value.conversationId) && isIdentifier(value.userId)
      ? Object.freeze({ ...envelope, type: "conversation.archive_changed", conversationId: value.conversationId, userId: value.userId }) : null;
    case "conversation.capabilities_changed": return typeof value.conversationId === "string" && uuid.test(value.conversationId)
      ? Object.freeze({ ...envelope, type: "conversation.capabilities_changed", conversationId: value.conversationId }) : null;
    default: return null;
  }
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
    if (parsed.type !== undefined && (typeof parsed.type !== "string" || !Object.hasOwn(databaseEventFields, parsed.type))) return { ok: false, reason: "unsupported_type" };
  }
  const event = validateDatabaseRealtimeEvent(parsed);
  return event ? { ok: true, event } : { ok: false, reason: "invalid_event" };
}
