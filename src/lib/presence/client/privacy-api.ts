import { isAccountPrivacy, type AccountPrivacy } from "../../../../shared/account-privacy";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";

export function createPrivacyClient(identity: { userId: string; sessionId: string }) {
  const deadlines = { GET: 0, PATCH: 0 };
  const request = async (method: "GET" | "PATCH", body?: { shareOnlinePresence: boolean; version: string }, signal?: AbortSignal): Promise<AccountPrivacy> => {
    if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const remaining = deadlines[method] - Date.now(); if (remaining > 0) throw new MessagingClientError(429, remaining);
    const controller = new AbortController();
    let rejectAbort: (error: Error) => void = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(signal?.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal?.addEventListener("abort", abort, { once: true }); const timer = setTimeout(abort, 12_000);
    const receive = async () => {
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const response = await fetch("/api/account/privacy", { method, credentials: "same-origin", cache: "no-store", signal: controller.signal, headers: { [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) { const delay = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : 0; if (delay) deadlines[method] = Date.now() + delay; throw new MessagingClientError(response.status, delay); }
      const value: unknown = await response.json();
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!isAccountPrivacy(value)) throw new MessagingClientError(503);
      return value;
    };
    try { if (signal?.aborted) abort(); return await Promise.race([receive(), cancelled]); }
    catch (error) { if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  };
  return { get: (signal?: AbortSignal) => request("GET", undefined, signal), save: (value: boolean, version: string, signal?: AbortSignal) => request("PATCH", { shareOnlinePresence: value, version }, signal) };
}
