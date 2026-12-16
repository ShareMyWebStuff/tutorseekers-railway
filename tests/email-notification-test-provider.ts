import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { EmailProvider, EmailRequest, EmailResult } from "../shared/server/email-provider.js";

type Hold = { beforeAuthorization: boolean; entered(): void; release(): void; gate: Promise<void> };

/** Programmatic test dependency only. No SDK, network, credentials or logging. */
export function createControlledEmailProvider() {
  const attempts: EmailRequest[] = [];
  const accepted = new Map<string, { fingerprint: string; providerMessageId: string }>();
  const responses: EmailResult[] = [];
  const holds: Hold[] = [];
  const activeHolds = new Set<Hold>();
  let active = 0, maximumActive = 0, calls = 0, cancelled = 0, idempotentReplays = 0;
  const provider: EmailProvider = {
    async send(request, signal, beforeSend) {
      calls++;
      const hold = holds.shift();
      const held = async () => {
        if (!hold) return;
        activeHolds.add(hold); hold.entered();
        let abort!: () => void;
        const aborted = new Promise<void>((resolveAbort) => { abort = resolveAbort; signal.addEventListener("abort", abort, { once: true }); });
        try { if (!signal.aborted) await Promise.race([hold.gate, aborted]); }
        finally { signal.removeEventListener("abort", abort); activeHolds.delete(hold); }
      };
      if (hold?.beforeAuthorization) await held();
      if (signal.aborted || !await beforeSend()) { cancelled++; return signal.aborted ? { kind: "retry", category: "temporary" } : { kind: "cancelled" }; }
      active++; maximumActive = Math.max(maximumActive, active); attempts.push({ ...request });
      try {
        if (hold && !hold.beforeAuthorization) await held();
        if (signal.aborted) return { kind: "retry", category: "temporary" };
        const fingerprint = JSON.stringify({ ...request, idempotencyKey: undefined });
        const known = accepted.get(request.idempotencyKey);
        if (known) {
          assert(fingerprint === known.fingerprint, "A retry changed the request bound to its provider idempotency key.");
          idempotentReplays++; return { kind: "accepted", providerMessageId: known.providerMessageId };
        }
        const outcome = responses.shift() ?? { kind: "accepted", providerMessageId: randomUUID() };
        if (outcome.kind === "accepted") accepted.set(request.idempotencyKey, { fingerprint, providerMessageId: outcome.providerMessageId });
        return outcome;
      } finally { active--; }
    },
  };
  return {
    provider,
    respond(...values: EmailResult[]) { responses.push(...values); },
    holdNext(options: { beforeAuthorization?: boolean } = {}) {
      let release!: () => void, entered!: () => void, hasEntered = false;
      const gate = new Promise<void>((resolveRelease) => { release = resolveRelease; });
      const reached = new Promise<void>((resolveEntered) => { entered = () => { hasEntered = true; resolveEntered(); }; });
      const hold = { beforeAuthorization: options.beforeAuthorization ?? false, entered, release, gate };
      holds.push(hold); return { reached, entered: () => hasEntered, release };
    },
    requests: () => attempts.map((request) => ({ ...request })),
    deliveries: () => [...accepted.entries()].map(([idempotencyKey, value]) => ({ idempotencyKey, providerMessageId: value.providerMessageId })),
    diagnostics: () => ({ calls, requests: attempts.length, active, maximumActive, accepted: accepted.size, idempotentReplays, cancelled, externalNetworkRequests: 0, realEmailDelivery: false }),
    close() { for (const hold of [...holds, ...activeHolds]) hold.release(); holds.length = 0; },
  };
}
