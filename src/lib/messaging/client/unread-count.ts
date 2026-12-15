import type { MessagingUnreadResponse } from "../../../../shared/messaging";

export function isUnreadCount(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) && value.length <= 19 && BigInt(value) <= BigInt("9223372036854775807");
}

export function isUnreadResponse(value: unknown): value is MessagingUnreadResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = Object.keys(value);
  return fields.length === 2 && "unreadMessages" in value && "unreadConversations" in value && isUnreadCount(value.unreadMessages) && isUnreadCount(value.unreadConversations);
}

export function unreadBadge(count: string | null) {
  if (!isUnreadCount(count)) return { text: "…", label: "Messages, unread count unavailable", positive: false, unknown: true };
  return { text: BigInt(count) > BigInt(99) ? "99+" : count, label: count === "0" ? "Messages, no unread messages" : `Messages, ${count} unread ${count === "1" ? "message" : "messages"}`, positive: count !== "0", unknown: false };
}
