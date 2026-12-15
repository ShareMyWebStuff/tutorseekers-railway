import { MessagingClientError } from "./errors";
import { compareSequence } from "./formatting";

type Work = { sequence?: string; history: boolean; attempts: number };
type Timer = number | ReturnType<typeof setTimeout>;
export type MessagingRealtimeClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
type Options = { conversation(id: string, work: Readonly<Work>, signal: AbortSignal): Promise<boolean | void>; workspace(signal: AbortSignal): Promise<string | void>; draftAccess?(signal: AbortSignal): Promise<void>; selectedId?(): string | null; clock?: MessagingRealtimeClock };

export function createMessagingRealtimeController(options: Options) {
  const clock: MessagingRealtimeClock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const pending = new Map<string, Work>();
  let full: Work | null = null;
  let drafts: Work | null = null;
  let active = false;
  let generation = 0;
  let request: AbortController | null = null;
  let timer: Timer | undefined;
  let firstDirtyAt: number | null = null;
  let retryAt = 0;
  let lastStartedAt = -Infinity;
  const merge = (first: Work | undefined, second: Work): Work => ({ sequence: first?.sequence && second.sequence ? compareSequence(first.sequence, second.sequence) >= 0 ? first.sequence : second.sequence : first?.sequence ?? second.sequence, history: !!first?.history || second.history, attempts: Math.max(first?.attempts ?? 0, second.attempts) });
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    if (!active || request || (!drafts && !full && !pending.size)) return;
    const at = Math.max(retryAt, lastStartedAt + 1000, Math.min(clock.now() + 150, (firstDirtyAt ?? clock.now()) + 750));
    clearTimer();
    timer = clock.setTimeout(() => { timer = undefined; if (clock.now() < at) schedule(); else void run(); }, Math.min(2_147_483_647, Math.max(0, at - clock.now())));
  };
  async function run() {
    if (!active || request || (!drafts && !full && !pending.size)) return;
    const expected = generation;
    const abort = new AbortController(); request = abort; firstDirtyAt = null; lastStartedAt = clock.now();
    let current: { kind: "drafts"; work: Work } | { kind: "workspace"; work: Work } | { kind: "conversation"; id: string; work: Work } | null = null;
    const selected = options.selectedId?.();
    const ids = full ? [] : [...pending.keys()].sort((first, second) => first === selected ? -1 : second === selected ? 1 : 0).slice(0, 8);
    try {
      if (drafts) { current = { kind: "drafts", work: drafts }; drafts = null; await options.draftAccess?.(abort.signal); current = null; }
      if (!active || generation !== expected) return;
      if (full) { current = { kind: "workspace", work: full }; full = null; pending.clear(); const continuation = await options.workspace(abort.signal); current = null; if (continuation && active && generation === expected) pending.set(continuation, merge(pending.get(continuation), { history: true, attempts: 0 })); }
      for (const id of ids) {
        if (!active || generation !== expected) break;
        const work = pending.get(id); if (!work) continue;
        pending.delete(id); current = { kind: "conversation", id, work };
        const continuation = await options.conversation(id, work, abort.signal); current = null;
        if (continuation && active && generation === expected) pending.set(id, merge(pending.get(id), { ...work, attempts: 0 }));
      }
      retryAt = 0;
    } catch (error) {
      if (!active || generation !== expected || abort.signal.aborted) return;
      if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, clock.now() + error.retryAfterMs);
      const denied = error instanceof MessagingClientError && [401, 403, 404].includes(error.status);
      if (current && !denied && current.work.attempts < 3) {
        const work = { ...current.work, attempts: current.work.attempts + 1 };
        retryAt = Math.max(retryAt, clock.now() + Math.max(1000 * 2 ** (work.attempts - 1), error instanceof MessagingClientError && error.status === 429 ? error.retryAfterMs : 0));
        if (current.kind === "drafts") drafts = merge(drafts ?? undefined, work);
        else if (current.kind === "workspace") full = merge(full ?? undefined, work);
        else { const newer = pending.get(current.id); pending.set(current.id, merge(newer, work)); }
      }
      // Current work was removed before it started. A pending entry belongs to
      // a newer invalidation and must survive even an exhausted or denied try.
    } finally {
      if (request === abort) { request = null; if (pending.size || full || drafts) firstDirtyAt ??= clock.now(); schedule(); }
    }
  }
  return {
    start() { active = true; },
    stop() { active = false; generation++; request?.abort(); request = null; clearTimer(); pending.clear(); full = null; drafts = null; firstDirtyAt = null; retryAt = 0; lastStartedAt = -Infinity; },
    invalidateDraftAccess() { if (!active || !options.draftAccess) return; drafts = merge(drafts ?? undefined, { history: false, attempts: 0 }); firstDirtyAt ??= clock.now(); schedule(); },
    invalidateConversation(id: string, sequence?: string, history = true) {
      if (!active) return;
      const previous = pending.get(id); pending.delete(id); pending.set(id, merge(previous, { sequence, history, attempts: 0 }));
      if (pending.size > 100) { pending.clear(); full = merge(full ?? undefined, { history: true, attempts: 0 }); }
      firstDirtyAt ??= clock.now(); schedule();
    },
    reconcile() { if (!active) return; full = merge(full ?? undefined, { history: true, attempts: 0 }); firstDirtyAt ??= clock.now(); schedule(); },
  };
}

export type MessagingRealtimeController = ReturnType<typeof createMessagingRealtimeController>;
