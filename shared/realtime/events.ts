import type { PingAcknowledgement } from "./types";
import type { ConversationTypingChanged, ConversationTypingInput } from "./typing-events";

export interface ClientToServerEvents {
  "system:ping": (acknowledge: (response: PingAcknowledgement) => void) => void;
  "conversation:typing-start": (payload: ConversationTypingInput) => void;
  "conversation:typing-stop": (payload: ConversationTypingInput) => void;
}

export type UnreadCountChanged = Readonly<{ version: 1 }>;
export type MessageCreatedEvent = Readonly<{ version: 1; conversationId: string; messageId: string; sequence: string }>;
export type ConversationReadPositionChangedEvent = Readonly<{ version: 1; conversationId: string; sequence: string }>;
export type ConversationChangedEvent = Readonly<{ version: 1; conversationId: string | null }>;

export interface ServerToClientEvents {
  "message:unread-count-changed": (payload: UnreadCountChanged) => void;
  "message:created": (payload: MessageCreatedEvent) => void;
  "conversation:read-position-changed": (payload: ConversationReadPositionChangedEvent) => void;
  "conversation:changed": (payload: ConversationChangedEvent) => void;
  "conversation:typing-changed": (payload: ConversationTypingChanged) => void;
}
export type InterServerEvents = Record<string, never>;
