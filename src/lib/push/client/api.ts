import { isBrowserPushStatus, isBrowserPushRegistrationInput, isBrowserPushPreferenceInput, isBrowserPushRemoveInput, isPushUuid, pushDeviceHeader, pushGenerationHeader, type BrowserPushStatus, type BrowserPushRegistrationInput, type BrowserPushPreferenceInput, type BrowserPushRemoveInput } from "../../../../shared/browser-push";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../../shared/messaging";
import { MessagingClientError } from "../../messaging/client/errors";
import { parseRetryAfterMs } from "../../realtime/retry";

export type PushDeviceHint = Readonly<{ deviceId: string; generation: string }>;
export function createPushClient(identity: Readonly<{ userId: string; sessionId: string }>) {
  const deadlines = new Map<string, number>();
  async function request<Result>(path: string, method: "GET" | "POST" | "PATCH" | "DELETE", validate: (value: unknown) => boolean, options: { body?: unknown; hint?: PushDeviceHint; signal?: AbortSignal } = {}): Promise<Result> {
    if (options.signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
    const action = `${method}:${path}`, remaining = (deadlines.get(action) ?? 0) - Date.now();
    if (remaining > 0) throw new MessagingClientError(429, remaining);
    const controller = new AbortController();
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const abort = () => { controller.abort(); rejectCancellation(options.signal?.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    options.signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 12_000);
    const receive = async (): Promise<Result> => {
      const response = await fetch(`/api/notifications/push/${path}`, { method, signal: controller.signal, credentials: "same-origin", cache: "no-store", headers: {
        [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId,
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(options.hint ? { [pushDeviceHeader]: options.hint.deviceId, [pushGenerationHeader]: options.hint.generation } : {}),
      }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) {
        const delay = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : 0;
        if (response.status === 429) deadlines.set(action, Date.now() + delay);
        try { await response.body?.cancel(); } catch { /* Preserve the original safe HTTP status. */ }
        throw new MessagingClientError(response.status, delay);
      }
      const result: unknown = await response.json();
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!validate(result)) throw new MessagingClientError(503);
      return result as Result;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (error) { if (options.signal?.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { clearTimeout(timeout); options.signal?.removeEventListener("abort", abort); }
  }
  return {
    status: (hint?: PushDeviceHint, signal?: AbortSignal) => request<BrowserPushStatus>("status", "GET", isBrowserPushStatus, { hint, signal }),
    preference: (body: BrowserPushPreferenceInput, signal?: AbortSignal, hint?: PushDeviceHint) => isBrowserPushPreferenceInput(body) ? request<BrowserPushStatus>("preferences", "PATCH", isBrowserPushStatus, { body, signal, hint }) : Promise.reject(new MessagingClientError(400)),
    register: (body: BrowserPushRegistrationInput, signal?: AbortSignal) => isBrowserPushRegistrationInput(body) ? request<BrowserPushStatus>("subscriptions", "POST", isBrowserPushStatus, { body, signal }) : Promise.reject(new MessagingClientError(400)),
    remove: (body: BrowserPushRemoveInput, signal?: AbortSignal) => isBrowserPushRemoveInput(body) ? request<{ revoked: true; generation: string | null }>("subscriptions/current", "DELETE", (value) => !!value && typeof value === "object" && Object.keys(value).sort().join(",") === "generation,revoked" && "revoked" in value && value.revoked === true && "generation" in value && (value.generation === null || isPushUuid(value.generation)), { body, signal }) : Promise.reject(new MessagingClientError(400)),
    disableAll: (version: string, signal?: AbortSignal, hint?: PushDeviceHint) => request<BrowserPushStatus>("subscriptions", "DELETE", isBrowserPushStatus, { body: { version }, signal, hint }),
  };
}
export type PushClient = ReturnType<typeof createPushClient>;
