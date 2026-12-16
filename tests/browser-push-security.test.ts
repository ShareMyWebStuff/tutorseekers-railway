import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { isBrowserPushPayload, isBrowserPushRegistrationInput, isBrowserPushStatus, type BrowserPushSubscription } from "../shared/browser-push.js";
import { createPushCredentialCodec, InvalidPushSubscription, validatePushEndpoint, validatePushSubscription } from "../shared/server/push-subscription-security.js";
import { getWebPushConfiguration } from "../src/lib/push/config.js";

export function validPushSubscription(suffix = randomUUID()): BrowserPushSubscription {
  const curve = createECDH("prime256v1"); curve.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

test("push destination allowlist accepts vendor endpoints without contacting a service", () => {
  for (const endpoint of ["https://fcm.googleapis.com/fcm/send/token", "https://fcm.googleapis.com/wp/token", "https://updates.push.services.mozilla.com/wpush/v2/token", "https://web.push.apple.com/token", "https://wns2-db5p.notify.windows.com/w/?token=value"]) assert.equal(validatePushEndpoint(endpoint), endpoint);
});

test("push destinations reject SSRF targets, ambiguous URLs and vendor lookalikes", () => {
  for (const endpoint of ["http://fcm.googleapis.com/fcm/send/token", "https://localhost/token", "https://127.0.0.1/token", "https://[::1]/token", "https://169.254.169.254/latest/meta-data", "https://2130706433/token", "https://fcm.googleapis.com.attacker.test/fcm/send/token", "https://fcm.googleapis.com@attacker.test/fcm/send/token", "https://name:password@fcm.googleapis.com/fcm/send/token", "https://fcm.googleapis.com:8443/fcm/send/token", "https://fcm.googleapis.com:443/fcm/send/token", "https://FCM.googleapis.com/fcm/send/token", "https://fcm.googleapis.com/fcm/send/token#fragment", "https://fcm.googleapis.com/redirect", "https://notify.windows.com/w/token", "https://fcm.googleapis.com/fcm/send/token\n", `https://fcm.googleapis.com/fcm/send/${"x".repeat(4096)}`]) assert.throws(() => validatePushEndpoint(endpoint), InvalidPushSubscription);
});

test("native subscription keys require canonical valid P-256 points, sixteen-byte auth and future expiration", () => {
  const subscription = validPushSubscription(); assert.deepEqual(validatePushSubscription(subscription), subscription);
  for (const input of [{ ...subscription, keys: { ...subscription.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } }, { ...subscription, keys: { ...subscription.keys, auth: subscription.keys.auth + "=" } }, { ...subscription, keys: { ...subscription.keys, auth: randomBytes(15).toString("base64url") } }, { ...subscription, expirationTime: Date.now() - 1 }, { ...subscription, expirationTime: Number.NaN }, { ...subscription, userId: "untrusted" }, { ...subscription, keys: { ...subscription.keys, privateKey: "untrusted" } }]) assert.throws(() => validatePushSubscription(input), InvalidPushSubscription);
});

test("credential storage authenticates randomized ciphertext without storing endpoint or key plaintext", () => {
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), subscription = validPushSubscription();
  const first = codec.encrypt(subscription), second = codec.encrypt(subscription); assert.notEqual(first, second);
  for (const sensitive of [subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]) assert(!first.includes(sensitive));
  assert.deepEqual(codec.decrypt(first), subscription); assert.equal(codec.fingerprint(subscription.endpoint), codec.fingerprint(subscription.endpoint));
  assert(codec.sameCredentials(subscription, codec.decrypt(second))); assert(!codec.sameCredentials(subscription, validPushSubscription()));
  const parts = first.split("."); parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  assert.throws(() => codec.decrypt(parts.join(".")), InvalidPushSubscription);
  assert.throws(() => createPushCredentialCodec(randomBytes(32).toString("base64url")).decrypt(first), InvalidPushSubscription);
  assert.throws(() => codec.decrypt(first + ".extra"), InvalidPushSubscription);
});

test("opaque local owner tokens are bound to the authenticated session without exposing account identifiers", () => {
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), token = codec.ownerToken("private-user", "private-session");
  assert.match(token, /^[a-f0-9]{64}$/); assert(!token.includes("private")); assert.equal(token, codec.ownerToken("private-user", "private-session"));
  assert.notEqual(token, codec.ownerToken("private-user", "new-session")); assert.notEqual(token, codec.ownerToken("another-user", "private-session"));
});

test("optional web configuration needs no processor private VAPID key and fails closed independently", () => {
  const subscription = validPushSubscription(), environment = { WEB_PUSH_ENABLED: "true", NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY: subscription.keys.p256dh, WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY: randomBytes(32).toString("base64url") };
  const configured = getWebPushConfiguration(environment); assert(configured.configured); assert(configured.codec); assert.equal(configured.vapidPublicKey, subscription.keys.p256dh);
  for (const input of [{}, { ...environment, WEB_PUSH_ENABLED: "false" }, { ...environment, NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY: "invalid" }, { ...environment, WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY: "invalid" }]) assert.deepEqual(getWebPushConfiguration(input), { configured: false, vapidPublicKey: null });
});

test("browser push DTOs reject private fields, incomplete ownership and noncanonical input", () => {
  const payload = { version: 1, type: "message", notificationId: randomUUID(), subscriptionGeneration: randomUUID(), plural: false };
  assert(isBrowserPushPayload(payload)); for (const extra of [{ body: "private" }, { conversationId: randomUUID() }, { userId: "private" }, { unreadCount: 1 }]) assert(!isBrowserPushPayload({ ...payload, ...extra }));
  assert(!isBrowserPushPayload({ ...payload, plural: 1 })); assert(!isBrowserPushPayload({ ...payload, notificationId: "not-a-uuid" }));
  const registration = { deviceId: randomUUID(), expectedGeneration: null, version: "0", subscription: validPushSubscription() }; assert(isBrowserPushRegistrationInput(registration));
  assert(!isBrowserPushRegistrationInput({ ...registration, version: "01" })); assert(!isBrowserPushRegistrationInput({ ...registration, userId: "private" }));
  const status = { configured: false, eligible: false, browserNotificationsEnabled: false, version: "0", deviceCount: 0, currentDevice: null, registrationGeneration: null, vapidPublicKey: null, ownerToken: null }; assert(isBrowserPushStatus(status));
  assert(!isBrowserPushStatus({ ...status, browserNotificationsEnabled: true })); assert(!isBrowserPushStatus({ ...status, endpoint: "private" }));
});
