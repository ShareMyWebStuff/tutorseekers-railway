import assert from "node:assert/strict";
import type { BrowserContext, CDPSession, JSHandle, Page, Worker } from "playwright-core";
import { until } from "./messaging-browser-fixture.js";
import { cleanupBrowserFixture } from "./browser-test-cleanup.js";

export type BrowserNotificationSnapshot = Readonly<{ title: string; body: string; tag: string; icon: string; badge: string; data: unknown }>;
const deniedPermissionControls = new WeakMap<BrowserContext, { page: Page; session: CDPSession }>();

/** Native CDP push injection exercises the production service worker. It is
 * simulated delivery, not evidence of vendor enrolment or external Web Push. */
export async function observePushWorker(page: Page, origin: string) {
  const context = page.context();
  const session = await context.newCDPSession(page);
  const registrations = new Map<string, string>();
  let pushInjections = 0; let clickInjections = 0; let windowBridges = 0; let errors = 0; let closed = false;
  const registered = (event: { registrations: readonly { registrationId: string; scopeURL: string; isDeleted: boolean }[] }) => {
    for (const item of event.registrations) {
      if (item.isDeleted) registrations.delete(item.registrationId);
      else if (item.scopeURL === `${origin}/`) registrations.set(item.registrationId, item.scopeURL);
    }
  };
  const failed = () => { errors++; };
  session.on("ServiceWorker.workerRegistrationUpdated", registered);
  session.on("ServiceWorker.workerErrorReported", failed);
  await session.send("ServiceWorker.enable");
  const actualWorker = async (): Promise<Worker> => {
    let found: Worker | undefined;
    await until(() => { found = context.serviceWorkers().find((worker) => worker.url() === `${origin}/sw.js`); return !!found; }, "The actual production service worker did not become observable.");
    assert(found); return found;
  };
  return {
    async registration() {
      const state = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration("/");
        return registration ? { scope: registration.scope, scriptURL: registration.active?.scriptURL ?? null, state: registration.active?.state ?? null } : null;
      });
      assert(state?.scope === `${origin}/` && state.scriptURL === `${origin}/sw.js` && state.state === "activated", "The browser did not activate the same-origin root-scope production service worker.");
      return { rootScope: true, sameOrigin: true, activated: true };
    },
    async ownershipCheckpoint() {
      const result: unknown = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration("/");
        if (!registration?.active) throw new Error("The ownership checkpoint requires the actual active worker.");
        const channel = new MessageChannel();
        try {
          return await new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("The actual worker ownership checkpoint did not finish.")), 3_000);
            channel.port1.onmessage = (event: MessageEvent<unknown>) => { clearTimeout(timer); resolve(event.data); };
            registration.active!.postMessage({ version: 1, operation: "read" }, [channel.port2]);
          });
        } finally { channel.port1.close(); channel.port2.close(); }
      });
      assert(result && typeof result === "object" && "version" in result && result.version === 1 && "ok" in result && result.ok === true && "owner" in result && result.owner && typeof result.owner === "object" && "generation" in result.owner && "ownerToken" in result.owner, "The production service worker did not complete its ordered ownership checkpoint.");
      return { active: result.owner.ownerToken !== null && result.owner.generation !== null };
    },
    async inject(data: unknown) {
      await until(() => registrations.size === 1, "The actual root-scope service-worker registration was not available for native push injection.");
      const registrationId = registrations.keys().next().value; assert(registrationId);
      await session.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: JSON.stringify(data) });
      pushInjections++;
    },
    async notifications(): Promise<readonly BrowserNotificationSnapshot[]> {
      const worker = await actualWorker();
      return worker.evaluate(async () => {
        const scope = globalThis as unknown as { registration: ServiceWorkerRegistration };
        return (await scope.registration.getNotifications()).map((item) => ({ title: item.title, body: item.body, tag: item.tag, icon: item.icon, badge: item.badge, data: item.data as unknown }));
      });
    },
    async observeNotificationOutcome(expectedGeneration: string) {
      const worker = await actualWorker();
      const handle = await worker.evaluateHandle(({ expectedOrigin, generation }) => {
        const scope = globalThis as unknown as { registration: ServiceWorkerRegistration; location: { href: string }; indexedDB: IDBFactory; Notification: typeof Notification; addEventListener(type: string, listener: EventListenerObject): void; removeEventListener(type: string, listener: EventListenerObject): void };
        const events = { count: 0, handleEvent() { this.count++; } };
        scope.addEventListener("push", events);
        const descriptor = Object.getOwnPropertyDescriptor(scope.registration, "showNotification");
        const original = scope.registration.showNotification;
        const calls = { attempted: 0, resolved: 0, errorCategory: null as string | null };
        Object.defineProperty(scope.registration, "showNotification", { configurable: true, async value(title: string, options?: NotificationOptions) {
          calls.attempted++;
          try { await original.call(scope.registration, title, options); calls.resolved++; }
          catch (error) { calls.errorCategory = error instanceof Error ? error.name : "Error"; throw error; }
        } });
        return {
          async snapshot(notificationId: string | null) {
            const stored = await new Promise<unknown>((resolve, reject) => {
              const opening = scope.indexedDB.open("tutorseekers-push", 1);
              opening.onerror = () => reject(new Error("Diagnostic ownership open failed"));
              opening.onsuccess = () => {
                const database = opening.result;
                if (!database.objectStoreNames.contains("ownership")) { database.close(); reject(new Error("Diagnostic ownership store absent")); return; }
                const transaction = database.transaction("ownership", "readonly");
                const read = transaction.objectStore("ownership").get("current"); let value: unknown;
                read.onsuccess = () => { value = read.result; };
                transaction.oncomplete = () => { database.close(); resolve(value); };
                transaction.onerror = transaction.onabort = () => { database.close(); reject(new Error("Diagnostic ownership read failed")); };
              };
            });
            const owner = stored && typeof stored === "object" ? stored as { ownerToken?: unknown; generation?: unknown; seen?: unknown } : null;
            return { nativePermission: scope.Notification.permission, nativePushReceived: events.count, showNotificationCalls: calls.attempted, showNotificationResolved: calls.resolved, showNotificationErrorCategory: calls.errorCategory,
              sameOriginRootScope: scope.registration.scope === `${expectedOrigin}/`, exactWorkerScript: scope.location.href === `${expectedOrigin}/sw.js`,
              ownerActive: typeof owner?.ownerToken === "string" && typeof owner.generation === "string", generationMatches: owner?.generation === generation,
              notificationAlreadySeen: notificationId !== null && Array.isArray(owner?.seen) && owner.seen.includes(notificationId), notificationCount: (await scope.registration.getNotifications()).length };
          },
          restore() { scope.removeEventListener("push", events); if (descriptor) Object.defineProperty(scope.registration, "showNotification", descriptor); else Reflect.deleteProperty(scope.registration, "showNotification"); },
        };
      }, { expectedOrigin: origin, generation: expectedGeneration });
      return {
        snapshot: (notificationId: string | null = null) => handle.evaluate((probe, id) => probe.snapshot(id), notificationId),
        close: () => cleanupBrowserFixture([{ name: "native notification observation wrapper", run: () => handle.evaluate((probe) => probe.restore()) }, { name: "native notification observation handle", run: () => handle.dispose() }]),
      };
    },
    async closeNotifications() {
      const worker = await actualWorker();
      await worker.evaluate(async () => { const scope = globalThis as unknown as { registration: ServiceWorkerRegistration }; for (const item of await scope.registration.getNotifications()) item.close(); });
    },
    async captureNotification() {
      const worker = await actualWorker();
      return worker.evaluateHandle(async () => {
        const scope = globalThis as unknown as { registration: ServiceWorkerRegistration };
        const notifications = await scope.registration.getNotifications();
        if (notifications.length !== 1) throw new Error("The retained click fixture requires one actual native notification.");
        return notifications[0];
      });
    },
    async simulateNotificationClick(retained?: JSHandle<Notification>) {
      const worker = await actualWorker();
      // This is explicitly a synthetic click adapter. It dispatches to the
      // unchanged production handler using a REAL native Notification object;
      // Native navigation/focus and the original openWindow call are always
      // attempted. Only the proved synthetic-activation failure below permits
      // the explicitly reported test window bridge.
      const outcome = await worker.evaluate(async ({ retainedNotification, expectedOrigin }) => {
        const scope = globalThis as unknown as {
          registration: ServiceWorkerRegistration;
          clients: { matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly { url: string }[]>; openWindow(destination: string): Promise<unknown> };
          NotificationEvent: new (type: string, options: { notification: Notification }) => Event;
          dispatchEvent(event: Event): boolean;
        };
        const notifications = retainedNotification ? [retainedNotification] : await scope.registration.getNotifications();
        if (notifications.length !== 1) throw new Error("The simulated click requires one actual native notification.");
        const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
        const outcome = { isTrusted: false, suitableOriginWindows: windows.filter((client) => { try { return new URL(client.url).origin === expectedOrigin; } catch { return false; } }).length,
          nativeOpenAttempts: 0, fixedMessagesDestination: false, nativeOpened: false, nativeErrorCategory: null as string | null };
        const descriptor = Object.getOwnPropertyDescriptor(scope.clients, "openWindow");
        const nativeOpen = scope.clients.openWindow;
        Object.defineProperty(scope.clients, "openWindow", { configurable: true, async value(destination: string) {
          outcome.nativeOpenAttempts++; outcome.fixedMessagesDestination = destination === `${expectedOrigin}/messages`;
          if (!outcome.fixedMessagesDestination) throw new Error("The production notification handler attempted an unsafe destination.");
          try { const opened = await Reflect.apply(nativeOpen, scope.clients, [destination]); outcome.nativeOpened = !!opened; return opened; }
          catch (error) { outcome.nativeErrorCategory = error && typeof error === "object" && "name" in error && typeof error.name === "string" && ["InvalidAccessError", "SecurityError", "TypeError", "Error"].includes(error.name) ? error.name : "Error"; throw error; }
        } });
        const event = new scope.NotificationEvent("notificationclick", { notification: notifications[0] });
        outcome.isTrusted = event.isTrusted;
        const work: Promise<unknown>[] = [];
        Object.defineProperty(event, "waitUntil", { value(operation: Promise<unknown>) { work.push(Promise.resolve(operation)); } });
        try { scope.dispatchEvent(event); await Promise.all(work); return outcome; }
        finally { if (descriptor) Object.defineProperty(scope.clients, "openWindow", descriptor); else Reflect.deleteProperty(scope.clients, "openWindow"); }
      }, { retainedNotification: retained, expectedOrigin: origin });
      clickInjections++;
      let windowBridgeUsed = false;
      if (outcome.isTrusted === false && outcome.suitableOriginWindows === 0 && outcome.nativeOpenAttempts === 1 && outcome.fixedMessagesDestination && outcome.nativeErrorCategory === "InvalidAccessError" && !outcome.nativeOpened) {
        // The passive native probe established this synthetic-event activation
        // limitation. The real handler called the original native method first.
        // Only window creation is bridged; the destination, actual application,
        // cookies, current authentication and reading rules remain unchanged.
        const destination = `${origin}/messages`; const url = new URL(destination);
        assert(url.origin === origin && url.pathname === "/messages" && !url.search && !url.hash && !url.username && !url.password);
        const opened = await context.newPage(); await opened.goto(destination, { waitUntil: "domcontentloaded" });
        windowBridges++; windowBridgeUsed = true;
      }
      return { ...outcome, windowBridgeUsed, operatingSystemClickVerified: false };
    },
    worker: actualWorker,
    diagnostics: () => ({ nativeRegistration: registrations.size, simulatedPushInjections: pushInjections, simulatedNotificationClicks: clickInjections, simulatedNewWindowBridges: windowBridges, workerErrors: errors, externalProviderDelivery: false }),
    async close() { if (closed) return; closed = true; session.off("ServiceWorker.workerRegistrationUpdated", registered); session.off("ServiceWorker.workerErrorReported", failed); if (!page.isClosed()) await session.detach(); },
  };
}

/** Public browser permission control; the native Notification API remains
 * intact. A grant here is automated permission setup, not a human OS prompt. */
export async function setNativeNotificationPermission(page: Page, origin: string, setting: "granted" | "denied" | "prompt") {
  const context = page.context();
  if (setting === "granted") { await context.grantPermissions(["notifications"], { origin }); return; }
  if (setting === "prompt") { await context.clearPermissions(); return; }
  let control = deniedPermissionControls.get(context);
  if (!control) { control = { page, session: await context.newCDPSession(page) }; deniedPermissionControls.set(context, control); }
  const { targetInfo } = await control.session.send("Target.getTargetInfo");
  assert(targetInfo.browserContextId, "The permission fixture requires an isolated real browser context.");
  await control.session.send("Browser.setPermission", { permission: { name: "notifications" }, setting, origin, browserContextId: targetInfo.browserContextId });
}

export async function disposeNativeNotificationPermission(context: BrowserContext) {
  const control = deniedPermissionControls.get(context); if (!control) return;
  deniedPermissionControls.delete(context); if (!control.page.isClosed()) await control.session.detach();
}
