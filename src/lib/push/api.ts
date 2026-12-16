import { exactPushObject, isBrowserPushPreferenceInput, isBrowserPushRegistrationInput, isBrowserPushRemoveInput, isPushUuid, isPushVersion, pushDeviceHeader, pushGenerationHeader } from "../../../shared/browser-push";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { validatePushSubscription } from "../../../shared/server/push-subscription-security";
import { BrowserPushError, pushRateLimits, type PushDeviceHints, type PushRateAction, type createPushRepository } from "./repository";

export type BrowserPushApiService = Readonly<{ actor: TrustedMessagingActor; repository: ReturnType<typeof createPushRepository> }>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<BrowserPushApiService>; trustedOrigins(): readonly string[]; limits?: Partial<typeof pushRateLimits> }>;
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Cookie" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const invalid = (): never => { throw new BrowserPushError(400, "INVALID_INPUT"); };
async function body(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 8_192)) throw new BrowserPushError(Number(length) > 8_192 ? 413 : 400, Number(length) > 8_192 ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT");
  if (!request.body) return invalid();
  const reader = request.body.getReader(); let cancel!: (error: Error) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { cancel = reject; });
  const abort = () => { void reader.cancel().catch(() => undefined); cancel(new BrowserPushError(400, "INVALID_INPUT")); };
  const timeout = setTimeout(abort, 5_000); request.signal.addEventListener("abort", abort, { once: true });
  const read = async () => {
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 8_192) { void reader.cancel().catch(() => undefined); throw new BrowserPushError(413, "PAYLOAD_TOO_LARGE"); } chunks.push(next.value); }
      const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return invalid(); }
    } finally { reader.releaseLock(); }
  };
  if (request.signal.aborted) abort();
  try { return await Promise.race([read(), cancellation]); } finally { clearTimeout(timeout); request.signal.removeEventListener("abort", abort); }
}
function hints(request: Request): PushDeviceHints {
  const deviceId = request.headers.get(pushDeviceHeader), generation = request.headers.get(pushGenerationHeader);
  if (deviceId !== null && !isPushUuid(deviceId) || generation !== null && (!deviceId || !isPushUuid(generation))) return invalid();
  return { ...(deviceId ? { deviceId } : {}), ...(generation ? { generation } : {}) };
}
export function createBrowserPushApi(dependencies: Dependencies) {
  const limits = { ...pushRateLimits, ...dependencies.limits };
  const run = (method: string, action: PushRateAction, operation: (service: BrowserPushApiService, request: Request, hints: PushDeviceHints) => Promise<unknown>) => async (request: Request): Promise<Response> => {
    try {
      if (request.method !== method) { const response = json({ error: { code: "INVALID_INPUT", message: "This request is not permitted." } }, 405); response.headers.set("Allow", method); return response; }
      if ([...new URL(request.url).searchParams].length) return invalid();
      const origin = request.headers.get("origin");
      if (request.headers.get("sec-fetch-site") === "cross-site" || origin !== null && !dependencies.trustedOrigins().includes(origin) || method !== "GET" && origin === null) throw new BrowserPushError(403, "FORBIDDEN");
      if (method !== "GET" && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) throw new BrowserPushError(415, "INVALID_INPUT");
      const device = hints(request), service = await dependencies.getService(request.headers), identity = getMessagingActorIdentity(service.actor);
      const expectedUser = request.headers.get(messagingExpectedUserHeader), expectedSession = request.headers.get(messagingExpectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new BrowserPushError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, action, limits[action]); if (!rate.allowed) throw new BrowserPushError(429, "RATE_LIMITED", rate.retryAfter);
      return json(await operation(service, request, device));
    } catch (error) {
      const mapped = error instanceof BrowserPushError ? error : error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED" ? new BrowserPushError(401, "AUTHENTICATION_REQUIRED") : new BrowserPushError(503, "UNAVAILABLE");
      const message = mapped.code === "AUTHENTICATION_REQUIRED" ? "Please sign in to manage browser notifications." : mapped.code === "PREFERENCE_CONFLICT" || mapped.code === "DEVICE_CONFLICT" ? "Notification settings have changed. Refresh and try again." : mapped.code === "DEVICE_LIMIT" ? "The account has reached its notification device limit." : mapped.code === "RATE_LIMITED" ? "Please wait before trying again." : mapped.code === "UNAVAILABLE" ? "Browser notifications are temporarily unavailable." : "This browser notification request could not be completed.";
      const response = json({ error: { code: mapped.code, message } }, mapped.status); if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter)); return response;
    }
  };
  return Object.freeze({
    status: run("GET", "push-status", (service, _request, device) => service.repository.get(service.actor, device)),
    preferences: run("PATCH", "push-preferences", async (service, request, device) => { const input = await body(request); if (!isBrowserPushPreferenceInput(input)) return invalid(); return service.repository.preference(service.actor, input, device); }),
    register: run("POST", "push-register", async (service, request) => { const input = await body(request); if (!isBrowserPushRegistrationInput(input)) return invalid(); try { validatePushSubscription(input.subscription); } catch { return invalid(); } const rate = await service.repository.endpointRate(service.actor, input.subscription.endpoint); if (!rate.allowed) throw new BrowserPushError(429, "RATE_LIMITED", rate.retryAfter); return service.repository.register(service.actor, input); }),
    remove: run("DELETE", "push-remove", async (service, request) => { const input = await body(request); if (!isBrowserPushRemoveInput(input)) return invalid(); return service.repository.remove(service.actor, input); }),
    disableAll: run("DELETE", "push-preferences", async (service, request, device) => { const input = await body(request); if (!exactPushObject(input, ["version"]) || !isPushVersion(input.version)) return invalid(); return service.repository.disableAll(service.actor, input.version, device); }),
  });
}
