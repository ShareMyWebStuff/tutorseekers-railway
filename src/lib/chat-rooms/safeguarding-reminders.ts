export type SafeguardingReminderConfig = Readonly<{ enabled: false }> | Readonly<{ enabled: true; urgentMinutes: number; highMinutes: number; outstandingMinutes: number }>;
export class SafeguardingReminderConfigError extends Error {
  constructor(field: string) { super(field === "SAFEGUARDING_REMINDERS_ENABLED" ? `Configure ${field} as true or false.` : `Configure ${field} with an explicit whole number of minutes between 1 and 525600.`); }
}
/** No implicit production thresholds. Values are operational settings, not SLAs. */
export function readSafeguardingReminderConfig(env: Readonly<Record<string, string | undefined>> = process.env): SafeguardingReminderConfig {
  const enabled = env.SAFEGUARDING_REMINDERS_ENABLED;
  if (enabled === undefined || enabled === "false") return { enabled: false };
  if (enabled !== "true") throw new SafeguardingReminderConfigError("SAFEGUARDING_REMINDERS_ENABLED");
  const minutes = (key: string) => {
    const value = env[key];
    if (!value || !/^[1-9][0-9]{0,5}$/.test(value) || Number(value) > 525600) throw new SafeguardingReminderConfigError(key);
    return Number(value);
  };
  return { enabled: true, urgentMinutes: minutes("SAFEGUARDING_URGENT_UNASSIGNED_MINUTES"), highMinutes: minutes("SAFEGUARDING_HIGH_UNASSIGNED_MINUTES"), outstandingMinutes: minutes("SAFEGUARDING_OUTSTANDING_MINUTES") };
}
export function safeguardingReminderSettings(configure = readSafeguardingReminderConfig) {
  try { const config = configure(); return { config, status: config.enabled ? "enabled" as const : "disabled" as const }; }
  catch (error) { if (!(error instanceof SafeguardingReminderConfigError)) throw error; return { config: { enabled: false } as const, status: "unavailable" as const }; }
}

// All ages use immutable creation time. Notes, reassignment and reopening cannot
// pretend to establish a historical continuous-unassigned/protection timestamp.
export const safeguardingOutstandingSql = "status IN ('open','under_review','escalated')";
export const safeguardingDeadlineSql = `CASE WHEN $3::boolean AND "assignedIdentityId" IS NULL THEN "createdAt" +
  (CASE priority WHEN 'urgent' THEN $4::integer WHEN 'high' THEN $5::integer END)*interval '1 minute' END`;
export const safeguardingLongDeadlineSql = `CASE WHEN $3::boolean THEN "createdAt"+$6::integer*interval '1 minute' END`;
