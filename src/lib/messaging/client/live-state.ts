import type { MessagingConversationSummary, MessagingMessage } from "../../../../shared/messaging";
import { compareSequence, mergeMessages } from "./formatting";
import { encodeMessagingConversationCursor } from "../../../../shared/messaging-cursor";

export const historyWindowLimit = 300;

// PostgreSQL exposes microseconds. Date.parse alone would collapse distinct
// inbox positions within one millisecond, so preserve the UTC fractional part.
function timestampKey(value: string | null): string {
  if (value === null) return "";
  const utc = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(value);
  return utc ? `${utc[1]}.${(utc[2] ?? "").padEnd(6, "0")}` : new Date(value).toISOString();
}

export function compareConversationPosition(first: Pick<MessagingConversationSummary, "id" | "lastMessageAt">, second: Pick<MessagingConversationSummary, "id" | "lastMessageAt">): number {
    const firstTime = timestampKey(first.lastMessageAt);
    const secondTime = timestampKey(second.lastMessageAt);
    return firstTime < secondTime ? 1 : firstTime > secondTime ? -1 : first.id < second.id ? 1 : first.id > second.id ? -1 : 0;
}

export function orderConversations(items: readonly MessagingConversationSummary[]): MessagingConversationSummary[] {
  return [...new Map(items.map((item) => [item.id, item])).values()].sort(compareConversationPosition);
}

export function belongsToFolder(item: MessagingConversationSummary, folder: "all" | "unread" | "archived"): boolean {
  return folder === "archived" ? item.archived : !item.archived && (folder !== "unread" || item.unreadCount !== "0");
}

export function boundConversationPage(items: readonly MessagingConversationSummary[], direction: "older" | "newer" = "older"): MessagingConversationSummary[] {
  const ordered = orderConversations(items);
  return direction === "older" ? ordered.slice(-300) : ordered.slice(0, 300);
}

export function conversationBoundary(item: MessagingConversationSummary | undefined): string | null {
  return item?.lastMessageAt ? encodeMessagingConversationCursor({ lastMessageAt: item.lastMessageAt, id: item.id }) : null;
}

export function advanceLoadedBoundary(boundary: string, messages: readonly MessagingMessage[]): string {
  let current = BigInt(boundary);
  for (const message of messages) {
    const sequence = BigInt(message.sequence);
    if (sequence <= current) continue;
    if (sequence !== current + BigInt(1)) break;
    current = sequence;
  }
  return String(current);
}

export function mergeHistoryWindow(current: readonly MessagingMessage[], incoming: readonly MessagingMessage[], followingLatest: boolean, lastReadSequence: string, forwardWindow: boolean) {
  const merged = mergeMessages(current, incoming);
  const overflow = Math.max(0, merged.length - historyWindowLimit);
  if (!overflow) return { messages: merged, deferred: false };
  const safeToTrim = followingLatest && (!forwardWindow || merged.slice(0, overflow).every((message) => compareSequence(message.sequence, lastReadSequence) <= 0));
  return safeToTrim ? { messages: merged.slice(-historyWindowLimit), deferred: false } : { messages: [...current], deferred: true };
}
