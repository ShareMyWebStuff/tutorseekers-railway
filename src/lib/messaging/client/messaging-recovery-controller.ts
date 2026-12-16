import type { MessagingSyncResponse } from "../../../../shared/messaging-sync";
import { MessagingClientError } from "./errors";

type Timer = number | ReturnType<typeof setTimeout>;
export type RecoveryClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
export type RecoveryState = Readonly<{ boundaryReady: boolean; status: "idle" | "checking" | "recovering" | "unavailable"; lastCompletedAt: number | null }>;
export type RecoveryWork = Readonly<{ full: boolean; initial: boolean; changes: MessagingSyncResponse["changes"] }>;
export type RecoveryWorkspace = { apply(work: RecoveryWork, signal: AbortSignal): Promise<void>; checkAccess(full?: boolean): void; unavailable?(): void; needsSnapshot?(): boolean };
export type RecoveryDiagnostic = Readonly<{ phase: "started" | "page" | "completed" | "retry" | "failed" | "sequence-gap"; pages: number; changes: number; duplicates: number; hasMore: boolean; full: boolean; retry: number; durationMs: number }>;
type Options = {
  load(cursor: string | undefined, signal: AbortSignal): Promise<MessagingSyncResponse>;
  counts(initial: boolean, signal: AbortSignal): Promise<void>;
  onAuthenticationRequired?(resume: () => void): void;
  onUnavailable?(): void;
  diagnostic?(event: RecoveryDiagnostic): void;
  clock?: RecoveryClock;
  random?(): number;
  isVisible?(): boolean;
  isOnline?(): boolean;
};
const empty: RecoveryState = Object.freeze({ boundaryReady: false, status: "idle", lastCompletedAt: null });
const aborted = () => new DOMException("Recovery cancelled", "AbortError");

/** One tab/session owns its checkpoint. No body, draft or socket is retained. */
export function createMessagingRecoveryController(options: Options) {
  const clock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const random = options.random ?? Math.random;
  const listeners = new Set<() => void>();
  const boundaries = new Set<{ resolve(): void; reject(error: unknown): void }>();
  let state = empty;
  let active = false;
  let generation = 0;
  let cursor: string | undefined;
  let page: MessagingSyncResponse | null = null;
  let request: AbortController | null = null;
  let workspace: RecoveryWorkspace | null = null;
  let consumerRevision = 0;
  let full = false;
  let fullRevision = 0;
  let workRevision = 0;
  let initialized = false;
  let dirty = false;
  let firstDirtyAt: number | null = null;
  let lastStartedAt = -Infinity;
  let retries = 0;
  let retryAt = 0;
  let exhausted = false;
  let authenticationBlocked = false;
  let authenticationNotified = false;
  let integrityAt = Infinity;
  let timer: Timer | undefined;
  const visible = () => options.isVisible?.() ?? (typeof document === "undefined" || document.visibilityState !== "hidden");
  const online = () => options.isOnline?.() ?? (typeof navigator === "undefined" || navigator.onLine !== false);
  const publish = (next: RecoveryState) => { if (state.boundaryReady === next.boundaryReady && state.status === next.status && state.lastCompletedAt === next.lastCompletedAt) return; state = Object.freeze(next); for (const listener of [...listeners]) listener(); };
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const nextIntegrity = () => { const value = random(); integrityAt = clock.now() + 60_000 + Math.round(30_000 * (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.5)); };
  const boundaryReady = () => { if (state.boundaryReady) return; publish({ ...state, boundaryReady: true }); for (const waiting of [...boundaries]) waiting.resolve(); boundaries.clear(); };
  const schedule = () => {
    clearTimer();
    if (!active || authenticationBlocked || !visible() || !online()) return;
    const workAt = request || !dirty || exhausted ? Infinity : Math.max(retryAt, lastStartedAt + 1_000, Math.min(clock.now() + 150, (firstDirtyAt ?? clock.now()) + 750));
    const at = Math.min(workAt, integrityAt);
    if (at === Infinity) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (clock.now() < at) { schedule(); return; }
      if (integrityAt <= clock.now()) { nextIntegrity(); invalidate(); }
      if (workAt <= clock.now()) void run();
      schedule();
    }, Math.min(2_147_483_647, Math.max(0, at - clock.now())));
  };
  function invalidate(settings: { full?: boolean; access?: boolean; reason?: "sequence-gap" } = {}) {
    if (!active || authenticationBlocked) return;
    if (settings.reason === "sequence-gap") { try { options.diagnostic?.({ phase: "sequence-gap", pages: 0, changes: 0, duplicates: 0, hasMore: false, full: false, retry: retries, durationMs: 0 }); } catch { /* Diagnostics never own recovery. */ } }
    if (settings.access) workspace?.checkAccess();
    workRevision++;
    if (settings.full) { full = true; fullRevision++; }
    if (exhausted) { exhausted = false; retries = 0; }
    dirty = true; firstDirtyAt ??= clock.now(); schedule();
  }
  async function run() {
    if (!active || authenticationBlocked || request || !dirty || !visible() || !online()) return;
    const expected = generation;
    const startedRevision = workRevision;
    const startedAt = clock.now(); let pages = 0; let changes = 0; let duplicates = 0; let hasMore = false; let fullSnapshot = false;
    const diagnostic = (phase: RecoveryDiagnostic["phase"]) => { try { options.diagnostic?.({ phase, pages, changes, duplicates, hasMore, full: fullSnapshot, retry: retries, durationMs: Math.max(0, clock.now() - startedAt) }); } catch { /* Diagnostics never own recovery. */ } };
    const abort = new AbortController(); request = abort; lastStartedAt = clock.now(); firstDirtyAt = null; dirty = false;
    const current = () => active && generation === expected && request === abort && !abort.signal.aborted;
    publish({ ...state, status: initialized ? "recovering" : "checking" });
    diagnostic("started");
    try {
      for (let index = 0; index < 3 && current(); index++) {
        page ??= await options.load(cursor, abort.signal);
        if (!current()) return;
        // This boundary precedes every enabled initial HTTP snapshot.
        boundaryReady();
        const consumer = workspace; const revision = consumerRevision;
        const requestedFullRevision = fullRevision;
        const snapshot = page.requiresFullSync || full || consumer?.needsSnapshot?.() === true;
        pages++; changes += page.changes.length; duplicates += page.changes.length - new Set(page.changes.map((change) => change.conversationId)).size; hasMore = page.hasMore; fullSnapshot ||= snapshot;
        const initial = !initialized;
        if (snapshot || page.changes.length) {
          // Receipt-only pages reconcile metadata in their independent lane;
          // they must not refresh unread counts or treat a receipt as activity.
          const messageChanges = page.changes.some((change) => change.type === "conversation.changed");
          await Promise.all([snapshot || messageChanges ? options.counts(initial, abort.signal) : Promise.resolve(), consumer?.apply({ full: snapshot, initial, changes: page.changes }, abort.signal)]);
        }
        if (!current()) return;
        if (revision !== consumerRevision) { full = true; dirty = true; break; }
        // A successful fetch is not an acknowledgement. Application owns it.
        cursor = page.nextCursor;
        const follow = page.hasMore || snapshot || page.changes.length > 0;
        page = null; if (fullRevision === requestedFullRevision) full = false; initialized = true; retries = 0; exhausted = false; retryAt = 0;
        publish({ ...state, status: follow || dirty || full ? "recovering" : "idle", lastCompletedAt: clock.now() });
        diagnostic("page");
        if (!follow && !dirty) break;
        dirty = false;
        if (index === 2) dirty = true;
      }
      if (!dirty) { publish({ ...state, status: "idle" }); diagnostic("completed"); }
    } catch (error) {
      if (!current()) return;
      if (error instanceof MessagingClientError && error.status === 401) {
        authenticationBlocked = true; cursor = undefined; page = null; initialized = false; full = true; dirty = false;
        publish({ ...empty, status: "unavailable" }); workspace?.unavailable?.(); workspace?.checkAccess(true);
        if (!authenticationNotified) { authenticationNotified = true; options.onAuthenticationRequired?.(resumeAfterAuthentication); }
      } else {
        publish({ ...state, status: "unavailable" });
        if (error instanceof MessagingClientError && (error.status === 403 || error.status === 404)) { workspace?.unavailable?.(); workspace?.checkAccess(true); options.onUnavailable?.(); exhausted = true; dirty = false; }
        else {
          if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, clock.now() + error.retryAfterMs);
          if (++retries <= 3) { const sample = random(); const jitter = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5; retryAt = Math.max(retryAt, clock.now() + Math.round(1_000 * 2 ** (retries - 1) * (0.75 + jitter * 0.5))); dirty = true; }
          else if (workRevision > startedRevision) { retries = 0; exhausted = false; dirty = true; }
          else { exhausted = true; dirty = false; }
        }
      }
      diagnostic(exhausted || authenticationBlocked ? "failed" : "retry");
    } finally { if (request === abort) { request = null; if (dirty) firstDirtyAt ??= clock.now(); schedule(); } }
  }
  function resumeAfterAuthentication() { if (!active || !authenticationBlocked) return; authenticationBlocked = false; retries = 0; exhausted = false; invalidate({ full: true, access: true }); }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => empty,
    waitForBoundary(signal: AbortSignal): Promise<void> {
      if (signal.aborted) return Promise.reject(aborted());
      if (state.boundaryReady) return Promise.resolve();
      return new Promise((resolve, reject) => { const finish = () => { boundaries.delete(waiting); signal.removeEventListener("abort", cancel); resolve(); }; const cancel = () => { boundaries.delete(waiting); signal.removeEventListener("abort", cancel); reject(aborted()); }; const waiting = { resolve: finish, reject: (error: unknown) => { boundaries.delete(waiting); signal.removeEventListener("abort", cancel); reject(error); } }; boundaries.add(waiting); signal.addEventListener("abort", cancel, { once: true }); });
    },
    registerWorkspace(next: RecoveryWorkspace) {
      workspace = next; consumerRevision++; invalidate({ full: true });
      return () => { if (workspace !== next) return; workspace = null; consumerRevision++; invalidate(); };
    },
    start() { if (active) return; active = true; nextIntegrity(); invalidate(); },
    stop() { active = false; generation++; request?.abort(); request = null; clearTimer(); cursor = undefined; page = null; initialized = false; dirty = false; full = false; fullRevision = 0; workRevision = 0; firstDirtyAt = null; lastStartedAt = -Infinity; retries = 0; retryAt = 0; exhausted = false; authenticationBlocked = false; authenticationNotified = false; integrityAt = Infinity; for (const waiting of [...boundaries]) waiting.reject(aborted()); boundaries.clear(); publish(empty); },
    invalidate,
    resumeAfterAuthentication,
    environmentChanged(access = false) { if (!active) return; if (!visible() || !online()) { request?.abort(); request = null; dirty = true; clearTimer(); } else { if (integrityAt < clock.now()) nextIntegrity(); invalidate({ access }); } },
  };
}
export type MessagingRecoveryController = ReturnType<typeof createMessagingRecoveryController>;
