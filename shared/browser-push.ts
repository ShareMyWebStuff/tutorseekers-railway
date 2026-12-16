export const pushDeviceHeader = "X-Push-Device-Id";
export const pushGenerationHeader = "X-Push-Subscription-Generation";
export const browserPushLimits = Object.freeze({ devices: 10, bodyBytes: 8_192, endpointCharacters: 4_096 });
export type BrowserPushDevice = Readonly<{ registrationId: string; generation: string }>;
export type BrowserPushStatus = Readonly<{
  configured: boolean; eligible: boolean; browserNotificationsEnabled: boolean; version: string;
  deviceCount: number; currentDevice: BrowserPushDevice | null; registrationGeneration: string | null; vapidPublicKey: string | null; ownerToken: string | null;
}>;
export type BrowserPushSubscription = Readonly<{ endpoint: string; expirationTime: number | null; keys: Readonly<{ p256dh: string; auth: string }> }>;
export type BrowserPushRegistrationInput = Readonly<{ deviceId: string; expectedGeneration: string | null; version: string; subscription: BrowserPushSubscription }>;
export type BrowserPushPreferenceInput = Readonly<{ browserNotificationsEnabled: boolean; version: string }>;
export type BrowserPushRemoveInput = Readonly<{ deviceId: string; generation: string }>;
export type BrowserPushPayload = Readonly<{ version: 1; type: "message"; notificationId: string; subscriptionGeneration: string; plural: boolean }>;
export const isPushUuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export const isPushVersion = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
export function exactPushObject(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const keys = Reflect.ownKeys(value); return keys.length === fields.length && keys.every((key) => typeof key === "string" && fields.includes(key));
}
export function isBrowserPushSubscription(value: unknown): value is BrowserPushSubscription {
  return exactPushObject(value, ["endpoint", "expirationTime", "keys"]) && typeof value.endpoint === "string" && value.endpoint.length > 0 && value.endpoint.length <= browserPushLimits.endpointCharacters &&
    (value.expirationTime === null || typeof value.expirationTime === "number" && Number.isSafeInteger(value.expirationTime) && value.expirationTime > 0 && value.expirationTime <= 8_640_000_000_000_000) &&
    exactPushObject(value.keys, ["p256dh", "auth"]) && typeof value.keys.p256dh === "string" && /^[A-Za-z0-9_-]{87}$/.test(value.keys.p256dh) && typeof value.keys.auth === "string" && /^[A-Za-z0-9_-]{22}$/.test(value.keys.auth);
}
export function isBrowserPushRegistrationInput(value: unknown): value is BrowserPushRegistrationInput {
  return exactPushObject(value, ["deviceId", "expectedGeneration", "version", "subscription"]) && isPushUuid(value.deviceId) && (value.expectedGeneration === null || isPushUuid(value.expectedGeneration)) && isPushVersion(value.version) && isBrowserPushSubscription(value.subscription);
}
export function isBrowserPushPreferenceInput(value: unknown): value is BrowserPushPreferenceInput {
  return exactPushObject(value, ["browserNotificationsEnabled", "version"]) && typeof value.browserNotificationsEnabled === "boolean" && isPushVersion(value.version);
}
export function isBrowserPushRemoveInput(value: unknown): value is BrowserPushRemoveInput {
  return exactPushObject(value, ["deviceId", "generation"]) && isPushUuid(value.deviceId) && isPushUuid(value.generation);
}
export function isBrowserPushPayload(value: unknown): value is BrowserPushPayload {
  return exactPushObject(value, ["version", "type", "notificationId", "subscriptionGeneration", "plural"]) && value.version === 1 && value.type === "message" && isPushUuid(value.notificationId) && isPushUuid(value.subscriptionGeneration) && typeof value.plural === "boolean";
}
export function isBrowserPushStatus(value: unknown): value is BrowserPushStatus {
  return exactPushObject(value, ["configured", "eligible", "browserNotificationsEnabled", "version", "deviceCount", "currentDevice", "registrationGeneration", "vapidPublicKey", "ownerToken"]) &&
    typeof value.configured === "boolean" && typeof value.eligible === "boolean" && typeof value.browserNotificationsEnabled === "boolean" && (!value.browserNotificationsEnabled || value.eligible) && isPushVersion(value.version) &&
    typeof value.deviceCount === "number" && Number.isSafeInteger(value.deviceCount) && value.deviceCount >= 0 && value.deviceCount <= browserPushLimits.devices &&
    (value.currentDevice === null || exactPushObject(value.currentDevice, ["registrationId", "generation"]) && isPushUuid(value.currentDevice.registrationId) && isPushUuid(value.currentDevice.generation) && value.registrationGeneration === value.currentDevice.generation && value.configured && value.eligible && value.browserNotificationsEnabled) &&
    (value.registrationGeneration === null || isPushUuid(value.registrationGeneration)) &&
    (value.vapidPublicKey === null || typeof value.vapidPublicKey === "string" && /^[A-Za-z0-9_-]{87}$/.test(value.vapidPublicKey)) &&
    (value.ownerToken === null || typeof value.ownerToken === "string" && /^[a-f0-9]{64}$/.test(value.ownerToken)) &&
    (!value.configured || value.vapidPublicKey !== null && value.ownerToken !== null);
}
