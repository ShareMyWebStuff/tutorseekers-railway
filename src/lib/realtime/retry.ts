export function getRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const nominal = Math.min(30_000, 1_000 * 2 ** Math.min(5, Math.max(0, attempt - 1)));
  const sample = random();
  const jitter = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
  return Math.round(nominal * (0.5 + jitter * 0.5));
}

export function sessionRetryAfterMs(response: Pick<Response, "status" | "headers">): number | undefined {
  if (response.status !== 429) return undefined;
  return parseRetryAfterMs(response.headers.get("retry-after") ?? response.headers.get("x-retry-after"), Date.now(), 1000);
}

export function parseRetryAfterMs(value: string | null, now = Date.now(), fallbackMs = 60_000): number {
  if (value === null) return fallbackMs;
  const trimmed = value.trim();
  let delay: number;
  if (/^[0-9]+$/.test(trimmed)) delay = Number(trimmed) * 1_000;
  else if (/^[+-]?[0-9.]+$/.test(trimmed)) return fallbackMs;
  else delay = Date.parse(trimmed) - now;
  return Number.isFinite(delay) && delay <= Number.MAX_SAFE_INTEGER - now ? Math.max(1_000, delay) : fallbackMs;
}
