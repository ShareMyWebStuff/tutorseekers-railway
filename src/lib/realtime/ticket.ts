import { expectedSessionHeader, expectedUserHeader, isRealtimeTicket } from "../../../shared/realtime/ticket-format";
import { RealtimeClientError } from "./errors";
import { parseRetryAfterMs } from "./retry";

export type RealtimeSessionIdentity = Readonly<{ userId: string; sessionId: string; expiresAt: number }>;
export type RealtimeTicket = Readonly<{ ticket: string; expiresAt: number }>;

export async function requestRealtimeTicket(identity: RealtimeSessionIdentity, signal?: AbortSignal, options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {}): Promise<RealtimeTicket> {
  if (signal?.aborted) throw new RealtimeClientError("NETWORK_ERROR");
  const request = new AbortController();
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new RealtimeClientError("CONFIGURATION_INVALID");
  const now = options.now ?? Date.now;
  let timedOut = false;
  let rejectCancellation: (error: RealtimeClientError) => void = () => undefined;
  const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
  const abort = () => {
    request.abort();
    rejectCancellation(new RealtimeClientError(timedOut ? "TIMEOUT" : "NETWORK_ERROR"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
  try {
    const receiveTicket = async (): Promise<RealtimeTicket> => {
      if (request.signal.aborted) throw new RealtimeClientError("NETWORK_ERROR");
      const response = await (options.fetch ?? fetch)("/api/realtime/ticket", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: request.signal,
        headers: { [expectedUserHeader]: identity.userId, [expectedSessionHeader]: identity.sessionId },
      });
      if (request.signal.aborted) throw new RealtimeClientError(timedOut ? "TIMEOUT" : "NETWORK_ERROR");
      if (!response.ok) {
        if (response.status === 401) throw new RealtimeClientError("AUTH_REQUIRED");
        if (response.status === 403) throw new RealtimeClientError("FORBIDDEN");
        if (response.status === 429) throw new RealtimeClientError("RATE_LIMITED", { retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), now()) });
        throw new RealtimeClientError("AUTH_UNAVAILABLE", { retryAfterMs: response.headers.has("retry-after") ? parseRetryAfterMs(response.headers.get("retry-after"), now(), 5_000) : undefined });
      }
      const data: unknown = await response.json();
      if (request.signal.aborted) throw new RealtimeClientError(timedOut ? "TIMEOUT" : "NETWORK_ERROR");
      if (!data || typeof data !== "object" || !("ticket" in data) || !isRealtimeTicket(data.ticket) || !("expiresAt" in data) || typeof data.expiresAt !== "string") throw new RealtimeClientError("AUTH_INVALID");
      const expiresAt = Date.parse(data.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw new RealtimeClientError("AUTH_INVALID");
      return { ticket: data.ticket, expiresAt };
    };
    // Bound the complete operation, including a stalled response body. Abort alone
    // cannot settle an adapter that ignores its signal.
    return await Promise.race([receiveTicket(), cancellation]);
  } catch (error) {
    if (error instanceof RealtimeClientError) throw error;
    throw new RealtimeClientError(timedOut ? "TIMEOUT" : request.signal.aborted ? "NETWORK_ERROR" : "AUTH_UNAVAILABLE");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
