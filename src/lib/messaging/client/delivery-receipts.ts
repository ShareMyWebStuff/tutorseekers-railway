import { isAbort, MessagingClientError } from "./errors";
import type { MessagingReceiptWitness } from "../../../../shared/messaging-receipts";

type Timer = number | ReturnType<typeof setTimeout>;
export type DeliveryProof = MessagingReceiptWitness;
export type ReceiptClock = { now(): number; setTimeout(callback: () => void, delay: number): Timer; clearTimeout(timer: Timer): void };
export const receiptClock: ReceiptClock = { now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };

/** One selected, account-owned content scope. No bodies or delivery inference. */
export function createDeliveryReceipts(options: {
  acknowledge(id: string, proofs: readonly DeliveryProof[], signal: AbortSignal): Promise<unknown>;
  onError?(error: unknown): void;
  clock?: ReceiptClock;
}) {
  const clock = options.clock ?? receiptClock;
  const pending = new Map<string, DeliveryProof>();
  const acknowledged = new Set<string>();
  let active = false;
  let id: string | null = null;
  let generation = 0;
  let request: AbortController | null = null;
  let timer: Timer | undefined;
  let firstPendingAt: number | null = null;
  let lastStartedAt = -Infinity;
  let retryAt = 0;
  let attempts = 0;
  let exhausted = false;
  let workRevision = 0;
  const clearTimer = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    clearTimer();
    if (!active || !id || request || !pending.size || exhausted) return;
    const at = Math.max((firstPendingAt ?? clock.now()) + 350, lastStartedAt + 1_000, retryAt);
    timer = clock.setTimeout(() => { timer = undefined; if (clock.now() < at) schedule(); else void run(); }, Math.min(2_147_483_647, Math.max(0, at - clock.now())));
  };
  async function run() {
    if (!active || !id || request || !pending.size || exhausted) return;
    const owner = generation, conversationId = id, revision = workRevision;
    const abort = new AbortController(); request = abort; lastStartedAt = clock.now();
    const entries = [...pending].slice(0, 8);
    const proofs = entries.map(([, proof]) => proof);
    const current = () => active && generation === owner && id === conversationId && request === abort && !abort.signal.aborted;
    try {
      await options.acknowledge(conversationId, proofs, abort.signal);
      if (!current()) return;
      for (const [key] of entries) { pending.delete(key); acknowledged.add(key); }
      while (acknowledged.size > 64) acknowledged.delete(acknowledged.values().next().value!);
      attempts = 0; retryAt = 0;
      firstPendingAt = pending.size ? clock.now() - 350 : null;
    } catch (error) {
      if (!current() || isAbort(error)) return;
      options.onError?.(error);
      if (error instanceof MessagingClientError && [400, 401, 403, 404].includes(error.status)) { pending.clear(); exhausted = true; }
      else {
        if (error instanceof MessagingClientError && error.status === 429) retryAt = Math.max(retryAt, clock.now() + error.retryAfterMs);
        if (++attempts <= 3) retryAt = Math.max(retryAt, clock.now() + 1_000 * 2 ** (attempts - 1));
        else if (workRevision > revision) { attempts = 0; exhausted = false; }
        else exhausted = true;
      }
    } finally { if (request === abort) { request = null; schedule(); } }
  }
  const reset = () => { generation++; request?.abort(); request = null; clearTimer(); pending.clear(); acknowledged.clear(); attempts = 0; retryAt = 0; exhausted = false; lastStartedAt = -Infinity; firstPendingAt = null; workRevision++; };
  return {
    start() { active = true; schedule(); },
    select(next: string | null) { if (id === next) return; reset(); id = next; },
    applied(proofs: readonly DeliveryProof[]) {
      if (!active || !id) return;
      let changed = false;
      for (const proof of proofs) {
        if (typeof proof.proof !== "string" || proof.proof.length < 1 || proof.proof.length > 8_192 || !/^[1-9]\d{0,18}$/.test(proof.fromSequence) || !/^[1-9]\d{0,18}$/.test(proof.toSequence) || BigInt(proof.toSequence) > BigInt("9223372036854775807") || BigInt(proof.fromSequence) > BigInt(proof.toSequence)) continue;
        const key = JSON.stringify([proof.proof, proof.fromSequence, proof.toSequence]);
        if (!pending.has(key) && !acknowledged.has(key)) { pending.set(key, { ...proof }); changed = true; }
      }
      while (pending.size > 32) pending.delete(pending.keys().next().value!);
      if (!changed) return;
      workRevision++; firstPendingAt ??= clock.now();
      if (exhausted) { exhausted = false; attempts = 0; }
      schedule();
    },
    retry() { if (!active || !pending.size) return; exhausted = false; attempts = 0; workRevision++; schedule(); },
    invalidate() { reset(); },
    stop() { active = false; reset(); id = null; },
  };
}
