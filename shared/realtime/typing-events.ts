import { isPositiveMessagingSequence } from "./messaging-events";

export const typingTiming = Object.freeze({ refreshMs: 3_000, inactivityMs: 4_000, serverExpiryMs: 8_000, clientExpiryMs: 10_000, minAcceptedRefreshMs: 2_000 });
export type ConversationTypingInput = Readonly<{ version: 1; conversationId: string }>;
export type ConversationTypingChanged = Readonly<{ version: 1; conversationId: string; participantId: string; isTyping: boolean; sequence: string }>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value);
function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && keys.length === fields.length && keys.every((key) => typeof key === "string" && fields.includes(key));
}
export function isConversationTypingInput(value: unknown): value is ConversationTypingInput {
  return exact(value, ["version", "conversationId"]) && value.version === 1 && typeof value.conversationId === "string" && uuid.test(value.conversationId);
}
export function isConversationTypingChanged(value: unknown): value is ConversationTypingChanged {
  return exact(value, ["version", "conversationId", "participantId", "isTyping", "sequence"]) && value.version === 1 && typeof value.conversationId === "string" && uuid.test(value.conversationId) && identifier(value.participantId) && typeof value.isTyping === "boolean" && isPositiveMessagingSequence(value.sequence);
}
