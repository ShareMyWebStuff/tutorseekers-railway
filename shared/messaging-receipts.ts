export const messagingReceiptsHeader = "X-Messaging-Receipts";
export const messagingReceiptsVersion = "1";
export const messagingReceiptLimits = Object.freeze({ conversations: 50, proofs: 8, window: 300, ranges: 256, proofCharacters: 8_192 });
export type MessagingReceiptRange = Readonly<{ fromSequence: string; toSequence: string }>;
export type MessagingReceiptWitness = MessagingReceiptRange & Readonly<{ proof: string }>;
export type MessagingReceiptStatus = "sent" | "delivered" | "read";
export type MessagingReceiptWindow = MessagingReceiptRange & Readonly<{ conversationId: string }>;
export type MessagingReceiptsInput = Readonly<{ conversationIds: readonly string[]; window?: MessagingReceiptWindow }>;
export type MessagingConversationReceipts = Readonly<{
  conversationId: string;
  available: boolean;
  revision: string;
  policyGeneration: string;
  disclosureGeneration: string;
  delivered: readonly MessagingReceiptRange[];
  read: readonly MessagingReceiptRange[];
  latestOutgoing: Readonly<{ messageId: string; sequence: string; status: MessagingReceiptStatus }> | null;
}>;
export type MessagingReceiptsResponse = Readonly<{ items: readonly MessagingConversationReceipts[] }>;
export type MessagingDeliveryResponse = Readonly<{ accepted: true; revision: string }>;

const maximum = BigInt("9223372036854775807");
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const own = Reflect.ownKeys(value); return own.length === keys.length && own.every((key) => typeof key === "string" && keys.includes(key));
};
export const isMessagingReceiptSequence = (value: unknown, zero = false): value is string => typeof value === "string" &&
  (zero ? /^(0|[1-9][0-9]{0,18})$/ : /^[1-9][0-9]{0,18}$/).test(value) && BigInt(value) <= maximum;
export function isMessagingReceiptRange(value: unknown): value is MessagingReceiptRange {
  return exact(value, ["fromSequence", "toSequence"]) && isMessagingReceiptSequence(value.fromSequence) && isMessagingReceiptSequence(value.toSequence) && BigInt(value.fromSequence) <= BigInt(value.toSequence);
}
export function isMessagingReceiptWitness(value: unknown): value is MessagingReceiptWitness {
  return exact(value, ["proof", "fromSequence", "toSequence"]) && typeof value.proof === "string" && value.proof.length <= messagingReceiptLimits.proofCharacters &&
    /^r1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value.proof) && isMessagingReceiptSequence(value.fromSequence) && isMessagingReceiptSequence(value.toSequence) && BigInt(value.fromSequence) <= BigInt(value.toSequence);
}
function ranges(value: unknown): value is readonly MessagingReceiptRange[] {
  if (!Array.isArray(value) || value.length > messagingReceiptLimits.ranges || !value.every(isMessagingReceiptRange)) return false;
  return value.every((range, index) => index === 0 || BigInt(value[index - 1].toSequence) + BigInt(1) < BigInt(range.fromSequence));
}
export function isMessagingConversationReceipts(value: unknown): value is MessagingConversationReceipts {
  if (!exact(value, ["conversationId", "available", "revision", "policyGeneration", "disclosureGeneration", "delivered", "read", "latestOutgoing"]) || !uuid(value.conversationId) || typeof value.available !== "boolean" ||
      !isMessagingReceiptSequence(value.revision, true) || !isMessagingReceiptSequence(value.policyGeneration, true) || !isMessagingReceiptSequence(value.disclosureGeneration, true) || !ranges(value.delivered) || !ranges(value.read)) return false;
  if (value.latestOutgoing !== null && (!exact(value.latestOutgoing, ["messageId", "sequence", "status"]) || !uuid(value.latestOutgoing.messageId) || !isMessagingReceiptSequence(value.latestOutgoing.sequence) || !["sent", "delivered", "read"].includes(value.latestOutgoing.status as string))) return false;
  if (!value.available && (value.delivered.length || value.read.length || value.latestOutgoing !== null || value.revision !== "0" || value.policyGeneration !== "0" || value.disclosureGeneration !== "0")) return false;
  const delivered = value.delivered, read = value.read;
  return read.every((range) => delivered.some((covered) => BigInt(covered.fromSequence) <= BigInt(range.fromSequence) && BigInt(covered.toSequence) >= BigInt(range.toSequence)));
}
export function isMessagingReceiptsResponse(value: unknown): value is MessagingReceiptsResponse {
  return exact(value, ["items"]) && Array.isArray(value.items) && value.items.length <= messagingReceiptLimits.conversations && value.items.every(isMessagingConversationReceipts) && new Set(value.items.map((item) => item.conversationId)).size === value.items.length;
}
export function isMessagingDeliveryResponse(value: unknown): value is MessagingDeliveryResponse {
  return exact(value, ["accepted", "revision"]) && value.accepted === true && isMessagingReceiptSequence(value.revision, true);
}
