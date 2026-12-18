/** Keep malformed or extreme retry hints bounded; the server remains the
 * authority when a client returns after the advertised delay. */
export const roomRetryFallbackMs = 5_000;
export function roomRetryAfterMs(value: string | null, now = Date.now()): number {
  if (!value || value.length > 128) return roomRetryFallbackMs;
  const text = value.trim();
  const milliseconds = /^\d+$/.test(text) ? Number(text) * 1_000
    : /^[A-Za-z]{3},/.test(text) ? Date.parse(text) - now : Number.NaN;
  return Number.isFinite(milliseconds) ? Math.min(300_000, Math.max(1_000, milliseconds)) : roomRetryFallbackMs;
}
