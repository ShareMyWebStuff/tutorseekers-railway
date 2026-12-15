export type DraftAccessResult = Readonly<{ conversationId: string; canRead: boolean; readAccessGeneration: string | null }>;
export type DraftVerification = Readonly<{ ids: readonly string[] }>;
export type DraftVerificationResult = Readonly<{ verified: readonly string[]; discarded: readonly string[]; denied: readonly string[] }>;
type Draft = { body: string; readAccessGeneration?: string; fingerprint?: string; clientMessageId?: string; revision: number; verification: number; pending: boolean };
type CheckedEntry = Readonly<{ id: string; revision: number; verification: number }>;
const validGeneration = (value: string) => /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");
const expired = () => new DOMException("Draft expired or awaiting permission verification", "AbortError");

export function createMessageDraftState(onChange: () => void = () => undefined) {
  const drafts = new Map<string, Draft>();
  let checks = new WeakMap<DraftVerification, readonly CheckedEntry[]>();
  let revision = 0;
  let active = false;
  const erase = (id: string) => {
    const draft = drafts.get(id);
    if (!draft) return false;
    // Erase the object too, so a previously captured internal reference cannot
    // retain a body, retry fingerprint, key, or restoration state after purge.
    draft.body = ""; delete draft.fingerprint; delete draft.clientMessageId; delete draft.readAccessGeneration;
    draft.pending = false; draft.verification = ++revision;
    drafts.delete(id); return true;
  };
  const bound = () => { while (drafts.size > 20) erase(drafts.keys().next().value!); };
  const make = (body: string, generation: string): Draft => ({ body, readAccessGeneration: generation, revision: ++revision, verification: 0, pending: false });
  const api = {
    get: (id: string, expectedReadAccessGeneration?: string) => { const draft = active ? drafts.get(id) : undefined; return draft && !draft.pending && (expectedReadAccessGeneration === undefined || draft.readAccessGeneration === expectedReadAccessGeneration) ? draft.body : ""; },
    matchesGeneration: (id: string, expectedReadAccessGeneration: string) => active && (!drafts.has(id) || drafts.get(id)!.readAccessGeneration === expectedReadAccessGeneration),
    ids: (): readonly string[] => Object.freeze(active ? [...drafts.keys()] : []),
    isPending: (id: string) => active && !!drafts.get(id)?.pending,
    set(id: string, body: string, readAccessGeneration = "0") {
      if (!active) return;
      if (!validGeneration(readAccessGeneration)) throw new Error("Invalid draft access generation");
      const existing = drafts.get(id);
      if (existing?.pending) return;
      if (existing && existing.readAccessGeneration !== readAccessGeneration) { erase(id); onChange(); return; }
      const draft = existing ?? make(body, readAccessGeneration);
      draft.body = body; drafts.delete(id); drafts.set(id, draft); bound(); onChange();
    },
    clear(id?: string) {
      let changed = false;
      if (id !== undefined) changed = erase(id);
      else { for (const key of [...drafts.keys()]) changed = erase(key) || changed; checks = new WeakMap(); }
      if (active && changed) onChange();
    },
    submission(id: string) {
      if (!active) throw expired();
      let draft = drafts.get(id);
      if (draft?.pending) throw expired();
      const added = !draft;
      if (!draft) { draft = make("", "0"); drafts.set(id, draft); }
      if (draft.fingerprint !== draft.body || !draft.clientMessageId) { draft.fingerprint = draft.body; draft.clientMessageId = crypto.randomUUID(); }
      bound(); if (added) onChange();
      return { body: draft.body, clientMessageId: draft.clientMessageId };
    },
    completeSubmission(id: string, clientMessageId: string, body: string) {
      const draft = active ? drafts.get(id) : undefined;
      if (!draft || draft.body !== body || draft.fingerprint !== body || draft.clientMessageId !== clientMessageId) return false;
      erase(id); onChange(); return true;
    },
    beginVerification(ids?: readonly string[]): DraftVerification {
      const selected = active ? [...new Set(ids ?? drafts.keys())].filter((id) => drafts.has(id)) : [];
      const entries: CheckedEntry[] = [];
      let changed = false;
      for (const id of selected) { const draft = drafts.get(id)!; changed = !draft.pending || changed; draft.pending = true; draft.verification = ++revision; entries.push({ id, revision: draft.revision, verification: draft.verification }); }
      const token = Object.freeze({ ids: Object.freeze(selected) });
      checks.set(token, entries); if (changed) onChange(); return token;
    },
    completeVerification(token: DraftVerification, items: readonly DraftAccessResult[]): DraftVerificationResult {
      const verified: string[] = []; const discarded: string[] = []; const denied: string[] = [];
      const entries = checks.get(token); checks.delete(token);
      if (!active || !entries) return { verified, discarded, denied };
      const results = new Map<string, DraftAccessResult | null>();
      for (const item of items) results.set(item.conversationId, results.has(item.conversationId) ? null : item);
      for (const entry of entries) {
        const draft = drafts.get(entry.id); const result = results.get(entry.id);
        if (!draft || !draft.pending || draft.revision !== entry.revision || draft.verification !== entry.verification || !result) continue;
        if (!result.canRead) { erase(entry.id); discarded.push(entry.id); denied.push(entry.id); }
        else if (result.readAccessGeneration !== null && validGeneration(result.readAccessGeneration)) {
          if (draft.readAccessGeneration !== result.readAccessGeneration) { erase(entry.id); discarded.push(entry.id); }
          else { draft.pending = false; verified.push(entry.id); }
        }
      }
      if (verified.length || discarded.length) onChange();
      return { verified, discarded, denied };
    },
  };
  return { api, activate() { active = true; }, dispose() { active = false; for (const id of [...drafts.keys()]) erase(id); checks = new WeakMap(); } };
}
