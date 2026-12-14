import { stdout, stderr } from "node:process";
import type { LogLevel } from "./config";

type LogFields = Readonly<Record<string, string | number | boolean | undefined>>;
export type Logger = Record<LogLevel, (event: string, fields?: LogFields) => void>;

const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(minimumLevel: LogLevel): Logger {
  const write = (level: LogLevel, event: string, fields?: LogFields) => {
    if (priorities[level] < priorities[minimumLevel]) return;
    const line = JSON.stringify({
      ...fields,
      timestamp: new Date().toISOString(),
      service: "tutorseekers-realtime",
      level,
      event,
    });
    (level === "error" || level === "warn" ? stderr : stdout).write(`${line}\n`);
  };
  return {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

// Error messages/stacks may contain request data. Log only known OS error codes.
export function operationalErrorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^(E[A-Z0-9_]+|ERR_[A-Z0-9_]+)$/.test(code) ? code : "UNKNOWN";
}
