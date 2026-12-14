import type { AccountRole } from "../account-roles";

export type PingAcknowledgement = {
  success: true;
  timestamp: number;
};

// Assigned exclusively from the current PostgreSQL session and user record.
// This object is server-side state and is never emitted to the client.
export interface SocketData {
  userId: string;
  sessionId: string;
  role: AccountRole;
  sessionExpiresAt: number;
  authenticatedAt: number;
}

export type RealtimeAuthErrorCode = "AUTH_REQUIRED" | "AUTH_INVALID" | "AUTH_UNAVAILABLE" | "SESSION_REVOKED";
export type RealtimeAuthErrorData = { code: RealtimeAuthErrorCode };
