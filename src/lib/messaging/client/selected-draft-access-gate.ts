type Pending = Readonly<{ owner: object; id: string; revision: number }>;

export function createSelectedDraftAccessGate() {
  let pending: Pending | null = null;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    isPending(owner: object, id: string | null) { return id !== null && pending?.owner === owner && pending.id === id; },
    mark(owner: object, id: string, revision: number) {
      if (pending?.owner === owner && pending.id === id && pending.revision >= revision) return;
      pending = { owner, id, revision }; notify();
    },
    release(owner: object, id: string, revision: number) {
      if (pending?.owner !== owner || pending.id !== id || pending.revision !== revision) return;
      pending = null; notify();
    },
    reset() { if (pending) { pending = null; notify(); } },
  };
}
