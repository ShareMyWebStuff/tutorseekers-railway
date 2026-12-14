import type { RealtimeAuthErrorCode } from "../../../shared/realtime";

export type SocketAuthenticationError = Error & { data: { code: RealtimeAuthErrorCode } };

export function socketAuthenticationError(code: RealtimeAuthErrorCode): SocketAuthenticationError {
  const message = code === "AUTH_REQUIRED" || code === "SESSION_REVOKED"
    ? "Authentication required."
    : code === "AUTH_UNAVAILABLE" ? "Authentication temporarily unavailable." : "Authentication invalid.";
  return Object.assign(new Error(message), { data: { code } });
}
