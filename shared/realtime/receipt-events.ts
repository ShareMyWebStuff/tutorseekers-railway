// These events invalidate authorised metadata. They never carry message bodies,
// another account's private read cursor, or a reason for withheld activity.
export type ConversationReceiptsChanged = Readonly<{ version: 1; conversationId: string | null; reset: boolean }>;
export type ReceiptPreference = Readonly<{ version: 1; eligible: boolean; sendReadReceipts: boolean; preferenceVersion: string }>;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const own = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && own.length === keys.length && own.every((key) => typeof key === "string" && keys.includes(key));
}
export function isConversationReceiptsChanged(value: unknown): value is ConversationReceiptsChanged {
  return exact(value, ["version", "conversationId", "reset"]) && value.version === 1 && typeof value.reset === "boolean" &&
    (typeof value.conversationId === "string" && uuid.test(value.conversationId) || value.conversationId === null && value.reset === true);
}
export function isReceiptPreference(value: unknown): value is ReceiptPreference {
  return exact(value, ["version", "eligible", "sendReadReceipts", "preferenceVersion"]) && value.version === 1 && typeof value.eligible === "boolean" &&
    typeof value.sendReadReceipts === "boolean" && (!value.sendReadReceipts || value.eligible) && typeof value.preferenceVersion === "string" &&
    /^(0|[1-9][0-9]{0,18})$/.test(value.preferenceVersion) && BigInt(value.preferenceVersion) <= BigInt("9223372036854775807");
}
