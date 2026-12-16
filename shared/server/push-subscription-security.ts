import { createCipheriv, createDecipheriv, createHmac, ECDH, randomBytes, timingSafeEqual } from "node:crypto";
import { browserPushLimits, exactPushObject, isBrowserPushSubscription, type BrowserPushSubscription } from "../browser-push";

export class InvalidPushSubscription extends Error { constructor() { super("Invalid browser notification subscription."); } }
const invalid = (): never => { throw new InvalidPushSubscription(); };
// Vendor push services only. No configurable client destination or test bypass
// exists here. The transport separately pins safe DNS answers and rejects redirects.
export function validatePushEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length < 16 || value.length > browserPushLimits.endpointCharacters || /\s|\p{C}/u.test(value)) return invalid();
  let endpoint: URL; try { endpoint = new URL(value); } catch { return invalid(); }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.port || endpoint.hash || endpoint.href !== value) return invalid();
  const host = endpoint.hostname;
  const allowed = host === "fcm.googleapis.com" && /^\/(?:fcm\/send|wp)\/.+/.test(endpoint.pathname) ||
    host === "updates.push.services.mozilla.com" && /^\/wpush\/v[12]\/.+/.test(endpoint.pathname) ||
    host === "web.push.apple.com" && endpoint.pathname.length > 1 ||
    /^[a-z0-9-]+\.notify\.windows\.com$/.test(host) && endpoint.pathname.startsWith("/w/");
  if (!allowed) return invalid(); return endpoint.href;
}
function key(value: string, bytes: number): Buffer {
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length !== bytes || decoded.toString("base64url") !== value) return invalid(); return decoded;
}
export function validatePushSubscription(value: unknown, now = Date.now()): BrowserPushSubscription {
  if (!isBrowserPushSubscription(value)) return invalid();
  validatePushEndpoint(value.endpoint);
  const publicKey = key(value.keys.p256dh, 65); key(value.keys.auth, 16);
  try { const converted = ECDH.convertKey(publicKey, "prime256v1", undefined, undefined, "uncompressed"); if (publicKey[0] !== 4 || typeof converted === "string" || !converted.equals(publicKey)) return invalid(); }
  catch { return invalid(); }
  if (value.expirationTime !== null && value.expirationTime <= now) return invalid();
  return Object.freeze({ endpoint: value.endpoint, expirationTime: value.expirationTime, keys: Object.freeze({ ...value.keys }) });
}
export function createPushCredentialCodec(configuredKey: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(configuredKey)) throw new Error("Browser notification credential storage is unavailable.");
  const secret = key(configuredKey, 32);
  const cipherKey = createHmac("sha256", secret).update("tutorseekers/push-subscription/encryption/v1").digest();
  const fingerprintKey = createHmac("sha256", secret).update("tutorseekers/push-subscription/fingerprint/v1").digest();
  const sign = (scope: string, value: unknown) => createHmac("sha256", fingerprintKey).update(JSON.stringify([scope, value])).digest("hex");
  return Object.freeze({
    fingerprint: (endpoint: string) => sign("endpoint", validatePushEndpoint(endpoint)),
    ownerToken: (userId: string, sessionId: string) => sign("owner", [userId, sessionId]),
    sameCredentials(first: BrowserPushSubscription, second: BrowserPushSubscription) {
      const a = Buffer.from(sign("credentials", [first.endpoint, first.keys.p256dh, first.keys.auth]), "hex");
      const b = Buffer.from(sign("credentials", [second.endpoint, second.keys.p256dh, second.keys.auth]), "hex"); return timingSafeEqual(a, b);
    },
    encrypt(subscription: BrowserPushSubscription): string {
      validatePushSubscription(subscription);
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", cipherKey, nonce); cipher.setAAD(Buffer.from("push-credentials-v1"));
      const plaintext = JSON.stringify({ endpoint: subscription.endpoint, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth });
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return `p1.${nonce.toString("base64url")}.${ciphertext.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
    },
    decrypt(value: string): BrowserPushSubscription {
      try {
        if (value.length > 8_192 || !/^p1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/.test(value)) return invalid();
        const [, iv, encrypted, tag] = value.split("."), nonce = key(iv, 12), authentication = key(tag, 16), ciphertext = Buffer.from(encrypted, "base64url");
        if (ciphertext.toString("base64url") !== encrypted) return invalid();
        const decipher = createDecipheriv("aes-256-gcm", cipherKey, nonce); decipher.setAAD(Buffer.from("push-credentials-v1")); decipher.setAuthTag(authentication);
        const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"));
        if (!exactPushObject(parsed, ["endpoint", "p256dh", "auth"])) return invalid();
        return validatePushSubscription({ endpoint: parsed.endpoint, expirationTime: null, keys: { p256dh: parsed.p256dh, auth: parsed.auth } });
      } catch { return invalid(); }
    },
  });
}
export type PushCredentialCodec = ReturnType<typeof createPushCredentialCodec>;
