/** Conservative server-time upper bound. Adding the entire request round trip
 * avoids extending authority by response transit time. Subsequent elapsed time
 * is monotonic, so changing a browser's wall clock cannot renew an old grant. */
export function createNotificationServerClock(monotonicNow: () => number = () => globalThis.performance.now()) {
  let anchor: { serverUpperBound: number; receivedAt: number } | null = null;
  return Object.freeze({
    requestStarted: monotonicNow,
    sample(serverNow: string, requestStarted: number) {
      const receivedAt = monotonicNow(), timestamp = Date.parse(serverNow);
      if (!Number.isFinite(timestamp) || !Number.isFinite(requestStarted) || requestStarted > receivedAt) return false;
      anchor = { serverUpperBound: timestamp + receivedAt - requestStarted, receivedAt };
      return true;
    },
    now(): number | null { return anchor ? anchor.serverUpperBound + Math.max(0, monotonicNow() - anchor.receivedAt) : null; },
  });
}
