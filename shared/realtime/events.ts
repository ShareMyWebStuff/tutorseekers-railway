import type { PingAcknowledgement } from "./types";

export interface ClientToServerEvents {
  "system:ping": (acknowledge: (response: PingAcknowledgement) => void) => void;
}

// Deliberately empty: the infrastructure exposes no application broadcasts.
export type ServerToClientEvents = Record<string, never>;
export type InterServerEvents = Record<string, never>;
