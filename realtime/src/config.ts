import { env as processEnvironment } from "node:process";
import { readBoundedInteger } from "../../shared/server/realtime-auth-config";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type NodeEnvironment = "development" | "test" | "production";

export type RealtimeConfig = Readonly<{
  nodeEnv: NodeEnvironment;
  port: number;
  allowedOrigins: readonly string[];
  logLevel: LogLevel;
  databaseUrl: string;
  dbPoolMax: number;
  authTimeoutMs: number;
  sessionCheckIntervalSeconds: number;
}>;

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

function integerSetting(environment: Readonly<Record<string, string | undefined>>, name: string, fallback: number, minimum: number, maximum: number): number {
  try {
    return readBoundedInteger(environment, name, fallback, minimum, maximum);
  } catch {
    throw new ConfigurationError(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
}

function parseOrigin(value: string): string {
  const invalid = () => new ConfigurationError("REALTIME_ALLOWED_ORIGINS must contain only explicit HTTP(S) origins without credentials, paths, queries or fragments.");
  if (!value || value.includes("*") || /\s/.test(value)) throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (!/^https?:\/\/[^/?#\\]+\/?$/.test(value) || !["http:", "https:"].includes(url.protocol) ||
      !url.hostname || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || value.includes("?") || value.includes("#") || value.includes("\\")) {
    throw invalid();
  }
  // WHATWG URL canonicalizes host names, default ports and a trailing slash.
  return url.origin;
}

export function loadRealtimeConfig(environment: Readonly<Record<string, string | undefined>> = processEnvironment): RealtimeConfig {
  const nodeEnv = environment.NODE_ENV ?? "development";
  if (nodeEnv !== "development" && nodeEnv !== "test" && nodeEnv !== "production") {
    throw new ConfigurationError("NODE_ENV must be development, test or production.");
  }

  const portValue = environment.PORT ?? environment.REALTIME_PORT ?? (nodeEnv === "production" ? undefined : "3001");
  if (portValue === undefined || !/^[0-9]+$/.test(portValue)) {
    throw new ConfigurationError("Set PORT or REALTIME_PORT to an integer between 1 and 65535.");
  }
  const port = Number(portValue);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ConfigurationError("Set PORT or REALTIME_PORT to an integer between 1 and 65535.");
  }
  if (nodeEnv !== "production" && port === 3000) {
    throw new ConfigurationError("Port 3000 is reserved for the local Next.js application; use another realtime port.");
  }

  const originsValue = environment.REALTIME_ALLOWED_ORIGINS ?? (nodeEnv === "production" ? undefined : "http://localhost:3000");
  if (originsValue === undefined) {
    throw new ConfigurationError("REALTIME_ALLOWED_ORIGINS is required in production.");
  }
  const allowedOrigins = Object.freeze([...new Set(originsValue.split(",").map((value) => parseOrigin(value.trim())))]);

  const logLevel = environment.REALTIME_LOG_LEVEL ?? "info";
  if (logLevel !== "debug" && logLevel !== "info" && logLevel !== "warn" && logLevel !== "error") {
    throw new ConfigurationError("REALTIME_LOG_LEVEL must be debug, info, warn or error.");
  }

  const databaseUrl = environment.DATABASE_URL;
  try {
    const url = new URL(databaseUrl ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2 || /\s/.test(databaseUrl ?? "")) {
      throw new Error("Invalid database URL");
    }
  } catch {
    throw new ConfigurationError("DATABASE_URL must be a PostgreSQL connection URL with a database name.");
  }

  return Object.freeze({
    nodeEnv, port, allowedOrigins, logLevel,
    databaseUrl: databaseUrl!,
    dbPoolMax: integerSetting(environment, "REALTIME_DB_POOL_MAX", 5, 1, 20),
    authTimeoutMs: integerSetting(environment, "REALTIME_AUTH_TIMEOUT_MS", 5_000, 250, 15_000),
    sessionCheckIntervalSeconds: integerSetting(environment, "REALTIME_SESSION_CHECK_INTERVAL_SECONDS", 60, 1, 300),
  });
}
