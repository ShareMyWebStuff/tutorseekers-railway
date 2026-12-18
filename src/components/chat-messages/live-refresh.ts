type Timer = ReturnType<typeof setTimeout>;
export type RoomLiveRefreshClock = { now?(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };

/** A fixed burst window, paced starts and one dirty bit bound both requests and
 * memory. Four normal tabs leave headroom in the durable 120/minute budget;
 * the server still applies the shared account limit to every request. */
export function createRoomLiveRefresh(refresh: () => Promise<boolean>, clock: RoomLiveRefreshClock = {
  now: () => Date.now(),
  setTimeout: (callback, wait) => globalThis.setTimeout(callback, wait),
  clearTimeout: timer => globalThis.clearTimeout(timer),
}, delay = 100, minimumInterval = 2_100) {
  let stopped = false, running = false, dirty = false, timer: Timer | undefined;
  let lastStarted = Number.NEGATIVE_INFINITY;
  const now = () => clock.now?.() ?? Date.now();
  const schedule = () => {
    if (stopped || running || timer !== undefined || !dirty) return;
    timer = clock.setTimeout(() => { timer = undefined; void run(); }, Math.max(delay, minimumInterval - (now() - lastStarted)));
  };
  const run = async () => {
    if (stopped || running || !dirty) return;
    running = true; dirty = false; lastStarted = now();
    try { if (await refresh()) dirty = true; }
    catch { /* The owned controller presents the HTTP failure safely. */ }
    finally { running = false; schedule(); }
  };
  return Object.freeze({
    signal() { if (!stopped) { dirty = true; schedule(); } },
    stop() { stopped = true; dirty = false; if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; },
  });
}
