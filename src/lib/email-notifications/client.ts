import type { EmailNotificationPreference, EmailNotificationPreferenceUpdate } from "../../../shared/email-notifications";
import { isEmailNotificationPreference, isEmailNotificationPreferenceUpdate } from "../../../shared/email-notifications";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../../shared/messaging";
import { MessagingClientError } from "../messaging/client/errors";
import { parseRetryAfterMs } from "../realtime/retry";

export function createEmailPreferenceClient(identity: Readonly<{ userId: string; sessionId: string }>, fetcher: typeof fetch = fetch) {
  async function request(input: EmailNotificationPreferenceUpdate | undefined, signal: AbortSignal): Promise<EmailNotificationPreference> {
    if (input !== undefined && !isEmailNotificationPreferenceUpdate(input)) throw new MessagingClientError(400);
    if (signal.aborted) throw new DOMException("Request cancelled", "AbortError");
    const controller = new AbortController();
    let rejectCancellation: (reason: Error) => void = () => undefined;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const abort = () => { controller.abort(); rejectCancellation(signal.aborted ? new DOMException("Request cancelled", "AbortError") : new MessagingClientError(503)); };
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 12_000);
    if (signal.aborted) abort();
    const receive = async () => {
      const response = await fetcher("/api/notifications/email/preferences", { method: input === undefined ? "GET" : "PATCH", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, ...(input === undefined ? {} : { "Content-Type": "application/json" }) }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!response.ok) { try { await response.body?.cancel(); } catch { /* Keep the generic HTTP category. */ } throw new MessagingClientError(response.status, response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : 0); }
      const value: unknown = await response.json();
      if (controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      if (!isEmailNotificationPreference(value)) throw new MessagingClientError(503);
      return value;
    };
    try { return await Promise.race([receive(), cancellation]); }
    catch (error) { if (signal.aborted) throw new DOMException("Request cancelled", "AbortError"); if (error instanceof MessagingClientError) throw error; throw new MessagingClientError(503); }
    finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
  }
  return Object.freeze({ get: (signal: AbortSignal) => request(undefined, signal), update: (input: EmailNotificationPreferenceUpdate, signal: AbortSignal) => request(input, signal) });
}

export type EmailPreferenceClient = ReturnType<typeof createEmailPreferenceClient>;
