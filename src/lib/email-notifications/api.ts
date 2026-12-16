import { isEmailNotificationPreferenceUpdate } from "../../../shared/email-notifications";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { EmailPreferenceError, emailPreferenceRateLimits, type EmailPreferenceRateAction, type createEmailPreferenceRepository } from "./repository";

export type EmailPreferenceApiService = Readonly<{ actor: TrustedMessagingActor; repository: ReturnType<typeof createEmailPreferenceRepository> }>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<EmailPreferenceApiService>; trustedOrigins(): readonly string[]; limits?: Partial<typeof emailPreferenceRateLimits> }>;
const privateHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Cookie" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: privateHeaders });
const invalid = (): never => { throw new EmailPreferenceError(400, "INVALID_INPUT"); };
async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 1_024)) throw new EmailPreferenceError(Number(length) > 1_024 ? 413 : 400, Number(length) > 1_024 ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT");
  if (!request.body) return invalid();
  const reader = request.body.getReader();
  let cancel!: (error: Error) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { cancel = reject; });
  const abort = () => { void reader.cancel().catch(() => undefined); cancel(new EmailPreferenceError(400, "INVALID_INPUT")); };
  const timer = setTimeout(abort, 5_000);
  request.signal.addEventListener("abort", abort, { once: true });
  const read = async () => {
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 1_024) { void reader.cancel().catch(() => undefined); throw new EmailPreferenceError(413, "PAYLOAD_TOO_LARGE"); } chunks.push(next.value); }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return invalid(); }
    } finally { reader.releaseLock(); }
  };
  if (request.signal.aborted) abort();
  try { return await Promise.race([read(), cancellation]); }
  finally { clearTimeout(timer); request.signal.removeEventListener("abort", abort); }
}

export function createEmailPreferenceApi(dependencies: Dependencies) {
  const limits = { ...emailPreferenceRateLimits, ...dependencies.limits };
  const run = (method: "GET" | "PATCH", action: EmailPreferenceRateAction, operation: (service: EmailPreferenceApiService, request: Request) => Promise<unknown>) => async (request: Request): Promise<Response> => {
    try {
      if (request.method !== method) { const response = json({ error: { code: "INVALID_INPUT", message: "This request is not permitted." } }, 405); response.headers.set("Allow", method); return response; }
      if ([...new URL(request.url).searchParams].length) return invalid();
      const origin = request.headers.get("origin");
      if (request.headers.get("sec-fetch-site") === "cross-site" || origin !== null && !dependencies.trustedOrigins().includes(origin) || method !== "GET" && origin === null) throw new EmailPreferenceError(403, "FORBIDDEN");
      if (method === "PATCH" && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) throw new EmailPreferenceError(415, "INVALID_INPUT");
      const service = await dependencies.getService(request.headers), identity = getMessagingActorIdentity(service.actor);
      const expectedUser = request.headers.get(messagingExpectedUserHeader), expectedSession = request.headers.get(messagingExpectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new EmailPreferenceError(401, "AUTHENTICATION_REQUIRED");
      const rate = await service.repository.rateLimit(service.actor, action, limits[action]);
      if (!rate.allowed) throw new EmailPreferenceError(429, "RATE_LIMITED", rate.retryAfter);
      return json(await operation(service, request));
    } catch (error) {
      const mapped = error instanceof EmailPreferenceError ? error : error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED" ? new EmailPreferenceError(401, "AUTHENTICATION_REQUIRED") : new EmailPreferenceError(503, "UNAVAILABLE");
      const message = mapped.code === "AUTHENTICATION_REQUIRED" ? "Please sign in to manage email notifications." : mapped.code === "PREFERENCE_CONFLICT" ? "Notification settings have changed. Refresh and try again." : mapped.code === "RATE_LIMITED" ? "Please wait before trying again." : mapped.code === "UNAVAILABLE" ? "Email notification settings are temporarily unavailable." : "This email notification request could not be completed.";
      const response = json({ error: { code: mapped.code, message } }, mapped.status);
      if (mapped.retryAfter !== undefined) response.headers.set("Retry-After", String(mapped.retryAfter));
      return response;
    }
  };
  return Object.freeze({
    get: run("GET", "email-status", (service) => service.repository.get(service.actor)),
    update: run("PATCH", "email-preferences", async (service, request) => { const input = await readBody(request); if (!isEmailNotificationPreferenceUpdate(input)) return invalid(); return service.repository.update(service.actor, input); }),
  });
}
