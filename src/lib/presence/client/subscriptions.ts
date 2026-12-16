import type { PresenceSubscribe } from "../../../../shared/realtime/presence-events";
import { presenceLimits } from "../../../../shared/realtime/presence-events";
import { createPresenceState, presenceClock, type PresenceClock } from "./presence-state";

export function createPresenceSubscriptions(publish: (value: PresenceSubscribe) => boolean, options: { clock?: PresenceClock; uuid?(): string } = {}) {
  const clock = options.clock ?? presenceClock;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const state = createPresenceState(clock);
  let connected = false;
  let ids: readonly string[] = [];
  let timer: number | ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let lastSent = -Infinity;
  let dirtySince: number | null = null;
  let pendingId: string | null = null;
  const cancel = () => { if (timer !== undefined) clock.clearTimeout(timer); timer = undefined; };
  const send = () => {
    cancel(); if (!connected) return;
    dirtySince = null; lastSent = clock.now(); pendingId = uuid(); state.replace(pendingId, ids);
    publish({ version: 1, subscriptionId: pendingId, conversationIds: ids });
    if (!ids.length) { pendingId = null; return; }
    const expected = pendingId;
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (!connected || pendingId !== expected || attempts >= 3) return;
      const delay = 1_000 * 2 ** attempts++;
      timer = clock.setTimeout(send, delay);
    }, 12_000);
  };
  return {
    state,
    setConnected(value: boolean) {
      if (connected === value) return;
      connected = value; cancel(); attempts = 0; pendingId = null; dirtySince = null;
      if (!connected) state.clear(); else if (ids.length) send();
    },
    watch(conversationIds: readonly string[]) {
      const next = [...new Set(conversationIds.map((id) => id.toLowerCase()))].slice(0, presenceLimits.conversations);
      if (JSON.stringify(next) === JSON.stringify(ids)) return;
      ids = next; cancel(); attempts = 0; pendingId = null;
      state.replace(uuid(), ids);
      if (!connected) { state.clear(); return; }
      dirtySince ??= clock.now();
      const at = Math.max(lastSent + 1_000, Math.min(clock.now() + 200, dirtySince + 750));
      timer = clock.setTimeout(send, Math.max(0, at - clock.now()));
    },
    refresh(conversationId?: string) {
      if (!connected || !ids.length || conversationId !== undefined && !ids.includes(conversationId)) return;
      cancel(); attempts = 0; pendingId = null; state.replace(uuid(), ids); dirtySince = null;
      timer = clock.setTimeout(send, Math.max(200, lastSent + 1_000 - clock.now()));
    },
    receive(value: unknown) {
      if (!connected) return;
      if (state.receive(value) === "snapshot") { cancel(); pendingId = null; attempts = 0; }
    },
    revoke: state.revoke,
    dispose() { connected = false; cancel(); ids = []; pendingId = null; dirtySince = null; state.dispose(); },
  };
}
