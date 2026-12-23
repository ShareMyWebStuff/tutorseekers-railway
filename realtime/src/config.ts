import { env as processEnvironment } from "node:process";
import { readBoundedInteger } from "../../shared/server/realtime-auth-config";
import { loadPushProcessorConfig, type PushProcessorConfig } from "../../shared/server/push-config";
import { loadEmailProcessorConfig, type EmailProcessorConfig } from "../../shared/server/email-config";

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
  listenerDatabaseUrl: string;
  listenerConnectTimeoutMs: number;
  listenerRetryMaxMs: number;
  eventConcurrency: number;
  eventQueueMax: number;
  roomMetricsEnabled?: boolean;
  push?: PushProcessorConfig;
  email?: EmailProcessorConfig;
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

  const listenerDatabaseUrl = environment.REALTIME_LISTENER_DATABASE_URL ?? databaseUrl!;
  try {
    const listener = new URL(listenerDatabaseUrl);
    const authentication = new URL(databaseUrl!);
    if (!["postgres:", "postgresql:"].includes(listener.protocol) || !listener.hostname || /\s/.test(listenerDatabaseUrl) ||
        decodeURIComponent(listener.pathname) !== decodeURIComponent(authentication.pathname)) throw new Error();
    // pg accepts query parameters that override the database in the URL path.
    // Different public/private hosts or credentials are permitted for a direct
    // listener, but both connections must still name the application database.
    for (const url of [listener, authentication]) {
      for (const key of ["database", "dbname"]) {
        if (url.searchParams.getAll(key).some((override) => override !== decodeURIComponent(authentication.pathname.slice(1)))) throw new Error();
      }
    }
  } catch {
    throw new ConfigurationError("REALTIME_LISTENER_DATABASE_URL must name the same PostgreSQL database as DATABASE_URL.");
  }

  return Object.freeze({
    nodeEnv, port, allowedOrigins, logLevel,
    databaseUrl: databaseUrl!,
    dbPoolMax: integerSetting(environment, "REALTIME_DB_POOL_MAX", 5, 1, 20),
    authTimeoutMs: integerSetting(environment, "REALTIME_AUTH_TIMEOUT_MS", 5_000, 250, 15_000),
    sessionCheckIntervalSeconds: integerSetting(environment, "REALTIME_SESSION_CHECK_INTERVAL_SECONDS", 60, 1, 300),
    listenerDatabaseUrl,
    listenerConnectTimeoutMs: integerSetting(environment, "REALTIME_LISTENER_CONNECT_TIMEOUT_MS", 5_000, 250, 15_000),
    listenerRetryMaxMs: integerSetting(environment, "REALTIME_LISTENER_RETRY_MAX_MS", 30_000, 1_000, 60_000),
    eventConcurrency: integerSetting(environment, "REALTIME_EVENT_CONCURRENCY", 4, 1, 8),
    eventQueueMax: integerSetting(environment, "REALTIME_EVENT_QUEUE_MAX", 1_000, 1, 10_000),
    ...(environment.OPERATIONAL_METRICS_ENABLED === "true" ? { roomMetricsEnabled: true } : {}),
    ...(environment.WEB_PUSH_ENABLED === undefined ? {} : { push: loadPushProcessorConfig(environment) }),
    ...(environment.EMAIL_NOTIFICATIONS_ENABLED === undefined ? {} : { email: loadEmailProcessorConfig(environment) }),
  });
}
