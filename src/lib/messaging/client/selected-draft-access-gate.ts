type Pending = Readonly<{ owner: object; id: string; revision: number; masked: boolean }>;
export const selectedAccessProtectionDelayMs = 750;

export function createSelectedDraftAccessGate() {
  let pending: Pending | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const protect = (owner: object, id: string, revision: number) => {
    if (pending?.owner !== owner || pending.id !== id || pending.revision !== revision || pending.masked) return;
    clearTimer(); pending = { ...pending, masked: true }; notify();
  };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    isPending(owner: object, id: string | null) { return id !== null && pending?.owner === owner && pending.id === id; },
    isHistoryMasked(owner: object, id: string | null) { return id !== null && pending?.owner === owner && pending.id === id && pending.masked; },
    protect,
    mark(owner: object, id: string, revision: number) {
      if (pending?.owner === owner && pending.id === id && pending.revision >= revision) return;
      const same = pending?.owner === owner && pending.id === id;
      if (!same) clearTimer();
      pending = { owner, id, revision, masked: same && pending?.masked === true };
      // Repeated invalidations cannot postpone protection indefinitely. Only
      // one selected scope owns this finite grace timer; it never polls.
      if (!pending.masked && timer === undefined) timer = setTimeout(() => {
        timer = undefined;
        if (pending?.owner === owner && pending.id === id) protect(owner, id, pending.revision);
      }, selectedAccessProtectionDelayMs);
      notify();
    },
    release(owner: object, id: string, revision: number) {
      if (pending?.owner !== owner || pending.id !== id || pending.revision !== revision) return;
      clearTimer(); pending = null; notify();
    },
    reset() { clearTimer(); if (pending) { pending = null; notify(); } },
  };
}
