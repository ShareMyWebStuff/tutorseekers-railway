import assert from "node:assert/strict";
import { createECDH, createPublicKey, randomBytes, randomUUID, type ECDH } from "node:crypto";
import { createRequire } from "node:module";
import type { BrowserPushSubscription } from "../shared/browser-push.js";

const requireFixture = createRequire(__filename);
const ece = requireFixture("http_ece") as { decrypt(bytes: Buffer, options: { version: "aes128gcm"; privateKey: ECDH; authSecret: string }): Buffer };
const jws = requireFixture("jws") as { verify(token: string, algorithm: "ES256", publicKey: string): boolean };
export type ControlledPushPayload = Readonly<{ version: 1; type: "message"; notificationId: string; subscriptionGeneration: string; plural: boolean }>;
type EncryptedRequest = Readonly<{ endpoint: string; method: string; headers: Readonly<Record<string, string | number>>; body: Buffer }>;
type Outcome = Readonly<{ statusCode: number; retryAfter?: string }> | "network-error";
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

/** Controlled receiver for actual maintained-library encryption and VAPID.
 * No HTTP request, provider enrolment, real endpoint or customer device exists.
 * Receiver secrets and encrypted request details never enter diagnostics. */
export function createControlledPushProvider(publicKey: string, subject: string, options: { retainPayloads?: number } = {}) {
  const key = Buffer.from(publicKey, "base64url"); assert(key.length === 65 && key[0] === 4);
  const verificationKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33).toString("base64url") }, format: "jwk" }).export({ type: "spki", format: "pem" }).toString();
  const receivers = new Map<string, { key: ECDH; auth: string; ordinal: number }>();
  const outcomes: Outcome[] = [];
  const retained: { receiver: number; payload: ControlledPushPayload; statusCode: number; at: number }[] = [];
  const holds: { gate: Promise<void>; release(): void }[] = [];
  const allHolds = new Set<{ release(): void }>();
  const statistics = { requests: 0, accepted: 0, active: 0, maximumActive: 0, encryptedVerified: 0, vapidVerified: 0, aborted: 0, networkErrors: 0, encryptedBytes: 0, statuses: {} as Record<string, number> };
  const maximumRetained = options.retainPayloads ?? 128;
  assert(Number.isSafeInteger(maximumRetained) && maximumRetained >= 0 && maximumRetained <= 10_000);
  const provider = {
    createReceiver(): BrowserPushSubscription {
      const receiverKey = createECDH("prime256v1"); receiverKey.generateKeys();
      const endpoint = `https://fcm.googleapis.com/fcm/send/tsrt012-${randomUUID()}`;
      const auth = randomBytes(16).toString("base64url");
      receivers.set(endpoint, { key: receiverKey, auth, ordinal: receivers.size + 1 });
      return { endpoint, expirationTime: null, keys: { p256dh: receiverKey.getPublicKey().toString("base64url"), auth } };
    },
    queue(...values: readonly Outcome[]) { outcomes.push(...values); },
    holdNext() {
      let release!: () => void;
      const gate = new Promise<void>((done) => { release = done; });
      const hold = { gate, release }; holds.push(hold); allHolds.add(hold);
      return { release: () => { hold.release(); allHolds.delete(hold); } };
    },
    async send(request: EncryptedRequest, signal: AbortSignal): Promise<{ statusCode: number; retryAfter?: string }> {
      signal.throwIfAborted(); statistics.requests++; statistics.active++;
      statistics.maximumActive = Math.max(statistics.maximumActive, statistics.active);
      let abortListener: (() => void) | undefined;
      try {
        const receiver = receivers.get(request.endpoint); assert(receiver, "A controlled request targeted an unknown synthetic receiver.");
        assert(request.method === "POST" && Buffer.isBuffer(request.body), "The controlled provider did not receive an encrypted Web Push request.");
        const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), String(value)]));
        assert.equal(headers["content-encoding"], "aes128gcm");
        const authorization = /^vapid t=([^,\s]+),\s*k=([^,\s]+)$/.exec(headers.authorization ?? "");
        assert(authorization && authorization[2] === publicKey, "The encrypted request did not carry the configured VAPID key.");
        assert(jws.verify(authorization[1], "ES256", verificationKey), "The maintained VAPID signature did not verify.");
        const jwt: unknown = JSON.parse(Buffer.from(authorization[1].split(".")[1], "base64url").toString("utf8"));
        assert(jwt && typeof jwt === "object" && "aud" in jwt && jwt.aud === new URL(request.endpoint).origin && "sub" in jwt && jwt.sub === subject && "exp" in jwt && typeof jwt.exp === "number" && jwt.exp * 1_000 > Date.now() && jwt.exp * 1_000 <= Date.now() + 24 * 60 * 60 * 1_000 + 5_000, "The VAPID audience, subject or lifetime did not match this controlled request.");
        statistics.vapidVerified++;
        const plaintext = ece.decrypt(request.body, { version: "aes128gcm", privateKey: receiver.key, authSecret: receiver.auth });
        const payload: unknown = JSON.parse(plaintext.toString("utf8"));
        assert(payload && typeof payload === "object" && !Array.isArray(payload) && Object.keys(payload).sort().join(",") === "notificationId,plural,subscriptionGeneration,type,version" && "version" in payload && payload.version === 1 && "type" in payload && payload.type === "message" && "notificationId" in payload && uuid(payload.notificationId) && "subscriptionGeneration" in payload && uuid(payload.subscriptionGeneration) && "plural" in payload && typeof payload.plural === "boolean", "The decrypted request contained an unsupported or nonminimal notification payload.");
        statistics.encryptedVerified++; statistics.encryptedBytes += request.body.byteLength;
        const hold = holds.shift();
        if (hold) {
          const aborted = new Promise<never>((_, reject) => { abortListener = () => reject(new DOMException("The controlled dispatch was aborted.", "AbortError")); signal.addEventListener("abort", abortListener, { once: true }); });
          await Promise.race([hold.gate, aborted]); allHolds.delete(hold); signal.throwIfAborted();
        }
        const outcome = outcomes.shift() ?? { statusCode: 201 };
        if (outcome === "network-error") { statistics.networkErrors++; throw new Error("Controlled push transport interruption."); }
        statistics.statuses[outcome.statusCode] = (statistics.statuses[outcome.statusCode] ?? 0) + 1;
        if (outcome.statusCode >= 200 && outcome.statusCode < 300) statistics.accepted++;
        if (retained.length < maximumRetained) retained.push({ receiver: receiver.ordinal, payload: payload as ControlledPushPayload, statusCode: outcome.statusCode, at: performance.now() });
        return outcome;
      } catch (error) {
        if (signal.aborted) statistics.aborted++;
        throw error;
      } finally { if (abortListener) signal.removeEventListener("abort", abortListener); statistics.active--; }
    },
    deliveries: () => retained.map((item) => ({ ...item })),
    diagnostics: () => ({ ...statistics, statuses: { ...statistics.statuses }, syntheticReceivers: receivers.size, retainedMinimalPayloads: retained.length, externalNetworkRequests: 0, externalProviderDelivery: false }),
    close() { for (const hold of allHolds) hold.release(); allHolds.clear(); holds.length = 0; },
  };
  return provider;
}
