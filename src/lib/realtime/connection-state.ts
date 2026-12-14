import type { RealtimeClientErrorCode } from "./errors";

export type RealtimeStatus = "idle" | "unauthenticated" | "connecting" | "connected" | "reconnecting" | "offline" | "unavailable" | "authentication-required" | "disabled";
export type RealtimeConnectionState = Readonly<{
  status: RealtimeStatus;
  isConnected: boolean;
  isConnecting: boolean;
  isReconnecting: boolean;
  retryAttempt: number;
  connectedAt: number | null;
  lastDisconnectedAt: number | null;
  nextRetryAt: number | null;
  errorCode: RealtimeClientErrorCode | null;
}>;

export function connectionState(status: RealtimeStatus, values: Partial<Omit<RealtimeConnectionState, "status" | "isConnected" | "isConnecting" | "isReconnecting">> = {}): RealtimeConnectionState {
  return Object.freeze({ status, retryAttempt: 0, connectedAt: null, lastDisconnectedAt: null, nextRetryAt: null, errorCode: null, ...values,
    isConnected: status === "connected", isConnecting: status === "connecting", isReconnecting: status === "reconnecting" });
}
