export type AccountPrivacy = Readonly<{ eligible: boolean; shareOnlinePresence: boolean; version: string }>;
export type AccountPrivacyUpdate = Readonly<{ shareOnlinePresence: boolean; version: string }>;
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
