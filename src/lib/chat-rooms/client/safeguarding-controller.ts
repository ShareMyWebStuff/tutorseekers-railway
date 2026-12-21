import { isSafeguardingAlertSummary, type SafeguardingAlertSummary } from "../../../../shared/chat-safeguarding-alerts";
import { MessagingClientError } from "../../messaging/client/errors";

export type SafeguardingClock = { now(): number; setTimeout(work: () => void, delay: number): unknown; clearTimeout(timer: unknown): void };
const defaultClock: SafeguardingClock = { now: () => performance.now(), setTimeout: (work, delay) => globalThis.setTimeout(work, delay), clearTimeout: timer => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>) };
export type SafeguardingNotificationKind = "activity" | "urgent" | "reminder";
export type SafeguardingNotification = Readonly<{ id: string; kind: SafeguardingNotificationKind; text: string }>;
export type SafeguardingState = Readonly<{ access: "checking" | "ready" | "temporary" | "denied"; summary: SafeguardingAlertSummary | null; notification: SafeguardingNotification | null; verified: boolean; reminderRevision: number }>;
const empty: SafeguardingState = Object.freeze({ access: "checking", summary: null, notification: null, verified: false, reminderRevision: 0 });

export function safeguardingNotificationApplies(notification: SafeguardingNotification | null, summary: SafeguardingAlertSummary): boolean {
  return notification !== null && summary.outstanding !== "0" && (notification.kind === "activity" || notification.kind === "urgent" && summary.urgent !== "0" || notification.kind === "reminder" && summary.reminderStatus === "enabled" && summary.attention !== "0");
}

/** One request, one coalesced follow-up, one timer and one opaque baseline.
 * Counts and deadline eligibility always come from a fresh authorised read. */
export function createSafeguardingController(options: { load(signal: AbortSignal): Promise<unknown>; claim(id: string): boolean; clock?: SafeguardingClock }) {
  const clock = options.clock ?? defaultClock, listeners = new Set<() => void>();
  let claim = options.claim;
  let state = empty, active = false, suspended = true, epoch = 0, presentation = 0;
  let request: AbortController | null = null, timer: unknown = null, timerAt = Infinity;
  let pending = false, deadline = Infinity, deadlineKey: string | null = null, attemptedDeadline: string | null = null;
  let deadlineRevision = 0, reconciledDeadline = 0, reminderRevision = 0, eligibility: string | null = null, manualPending = false, timerGeneration = 0;
  let cooldown = 0, failures = 0, initialRecovery = false, baseline: string | null = null, lastAlert = -Infinity, wasEmpty = false;
  const publish = (patch: Partial<SafeguardingState>) => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const cancelTimer = () => { timerGeneration++; if (timer !== null) clock.clearTimeout(timer); timer = null; timerAt = Infinity; };
  const clear = (denied = false) => {
    epoch++; presentation++; pending = false; manualPending = false; suspended = true; deadline = Infinity; deadlineKey = null;
    request?.abort(); request = null; cancelTimer(); publish({ ...empty, access: denied ? "denied" : "checking" });
  };
  function schedule() {
    if (!active || suspended || state.access === "denied") return;
    const at = Math.max(cooldown, pending ? clock.now() + 100 : deadline);
    if (!Number.isFinite(at) || request && at !== deadline) return;
    if (timer !== null && timerAt <= at && timerAt >= cooldown) return;
    cancelTimer(); timerAt = at;
    const ownTimer = timerGeneration;
    timer = clock.setTimeout(() => {
      if (!active || suspended || ownTimer !== timerGeneration) return;
      timer = null; timerAt = Infinity;
      if (deadline <= clock.now()) { attemptedDeadline = deadlineKey; deadline = Infinity; deadlineRevision++; pending = true; }
      if (pending && !request) void load();
      else if (!pending) schedule();
    }, Math.max(0, Math.min(2147483647, at - clock.now())));
  }
  async function load() {
    if (!active || suspended || request || !pending) return;
    if (clock.now() < cooldown) { schedule(); return; }
    if (manualPending) { failures = 0; manualPending = false; }
    const ownDeadline = deadlineRevision;
    const abort = new AbortController(), ownEpoch = epoch, ownPresentation = presentation; request = abort; pending = false;
    schedule(); // Keep the previous authoritative deadline live during this read.
    const current = () => active && !suspended && !abort.signal.aborted && ownEpoch === epoch && request === abort;
    try {
      const value = await options.load(abort.signal); if (!current()) return;
      if (!isSafeguardingAlertSummary(value)) throw new MessagingClientError(503);
      const signature = `${value.change}:${value.attention}`;
      // Withdrawal is unconditional; the throttle controls only new presentation.
      let notification = safeguardingNotificationApplies(state.notification, value) ? state.notification : null;
      const changed = baseline !== null && baseline.split(":")[0] !== value.change;
      const due = baseline !== null && BigInt(value.attention) > BigInt(baseline.split(":")[1]);
      const urgentUpgrade = value.urgent !== "0" && !!notification && notification.kind !== "urgent";
      if (baseline !== null && baseline !== signature && (changed || due) && value.outstanding !== "0" && ownPresentation === presentation && (clock.now() - lastAlert >= 10000 || wasEmpty || urgentUpgrade)) {
        // Only the opaque server change fingerprint crosses the existing
        // account tab channel. Reminder/workload counts stay inside this owner.
        if (claim(`safeguarding:${value.change}`)) {
          const kind: SafeguardingNotificationKind = value.urgent !== "0" ? "urgent" : baseline.split(":")[0] === value.change ? "reminder" : "activity";
          notification = { id: signature, kind, text: kind === "urgent" ? "Urgent safeguarding investigations require attention." : kind === "reminder" ? "Investigations meet configured case-age reminder thresholds." : "Safeguarding investigations have changed." };
          lastAlert = clock.now();
        }
      }
      const nextEligibility = JSON.stringify([value.change, value.reminderStatus, value.urgentUnassigned, value.highUnassigned, value.longRunning, value.attention]);
      // A consumed deadline is authoritative reconciliation evidence even when
      // aggregate totals/membership counts stay equal. Failed reads cannot consume it.
      // Initial failure recovery can outlive an independently loaded queue,
      // while an ordinary first success still establishes a silent baseline.
      if (initialRecovery || eligibility !== null && (eligibility !== nextEligibility || ownDeadline > reconciledDeadline)) reminderRevision++;
      initialRecovery = false; eligibility = nextEligibility; reconciledDeadline = ownDeadline;
      baseline = signature; wasEmpty = value.outstanding === "0"; failures = 0;
      publish({ access: "ready", summary: value, verified: true, notification, reminderRevision });
      cancelTimer();
      deadlineKey = value.nextReminderAt;
      // Relative server timestamps plus monotonic elapsed time ignore device wall
      // clock skew. Never immediately retry the same already-attempted deadline.
      deadline = value.nextReminderAt && value.nextReminderAt !== attemptedDeadline
        ? clock.now() + Math.max(1000, Date.parse(value.nextReminderAt) - Date.parse(value.asOf)) : Infinity;
    } catch (error) {
      if (!current()) return;
      if (error instanceof MessagingClientError && [401, 403, 404].includes(error.status)) { clear(true); return; }
      if (eligibility === null) initialRecovery = true;
      publish({ access: "temporary", summary: null, notification: null });
      cancelTimer(); deadline = Infinity;
      if (error instanceof MessagingClientError && error.status === 429) cooldown = Math.max(cooldown, clock.now() + Math.max(1000, Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 1000));
      if (++failures <= 2 && (!(error instanceof MessagingClientError) || error.status === 429 || error.status >= 500)) {
        if (!(error instanceof MessagingClientError) || error.status !== 429) cooldown = Math.max(cooldown, clock.now() + 1000 * failures);
        pending = true;
      }
    } finally { if (request === abort) { request = null; schedule(); } }
  }
  const invalidate = (reset = false) => {
    if (!active || suspended || state.access === "denied") return;
    if (reset) { epoch++; presentation++; request?.abort(); request = null; cancelTimer(); deadline = Infinity; publish({ ...empty }); }
    pending = true; schedule();
  };
  return Object.freeze({
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state, getServerSnapshot: () => empty,
    setClaim(value: (id: string) => boolean) { claim = value; },
    start() { active = true; },
    stop() { active = false; clear(); baseline = null; eligibility = null; initialRecovery = false; deadlineRevision = 0; reconciledDeadline = 0; reminderRevision = 0; attemptedDeadline = null; failures = 0; cooldown = 0; lastAlert = -Infinity; wasEmpty = false; },
    suspend() { clear(); },
    recover() { if (!active || state.access === "denied") return; suspended = false; pending = true; schedule(); },
    invalidate,
    refresh() { manualPending = true; invalidate(); },
    dismiss() { presentation++; publish({ notification: null }); },
    diagnostics: () => ({ timer: timer === null ? 0 : 1, request: request === null ? 0 : 1, pending: pending ? 1 : 0, active, suspended, failures }),
  });
}
export type SafeguardingController = ReturnType<typeof createSafeguardingController>;
