import type { RealtimeAuthErrorCode } from "../../../shared/realtime";

export type RealtimeClientErrorCode = RealtimeAuthErrorCode | "FORBIDDEN" | "RATE_LIMITED" | "NETWORK_ERROR" | "TIMEOUT" | "CONFIGURATION_INVALID";

export class RealtimeClientError extends Error {
  readonly retryAfterMs: number | null;
  constructor(readonly code: RealtimeClientErrorCode, options: { retryAfterMs?: number } = {}) {
    super("Realtime connection could not be established.");
    this.name = "RealtimeClientError";
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function socketErrorCode(error: unknown): RealtimeClientErrorCode {
  const data = error && typeof error === "object" && "data" in error ? error.data : undefined;
  const code = data && typeof data === "object" && "code" in data ? data.code : undefined;
  return code === "AUTH_REQUIRED" || code === "AUTH_INVALID" || code === "AUTH_UNAVAILABLE" || code === "SESSION_REVOKED" ? code : "NETWORK_ERROR";
}
