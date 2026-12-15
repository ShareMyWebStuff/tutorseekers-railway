import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { betterAuth } from "better-auth";
import { chromium, type Browser, type BrowserContext, type Page, type Request as BrowserRequest } from "playwright-core";
import { messagingFixture } from "../messaging-test-helpers.js";
import { seedLocalMessagingFixture, type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { Logger } from "../../realtime/src/logger.js";

const root = resolve(__dirname, "../..");
const screenshots = resolve(root, "dist/messaging-live-browser/screenshots");
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const navbarGeometry = new Map<number, { x: number; y: number; width: number; height: number }[]>();

function localOrigin(name: string) {
  const configured = process.env[name];
  assert(configured, `Set ${name} to an explicitly reserved local HTTP origin.`);
  const url = new URL(configured);
  assert(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) && url.port);
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/");
  return url;
}
async function until(condition: () => boolean | Promise<boolean>, description: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (!await condition()) { assert(Date.now() < deadline, description); await new Promise((resolveDelay) => setTimeout(resolveDelay, 30)); }
}
async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null) return;
  const closed = once(child, "exit"); child.kill(); await closed;
}
const badgeName = (count: string) => count === "0" ? "Messages, no unread messages" : `Messages, ${count} unread message${count === "1" ? "" : "s"}`;
const messagesLink = (page: Page) => page.locator("header").getByRole("link", { name: /^Messages/ });
async function badge(page: Page, count: string) {
  await until(async () => await messagesLink(page).getAttribute("aria-label") === badgeName(count), "The navigation badge did not converge to the authoritative unread total.");
  const visible = (await messagesLink(page).locator('[aria-hidden="true"]').last().innerText()).trim();
  assert.equal(visible, BigInt(count) > BigInt(99) ? "99+" : count);
}
async function count(context: BrowserContext, origin: string) {
  const response = await context.request.get(`${origin}/api/messaging/unread-count`);
  assert.equal(response.status(), 200);
  assert(response.headers()["cache-control"]?.includes("no-store"));
  const value: unknown = await response.json();
  assert(value && typeof value === "object" && "unreadMessages" in value && typeof value.unreadMessages === "string" && /^(0|[1-9][0-9]*)$/.test(value.unreadMessages));
  return value.unreadMessages;
}
type Statistics = { unreadRequests: number; active: number; maxActive: number; errors: number; webSockets: number; failures: number };
function observe(page: Page) {
  const statistics: Statistics = { unreadRequests: 0, active: 0, maxActive: 0, errors: 0, webSockets: 0, failures: 0 };
  const pending = new Set<unknown>();
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== "/api/messaging/unread-count") return;
    statistics.unreadRequests++; pending.add(request); statistics.active++; statistics.maxActive = Math.max(statistics.maxActive, statistics.active);
  });
  const finished = (request: BrowserRequest) => { if (pending.delete(request)) statistics.active--; };
  page.on("requestfinished", finished); page.on("requestfailed", finished);
  page.on("response", (response) => { if (new URL(response.url()).pathname === "/api/messaging/unread-count" && response.status() >= 400) statistics.failures++; });
  page.on("pageerror", () => { statistics.errors++; });
  page.on("websocket", () => { statistics.webSockets++; });
  return statistics;
}
async function fixture(t: TestContext) {
  const database = await messagingFixture(undefined, { maxConnections: 10 });
  const web = localOrigin("MESSAGING_BROWSER_WEB_URL");
  const realtime = localOrigin("MESSAGING_BROWSER_REALTIME_URL");
  assert.notEqual(web.hostname, realtime.hostname, "Distinct loopback hostnames keep web cookies off realtime transports.");
  const password = randomBytes(24).toString("base64url");
  const secret = randomBytes(32).toString("hex");
  let service: ReturnType<typeof createRealtimeServer> | undefined;
  const resources: { browser?: Browser; child?: ChildProcess } = {};
  t.after(async () => { await resources.browser?.close(); await service?.close(); await stop(resources.child); await database.close(); });
  const seeded = await seedLocalMessagingFixture({ pool: database.pool, password, baseURL: web.origin, secret });
  const privacy = { cookieFree: true, minimalEvents: true, events: 0 };
  const startRealtime = async () => {
    service = createRealtimeServer(loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: database.connectionString, REALTIME_PORT: realtime.port, REALTIME_ALLOWED_ORIGINS: web.origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60", REALTIME_DB_POOL_MAX: "4", REALTIME_LOG_LEVEL: "error" }), logger);
    service.httpServer.prependListener("request", (request) => { if (request.url?.startsWith("/socket.io/")) privacy.cookieFree &&= request.headers.cookie === undefined; });
    service.httpServer.on("upgrade", (request) => { privacy.cookieFree &&= request.headers.cookie === undefined; });
    service.io.on("connection", (socket) => socket.onAnyOutgoing((event, ...args: unknown[]) => {
      if (event !== "message:unread-count-changed") { privacy.minimalEvents = false; return; }
      privacy.events++;
      const value = args[0];
      privacy.minimalEvents &&= args.length === 1 && !!value && typeof value === "object" && Object.keys(value).length === 1 && "version" in value && value.version === 1;
    }));
    await service.listen();
    await until(() => service?.notifications.listener.isListening() === true, "The real PostgreSQL listener did not subscribe.");
    const ready = await fetch(`${realtime.origin}/ready`); assert.equal(ready.status, 200); await ready.arrayBuffer();
  };
  await startRealtime();
  const child = resources.child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], { cwd: root, env: { ...process.env, NODE_ENV: "production", DATABASE_URL: database.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: secret, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", () => undefined); child.stderr?.on("data", () => undefined);
  await until(async () => { assert.equal(child?.exitCode, null); try { const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; } catch { return false; } }, "The production web process did not start.");
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.MESSAGING_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  await mkdir(screenshots, { recursive: true });
  const authenticate = async (page: Page, key: LocalMessagingAccountKey) => {
    await page.goto(`${web.origin}/account`);
    await page.getByLabel("Email", { exact: true }).fill(seeded.members[key].email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    for (let attempt = 0; attempt < 3; attempt++) {
      const received = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/sign-in/email" && response.request().method() === "POST");
      await page.getByRole("button", { name: "Sign in with email", exact: true }).click();
      const response = await received;
      if (response.status() === 200) break;
      assert.equal(response.status(), 429);
      const delay = Number(response.headers()["retry-after"] ?? "10");
      await page.waitForTimeout(Math.max(1_000, Math.min(15_000, Number.isFinite(delay) ? delay * 1_000 : 10_000)));
    }
    await page.waitForURL(`${web.origin}/dashboard`);
  };
  const newPage = async (context: BrowserContext) => { const page = await context.newPage(); page.setDefaultTimeout(20_000); const statistics = observe(page); return { page, statistics }; };
  const signIn = async (key: LocalMessagingAccountKey) => {
    assert(browser); const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); const observed = await newPage(context); await authenticate(observed.page, key); return { context, ...observed };
  };
  const auth = betterAuth(createAuthOptions({ database: database.pool, baseURL: web.origin, secret }));
  const resolver = createMessagingActorResolver((headers) => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const actor = async (context: BrowserContext) => resolver(new Headers({ cookie: (await context.cookies(web.origin)).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ") }));
  const send = async (context: BrowserContext, body: string) => {
    const response = await context.request.post(`${web.origin}/api/messaging/conversations/${seeded.conversations.maths}/messages`, { headers: { Origin: web.origin, "Sec-Fetch-Site": "same-origin" }, data: { body, clientMessageId: randomUUID() } });
    assert.equal(response.status(), 201);
  };
  return { ...database, ...seeded, web, realtime, privacy, signIn, authenticate, newPage, actor, send, service: () => { assert(service); return service; }, async stopRealtime() { await service?.close(); }, startRealtime };
}
async function displayHistory(page: Page, newest: string) {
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
async function captureNavbar(page: Page, state: string, expected: string) {
  for (const width of [360, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 1000 }); await badge(page, expected);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const bounds = [];
    for (const name of [/^Messages/, /^Lessons$/, /^Sign Out$/]) {
      const element = page.locator("header").getByRole(name.source.includes("Sign Out") ? "button" : "link", { name });
      const box = await element.boundingBox(); assert(box && box.x >= -1 && box.x + box.width <= width + 1); bounds.push(box);
    }
    for (let first = 0; first < bounds.length; first++) for (let second = first + 1; second < bounds.length; second++) {
      const a = bounds[first]; const b = bounds[second];
      assert(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1, "Navigation controls overlap.");
    }
    const initial = navbarGeometry.get(width);
    if (initial) for (let index = 0; index < bounds.length; index++) for (const key of ["x", "y", "width", "height"] as const) assert(Math.abs(bounds[index][key] - initial[index][key]) <= 1, "An unread count change shifted the navigation layout.");
    else navbarGeometry.set(width, bounds);
    await messagesLink(page).focus(); assert(await messagesLink(page).evaluate((node) => node === document.activeElement));
    await page.locator("header").first().screenshot({ path: resolve(screenshots, `navbar-${state}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

test("real unread badges across authenticated tabs, devices, notifications and recovery", { timeout: 300_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student");
  const tutor = await environment.signIn("tutor");
  const device = await environment.signIn("student");
  const second = await environment.newPage(student.context); await second.page.goto(`${environment.web.origin}/dashboard`);
  const studentPages = [student.page, second.page, device.page];
  const statistics = [student.statistics, second.statistics, device.statistics, tutor.statistics];
  let expected = await count(student.context, environment.web.origin);
  const tutorInitial = await count(tutor.context, environment.web.origin);
  let newest = "";
  const allStudentBadges = async () => { for (const page of studentPages) await badge(page, expected); };

  await t.test("initial totals belong to each real session and one socket per tab", async () => {
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The authenticated tabs and independent sessions did not connect.");
    const sessions = new Set([...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.student.userId).map((socket) => socket.data.sessionId));
    assert.equal(sessions.size, 2); await allStudentBadges(); await badge(tutor.page, tutorInitial);
    assert(BigInt(expected) > BigInt(1)); assert(statistics.every((item) => item.webSockets === 1));
  });
  await t.test("new messages update Dashboard and all tabs/devices without increasing the sender's total", async () => {
    newest = "A live unread count while the fictional student remains on Dashboard.";
    await environment.send(tutor.context, newest); expected = String(BigInt(expected) + BigInt(1)); await allStudentBadges();
    for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
    await badge(tutor.page, tutorInitial); assert.equal(await count(student.context, environment.web.origin), expected);
  });
  await t.test("a burst converges to exact PostgreSQL totals with bounded single-flight refreshes", async () => {
    const before = statistics.map((item) => item.unreadRequests);
    await Promise.all([1, 2, 3].map((index) => environment.send(tutor.context, `Live burst practice reply ${index}.`)));
    newest = "Live burst practice reply 3."; expected = String(BigInt(expected) + BigInt(3)); await allStudentBadges();
    assert.equal(await count(student.context, environment.web.origin), expected);
    for (let index = 0; index < 3; index++) { assert(statistics[index].unreadRequests - before[index] <= 3); assert.equal(statistics[index].maxActive, 1); }
  });
  await t.test("reading real history lowers all student badges and preserves the independent tutor count", async () => {
    const before = BigInt(expected);
    await messagesLink(student.page).click();
    await student.page.getByRole("button", { name: /GCSE Mathematics tuition/ }).click();
    await displayHistory(student.page, newest);
    const actor = await environment.actor(student.context);
    const repository = createMessagingRepository(environment.pool);
    await until(async () => await repository.getConversationUnreadCount(actor, environment.conversations.maths) === "0", "Displayed history did not persist its read position.");
    expected = await count(student.context, environment.web.origin); assert(BigInt(expected) < before); await allStudentBadges(); await badge(tutor.page, tutorInitial);
  });
  await t.test("live badge updates do not insert history, previews or reorder the inbox", async () => {
    const before = await student.page.getByRole("list", { name: "Conversations", exact: true }).innerText();
    newest = "This new reply updates only the global badge until an explicit conversation refresh.";
    await environment.send(tutor.context, newest); expected = String(BigInt(expected) + BigInt(1)); await allStudentBadges();
    assert.equal(await student.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(newest, { exact: true }).count(), 0);
    assert.equal(await student.page.getByRole("list", { name: "Conversations", exact: true }).innerText(), before);
    await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click(); await displayHistory(student.page, newest);
    const actor = await environment.actor(student.context); const repository = createMessagingRepository(environment.pool);
    await until(async () => await repository.getConversationUnreadCount(actor, environment.conversations.maths) === "0", "The explicit refresh did not enable reading the newly retrieved message.");
    expected = await count(student.context, environment.web.origin); await allStudentBadges();
    await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await student.page.waitForURL(`${environment.web.origin}/dashboard`);
  });
  await t.test("service restart reconciles messages committed while the transport was unavailable", async () => {
    await environment.stopRealtime(); await environment.send(tutor.context, "A fictional reply committed during the realtime service outage."); expected = String(BigInt(expected) + BigInt(1));
    await environment.startRealtime();
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "The browser tabs did not reconnect after service restart.");
    await allStudentBadges(); for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
  });
  await t.test("listener-only recovery repairs missed counts while the same sockets remain established", async () => {
    const service = environment.service(); const socketIds = [...service.io.sockets.sockets.keys()].sort();
    await service.notifications.listener.stop(); assert.equal(service.notifications.listener.isListening(), false);
    const ready = await fetch(`${environment.realtime.origin}/ready`); assert.equal(ready.status, 503); await ready.arrayBuffer();
    await environment.send(tutor.context, "A fictional reply committed while only PostgreSQL LISTEN was unavailable."); expected = String(BigInt(expected) + BigInt(1));
    assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
    service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The PostgreSQL listener did not recover.");
    await allStudentBadges(); assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
  });
  await t.test("offline tabs reconcile after online recovery without a page reload", async () => {
    await student.context.setOffline(true);
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1, "Offline tabs did not release their sockets.");
    await environment.send(tutor.context, "A fictional reply committed while the student's two tabs were offline."); expected = String(BigInt(expected) + BigInt(1));
    await badge(device.page, expected); await student.context.setOffline(false);
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "Online recovery did not reauthenticate both tabs."); await allStudentBadges();
  });
  await t.test("messaging permission changes remove unauthorized totals without refreshing or signing out valid sessions", async () => {
    const before = expected;
    await environment.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [environment.members.tutor.userId]);
    try {
      expected = await count(student.context, environment.web.origin);
      assert(BigInt(expected) < BigInt(before));
      await allStudentBadges();
      assert.equal(environment.service().connections.getUserConnectionCount(environment.members.student.userId), 3);
      for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
    } finally {
      await environment.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [environment.members.tutor.userId]);
      expected = before;
    }
    await allStudentBadges(); assert.equal(await count(student.context, environment.web.origin), expected);
  });
  await t.test("sign-out clears held old totals and a different account never inherits the student's count", async () => {
    let releaseCount!: () => void; let releaseSignOut!: () => void;
    const countGate = new Promise<void>((resolveGate) => { releaseCount = resolveGate; });
    const signOutGate = new Promise<void>((resolveGate) => { releaseSignOut = resolveGate; });
    let countHeld = false; let signOutHeld = false;
    await device.page.route("**/api/messaging/unread-count", async (route) => { const response = await route.fetch(); countHeld = true; await countGate; await route.fulfill({ response }).catch(() => undefined); });
    await device.page.route("**/api/auth/sign-out", async (route) => { signOutHeld = true; await signOutGate; await route.continue().catch(() => undefined); });
    try {
      await environment.send(tutor.context, "A final incoming reply before a fictional account switch."); expected = String(BigInt(expected) + BigInt(1));
      await until(() => countHeld, "The real unread response was not held.");
      await device.page.getByRole("button", { name: "Sign Out", exact: true }).click(); await until(() => signOutHeld, "The sign-out request was not held.");
      await until(async () => await messagesLink(device.page).getAttribute("aria-label") === "Messages, unread count unavailable", "Sign-out did not immediately clear the private badge.");
      releaseCount(); await device.page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
      assert.equal(await messagesLink(device.page).getAttribute("aria-label"), "Messages, unread count unavailable");
      releaseSignOut(); await device.page.waitForURL(`${environment.web.origin}/account`);
    } finally { releaseCount(); releaseSignOut(); await device.page.unroute("**/api/messaging/unread-count"); await device.page.unroute("**/api/auth/sign-out"); }
    await environment.authenticate(device.page, "unrelated"); await badge(device.page, "0");
    await badge(student.page, expected); await badge(second.page, expected);
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 2, "Signing out one independent session disrupted the other student session.");
    await captureNavbar(device.page, "zero", "0");
  });
  await t.test("zero, positive and 99+ badges stay readable at all five widths without changing exact accessible totals", async () => {
    await captureNavbar(student.page, "positive", expected);
    const actor = await environment.actor(tutor.context); const repository = createMessagingRepository(environment.pool);
    const needed = BigInt(100) - BigInt(expected);
    // Prepare a large fictional fixture through the real authenticated server
    // repository. Public HTTP abuse limits remain unchanged.
    for (let index = BigInt(0); index < needed; index++) await repository.sendMessage(actor, { conversationId: environment.conversations.maths, body: `Fictional large-count practice checkpoint ${index + BigInt(1)}.`, clientMessageId: randomUUID() });
    expected = await count(student.context, environment.web.origin); assert(BigInt(expected) >= BigInt(100));
    await badge(student.page, expected); await badge(second.page, expected); await captureNavbar(student.page, "large", expected);
    assert(environment.privacy.cookieFree && environment.privacy.minimalEvents && environment.privacy.events > 0);
    assert(statistics.every((item) => item.errors === 0 && item.maxActive <= 1 && item.failures === 0));
  });
});
