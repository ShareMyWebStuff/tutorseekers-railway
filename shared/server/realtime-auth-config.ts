import { env as processEnvironment } from "node:process";

export type TicketIssuanceConfig = Readonly<{
  ttlSeconds: number;
  rateLimitPerMinute: number;
}>;

export function readBoundedInteger(environment: Readonly<Record<string, string | undefined>>, name: string, fallback: number, minimum: number, maximum: number): number {
  const value = environment[name] ?? String(fallback);
  const parsed = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

export function loadTicketIssuanceConfig(environment: Readonly<Record<string, string | undefined>> = processEnvironment): TicketIssuanceConfig {
  return Object.freeze({
    ttlSeconds: readBoundedInteger(environment, "REALTIME_TICKET_TTL_SECONDS", 60, 5, 300),
    rateLimitPerMinute: readBoundedInteger(environment, "REALTIME_TICKET_RATE_LIMIT_PER_MINUTE", 30, 1, 300),
  });
}

// The configured Better Auth origin is authoritative. Request Host/forwarded
// headers and the realtime CORS allowlist do not establish web authentication trust.
export function loadTicketWebOrigins(environment: Readonly<Record<string, string | undefined>> = processEnvironment): readonly string[] {
  const configured = environment.BETTER_AUTH_URL;
  const invalid = () => new Error("BETTER_AUTH_URL must be an explicit HTTP(S) web origin.");
  if (!configured || !/^https?:\/\/[^/?#\\\s]+\/?$/.test(configured)) throw invalid();
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw invalid();
  }
  if (url.username || url.password || !url.hostname || url.hostname.includes("*")) throw invalid();
  return Object.freeze([url.origin]);
}
