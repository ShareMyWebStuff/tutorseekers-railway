import type { MessagingMessage, MessagingParticipant } from "../../../../shared/messaging";

const exactTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short" });
const shortTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
export const characterCount = (value: string): number => [...value].length;
export const initials = (name: string): string => name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase() || "?";
export const participantNames = (participants: readonly MessagingParticipant[]): string => participants.filter((participant) => !participant.isCurrentUser).map((participant) => participant.name).join(", ") || "Conversation";
export const roleLabel = (role: MessagingParticipant["role"]): string => role === "parent_guardian" ? "Parent / guardian" : role ? role[0].toUpperCase() + role.slice(1) : "Member";
export const exactTimestamp = (value: string): string => exactTime.format(new Date(value));
export function dateLabel(value: string, now = new Date()): string {
  const date = new Date(value);
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(date);
}
export function listTimestamp(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  const label = dateLabel(value);
  return label === "Today" ? shortTime.format(date) : label === "Yesterday" ? label : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(date);
}
export const messageTime = (value: string): string => shortTime.format(new Date(value));
export const compareSequence = (first: string, second: string): number => BigInt(first) < BigInt(second) ? -1 : BigInt(first) > BigInt(second) ? 1 : 0;
export function mergeMessages(first: readonly MessagingMessage[], second: readonly MessagingMessage[]): MessagingMessage[] {
  const messages = new Map(first.map((message) => [message.id, message]));
  for (const message of second) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => compareSequence(a.sequence, b.sequence));
}
