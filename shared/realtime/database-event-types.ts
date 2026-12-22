type DatabaseEventEnvelope = Readonly<{
  version: 1;
  eventId: string;
  occurredAt: string;
}>;

// Internal invalidation signals are distinct from browser-facing Socket.IO
// events. They identify authoritative records, never credentials or room names.
export type DatabaseRealtimeEvent = DatabaseEventEnvelope & (
  | Readonly<{ type: "chat.room.message_moderated"; roomId: string; messageId: string; revision: string; removed: boolean }>
  | Readonly<{ type: "chat.moderation.case_changed"; caseId: string; roomId: string; protected: boolean; wasProtected: boolean }>
  | Readonly<{ type: "chat.moderation.investigator_withdrawn"; userId: string }>
  | Readonly<{ type: "chat.notifications.preference_changed"; userId: string; roomId: string | null }>
  | Readonly<{ type: "chat.bookmarks.changed"; userId: string }>
  | Readonly<{ type: "chat.room.read_changed"; userId: string }>
  | Readonly<{ type: "chat.room.attachment_withdrawn"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.message_edited"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.reaction_eligibility_changed"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.reactions_changed"; roomId:string; messageId:string; routeId:string }>
  | Readonly<{ type: "chat.room.pins_changed"; roomId: string; messageId: string }>
  | Readonly<{ type: "chat.room.message_created"; roomId: string; messageId: string }>
  | Readonly<{ type: "chat.room.access_changed"; roomId: string }>
  | Readonly<{ type: "chat.room.membership_changed"; roomId: string; userId: string }>
  | Readonly<{ type: "chat.room.posting_changed"; roomId: string; userId: string }>
  | Readonly<{ type: "chat.room.account_changed"; userId: string }>
  | Readonly<{ type: "session.revoked"; sessionId: string }>
  | Readonly<{ type: "user.access_changed"; userId: string }>
  | Readonly<{ type: "message.created"; conversationId: string; messageId: string }>
  | Readonly<{ type: "message.read"; conversationId: string; userId: string; sequence: string }>
  | Readonly<{ type: "conversation.archive_changed"; conversationId: string; userId: string }>
  | Readonly<{ type: "conversation.capabilities_changed"; conversationId: string }>
  | Readonly<{ type: "presence.preference_changed"; userId: string }>
  | Readonly<{ type: "receipts.preference_changed"; userId: string }>
  | Readonly<{ type: "message.receipts_changed"; conversationId: string; userId: string }>
);

export type DatabaseRealtimeEventInput = Partial<DatabaseEventEnvelope> & (
  | Readonly<{ type: "chat.room.message_moderated"; roomId: string; messageId: string; revision: string; removed: boolean }>
  | Readonly<{ type: "chat.moderation.case_changed"; caseId: string; roomId: string; protected: boolean; wasProtected: boolean }>
  | Readonly<{ type: "chat.moderation.investigator_withdrawn"; userId: string }>
  | Readonly<{ type: "chat.notifications.preference_changed"; userId: string; roomId: string | null }>
  | Readonly<{ type: "chat.bookmarks.changed"; userId: string }>
  | Readonly<{ type: "chat.room.read_changed"; userId: string }>
  | Readonly<{ type: "chat.room.attachment_withdrawn"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.message_edited"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.reaction_eligibility_changed"; roomId:string; messageId:string }>
  | Readonly<{ type: "chat.room.reactions_changed"; roomId:string; messageId:string; routeId:string }>
  | Readonly<{ type: "chat.room.pins_changed"; roomId: string; messageId: string }>
  | Readonly<{ type: "chat.room.message_created"; roomId: string; messageId: string }>
  | Readonly<{ type: "chat.room.access_changed"; roomId: string }>
  | Readonly<{ type: "chat.room.membership_changed"; roomId: string; userId: string }>
  | Readonly<{ type: "chat.room.posting_changed"; roomId: string; userId: string }>
  | Readonly<{ type: "chat.room.account_changed"; userId: string }>
  | Readonly<{ type: "session.revoked"; sessionId: string }>
  | Readonly<{ type: "user.access_changed"; userId: string }>
  | Readonly<{ type: "message.created"; conversationId: string; messageId: string }>
  | Readonly<{ type: "message.read"; conversationId: string; userId: string; sequence: string }>
  | Readonly<{ type: "conversation.archive_changed"; conversationId: string; userId: string }>
  | Readonly<{ type: "conversation.capabilities_changed"; conversationId: string }>
  | Readonly<{ type: "presence.preference_changed"; userId: string }>
  | Readonly<{ type: "receipts.preference_changed"; userId: string }>
  | Readonly<{ type: "message.receipts_changed"; conversationId: string; userId: string }>
);

export type DatabaseEventRejection = "unexpected_channel" | "empty_payload" | "oversized_payload" | "invalid_json" | "invalid_event" | "unsupported_version" | "unsupported_type";
export type DatabaseEventParseResult =
  | Readonly<{ ok: true; event: DatabaseRealtimeEvent }>
  | Readonly<{ ok: false; reason: DatabaseEventRejection }>;
