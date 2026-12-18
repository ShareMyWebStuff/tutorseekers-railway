type Timer = ReturnType<typeof setTimeout>;
export type RoomLiveRefreshClock = { setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };

/** A fixed, non-sliding burst window and one dirty bit bound both memory and
 * concurrent retrieval. Signals received during a fetch always get a follow-up. */
export function createRoomLiveRefresh(refresh: () => Promise<boolean>, clock: RoomLiveRefreshClock = {
  setTimeout: (callback, wait) => globalThis.setTimeout(callback, wait),
  clearTimeout: timer => globalThis.clearTimeout(timer),
}, delay = 100) {
  let stopped = false, running = false, dirty = false, timer: Timer | undefined;
  const schedule = () => {
    if (stopped || running || timer !== undefined || !dirty) return;
    timer = clock.setTimeout(() => { timer = undefined; void run(); }, delay);
  };
  const run = async () => {
    if (stopped || running || !dirty) return;
    running = true; dirty = false;
    try { if (await refresh()) dirty = true; }
    catch { /* The owned controller presents the HTTP failure safely. */ }
    finally { running = false; schedule(); }
  };
  return Object.freeze({
    signal() { if (!stopped) { dirty = true; schedule(); } },
    stop() { stopped = true; dirty = false; if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; },
  });
}
