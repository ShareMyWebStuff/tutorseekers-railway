import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { Pool } from "pg";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { Logger } from "../../realtime/src/logger.js";

const quietLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const repositoryRoot = resolve(__dirname, "../..");

function testDatabaseURL(): string {
  const value = process.env.REALTIME_TEST_DATABASE_URL;
  assert(value, "Set REALTIME_TEST_DATABASE_URL to a disposable local tutorseekers_realtime_test database.");
  assert.notEqual(process.env.NODE_ENV, "production", "Browser database fixtures cannot run in production.");
  for (const name of ["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]) {
    assert(!process.env[name], "Browser database fixtures cannot run on Railway.");
  }
  const url = new URL(value);
  assert(["postgres:", "postgresql:"].includes(url.protocol));
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/tutorseekers_realtime_test");
  assert.equal(url.search, "", "Explicit test URLs cannot override database connection properties.");
  assert.equal(url.hash, "");
  return value;
}

function localOrigin(name: string): URL {
  const configured = process.env[name];
  assert(configured, `Set ${name} to the explicitly reserved local test origin.`);
  const url = new URL(configured);
  assert.equal(url.protocol, "http:");
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(url.port, "Browser test origins must specify a reserved port.");
  assert.equal(url.pathname, "/");
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
  assert(!url.username && !url.password);
  return url;
}

async function waitUntil(condition: () => boolean | Promise<boolean>, description: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    assert(Date.now() < deadline, description);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

async function fixture(t: TestContext) {
  const connectionString = testDatabaseURL();
  const web = localOrigin("REALTIME_BROWSER_WEB_URL");
  const realtime = localOrigin("REALTIME_BROWSER_REALTIME_URL");
  assert.notEqual(web.origin, realtime.origin);
  assert.notEqual(web.hostname, realtime.hostname, "Use different loopback hostnames so browser WebSocket requests cannot automatically include the web host's cookies.");
  const schema = `realtime_browser_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const scoped = new URL(connectionString);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: scoped.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const resources: { webProcess?: ChildProcess; browser?: Browser } = {};
  const transportPrivacy = { httpCookiesAbsent: true, websocketCookiesAbsent: true, configuredOriginMatches: true, upgrades: 0 };
  const lifecycle: { event: string; transport: string; reason?: string; at: number; connections: number }[] = [];
  const started = Date.now();
  let service: ReturnType<typeof createRealtimeServer> | undefined;
  t.after(async () => {
    await resources.browser?.close();
    await service?.close();
    await stopChild(resources.webProcess);
    await pool.end();
    assert.match(schema, /^realtime_browser_[a-f0-9]{32}$/);
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });

  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
  for (const name of ["001_auth.sql", "002_account_onboarding.sql", "003_default_tutor_accounts.sql", "004_realtime_auth_tickets.sql", "005_realtime_notifications.sql", "006_messaging_foundations.sql", "007_messaging_api_limits.sql", "008_unread_refresh_rate_limit.sql", "009_messaging_unread_access_notifications.sql", "010_messaging_reply_permission_notifications.sql", "011_messaging_read_access_generations.sql"]) {
    await pool.query(await readFile(resolve(repositoryRoot, "db/migrations", name), "utf8"));
  }
  const startRealtime = async () => {
    service = createRealtimeServer(loadRealtimeConfig({
      NODE_ENV: "test",
      DATABASE_URL: scoped.toString(),
      REALTIME_PORT: realtime.port,
      REALTIME_ALLOWED_ORIGINS: web.origin,
      REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60",
      REALTIME_LOG_LEVEL: "error",
    }), quietLogger);
    service.httpServer.prependListener("request", (request) => {
      if (request.url?.startsWith("/socket.io/")) { transportPrivacy.httpCookiesAbsent &&= request.headers.cookie === undefined; transportPrivacy.configuredOriginMatches &&= request.headers.host === realtime.host; }
    });
    service.httpServer.on("upgrade", (request) => {
      transportPrivacy.upgrades++;
      transportPrivacy.configuredOriginMatches &&= request.headers.host === realtime.host;
      transportPrivacy.websocketCookiesAbsent &&= request.headers.cookie === undefined;
    });
    const reasons = new Set(["client namespace disconnect", "server namespace disconnect", "server shutting down", "transport close", "transport error", "ping timeout", "parse error", "forced close"]);
    const note = (event: string, transport: string, reason?: string) => {
      lifecycle.push({ event, transport, ...(reason ? { reason: reasons.has(reason) ? reason : "other" } : {}), at: Date.now() - started, connections: service?.io.sockets.sockets.size ?? 0 });
      if (lifecycle.length > 32) lifecycle.shift();
    };
    service.io.on("connection", (socket) => {
      note("connected", socket.conn.transport.name);
      socket.conn.on("upgrade", () => note("upgraded", socket.conn.transport.name));
      socket.on("disconnect", (reason) => note("disconnected", socket.conn.transport.name, reason));
    });
    await service.listen();
    await waitUntil(() => service?.notifications.listener.isListening() === true, "The test PostgreSQL listener did not subscribe.");
  };
  await startRealtime();
  const webProcess = resources.webProcess = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: scoped.toString(),
      BETTER_AUTH_URL: web.origin,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Drain operational output without retaining server responses or secrets.
  webProcess.stdout?.on("data", () => undefined);
  webProcess.stderr?.on("data", () => undefined);
  await waitUntil(async () => {
    assert.equal(webProcess?.exitCode, null, "The browser-test web process exited during startup.");
    try {
      const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) });
      await response.text();
      return response.status === 200;
    } catch { return false; }
  }, "The production Next.js test process did not become ready.");
  const browser = resources.browser = await chromium.launch({
    executablePath: process.env.REALTIME_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true,
  });
  const currentService = () => {
    assert(service);
    return service;
  };
  return {
    browser, web, realtime, pool, transportPrivacy, lifecycle, service: currentService,
    async restartRealtime() { await service?.close(); await startRealtime(); },
    async stopRealtime() { await service?.close(); },
  };
}

type NetworkStatistics = {
  sessionRequests: number;
  ticketRequests: number;
  pollingRequests: number;
  websocketConnections: number;
  websocketClosures: number;
  emptyTicketBodies: boolean;
  uncachedTicketResponses: boolean;
  ticketsAbsentFromURLs: boolean;
  pageErrors: number;
  ticketStatuses: Record<string, number>;
  unreadStatuses: Record<string, number>;
  sessionStatuses: Record<string, number>;
  signupStatuses: Record<string, number>;
};

function observe(context: BrowserContext, realtime: URL): NetworkStatistics {
  const statistics: NetworkStatistics = { sessionRequests: 0, ticketRequests: 0, pollingRequests: 0, websocketConnections: 0, websocketClosures: 0, emptyTicketBodies: true, uncachedTicketResponses: true, ticketsAbsentFromURLs: true, pageErrors: 0, ticketStatuses: {}, unreadStatuses: {}, sessionStatuses: {}, signupStatuses: {} };
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/auth/get-session") statistics.sessionRequests++;
    if (url.pathname === "/api/realtime/ticket") {
      statistics.ticketRequests++;
      statistics.emptyTicketBodies &&= request.postData() === null;
    }
    if (url.host === realtime.host && url.pathname.startsWith("/socket.io/")) {
      statistics.pollingRequests += Number(url.searchParams.get("transport") === "polling");
      statistics.ticketsAbsentFromURLs &&= !url.searchParams.has("ticket");
    }
  });
  context.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/auth/sign-up/email") { const status = String(response.status()); statistics.signupStatuses[status] = (statistics.signupStatuses[status] ?? 0) + 1; }
    if (new URL(response.url()).pathname === "/api/auth/get-session") { const status = String(response.status()); statistics.sessionStatuses[status] = (statistics.sessionStatuses[status] ?? 0) + 1; }
    if (new URL(response.url()).pathname === "/api/messaging/unread-count") { const status = String(response.status()); statistics.unreadStatuses[status] = (statistics.unreadStatuses[status] ?? 0) + 1; }
    if (new URL(response.url()).pathname === "/api/realtime/ticket") {
      const status = String(response.status()); statistics.ticketStatuses[status] = (statistics.ticketStatuses[status] ?? 0) + 1;
      statistics.uncachedTicketResponses &&= response.headers()["cache-control"]?.includes("no-store") === true;
    }
  });
  context.on("page", (page) => {
    page.on("pageerror", () => { statistics.pageErrors++; });
    page.on("websocket", (socket) => {
      statistics.websocketConnections++;
      socket.on("close", () => { statistics.websocketClosures++; });
      statistics.ticketsAbsentFromURLs &&= !new URL(socket.url()).searchParams.has("ticket");
    });
  });
  return statistics;
}

async function observeBrowserLifecycle(context: BrowserContext) {
  await context.addInitScript(() => {
    const events: { event: string; online: boolean; at: number }[] = [];
    Reflect.set(window, "__realtimeBrowserLifecycle", events);
    for (const event of ["online", "offline", "pageshow", "pagehide"]) window.addEventListener(event, () => {
      events.push({ event, online: navigator.onLine, at: Math.round(performance.now()) });
      if (events.length > 16) events.shift();
    });
  });
}

async function browserLifecycle(context: BrowserContext) {
  return Promise.all(context.pages().filter((page) => !page.isClosed()).map((page) => page.evaluate(() => {
    const events: unknown = Reflect.get(window, "__realtimeBrowserLifecycle");
    return { online: navigator.onLine, visibility: document.visibilityState, events };
  })));
}

async function withOfflineBrowser<Result>(context: BrowserContext, operation: () => Promise<Result>): Promise<Result> {
  try { await context.setOffline(true); return await operation(); }
  finally { await context.setOffline(false); }
}

async function register(page: Page, web: URL, email: string, password: string): Promise<void> {
  await page.goto(`${web.origin}/account?mode=register`);
  await page.getByLabel("Name", { exact: true }).fill("Disposable browser member");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account with email", exact: true }).click();
  await page.waitForURL(`${web.origin}/dashboard`);
}

async function signIn(page: Page, web: URL, email: string, password: string): Promise<void> {
  await page.goto(`${web.origin}/account`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in with email", exact: true }).click();
  await page.waitForURL(`${web.origin}/dashboard`);
}

test("real browser authenticated realtime lifecycle", { timeout: 150_000 }, async (t) => {
  const environment = await fixture(t);
  const primary = await environment.browser.newContext();
  await observeBrowserLifecycle(primary);
  const primaryStatistics = observe(primary, environment.realtime);
  const page = await primary.newPage();
  const secondary = await environment.browser.newContext();
  await observeBrowserLifecycle(secondary);
  const secondaryStatistics = observe(secondary, environment.realtime);
  const device = await secondary.newPage();
  const account = { email: `${randomUUID()}@example.test`, password: randomBytes(24).toString("base64url"), userId: "" };
  const secondAccount = { email: `${randomUUID()}@example.test`, password: randomBytes(24).toString("base64url"), userId: "" };
  let secondTab: Page;
  let firstSocketId = "";
  t.diagnostic(JSON.stringify({ engine: "chromium", browserVersion: environment.browser.version() }));

  await t.test("anonymous rendering makes no ticket or Socket.IO connection", async () => {
    await page.goto(`${environment.web.origin}/account`);
    await page.locator("header").getByRole("link", { name: "Sign In", exact: true }).waitFor();
    assert.equal(primaryStatistics.ticketRequests, 0);
    assert.equal(primaryStatistics.pollingRequests, 0);
    assert.equal(primaryStatistics.websocketConnections, 0);
    assert.equal(environment.service().io.sockets.sockets.size, 0);
  });

  await t.test("real UI authentication opens one cookie-free cross-origin connection and upgrades", async () => {
    await register(page, environment.web, account.email, account.password);
    account.userId = (await environment.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email=$1', [account.email])).rows[0].id;
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 1, "The signed-in browser did not authenticate its realtime connection.");
    const socket = [...environment.service().io.sockets.sockets.values()][0];
    assert(socket);
    firstSocketId = socket.id;
    await waitUntil(() => socket.conn.transport.name === "websocket", "The browser polling connection did not upgrade to WebSocket.");
    assert.equal(environment.transportPrivacy.configuredOriginMatches, true, "The production build's public realtime origin must match REALTIME_BROWSER_REALTIME_URL; use the corresponding different web hostname.");
    assert.equal(primaryStatistics.ticketRequests, 1);
    assert(primaryStatistics.pollingRequests > 0);
    assert(primaryStatistics.websocketConnections > 0);
    assert.equal(socket.request.headers.cookie, undefined, "The separate realtime hostname must not receive the web host's cookies.");
  });

  await t.test("client-side navigation preserves the socket and does not request a new ticket", async () => {
    const tickets = primaryStatistics.ticketRequests;
    await page.getByRole("link", { name: "About us", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/about`);
    await page.getByRole("link", { name: "Help", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/help`);
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/dashboard`);
    assert.equal(environment.service().connections.getUserConnectionCount(account.userId), 1);
    assert(environment.service().io.sockets.sockets.has(firstSocketId));
    assert.equal(primaryStatistics.ticketRequests, tickets);
  });

  await t.test("two tabs and an independent authenticated device remain separate connections", async () => {
    secondTab = await primary.newPage();
    await secondTab.goto(`${environment.web.origin}/dashboard`);
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 2, "The second authenticated tab did not connect.");
    await signIn(device, environment.web, account.email, account.password);
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "The independent browser profile did not connect.");
    const sessions = new Set([...environment.service().io.sockets.sockets.values()].map((socket) => socket.data.sessionId));
    assert.equal(sessions.size, 2);
    assert.equal(primaryStatistics.ticketRequests, 2);
    assert.equal(secondaryStatistics.ticketRequests, 1);
  });

  await t.test("a server interruption obtains a fresh ticket and replaces only the interrupted socket", async () => {
    const before = primaryStatistics.ticketRequests;
    assert.equal(environment.service().connections.disconnectSocket(firstSocketId), 1);
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "The interrupted browser did not reconnect with a fresh ticket.");
    assert(!environment.service().io.sockets.sockets.has(firstSocketId));
    assert.equal(primaryStatistics.ticketRequests, before + 1);
  });

  await t.test("offline and online transitions replace both tab connections with fresh tickets", async () => {
    const before = primaryStatistics.ticketRequests;
    const priorTransports = [...environment.service().io.sockets.sockets.values()].map((socket) => socket.conn.transport.name);
    await withOfflineBrowser(primary, async () => {
      try { await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 1, "Offline browser tabs did not release their realtime connections."); }
      catch (error) {
        t.diagnostic(JSON.stringify({ phase: "offline-release", expectedConnections: 1, actualConnections: environment.service().connections.getUserConnectionCount(account.userId), totalConnections: environment.service().io.sockets.sockets.size,
          pages: await browserLifecycle(primary), primaryNetwork: primaryStatistics, secondaryNetwork: secondaryStatistics, lifecycle: environment.lifecycle }));
        throw error;
      }
    });
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "Online browser tabs did not restore independent connections.");
    assert.equal(primaryStatistics.ticketRequests, before + 2);
    t.diagnostic(JSON.stringify({ phase: "offline-online-complete", priorTransports, actualConnections: environment.service().connections.getUserConnectionCount(account.userId), freshTickets: primaryStatistics.ticketRequests - before, pages: await browserLifecycle(primary) }));
  });

  await t.test("an assertion failing while offline restores authenticated HTTP and fresh tab connections", async () => {
    const before = primaryStatistics.ticketRequests;
    const expectedFailure = new assert.AssertionError({ message: "Controlled offline cleanup assertion" });
    await assert.rejects(withOfflineBrowser(primary, async () => {
      const states = await browserLifecycle(primary);
      assert(states.length === 2 && states.every((state) => state.online === false));
      throw expectedFailure;
    }), (error: unknown) => error === expectedFailure);
    const session = await page.evaluate(async () => {
      const response = await fetch("/api/auth/get-session", { cache: "no-store", credentials: "same-origin" });
      const value: unknown = await response.json();
      const authenticated = !!value && typeof value === "object" && "user" in value && !!value.user && typeof value.user === "object" && "id" in value.user && typeof value.user.id === "string" && value.user.id.length > 0 &&
        "session" in value && !!value.session && typeof value.session === "object" && "id" in value.session && typeof value.session.id === "string" && value.session.id.length > 0;
      return { status: response.status, online: navigator.onLine, authenticated };
    });
    assert.deepEqual(session, { status: 200, online: true, authenticated: true });
    assert((await browserLifecycle(primary)).every((state) => state.online));
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "Forced offline failure cleanup did not recover both tab connections.");
    assert.equal(primaryStatistics.ticketRequests, before + 2);
    t.diagnostic(JSON.stringify({ phase: "forced-offline-cleanup", expectedAssertionObserved: true, authenticatedHttpStatus: session.status, actualConnections: 3, freshTickets: primaryStatistics.ticketRequests - before }));
  });

  await t.test("the website remains functional during realtime downtime and connections recover", async () => {
    const before = primaryStatistics.ticketRequests + secondaryStatistics.ticketRequests;
    await environment.stopRealtime();
    try {
      await page.getByRole("link", { name: "About us", exact: true }).click();
      await page.waitForURL(`${environment.web.origin}/about`);
      await page.getByRole("heading", { name: "About us", exact: true }).waitFor();
      await waitUntil(() => primaryStatistics.ticketRequests + secondaryStatistics.ticketRequests > before, "A disconnected authenticated browser did not request replacement authentication.");
    } finally { await environment.restartRealtime(); }
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "Authenticated browsers did not recover after realtime restarted.");
  });

  await t.test("failed navbar sign-out suspends delivery before the response and recovers the valid session", async () => {
    let releaseResponse: () => void = () => undefined;
    const released = new Promise<void>((resolveRelease) => { releaseResponse = resolveRelease; });
    let requestSeen = false;
    await page.route("**/api/auth/sign-out", async (route) => {
      requestSeen = true;
      await released;
      await route.fulfill({ status: 503, contentType: "application/json", body: '{"message":"Temporary test failure"}' });
    });
    try {
      await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).click();
      await waitUntil(() => requestSeen && environment.service().connections.getUserConnectionCount(account.userId) === 1, "Sign-out did not immediately close both tab connections while its request was pending.");
      releaseResponse();
      await page.getByText("Sign out failed. Please try again.", { exact: true }).waitFor();
      await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 3, "Failed sign-out did not restore the still-valid session.");
    } finally {
      releaseResponse();
      await page.unroute("**/api/auth/sign-out");
    }
  });

  await t.test("navbar sign-out synchronizes both tabs while preserving an independent device", async () => {
    await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/account`);
    await page.locator("header").getByRole("link", { name: "Sign In", exact: true }).waitFor();
    await secondTab.locator("header").getByRole("link", { name: "Sign In", exact: true }).waitFor();
    await waitUntil(() => environment.service().connections.getUserConnectionCount(account.userId) === 1, "Cross-tab sign-out left an old realtime connection active.");
    await device.locator("header").getByRole("button", { name: "Sign Out", exact: true }).waitFor();
  });

  await t.test("another account connects without reviving the previous account's sockets", async () => {
    await register(page, environment.web, secondAccount.email, secondAccount.password);
    secondAccount.userId = (await environment.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email=$1', [secondAccount.email])).rows[0].id;
    try {
      await waitUntil(() => environment.service().connections.getUserConnectionCount(secondAccount.userId) === 2, "The new account was not synchronized to both browser tabs.");
    } catch {
      assert.equal(environment.service().connections.getUserConnectionCount(secondAccount.userId), 2,
        `The new account was not synchronized to both browser tabs (${JSON.stringify({ sessionRequests: primaryStatistics.sessionRequests, ticketRequests: primaryStatistics.ticketRequests, secondTabSignedIn: await secondTab.locator("header").getByRole("button", { name: "Sign Out", exact: true }).count() })}).`);
    }
    assert.equal(environment.service().connections.getUserConnectionCount(account.userId), 1);
    for (const socket of environment.service().io.sockets.sockets.values()) assert([account.userId, secondAccount.userId].includes(socket.data.userId));
  });

  await t.test("account-controls sign-out closes the new account in both tabs", async () => {
    await page.getByRole("link", { name: "Manage account", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/account`);
    await page.locator("main").getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL(`${environment.web.origin}/account`);
    await page.locator("header").getByRole("link", { name: "Sign In", exact: true }).waitFor();
    await waitUntil(() => environment.service().connections.getUserConnectionCount(secondAccount.userId) === 0, "Account-controls sign-out left a realtime connection active.");
    assert.equal(environment.service().connections.getUserConnectionCount(account.userId), 1);
  });

  await t.test("HTTP polling remains usable when WebSocket upgrades are unavailable", async (pollingTest) => {
    const polling = await environment.browser.newContext();
    pollingTest.after(() => polling.close());
    const statistics = observe(polling, environment.realtime);
    const disconnectReasons: string[] = [];
    const onConnection = (socket: { on(event: "disconnect", callback: (reason: string) => void): unknown }) => { socket.on("disconnect", (reason) => { if (disconnectReasons.length < 16) disconnectReasons.push(reason); }); };
    environment.service().io.on("connection", onConnection);
    pollingTest.after(() => { environment.service().io.off("connection", onConnection); });
    await polling.routeWebSocket("**/socket.io/**", (route) => route.close());
    const pollingPage = await polling.newPage();
    const email = `${randomUUID()}@example.test`;
    await register(pollingPage, environment.web, email, randomBytes(24).toString("base64url"));
    const userId = (await environment.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;
    try { await waitUntil(() => environment.service().connections.getUserConnectionCount(userId) === 1, "The authenticated polling-only browser did not connect."); }
    catch { assert.fail(`Polling fallback failed; safe ticket statuses: ${JSON.stringify(statistics.ticketStatuses)}, unread statuses: ${JSON.stringify(statistics.unreadStatuses)}, session statuses: ${JSON.stringify(statistics.sessionStatuses)}, disconnect categories: ${JSON.stringify(disconnectReasons)}, polling requests: ${statistics.pollingRequests}, ticket requests: ${statistics.ticketRequests}, session requests: ${statistics.sessionRequests}`); }
    const socket = [...environment.service().io.sockets.sockets.values()].find((candidate) => candidate.data.userId === userId);
    assert(socket);
    assert.equal(socket.conn.transport.name, "polling");
    assert.equal(statistics.ticketRequests, 1, `Polling fallback requested multiple tickets; safe ticket statuses: ${JSON.stringify(statistics.ticketStatuses)}, session statuses: ${JSON.stringify(statistics.sessionStatuses)}, unread statuses: ${JSON.stringify(statistics.unreadStatuses)}, disconnect categories: ${JSON.stringify(disconnectReasons)}`);
    assert(statistics.pollingRequests > 0);
    await polling.close();
    await waitUntil(() => environment.service().connections.getUserConnectionCount(userId) === 0, "Closing the polling-only browser did not release its connection.");
  });

  await t.test("committed role changes reconnect with current identity and external session revocation refreshes anonymous authentication", async (roleChange) => {
    const context = await environment.browser.newContext();
    roleChange.after(() => context.close());
    const statistics = observe(context, environment.realtime);
    roleChange.after(() => t.diagnostic(JSON.stringify({ phase: "role-change-authentication", signupStatuses: statistics.signupStatuses, sessionStatuses: statistics.sessionStatuses, ticketStatuses: statistics.ticketStatuses })));
    const memberPage = await context.newPage();
    const email = `${randomUUID()}@example.test`;
    await register(memberPage, environment.web, email, randomBytes(24).toString("base64url"));
    const userId = (await environment.pool.query<{ id: string }>('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;
    const sockets = () => [...environment.service().io.sockets.sockets.values()].filter((candidate) => candidate.data.userId === userId);
    await waitUntil(() => sockets().length === 1, "The disposable role-change browser did not connect.");
    const previousSocketId = sockets()[0].id;
    const before = statistics.ticketRequests;
    await environment.pool.query(`UPDATE "user" SET role='student' WHERE id=$1`, [userId]);
    await waitUntil(() => sockets().length === 1 && sockets()[0].id !== previousSocketId && sockets()[0].data.role === "student", "The role-change signal did not replace the stale browser identity.");
    assert(statistics.ticketRequests > before, "Role-change recovery must request a fresh single-use ticket.");
    assert.equal(statistics.pageErrors, 0);
    assert.equal(environment.service().connections.getUserConnectionCount(account.userId), 1);
    // Reuse this disposable account so the suite respects Better Auth's normal
    // sensitive-endpoint rate limit rather than creating gratuitous signups.
    const trusted = [...environment.service().io.sockets.sockets.values()].find((candidate) => candidate.data.userId === userId);
    assert(trusted);
    await environment.pool.query(`DELETE FROM session WHERE id=$1`, [trusted.data.sessionId]);
    await waitUntil(() => environment.service().connections.getUserConnectionCount(userId) === 0, "The committed external revocation did not close its browser socket.");
    await memberPage.locator("header").getByRole("link", { name: "Sign In", exact: true }).waitFor();
    await memberPage.getByRole("link", { name: "About us", exact: true }).click();
    await memberPage.waitForURL(`${environment.web.origin}/about`);
    assert.equal(statistics.pageErrors, 0);
    assert.equal(environment.service().connections.getUserConnectionCount(account.userId), 1);
  });

  await t.test("browser requests retain no ticket URL/body data and produce no unhandled page errors", () => {
    assert(environment.transportPrivacy.upgrades > 0);
    assert.equal(environment.transportPrivacy.httpCookiesAbsent, true);
    assert.equal(environment.transportPrivacy.websocketCookiesAbsent, true);
    for (const statistics of [primaryStatistics, secondaryStatistics]) {
      assert.equal(statistics.emptyTicketBodies, true);
      assert.equal(statistics.uncachedTicketResponses, true);
      assert.equal(statistics.ticketsAbsentFromURLs, true);
      assert.equal(statistics.pageErrors, 0);
    }
  });
});
