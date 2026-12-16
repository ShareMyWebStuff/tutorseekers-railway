import assert from "node:assert/strict";
import { localOrigin, outputPath } from "./safety.js";

export const scenarioNames = ["smoke", "baseline", "moderate", "load", "burst", "history", "recipient", "reconnect", "sessions", "idle", "soak", "stretch", "multi-instance", "notifications", "browser", "plans", "resilience"] as const;
export type ScenarioName = typeof scenarioNames[number];
export type PerformanceConfig = Readonly<{ scenario: ScenarioName; profile: "small" | "medium" | "large"; users: number; rampSeconds: number; steadySeconds: number; downSeconds: number; messagesPerSecond: number; connectionSeconds: number; seed: string; maxUsers: number; highLoad: boolean; enforceTargets: boolean; preparedSessions: boolean; allowChaos: boolean; output: string; webOrigin: string; realtimeOrigins: readonly string[]; maxRssMb: number; minFreeMb: number; maxInFlight: number; runId?: string }>;
const defaults: Record<ScenarioName, readonly [number, number, number, number]> = { smoke: [10, 2, 10, 2], baseline: [100, 10, 60, 10], moderate: [500, 30, 120, 25], load: [1000, 60, 900, 50], burst: [1000, 60, 15, 200], history: [10, 2, 10, 1], recipient: [100, 10, 60, 20], reconnect: [10, 2, 10, 2], sessions: [10, 2, 10, 2], idle: [1000, 60, 60, 0], soak: [100, 10, 3600, 20], stretch: [5000, 120, 120, 50], "multi-instance": [10, 2, 10, 2], notifications: [10, 0, 10, 0], browser: [10, 0, 10, 0], plans: [10, 0, 1, 0], resilience: [10, 2, 10, 2] };
export function parsePerformanceConfig(args: readonly string[]): PerformanceConfig {
  const values = new Map<string, string>(), flags = new Set<string>();
  const booleans = new Set(["high-load", "enforce-targets", "prepared-sessions", "allow-chaos"]);
  const allowed = new Set(["scenario", "profile", "users", "ramp-seconds", "steady-seconds", "down-seconds", "messages-per-second", "connection-seconds", "seed", "max-users", "output", "url", "realtime-url", "second-realtime-url", "max-rss-mb", "min-free-mb", "max-in-flight", "run", ...booleans]);
  for (let index = 0; index < args.length; index++) {
    assert(args[index].startsWith("--"), "Use named performance arguments."); const key = args[index].slice(2);
    assert(allowed.has(key) && !values.has(key) && !flags.has(key), "Unknown or duplicate performance argument.");
    if (booleans.has(key)) flags.add(key); else { const value = args[++index]; assert(value !== undefined && !value.startsWith("--")); values.set(key, value); }
  }
  const scenario = values.get("scenario") ?? "smoke"; assert((scenarioNames as readonly string[]).includes(scenario));
  const kind = scenario as ScenarioName, [defaultUsers, ramp, steady, rate] = defaults[kind];
  const integer = (key: string, fallback: number, min: number, max: number) => { const raw = values.get(key) ?? String(fallback); assert(/^\d+$/.test(raw)); const number = Number(raw); assert(Number.isSafeInteger(number) && number >= min && number <= max, `Invalid ${key}.`); return number; };
  const users = integer("users", defaultUsers, 1, 5000), maxUsers = integer("max-users", 100, 1, 5000), highLoad = flags.has("high-load");
  assert(users <= maxUsers, "The requested virtual-user count exceeds the explicit load ceiling.");
  assert(users <= 100 || highLoad, "More than 100 users requires --high-load and an explicit --max-users ceiling.");
  const messagesPerSecond = integer("messages-per-second", rate, 0, 200);
  assert(messagesPerSecond <= 25 || highLoad, "More than 25 messages/second requires explicit --high-load.");
  const profile = values.get("profile") ?? (users > 100 ? "large" : "small"); assert(["small", "medium", "large"].includes(profile));
  const steadySeconds = integer("steady-seconds", steady, 1, 86_400), connectionSeconds = integer("connection-seconds", steadySeconds, 1, 86_400);
  const effectiveSeconds = kind === "idle" ? connectionSeconds : steadySeconds;
  assert(effectiveSeconds <= 900 || highLoad, "Runs longer than 900 seconds require explicit --high-load.");
  const seed = values.get("seed") ?? "ts-rt-014"; assert(/^[a-zA-Z0-9_-]{1,64}$/.test(seed));
  if (values.has("run")) assert(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(values.get("run")!), "Use an owned dataset UUID.");
  const webOrigin = localOrigin(values.get("url") ?? "http://127.0.0.1:3100");
  const realtimeOrigins = [localOrigin(values.get("realtime-url") ?? "http://127.0.0.1:3101"), localOrigin(values.get("second-realtime-url") ?? "http://127.0.0.1:3102")];
  assert(new Set([webOrigin, ...realtimeOrigins]).size === 3);
  return { scenario: kind, profile: profile as PerformanceConfig["profile"], users, maxUsers, highLoad, enforceTargets: flags.has("enforce-targets"), preparedSessions: flags.has("prepared-sessions"), allowChaos: flags.has("allow-chaos"), rampSeconds: integer("ramp-seconds", ramp, 0, 3600), steadySeconds, downSeconds: integer("down-seconds", 5, 0, 600), messagesPerSecond, connectionSeconds, seed, output: outputPath(values.get("output") ?? `runs/${Date.now()}-${kind}`), webOrigin, realtimeOrigins, maxRssMb: integer("max-rss-mb", 2048, 128, 8192), minFreeMb: integer("min-free-mb", 4096, 512, 32768), maxInFlight: integer("max-in-flight", 100, 1, 1000), ...(values.has("run") ? { runId: values.get("run") } : {}) };
}
