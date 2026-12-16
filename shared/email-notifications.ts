export type EmailNotificationPreference = Readonly<{
  configured: boolean;
  eligible: boolean;
  emailVerified: boolean;
  emailNotificationsEnabled: boolean;
  version: string;
  delayMinutes: number;
}>;

export type EmailNotificationPreferenceUpdate = Readonly<{ emailNotificationsEnabled: boolean; version: string }>;

export const isEmailPreferenceVersion = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && keys.every((key) => typeof key === "string" && fields.includes(key));
}

export function isEmailNotificationPreferenceUpdate(value: unknown): value is EmailNotificationPreferenceUpdate {
  return exact(value, ["emailNotificationsEnabled", "version"]) && typeof value.emailNotificationsEnabled === "boolean" && isEmailPreferenceVersion(value.version);
}

export function isEmailNotificationPreference(value: unknown): value is EmailNotificationPreference {
  return exact(value, ["configured", "eligible", "emailVerified", "emailNotificationsEnabled", "version", "delayMinutes"]) &&
    typeof value.configured === "boolean" && typeof value.eligible === "boolean" && typeof value.emailVerified === "boolean" && typeof value.emailNotificationsEnabled === "boolean" &&
    isEmailPreferenceVersion(value.version) && typeof value.delayMinutes === "number" && Number.isSafeInteger(value.delayMinutes) && value.delayMinutes >= 1 && value.delayMinutes <= 10_080;
}
