import type { PingAcknowledgement } from "./types";

export interface ClientToServerEvents {
  "system:ping": (acknowledge: (response: PingAcknowledgement) => void) => void;
}

export type UnreadCountChanged = Readonly<{ version: 1 }>;

export interface ServerToClientEvents {
  "message:unread-count-changed": (payload: UnreadCountChanged) => void;
}
export type InterServerEvents = Record<string, never>;
