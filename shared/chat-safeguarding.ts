import type { RoomModerationQueueInput } from "./chat-room-moderation";

export function moderationAssigneeLabel(identityId: string | null, name: string | null): string {
  return identityId === null ? "Unassigned" : name ?? "Former investigator";
}

/** URLs contain only supported filter context, never evidence or redirect targets. */
export function moderationQueryString(query: RoomModerationQueueInput, includeCursor = true): string {
  const params = new URLSearchParams();
  for (const key of ["view", "roomId", "status", "assignment", "priority", "category", "sort", "reminder", ...(includeCursor ? ["cursor"] as const : [])] as const) {
    const value = query[key]; if (value) params.set(key, value);
  }
  return params.toString();
}
/** Age at the last authoritative refresh, measured from case creation, not escalation. */
export function safeguardingCaseAge(createdAt: string | null, asOf: string): string {
  if (createdAt === null) return "No outstanding cases";
  const minutes = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(createdAt)) / 60000));
  if (minutes < 1) return "Less than a minute";
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), remaining = minutes % 60;
  return [days ? `${days} ${days === 1 ? "day" : "days"}` : "", hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : "", !days && remaining ? `${remaining} ${remaining === 1 ? "minute" : "minutes"}` : ""].filter(Boolean).join(", ");
}
