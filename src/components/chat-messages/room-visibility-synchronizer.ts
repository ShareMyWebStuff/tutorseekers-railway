import { isRoomVisibilityAcknowledgement, type RoomOccupancyVisibility, type RoomVisibilityAcknowledgement } from "../../../shared/realtime/room-occupancy-events";

type Clock = { setTimeout(callback: () => void, wait: number): ReturnType<typeof setTimeout>; clearTimeout(timer: ReturnType<typeof setTimeout>): void };
type Port = { synchronise?(input: RoomOccupancyVisibility): Promise<RoomVisibilityAcknowledgement | null> };
const maximumAttempts = 6;

/** One in-flight ACK (bounded to 5s by the shared socket), one latest intent,
 * and at most one retry timer. Hiding never waits for this positive-only path. */
export function createRoomVisibilitySynchronizer(port: () => Port, clock: Clock, unavailable: () => void, denied: () => void) {
  let desired: RoomOccupancyVisibility | null = null, generation = 0, active = false, attempts = 0, stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const counts = { attempts: 0, rateLimited: 0, retries: 0, failures: 0, maximumActive: 0 };
  const cancel = () => { generation++; desired = null; attempts = 0; if (retry !== undefined) clock.clearTimeout(retry); retry = undefined; };
  const schedule = (wait: number) => {
    if (!desired || stopped || attempts >= maximumAttempts || retry !== undefined) return;
    counts.retries++;
    retry = clock.setTimeout(() => { retry = undefined; void run(); }, wait);
  };
  async function run() {
    if (stopped || active || !desired || retry !== undefined) return;
    const input = desired, at = generation, current = port();
    attempts++; counts.attempts++; active = true; counts.maximumActive = 1;
    try {
      if (!current.synchronise) { counts.failures++; cancel(); unavailable(); return; }
      const result = await current.synchronise(input);
      if (stopped || at !== generation || desired !== input) return;
      if (isRoomVisibilityAcknowledgement(result) && result.ok && result.roomId === input.roomId && result.subscriptionId === input.subscriptionId && result.visible === input.visible) { cancel(); return; }
      if (isRoomVisibilityAcknowledgement(result) && !result.ok && ["INVALID_INPUT", "NOT_AVAILABLE"].includes(result.code)) { counts.failures++; cancel(); denied(); return; }
      counts.failures++; unavailable();
      if (isRoomVisibilityAcknowledgement(result) && !result.ok && result.code === "RATE_LIMITED") { counts.rateLimited++; schedule(result.retryAfterMs); }
      else schedule(Math.min(500 * 2 ** (attempts - 1), 5_000));
    } catch {
      if (!stopped && at === generation && desired === input) { counts.failures++; unavailable(); schedule(Math.min(500 * 2 ** (attempts - 1), 5_000)); }
    } finally {
      active = false;
      // A room/account/visibility transition superseded this held ACK. Only
      // the latest still-visible intent may start after it completes.
      if (!stopped && desired && at !== generation && retry === undefined) void run();
    }
  }
  return {
    request(input: RoomOccupancyVisibility) { cancel(); if (stopped) return; desired = input; void run(); },
    cancel,
    dispose() { cancel(); stopped = true; },
    getDiagnostics: () => ({ ...counts, active: Number(active), pending: Number(!!desired), timers: Number(retry !== undefined) }),
  };
}
