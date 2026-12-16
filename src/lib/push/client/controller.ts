import type { BrowserPushStatus } from "../../../../shared/browser-push";
import { isAbort, MessagingClientError } from "../../messaging/client/errors";
import type { PushClient } from "./api";
import type { PushBrowser, PushCapability, PushInspection, PushOwner } from "./browser";

export type PushState = Readonly<{ status: BrowserPushStatus | null; capability: PushCapability; device: "unknown" | "unregistered" | "registered"; operation: "load" | "save" | "register" | "remove" | null; error: string | null; message: string | null; suspended: boolean }>;
const initial: PushState = Object.freeze<PushState>({ status: null, capability: { supported: false, permission: "unsupported", installationRequired: false }, device: "unknown", operation: null, error: null, message: null, suspended: true });

/** One authenticated document owner. Only opaque metadata reaches the worker. */
export function createPushController(options: { api: PushClient; browser: PushBrowser; onAuthenticationLost?(): void; now?(): number }) {
  const now = options.now ?? (() => performance.now());
  const listeners = new Set<() => void>();
  let state = initial, active = false, generation = 0, suspended = true, lastCheckedAt = -Infinity;
  let request: AbortController | null = null;
  let inspection: PushInspection = { owner: null, subscription: null, applicationServerKey: null };
  let pendingGeneration: string | null = null;
  let validatedSubscription: string | null = null;
  let dirty = false;
  let cleanup: Promise<void> | null = null;
  const publish = (update: Partial<PushState>) => { state = Object.freeze({ ...state, ...update }); for (const listener of listeners) listener(); };
  const hint = (owner: PushOwner | null) => owner?.lastGeneration ? { deviceId: owner.deviceId, generation: owner.lastGeneration } : undefined;
  const clearLocal = async (known: PushInspection, pending: string | null, discover: boolean) => {
    const captured = known.owner || !discover ? known : await options.browser.inspect();
    const owner = captured.owner;
    if (!owner) return;
    const [local, remote] = await Promise.allSettled([
      options.browser.clear(owner, [...new Set([owner.generation, pending].filter((item): item is string => item !== null))]).then(async (result) => { if (result.applied) await options.browser.unsubscribe(captured.subscription); return result; }),
      owner.lastGeneration ? options.api.remove({ deviceId: owner.deviceId, generation: owner.lastGeneration }) : Promise.resolve(null),
    ]);
    if (local.status === "fulfilled" && local.value.applied && remote.status === "fulfilled" && remote.value?.generation) await options.browser.tombstone(local.value.owner, remote.value.generation);
  };
  const suspend = (): Promise<void> => {
    if (cleanup) return cleanup;
    suspended = true; generation++; request?.abort(); request = null; dirty = false;
    const captured = inspection, pending = pendingGeneration, discover = active;
    inspection = { owner: null, subscription: null, applicationServerKey: null }; pendingGeneration = null; validatedSubscription = null;
    publish({ ...initial, capability: options.browser.capability(), suspended: true });
    cleanup = clearLocal(captured, pending, discover).catch(() => undefined).finally(() => { cleanup = null; });
    return cleanup;
  };
  const execute = async (operation: NonNullable<PushState["operation"]>, work: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (!active || suspended || request) return;
    const owner = generation, abort = new AbortController(); request = abort;
    const current = () => active && !suspended && generation === owner && request === abort && !abort.signal.aborted;
    publish({ operation, error: null, message: null, capability: options.browser.capability() });
    try { await work(abort.signal, current); }
    catch (error) {
      if (!current() || isAbort(error)) return;
      if (error instanceof MessagingClientError && error.status === 401) { await suspend(); options.onAuthenticationLost?.(); return; }
      if (error instanceof MessagingClientError && [403, 404, 409].includes(error.status)) {
        publish({ device: "unknown", error: "Your notification setting changed. Refresh it before trying again." });
      } else publish({ error: error instanceof MessagingClientError && error.status === 429 ? "Please wait before trying notifications again." : operation === "register" ? "We couldn’t enable notifications. Please try again." : "We couldn’t update your notification setting. Please try again." });
    } finally {
      if (request === abort) { request = null; publish({ operation: null }); if (dirty) { dirty = false; queueMicrotask(() => void refresh(true)); } }
    }
  };
  const install = async (next: BrowserPushStatus, current: () => boolean) => {
    if (!current() || !inspection.owner || !next.currentDevice || !next.ownerToken) return false;
    pendingGeneration = next.currentDevice.generation;
    const result = await options.browser.install(inspection.owner, next.ownerToken, pendingGeneration);
    if (!current()) return false;
    inspection = { ...inspection, owner: result.owner }; pendingGeneration = null;
    return result.applied;
  };
  const load = async (signal: AbortSignal, current: () => boolean) => {
    const actual = await options.browser.inspect(); if (!current()) return;
    inspection = actual;
    let next = await options.api.status(hint(actual.owner), signal); if (!current()) return;
    const capability = options.browser.capability();
    if (capability.supported && next.configured && !inspection.owner) { const owner = await options.browser.prepare(); if (!current()) return; inspection = { ...inspection, owner }; }
    if (!current()) return;
    const sameOwner = !!inspection.owner?.ownerToken && inspection.owner.ownerToken === next.ownerToken;
    const usable = capability.supported && capability.permission === "granted" && next.configured && next.eligible && next.browserNotificationsEnabled && !!inspection.subscription && inspection.applicationServerKey === next.vapidPublicKey;
    const nativeFingerprint = inspection.subscription ? JSON.stringify(inspection.subscription) : null;
    if (usable && sameOwner && inspection.owner && (inspection.owner.renewal || validatedSubscription !== nativeFingerprint)) {
      const saved = await options.api.register({ deviceId: inspection.owner.deviceId, expectedGeneration: next.registrationGeneration ?? inspection.owner.lastGeneration, version: next.version, subscription: inspection.subscription! }, signal);
      if (!current()) return;
      const applied = await install(saved, current);
      if (current()) { validatedSubscription = applied ? nativeFingerprint : null; publish({ status: saved, capability, device: applied ? "registered" : "unregistered", suspended: false }); }
    } else if (usable && sameOwner && next.currentDevice) {
      if (inspection.owner?.generation === next.currentDevice.generation && sameOwner || await install(next, current)) { if (current()) publish({ status: next, capability, device: "registered", suspended: false }); }
      else if (current()) publish({ status: next, capability, device: "unregistered", suspended: false });
    } else {
      if (inspection.owner?.generation && (!sameOwner || !usable || !next.currentDevice)) {
        const captured = inspection;
        const result = await options.browser.clear(inspection.owner); if (!current()) return;
        inspection = { ...inspection, owner: result.owner };
        if (result.applied && (!sameOwner || capability.permission !== "granted" || !next.browserNotificationsEnabled)) await options.browser.unsubscribe(captured.subscription);
        if (!current()) return;
        if (sameOwner && next.currentDevice && !usable) {
          const removed = await options.api.remove({ deviceId: result.owner.deviceId, generation: next.currentDevice.generation }, signal); if (!current()) return;
          if (removed.generation) { const tombstone = await options.browser.tombstone(result.owner, removed.generation); if (!current()) return; inspection = { ...inspection, owner: tombstone.owner }; }
          next = await options.api.status(hint(inspection.owner), signal); if (!current()) return;
        }
      }
      if (inspection.owner && !inspection.owner.generation && next.registrationGeneration && inspection.owner.lastGeneration !== next.registrationGeneration) { const tombstone = await options.browser.tombstone(inspection.owner, next.registrationGeneration); if (!current()) return; inspection = { ...inspection, owner: tombstone.owner }; }
      publish({ status: next, capability, device: "unregistered", suspended: false });
    }
    lastCheckedAt = now();
  };
  async function refresh(force = false) {
    const capability = options.browser.capability();
    if (capability.permission !== state.capability.permission || capability.supported !== state.capability.supported) { publish({ capability }); force = true; }
    if (!active || suspended || !force && now() - lastCheckedAt < 60_000) return;
    if (request) { if (force) dirty = true; return; }
    await execute("load", load);
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    start() { active = true; suspended = false; publish({ suspended: false, capability: options.browser.capability() }); void refresh(true); },
    async resume() { if (!suspended) return; await cleanup; if (!active) return; suspended = false; generation++; publish({ suspended: false }); await refresh(true); },
    suspend,
    dispose() { active = false; generation++; request?.abort(); request = null; dirty = false; inspection = { owner: inspection.owner, subscription: null, applicationServerKey: null }; pendingGeneration = null; validatedSubscription = null; publish(initial); },
    refresh,
    async setAccountEnabled(browserNotificationsEnabled: boolean) {
      const previous = state.status; if (!previous) return;
      await execute("save", async (signal, current) => {
        const saved = await options.api.preference({ browserNotificationsEnabled, version: previous.version }, signal, hint(inspection.owner)); if (!current()) return;
        if (!saved.browserNotificationsEnabled && inspection.owner) { const captured = inspection; const result = await options.browser.clear(inspection.owner); if (!current()) return; inspection = { ...inspection, owner: result.owner }; if (result.applied) await options.browser.unsubscribe(captured.subscription); if (current() && saved.registrationGeneration) { const tombstone = await options.browser.tombstone(result.owner, saved.registrationGeneration); if (current()) inspection = { ...inspection, owner: tombstone.owner }; } }
        if (current()) publish({ status: saved, device: saved.browserNotificationsEnabled ? state.device : "unregistered", message: "Notification setting saved." });
      });
    },
    enableDevice() {
      if (!active || suspended || request || !state.status?.configured || !state.status.eligible || !state.status.browserNotificationsEnabled || !options.browser.capability().supported) return Promise.resolve();
      // This call occurs before any await, directly within the explicit button gesture.
      let permission: Promise<NotificationPermission>;
      try { permission = options.browser.capability().permission === "default" ? options.browser.requestPermission() : Promise.resolve(options.browser.capability().permission as NotificationPermission); }
      catch { publish({ error: "We couldn’t enable notifications. Please try again." }); return Promise.resolve(); }
      return execute("register", async (signal, current) => {
        const allowed = await permission; if (!current()) return;
        const capability = options.browser.capability(); publish({ capability });
        if (allowed !== "granted") { publish({ device: "unregistered" }); return; }
        const actual = await options.browser.inspect(); if (!current()) return;
        inspection = actual;
        if (!inspection.owner) { const owner = await options.browser.prepare(); if (!current()) return; inspection = { ...inspection, owner }; }
        const fresh = await options.api.status(hint(inspection.owner), signal); if (!current()) return;
        if (!fresh.configured || !fresh.eligible || !fresh.browserNotificationsEnabled || !fresh.vapidPublicKey || !inspection.owner) throw new MessagingClientError(403);
        const owner = inspection.owner;
        if (inspection.subscription && inspection.applicationServerKey !== fresh.vapidPublicKey) { await options.browser.unsubscribe(inspection.subscription); if (!current()) return; inspection = { ...inspection, subscription: null, applicationServerKey: null }; }
        const subscription = inspection.subscription ?? await options.browser.subscribe(fresh.vapidPublicKey); if (!current()) return;
        inspection = { ...inspection, subscription, applicationServerKey: fresh.vapidPublicKey };
        const saved = await options.api.register({ deviceId: owner.deviceId, expectedGeneration: owner.lastGeneration, version: fresh.version, subscription }, signal); if (!current()) return;
        if (!await install(saved, current)) { if (current()) throw new MessagingClientError(409); return; }
        if (current()) { validatedSubscription = JSON.stringify(subscription); publish({ status: saved, capability: options.browser.capability(), device: "registered", message: "Notifications are enabled on this device." }); }
      });
    },
    async disableDevice() {
      const owner = inspection.owner; if (!owner?.lastGeneration) return;
      await execute("remove", async (signal, current) => {
        const captured = inspection;
        const cleared = await options.browser.clear(owner); if (!current()) return;
        inspection = { ...inspection, owner: cleared.owner };
        if (cleared.applied) await options.browser.unsubscribe(captured.subscription);
        if (!current()) return;
        const removed = await options.api.remove({ deviceId: owner.deviceId, generation: owner.lastGeneration! }, signal); if (!current()) return;
        if (removed.generation) { const tombstone = await options.browser.tombstone(cleared.owner, removed.generation); if (!current()) return; inspection = { ...inspection, owner: tombstone.owner }; }
        const saved = await options.api.status(hint(inspection.owner), signal); if (current()) publish({ status: saved, device: "unregistered", message: "Notifications are disabled on this device." });
      });
    },
    async disableAll() {
      const previous = state.status; if (!previous) return;
      await execute("remove", async (signal, current) => {
        const saved = await options.api.disableAll(previous.version, signal, hint(inspection.owner)); if (!current()) return;
        if (inspection.owner) { const captured = inspection; const cleared = await options.browser.clear(inspection.owner); if (!current()) return; inspection = { ...inspection, owner: cleared.owner }; if (cleared.applied) await options.browser.unsubscribe(captured.subscription); if (current() && saved.registrationGeneration) { const tombstone = await options.browser.tombstone(cleared.owner, saved.registrationGeneration); if (current()) inspection = { ...inspection, owner: tombstone.owner }; } }
        if (current()) publish({ status: saved, device: "unregistered", message: "Browser notifications are disabled on all devices." });
      });
    },
  };
}
export type PushController = ReturnType<typeof createPushController>;
