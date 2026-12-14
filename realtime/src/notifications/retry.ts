export function notificationRetryDelayMs(attempt: number, maximumMs = 30_000, random: () => number = Math.random): number {
  if (!Number.isSafeInteger(maximumMs) || maximumMs < 1_000 || maximumMs > 300_000) throw new Error("Invalid listener retry limit.");
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 6;
  const nominal = Math.min(maximumMs, 1_000 * 2 ** Math.min(20, safeAttempt - 1));
  const sample = random();
  const jitter = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
  return Math.round(nominal * (0.5 + jitter * 0.5));
}
