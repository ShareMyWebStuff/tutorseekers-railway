import { isPresenceChanged, isPresenceRemoved, isPresenceSnapshot, presenceLimits, presenceTiming, type PresenceStatus } from "../../../../shared/realtime/presence-events";

export type PresenceClock = { now(): number; setTimeout(callback: () => void, delay: number): number | ReturnType<typeof setTimeout>; clearTimeout(timer: number | ReturnType<typeof setTimeout>): void };
export const presenceClock: PresenceClock = { now: () => performance.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer) };

export function createPresenceState(clock: PresenceClock = presenceClock) {
  const listeners = new Set<() => void>();
  let requested = new Set<string>();
  let subscriptionId: string | null = null;
  let sequence = BigInt(0);
  const grants = new Map<string, Set<string>>();
  const states = new Map<string, { status: PresenceStatus; expiresAt: number }>();
  let timer: number | ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const notify = () => { revision++; for (const listener of listeners) listener(); };
  const granted = (id: string) => [...grants.values()].some((ids) => ids.has(id));
  const erase = (ids: readonly string[]) => {
    let changed = false;
    for (const id of ids) { changed = states.delete(id) || changed; for (const values of grants.values()) changed = values.delete(id) || changed; }
    return changed;
  };
  const arm = () => {
    if (timer !== undefined) clock.clearTimeout(timer); timer = undefined;
    if (!states.size) return;
    timer = clock.setTimeout(() => { timer = undefined; const expired = [...states].filter(([, value]) => value.expiresAt <= clock.now()).map(([id]) => id); if (erase(expired)) notify(); arm(); }, Math.max(1, Math.min(...[...states.values()].map((value) => value.expiresAt)) - clock.now()));
  };
  const current = (value: { subscriptionId: string; sequence: string }) => subscriptionId !== null && value.subscriptionId === subscriptionId && BigInt(value.sequence) > sequence;
  const update = (id: string, status: PresenceStatus) => { const changed = states.get(id)?.status !== status; states.set(id, { status, expiresAt: clock.now() + presenceTiming.freshnessMs }); return changed; };
  const clear = () => { subscriptionId = null; requested.clear(); sequence = BigInt(0); const changed = grants.size > 0 || states.size > 0; grants.clear(); states.clear(); arm(); if (changed) notify(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => revision,
    status(conversationId: string, participantId: string): PresenceStatus | null {
      const value = states.get(participantId);
      return requested.has(conversationId) && grants.get(conversationId)?.has(participantId) && value && value.expiresAt > clock.now() ? value.status : null;
    },
    replace(id: string, conversationIds: readonly string[]) {
      subscriptionId = id; sequence = BigInt(0); requested = new Set(conversationIds.slice(0, presenceLimits.conversations));
      let changed = false;
      for (const key of grants.keys()) if (!requested.has(key)) { grants.delete(key); changed = true; }
      for (const key of states.keys()) if (!granted(key)) { states.delete(key); changed = true; }
      arm(); if (changed) notify();
    },
    receive(value: unknown) {
      if (isPresenceSnapshot(value) && current(value)) {
        if (value.conversations.some((entry) => !requested.has(entry.conversationId))) return;
        sequence = BigInt(value.sequence);
        const before = JSON.stringify([...grants].map(([id, ids]) => [id, [...ids]]));
        grants.clear(); for (const entry of value.conversations) grants.set(entry.conversationId, new Set(entry.participantIds));
        let changed = before !== JSON.stringify([...grants].map(([id, ids]) => [id, [...ids]]));
        for (const key of states.keys()) if (!granted(key)) { states.delete(key); changed = true; }
        for (const entry of value.participants) changed = update(entry.participantId, entry.status) || changed;
        arm(); if (changed) notify();
        return "snapshot" as const;
      }
      if (isPresenceChanged(value) && current(value)) {
        sequence = BigInt(value.sequence);
        if (granted(value.participantId)) { const changed = update(value.participantId, value.status); arm(); if (changed) notify(); }
      } else if (isPresenceRemoved(value) && current(value)) {
        sequence = BigInt(value.sequence); if (erase(value.participantIds)) notify(); arm();
      }
      return null;
    },
    revoke(conversationId?: string) {
      if (conversationId === undefined) { const changed = grants.size > 0 || states.size > 0; grants.clear(); states.clear(); arm(); if (changed) notify(); return; }
      let changed = grants.delete(conversationId); for (const id of states.keys()) if (!granted(id)) { states.delete(id); changed = true; } arm(); if (changed) notify();
    },
    clear,
    dispose() { clear(); listeners.clear(); },
  };
}
