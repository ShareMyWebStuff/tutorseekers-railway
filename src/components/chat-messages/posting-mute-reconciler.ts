import type { PostingMuteStatus } from "../../../shared/chat-room-posting-mutes";

type Timer = ReturnType<typeof setTimeout>;
type Clock = Readonly<{ setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void }>;
const clock: Clock = { setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay), clearTimeout: timer => globalThis.clearTimeout(timer) };

/** One bounded permission check at the server's expiry, never a local grant.
 * Relative server timestamps avoid trusting the browser's date or time zone.
 * A failed or still-muted result stays disabled until authoritative recovery. */
export function createPostingMuteReconciler(reconcile: () => void, timers: Clock = clock) {
  let timer: Timer | undefined, epoch = 0, expiry: string | null = null, attempts = 0, stopped = false;
  const cancel = () => { epoch++; if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
  return Object.freeze({
    observe(status: PostingMuteStatus | null | undefined) {
      cancel();
      if (stopped || !status) return;
      if (!status.muted) { expiry = null; attempts = 0; return; }
      if (status.expiresAt === null) return;
      if (expiry !== status.expiresAt) { expiry = status.expiresAt; attempts = 0; }
      const remaining = Date.parse(status.expiresAt) - Date.parse(status.serverNow);
      if (!Number.isFinite(remaining) || attempts >= 2) return;
      const ownEpoch = epoch;
      timer = timers.setTimeout(() => {
        if (stopped || ownEpoch !== epoch) return;
        timer = undefined;
        attempts++; reconcile();
      }, Math.max(1, Math.min(604_800_050, remaining + 50)));
    },
    pause: cancel,
    stop() { cancel(); stopped = true; expiry = null; attempts = 0; },
    diagnostics: () => ({ timers: timer === undefined ? 0 : 1, attempts, stopped }),
  });
}
