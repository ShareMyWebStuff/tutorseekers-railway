import { MessagingClientError } from "./errors";
import { compareSequence } from "./formatting";

type Completion = { keys: Set<string>; finish(keys: Iterable<string>, error?: unknown): void };
type Work = { sequence?: string; history: boolean; attempts: number; recovery?: boolean; completions?: Map<Completion, Set<string>> };
type Timer = number | ReturnType<typeof setTimeout>;
type Lane = { request: AbortController | null; firstDirtyAt: number | null; retryAt: number; lastStartedAt: number };
export type MessagingRealtimeClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
type Options = { conversation(id: string, work: Readonly<Work>, signal: AbortSignal): Promise<boolean | void>; workspace(signal: AbortSignal): Promise<string | void>; draftAccess?(signal: AbortSignal): Promise<void>; selectedId?(): string | null; clock?: MessagingRealtimeClock };

export function createMessagingRealtimeController(options: Options) {
  const clock: MessagingRealtimeClock = options.clock ?? { now: Date.now, setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };
  const pending = new Map<string, Work>();
  let full: Work | null = null;
  let drafts: Work | null = null;
  let active = false;
  let generation = 0;
  const lane = (): Lane => ({ request: null, firstDirtyAt: null, retryAt: 0, lastStartedAt: -Infinity });
  const browse = lane();
  const draft = lane();
  let timer: Timer | undefined;
  const completions = new Set<Completion>();
  const merge = (first: Work | undefined, second: Work): Work => {
    const joined = new Map<Completion, Set<string>>();
    for (const source of [first?.completions, second.completions]) if (source) for (const [completion, keys] of source) if (completions.has(completion)) joined.set(completion, new Set([...(joined.get(completion) ?? []), ...keys]));
    return { sequence: first?.sequence && second.sequence ? compareSequence(first.sequence, second.sequence) >= 0 ? first.sequence : second.sequence : first?.sequence ?? second.sequence, history: !!first?.history || second.history, attempts: Math.max(first?.attempts ?? 0, second.attempts), recovery: first?.recovery || second.recovery, ...(joined.size ? { completions: joined } : {}) };
  };
  const finish = (work: Work, error?: unknown) => { if (work.completions) for (const [completion, keys] of work.completions) completion.finish(keys, error); };
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const due = (owner: Lane, dirty: boolean) => owner.request || !dirty ? Infinity : Math.max(owner.retryAt, owner.lastStartedAt + 1000, Math.min(clock.now() + 150, (owner.firstDirtyAt ?? clock.now()) + 750));
  const schedule = () => {
    if (!active) return;
    const browseAt = due(browse, !!full || pending.size > 0);
    const draftAt = due(draft, !!drafts);
    const at = Math.min(browseAt, draftAt);
    clearTimer();
    if (at === Infinity) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (clock.now() < at) { schedule(); return; }
      // One wake timer serves two independent owners. Browse starts first,
      // but neither callback awaits the other: at most one per lane, two total.
      if (browseAt <= clock.now()) void runBrowse();
      if (draftAt <= clock.now()) void runDrafts();
      schedule();
    }, Math.min(2_147_483_647, Math.max(0, at - clock.now())));
  };
  const retry = (owner: Lane, work: Work | undefined, error: unknown, enqueue: (work: Work) => void) => {
    if (error instanceof MessagingClientError && error.status === 429) owner.retryAt = Math.max(owner.retryAt, clock.now() + error.retryAfterMs);
    const denied = error instanceof MessagingClientError && [401, 403, 404].includes(error.status);
    if (work && !denied && work.attempts < 3) {
      const next = { ...work, attempts: work.attempts + 1 };
      owner.retryAt = Math.max(owner.retryAt, clock.now() + Math.max(1000 * 2 ** (next.attempts - 1), error instanceof MessagingClientError && error.status === 429 ? error.retryAfterMs : 0));
      enqueue(next);
    } else if (work) finish(work, error instanceof MessagingClientError && [403, 404].includes(error.status) ? undefined : error);
    // Consumed work is already removed. Never delete a newer invalidation
    // when its predecessor is denied or exhausts its finite retry budget.
  };
  async function runBrowse() {
    if (!active || browse.request || (!full && !pending.size)) return;
    const expected = generation;
    const abort = new AbortController(); browse.request = abort; browse.firstDirtyAt = null; browse.lastStartedAt = clock.now();
    let current: { kind: "workspace"; work: Work } | { kind: "conversation"; id: string; work: Work } | null = null;
    const selected = options.selectedId?.();
    const ids = full ? [] : [...pending.keys()].sort((first, second) => first === selected ? -1 : second === selected ? 1 : 0).slice(0, 8);
    try {
      if (full) {
        let work = full; for (const item of pending.values()) work = merge(work, item);
        current = { kind: "workspace", work }; full = null; pending.clear();
        const continuation = await options.workspace(abort.signal); current = null;
        if (active && generation === expected && !abort.signal.aborted) { if (continuation) pending.set(continuation, merge(pending.get(continuation), { ...work, history: true, attempts: 0 })); else finish(work); }
      }
      for (const id of ids) {
        if (!active || generation !== expected) break;
        const work = pending.get(id); if (!work) continue;
        pending.delete(id); current = { kind: "conversation", id, work };
        const continuation = await options.conversation(id, work, abort.signal); current = null;
        if (active && generation === expected && !abort.signal.aborted) { if (continuation) pending.set(id, merge(pending.get(id), { ...work, attempts: 0 })); else finish(work); }
      }
      if (active && generation === expected && !abort.signal.aborted && browse.request === abort) browse.retryAt = 0;
    } catch (error) {
      if (!active || generation !== expected || abort.signal.aborted) return;
      const failed = current;
      retry(browse, failed?.work, error, (work) => { if (failed?.kind === "workspace") full = merge(full ?? undefined, work); else if (failed?.kind === "conversation") pending.set(failed.id, merge(pending.get(failed.id), work)); });
    } finally {
      if (browse.request === abort) { browse.request = null; if (pending.size || full) browse.firstDirtyAt ??= clock.now(); schedule(); }
    }
  }
  async function runDrafts() {
    if (!active || draft.request || !drafts) return;
    const expected = generation; const work = drafts; drafts = null;
    const abort = new AbortController(); draft.request = abort; draft.firstDirtyAt = null; draft.lastStartedAt = clock.now();
    try { await options.draftAccess?.(abort.signal); if (active && generation === expected && !abort.signal.aborted && draft.request === abort) { draft.retryAt = 0; finish(work); } }
    catch (error) {
      if (!active || generation !== expected || abort.signal.aborted) return;
      retry(draft, work, error, (next) => { drafts = merge(drafts ?? undefined, next); });
    } finally {
      if (draft.request === abort) { draft.request = null; if (drafts) draft.firstDirtyAt ??= clock.now(); schedule(); }
    }
  }
  return {
    start() { active = true; },
    stop() { active = false; generation++; for (const owner of [browse, draft]) { owner.request?.abort(); owner.request = null; owner.firstDirtyAt = null; owner.retryAt = 0; owner.lastStartedAt = -Infinity; } clearTimer(); pending.clear(); full = null; drafts = null; for (const completion of [...completions]) completion.finish([], new DOMException("Messaging cancelled", "AbortError")); completions.clear(); },
    reconcileAndWait(settings: { conversationIds?: readonly string[]; drafts?: boolean }, signal: AbortSignal): Promise<void> {
      if (!active || signal.aborted) return Promise.reject(new DOMException("Messaging cancelled", "AbortError"));
      if (completions.size >= 32) return Promise.reject(new MessagingClientError(503));
      const ids = [...new Set(settings.conversationIds ?? [])];
      if (ids.length > 200) return Promise.reject(new MessagingClientError(400));
      const keys = new Set([...ids, ...(settings.drafts && options.draftAccess ? ["drafts"] : [])]);
      if (!keys.size) return Promise.resolve();
      return new Promise((resolve, reject) => {
        let settled = false;
        const abort = () => completion.finish([], new DOMException("Messaging cancelled", "AbortError"));
        const completion: Completion = { keys, finish(done, error) { if (settled) return; for (const key of done) keys.delete(key); if (!error && keys.size) return; settled = true; completions.delete(completion); signal.removeEventListener("abort", abort); if (error) reject(error); else resolve(); } };
        completions.add(completion); signal.addEventListener("abort", abort, { once: true });
        for (const id of ids) pending.set(id, merge(pending.get(id), { history: true, recovery: true, attempts: 0, completions: new Map([[completion, new Set([id])]]) }));
        if (settings.drafts && options.draftAccess) { drafts = merge(drafts ?? undefined, { history: false, attempts: 0, completions: new Map([[completion, new Set(["drafts"])]]) }); draft.firstDirtyAt ??= clock.now(); }
        if (pending.size > 100) { for (const item of pending.values()) full = merge(full ?? undefined, item); pending.clear(); }
        browse.firstDirtyAt ??= clock.now(); schedule(); if (signal.aborted) abort();
      });
    },
    invalidateDraftAccess() { if (!active || !options.draftAccess) return; drafts = merge(drafts ?? undefined, { history: false, attempts: 0 }); draft.firstDirtyAt ??= clock.now(); schedule(); },
    invalidateConversation(id: string, sequence?: string, history = true) {
      if (!active) return;
      const previous = pending.get(id); pending.delete(id); pending.set(id, merge(previous, { sequence, history, attempts: 0 }));
      if (pending.size > 100) { for (const item of pending.values()) full = merge(full ?? undefined, item); pending.clear(); full = merge(full ?? undefined, { history: true, attempts: 0 }); }
      browse.firstDirtyAt ??= clock.now(); schedule();
    },
    reconcile() { if (!active) return; full = merge(full ?? undefined, { history: true, attempts: 0 }); browse.firstDirtyAt ??= clock.now(); schedule(); },
  };
}

export type MessagingRealtimeController = ReturnType<typeof createMessagingRealtimeController>;
