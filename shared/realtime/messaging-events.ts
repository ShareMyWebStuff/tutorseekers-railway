import type { ConversationChangedEvent, ConversationReadPositionChangedEvent, MessageCreatedEvent } from "./events";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
export const isPositiveMessagingSequence = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && keys.length === fields.length && keys.every((key) => typeof key === "string" && fields.includes(key));
}

export function isMessageCreatedEvent(value: unknown): value is MessageCreatedEvent {
  return exact(value, ["version", "conversationId", "messageId", "sequence"]) && value.version === 1 && validUuid(value.conversationId) && validUuid(value.messageId) && isPositiveMessagingSequence(value.sequence);
}
export function isConversationReadPositionChangedEvent(value: unknown): value is ConversationReadPositionChangedEvent {
  return exact(value, ["version", "conversationId", "sequence"]) && value.version === 1 && validUuid(value.conversationId) && isPositiveMessagingSequence(value.sequence);
}
export function isConversationChangedEvent(value: unknown): value is ConversationChangedEvent {
  return exact(value, ["version", "conversationId"]) && value.version === 1 && (value.conversationId === null || validUuid(value.conversationId));
}
