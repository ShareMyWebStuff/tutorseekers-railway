import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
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
type Statistics = { unreadRequests: number; active: number; maxActive: number; errors: number; webSockets: number; failures: number; historyRequests: number; summaryRequests: number; listRequests: number; readRequests: number; historyActive: number; maxHistoryActive: number; statuses: Record<string, number> };
function observe(page: Page) {
  const statistics: Statistics = { unreadRequests: 0, active: 0, maxActive: 0, errors: 0, webSockets: 0, failures: 0, historyRequests: 0, summaryRequests: 0, listRequests: 0, readRequests: 0, historyActive: 0, maxHistoryActive: 0, statuses: {} };
  const pending = new Set<unknown>();
  const histories = new Set<unknown>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && /\/api\/messaging\/conversations\/[^/]+\/messages$/.test(url.pathname)) { statistics.historyRequests++; histories.add(request); statistics.historyActive++; statistics.maxHistoryActive = Math.max(statistics.maxHistoryActive, statistics.historyActive); }
    if (request.method() === "GET" && url.pathname.endsWith("/summary")) statistics.summaryRequests++;
    if (request.method() === "GET" && url.pathname === "/api/messaging/conversations") statistics.listRequests++;
    if (request.method() === "PATCH" && url.pathname.endsWith("/read")) statistics.readRequests++;
    if (url.pathname !== "/api/messaging/unread-count") return;
    statistics.unreadRequests++; pending.add(request); statistics.active++; statistics.maxActive = Math.max(statistics.maxActive, statistics.active);
  });
  const finished = (request: BrowserRequest) => { if (pending.delete(request)) statistics.active--; if (histories.delete(request)) statistics.historyActive--; };
  page.on("requestfinished", finished); page.on("requestfailed", finished);
  page.on("response", (response) => { const path = new URL(response.url()).pathname; if (path.startsWith("/api/messaging/")) statistics.statuses[response.status()] = (statistics.statuses[response.status()] ?? 0) + 1; if (path === "/api/messaging/unread-count" && response.status() >= 400) statistics.failures++; });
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
  const createdEvents = new Map<string, number>();
  const startRealtime = async () => {
    service = createRealtimeServer(loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: database.connectionString, REALTIME_PORT: realtime.port, REALTIME_ALLOWED_ORIGINS: web.origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60", REALTIME_DB_POOL_MAX: "4", REALTIME_LOG_LEVEL: "error" }), logger);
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
        event === "message:unread-count-changed" && keys === "version" ||
        event === "message:created" && keys === "conversationId,messageId,sequence,version" && uuid(record?.conversationId) && uuid(record?.messageId) && sequence(record?.sequence) ||
        event === "conversation:read-position-changed" && keys === "conversationId,sequence,version" && uuid(record?.conversationId) && sequence(record?.sequence) ||
        event === "conversation:changed" && keys === "conversationId,version" && (record?.conversationId === null || uuid(record?.conversationId))
      );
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
  return { ...database, ...seeded, web, realtime, privacy, createdEvents, signIn, authenticate, newPage, actor, send, create, service: () => { assert(service); return service; }, async stopRealtime() { await service?.close(); }, startRealtime };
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

const historyList = (page: Page) => page.getByRole("list", { name: "Conversation messages", exact: true });
const historyRegion = (page: Page) => page.locator('[aria-label="Message history"]');
const conversationRow = (page: Page, id: string) => page.getByRole("list", { name: "Conversations", exact: true }).locator(`button[data-conversation-id="${id}"]`);
async function workspace(page: Page) {
  if (new URL(page.url()).pathname !== "/messages") await messagesLink(page).click();
  await page.waitForURL(/\/messages(?:\?|$)/);
}
async function choose(page: Page, id: string, subject: string) {
  await workspace(page);
  const back = page.getByRole("button", { name: "Back to messages", exact: true });
  if (await back.isVisible()) await back.click();
  await conversationRow(page, id).click();
  await until(() => new URL(page.url()).searchParams.get("conversation") === id, "Conversation selection did not update the URL.");
  await page.getByRole("heading", { name: subject, exact: true }).waitFor();
}
async function orderedHistory(page: Page, expected?: readonly { id: string; sequence: string }[]) {
  const items = await historyList(page).locator("li[data-message-id][data-message-sequence]").evaluateAll((nodes) => nodes.map((node) => ({ id: (node as HTMLElement).dataset.messageId!, sequence: (node as HTMLElement).dataset.messageSequence! })));
  assert(items.length > 0);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length, "A live message was rendered more than once.");
  for (let index = 1; index < items.length; index++) assert(BigInt(items[index].sequence) > BigInt(items[index - 1].sequence), "History is not in authoritative sequence order.");
  if (expected) assert.deepEqual(items, expected);
  return items;
}
async function draftSelection(page: Page, value: string) {
  const composer = page.getByRole("textbox", { name: "Write a reply", exact: true });
  await composer.fill(value); await composer.focus();
  await composer.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(7, 22));
  return async () => {
    assert.equal(await composer.inputValue(), value);
    assert.deepEqual(await composer.evaluate((node) => ({ focused: node === document.activeElement, start: (node as HTMLTextAreaElement).selectionStart, end: (node as HTMLTextAreaElement).selectionEnd })), { focused: true, start: 7, end: 22 });
  };
}
async function visibleAnchor(page: Page, preferredId?: string) {
  return historyRegion(page).evaluate((node, id) => {
    const top = node.getBoundingClientRect().top;
    const item = [...node.querySelectorAll<HTMLElement>("li[data-message-id]")].find((element) => id ? element.dataset.messageId === id : (element.querySelector("[data-message-content]") ?? element.querySelector("article") ?? element).getBoundingClientRect().bottom > top + 5);
    if (!item) return null;
    return { id: item.dataset.messageId!, offset: (item.querySelector("[data-message-content]") ?? item.querySelector("article") ?? item).getBoundingClientRect().top - top };
  }, preferredId);
}
async function bottom(page: Page) {
  await historyRegion(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
}

test("real live messaging across authenticated tabs, devices, notifications and recovery", { timeout: 600_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student");
  const tutor = await environment.signIn("tutor");
  const device = await environment.signIn("student");
  const second = await environment.newPage(student.context); await second.page.goto(`${environment.web.origin}/dashboard`);
  const studentPages = [student.page, second.page, device.page];
  const statistics = [student.statistics, second.statistics, device.statistics, tutor.statistics];
  t.after(() => { console.log("Sanitized messaging HTTP status counts:", statistics.map((item) => item.statuses)); });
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
  await t.test("live messages update the open history, preview and badges without a manual refresh", async () => {
    const before = await student.page.getByRole("list", { name: "Conversations", exact: true }).innerText();
    newest = "This new reply updates the open conversation and its preview without manual refresh.";
    await environment.send(tutor.context, newest); await displayHistory(student.page, newest);
    await student.page.getByRole("list", { name: "Conversations", exact: true }).getByText(newest, { exact: true }).waitFor();
    assert.notEqual(await student.page.getByRole("list", { name: "Conversations", exact: true }).innerText(), before);
    const actor = await environment.actor(student.context); const repository = createMessagingRepository(environment.pool);
    await until(async () => await repository.getConversationUnreadCount(actor, environment.conversations.maths) === "0", "The automatically retrieved incoming message did not become read when displayed.");
    expected = await count(student.context, environment.web.origin); await allStudentBadges();
    await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await student.page.waitForURL(`${environment.web.origin}/dashboard`);
  });
  await t.test("service restart reconciles messages committed while the transport was unavailable", async () => {
    await environment.stopRealtime(); await environment.send(tutor.context, "A fictional reply committed during the realtime service outage."); expected = String(BigInt(expected) + BigInt(1));
    await environment.startRealtime();
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && environment.service().io.sockets.sockets.size === 4, "All independent browser tabs did not reconnect after service restart.");
    await allStudentBadges(); for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
  });
  await t.test("listener-only recovery repairs missed counts while the same sockets remain established", async () => {
    const service = environment.service();
    await until(() => service.connections.getUserConnectionCount(environment.members.student.userId) === 3 && service.connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && service.io.sockets.sockets.size === 4, "The complete independent-session socket set was not established before listener interruption.");
    const socketIds = [...service.io.sockets.sockets.keys()].sort();
    await service.notifications.listener.stop();
    try {
      assert.equal(service.notifications.listener.isListening(), false);
      const ready = await fetch(`${environment.realtime.origin}/ready`); assert.equal(ready.status, 503); await ready.arrayBuffer();
      await environment.send(tutor.context, "A fictional reply committed while only PostgreSQL LISTEN was unavailable."); expected = String(BigInt(expected) + BigInt(1));
      assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
    } finally { service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The PostgreSQL listener did not recover."); }
    await allStudentBadges(); assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
  });
  await t.test("offline tabs reconcile after online recovery without a page reload", async () => {
    await student.context.setOffline(true);
    try {
      await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1, "Offline tabs did not release their sockets.");
      await environment.send(tutor.context, "A fictional reply committed while the student's two tabs were offline."); expected = String(BigInt(expected) + BigInt(1));
      await badge(device.page, expected);
    } finally { await student.context.setOffline(false); }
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

  const peer = await environment.signIn("student"); statistics.push(peer.statistics);
  const repository = createMessagingRepository(environment.pool);
  const studentActor = await environment.actor(student.context);
  const tutorActor = await environment.actor(tutor.context);
  const persisted = async (id: string) => (await environment.pool.query<{ id: string; sequence: string }>('SELECT stored.id,stored.sequence::text AS sequence FROM message stored WHERE stored."conversationId"=$1 ORDER BY stored.sequence', [id])).rows;
  const cursor = async (id: string, userId = environment.members.student.userId) => (await environment.pool.query<{ sequence: string }>('SELECT participant."lastReadSequence"::text AS sequence FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [id, userId])).rows[0].sequence;
  const trustedSend = async (id: string, body: string) => (await repository.sendMessage(tutorActor, { conversationId: id, body, clientMessageId: randomUUID() })).message;
  const metrics: Record<string, unknown>[] = [];
  const liveSubject = "GCSE live mathematics";
  let liveId = "";
  let otherId = "";

  await t.test("a new eligible enquiry arrives in another selected conversation without losing its draft", async () => {
    await choose(tutor.page, environment.conversations.supervised, "Supervised GCSE mathematics");
    const keepDraft = await draftSelection(tutor.page, "Keep this separate supervised draft and its selected text.");
    const previousUrl = tutor.page.url();
    await workspace(student.page); await student.page.getByRole("button", { name: "New message", exact: true }).click();
    const dialog = student.page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: "To", exact: true }).fill("Rowan");
    await dialog.getByRole("option", { name: /Rowan/ }).click();
    await dialog.getByRole("textbox", { name: "Subject", exact: true }).fill(liveSubject);
    await dialog.getByRole("textbox", { name: "Message", exact: true }).fill("Could we practise algebra in this live conversation?");
    await dialog.getByRole("button", { name: "Send message", exact: true }).click();
    await student.page.getByRole("heading", { name: liveSubject, exact: true }).waitFor();
    liveId = new URL(student.page.url()).searchParams.get("conversation")!; assert(liveId);
    await conversationRow(tutor.page, liveId).getByText("Could we practise algebra in this live conversation?", { exact: true }).waitFor();
    assert.equal(tutor.page.url(), previousUrl); await keepDraft();
    assert(await conversationRow(tutor.page, liveId).locator('time[datetime]').getAttribute("datetime"));
    await choose(tutor.page, liveId, liveSubject); await choose(peer.page, liveId, liveSubject);
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "The additional independent student session did not connect.");
  });

  await t.test("bidirectional Unicode replies merge once when realtime arrives before the HTTP acknowledgement", async () => {
    const body = "Algebra: 3 < 5, x² + y² = z²; π ≈ 3.14159 🙂\nSecond line: <b>plain text</b> and café.";
    let held = false; let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    await student.page.route(`**/api/messaging/conversations/${liveId}/messages`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch(); assert.equal(response.status(), 201); held = true; await gate; await route.fulfill({ response }).catch(() => undefined);
    });
    try {
      await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(body);
      await student.page.getByRole("button", { name: "Send reply", exact: true }).click();
      await until(() => held, "The successful authenticated send acknowledgement was not held.");
      for (const page of [student.page, tutor.page, peer.page]) await historyList(page).getByText(body, { exact: true }).waitFor({ state: "attached" });
      release(); await until(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === "", "The acknowledged send did not clear its own composer.");
      const reply = "Yes — factorise x² − 9 = (x − 3)(x + 3). ✓";
      await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(reply);
      await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
      for (const page of [student.page, tutor.page, peer.page]) { await historyList(page).getByText(reply, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); assert.equal(await historyList(page).locator("b").count(), 0); }
      const repeated = "Two legitimate messages may contain exactly the same text.";
      const first = await trustedSend(liveId, repeated); const second = await trustedSend(liveId, repeated); assert.notEqual(first.id, second.id);
      for (const page of [student.page, tutor.page, peer.page]) { await until(async () => await historyList(page).getByText(repeated, { exact: true }).count() === 2, "Body-text deduplication removed a legitimate distinct message."); await orderedHistory(page, await persisted(liveId)); }
    } finally { release(); await student.page.unroute(`**/api/messaging/conversations/${liveId}/messages`); }
  });

  await t.test("live incoming replies preserve a multiline draft, focus, caret and selected URL", async () => {
    await bottom(student.page);
    const keepDraft = await draftSelection(student.page, "A multiline draft stays here.\nThe selected working remains unchanged: x² + 2x + 1.");
    const previousUrl = student.page.url();
    const body = "The next live explanation arrives while the student is writing a draft.";
    await environment.send(tutor.context, body, liveId); await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
    await keepDraft(); assert.equal(student.page.url(), previousUrl);
    await until(async () => await historyRegion(student.page).getAttribute("data-following-latest") === "true", "A reader already at the bottom did not follow the new reply.");
  });

  await t.test("live previews and ordering use authoritative summaries while preserving the active search", async () => {
    const previousUrl = student.page.url(); const draft = await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue();
    otherId = await environment.create(student.context, "Physics live practice", "A separate physics enquiry for checking inbox order.");
    await conversationRow(student.page, otherId).waitFor();
    const body = "This algebra preview becomes the latest conversation without changing selection.";
    await environment.send(tutor.context, body, liveId);
    await conversationRow(student.page, liveId).getByText(body, { exact: true }).waitFor();
    await until(async () => await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").first().getAttribute("data-conversation-id") === liveId, "The updated conversation did not move to its authoritative latest position.");
    assert.equal(student.page.url(), previousUrl); assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), draft);
    await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("GCSE live");
    await until(async () => await conversationRow(student.page, otherId).count() === 0, "The active search was not applied.");
    const before = student.statistics.summaryRequests;
    await environment.send(tutor.context, "Physics still does not match the active GCSE subject search.", otherId);
    await until(() => student.statistics.summaryRequests > before, "The nonmatching conversation invalidation was not reconciled.");
    assert.equal(await conversationRow(student.page, otherId).count(), 0); assert.equal(await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).inputValue(), "GCSE live");
    assert.equal(student.page.url(), previousUrl);
    await student.page.getByRole("button", { name: "Clear conversation search", exact: true }).click(); await conversationRow(student.page, otherId).waitFor();
    const response = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations?folder=all&limit=20`); assert.equal(response.status(), 200);
    const actual = await response.json() as { items: { id: string }[] };
    await until(async () => JSON.stringify(await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId))) === JSON.stringify(actual.items.map((item) => item.id)), "Rendered inbox order did not match the authenticated authoritative API.");
  });

  for (const size of [10, 25]) await t.test(`a ${size}-message burst stays ordered and deduplicated with bounded HTTP work`, async () => {
    await choose(student.page, liveId, liveSubject); await bottom(student.page);
    const before = { history: student.statistics.historyRequests, summary: student.statistics.summaryRequests, list: student.statistics.listRequests, unread: student.statistics.unreadRequests };
    const initialIds = (await orderedHistory(student.page)).map((item) => item.id);
    const started = performance.now();
    const firstDelivery = until(async () => historyRegion(student.page).evaluate((node, ids) => {
      const bounds = node.getBoundingClientRect();
      return [...node.querySelectorAll<HTMLElement>("li[data-message-id]")].some((item) => !ids.includes(item.dataset.messageId!) && item.getBoundingClientRect().top < bounds.bottom && item.getBoundingClientRect().bottom > bounds.top);
    }, initialIds), "No first burst message became visible.").then(() => performance.now() - started);
    const writes: { id: string; sequence: string }[] = [];
    for (let index = 1; index <= size; index++) writes.push(await trustedSend(liveId, `Live ${size}-message burst checkpoint ${index}: explain the method and check the answer.`));
    await until(async () => {
      const ids = await historyList(student.page).locator("li[data-message-id]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.messageId));
      return writes.every((message) => ids.includes(message.id));
    }, "The committed burst did not converge to complete live history.");
    const firstDisplayedMs = await firstDelivery;
    const elapsedMs = performance.now() - started;
    await orderedHistory(student.page, await persisted(liveId));
    const requests = { history: student.statistics.historyRequests - before.history, summary: student.statistics.summaryRequests - before.summary, list: student.statistics.listRequests - before.list, unread: student.statistics.unreadRequests - before.unread };
    assert(requests.history <= 8 && requests.summary <= 8 && requests.list <= 3, "A burst caused unbounded per-message HTTP refreshes.");
    assert.equal(student.statistics.maxHistoryActive, 1); assert.equal(student.statistics.maxActive, 1);
    metrics.push({ scenario: "selected-conversation-burst", messages: size, firstDisplayedMs: Number(firstDisplayedMs.toFixed(3)), allDisplayedMs: Number(elapsedMs.toFixed(3)), requests, duplicateMessages: 0, ordered: true });
  });

  await t.test("simultaneous changes to several conversations update previews without loading unselected histories", async () => {
    const ids = [];
    for (let index = 1; index <= 3; index++) ids.push(await environment.create(student.context, `Live topic ${index}`, `Independent live topic ${index} initial question.`));
    for (const id of ids) await conversationRow(student.page, id).waitFor();
    await bottom(student.page); const before = { history: student.statistics.historyRequests, summary: student.statistics.summaryRequests, list: student.statistics.listRequests };
    const started = performance.now();
    for (let index = 0; index < 9; index++) await trustedSend(ids[index % ids.length], `Concurrent topic checkpoint ${index + 1}.`);
    for (let index = 0; index < ids.length; index++) await conversationRow(student.page, ids[index]).getByText(`Concurrent topic checkpoint ${index + 7}.`, { exact: true }).waitFor();
    assert.equal(new URL(student.page.url()).searchParams.get("conversation"), liveId);
    assert.equal(student.statistics.historyRequests - before.history, 0, "An unselected conversation downloaded message history.");
    const requests = { history: 0, summary: student.statistics.summaryRequests - before.summary, list: student.statistics.listRequests - before.list };
    assert(requests.summary <= 12 && requests.list <= 3);
    metrics.push({ scenario: "three-conversation-burst", conversations: 3, messages: 9, elapsedMs: Number((performance.now() - started).toFixed(3)), requests });
  });

  await t.test("older history keeps its visual anchor and unread cursor until the keyboard New messages action", async () => {
    await repository.advanceReadPosition(studentActor, { conversationId: environment.conversations.history, sequence: "66" });
    await choose(student.page, environment.conversations.history, "Exam practice and revision notes");
    await historyRegion(student.page).evaluate((node) => { node.scrollTop = 0; });
    await student.page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
    const beforeEarlier = await visibleAnchor(student.page); assert(beforeEarlier);
    await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
    await until(async () => await historyList(student.page).locator('li[data-message-sequence="1"]').count() === 1, "Earlier messages were not retained.");
    const afterEarlier = await visibleAnchor(student.page, beforeEarlier.id); assert(afterEarlier); assert.equal(afterEarlier.id, beforeEarlier.id); assert(Math.abs(afterEarlier.offset - beforeEarlier.offset) <= 2, "Prepending earlier history moved the visible message body when its date divider changed.");
    await historyRegion(student.page).evaluate((node) => { node.scrollTop = 360; });
    const keepDraft = await draftSelection(student.page, "Keep this older-history draft and selection while new messages wait.");
    const anchor = await visibleAnchor(student.page); assert(anchor);
    const before = await cursor(environment.conversations.history);
    let last = "";
    for (let index = 1; index <= 3; index++) { last = `A new tail reply while the reader studies older checkpoint ${index}.`; await trustedSend(environment.conversations.history, last); }
    const control = student.page.getByRole("button", { name: /^(?:[0-9]+ new messages?|New messages)$/ });
    await control.waitFor(); await keepDraft();
    last = "An own answer from the independent student device must not jump this older viewport.";
    const own = await environment.send(peer.context, last, environment.conversations.history);
    await until(async () => await historyList(student.page).locator(`li[data-message-id="${own.id}"]`).count() === 1, "The other device's own message did not reach the older history.");
    const after = await visibleAnchor(student.page); assert(after); assert.equal(after.id, anchor.id); assert(Math.abs(after.offset - anchor.offset) <= 2, "Live changes moved the older-history visual anchor.");
    await student.page.waitForTimeout(650); assert.equal(await cursor(environment.conversations.history), before, "Offscreen new messages were marked read.");
    await orderedHistory(student.page); await student.page.screenshot({ path: resolve(screenshots, "older-history-new-messages-desktop.png") });
    await student.page.setViewportSize({ width: 390, height: 844 });
    const incomingControl = await control.boundingBox(); const reply = await student.page.getByRole("button", { name: "Send reply", exact: true }).boundingBox();
    assert(incomingControl && incomingControl.height >= 40 && reply && reply.y + reply.height <= 845 && incomingControl.y + incomingControl.height <= reply.y + 1, "The mobile New messages action overlaps or displaces the reply composer.");
    await student.page.screenshot({ path: resolve(screenshots, "older-history-new-messages-390.png") });
    await student.page.setViewportSize({ width: 1440, height: 1000 });
    await control.focus(); await student.page.keyboard.press("Enter");
    await until(async () => await historyRegion(student.page).evaluate((node) => node === document.activeElement), "The explicit New messages action did not move keyboard context into history.");
    await displayHistory(student.page, last); await orderedHistory(student.page, (await persisted(environment.conversations.history)).slice(-50));
    await until(async () => await repository.getConversationUnreadCount(studentActor, environment.conversations.history) === "0", "Jumping to and displaying new messages did not advance the read cursor.");
    await until(async () => await control.count() === 0, "The New messages control did not clear after the new tail was displayed.");
  });

  await t.test("a real modal hides and inerts conversation history without reading new incoming messages", async () => {
    await peer.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await peer.page.waitForURL(`${environment.web.origin}/dashboard`);
    await choose(student.page, liveId, liveSubject); await displayHistory(student.page, "Live 25-message burst checkpoint 25: explain the method and check the answer.");
    await until(async () => await repository.getConversationUnreadCount(studentActor, liveId) === "0", "The visible baseline was not read.");
    await student.page.getByRole("button", { name: "New message", exact: true }).click(); await student.page.getByRole("dialog").waitFor();
    const before = await cursor(liveId); const body = "This incoming message must wait while the real composition dialog hides the conversation.";
    try {
      await trustedSend(liveId, body);
      await until(async () => await student.page.locator('[aria-label="Conversation messages"]').getByText(body, { exact: true }).count() === 1, "The modal-hidden live message was not reconciled.");
      assert(await student.page.locator('[aria-label="Message history"]').evaluate((node) => !!node.closest('[aria-hidden="true"], [inert]')));
      await student.page.waitForTimeout(650); assert.equal(await cursor(liveId), before, "A modal-hidden conversation marked its incoming message read.");
    } finally { await student.page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click(); }
    await displayHistory(student.page, body); await until(async () => await repository.getConversationUnreadCount(studentActor, liveId) === "0", "Revealed visible history did not become read.");
  });

  await t.test("an own reply from another independent device appears once without increasing the sender unread total", async () => {
    await choose(peer.page, liveId, liveSubject); await choose(tutor.page, liveId, liveSubject); await choose(student.page, liveId, liveSubject);
    const before = await count(student.context, environment.web.origin);
    const body = "This answer was sent on the student's second independent device.";
    await peer.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(body); await peer.page.getByRole("button", { name: "Send reply", exact: true }).click();
    for (const page of [student.page, peer.page, tutor.page]) { await historyList(page).getByText(body, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); }
    assert.equal(await count(student.context, environment.web.origin), before);
    assert.equal(await historyList(student.page).getByRole("article", { name: "Message from you", exact: true }).getByText(body, { exact: true }).count(), 1);
  });

  await t.test("another device's read removes an Unread row while preserving its selected history and draft", async () => {
    await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click();
    await peer.page.getByRole("button", { name: "Unread", exact: true }).click();
    let release!: () => void; const gate = new Promise<void>((resolveGate) => { release = resolveGate; }); let held = false;
    await peer.page.route(`**/api/messaging/conversations/${liveId}/read`, async (route) => { held = true; await gate; await route.continue().catch(() => undefined); });
    try {
      const body = "Read this latest checkpoint on another independent device."; await trustedSend(liveId, body);
      await conversationRow(peer.page, liveId).waitFor(); await choose(peer.page, liveId, liveSubject); await displayHistory(peer.page, body);
      await until(() => held, "The secondary device's read request was not held before committing.");
      const keepDraft = await draftSelection(peer.page, "Keep the Unread selected conversation and this unsent draft."); const selectedUrl = peer.page.url();
      await choose(student.page, liveId, liveSubject); await displayHistory(student.page, body);
      await until(async () => await repository.getConversationUnreadCount(studentActor, liveId) === "0", "The other device did not persist its read.");
      await until(async () => await conversationRow(peer.page, liveId).count() === 0, "The secondary Unread row did not disappear after a read-position event.");
      assert.equal(peer.page.url(), selectedUrl); await keepDraft(); assert.equal(await historyList(peer.page).getByText(body, { exact: true }).count(), 1);
      await badge(peer.page, await count(peer.context, environment.web.origin));
    } finally { release(); await peer.page.unroute(`**/api/messaging/conversations/${liveId}/read`); }
    await peer.page.getByRole("button", { name: "All", exact: true }).click(); await conversationRow(peer.page, liveId).waitFor();
  });

  await t.test("personal archive synchronizes only the owner and a new incoming reply restores every owner tab", async () => {
    await choose(student.page, liveId, liveSubject); await choose(peer.page, liveId, liveSubject); await choose(tutor.page, liveId, liveSubject);
    const keepDraft = await draftSelection(peer.page, "An archived selected conversation keeps its authorized draft."); const selectedUrl = peer.page.url();
    await student.page.getByRole("button", { name: "Conversation options", exact: true }).click(); await student.page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
    await until(async () => await conversationRow(student.page, liveId).count() === 0 && await conversationRow(peer.page, liveId).count() === 0, "Personal archive did not synchronize the owner's All folders.");
    await conversationRow(tutor.page, liveId).waitFor(); assert.equal(peer.page.url(), selectedUrl); await keepDraft();
    await peer.page.getByRole("button", { name: "Archived", exact: true }).click(); await conversationRow(peer.page, liveId).waitFor();
    const body = "A fresh tutor reply restores the student's personally archived conversation."; await trustedSend(liveId, body);
    await conversationRow(student.page, liveId).getByText(body, { exact: true }).waitFor();
    await until(async () => await conversationRow(peer.page, liveId).count() === 0, "An incoming reply did not remove the restored conversation from Archived.");
    await peer.page.getByRole("button", { name: "All", exact: true }).click(); await conversationRow(peer.page, liveId).getByText(body, { exact: true }).waitFor();
  });

  await t.test("reconnecting an open conversation catches up missing history once while preserving its draft", async () => {
    await choose(student.page, liveId, liveSubject); await choose(peer.page, liveId, liveSubject);
    const keepDraft = await draftSelection(student.page, "Reconnect must keep this working draft and caret selection.");
    await environment.stopRealtime();
    const first = "An open-thread reply committed while realtime is restarting."; const last = "A second missed reply recovered by authoritative incremental HTTP.";
    await environment.send(tutor.context, first, liveId); await environment.send(tutor.context, last, liveId);
    await environment.startRealtime();
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "Open-thread sessions did not reconnect.");
    for (const page of [student.page, peer.page]) { await historyList(page).getByText(last, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); }
    await keepDraft();
    const service = environment.service(); const sockets = [...service.io.sockets.sockets.keys()].sort();
    await service.notifications.listener.stop();
    const listenerMissed = "An open-thread reply recovered after LISTEN alone reconnects."; await trustedSend(liveId, listenerMissed);
    assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), sockets);
    service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The open-thread listener did not recover.");
    for (const page of [student.page, peer.page]) { await historyList(page).getByText(listenerMissed, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); }
    assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), sockets); await keepDraft();
  });

  await t.test("supervised live replies reach the verified guardian and minor then disappear on guardian revocation", async () => {
    const minor = await environment.signIn("minor"); const guardian = await environment.signIn("guardian"); statistics.push(minor.statistics, guardian.statistics);
    for (const page of [minor.page, guardian.page, tutor.page]) await choose(page, environment.conversations.supervised, "Supervised GCSE mathematics");
    await workspace(device.page);
    const unrelatedBefore = environment.createdEvents.get(environment.members.unrelated.userId) ?? 0;
    const body = "A supervised live mathematics reply is visible to Taylor and Jamie together.";
    await trustedSend(environment.conversations.supervised, body);
    for (const page of [minor.page, guardian.page]) { await historyList(page).getByText(body, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(environment.conversations.supervised)); await page.getByRole("textbox", { name: "Write a reply", exact: true }).fill("Private supervised draft to clear after guardian access changes."); }
    await guardian.page.screenshot({ path: resolve(screenshots, "supervised-live-guardian-desktop.png") });
    assert.equal(await conversationRow(device.page, environment.conversations.supervised).count(), 0);
    assert.equal(environment.createdEvents.get(environment.members.unrelated.userId) ?? 0, unrelatedBefore, "An unrelated guardian received a supervised message event.");
    const denied = await device.context.request.get(`${environment.web.origin}/api/messaging/conversations/${environment.conversations.supervised}/summary`); assert.equal(denied.status(), 404);
    await environment.pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2) AND status='verified'`, [environment.members.guardian.userId, environment.members.minor.userId]);
    for (const page of [minor.page, guardian.page, tutor.page]) {
      await until(async () => await page.getByText(body, { exact: true }).count() === 0 && await page.locator('textarea').evaluateAll((nodes) => nodes.every((node) => !(node as HTMLTextAreaElement).value.includes("Private supervised draft"))), "Revocation retained private history or a draft, including hidden DOM.");
      assert.equal(await conversationRow(page, environment.conversations.supervised).count(), 0);
    }
    await guardian.context.close(); await minor.context.close();
  });

  await t.test("live history and composer remain usable at all five responsive widths", async () => {
    await choose(student.page, liveId, liveSubject);
    for (const width of [360, 390, 768, 1024, 1440]) {
      await student.page.setViewportSize({ width, height: width < 768 ? 844 : 1000 }); await bottom(student.page);
      const body = `Live responsive check ${width}: ½ + ½ = 1 🙂 ${"unbroken".repeat(12)}`;
      await trustedSend(liveId, body); await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" }); await bottom(student.page);
      assert(await student.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const history = await historyRegion(student.page).boundingBox(); const send = await student.page.getByRole("button", { name: "Send reply", exact: true }).boundingBox();
      assert(history && history.height >= 120 && send && send.y + send.height <= (width < 768 ? 844 : 1000) + 1 && send.x + send.width <= width + 1, "The live history or reply control is outside the usable viewport.");
      await orderedHistory(student.page, await persisted(liveId));
      await student.page.screenshot({ path: resolve(screenshots, `conversation-live-${width}.png`) });
    }
    assert(environment.privacy.cookieFree && environment.privacy.minimalEvents && environment.privacy.events > 0);
    assert(statistics.every((item) => item.errors === 0 && item.maxActive <= 1 && item.maxHistoryActive <= 1));
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.unrelated.userId) === 1 && environment.service().io.sockets.sockets.size === 5, "The active pages no longer own exactly one authenticated socket each.");
    await writeFile(resolve(root, "dist/messaging-live-browser/performance.json"), `${JSON.stringify({ synthetic: true, productionCapacityClaim: false, samples: metrics, socketConnectionsPerActiveTab: 1, privatePayloadFieldsObserved: false }, null, 2)}\n`);
  });
});
