import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import ipaddr from "ipaddr.js";
import { generateRequestDetails } from "web-push";
import { isBrowserPushPayload, type BrowserPushPayload, type BrowserPushSubscription } from "../browser-push";
import { validatePushEndpoint, validatePushSubscription } from "./push-subscription-security";
import { validatePushSigningConfig, type PushSigningConfig } from "./push-config";

export type EncryptedPushRequest = Readonly<{ endpoint: string; method: string; headers: Readonly<Record<string, string | number>>; body: Buffer }>;
export type PushProviderResponse = Readonly<{ statusCode: number; retryAfter?: string }>;
export type PushRequestSender = (details: EncryptedPushRequest, signal: AbortSignal) => Promise<PushProviderResponse>;
export type PushTransport = Readonly<{ send(subscription: BrowserPushSubscription, payload: BrowserPushPayload, ttlSeconds: number, signal: AbortSignal, beforeSend?: () => Promise<boolean>): Promise<PushProviderResponse> }>;

export function isPublicPushAddress(address: string): boolean {
  try { return ipaddr.process(address).range() === "unicast"; } catch { return false; }
}
type PushAddress = Readonly<{ address: string; family: number }>;
export function createPinnedPushSender(options: Readonly<{ resolve?: (host: string, signal: AbortSignal) => Promise<readonly PushAddress[]>; request?: typeof httpsRequest }> = {}) {
 return async function pinnedRequest(details: EncryptedPushRequest, signal: AbortSignal, beforeSend?: () => Promise<boolean>, expiresBefore?: number): Promise<PushProviderResponse> {
  const url = new URL(validatePushEndpoint(details.endpoint)); signal.throwIfAborted();
  let addresses: readonly PushAddress[];
  if (options.resolve) addresses = await options.resolve(url.hostname, signal);
  else {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    const abort = () => resolver.cancel(); signal.addEventListener("abort", abort, { once: true });
    const answers = await Promise.allSettled([resolver.resolve4(url.hostname), resolver.resolve6(url.hostname)]).finally(() => signal.removeEventListener("abort", abort));
    addresses = answers.flatMap((answer, index) => answer.status === "fulfilled" ? answer.value.map((address) => ({ address, family: index === 0 ? 4 : 6 })) : []);
  }
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(({ address }) => isPublicPushAddress(address))) throw new Error("Push destination unavailable.");
  // Resolve once, require every answer to be public, pin the actual socket to
  // that validated answer and preserve the original TLS hostname. No redirects.
  const address = addresses[0];
  if (beforeSend && !await beforeSend()) return { statusCode: 0 };
  signal.throwIfAborted();
  const remaining = expiresBefore === undefined ? undefined : Math.floor((expiresBefore - Date.now()) / 1000);
  if (remaining !== undefined && remaining < 1) return { statusCode: 0 };
  return new Promise((resolve, reject) => {
    const request = (options.request ?? httpsRequest)(url, {
      method: details.method, headers: remaining === undefined ? details.headers : { ...details.headers, TTL: remaining }, agent: false, signal,
      servername: url.hostname, family: address.family,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
      maxHeaderSize: 16_384,
    }, (response) => {
      const value = response.headers["retry-after"];
      const retryAfter = typeof value === "string" && value.length <= 128 ? value : undefined;
      resolve({ statusCode: response.statusCode ?? 0, ...(retryAfter ? { retryAfter } : {}) });
      // Provider bodies may contain secrets and are neither read nor logged.
      response.destroy();
    });
    request.once("error", () => reject(new Error("Push provider unavailable.")));
    request.end(details.body);
  });
 };
}
const pinnedRequest = createPinnedPushSender();
export function createWebPushTransport(signing: PushSigningConfig, options: { sender?: PushRequestSender } = {}): PushTransport {
  validatePushSigningConfig(signing);
  return Object.freeze({
    async send(subscription, payload, ttlSeconds, signal, beforeSend) {
      validatePushSubscription(subscription); if (!isBrowserPushPayload(payload)) throw new Error("Invalid push payload.");
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600) throw new Error("Invalid push lifetime.");
      signal.throwIfAborted();
      const expiresBefore = Date.now() + ttlSeconds * 1000;
      const generated = generateRequestDetails(subscription, JSON.stringify(payload), {
        TTL: ttlSeconds, urgency: "normal", contentEncoding: "aes128gcm",
        vapidDetails: { subject: signing.subject, publicKey: signing.publicKey, privateKey: signing.privateKey },
      });
      if (!generated.body || generated.body.length > 4096 || generated.endpoint !== subscription.endpoint) throw new Error("Invalid push request.");
      const details: EncryptedPushRequest = { endpoint: generated.endpoint, method: generated.method, headers: generated.headers, body: generated.body };
      if (!options.sender) return pinnedRequest(details, signal, beforeSend, expiresBefore);
      // This dependency injection is programmatic, never an environment URL or
      // production route. Controlled tests still receive real encrypted bytes.
      if (beforeSend && !await beforeSend()) return { statusCode: 0 };
      signal.throwIfAborted();
      const remaining = Math.floor((expiresBefore - Date.now()) / 1000);
      if (remaining < 1) return { statusCode: 0 };
      return options.sender({ ...details, headers: { ...details.headers, TTL: remaining } }, signal);
    },
  });
}
