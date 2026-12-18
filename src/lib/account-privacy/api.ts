import { accountPrivacyVersionHeader, isAccountPrivacyUpdate, isAccountPrivacyUpdateV2, isAccountPrivacyUpdateV3, isAccountPrivacyUpdateV4 } from "../../../shared/account-privacy";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { getMessagingActorIdentity, type TrustedMessagingActor } from "../messaging/actor";
import { MessagingError } from "../messaging/types";
import { AccountPrivacyError, accountPrivacyRateLimits, type AccountPrivacyRateAction, type createAccountPrivacyRepository } from "./repository";

type PrivacyRepository = ReturnType<typeof createAccountPrivacyRepository>;
export type AccountPrivacyService = Readonly<{ actor: TrustedMessagingActor; repository: Pick<PrivacyRepository, "get" | "update" | "rateLimit"> & Partial<Pick<PrivacyRepository, "getV2" | "updateV2" | "getV3" | "updateV3" | "getV4" | "updateV4">> }>;
type Dependencies = Readonly<{ getService(headers: Headers): Promise<AccountPrivacyService>; trustedOrigins(): readonly string[]; limits?: Partial<typeof accountPrivacyRateLimits> }>;
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Vary": "Cookie" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const invalid = (): never => { throw new AccountPrivacyError(400, "INVALID_INPUT"); };
async function body(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 1_024)) throw new AccountPrivacyError(Number(length) > 1_024 ? 413 : 400, Number(length) > 1_024 ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT");
  if (!request.body) return invalid();
  const reader = request.body.getReader();
  let cancel!: (error: Error) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { cancel = reject; });
  const abort = () => { void reader.cancel().catch(() => undefined); cancel(new AccountPrivacyError(400, "INVALID_INPUT")); };
  const timeout = setTimeout(abort, 5_000);
  request.signal.addEventListener("abort", abort, { once: true });
  const read = async () => {
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        size += next.value.byteLength;
        if (size > 1_024) { void reader.cancel().catch(() => undefined); throw new AccountPrivacyError(413, "PAYLOAD_TOO_LARGE"); }
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return invalid(); }
    } finally { reader.releaseLock(); }
  };
  if (request.signal.aborted) abort();
  try { return await Promise.race([read(), cancellation]); }
  finally { clearTimeout(timeout); request.signal.removeEventListener("abort", abort); }
}
export function createAccountPrivacyApi(dependencies: Dependencies) {
  const limits = { ...accountPrivacyRateLimits, ...dependencies.limits };
  const execute = async (request: Request, method: "GET" | "PATCH") => {
    try {
      if (request.method !== method) { const result = json({ error: { code: "INVALID_INPUT", message: "This request is not permitted." } }, 405); result.headers.set("Allow", "GET, PATCH"); return result; }
      if ([...new URL(request.url).searchParams].length) return invalid();
      const version = request.headers.get(accountPrivacyVersionHeader);
      if (version !== null && version !== "2" && version !== "3" && version !== "4") return invalid();
      const v2 = version === "2";
      const v3 = version === "3";
      const v4 = version === "4";
      const origin = request.headers.get("origin"), origins = dependencies.trustedOrigins();
      if (request.headers.get("sec-fetch-site") === "cross-site" || origin !== null && !origins.includes(origin) || request.method === "PATCH" && origin === null) throw new AccountPrivacyError(403, "FORBIDDEN");
      if (request.method === "PATCH" && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) throw new AccountPrivacyError(415, "INVALID_INPUT");
      const service = await dependencies.getService(request.headers), identity = getMessagingActorIdentity(service.actor);
      const expectedUser = request.headers.get(messagingExpectedUserHeader), expectedSession = request.headers.get(messagingExpectedSessionHeader);
      if ((expectedUser !== null || expectedSession !== null) && (expectedUser !== identity.userId || expectedSession !== identity.sessionId)) throw new AccountPrivacyError(401, "AUTHENTICATION_REQUIRED");
      const action: AccountPrivacyRateAction = request.method === "GET" ? "privacy-read" : "privacy-write";
      const rate = await service.repository.rateLimit(service.actor, action, limits[action]);
      if (!rate.allowed) throw new AccountPrivacyError(429, "RATE_LIMITED", rate.retryAfter);
      if (request.method === "GET") {
        if (v4) { if (!service.repository.getV4) throw new AccountPrivacyError(503, "UNAVAILABLE"); return json(await service.repository.getV4(service.actor)); }
        if (v3) { if (!service.repository.getV3) throw new AccountPrivacyError(503, "UNAVAILABLE"); return json(await service.repository.getV3(service.actor)); }
        if (v2 && !service.repository.getV2) throw new AccountPrivacyError(503, "UNAVAILABLE");
        return json(v2 ? await service.repository.getV2!(service.actor) : await service.repository.get(service.actor));
      }
      const input = await body(request);
      if (v4) { if (!isAccountPrivacyUpdateV4(input)) return invalid(); if (!service.repository.updateV4) throw new AccountPrivacyError(503, "UNAVAILABLE"); return json(await service.repository.updateV4(service.actor, input)); }
      if (v3) { if (!isAccountPrivacyUpdateV3(input)) return invalid(); if (!service.repository.updateV3) throw new AccountPrivacyError(503, "UNAVAILABLE"); return json(await service.repository.updateV3(service.actor, input)); }
      if (v2) { if (!isAccountPrivacyUpdateV2(input)) return invalid(); if (!service.repository.updateV2) throw new AccountPrivacyError(503, "UNAVAILABLE"); return json(await service.repository.updateV2(service.actor, input)); }
      if (!isAccountPrivacyUpdate(input)) return invalid();
      return json(await service.repository.update(service.actor, input));
    } catch (error) {
      const mapped = error instanceof AccountPrivacyError ? error : error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED" ? new AccountPrivacyError(401, "AUTHENTICATION_REQUIRED") : new AccountPrivacyError(503, "UNAVAILABLE");
      const message = mapped.code === "PREFERENCE_CONFLICT" ? "Privacy settings have changed. Refresh and try again." : mapped.code === "AUTHENTICATION_REQUIRED" ? "Please sign in to manage privacy settings." : mapped.code === "RATE_LIMITED" ? "Please wait before trying again." : mapped.code === "UNAVAILABLE" ? "Privacy settings are temporarily unavailable. Please try again." : "This privacy request could not be completed.";
      const result = json({ error: { code: mapped.code, message } }, mapped.status);
      if (mapped.retryAfter !== undefined) result.headers.set("Retry-After", String(mapped.retryAfter));
      return result;
    }
  };
  return Object.freeze({ get: (request: Request) => execute(request, "GET"), patch: (request: Request) => execute(request, "PATCH") });
}
