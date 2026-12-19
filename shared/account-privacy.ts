export type AccountPrivacy = Readonly<{ eligible: boolean; shareOnlinePresence: boolean; version: string }>;
export type AccountPrivacyUpdate = Readonly<{ shareOnlinePresence: boolean; version: string }>;
export const accountPrivacyVersionHeader = "X-Account-Privacy-Version";
export const accountPrivacyVersion = "2";
export type AccountPrivacyV2 = AccountPrivacy & Readonly<{ sendReadReceipts: boolean }>;
export type AccountPrivacyUpdateV2 = Readonly<{ shareOnlinePresence?: boolean; sendReadReceipts?: boolean; version: string }>;
export const accountPrivacyRoomVersion = "3";
export type AccountPrivacyV3 = AccountPrivacyV2 & Readonly<{ shareRoomPresence: boolean }>;
export type AccountPrivacyUpdateV3 = AccountPrivacyUpdateV2 & Readonly<{ shareRoomPresence?: boolean }>;
export const accountPrivacyTypingVersion = "4";
export type AccountPrivacyV4 = AccountPrivacyV3 & Readonly<{ shareRoomTyping: boolean }>;
export type AccountPrivacyUpdateV4 = AccountPrivacyUpdateV3 & Readonly<{ shareRoomTyping?: boolean }>;
export const isAccountPrivacyVersion = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && keys.length === fields.length && keys.every((key) => typeof key === "string" && fields.includes(key));
}
export function isAccountPrivacy(value: unknown): value is AccountPrivacy {
  return exact(value, ["eligible", "shareOnlinePresence", "version"]) && typeof value.eligible === "boolean" && typeof value.shareOnlinePresence === "boolean" && (!value.shareOnlinePresence || value.eligible) && isAccountPrivacyVersion(value.version);
}
export function isAccountPrivacyUpdate(value: unknown): value is AccountPrivacyUpdate {
  return exact(value, ["shareOnlinePresence", "version"]) && typeof value.shareOnlinePresence === "boolean" && isAccountPrivacyVersion(value.version);
}
export function isAccountPrivacyV2(value: unknown): value is AccountPrivacyV2 {
  return exact(value, ["eligible", "shareOnlinePresence", "sendReadReceipts", "version"]) && typeof value.eligible === "boolean" && typeof value.shareOnlinePresence === "boolean" && typeof value.sendReadReceipts === "boolean" &&
    (value.eligible || !value.shareOnlinePresence && !value.sendReadReceipts) && isAccountPrivacyVersion(value.version);
}
export function isAccountPrivacyUpdateV2(value: unknown): value is AccountPrivacyUpdateV2 {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const fields = Reflect.ownKeys(value);
  return fields.every((key) => typeof key === "string" && ["version", "shareOnlinePresence", "sendReadReceipts"].includes(key)) &&
    Object.hasOwn(value, "version") && isAccountPrivacyVersion((value as Record<string, unknown>).version) && fields.some((key) => key === "shareOnlinePresence" || key === "sendReadReceipts") &&
    (!Object.hasOwn(value, "shareOnlinePresence") || typeof (value as Record<string, unknown>).shareOnlinePresence === "boolean") && (!Object.hasOwn(value, "sendReadReceipts") || typeof (value as Record<string, unknown>).sendReadReceipts === "boolean");
}
export function isAccountPrivacyV3(value: unknown): value is AccountPrivacyV3 {
  return exact(value, ["eligible", "shareOnlinePresence", "sendReadReceipts", "shareRoomPresence", "version"])
    && typeof value.eligible === "boolean" && typeof value.shareOnlinePresence === "boolean" && typeof value.sendReadReceipts === "boolean" && typeof value.shareRoomPresence === "boolean"
    && (value.eligible || !value.shareOnlinePresence && !value.sendReadReceipts && !value.shareRoomPresence) && isAccountPrivacyVersion(value.version);
}
export function isAccountPrivacyUpdateV3(value: unknown): value is AccountPrivacyUpdateV3 {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const record = value as Record<string, unknown>, fields = Reflect.ownKeys(value), preferences = ["shareOnlinePresence", "sendReadReceipts", "shareRoomPresence"];
  return fields.every(key => typeof key === "string" && (key === "version" || preferences.includes(key))) && Object.hasOwn(record, "version") && isAccountPrivacyVersion(record.version)
    && preferences.some(key => Object.hasOwn(record, key)) && preferences.every(key => !Object.hasOwn(record, key) || typeof record[key] === "boolean");
}
export function isAccountPrivacyV4(value: unknown): value is AccountPrivacyV4 {
  return exact(value, ["eligible", "shareOnlinePresence", "sendReadReceipts", "shareRoomPresence", "shareRoomTyping", "version"])
    && typeof value.eligible === "boolean" && typeof value.shareOnlinePresence === "boolean" && typeof value.sendReadReceipts === "boolean"
    && typeof value.shareRoomPresence === "boolean" && typeof value.shareRoomTyping === "boolean"
    && (value.eligible || !value.shareOnlinePresence && !value.sendReadReceipts && !value.shareRoomPresence && !value.shareRoomTyping) && isAccountPrivacyVersion(value.version);
}
export function isAccountPrivacyUpdateV4(value: unknown): value is AccountPrivacyUpdateV4 {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const record = value as Record<string, unknown>, fields = Reflect.ownKeys(value), preferences = ["shareOnlinePresence", "sendReadReceipts", "shareRoomPresence", "shareRoomTyping"];
  return fields.every(key => typeof key === "string" && (key === "version" || preferences.includes(key))) && Object.hasOwn(record, "version") && isAccountPrivacyVersion(record.version)
    && preferences.some(key => Object.hasOwn(record, key)) && preferences.every(key => !Object.hasOwn(record, key) || typeof record[key] === "boolean");
}
