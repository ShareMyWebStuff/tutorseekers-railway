import type { MessagingClient } from "./api";
import type { createMessageDraftState, DraftVerificationResult } from "./draft-state";

type Drafts = ReturnType<typeof createMessageDraftState>["api"];
type Owner = { api: Pick<MessagingClient, "draftAccess">; drafts?: Drafts };
type Options = {
  owner(): Owner;
  beforePending?(ids: readonly string[]): void;
  completed?(result: DraftVerificationResult, items: Awaited<ReturnType<MessagingClient["draftAccess"]>>["items"]): void;
};

// This is work owned by the existing realtime coordinator, not another timer
// or transport. Only retained identifiers enter its bounded permission batch.
export function createDraftAccessRevalidation(options: Options) {
  const pending = new Set<string>();
  let active = false;
  let generation = 0;
  return {
    start() { active = true; },
    stop() { active = false; generation++; pending.clear(); },
    invalidate(ids?: readonly string[]) {
      const drafts = options.owner().drafts;
      if (!active || !drafts) return false;
      const retained = new Set(drafts.ids());
      for (const id of pending) if (!retained.has(id)) pending.delete(id);
      const affected = [...new Set(ids ?? retained)].filter((id) => retained.has(id));
      if (!affected.length) return false;
      options.beforePending?.(affected.filter((id) => !drafts.isPending(id)));
      drafts.beginVerification(affected);
      for (const id of affected) pending.add(id);
      return true;
    },
    async check(signal: AbortSignal) {
      const owner = options.owner(); const drafts = owner.drafts;
      if (!active || signal.aborted || !drafts) return;
      const expected = generation;
      const retained = new Set(drafts.ids());
      const ids = [...pending].filter((id) => retained.has(id)).slice(0, 20);
      for (const id of [...pending]) if (!retained.has(id) || ids.includes(id)) pending.delete(id);
      if (!ids.length) return;
      const token = drafts.beginVerification(ids);
      const current = () => active && generation === expected && !signal.aborted && options.owner().api === owner.api && options.owner().drafts === drafts;
      try {
        const response = await owner.api.draftAccess(token.ids, signal);
        if (!current()) return;
        const result = drafts.completeVerification(token, response.items);
        options.completed?.(result, response.items);
      } catch (error) {
        if (current()) for (const id of ids) if (drafts.ids().includes(id) && drafts.isPending(id)) pending.add(id);
        throw error;
      }
    },
  };
}
