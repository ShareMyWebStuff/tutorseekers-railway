import { MessagingError, type ConversationCursor } from "./types";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maximumSequence = BigInt("9223372036854775807");
const invalid = (): never => { throw new MessagingError("INVALID_INPUT"); };

export function validateUserId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[\s\p{C}]/u.test(value)) return invalid();
  return value;
}
export function validateUuid(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) return invalid();
  return value.toLowerCase();
}
export function validateSequence(value: unknown, allowZero = true): string {
  if (typeof value !== "string" || value.length > 19 || !/^(0|[1-9][0-9]*)$/.test(value)) return invalid();
  const sequence = BigInt(value);
  if (sequence > maximumSequence || (!allowZero && sequence === BigInt(0))) return invalid();
  return value;
}
function plainText(value: unknown, maximum: number, trim: boolean): string {
  if (typeof value !== "string" || value.length > maximum * 2 || /\u0000|\p{Cs}/u.test(value)) return invalid();
  const text = trim ? value.trim() : value;
  if (!text.trim() || [...text].length > maximum) return invalid();
  return text;
}
export const validateSubject = (value: unknown) => plainText(value, 150, true);
export const validateMessageBody = (value: unknown) => plainText(value, 10_000, false);
export function validatePageLimit(value: unknown = 30): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 100) return invalid();
  return value;
}
export function validateConversationCursor(value?: ConversationCursor): ConversationCursor | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || typeof value.lastMessageAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.lastMessageAt) || !Number.isFinite(Date.parse(value.lastMessageAt)) ||
      new Date(value.lastMessageAt).toISOString() !== `${value.lastMessageAt.slice(0, 23)}Z`) return invalid();
  return { lastMessageAt: value.lastMessageAt, id: validateUuid(value.id) };
}
