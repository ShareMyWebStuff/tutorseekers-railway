import { isRoomNotificationEvent, isRoomNotificationsReset } from "../../shared/realtime/room-notification-events";
import { isRoomMessageModerated, isRoomNotificationWithdrawn, isRoomModerationChanged } from "../../shared/realtime/room-moderation-events";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { betterAuth } from "better-auth";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request as BrowserRequest, type Route } from "playwright-core";
import { messagingFixture } from "../messaging-test-helpers.js";
import { seedLocalMessagingFixture, type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver, getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import type { AuthenticationStore } from "../../realtime/src/auth/store.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { Logger } from "../../realtime/src/logger.js";
import type { MessagingDraftAccessResponse } from "../../shared/messaging.js";
import type { ServerToClientEvents } from "../../shared/realtime/index.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { isConversationTypingChanged } from "../../shared/realtime/typing-events.js";
import { isPresenceChanged, isPresencePreference, isPresenceRemoved, isPresenceSnapshot } from "../../shared/realtime/presence-events.js";
import { isConversationReceiptsChanged, isReceiptPreference } from "../../shared/realtime/receipt-events.js";
import { isRoomUnreadChangedEvent } from "../../shared/realtime/room-unread-events.js";
import type { PresenceClock } from "../../realtime/src/presence/presence-manager.js";
import { receiptConversationEligibilitySql } from "../../shared/server/receipt-eligibility.js";
import { waitForAccountPageReady } from "./account-page-readiness.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { launchNativeVisibilityBrowser } from "./native-visibility-browser.js";

const root = resolve(__dirname, "../..");
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export type MessagingBrowserFixtureOptions = Readonly<{
  screenshotDirectory?: string;
  // This trusted Node fixture can suppress a validated signal without changing
  // the real business transaction, journal, listener or production endpoint.
  filterNotification?(event: DatabaseRealtimeEvent): boolean;
  configureRealtimeStore?(store: AuthenticationStore): AuthenticationStore;
  nativeVisibility?: boolean;
  presenceClock?: PresenceClock;
}>;

export function localOrigin(name: string) {
  const configured = process.env[name];
  assert(configured, `Set ${name} to an explicitly reserved local HTTP origin.`);
  const url = new URL(configured);
  assert(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) && url.port);
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/");
  return url;
}
export async function until(condition: () => boolean | Promise<boolean>, description: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (!await condition()) { assert(Date.now() < deadline, description); await new Promise((resolveDelay) => setTimeout(resolveDelay, 30)); }
}
async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null) return;
  const closed = once(child, "exit"); child.kill(); await closed;
}
const badgeName = (count: string) => count === "0" ? "Messages, no unread messages" : `Messages, ${count} unread message${count === "1" ? "" : "s"}`;
export const messagesLink = (page: Page) => page.locator("header").getByRole("link", { name: /^Messages/ })
  .or(page.getByRole("menu").getByRole("menuitem", { name: /^Messages/ }));
export async function openAccountMenu(page: Page) {
  const trigger = page.getByRole("button", { name: "Open account menu", exact: true });
  if (!await trigger.isVisible() || await trigger.getAttribute("aria-expanded") === "true") return false;
  await trigger.click(); await page.getByRole("menu").waitFor(); return true;
}
export async function badge(page: Page, count: string) {
  const priorFocus = await page.evaluateHandle(() => document.activeElement);
  const opened = !await messagesLink(page).isVisible() && await openAccountMenu(page);
  try {
    await until(async () => await messagesLink(page).count() === 1 && await messagesLink(page).getAttribute("aria-label") === badgeName(count), "The navigation badge did not converge to the authoritative unread total.");
    const visible = (await messagesLink(page).locator('[aria-hidden="true"]').last().innerText()).trim();
    assert.equal(visible, BigInt(count) > BigInt(99) ? "99+" : count);
  } finally {
    if (opened) {
      if (await page.getByRole("menu").isVisible()) await page.keyboard.press("Escape");
      await priorFocus.evaluate(node => { if (node instanceof HTMLElement && node.isConnected) node.focus({ preventScroll: true }); });
    }
    await priorFocus.dispose();
  }
}
export async function count(context: BrowserContext, origin: string) {
  const response = await context.request.get(`${origin}/api/messaging/unread-count`);
  assert.equal(response.status(), 200);
  assert(response.headers()["cache-control"]?.includes("no-store"));
  const value: unknown = await response.json();
  assert(value && typeof value === "object" && "unreadMessages" in value && typeof value.unreadMessages === "string" && /^(0|[1-9][0-9]*)$/.test(value.unreadMessages));
  return value.unreadMessages;
}
type Statistics = { unreadRequests: number; active: number; maxActive: number; errors: number; webSockets: number; failures: number; historyRequests: number; summaryRequests: number; listRequests: number; readRequests: number; sendRequests: number; historyActive: number; maxHistoryActive: number; draftRequests: number; draftActive: number; maxDraftActive: number; maximumDraftBatch: number; draftRequestsMinimal: boolean; statuses: Record<string, number> };
function observe(page: Page) {
  const statistics: Statistics = { unreadRequests: 0, active: 0, maxActive: 0, errors: 0, webSockets: 0, failures: 0, historyRequests: 0, summaryRequests: 0, listRequests: 0, readRequests: 0, sendRequests: 0, historyActive: 0, maxHistoryActive: 0, draftRequests: 0, draftActive: 0, maxDraftActive: 0, maximumDraftBatch: 0, draftRequestsMinimal: true, statuses: {} };
  const pending = new Set<unknown>();
  const histories = new Set<unknown>();
  const drafts = new Set<unknown>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && /\/api\/messaging\/conversations\/[^/]+\/messages$/.test(url.pathname)) { statistics.historyRequests++; histories.add(request); statistics.historyActive++; statistics.maxHistoryActive = Math.max(statistics.maxHistoryActive, statistics.historyActive); }
    if (request.method() === "GET" && url.pathname.endsWith("/summary")) statistics.summaryRequests++;
    if (request.method() === "GET" && url.pathname === "/api/messaging/conversations") statistics.listRequests++;
    if (request.method() === "PATCH" && url.pathname.endsWith("/read")) statistics.readRequests++;
    if (request.method() === "POST" && /\/api\/messaging\/conversations\/[^/]+\/messages$/.test(url.pathname)) statistics.sendRequests++;
    if (url.pathname === "/api/messaging/draft-access") {
      statistics.draftRequests++; drafts.add(request); statistics.draftActive++; statistics.maxDraftActive = Math.max(statistics.maxDraftActive, statistics.draftActive);
      try {
        const body: unknown = request.postDataJSON();
        const valid = !!body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).join(",") === "conversationIds" && "conversationIds" in body && Array.isArray(body.conversationIds) && body.conversationIds.length <= 20 && new Set(body.conversationIds).size === body.conversationIds.length && body.conversationIds.every((id: unknown) => typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id));
        statistics.draftRequestsMinimal &&= valid;
        if (valid && body && typeof body === "object" && "conversationIds" in body && Array.isArray(body.conversationIds)) statistics.maximumDraftBatch = Math.max(statistics.maximumDraftBatch, body.conversationIds.length);
      } catch { statistics.draftRequestsMinimal = false; }
    }
    if (url.pathname !== "/api/messaging/unread-count") return;
    statistics.unreadRequests++; pending.add(request); statistics.active++; statistics.maxActive = Math.max(statistics.maxActive, statistics.active);
  });
  const finished = (request: BrowserRequest) => { if (pending.delete(request)) statistics.active--; if (histories.delete(request)) statistics.historyActive--; if (drafts.delete(request)) statistics.draftActive--; };
  page.on("requestfinished", finished); page.on("requestfailed", finished);
  page.on("response", (response) => { const path = new URL(response.url()).pathname; if (path.startsWith("/api/messaging/")) statistics.statuses[response.status()] = (statistics.statuses[response.status()] ?? 0) + 1; if (path === "/api/messaging/unread-count" && response.status() >= 400) statistics.failures++; });
  page.on("pageerror", () => { statistics.errors++; });
  page.on("websocket", () => { statistics.webSockets++; });
  return statistics;
}
export async function fixture(t: TestContext, options: MessagingBrowserFixtureOptions = {}) {
  const screenshots = options.screenshotDirectory ?? resolve(root, "dist/messaging-live-browser/screenshots");
  const filterNotification = options.filterNotification;
  const web = localOrigin("MESSAGING_BROWSER_WEB_URL");
  const realtime = localOrigin("MESSAGING_BROWSER_REALTIME_URL");
  assert.notEqual(web.hostname, realtime.hostname, "Distinct loopback hostnames keep web cookies off realtime transports.");
  type Service = ReturnType<typeof createRealtimeServer<ServerToClientEvents>>;
  let service: Service | undefined;
  const services = new Set<Service>();
  const shutdowns = new Map<Service, Promise<void>>();
  const closeService = (owned: Service) => {
    let stopped = shutdowns.get(owned);
    if (!stopped) { stopped = Promise.resolve().then(() => owned.close()); shutdowns.set(owned, stopped); }
    return stopped;
  };
  const resources: { browser?: Browser; child?: ChildProcess; closeNativeBrowser?: () => Promise<void> } = {};
  const webChildren = new Set<ChildProcess>();
  const webShutdowns = new Map<ChildProcess, Promise<void>>();
  const closeWeb = (child: ChildProcess) => {
    let stopped = webShutdowns.get(child);
    if (!stopped) { stopped = bounded(stop(child), "The owned live web process did not stop."); webShutdowns.set(child, stopped); }
    return stopped;
  };
  const database = await messagingFixture(undefined, { maxConnections: 10 });
  t.after(() => cleanupBrowserFixture([
    { name: "live browser", run: () => resources.closeNativeBrowser ? resources.closeNativeBrowser() : resources.browser?.close() },
    ...[...services].reverse().map((owned) => ({ name: "live realtime instance", run: () => closeService(owned) })),
    ...[...webChildren].reverse().map((child) => ({ name: "live web process", run: () => closeWeb(child) })),
    { name: "live database fixture", run: () => database.close() },
  ]));
  const password = randomBytes(24).toString("base64url");
  const secret = randomBytes(32).toString("hex");
  const seeded = await seedLocalMessagingFixture({ pool: database.pool, password, baseURL: web.origin, secret });
  const privacy = { cookieFree: true, minimalEvents: true, events: 0 };
  const createdEvents = new Map<string, number>();
  const startRealtime = async () => {
    if (service && !service.isShuttingDown && service.httpServer.listening && service.notifications.listener.isListening()) return;
    if (service && !service.isShuttingDown) await closeService(service);
    if (service) await until(() => !service!.httpServer.listening, "The obsolete live realtime listener did not release its test port.");
    const config = loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: database.connectionString, REALTIME_PORT: realtime.port, REALTIME_ALLOWED_ORIGINS: web.origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60", REALTIME_DB_POOL_MAX: "4", REALTIME_LOG_LEVEL: "error" });
    service = createRealtimeServer(config, logger, {
      store: options.configureRealtimeStore?.(createAuthenticationStore(config, logger)),
      presenceClock: options.presenceClock,
      notificationListenerFactory: filterNotification ? (listenerOptions) => createNotificationListener({
        ...listenerOptions,
        onNotification(notification) {
          const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
          if (parsed.ok && !filterNotification(parsed.event)) return;
          listenerOptions.onNotification(notification);
        },
      }) : undefined,
    });
    services.add(service);
    service.httpServer.prependListener("request", (request) => { if (request.url?.startsWith("/socket.io/")) privacy.cookieFree &&= request.headers.cookie === undefined; });
    service.httpServer.on("upgrade", (request) => { privacy.cookieFree &&= request.headers.cookie === undefined; });
    service.io.on("connection", (socket) => socket.onAnyOutgoing((event, ...args: unknown[]) => {
      privacy.events++;
      if (event === "message:created" && socket.data.userId) createdEvents.set(socket.data.userId, (createdEvents.get(socket.data.userId) ?? 0) + 1);
      const value = args[0];
      const record = !!value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
      const uuid = (item: unknown) => typeof item === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(item);
      const sequence = (item: unknown) => typeof item === "string" && /^[1-9][0-9]{0,18}$/.test(item) && BigInt(item) <= BigInt("9223372036854775807");
      const keys = record ? Object.keys(record).sort().join(",") : "";
      privacy.minimalEvents &&= args.length === 1 && record?.version === 1 && (
        event === "chat:room-message-moderated" && isRoomMessageModerated(value) ||
        event === "chat:notification-withdrawn" && isRoomNotificationWithdrawn(value) ||
        event === "chat:moderation-changed" && isRoomModerationChanged(value) ||
        event === "chat:notification" && isRoomNotificationEvent(value) ||
        event === "chat:notifications-reset" && isRoomNotificationsReset(value) ||
        event === "chat:unread-changed" && isRoomUnreadChangedEvent(value) ||
        event === "message:unread-count-changed" && keys === "version" ||
        event === "message:created" && keys === "conversationId,messageId,sequence,version" && uuid(record?.conversationId) && uuid(record?.messageId) && sequence(record?.sequence) ||
        event === "conversation:read-position-changed" && keys === "conversationId,sequence,version" && uuid(record?.conversationId) && sequence(record?.sequence) ||
        event === "conversation:changed" && keys === "conversationId,version" && (record?.conversationId === null || uuid(record?.conversationId)) ||
        event === "conversation:typing-changed" && isConversationTypingChanged(value) ||
        event === "presence:snapshot" && isPresenceSnapshot(value) ||
        event === "presence:changed" && isPresenceChanged(value) ||
        event === "presence:removed" && isPresenceRemoved(value) ||
        event === "presence:preference" && isPresencePreference(value) ||
        event === "conversation:receipts-changed" && isConversationReceiptsChanged(value) ||
        event === "receipts:preference" && isReceiptPreference(value)
      );
    }));
    await service.listen();
    await until(() => service?.notifications.listener.isListening() === true, "The real PostgreSQL listener did not subscribe.");
    const ready = await fetch(`${realtime.origin}/ready`); assert.equal(ready.status, 200); await ready.arrayBuffer();
  };
  await startRealtime();
  const startWeb = async () => {
    if (resources.child?.exitCode === null && resources.child.signalCode === null) return;
    const webEnvironment: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", DATABASE_URL: database.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: secret, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" };
    delete webEnvironment.WEB_PUSH_VAPID_PRIVATE_KEY; delete webEnvironment.WEB_PUSH_VAPID_SUBJECT; delete webEnvironment.WEB_PUSH_DATABASE_URL;
    delete webEnvironment.RESEND_API_KEY; delete webEnvironment.RESEND_WEBHOOK_SECRET; delete webEnvironment.EMAIL_FROM;
    delete webEnvironment.EMAIL_NOTIFICATION_ADDRESS_HASH_KEY; delete webEnvironment.EMAIL_NOTIFICATION_DATABASE_URL;
    const child = resources.child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], { cwd: root, env: webEnvironment, stdio: ["ignore", "pipe", "pipe"] });
    webChildren.add(child);
    child.stdout?.on("data", () => undefined); child.stderr?.on("data", () => undefined);
    await until(async () => { assert.equal(child?.exitCode, null); try { const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; } catch { return false; } }, "The production web process did not start.");
  };
  await startWeb();
  const executablePath = process.env.MESSAGING_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  const nativeBrowser = options.nativeVisibility ? await launchNativeVisibilityBrowser(executablePath) : undefined;
  if (nativeBrowser) resources.closeNativeBrowser = () => nativeBrowser.close();
  const browser = resources.browser = nativeBrowser?.browser ?? await chromium.launch({ executablePath, headless: true });
  await mkdir(screenshots, { recursive: true });
  const auth = betterAuth(createAuthOptions({ database: database.pool, baseURL: web.origin, secret }));
  const sessionHeaders = async (context: BrowserContext) => new Headers({ cookie: (await context.cookies(web.origin)).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ") });
  const currentSession = async (context: BrowserContext) => auth.api.getSession({ headers: await sessionHeaders(context), query: { disableCookieCache: true } });
  const requireAccount = async (page: Page, key: LocalMessagingAccountKey) => {
    assert(!page.isClosed() && new URL(page.url()).origin === web.origin, "An authenticated live scenario has an unavailable or unexpected-origin page.");
    const session = await currentSession(page.context());
    assert(session?.user.id === seeded.members[key].userId, "The live scenario prerequisite does not have the expected authenticated fixture account.");
    await until(async () => await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).isVisible() && await messagesLink(page).isVisible(), "The expected authenticated fixture interface did not become ready.");
  };
  const observeSignOut = (page: Page) => {
    const completion = Promise.all([
      page.waitForResponse((response) => new URL(response.url()).origin === web.origin && new URL(response.url()).pathname === "/api/auth/sign-out" && response.request().method() === "POST").then((response) => { assert.equal(response.status(), 200, "The actual live sign-out request did not succeed."); }),
      page.waitForURL((url) => url.origin === web.origin && url.pathname === "/account", { waitUntil: "domcontentloaded" }),
    ]).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
    return async () => { const result = await completion; if (!result.ok) throw result.error; };
  };
  const signOutThroughUi = async (page: Page) => {
    const completed = observeSignOut(page);
    await withBrowserCleanup(async () => { await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).click(); await completed(); }, [{ name: "actual live sign-out completion", run: () => completed() }]);
  };
  const authenticate = async (page: Page, key: LocalMessagingAccountKey, options: { destination?: "/dashboard" | "/messages" | "/account#notifications-heading" } = {}) => {
    const ready = await waitForAccountPageReady(page, web);
    assert.equal(await ready.submit.innerText(), "Sign in with email", "Live authentication requires the visible sign-in form.");
    try { await ready.email.fill(seeded.members[key].email); await ready.password.fill(password); }
    catch { throw new Error("The ready live account form could not accept the private fixture credentials."); }
    for (let attempt = 0; attempt < 3; attempt++) {
      const received = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/sign-in/email" && response.request().method() === "POST");
      await ready.submit.click();
      const response = await received;
      if (response.status() === 200) break;
      assert.equal(response.status(), 429);
      const delay = Number(response.headers()["retry-after"] ?? "10");
      await page.waitForTimeout(Math.max(1_000, Math.min(15_000, Number.isFinite(delay) ? delay * 1_000 : 10_000)));
    }
    const destination = new URL(options.destination ?? "/dashboard", web);
    // A completed client transition can precede this waiter and have no new
    // document lifecycle event. The destination, trusted session and visible
    // authenticated interface are the actual sign-in prerequisites.
    await until(() => page.url() === destination.href, "The successful sign-in did not reach its intended destination.", 20_000);
    await requireAccount(page, key);
    if (destination.pathname === "/dashboard") await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
  };
  const restoreAccount = async (page: Page, key: LocalMessagingAccountKey) => {
    assert(!page.isClosed() && new URL(page.url()).origin === web.origin, "The live authentication cleanup cannot recover an unavailable or unexpected-origin page.");
    const session = await currentSession(page.context());
    if (session?.user.id !== seeded.members[key].userId) {
      if (session) await signOutThroughUi(page);
      else if (new URL(page.url()).pathname !== "/account") {
        const signInLink = page.locator("header").getByRole("link", { name: "Sign In", exact: true }); await signInLink.waitFor({ state: "visible" });
        await Promise.all([page.waitForURL((url) => url.origin === web.origin && url.pathname === "/account", { waitUntil: "domcontentloaded" }), signInLink.click()]);
      }
      await authenticate(page, key);
    }
    await requireAccount(page, key);
  };
  const newPage = async (context: BrowserContext) => { const page = await context.newPage(); page.setDefaultTimeout(20_000); const statistics = observe(page); return { page, statistics }; };
  const signIn = async (key: LocalMessagingAccountKey, prepare?: (page: Page) => Promise<void>) => {
    assert(browser); const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); let authenticated = false;
    return withBrowserCleanup(async () => { const observed = await newPage(context); await prepare?.(observed.page); await authenticate(observed.page, key); authenticated = true; return { context, ...observed }; }, [{ name: "failed live sign-in context", run: () => authenticated ? undefined : context.close() }]);
  };
  const resolver = createMessagingActorResolver((headers) => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const actor = async (context: BrowserContext) => resolver(await sessionHeaders(context));
  const send = async (context: BrowserContext, body: string, conversationId = seeded.conversations.maths) => {
    const response = await context.request.post(`${web.origin}/api/messaging/conversations/${conversationId}/messages`, { headers: { Origin: web.origin, "Sec-Fetch-Site": "same-origin" }, data: { body, clientMessageId: randomUUID() } });
    assert.equal(response.status(), 201);
    const value: unknown = await response.json();
    assert(value && typeof value === "object" && "message" in value && value.message && typeof value.message === "object" && "id" in value.message && typeof value.message.id === "string" && "sequence" in value.message && typeof value.message.sequence === "string");
    return { id: value.message.id, sequence: value.message.sequence };
  };
  const create = async (context: BrowserContext, subject: string, body: string) => {
    const response = await context.request.post(`${web.origin}/api/messaging/conversations`, { headers: { Origin: web.origin, "Sec-Fetch-Site": "same-origin" }, data: { tutorUserId: seeded.members.tutor.userId, subject, initialMessage: body, clientMessageId: randomUUID() } });
    assert.equal(response.status(), 201);
    const value: unknown = await response.json(); assert(value && typeof value === "object" && "conversation" in value && value.conversation && typeof value.conversation === "object" && "id" in value.conversation && typeof value.conversation.id === "string"); return value.conversation.id;
  };
  return { ...database, ...seeded, web, realtime, privacy, createdEvents, signIn, authenticate, requireAccount, restoreAccount, observeSignOut, signOutThroughUi, newPage, actor, send, create, startWeb, nativeVisibilityDiagnostics: () => nativeBrowser?.getDiagnostics(), async stopWeb() { if (resources.child) await closeWeb(resources.child); }, service: () => { assert(service); return service; }, async stopRealtime() { assert(service); await closeService(service); }, startRealtime };
}
export async function displayHistory(page: Page, newest: string) {
  const list = page.getByRole("list", { name: "Conversation messages", exact: true });
  await list.getByText(newest, { exact: true }).waitFor({ state: "attached" });
  const history = page.locator('[aria-label="Message history"]');
  await page.bringToFront(); await history.scrollIntoViewIfNeeded(); await history.evaluate((node) => { node.scrollTop = 0; });
  for (let step = 0; step < 90; step++) {
    await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
    if (await history.evaluate((node) => { const ended = node.scrollTop + node.clientHeight >= node.scrollHeight - 2; node.scrollTop += Math.max(80, node.clientHeight * 0.5); return ended; })) return;
  }
  assert.fail("The fictional message history could not be displayed completely.");
}
/** Fresh direct-conversation SETUP only, before any quiet-period fingerprint.
 * The browser's actual retained body IDs are mapped to their persisted author;
 * previews, sockets, outgoing copies and unreceived sequence gaps never count.
 */
export async function settleInitialAppliedDelivery(environment: Awaited<ReturnType<typeof fixture>>, member: { page: Page; context: BrowserContext }, conversationId: string) {
  assert.equal(new URL(member.page.url()).searchParams.get("conversation"), conversationId);
  const appliedIds = await historyList(member.page).locator("li[data-message-id]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.messageId!));
  assert(appliedIds.length > 0 && appliedIds.length <= 300 && new Set(appliedIds).size === appliedIds.length && appliedIds.every((id) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)), "Initial delivery setup did not observe a bounded actual body window.");
  const identity = getMessagingActorIdentity(await environment.actor(member.context));
  let incoming = 0; let available = false;
  await until(async () => {
    const result = await environment.pool.query<{ available: boolean; mapped: number; incoming: number; uncovered: number; erroneouslyCovered: number }>(`WITH own AS (
        SELECT id FROM messaging_identity WHERE "userId"=$1
      ), scope AS (
        SELECT c.id,c."receiptPolicyGeneration",(${receiptConversationEligibilitySql("$1", "c")}) IS TRUE AND EXISTS(SELECT 1 FROM "session" WHERE id=$4 AND "userId"=$1 AND "expiresAt">clock_timestamp()) AS available
        FROM conversation c WHERE c.id=$2
      ), bodies AS (
        SELECT m.id,m.sequence,m."senderIdentityId"=(SELECT id FROM own) AS own
        FROM message m WHERE m."conversationId"=$2 AND m.id=ANY($3::uuid[])
      ) SELECT scope.available,(SELECT count(*)::integer FROM bodies) AS mapped,
        (SELECT count(*)::integer FROM bodies WHERE NOT own) AS incoming,
        (SELECT count(*)::integer FROM bodies WHERE NOT own AND NOT(COALESCE(receipt."policyGeneration"=scope."receiptPolicyGeneration" AND receipt."deliveredRanges" @> bodies.sequence,false))) AS uncovered,
        (SELECT count(*)::integer FROM message m WHERE m."conversationId"=scope.id AND m."senderIdentityId"<>(SELECT id FROM own) AND NOT(m.id=ANY($3::uuid[]))
          AND receipt."policyGeneration"=scope."receiptPolicyGeneration" AND receipt."deliveredRanges" @> m.sequence) AS "erroneouslyCovered"
      FROM scope LEFT JOIN conversation_receipt receipt ON receipt."conversationId"=scope.id AND receipt."identityId"=(SELECT id FROM own)`, [identity.userId, conversationId, appliedIds, identity.sessionId]);
    const row = result.rows[0]; assert(row && row.mapped === appliedIds.length, "Initial delivery setup used a body outside the current authoritative conversation.");
    available = row.available; incoming = row.incoming;
    assert.equal(row.erroneouslyCovered, 0, "Initial delivery progress invented coverage for an incoming body outside the applied window.");
    return !available || row.uncovered === 0;
  }, "The actual initial incoming body application did not finish its current-policy delivery acknowledgement.");
  return { available, appliedIncomingBodies: incoming, acknowledged: available && incoming > 0 };
}
export const historyList = (page: Page) => page.getByRole("list", { name: "Conversation messages", exact: true });
export const historyRegion = (page: Page) => page.locator('[aria-label="Message history"]');
export const conversationRow = (page: Page, id: string) => page.getByRole("list", { name: "Conversations", exact: true }).locator(`button[data-conversation-id="${id}"]`);
export async function workspace(page: Page) {
  if (new URL(page.url()).pathname !== "/messages") await messagesLink(page).click();
  await page.waitForURL(/\/messages(?:\?|$)/);
}
export async function choose(page: Page, id: string, subject: string) {
  await workspace(page);
  const back = page.getByRole("button", { name: "Back to messages", exact: true });
  if (await back.isVisible()) await back.click();
  await conversationRow(page, id).click();
  await until(() => new URL(page.url()).searchParams.get("conversation") === id, "Conversation selection did not update the URL.");
  await page.getByRole("heading", { name: subject, exact: true }).waitFor();
}
export async function orderedHistory(page: Page, expected?: readonly { id: string; sequence: string }[]) {
  const items = await historyList(page).locator("li[data-message-id][data-message-sequence]").evaluateAll((nodes) => nodes.map((node) => ({ id: (node as HTMLElement).dataset.messageId!, sequence: (node as HTMLElement).dataset.messageSequence! })));
  assert(items.length > 0);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length, "A live message was rendered more than once.");
  for (let index = 1; index < items.length; index++) assert(BigInt(items[index].sequence) > BigInt(items[index - 1].sequence), "History is not in authoritative sequence order.");
  if (expected) assert.deepEqual(items, expected);
  return items;
}
export async function draftSelection(page: Page, value: string) {
  const composer = page.getByRole("textbox", { name: "Write a reply", exact: true });
  await composer.fill(value); await composer.focus();
  await composer.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(7, 22));
  return () => assertDraftSelectionState(composer, value, "The authorized draft body changed.");
}
async function assertDraftSelectionState(editor: Locator, expected: string, bodyFailure: string) {
  let snapshot: { authorized: boolean; matchesBody: boolean; focused: boolean; start: number; end: number } | undefined;
  await until(async () => {
    const current = await editor.evaluate((node, body) => {
      const input = node as HTMLTextAreaElement;
      const checkingAccess = [...document.querySelectorAll('[role="status"]')].some((status) => status.getClientRects().length > 0 && status.textContent?.includes("Checking conversation access"));
      return { authorized: !input.readOnly && !input.disabled && !checkingAccess && input.value === body, matchesBody: input.value === body, focused: node === document.activeElement, start: input.selectionStart, end: input.selectionEnd };
    }, expected).catch(() => null);
    if (!current?.authorized) return false;
    snapshot = current; return true;
  }, "The retained draft did not finish its actual editable authorized state before its continuity snapshot.");
  assert(snapshot); assert(snapshot.matchesBody, bodyFailure);
  // Focus/caret are asserted once from that same observation, never polled.
  assert.deepEqual({ focused: snapshot.focused, start: snapshot.start, end: snapshot.end }, { focused: true, start: 7, end: 22 });
}
export async function visibleAnchor(page: Page, preferredId?: string) {
  return historyRegion(page).evaluate((node, id) => {
    const top = node.getBoundingClientRect().top;
    const item = [...node.querySelectorAll<HTMLElement>("li[data-message-id]")].find((element) => id ? element.dataset.messageId === id : (element.querySelector("[data-message-content]") ?? element.querySelector("article") ?? element).getBoundingClientRect().bottom > top + 5);
    if (!item) return null;
    return { id: item.dataset.messageId!, offset: (item.querySelector("[data-message-content]") ?? item.querySelector("article") ?? item).getBoundingClientRect().top - top };
  }, preferredId);
}
export async function bottom(page: Page) {
  await historyRegion(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
}
export async function frames(page: Page) {
  await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
}
export async function bounded<Result>(operation: Promise<Result>, description: string, timeout = 10_000): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(description)), timeout); })]); }
  finally { clearTimeout(timer); }
}
export async function holdResponses(page: Page, pattern: string, status: number, accepts: (request: BrowserRequest) => boolean = () => true) {
  let release!: () => void; let held = 0; let settled = 0;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const handler = async (route: Route) => {
    if (!accepts(route.request())) return route.continue();
    const response = await route.fetch();
    if (response.status() !== status) { await route.fulfill({ response }).catch(() => undefined); return; }
    held++;
    await gate;
    try { await route.fulfill({ response }); } catch { /* Cancellation is an expected privacy fence. */ }
    finally { settled++; }
  };
  await page.route(pattern, handler);
  return { release, wait: () => until(() => held > 0, "The real authenticated response was not intercepted."), async completed() { await until(() => settled === held, "Held response handlers did not settle."); await frames(page); }, async dispose() { release(); await page.unroute(pattern, handler); } };
}
export async function absentConversation(page: Page, id: string, subject: string, body: string, draft: string) {
  await until(async () => new URL(page.url()).searchParams.get("conversation") !== id && await page.getByText(body, { exact: true }).count() === 0 && await page.getByRole("heading", { name: subject, exact: true, includeHidden: true }).count() === 0 && await page.locator("textarea").evaluateAll((nodes, value) => nodes.every((node) => (node as HTMLTextAreaElement).value !== value), draft), "Confirmed access loss retained a URL, private history, heading or draft, including hidden route DOM.");
}
export async function enterDraft(page: Page, body: string) {
  const editor = page.getByRole("textbox", { name: "Write a reply", exact: true });
  await editor.waitFor();
  try { await editor.fill(body); } catch { throw new Error("The reply editor could not accept the fictional draft fixture."); }
  return editor;
}
export async function retainDraftState(page: Page, body: string) {
  const editor = await enterDraft(page, body); await editor.focus();
  await editor.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(7, 22));
  return () => assertDraftSelectionState(editor, body, "An unrelated authorized draft changed.");
}
export function draftAccessResponse(value: unknown): MessagingDraftAccessResponse {
  assert(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).join(",") === "items" && "items" in value && Array.isArray(value.items), "Draft access returned an invalid response envelope.");
  assert(value.items.length <= 20, "Draft access returned an unbounded batch.");
  const items = value.items.map((item: unknown) => {
    assert(item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).sort().join(",") === "canRead,conversationId,readAccessGeneration", "Draft access returned unnecessary or private fields.");
    assert("conversationId" in item && typeof item.conversationId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(item.conversationId), "Draft access returned an invalid identifier.");
    assert("canRead" in item && typeof item.canRead === "boolean" && "readAccessGeneration" in item, "Draft access returned an invalid permission decision.");
    const generation = item.readAccessGeneration;
    assert(generation === null || typeof generation === "string" && /^(0|[1-9][0-9]{0,18})$/.test(generation) && BigInt(generation) <= BigInt("9223372036854775807"), "Draft access returned an invalid generation.");
    assert(item.canRead ? generation !== null : generation === null, "An inaccessible conversation exposed a generation.");
    return { conversationId: item.conversationId, canRead: item.canRead, readAccessGeneration: generation };
  });
  assert(new Set(items.map((item) => item.conversationId)).size === items.length, "Draft access duplicated a conversation decision.");
  return { items };
}
export async function authoritativeDraftAccess(context: BrowserContext, origin: string, conversationIds: readonly string[]) {
  const response = await context.request.post(`${origin}/api/messaging/draft-access`, { headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" }, data: { conversationIds } });
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store"));
  return draftAccessResponse(await response.json());
}
export async function authorizedDraft(page: Page, expected: string) {
  const editor = page.getByRole("textbox", { name: "Write a reply", exact: true });
  await until(async () => editor.evaluate((node, body) => { const input = node as HTMLTextAreaElement; return !input.readOnly && !input.disabled && input.value === body; }, expected).catch(() => false), "The draft did not recover its exact authorized local state after permission verification.");
  assert(await editor.inputValue() === expected, "The authorized draft did not retain its expected local state.");
}
export async function draftAbsent(page: Page, values: readonly string[]) {
  assert(await page.locator("textarea").evaluateAll((nodes, forbidden) => nodes.every((node) => !forbidden.includes((node as HTMLTextAreaElement).value)), values), "A quarantined or discarded draft is still exposed in a textarea.");
}
export async function observeDraftResponses(page: Page, options: { holdFirst?: boolean; holdBeforeFetch?: boolean; failFirst?: boolean; holdDeniedConversationId?: string; onResult?(result: MessagingDraftAccessResponse): void } = {}) {
  const pattern = "**/api/messaging/draft-access";
  let release!: () => void; let requested = 0; let held = false; let delivered = 0; let failures = 0;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    const ordinal = ++requested;
    if (options.failFirst && ordinal === 1) { failures++; await route.abort("connectionreset"); return; }
    if (options.holdBeforeFetch) { held = true; await gate; }
    const actual = await route.fetch({ timeout: 10_000 }); assert.equal(actual.status(), 200);
    let value: unknown;
    try { value = await bounded(actual.json(), "The actual draft access response did not complete."); } catch { throw new Error("The actual draft access response could not be validated."); }
    const result = draftAccessResponse(value); options.onResult?.(result);
    if (options.holdFirst && ordinal === (options.failFirst ? 2 : 1) || options.holdDeniedConversationId && result.items.some((item) => item.conversationId === options.holdDeniedConversationId && !item.canRead)) { held = true; await gate; }
    await route.fulfill({ response: actual }).catch(() => undefined); delivered++;
  };
  await page.route(pattern, handler);
  return { release, requested: () => requested, failures: () => failures, delivered: () => delivered, isHeld: () => held, wait: () => until(() => held, "The real draft permission response was not held."), async dispose() { release(); await bounded(page.unroute(pattern, handler), "The draft permission interception did not clean up."); } };
}

