/** Only opaque event IDs cross this account-scoped channel. No room names,
 * message content, preferences, sessions or credentials are broadcast. */
export function createNotificationTabCoordinator(options: { accountId: string; eligible(): boolean; ownership(owned: boolean): void; window?: Window }) {
  const target = options.window ?? (typeof window === "undefined" ? undefined : window);
  let channel: BroadcastChannel | null = null, closed = false, owned = false, requesting = false;
  let release: (() => void) | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  const seen = new Map<string, number>();
  let lastSound = -Infinity;
  const now = () => globalThis.performance.now();
  const locks = target?.navigator.locks;
  const bounded = () => { const current = now(); for (const [id, until] of seen) if (until <= current) seen.delete(id); while (seen.size > 1024) seen.delete(seen.keys().next().value!); };
  const send = (message: object) => { try { channel?.postMessage(message); } catch { /* Web Locks still prevents simultaneous owners. */ } };
  const own = (value: boolean) => { if (owned !== value) { owned = value; options.ownership(value); } };
  const check = () => {
    if (timer !== null) globalThis.clearTimeout(timer);
    timer = null;
    // If either coordination primitive is unavailable, unread navigation stays
    // available while duplicate-prone supplementary alerts are suppressed.
    if (closed || !locks || !channel || !options.eligible()) { release?.(); release = null; own(false); return; }
    if (owned || requesting) return;
    requesting = true;
    void locks.request(`tutorseekers:group-notification-owner:${options.accountId}`, { mode: "exclusive", ifAvailable: true }, async lock => {
      if (!lock || closed || !options.eligible()) return;
      own(true); send({ version: 1, type: "sync" });
      await new Promise<void>(resolve => { release = resolve; if (closed || !options.eligible()) resolve(); });
      release = null; own(false);
    }).catch(() => { own(false); }).finally(() => {
      requesting = false;
      if (!closed && options.eligible() && !owned) timer = globalThis.setTimeout(check, 250);
    });
  };
  const onMessage = (event: MessageEvent<unknown>) => {
    const value = event.data;
    if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 || !("type" in value)) return;
    if (value.type === "sync" && Reflect.ownKeys(value).length === 2) { bounded(); send({ version: 1, type: "seen", ids: [...seen.keys()] }); const remainingMs = Math.max(0, 10000 - (now() - lastSound)); if (remainingMs > 0) send({ version: 1, type: "sound", remainingMs }); }
    else if (value.type === "seen" && Reflect.ownKeys(value).length === 3 && "ids" in value && Array.isArray(value.ids) && value.ids.length <= 1024) {
      for (const id of value.ids) if (typeof id === "string" && id.length <= 100) seen.set(id, now() + 60000);
      bounded();
    }
    else if (value.type === "sound" && Reflect.ownKeys(value).length === 3 && "remainingMs" in value && typeof value.remainingMs === "number" && Number.isFinite(value.remainingMs) && value.remainingMs >= 0 && value.remainingMs <= 10000) {
      // Conservative at receipt: transport delay can extend a quiet period but
      // cannot permit a duplicate sound before the original ten seconds.
      lastSound = Math.max(lastSound, now() - (10000 - value.remainingMs));
    }
  };
  if (target) {
    try { if (typeof BroadcastChannel !== "undefined") { channel = new BroadcastChannel(`tutorseekers:group-notifications:${options.accountId}`); channel.addEventListener("message", onMessage); } } catch { channel = null; }
    target.addEventListener("focus", check); target.addEventListener("blur", check); target.addEventListener("pageshow", check); target.addEventListener("pagehide", check); target.document.addEventListener("visibilitychange", check);
    check();
  }
  return Object.freeze({
    claim(id: string) { bounded(); if (closed || !owned || !options.eligible() || seen.has(id)) return false; seen.set(id, now() + 60000); bounded(); send({ version: 1, type: "seen", ids: [id] }); return true; },
    isOwner: () => owned && !closed && options.eligible(),
    claimSound() { if (closed || !owned || !options.eligible() || now() - lastSound < 10000) return false; lastSound = now(); send({ version: 1, type: "sound", remainingMs: 10000 }); return true; },
    refresh: check,
    close() { if (closed) return; closed = true; if (timer !== null) globalThis.clearTimeout(timer); timer = null; release?.(); release = null; own(false); channel?.removeEventListener("message", onMessage); channel?.close(); channel = null; seen.clear(); target?.removeEventListener("focus", check); target?.removeEventListener("blur", check); target?.removeEventListener("pageshow", check); target?.removeEventListener("pagehide", check); target?.document.removeEventListener("visibilitychange", check); },
    diagnostics: () => ({ owned, requesting, retained: seen.size, timer: timer === null ? 0 : 1, channel: channel === null ? 0 : 1, supported: !!locks && channel !== null, closed }),
  });
}
export type NotificationTabCoordinator = ReturnType<typeof createNotificationTabCoordinator>;
