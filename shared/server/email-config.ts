import { env as processEnvironment } from "node:process";

export type EmailNotificationPolicy = Readonly<{
  delayMs: number; minIntervalMs: number; maxPer24Hours: number; batchSize: number;
  concurrency: number; leaseMs: number; requestTimeoutMs: number; maxAttempts: number;
  sweepMs: number; maxAgeMs: number; intentLimit: number;
}>;
export const DEFAULT_EMAIL_POLICY: EmailNotificationPolicy = Object.freeze({
  delayMs: 15 * 60_000, minIntervalMs: 60 * 60_000, maxPer24Hours: 3,
  batchSize: 50, concurrency: 2, leaseMs: 45_000, requestTimeoutMs: 10_000,
  maxAttempts: 6, sweepMs: 5_000, maxAgeMs: 23 * 3_600_000, intentLimit: 500,
});
type Environment = Readonly<Record<string, string | undefined>>;
function integer(env: Environment, key: string, fallback: number, minimum: number, maximum: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`Invalid ${key}.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${key}.`);
  return value;
}
export function emailNotificationPolicy(env: Environment = processEnvironment): EmailNotificationPolicy {
  return Object.freeze({ ...DEFAULT_EMAIL_POLICY,
    delayMs: integer(env, "EMAIL_NOTIFICATION_DELAY_MINUTES", 15, 1, 10_080) * 60_000,
    minIntervalMs: integer(env, "EMAIL_NOTIFICATION_MIN_INTERVAL_MINUTES", 60, 1, 1_440) * 60_000,
    maxPer24Hours: integer(env, "EMAIL_NOTIFICATION_MAX_PER_24_HOURS", 3, 1, 100),
    batchSize: integer(env, "EMAIL_NOTIFICATION_BATCH_SIZE", 50, 1, 100),
    maxAttempts: integer(env, "EMAIL_NOTIFICATION_MAX_ATTEMPTS", 6, 1, 10),
    concurrency: integer(env, "EMAIL_NOTIFICATION_CONCURRENCY", 2, 1, 4),
  });
}
export function trustedEmailBaseUrl(value: string | undefined, production = false): string {
  if (!value || value !== value.trim() || value.includes("\\") || /[\u0000-\u0020]/u.test(value)) throw new Error("Invalid application email origin.");
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback && !production)) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid application email origin.");
  return url.origin;
}
export function loadEmailWebConfig(env: Environment = processEnvironment): Readonly<{ configured: boolean; delayMinutes: number }> {
  try {
    const policy = emailNotificationPolicy(env);
    // A local production-build preview may manage preferences on loopback.
    // Real production sending retains the stricter processor HTTPS check.
    trustedEmailBaseUrl(env.BETTER_AUTH_URL, false);
    return { configured: env.EMAIL_NOTIFICATIONS_ENABLED === "true", delayMinutes: policy.delayMs / 60_000 };
  } catch { return { configured: false, delayMinutes: 15 }; }
}
export type EmailProcessorConfig = Readonly<{ enabled: false; reason: "disabled" | "configuration" }> | Readonly<{
  enabled: true; provider: "log" | "resend"; apiKey: string; from: string; baseUrl: string;
  addressHashKey: string; databaseUrl: string; policy: EmailNotificationPolicy;
}>;
export function loadEmailProcessorConfig(env: Environment = processEnvironment): EmailProcessorConfig {
  if (env.EMAIL_NOTIFICATIONS_ENABLED !== "true") return { enabled: false, reason: "disabled" };
  try {
    const production = env.NODE_ENV === "production", provider = env.EMAIL_PROVIDER ?? "log";
    if (provider !== "log" && provider !== "resend" || production && provider === "log") throw new Error("Invalid email provider.");
    const apiKey = env.RESEND_API_KEY?.trim() ?? "", from = env.EMAIL_FROM?.trim() ?? "";
    const sender = /^(?:[\p{L}\p{N}][\p{L}\p{N} ._'&-]{0,99} <([^<>]+)>|([^<>]+))$/u.exec(from);
    const mailbox = sender?.[1] ?? sender?.[2] ?? "";
    const validSender = from.length <= 254 && !/[\p{C}]/u.test(from) && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/u.test(mailbox);
    if (provider === "resend" && (!/^re_[A-Za-z0-9_-]+$/.test(apiKey) || !validSender)) throw new Error("Invalid email sender configuration.");
    if (env.RESEND_DEBUG?.toLowerCase() === "true") throw new Error("Email debug logging is unavailable.");
    const addressHashKey = env.EMAIL_NOTIFICATION_ADDRESS_HASH_KEY ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(addressHashKey) || Buffer.from(addressHashKey, "base64url").length !== 32 || Buffer.from(addressHashKey, "base64url").toString("base64url") !== addressHashKey) throw new Error("Invalid email address hash key.");
    const databaseUrl = env.EMAIL_NOTIFICATION_DATABASE_URL || env.DATABASE_URL;
    if (!databaseUrl || !["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) throw new Error("Invalid email database configuration.");
    const configuredDatabase = new URL(databaseUrl), applicationDatabase = new URL(env.DATABASE_URL ?? databaseUrl);
    if (decodeURIComponent(configuredDatabase.pathname) !== decodeURIComponent(applicationDatabase.pathname)) throw new Error("Email worker must use the application database.");
    for (const url of [configuredDatabase, applicationDatabase]) for (const key of ["database", "dbname"]) {
      if (url.searchParams.getAll(key).some((value) => value !== decodeURIComponent(applicationDatabase.pathname.slice(1)))) throw new Error("Email database overrides are unavailable.");
    }
    return { enabled: true, provider, apiKey, from: from || "TutorSeekers <capture@example.test>",
      baseUrl: trustedEmailBaseUrl(env.BETTER_AUTH_URL, production), addressHashKey,
      databaseUrl, policy: emailNotificationPolicy(env) };
  } catch { return { enabled: false, reason: "configuration" }; }
}
