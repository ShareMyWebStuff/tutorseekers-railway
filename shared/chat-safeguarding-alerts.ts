export const safeguardingDashboard = "/admin/chat-rooms/reports?view=safeguarding";
export const safeguardingReminderFilters = ["attention", "urgent_unassigned", "high_unassigned", "long_running"] as const;
export type SafeguardingReminderFilter = typeof safeguardingReminderFilters[number];
export type SafeguardingAlertSummary = Readonly<{
  outstanding: string; urgent: string; unassigned: string;
  urgentUnassigned: string; highUnassigned: string; longRunning: string; attention: string;
  reminderStatus: "disabled" | "enabled" | "unavailable";
  nextReminderAt: string | null; asOf: string; change: string;
}>;
const counts = ["outstanding", "urgent", "unassigned", "urgentUnassigned", "highUnassigned", "longRunning", "attention"] as const;
export function isSafeguardingAlertSummary(value: unknown): value is SafeguardingAlertSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const date = (input: unknown): input is string => typeof input === "string" && /^\d{4}-\d\d-\d\dT/.test(input) && Number.isFinite(Date.parse(input));
  if (Reflect.ownKeys(row).length !== 11 || !Object.keys(row).every(key => [...counts, "reminderStatus", "nextReminderAt", "asOf", "change"].includes(key as never))) return false;
  if (!counts.every(key => typeof row[key] === "string" && /^(0|[1-9][0-9]{0,18})$/.test(row[key]) && BigInt(row[key]) <= BigInt("9223372036854775807"))) return false;
  if (!["disabled", "enabled", "unavailable"].includes(row.reminderStatus as string) || !date(row.asOf) || typeof row.change !== "string" || !/^[a-f0-9]{32}$/.test(row.change)) return false;
  if (row.nextReminderAt !== null && (!date(row.nextReminderAt) || Date.parse(row.nextReminderAt) <= Date.parse(row.asOf))) return false;
  const n = (key: typeof counts[number]) => BigInt(row[key] as string);
  if (counts.some(key => n(key) > n("outstanding")) || n("urgentUnassigned") > n("unassigned") || n("highUnassigned") > n("unassigned")) return false;
  return row.reminderStatus === "enabled" || row.nextReminderAt === null && ["urgentUnassigned", "highUnassigned", "longRunning", "attention"].every(key => row[key] === "0");
}
