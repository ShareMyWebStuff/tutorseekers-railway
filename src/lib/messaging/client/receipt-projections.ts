import type { MessagingConversationReceipts, MessagingReceiptsInput, MessagingReceiptsResponse, MessagingReceiptWindow } from "../../../../shared/messaging-receipts";
import { currentReceiptProjection } from "./receipt-status";
import { receiptClock, type ReceiptClock } from "./delivery-receipts";
import { isAbort, MessagingClientError } from "./errors";

type Waiter = { ids: readonly string[]; versions: Map<string, number>; resolve(): void; reject(error: unknown): void };
const aborted = () => new DOMException("Receipt scope cancelled", "AbortError");

/** Bounded metadata work; independent of bodies, access, drafts and unread. */
export function createReceiptProjections(options: {
  current(): { ids: readonly string[]; window?: MessagingReceiptWindow };
  load(input: MessagingReceiptsInput, signal: AbortSignal): Promise<MessagingReceiptsResponse>;
  onError?(error: unknown): void;
  clock?: ReceiptClock;
}) {
  const clock = options.clock ?? receiptClock;
  const projections = new Map<string, MessagingConversationReceipts>();
  const pending = new Set<string>();
  const versions = new Map<string, number>();
  const applied = new Map<string, number>();
  const waiters = new Set<Waiter>();
  const listeners = new Set<() => void>();
  let active = false, generation = 0, revision = 0, attempts = 0, exhausted = false;
  let workRevision = 0;
  let lastWindow = "";
  let firstPendingAt: number | null = null, lastStartedAt = -Infinity, retryAt = 0;
  let request: AbortController | null = null;
  let timer: ReturnType<ReceiptClock["setTimeout"]> | undefined;
  const publish = () => { revision++; for (const listener of listeners) listener(); };
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const required = () => [...new Set(options.current().ids)].slice(0, 300);
  const finish = () => {
    const ids = new Set(required());
    for (const waiter of waiters) if (waiter.ids.every((id) => !ids.has(id) || (applied.get(id) ?? -1) >= (waiter.versions.get(id) ?? 0))) { waiters.delete(waiter); waiter.resolve(); }
  };
  const schedule = () => {
    clearTimer();
    if (!active || request || !pending.size || exhausted) return;
    const at = Math.max((firstPendingAt ?? clock.now()) + 200, lastStartedAt + 1_000, retryAt);
    timer = clock.setTimeout(() => { timer = undefined; if (clock.now() < at) schedule(); else void run(); }, Math.min(2_147_483_647, Math.max(0, at - clock.now())));
  };
  async function run() {
    if (!active || request || exhausted) return;
    const all = required();
    for (const id of pending) if (!all.includes(id)) pending.delete(id);
    finish(); if (!pending.size) return;
    const ids = all.filter((id) => pending.has(id)).slice(0, 50);
    const captured = new Map(ids.map((id) => [id, versions.get(id) ?? 0]));
    const window = options.current().window;
    const abort = new AbortController(), owner = generation, startedRevision = workRevision;
    request = abort; lastStartedAt = clock.now();
    const current = () => active && generation === owner && request === abort && !abort.signal.aborted;
    try {
      const response = await options.load({ conversationIds: ids, ...(window && ids.includes(window.conversationId) ? { window } : {}) }, abort.signal);
      if (!current()) return;
      const needed = new Set(required());
      for (const item of response.items) {
        if (!captured.has(item.conversationId) || !needed.has(item.conversationId)) continue;
        projections.set(item.conversationId, currentReceiptProjection(projections.get(item.conversationId), item));
        applied.set(item.conversationId, captured.get(item.conversationId)!);
        if (versions.get(item.conversationId) === captured.get(item.conversationId)) pending.delete(item.conversationId);
      }
      attempts = 0; exhausted = false; retryAt = 0; firstPendingAt = pending.size ? clock.now() - 200 : null;
      publish(); finish();
    } catch (error) {
      if (!current() || isAbort(error)) return;
      options.onError?.(error);
      if (error instanceof MessagingClientError && [400, 401, 403, 404].includes(error.status)) { projections.clear(); exhausted = true; publish(); }
      else {
        if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, clock.now() + error.retryAfterMs);
        if (++attempts <= 3) retryAt = Math.max(retryAt, clock.now() + 1_000 * 2 ** (attempts - 1));
        else if (workRevision > startedRevision) { attempts = 0; exhausted = false; }
        else exhausted = true;
      }
      if (exhausted) for (const waiter of [...waiters]) { waiters.delete(waiter); waiter.reject(error); }
    } finally { if (request === abort) { request = null; schedule(); } }
  }
  const invalidate = (ids?: readonly string[], reset = false) => {
    if (!active) return;
    const needed = required(); const affected = ids ? [...new Set(ids)].filter((id) => needed.includes(id)) : needed;
    if (reset) {
      generation++; request?.abort(); request = null;
      for (const id of affected) { projections.delete(id); applied.delete(id); }
      publish();
    }
    for (const id of affected) { versions.set(id, (versions.get(id) ?? 0) + 1); pending.add(id); }
    if (affected.length) { workRevision++; firstPendingAt ??= clock.now(); if (exhausted) { exhausted = false; attempts = 0; } }
    schedule();
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => revision,
    get: (id: string) => projections.get(id),
    start() { active = true; },
    update() {
      if (!active) return;
      const needed = new Set(required());
      const added = [...needed].filter((id) => !versions.has(id));
      for (const map of [projections, versions, applied]) for (const id of map.keys()) if (!needed.has(id)) map.delete(id);
      for (const id of pending) if (!needed.has(id)) pending.delete(id);
      const window = options.current().window;
      const key = JSON.stringify(window ?? null);
      if (key !== lastWindow && window) added.push(window.conversationId);
      lastWindow = key;
      finish(); if (added.length) invalidate(added);
    },
    invalidate,
    reconcile(ids?: readonly string[], signal?: AbortSignal): Promise<void> {
      if (!active || signal?.aborted) return Promise.reject(aborted());
      invalidate(ids);
      const requested = (ids ?? required()).filter((id) => required().includes(id));
      if (!requested.length) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const complete = () => { signal?.removeEventListener("abort", cancel); resolve(); };
        const fail = (error: unknown) => { signal?.removeEventListener("abort", cancel); reject(error); };
        const waiter: Waiter = { ids: requested, versions: new Map(requested.map((id) => [id, versions.get(id) ?? 0])), resolve: complete, reject: fail };
        const cancel = () => { waiters.delete(waiter); fail(aborted()); };
        waiters.add(waiter); signal?.addEventListener("abort", cancel, { once: true }); finish();
      });
    },
    stop() { active = false; generation++; request?.abort(); request = null; clearTimer(); projections.clear(); versions.clear(); applied.clear(); pending.clear(); for (const waiter of waiters) waiter.reject(aborted()); waiters.clear(); attempts = 0; exhausted = false; retryAt = 0; firstPendingAt = null; lastStartedAt = -Infinity; lastWindow = ""; publish(); },
  };
}
