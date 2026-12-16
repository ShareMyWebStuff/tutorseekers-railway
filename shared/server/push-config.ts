import { createECDH } from "node:crypto";

export type PushPolicy = Readonly<{
  initialDelayMs: number; consolidationMs: number; minimumIntervalMs: number;
  maxAgeMs: number; leaseMs: number; requestTimeoutMs: number; batchSize: number;
  concurrency: number; sweepMs: number; maxAttempts: number;
  completedRetentionMs: number; failedRetentionMs: number; cleanupBatchSize: number;
}>;
export const DEFAULT_PUSH_POLICY: PushPolicy = Object.freeze({
  initialDelayMs: 10_000, consolidationMs: 30_000, minimumIntervalMs: 60_000,
  maxAgeMs: 3_600_000, leaseMs: 30_000, requestTimeoutMs: 10_000,
  batchSize: 20, concurrency: 4, sweepMs: 5_000, maxAttempts: 5,
  completedRetentionMs: 7 * 86_400_000, failedRetentionMs: 14 * 86_400_000, cleanupBatchSize: 500,
});
export type PushSigningConfig = Readonly<{ publicKey: string; privateKey: string; subject: string }>;
export type PushProcessorConfig = Readonly<{ enabled: false; reason: "disabled" | "configuration" }> | Readonly<{
  enabled: true; signing: PushSigningConfig; encryptionKey: string; databaseUrl: string; policy: PushPolicy;
}>;
function bytes(value: string | undefined, count: number): Buffer {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid optional push configuration.");
  const result = Buffer.from(value, "base64url");
  if (result.length !== count || result.toString("base64url") !== value) throw new Error("Invalid optional push configuration.");
  return result;
}
export function validatePushSigningConfig(input: PushSigningConfig): PushSigningConfig {
  const publicKey = bytes(input.publicKey, 65), privateKey = bytes(input.privateKey, 32);
  const ecdh = createECDH("prime256v1"); ecdh.setPrivateKey(privateKey);
  if (!ecdh.getPublicKey().equals(publicKey)) throw new Error("Invalid optional push configuration.");
  const subject = new URL(input.subject);
  if (!((subject.protocol === "mailto:" && subject.pathname.includes("@")) || (subject.protocol === "https:" && !subject.username && !subject.password))) throw new Error("Invalid optional push configuration.");
  return Object.freeze({ ...input });
}
export function pushPolicy(environment: Readonly<Record<string, string | undefined>> = process.env): PushPolicy {
  const read = (name: string, fallback: number, low: number, high: number) => {
    const text = environment[name]; if (text === undefined) return fallback;
    if (!/^\d+$/.test(text)) throw new Error("Invalid optional push configuration.");
    const value = Number(text); if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error("Invalid optional push configuration."); return value;
  };
  const policy = { ...DEFAULT_PUSH_POLICY,
    initialDelayMs: read("WEB_PUSH_INITIAL_DELAY_SECONDS", 10, 1, 300) * 1000,
    consolidationMs: read("WEB_PUSH_CONSOLIDATION_SECONDS", 30, 1, 300) * 1000,
    minimumIntervalMs: read("WEB_PUSH_MINIMUM_INTERVAL_SECONDS", 60, 1, 3600) * 1000,
    maxAgeMs: read("WEB_PUSH_MAX_AGE_SECONDS", 3600, 60, 3600) * 1000,
    concurrency: read("WEB_PUSH_CONCURRENCY", 4, 1, 8),
    batchSize: read("WEB_PUSH_BATCH_SIZE", 20, 1, 100),
    sweepMs: read("WEB_PUSH_SWEEP_SECONDS", 5, 1, 60) * 1000,
  };
  if (policy.consolidationMs < policy.initialDelayMs) throw new Error("Invalid optional push configuration.");
  return Object.freeze(policy);
}
export function loadPushProcessorConfig(environment: Readonly<Record<string, string | undefined>> = process.env): PushProcessorConfig {
  if (environment.WEB_PUSH_ENABLED !== "true") return Object.freeze({ enabled: false, reason: "disabled" });
  try {
    const signing = validatePushSigningConfig({ publicKey: environment.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY ?? "", privateKey: environment.WEB_PUSH_VAPID_PRIVATE_KEY ?? "", subject: environment.WEB_PUSH_VAPID_SUBJECT ?? "" });
    const encryptionKey = environment.WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY ?? ""; bytes(encryptionKey, 32);
    const databaseUrl = environment.WEB_PUSH_DATABASE_URL || environment.DATABASE_URL || "";
    const url = new URL(databaseUrl); if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2) throw new Error();
    return Object.freeze({ enabled: true, signing, encryptionKey, databaseUrl, policy: pushPolicy(environment) });
  } catch { return Object.freeze({ enabled: false, reason: "configuration" }); }
}
