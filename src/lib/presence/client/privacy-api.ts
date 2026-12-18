import { accountPrivacyVersion, accountPrivacyRoomVersion, accountPrivacyTypingVersion, accountPrivacyVersionHeader, isAccountPrivacy, isAccountPrivacyUpdateV2, isAccountPrivacyV2, isAccountPrivacyUpdateV3, isAccountPrivacyV3, isAccountPrivacyUpdateV4, isAccountPrivacyV4, type AccountPrivacy, type AccountPrivacyUpdateV2, type AccountPrivacyV2, type AccountPrivacyUpdateV3, type AccountPrivacyV3, type AccountPrivacyUpdateV4, type AccountPrivacyV4 } from "../../../../shared/account-privacy";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";

export function createPrivacyClient(identity: { userId: string; sessionId: string }) {
  const deadlines = { GET: 0, PATCH: 0 };
  const request = async <Result extends AccountPrivacy>(method: "GET" | "PATCH", body?: AccountPrivacyUpdateV4, signal?: AbortSignal, extended: false | "2" | "3" | "4" = false): Promise<Result> => {
    if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const remaining = deadlines[method] - Date.now(); if (remaining > 0) throw new MessagingClientError(429, remaining);
    const controller = new AbortController();
    let rejectAbort: (error: Error) => void = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(signal?.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal?.addEventListener("abort", abort, { once: true }); const timer = setTimeout(abort, 12_000);
    const receive = async () => {
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const response = await fetch("/api/account/privacy", { method, credentials: "same-origin", cache: "no-store", signal: controller.signal, headers: { [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, ...(extended ? { [accountPrivacyVersionHeader]: extended } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) { const delay = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : 0; if (delay) deadlines[method] = Date.now() + delay; throw new MessagingClientError(response.status, delay); }
      const value: unknown = await response.json();
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const legacy = isAccountPrivacy(value), v2 = isAccountPrivacyV2(value), v3 = isAccountPrivacyV3(value), v4 = isAccountPrivacyV4(value);
      if (!(extended === "4" ? v4 || v3 || v2 || legacy : extended === "3" ? v3 || v2 || legacy : extended ? v2 || legacy : legacy)) throw new MessagingClientError(503);
      if (body?.shareRoomPresence !== undefined && !(v3 || extended === "4" && v4)) throw new MessagingClientError(503);
      if (body?.shareRoomTyping !== undefined && !(extended === "4" && v4)) throw new MessagingClientError(503);
      return value as Result;
    };
    try { if (signal?.aborted) abort(); return await Promise.race([receive(), cancelled]); }
    catch (error) { if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  };
  return {
    get: (signal?: AbortSignal) => request<AccountPrivacy>("GET", undefined, signal),
    save: (value: boolean, version: string, signal?: AbortSignal) => request<AccountPrivacy>("PATCH", { shareOnlinePresence: value, version }, signal),
    getV2: (signal?: AbortSignal) => request<AccountPrivacy | AccountPrivacyV2>("GET", undefined, signal, accountPrivacyVersion),
    saveV2: (body: AccountPrivacyUpdateV2, signal?: AbortSignal) => isAccountPrivacyUpdateV2(body) ? request<AccountPrivacy | AccountPrivacyV2>("PATCH", body, signal, accountPrivacyVersion) : Promise.reject(new MessagingClientError(400)),
    getV3: (signal?: AbortSignal) => request<AccountPrivacy | AccountPrivacyV2 | AccountPrivacyV3>("GET", undefined, signal, accountPrivacyRoomVersion),
    saveV3: (body: AccountPrivacyUpdateV3, signal?: AbortSignal) => isAccountPrivacyUpdateV3(body) ? request<AccountPrivacy | AccountPrivacyV2 | AccountPrivacyV3>("PATCH", body, signal, accountPrivacyRoomVersion) : Promise.reject(new MessagingClientError(400)),
    getV4: (signal?: AbortSignal) => request<AccountPrivacy | AccountPrivacyV2 | AccountPrivacyV3 | AccountPrivacyV4>("GET", undefined, signal, accountPrivacyTypingVersion),
    saveV4: (body: AccountPrivacyUpdateV4, signal?: AbortSignal) => isAccountPrivacyUpdateV4(body) ? request<AccountPrivacy | AccountPrivacyV2 | AccountPrivacyV3 | AccountPrivacyV4>("PATCH", body, signal, accountPrivacyTypingVersion) : Promise.reject(new MessagingClientError(400)),
  };
}
