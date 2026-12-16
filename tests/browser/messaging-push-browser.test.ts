import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { isBrowserPushRegistrationInput, isBrowserPushStatus, pushDeviceHeader, pushGenerationHeader, type BrowserPushStatus } from "../../shared/browser-push.js";
import { createWebPushTransport } from "../../shared/server/push-transport.js";
import { DEFAULT_PUSH_POLICY, validatePushSigningConfig } from "../../shared/server/push-config.js";
import { createPushProcessor } from "../../shared/server/push-processor.js";
import { createPushOutboxStore, type PushJob, type PushOutboxStore } from "../../shared/server/push-outbox.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import type { LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { createControlledPushProvider } from "../push-test-provider.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { installPushBrowserAdapter, type PushBrowserAdapter } from "./browser-push-adapter.js";
import { authorizedDraft, bounded, choose, displayHistory, fixture, historyList, holdResponses, messagesLink, until } from "./messaging-browser-fixture.js";
import { prepareWorkspaceSnapshot, observeRecoveryRequests } from "./messaging-recovery-observer.js";
import { disposeNativeNotificationPermission, observePushWorker, setNativeNotificationPermission } from "./push-worker-probe.js";

const directory = resolve(__dirname, "../../dist/messaging-push-browser");
const screenshots = resolve(directory, "screenshots");
type WorkerProbe = Awaited<ReturnType<typeof observePushWorker>>;
type Member = { context: BrowserContext; page: Page; adapter: PushBrowserAdapter; probe: WorkerProbe; statistics: { errors: number }; pushStatuses: Record<string, number> };

function status(value: unknown): BrowserPushStatus { assert(isBrowserPushStatus(value), "The real push API returned a nonminimal or unsupported status DTO."); return value; }
async function pushStatus(member: Pick<Member, "context">, origin: string, hint?: { deviceId: string; generation?: string }) {
  const response = await member.context.request.get(`${origin}/api/notifications/push/status`, { headers: hint ? { [pushDeviceHeader]: hint.deviceId, ...(hint.generation ? { [pushGenerationHeader]: hint.generation } : {}) } : {} });
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store")); return status(await response.json());
}
async function account(member: Pick<Member, "page">, origin: string) {
  if (new URL(member.page.url()).pathname !== "/account") await member.page.goto(`${origin}/account`, { waitUntil: "domcontentloaded" });
  await member.page.getByRole("heading", { name: "Notifications", exact: true }).waitFor();
}
const enabledDeviceStatus = (page: Page) => page.getByRole("heading", { name: "This device", exact: true }).locator("..").getByRole("status").filter({ hasText: /^Notifications are enabled on this device\.$/ });
async function withPush(t: TestContext, body: (scope: Awaited<ReturnType<typeof pushFixture>>) => Promise<void>, options: { nativeVisibility?: boolean } = {}) {
  const scope = await pushFixture(t, options);
  await withBrowserCleanup(async () => {
    try { await body(scope); }
    catch (error) {
      const pages = await Promise.all(scope.members.map(async (member) => ({
        closed: member.page.isClosed(), adapter: member.adapter.diagnostics(), serviceWorker: member.probe.diagnostics(), pushStatuses: member.pushStatuses, pageErrors: member.statistics.errors,
        state: member.page.isClosed() ? null : await bounded(member.page.evaluate(() => ({ path: ["/account", "/dashboard", "/messages"].includes(location.pathname) ? location.pathname : "other", permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
          nativeVisible: document.visibilityState, registeredDeviceText: [...document.querySelectorAll('[role="status"]')].some((node) => node.getClientRects().length > 0 && node.textContent === "Notifications are enabled on this device."),
          checkingAccess: [...document.querySelectorAll('[role="status"]')].some((node) => node.getClientRects().length > 0 && node.textContent?.includes("Checking conversation access")) })), "The sanitized push diagnostic did not settle.", 3_000).catch(() => ({ unavailable: true })),
      })));
      await scope.report(`diagnostic-${t.name.slice(0, 1).toLowerCase()}`, { category: error instanceof Error ? error.name : "Error", pages, probes: scope.probes.map((probe) => probe.diagnostics()), workers: scope.workers.map((worker) => worker.diagnostics) }).catch(() => undefined);
      throw error;
    }
  }, [
    { name: "controlled push workers", run: () => cleanupBrowserFixture(scope.workers.map((worker) => ({ name: "controlled push worker", run: () => worker.stop() }))) },
    { name: "controlled push sender holds", run: () => scope.provider.close() },
    { name: "push scenario observers", run: () => cleanupBrowserFixture(scope.cleanups) },
    { name: "native permission controls", run: () => cleanupBrowserFixture([...new Set(scope.members.map((member) => member.context))].map((context) => ({ name: "native notification permission control", run: () => disposeNativeNotificationPermission(context) }))) },
    { name: "native service worker observers", run: () => cleanupBrowserFixture(scope.probes.map((probe) => ({ name: "native service worker observer", run: () => probe.close() }))) },
  ]);
}
async function pushFixture(t: TestContext, options: { nativeVisibility?: boolean }) {
  await mkdir(screenshots, { recursive: true });
  const signing = validatePushSigningConfig({ publicKey: process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY ?? "", privateKey: process.env.WEB_PUSH_VAPID_PRIVATE_KEY ?? "", subject: process.env.WEB_PUSH_VAPID_SUBJECT ?? "" });
  const environment = await fixture(t, { screenshotDirectory: screenshots, nativeVisibility: options.nativeVisibility });
  const provider = createControlledPushProvider(signing.publicKey, signing.subject);
  const transport = createWebPushTransport(signing, { sender: provider.send });
  const codec = createPushCredentialCodec(process.env.WEB_PUSH_SUBSCRIPTION_ENCRYPTION_KEY ?? "");
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = createPushOutboxStore(environment.pool);
  const workers: ReturnType<typeof createPushProcessor>[] = [];
  const worker = (customStore: PushOutboxStore = store) => { const value = createPushProcessor({ store: customStore, transport, codec, policy: DEFAULT_PUSH_POLICY, now, random: () => 0 }); workers.push(value); return value; };
  const due = async () => {
    const result = await environment.pool.query<{ due: Date | null }>(`SELECT min(CASE WHEN status='leased' THEN "leaseUntil" ELSE "availableAt" END) AS due FROM push_notification_job WHERE status IN('pending','leased')`);
    if (result.rows[0].due) offset = Math.max(offset, result.rows[0].due.getTime() - Date.now() + 2);
  };
  const jobs = async () => (await environment.pool.query<{ status: string; amount: number; attempts: number }>('SELECT status,count(*)::int AS amount,max("attemptCount")::int AS attempts FROM push_notification_job GROUP BY status ORDER BY status')).rows;
  const probes: WorkerProbe[] = [];
  const cleanups: { name: string; run(): unknown | Promise<unknown> }[] = [];
  const members: Member[] = [];
  const signIn = async (key: LocalMessagingAccountKey): Promise<Member> => {
    let adapter!: PushBrowserAdapter; let probe!: WorkerProbe;
    const pushStatuses: Record<string, number> = {};
    const member = await environment.signIn(key, async (page) => {
      page.on("response", (response) => { if (new URL(response.url()).pathname.startsWith("/api/notifications/push/")) pushStatuses[response.status()] = (pushStatuses[response.status()] ?? 0) + 1; });
      adapter = await installPushBrowserAdapter(page.context(), environment.web.origin, signing.publicKey, provider.createReceiver);
      probe = await observePushWorker(page, environment.web.origin); probes.push(probe);
      await setNativeNotificationPermission(page, environment.web.origin, "prompt");
    });
    const complete = { ...member, adapter, probe, pushStatuses }; members.push(complete); return complete;
  };
  const enableAccount = async (member: Member, keyboard = false) => {
    await account(member, environment.web.origin);
    const control = member.page.getByRole("checkbox", { name: "Browser notifications", exact: true });
    await until(() => control.isEnabled(), "The actual eligible account notification preference did not become ready.");
    if (!await control.isChecked()) {
      if (keyboard) { await control.focus(); assert(await control.evaluate((node) => node === document.activeElement)); }
      const [response] = await Promise.all([
        member.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications/push/preferences" && response.request().method() === "PATCH"),
        keyboard ? control.press("Space") : control.click(),
      ]);
      assert.equal(response.status(), 200); assert(status(await response.json()).browserNotificationsEnabled);
      await until(async () => await control.isChecked() && await control.isEnabled(), "The real saved account preference did not become checked and settled after its authoritative response.");
    }
    assert(await control.isChecked());
  };
  const enable = async (member: Member, keyboard = false) => {
    await enableAccount(member);
    await setNativeNotificationPermission(member.page, environment.web.origin, "granted");
    assert.equal(await member.page.evaluate(() => Notification.permission), "granted", "The public browser permission grant was not installed.");
    // A native permission grant is controlled browser setup. The registration
    // still requires this real UI action and authenticated server response.
    await member.page.reload({ waitUntil: "domcontentloaded" }); await account(member, environment.web.origin);
    assert.equal(await member.page.evaluate(() => Notification.permission), "granted", "The real browser permission grant did not survive a same-origin reload.");
    const deviceControl = member.page.getByRole("button", { name: "Enable notifications on this device", exact: true });
    await until(async () => await deviceControl.isVisible() && await deviceControl.isEnabled(), "The actual notification device control did not become ready for the explicit user action.");
    if (keyboard) { await deviceControl.focus(); assert(await deviceControl.evaluate((node) => node === document.activeElement)); }
    const received = member.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications/push/subscriptions" && response.request().method() === "POST");
    if (keyboard) await deviceControl.press("Enter"); else await deviceControl.click();
    const response = await received; assert.equal(response.status(), 200);
    const input: unknown = response.request().postDataJSON(); assert(isBrowserPushRegistrationInput(input), "The real UI did not submit a minimal authenticated browser subscription.");
    const result = status(await response.json()); assert(result.currentDevice && result.ownerToken);
    await enabledDeviceStatus(member.page).waitFor();
    await member.probe.registration();
    assert.equal(await member.page.evaluate(() => Notification.permission), "granted");
    return { result, subscription: input.subscription, deviceId: input.deviceId, current: result.currentDevice };
  };
  const report = async (name: string, extra: Record<string, unknown>) => writeFile(resolve(directory, `${name}.json`), `${JSON.stringify({ fictional: true, nativePermissionState: true, nativeServiceWorkerRegistration: true, pushManagerProvisioning: "controlled-test-adapter", pushDelivery: "controlled-encrypted-transport-and-CDP-event", externalProviderDelivery: false, provider: provider.diagnostics(), ...extra }, null, 2)}\n`);
  const conversation = async (student: Member, label: string) => {
    const subject = `Fictional push ${label}`;
    const id = await environment.create(student.context, subject, "A fictional authorised initial enquiry.");
    return { id, subject };
  };
  return { environment, provider, transport, probes, cleanups, members, workers, store, worker, now, advance: (milliseconds: number) => { assert(milliseconds >= 0); offset += milliseconds; }, due, jobs, conversation, signIn, enableAccount, enable, report };
}
function generic(notifications: readonly { title: string; body: string; tag: string; data: unknown }[], plural = false) {
  assert.equal(notifications.length, 1); const notification = notifications[0];
  assert(notification.title === "TutorSeekers" && notification.body === (plural ? "You have new messages." : "You have a new message."), "The real service worker displayed non-generic notification wording.");
  assert(/^tutorseekers-[a-f0-9-]{36}$/i.test(notification.tag));
  assert(notification.data && typeof notification.data === "object" && Object.keys(notification.data).sort().join(",") === "subscriptionGeneration,type,version", "The native notification retained private or unnecessary data.");
}

test("A: notifications default off without an automatic browser prompt and ordinary messaging remains available", { timeout: 90_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, report }) => {
    const student = await signIn("student"); await account(student, environment.web.origin);
    const state = await pushStatus(student, environment.web.origin);
    assert(state.configured && state.eligible && !state.browserNotificationsEnabled && state.deviceCount === 0 && state.currentDevice === null);
    assert.equal(student.adapter.diagnostics().permissionRequests, 0); assert.equal(student.adapter.diagnostics().subscribeCalls, 0);
    assert.equal(await student.page.evaluate(() => Notification.permission), "default");
    const registrationSnapshot = () => student.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((registration) => ({ scope: registration.scope,
      active: registration.active ? { script: registration.active.scriptURL, state: registration.active.state } : null,
      installing: registration.installing ? { script: registration.installing.scriptURL, state: registration.installing.state } : null,
      waiting: registration.waiting ? { script: registration.waiting.scriptURL, state: registration.waiting.state } : null })));
    const beforeActivation = await registrationSnapshot();
    await report("A-service-worker-initial-state", { registrations: beforeActivation });
    await until(async () => { const registrations = await registrationSnapshot(); return registrations.length === 1 && registrations[0].scope === `${environment.web.origin}/` && registrations[0].active?.script === `${environment.web.origin}/sw.js` && registrations[0].active.state === "activated"; }, "The actual same-origin root-scope service worker did not finish its native activation.");
    assert((await student.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((registration) => ({ scope: registration.scope, script: registration.active?.scriptURL ?? registration.installing?.scriptURL })))).every((registration) => registration.scope === `${environment.web.origin}/` && registration.script === `${environment.web.origin}/sw.js`));
    const afterActivation = await registrationSnapshot();
    assert(afterActivation.every((registration) => [registration.active, registration.installing, registration.waiting].every((worker) => worker === null || worker.script === `${environment.web.origin}/sw.js`)));
    await messagesLink(student.page).click(); await student.page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
    assert.equal(student.adapter.diagnostics().permissionRequests, 0);
    await report("A-default", { defaultOff: true, automaticPermissionRequests: 0, ordinaryMessagingAvailable: true, beforeActivation, afterActivation });
  });
});

test("B: explicit device registration uses real browser permission and a production service worker and remains consistent after reload", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enableAccount, enable, provider, transport, report }) => {
    const student = await signIn("student"); await enableAccount(student, true); const registered = await enable(student, true);
    const before = await pushStatus(student, environment.web.origin, { ...registered.current, deviceId: registered.deviceId });
    assert(before.currentDevice && before.deviceCount === 1);
    const payload = { version: 1 as const, type: "message" as const, notificationId: randomUUID(), subscriptionGeneration: registered.current.generation, plural: false };
    const response = await transport.send(registered.subscription, payload, 60, new AbortController().signal);
    assert.equal(response.statusCode, 201); assert.equal(provider.diagnostics().encryptedVerified, 1); assert.equal(provider.diagnostics().vapidVerified, 1);
    await student.probe.inject(provider.deliveries()[0].payload);
    await until(async () => (await student.probe.notifications()).length === 1, "The actual production service worker did not display the controlled push.");
    generic(await student.probe.notifications());
    const layouts: { viewport: number; scrollWidth: number; labelHeight: number; buttonHeights: number[] }[] = [];
    for (const width of [320, 375, 390, 768, 1024, 1440]) {
      await student.page.setViewportSize({ width, height: width >= 768 ? 1000 : 844 });
      await student.page.evaluate(async () => { await document.fonts.ready; await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))); });
      const section = student.page.getByRole("region", { name: "Notifications", exact: true });
      const layout = await section.evaluate((node) => ({ viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        labelHeight: node.querySelector("label")?.getBoundingClientRect().height ?? 0,
        buttonHeights: [...node.querySelectorAll("button")].filter((button) => button.getClientRects().length > 0).map((button) => button.getBoundingClientRect().height) }));
      assert(layout.scrollWidth <= layout.viewport, `The notification settings overflowed at ${width}px.`);
      assert(layout.labelHeight >= 44 && layout.buttonHeights.length > 0 && layout.buttonHeights.every((height) => height >= 44), "The actual notification controls lost their existing accessible hit areas.");
      await enabledDeviceStatus(student.page).waitFor();
      await section.screenshot({ path: resolve(screenshots, `notifications-enabled-${width < 768 ? "mobile" : "desktop"}-${width}.png`) });
      layouts.push(layout);
    }
    await student.page.reload({ waitUntil: "domcontentloaded" }); await account(student, environment.web.origin);
    await enabledDeviceStatus(student.page).waitFor();
    const after = await pushStatus(student, environment.web.origin, { ...registered.current, deviceId: registered.deviceId });
    assert(after.deviceCount === 1 && after.currentDevice?.generation === before.currentDevice.generation && after.currentDevice.registrationId === before.currentDevice.registrationId, "Reload duplicated or replaced a valid current device registration.");
    generic(await student.probe.notifications());
    await report("B-native-service-worker", { currentDeviceConfirmed: true, registrationStableAfterReload: true, genuineKeyboardEnable: true, layouts, browser: student.context.browser()?.version(), adapter: student.adapter.diagnostics(), serviceWorker: student.probe.diagnostics() });
  });
});

test("C: native denied permission provides guidance without registering or repeatedly prompting and messaging stays usable", { timeout: 90_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enableAccount, report }) => {
    const student = await signIn("student"); await enableAccount(student);
    assert.equal(student.adapter.diagnostics().permissionRequests, 0);
    await student.page.getByRole("button", { name: "Enable notifications on this device", exact: true }).click();
    await until(() => student.adapter.diagnostics().permissionRequests === 1, "The explicit user action did not invoke the real native permission API.");
    assert.equal(student.adapter.diagnostics().requestsWithUserActivation, 1);
    // Public browser permission automation supplies the denial; no OS permission
    // dialog or human response is claimed by this controlled headless test.
    await setNativeNotificationPermission(student.page, environment.web.origin, "denied");
    await student.page.reload({ waitUntil: "domcontentloaded" }); await account(student, environment.web.origin);
    await student.page.getByText("Notifications are blocked in your browser settings. Allow notifications for TutorSeekers to enable them.", { exact: true }).waitFor();
    assert.equal(await student.page.evaluate(() => Notification.permission), "denied");
    const current = await pushStatus(student, environment.web.origin); assert.equal(current.deviceCount, 0);
    assert.equal(student.adapter.diagnostics().subscribeCalls, 0); assert.equal(student.adapter.diagnostics().permissionRequests, 1);
    await student.page.screenshot({ path: resolve(screenshots, "notifications-blocked-desktop-1440.png") });
    await messagesLink(student.page).click(); await student.page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
    assert.equal(student.adapter.diagnostics().permissionRequests, 1);
    await report("C-permission-denied", { nativePermissionApiInvokedUnderGenuineUserActivation: true, automatedNativeDenial: true, humanOsPermissionDialogVerified: false, activeDevices: 0, repeatedAutomaticPrompts: 0, ordinaryMessagingAvailable: true });
  });
});

test("D: a genuinely backgrounded recipient gets only a generic notification after the actual default delay", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student);
    const current = await conversation(student, "background content stays private");
    const foreground = await student.context.newPage(); await foreground.goto("about:blank"); await foreground.bringToFront();
    await until(async () => await student.page.evaluate(() => document.hidden) && await tutor.page.evaluate(() => !document.hidden), "The native browser did not actually background only the recipient.");
    const committedAt = performance.now(); await environment.send(tutor.context, "A fictional private reply that must never enter a notification.", current.id);
    const processor = worker(); const before = await processor.runOnce(); assert.equal(before.accepted, 0); assert.equal(provider.diagnostics().requests, 0);
    await until(async () => (await environment.pool.query<{ due: boolean }>('SELECT bool_or("availableAt"<=clock_timestamp()) AS due FROM push_notification_job WHERE status=\'pending\'')).rows[0]?.due === true, "The actual default notification delay did not become due.");
    const result = await processor.runOnce(); assert.equal(result.accepted, 1); assert(performance.now() - committedAt >= DEFAULT_PUSH_POLICY.initialDelayMs);
    await student.probe.inject(provider.deliveries()[0].payload);
    await until(async () => (await student.probe.notifications()).length === 1, "The real hidden recipient service worker did not display its controlled push.");
    generic(await student.probe.notifications());
    for (const invalid of [{ ...provider.deliveries()[0].payload, version: 2 }, { ...provider.deliveries()[0].payload, url: "https://example.test/" }, { ...provider.deliveries()[0].payload, subscriptionGeneration: randomUUID() }]) await student.probe.inject(invalid);
    await student.probe.ownershipCheckpoint();
    generic(await student.probe.notifications());
    assert.equal(await student.page.evaluate(async () => (await caches.keys()).length), 0);
    await report("D-background", { actualHidden: true, defaultDelayObservedMs: Number((performance.now() - committedAt).toFixed(3)), minimalGenericNotification: true, privateCaches: 0, rejectedInvalidAndStalePayloads: true });
  }, { nativeVisibility: true });
});

test("E: closed application tabs leave durable work deliverable to the controlled provider and real service worker", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, probes, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student);
    const current = await conversation(student, "closed application");
    const inspector = await student.context.newPage(); const closedProbe = await observePushWorker(inspector, environment.web.origin); probes.push(closedProbe);
    await until(() => closedProbe.diagnostics().nativeRegistration === 1, "The native inspector did not observe the existing real worker registration before the app closed.");
    await student.page.close(); assert(student.context.pages().every((page) => page.url() === "about:blank"));
    await environment.send(tutor.context, "A fictional reply while the app is closed.", current.id);
    await due(); const result = await worker().runOnce(); assert.equal(result.accepted, 1);
    await closedProbe.inject(provider.deliveries()[0].payload);
    await until(async () => (await closedProbe.notifications()).length === 1, "The native service worker did not handle simulated push with all application tabs closed.");
    generic(await closedProbe.notifications());
    await report("E-closed-application", { allApplicationTabsClosed: true, browserContextRetained: true, controlledProviderAccepted: 1, nativeServiceWorkerDisplayed: true, fullyClosedBrowserOrOperatingSystemDeliveryVerified: false });
  });
});

test("F: an actual visible private read before dispatch suppresses the pending notification without contacting a provider", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, cleanups, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student);
    const current = await conversation(student, "read suppression"); const body = "This fictional message is genuinely read before push dispatch.";
    const sent = await environment.send(tutor.context, body, current.id);
    const recovery = observeRecoveryRequests(student.page); cleanups.push({ name: "read suppression recovery observer", run: () => recovery.dispose() });
    await choose(student.page, current.id, current.subject); await prepareWorkspaceSnapshot({ ...student, recovery }, ""); await displayHistory(student.page, body);
    await until(async () => (await environment.pool.query<{ read: boolean }>('SELECT participant."lastReadSequence">=$3::bigint AS read FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [current.id, environment.members.student.userId, sent.sequence])).rows[0]?.read === true, "The actual displayed private read did not commit before dispatch.");
    await due(); const result = await worker().runOnce(); assert.equal(result.accepted, 0); assert.equal(result.suppressed, 1); assert.equal(provider.diagnostics().requests, 0);
    assert.equal((await student.probe.notifications()).length, 0);
    await report("F-read-suppression", { actualPrivateReadCommitted: true, suppressed: 1, providerRequests: 0 });
  });
});

test("G: five committed rapid messages consolidate without losing content or postponing the original bounded deadline", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student); const current = await conversation(student, "consolidation");
    for (let index = 0; index < 5; index++) await environment.send(tutor.context, `Fictional burst reply ${index + 1}.`, current.id);
    const persisted = (await environment.pool.query<{ count: number; bounded: boolean }>('SELECT count(*)::int AS count,bool_and("availableAt"<="createdAt"+$2::double precision*interval \'1 millisecond\') AS bounded FROM push_notification_job WHERE "conversationId"=$1', [current.id, DEFAULT_PUSH_POLICY.consolidationMs])).rows[0];
    assert(persisted.count === 1 && persisted.bounded, "A message burst created duplicate jobs or postponed the bounded consolidation deadline.");
    await due(); assert.equal((await worker().runOnce()).accepted, 1); assert.equal(provider.diagnostics().requests, 1);
    await student.probe.inject(provider.deliveries()[0].payload); await until(async () => (await student.probe.notifications()).length === 1, "The consolidated native notification did not appear."); generic(await student.probe.notifications(), true);
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [current.id])).rows[0].count, 6);
    await choose(student.page, current.id, current.subject); await displayHistory(student.page, "Fictional burst reply 5.");
    for (let index = 0; index < 5; index++) assert.equal(await historyList(student.page).getByText(`Fictional burst reply ${index + 1}.`, { exact: true }).count(), 1);
    await report("G-consolidation", { committedReplies: 5, jobs: 1, providerRequests: 1, allBodiesAvailable: true, originalDeadlineBounded: true });
  });
});

test("H: shared-profile tabs keep one registration and one notification while normal live badges still update", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); const registered = await enable(student);
    const second = await environment.newPage(student.context); await second.page.goto(`${environment.web.origin}/dashboard`, { waitUntil: "domcontentloaded" });
    const current = await conversation(student, "shared profile");
    const before = await pushStatus(student, environment.web.origin, { ...registered.current, deviceId: registered.deviceId });
    const repeated = await student.context.request.post(`${environment.web.origin}/api/notifications/push/subscriptions`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { deviceId: registered.deviceId, expectedGeneration: registered.current.generation, version: before.version, subscription: registered.subscription } });
    assert.equal(repeated.status(), 200); assert.equal(status(await repeated.json()).deviceCount, 1);
    await environment.send(tutor.context, "A shared-profile fictional incoming reply.", current.id);
    await due(); assert.equal((await worker().runOnce()).accepted, 1); assert.equal(provider.diagnostics().requests, 1);
    await student.probe.inject(provider.deliveries()[0].payload); await until(async () => (await student.probe.notifications()).length === 1, "A shared-profile native notification did not appear."); generic(await student.probe.notifications());
    const unread = (await student.context.request.get(`${environment.web.origin}/api/messaging/unread-count`)); assert.equal(unread.status(), 200); const unreadBody: unknown = await unread.json(); assert(unreadBody && typeof unreadBody === "object" && "unreadMessages" in unreadBody && typeof unreadBody.unreadMessages === "string");
    const unreadTotal = unreadBody.unreadMessages;
    await until(async () => (await messagesLink(second.page).getAttribute("aria-label"))?.includes(`${unreadTotal} unread`) === true, "The independent open tab did not retain its live authoritative badge.");
    await report("H-shared-tabs", { tabs: 2, activeDevices: 1, providerRequests: 1, nativeNotifications: 1, liveOtherTabUpdated: true });
  });
});

test("I: independent devices receive separately and one-device removal and account-wide opt-out preserve their proper boundaries", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, report }) => {
    const first = await signIn("student"), second = await signIn("student"), tutor = await signIn("tutor");
    const a = await enable(first), b = await enable(second); const current = await conversation(first, "two devices"); const processor = worker();
    await environment.send(tutor.context, "The first fictional multi-device reply.", current.id); await due(); assert.equal((await processor.runOnce()).accepted, 2);
    for (const member of [{ account: first, generation: a.current.generation }, { account: second, generation: b.current.generation }]) {
      const delivery = provider.deliveries().find((item) => item.payload.subscriptionGeneration === member.generation); assert(delivery); await member.account.probe.inject(delivery.payload);
      await until(async () => (await member.account.probe.notifications()).length === 1, "An independent registered browser did not receive its own controlled notification.");
    }
    const removed = first.page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/push/subscriptions/current") && response.request().method() === "DELETE");
    await first.page.getByRole("button", { name: "Disable notifications on this device", exact: true }).click(); assert.equal((await removed).status(), 200);
    await until(() => !first.adapter.diagnostics().activeSubscription, "The disabled browser retained its native-adapter subscription.");
    assert.equal((await pushStatus(second, environment.web.origin, { ...b.current, deviceId: b.deviceId })).deviceCount, 1);
    const before = provider.diagnostics().requests; await environment.send(tutor.context, "The remaining independent device continues working.", current.id); await due(); assert.equal((await processor.runOnce()).accepted, 1);
    assert.equal(provider.diagnostics().requests - before, 1);
    await environment.send(tutor.context, "This pending reply is cancelled by an explicit account-wide opt-out.", current.id);
    const disabled = first.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/notifications/push/subscriptions" && response.request().method() === "DELETE");
    await first.page.getByRole("button", { name: "Disable notifications on all devices", exact: true }).click(); assert.equal((await disabled).status(), 200);
    const state = await pushStatus(first, environment.web.origin); assert(!state.browserNotificationsEnabled && state.deviceCount === 0);
    const accepted = provider.diagnostics().accepted; await due(); await processor.runOnce(); assert.equal(provider.diagnostics().accepted, accepted);
    await report("I-independent-devices", { firstAcceptedDevices: 2, devicesAfterOneRemoval: 1, nextAcceptedDevices: 1, accountWideOptOutCancelsPending: true });
  });
});

test("J: real logout and account switching fence a held registration and pending work without inheriting notification ownership", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, cleanups, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student);
    const current = await conversation(student, "held account transition"); await environment.send(tutor.context, "A generic notification belongs only to the original account.", current.id);
    await due(); assert.equal((await worker().runOnce()).accepted, 1);
    await student.probe.inject(provider.deliveries()[0].payload); await until(async () => (await student.probe.notifications()).length === 1, "The genuine original-account notification was not available for the stale click proof.");
    const previousNotification = await student.probe.captureNotification(); cleanups.push({ name: "retained native stale notification", run: () => previousNotification.dispose() });
    const removed = student.page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/push/subscriptions/current") && response.request().method() === "DELETE");
    await student.page.getByRole("button", { name: "Disable notifications on this device", exact: true }).click(); assert.equal((await removed).status(), 200);
    await student.page.getByRole("button", { name: "Enable notifications on this device", exact: true }).waitFor();
    const held = await holdResponses(student.page, "**/api/notifications/push/subscriptions", 200, (request) => request.method() === "POST");
    cleanups.push({ name: "held actual push registration", run: () => held.dispose() });
    const requested = student.page.waitForRequest((request) => new URL(request.url()).pathname === "/api/notifications/push/subscriptions" && request.method() === "POST");
    await student.page.getByRole("button", { name: "Enable notifications on this device", exact: true }).click(); await held.wait();
    const input: unknown = (await requested).postDataJSON(); assert(isBrowserPushRegistrationInput(input));
    const original = await pushStatus(student, environment.web.origin, { deviceId: input.deviceId }); assert(original.currentDevice);
    await environment.send(tutor.context, "A pending fictional reply for the previous account.", current.id);
    await environment.signOutThroughUi(student.page); await environment.authenticate(student.page, "unrelated");
    held.release(); await held.completed();
    await account(student, environment.web.origin); const switched = await pushStatus(student, environment.web.origin);
    assert(!switched.browserNotificationsEnabled && switched.deviceCount === 0 && switched.currentDevice === null);
    assert.equal((await student.probe.ownershipCheckpoint()).active, false);
    const beforeDispatch = provider.diagnostics().requests;
    await due(); assert.equal((await worker().runOnce()).accepted, 0); assert.equal(provider.diagnostics().requests, beforeDispatch);
    await student.probe.inject({ version: 1, type: "message", notificationId: randomUUID(), subscriptionGeneration: original.currentDevice.generation, plural: false });
    await student.probe.ownershipCheckpoint(); assert.equal((await student.probe.notifications()).length, 0);
    await student.page.getByRole("heading", { name: "Notifications", exact: true }).click(); await student.probe.simulateNotificationClick(previousNotification);
    await student.page.waitForURL(`${environment.web.origin}/messages`);
    await until(async () => await student.page.getByRole("heading", { name: "Messages", exact: true }).isVisible(), "The stale notification did not resolve through the new account's real authorised workspace.");
    assert.equal(await student.page.locator(`[data-conversation-id="${current.id}"]`).count(), 0); assert.equal(await student.page.getByText(current.subject, { exact: true }).count(), 0);
    await report("J-account-switch", { heldActualRegistration: true, actualUiLogoutAndDifferentLogin: true, previousSubscriptionRetired: true, newAccountDefaultOff: true, staleGenerationSuppressed: true, staleNativeNotificationClickOpenedOnlyNewAccountWorkspace: true, pendingProviderRequestsAfterLogout: 0 });
  });
});

test("K: blocking after a message commits suppresses push while the existing authorised historical read policy remains intact", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student); const current = await conversation(student, "block before dispatch");
    const body = "This fictional historical body stays readable after blocking."; await environment.send(tutor.context, body, current.id);
    const repository = createMessagingRepository(environment.pool); await repository.blockUser(await environment.actor(tutor.context), environment.members.student.userId);
    await due(); const result = await worker().runOnce(); assert.equal(result.suppressed, 1); assert.equal(result.accepted, 0); assert.equal(provider.diagnostics().requests, 0);
    await choose(student.page, current.id, current.subject); await historyList(student.page).getByText(body, { exact: true }).waitFor();
    await student.page.getByRole("status").filter({ hasText: /(?:no longer reply|replies are not available)/i }).waitFor();
    await report("K-blocking", { blockedPendingSuppressed: true, providerRequests: 0, authorisedHistoricalBodyRetained: true, replyRestrictionPreserved: true });
  });
});

test("L: guardian revocation suppresses pending supervised push and unrelated guardians never receive that work", { timeout: 120_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, worker, due, jobs, provider, report }) => {
    const guardian = await signIn("guardian"), unrelated = await signIn("unrelated"), tutor = await signIn("tutor"); await enable(guardian); await enable(unrelated);
    await environment.send(tutor.context, "A supervised fictional message awaiting guardian notification.", environment.conversations.supervised);
    assert.equal((await jobs()).reduce((total, item) => total + item.amount, 0), 1);
    const targets = (await environment.pool.query<{ recipient: string }>('SELECT "recipientUserId" AS recipient FROM push_notification_job')).rows;
    assert(targets.length === 1 && targets[0].recipient === environment.members.guardian.userId && targets[0].recipient !== environment.members.unrelated.userId, "The initial supervised notification work did not target only the actual authorised guardian.");
    await environment.pool.query('UPDATE guardian_student SET status=\'revoked\' WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2)', [environment.members.guardian.userId, environment.members.minor.userId]);
    await due(); const result = await worker().runOnce(); assert.equal(result.accepted, 0); assert.equal(result.suppressed, 1); assert.equal(provider.diagnostics().requests, 0);
    const denied = await guardian.context.request.get(`${environment.web.origin}/api/messaging/conversations/${environment.conversations.supervised}/messages`); assert.equal(denied.status(), 404);
    await report("L-guardian", { pendingGuardianSuppressed: true, unrelatedGuardianJobs: 0, revokedHistoryStatus: 404, providerRequests: 0 });
  });
});

test("M: minor unknown and restricted accounts cannot register push and supervised messaging remains operational", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, provider, report }) => {
    await environment.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [environment.members.student.userId]);
    for (const key of ["minor", "student", "restricted"] as const) {
      const member = await signIn(key); await account(member, environment.web.origin);
      const current = await pushStatus(member, environment.web.origin); assert(!current.eligible && !current.browserNotificationsEnabled && current.deviceCount === 0);
      await member.page.getByText("Browser notifications are only available to eligible adult accounts.", { exact: true }).waitFor();
      const control = member.page.getByRole("checkbox", { name: "Browser notifications", exact: true }); await until(() => control.isDisabled(), "An ineligible account retained an enabled notification control.");
      const rejected = await member.context.request.post(`${environment.web.origin}/api/notifications/push/subscriptions`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { deviceId: randomUUID(), expectedGeneration: null, version: current.version, subscription: provider.createReceiver() } }); assert.equal(rejected.status(), 403);
      const preference = await member.context.request.patch(`${environment.web.origin}/api/notifications/push/preferences`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { browserNotificationsEnabled: true, version: current.version } }); assert.equal(preference.status(), 403);
      assert.equal(member.adapter.diagnostics().permissionRequests, 0);
      if (key === "minor") {
        const message = await environment.send(member.context, "An ordinary supervised reply remains available without browser notifications.", environment.conversations.supervised);
        assert(BigInt(message.sequence) > BigInt(0));
      }
      await member.context.close();
    }
    await report("M-ineligible", { minorRejected: true, unknownRejected: true, restrictedRejected: true, directRegistrationStatuses: [403, 403, 403], supervisedSendPersisted: true, automaticPermissionRequests: 0 });
  });
});

test("N: controlled provider failures retry finitely respect Retry-After preserve messaging and discard expired work", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, now, advance, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student); const current = await conversation(student, "provider outage"); const processor = worker();
    await environment.send(tutor.context, "A fictional message during a controlled provider outage.", current.id); await due();
    provider.queue({ statusCode: 503 }, { statusCode: 429, retryAfter: "2" }, "network-error", { statusCode: 500 }, { statusCode: 201 });
    const hold = provider.holdNext(); const dispatch = processor.runOnce();
    await until(() => provider.diagnostics().active === 1, "The actual encrypted provider request was not held.");
    await environment.send(tutor.context, "Ordinary message submission succeeds while a push request is still held.", current.id); assert.equal(provider.diagnostics().active, 1); hold.release(); await dispatch;
    for (let attempt = 2; attempt <= DEFAULT_PUSH_POLICY.maxAttempts; attempt++) {
      const before = provider.diagnostics().requests; assert.equal((await processor.runOnce()).claimed, 0); assert.equal(provider.diagnostics().requests, before);
      await due(); const began = now(); const result = await processor.runOnce();
      if (attempt === 2) {
        assert.equal(result.retried, 1); const deadline = (await environment.pool.query<{ available: Date }>('SELECT "availableAt" AS available FROM push_notification_job WHERE "conversationId"=$1', [current.id])).rows[0].available;
        assert(deadline.getTime() - began >= 2_000, "The real Retry-After deadline was shortened.");
      }
    }
    assert.equal(provider.diagnostics().accepted, 1); assert.equal(provider.diagnostics().requests, 5);
    await environment.send(tutor.context, "A second bounded failure batch.", current.id); provider.queue(...Array.from({ length: 5 }, () => ({ statusCode: 503 })));
    for (let attempt = 0; attempt < 5; attempt++) { await due(); await processor.runOnce(); }
    const exhausted = provider.diagnostics().requests; assert.equal(exhausted, 10); assert.equal((await processor.runOnce()).claimed, 0); assert.equal(provider.diagnostics().requests, exhausted);
    await environment.send(tutor.context, "An intentionally expired fictional notification remains an ordinary message.", current.id); advance(DEFAULT_PUSH_POLICY.maxAgeMs + DEFAULT_PUSH_POLICY.minimumIntervalMs + 1); await processor.runOnce();
    assert.equal(provider.diagnostics().requests, exhausted);
    assert((await environment.pool.query<{ expired: number }>('SELECT count(*)::int AS expired FROM push_notification_job WHERE status=\'expired\'')).rows[0].expired > 0);
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [current.id])).rows[0].count, 5);
    await report("N-provider-outage", { realEncryptedAttempts: exhausted, maximumAttemptsPerBatch: 5, retryAfterRespected: true, noAutomaticExcessRetry: true, messageCommittedWhileProviderHeld: true, expiredWorkNotContacted: true, controlledClockOnly: true });
  });
});

test("O: processor restart recovers an expired lease fences its stale owner and retains a new batch arriving during dispatch", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, store, due, now, advance, provider, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student); const current = await conversation(student, "worker restart");
    await environment.send(tutor.context, "A fictional message before worker interruption.", current.id); await due();
    const claimed: PushJob[] = [];
    const observed: PushOutboxStore = { ...store, async claim(moment, policy) { const jobs = await store.claim(moment, policy); claimed.push(...jobs); return jobs; } };
    const obsolete = worker(observed); provider.holdNext(); const interrupted = obsolete.runOnce();
    await until(() => provider.diagnostics().active === 1, "The worker never reached the controlled in-flight provider request.");
    await environment.send(tutor.context, "A second committed message survives the interrupted lease.", current.id);
    await obsolete.stop(); await interrupted; assert.equal(provider.diagnostics().active, 0); assert.equal(provider.diagnostics().accepted, 0);
    const replacement = worker(); assert.equal((await replacement.runOnce()).claimed, 0);
    advance(DEFAULT_PUSH_POLICY.leaseMs + 2); const recovered = await replacement.runOnce(); assert.equal(recovered.accepted, 1); assert.equal(provider.diagnostics().accepted, 1);
    assert(claimed[0]); assert.equal(await store.finish(claimed[0], { status: "completed" }, now(), DEFAULT_PUSH_POLICY), false);
    await environment.send(tutor.context, "A third reply starts another genuine batch.", current.id); await due();
    const hold = provider.holdNext(); const inFlight = replacement.runOnce(); await until(() => provider.diagnostics().active === 1, "The second batch did not reach its controlled provider hold.");
    await environment.send(tutor.context, "A fourth reply creates a next batch during the first dispatch.", current.id); hold.release(); await inFlight;
    const pending = (await environment.pool.query<{ amount: number }>('SELECT count(*)::int AS amount FROM push_notification_job WHERE status=\'pending\' AND "conversationId"=$1', [current.id])).rows[0].amount; assert.equal(pending, 1);
    await due(); assert.equal((await replacement.runOnce()).accepted, 1);
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [current.id])).rows[0].count, 5);
    await report("O-worker-restart", { expiredLeaseRecovered: true, staleOwnerFinishRejected: true, physicalInterruptedRequestAborted: true, concurrentNewBatchPreserved: true, messageCount: 5, controlledClockOnly: true });
  });
});

test("P: simulated clicks run the real worker handler and use only authenticated same-origin Messages without reading", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, probes, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); await enable(student); const current = await conversation(student, "safe notification click");
    const sent = await environment.send(tutor.context, "This fictional message is not read by clicking a generic notification.", current.id); await due(); assert.equal((await worker().runOnce()).accepted, 1);
    const payload = provider.deliveries()[0].payload; await student.probe.inject(payload); await until(async () => (await student.probe.notifications()).length === 1, "The actual notification was unavailable for the click adapter.");
    await student.page.getByRole("heading", { name: "Notifications", exact: true }).click(); const existingClick = await student.probe.simulateNotificationClick(); assert.equal(existingClick.windowBridgeUsed, false);
    await student.page.waitForURL(`${environment.web.origin}/messages`); assert.equal(new URL(student.page.url()).search, "");
    assert.equal((await student.probe.notifications()).length, 0);
    const readState = async () => (await environment.pool.query<{ unread: boolean }>('SELECT participant."lastReadSequence"<$3::bigint AS unread FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [current.id, environment.members.student.userId, sent.sequence])).rows[0]?.unread;
    assert.equal(await readState(), true);
    const inspector = await student.context.newPage(); const closedProbe = await observePushWorker(inspector, environment.web.origin); probes.push(closedProbe);
    await until(() => closedProbe.diagnostics().nativeRegistration === 1, "The native inspector did not observe the existing real worker.");
    await student.page.close(); assert(student.context.pages().every((page) => page.url() === "about:blank"));
    await closedProbe.inject({ ...payload, notificationId: randomUUID() }); await until(async () => (await closedProbe.notifications()).length === 1, "The closed-application native notification did not appear.");
    const opened = student.context.waitForEvent("page"); const closedClick = await closedProbe.simulateNotificationClick(); const destination = await opened;
    await destination.waitForURL(`${environment.web.origin}/messages`); assert.equal(await readState(), true);
    await environment.signOutThroughUi(destination);
    await destination.goto(`${environment.web.origin}/messages`, { waitUntil: "domcontentloaded" }); await destination.waitForURL(/\/account(?:\?|$)/);
    assert.equal(await destination.locator("[data-message-id]").count(), 0);
    assert.equal(await destination.evaluate(async () => (await caches.keys()).length), 0);
    await report("P-notification-click", { syntheticClickAdapter: true, realProductionHandler: true, existingTabNativeNavigationAndFocus: true, existingClick, closedClick, newTabOpenedThroughDisclosedActivationBridgeWhenNeeded: closedClick.windowBridgeUsed, destinationHasNoPrivateIdentifier: true, clickDidNotRead: true, signedOutDestinationProtected: true, privateCaches: 0 });
  });
});

test("Q: provider acceptance and service-worker display never manufacture Delivered or Read before actual application body acknowledgement", { timeout: 150_000 }, async (t) => {
  await withPush(t, async ({ environment, signIn, enable, conversation, worker, due, provider, probes, cleanups, report }) => {
    const student = await signIn("student"), tutor = await signIn("tutor"); const registered = await enable(student); const current = await conversation(student, "receipt isolation");
    const body = "This fictional outgoing message stays Sent during controlled push delivery."; const sent = await environment.send(tutor.context, body, current.id);
    const tutorRecovery = observeRecoveryRequests(tutor.page); cleanups.push({ name: "push receipt sender recovery", run: () => tutorRecovery.dispose() });
    await choose(tutor.page, current.id, current.subject); await prepareWorkspaceSnapshot({ ...tutor, recovery: tutorRecovery }, ""); await authorizedDraft(tutor.page, "");
    const bubble = tutor.page.locator(`[data-message-id="${sent.id}"]`); await until(async () => await bubble.getAttribute("data-message-status") === "sent" || await bubble.locator('[data-message-status="sent"]').count() === 1, "The persisted sender bubble did not start at Sent.");
    const inspector = await student.context.newPage(); const closedProbe = await observePushWorker(inspector, environment.web.origin); probes.push(closedProbe); await until(() => closedProbe.diagnostics().nativeRegistration === 1, "The closed recipient worker was not observed.");
    const outcome = await closedProbe.observeNotificationOutcome(registered.current.generation); cleanups.push({ name: "receipt isolation native notification observation", run: () => outcome.close() });
    const phases: Record<string, unknown>[] = [];
    const capture = async (phase: string, notificationId: string | null = null) => {
      phases.push({ phase, sameRecipientContext: inspector.context() === student.context, ...await outcome.snapshot(notificationId).catch((error: unknown) => ({ unavailableCategory: error instanceof Error ? error.name : "Error" })), closedProbe: closedProbe.diagnostics() });
      await report("Q-native-notification-passive", { phases }).catch(() => undefined);
    };
    await capture("before-app-close"); await student.page.close(); await capture("after-app-close");
    await due(); assert.equal((await worker().runOnce()).accepted, 1); const payload = provider.deliveries()[0].payload;
    await capture("before-single-injection", payload.notificationId); await closedProbe.inject(payload);
    try { await until(async () => (await closedProbe.notifications()).length === 1, "The recipient service worker did not display its controlled push."); }
    finally { await capture("after-notification-wait", payload.notificationId); }
    assert.equal(await bubble.locator('[data-message-status="sent"]').count(), 1); assert.equal(await bubble.getByRole("img", { name: "Read", exact: true }).count(), 0);
    const clicked = student.context.waitForEvent("page"); const closedClick = await closedProbe.simulateNotificationClick(); const recipientPage = await clicked; await recipientPage.waitForURL(`${environment.web.origin}/messages`);
    assert.equal(await bubble.locator('[data-message-status="sent"]').count(), 1);
    const receiptRows = (await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM conversation_receipt receipt JOIN messaging_identity identity ON identity.id=receipt."identityId" WHERE receipt."conversationId"=$1 AND identity."userId"=$2', [current.id, environment.members.student.userId])).rows[0].count; assert.equal(receiptRows, 0);
    await choose(recipientPage, current.id, current.subject); await displayHistory(recipientPage, body);
    await until(async () => await bubble.getByRole("img", { name: "Delivered", exact: true }).count() === 1, "Actual recipient body application did not establish Delivered.");
    assert.equal(await bubble.getByRole("img", { name: "Read", exact: true }).count(), 0);
    await report("Q-receipt-isolation", { providerAccepted: true, nativeNotificationDisplayed: true, simulatedClickOpenedRealGenericWorkspace: true, closedClick, remainedSentBeforeBody: true, receiptRowsBeforeBody: 0, deliveredOnlyAfterActualBodyAcknowledgement: true, defaultOffReadRemainsAbsent: true });
  });
});
