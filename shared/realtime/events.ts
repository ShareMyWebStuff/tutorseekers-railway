import type { RoomNotificationEvent, RoomNotificationsReset } from "./room-notification-events";
import type { RoomMessageModerated, RoomNotificationWithdrawn, RoomModerationChanged } from "./room-moderation-events";
import type { PingAcknowledgement } from "./types";
import type { ConversationTypingChanged, ConversationTypingInput } from "./typing-events";
import type { PresenceSubscribe, PresenceActivity, PresenceVisibility, PresenceSnapshot, PresenceChanged, PresenceRemoved, PresencePreference } from "./presence-events";
import type { ConversationReceiptsChanged, ReceiptPreference } from "./receipt-events";
import type { RoomSubscriptionInput, RoomSubscriptionAcknowledgement, RoomChangedEvent, RoomUnavailableEvent } from "./room-events";
import type { RoomOccupancyVisibility, RoomVisibilityAcknowledgement, RoomOccupancySummary, RoomOccupancyUnavailableEvent, RoomParticipantsInput, RoomParticipantsAcknowledgement } from "./room-occupancy-events";
import type { RoomTypingInput, RoomTypingChanged, RoomTypingAcknowledgement } from "./room-typing-events";
import type { RoomUnreadChangedEvent } from "./room-unread-events";

export interface ClientToServerEvents {
  "chat:room:typing-start": (payload: RoomTypingInput, acknowledge?: (response: RoomTypingAcknowledgement) => void) => void;
  "chat:room:typing-stop": (payload: RoomTypingInput) => void;
  "chat:room:occupancy-visibility": (payload: RoomOccupancyVisibility, acknowledge?: (response: RoomVisibilityAcknowledgement) => void) => void;
  "chat:room:participants": (payload: RoomParticipantsInput, acknowledge: (response: RoomParticipantsAcknowledgement) => void) => void;
  "chat:room:subscribe": (payload: RoomSubscriptionInput, acknowledge: (response: RoomSubscriptionAcknowledgement) => void) => void;
  "chat:room:unsubscribe": (payload: RoomSubscriptionInput) => void;
  "system:ping": (acknowledge: (response: PingAcknowledgement) => void) => void;
  "conversation:typing-start": (payload: ConversationTypingInput) => void;
  "conversation:typing-stop": (payload: ConversationTypingInput) => void;
  "presence:subscribe": (payload: PresenceSubscribe) => void;
  "presence:activity": (payload: PresenceActivity) => void;
  "presence:visibility": (payload: PresenceVisibility) => void;
}

export type UnreadCountChanged = Readonly<{ version: 1 }>;
export type MessageCreatedEvent = Readonly<{ version: 1; conversationId: string; messageId: string; sequence: string }>;
export type ConversationReadPositionChangedEvent = Readonly<{ version: 1; conversationId: string; sequence: string }>;
export type ConversationChangedEvent = Readonly<{ version: 1; conversationId: string | null }>;

export interface ServerToClientEvents {
  "chat:room-message-moderated": (payload: RoomMessageModerated) => void;
  "chat:notification-withdrawn": (payload: RoomNotificationWithdrawn) => void;
  "chat:moderation-changed": (payload: RoomModerationChanged) => void;
  "chat:notification": (payload: RoomNotificationEvent) => void;
  "chat:notifications-reset": (payload: RoomNotificationsReset) => void;
  "chat:content-changed": (payload: RoomUnreadChangedEvent) => void;
  "chat:bookmarks-changed": (payload: RoomUnreadChangedEvent) => void;
  "chat:unread-changed": (payload: RoomUnreadChangedEvent) => void;
  "chat:room:typing-changed": (payload: RoomTypingChanged) => void;
  "chat:room:occupancy": (payload: RoomOccupancySummary) => void;
  "chat:room:occupancy-unavailable": (payload: RoomOccupancyUnavailableEvent) => void;
  "chat:room:reactions-reset": (payload: RoomChangedEvent) => void;
  "chat:room:reactions-changed": (payload: RoomChangedEvent) => void;
  "chat:room:pins-changed": (payload: RoomChangedEvent) => void;
  "chat:room:mentions-reset": (payload: RoomChangedEvent) => void;
  "chat:room:changed": (payload: RoomChangedEvent) => void;
  "chat:room:access-changed": (payload: RoomChangedEvent) => void;
  "chat:room:unavailable": (payload: RoomUnavailableEvent) => void;
  "conversation:receipts-changed": (payload: ConversationReceiptsChanged) => void;
  "receipts:preference": (payload: ReceiptPreference) => void;
  "message:unread-count-changed": (payload: UnreadCountChanged) => void;
  "message:created": (payload: MessageCreatedEvent) => void;
  "conversation:read-position-changed": (payload: ConversationReadPositionChangedEvent) => void;
  "conversation:changed": (payload: ConversationChangedEvent) => void;
  "conversation:typing-changed": (payload: ConversationTypingChanged) => void;
  "presence:snapshot": (payload: PresenceSnapshot) => void;
  "presence:changed": (payload: PresenceChanged) => void;
  "presence:removed": (payload: PresenceRemoved) => void;
  "presence:preference": (payload: PresencePreference) => void;
}
export type InterServerEvents = Record<string, never>;
