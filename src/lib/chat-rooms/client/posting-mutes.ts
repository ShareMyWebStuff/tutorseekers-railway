import type { ManagedPostingMuteCapability, ManagedPostingMuteReview, PostingMuteDuration, PostingMuteStatus } from "../../../../shared/chat-room-posting-mutes";

export const postingMuteDurationLabels: Record<PostingMuteDuration, string> = { "5_minutes": "5 minutes", "15_minutes": "15 minutes", "1_hour": "1 hour", "8_hours": "8 hours", "24_hours": "24 hours", "7_days": "7 days", indefinite: "Indefinitely" };
const durationMs = { "5_minutes": 300_000, "15_minutes": 900_000, "1_hour": 3_600_000, "8_hours": 28_800_000, "24_hours": 86_400_000, "7_days": 604_800_000 };
export function availablePostingMuteDurations(review: ManagedPostingMuteReview, capability: ManagedPostingMuteCapability): readonly PostingMuteDuration[] {
  if (capability.action === "revoke") return [];
  if (capability.action !== "extend") return review.durations;
  if (capability.expiresAt === null) return [];
  const remaining = Date.parse(capability.expiresAt ?? "") - Date.parse(review.postingMute.serverNow);
  return review.durations.filter(duration => duration === "indefinite" || durationMs[duration] > remaining);
}
export function isPostingMuteStatus(value: unknown): value is PostingMuteStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Reflect.ownKeys(row).length === 3 && typeof row.muted === "boolean"
    && typeof row.serverNow === "string" && row.serverNow.length <= 40 && Number.isFinite(Date.parse(row.serverNow))
    && (row.expiresAt === null || typeof row.expiresAt === "string" && row.expiresAt.length <= 40 && Number.isFinite(Date.parse(row.expiresAt)))
    && (row.muted || row.expiresAt === null);
}
export function postingMuteDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}
export function postingMuteLabel(value: PostingMuteStatus): string {
  return !value.muted ? "No active mute" : value.expiresAt === null ? "Muted indefinitely" : `Muted until ${postingMuteDate(value.expiresAt)}`;
}
export function participantPostingMuteNotice(value: PostingMuteStatus): string {
  return value.expiresAt === null ? "You have been muted in this room until a moderator restores your posting permission. You can still read messages."
    : `You have been muted in this room until ${postingMuteDate(value.expiresAt)}. You can still read messages.`;
}
