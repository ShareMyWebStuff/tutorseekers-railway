import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Browser, type BrowserContext, type ElementHandle, type Locator, type Page, type Request, type Response } from "playwright-core";
import { messagingFixture } from "../messaging-test-helpers.js";
import { seedLocalMessagingFixture, type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { waitForAccountPageReady } from "./account-page-readiness.js";

const root = resolve(__dirname, "../..");
const screenshotDirectory = resolve(root, "dist/messaging-browser/screenshots");

function webOrigin(): URL {
  const value = process.env.MESSAGING_BROWSER_WEB_URL;
  assert(value, "Set MESSAGING_BROWSER_WEB_URL to a reserved local HTTP origin.");
  const url = new URL(value);
  assert.equal(url.protocol, "http:");
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(url.port && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/");
  return url;
}

async function waitUntil(condition: () => boolean | Promise<boolean>, description: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    assert(Date.now() < deadline, description);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 30));
  }
}

async function editableComposerState(composer: Locator, expected?: string, original: ElementHandle<HTMLElement | SVGElement> | null = null) {
  let snapshot: { value: string; editable: boolean; checking: boolean; focused: boolean; sameEditor: boolean } | null = null;
  await waitUntil(async () => {
    const current = await composer.evaluate((node, arguments_) => {
      const input = node as HTMLTextAreaElement;
      const checking = [...document.querySelectorAll('[role="status"]')].some((status) => status.getClientRects().length > 0 && status.textContent?.includes("Checking conversation access"));
      return { value: input.value, editable: !input.readOnly && !input.disabled, checking, focused: node === document.activeElement, sameEditor: arguments_.original === null || node === arguments_.original };
    }, { original }).catch(() => null);
    // Readiness never waits for focus or identity to become correct.
    if (!current?.editable || current.checking || expected !== undefined && current.value !== expected) return false;
    snapshot = current; return true;
  }, "The reply did not finish its exact editable authorized state before the continuity check.");
  assert(snapshot);
  return snapshot as { value: string; editable: boolean; checking: boolean; focused: boolean; sameEditor: boolean };
}
async function stopProcess(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const waitForExit = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try { await once(child, "exit", { signal: controller.signal }); }
    finally { clearTimeout(timer); }
  };
  const exited = waitForExit();
  child.kill();
  try { await exited; }
  catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const forced = waitForExit(); child.kill("SIGKILL");
      try { await forced; }
      catch (forcedError) { throw new AggregateError([error, forcedError], "The owned messaging web process did not terminate after both cleanup attempts."); }
    }
    throw error;
  }
}

async function fixture(t: TestContext) {
  const web = webOrigin();
  const environment = await messagingFixture(undefined, { maxConnections: 10 });
  const password = randomBytes(24).toString("base64url");
  const resources: { browser?: Browser; webProcess?: ChildProcess; reportAuthenticationDiagnostics?: () => Promise<void> } = {};
  t.after(() => cleanupBrowserFixture([
    { name: "messaging-authentication-diagnostics", run: () => resources.reportAuthenticationDiagnostics?.() },
    { name: "messaging-browser", run: () => resources.browser?.close() },
    { name: "messaging-web-process", run: () => stopProcess(resources.webProcess) },
    { name: "messaging-database-fixture", run: () => environment.close() },
  ]));
  const seeded = await seedLocalMessagingFixture({ pool: environment.pool, password, baseURL: web.origin });
  const webProcess = resources.webProcess = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: environment.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Never retain response logs, cookies, passwords or message captures. Fixture
  // screenshots below contain only the explicitly fictional seeded accounts.
  webProcess.stdout?.on("data", () => undefined);
  webProcess.stderr?.on("data", () => undefined);
  await waitUntil(async () => {
    assert.equal(webProcess.exitCode, null, "The messaging browser web process exited during startup.");
    try { const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; }
    catch { return false; }
  }, "The production messaging browser web process did not start.");
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.MESSAGING_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  console.log("Messaging browser runtime:", JSON.stringify({ engine: "chromium", version: browser.version(), webOrigin: web.origin, realtimeListenerExpected: false }));
  await mkdir(screenshotDirectory, { recursive: true });
  const contexts: BrowserContext[] = [];
  let pageErrors = 0;
  let duplicateKeyWarnings = 0;
  const authStarted = performance.now(); const authEvidence: Record<string, unknown>[] = []; const authPending = new Set<Promise<void>>(); const authErrorCategories = new Set<string>();
  const authPages: { page: Page; index: number; login: number; phase: string; expectedUserId: string; failed: boolean; statuses: Record<string, Record<string, number>>; active: Map<import("playwright-core").Request, string>; request: (request: import("playwright-core").Request) => void; response: (response: import("playwright-core").Response) => void; requestFailed: (request: import("playwright-core").Request) => void }[] = [];
  const recordAuth = (entry: Record<string, unknown>) => { const value = { afterMs: Number((performance.now() - authStarted).toFixed(3)), ...entry }; authEvidence.push(value); console.log("Sanitized account navigation diagnostic:", JSON.stringify(value)); };
  const observeAuth = (page: Page) => {
    const existing = authPages.find((entry) => entry.page === page); if (existing) return existing;
    const entry: (typeof authPages)[number] = { page, index: authPages.length, login: 0, phase: "created", expectedUserId: "", failed: false, statuses: {}, active: new Map(), request: () => {}, response: () => {}, requestFailed: () => {} };
    entry.request = (request) => { const path = new URL(request.url()).pathname; const category = path === "/api/auth/get-session" ? "session" : path === "/api/realtime/ticket" ? "ticket" : path === "/api/auth/sign-in/email" ? "signin" : null; if (category) entry.active.set(request, category); };
    entry.requestFailed = (request) => { const category = entry.active.get(request); if (category) recordAuth({ kind: "transport-failure", page: entry.index, login: entry.login, phase: entry.phase, category }); entry.active.delete(request); };
    entry.response = (response) => {
      const request = response.request(); const category = entry.active.get(request); if (!category) return; entry.active.delete(request);
      const status = String(response.status()); const counts = entry.statuses[category] ??= {}; counts[status] = (counts[status] ?? 0) + 1;
      const retry = Number(response.headers()["retry-after"]); const alternateRetry = Number(response.headers()["x-retry-after"]); const identityAtHeaders = entry.expectedUserId; const login = entry.login; const phase = entry.phase;
      recordAuth({ kind: "headers", page: entry.index, login, phase, category, status: response.status(), retryAfterSeconds: Number.isFinite(retry) ? retry : null, xRetryAfterSeconds: Number.isFinite(alternateRetry) ? alternateRetry : null, activeRequests: entry.active.size });
      if (category !== "session" || response.status() !== 200) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const task = Promise.race([response.json() as Promise<unknown>, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Authentication diagnostic body deadline.")), 10_000); })]).then((value) => {
        const candidate = value && typeof value === "object" && "data" in value ? value.data : value;
        const user = candidate && typeof candidate === "object" && "user" in candidate ? candidate.user : null;
        const userId = user && typeof user === "object" && "id" in user && typeof user.id === "string" ? user.id : null;
        recordAuth({ kind: "session-authority", page: entry.index, login, phase, anonymous: candidate === null, expectedUser: userId !== null && userId === identityAtHeaders, recognized: candidate === null || userId !== null });
      }).catch(() => { recordAuth({ kind: "session-observation-unavailable", page: entry.index, login, phase }); }).finally(() => clearTimeout(timer));
      authPending.add(task); void task.finally(() => authPending.delete(task));
    };
    page.on("request", entry.request); page.on("response", entry.response); page.on("requestfailed", entry.requestFailed); authPages.push(entry); return entry;
  };
  const authSnapshot = async (page: Page, phase: string) => {
    const entry = observeAuth(page); entry.phase = phase;
    const state = await page.evaluate(() => {
      const headers = [...document.querySelectorAll("header")].filter((node) => node.getClientRects().length > 0 && !node.closest("main"));
      const links = headers.flatMap((node) => [...node.querySelectorAll<HTMLAnchorElement>("a")]).filter((node) => node.getClientRects().length > 0);
      const buttons = headers.flatMap((node) => [...node.querySelectorAll("button")]).filter((node) => node.getClientRects().length > 0);
      return { path: location.pathname === "/dashboard" ? "dashboard" : location.pathname === "/account" ? "account" : location.pathname === "/messages" ? "messages" : "other", documentReadyState: document.readyState, dashboardHeading: [...document.querySelectorAll("h1,h2")].some((node) => node.getClientRects().length > 0 && /^Dashboard$/i.test(node.textContent?.trim() ?? "")), visibleAccountForm: [...document.querySelectorAll('input[type="password"]')].some((node) => node.getClientRects().length > 0), messagesAction: links.some((node) => new URL(node.href).pathname === "/messages"), signInAction: links.some((node) => /^Sign In$/i.test(node.textContent?.trim() ?? "")), accountAction: links.some((node) => /^Account$/i.test(node.textContent?.trim() ?? "")), signOutAction: buttons.some((node) => /^Sign Out$/i.test(node.textContent?.trim() ?? "")) };
    }).catch(() => null);
    recordAuth({ kind: "dom", page: entry.index, login: entry.login, phase, pageClosed: page.isClosed(), state, pageErrors, pageErrorCategories: [...authErrorCategories] });
  };
  resources.reportAuthenticationDiagnostics = async () => {
    for (const entry of authPages) if (!entry.page.isClosed()) await authSnapshot(entry.page, entry.failed ? "failure-before-cleanup" : "before-cleanup");
    for (const entry of authPages) { entry.page.off("request", entry.request); entry.page.off("response", entry.response); entry.page.off("requestfailed", entry.requestFailed); }
    await Promise.allSettled([...authPending]);
    const pages = authPages.map((entry) => ({ page: entry.index, login: entry.login, failed: entry.failed, statuses: entry.statuses, activeAtCleanup: entry.active.size }));
    console.log("Sanitized account navigation aggregate:", JSON.stringify(pages));
    await writeFile(resolve(root, "dist/messaging-browser/account-navigation-passive.json"), `${JSON.stringify({ fictional: true, passiveOnly: true, pages, pageErrors, pageErrorCategories: [...authErrorCategories], events: authEvidence }, null, 2)}\n`);
  };
  const authenticate = async (page: Page, key: LocalMessagingAccountKey) => {
    const observation = observeAuth(page); observation.login++; observation.expectedUserId = seeded.members[key].userId; observation.phase = "account-ready";
    try {
    const form = await waitForAccountPageReady(page, web);
    await authSnapshot(page, "anonymous-form-ready");
    await form.email.fill(seeded.members[key].email);
    await form.password.fill(password);
    // Respect the unchanged Better Auth sensitive-endpoint limit. The suite
    // deliberately signs into more than three profiles, all from loopback.
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = page.waitForResponse((response) => response.url().endsWith("/api/auth/sign-in/email") && response.request().method() === "POST");
      await form.submit.click();
      const result = await response;
      if (result.status() === 200) { await authSnapshot(page, "signin-200"); break; }
      assert.equal(result.status(), 429, "The disposable account could not sign in.");
      const delay = Number(result.headers()["x-retry-after"] ?? result.headers()["retry-after"] ?? "10");
      await page.waitForTimeout(Math.max(1_000, Math.min(15_000, Number.isFinite(delay) ? delay * 1_000 : 10_000)));
    }
    await page.waitForURL(`${web.origin}/dashboard`);
    await authSnapshot(page, "dashboard-before-messages");
    await page.locator("header").getByRole("link", { name: /^Messages/ }).click();
    await page.waitForURL(`${web.origin}/messages`);
    await page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
    await authSnapshot(page, "messages-ready");
    } catch (error) { observation.failed = true; await authSnapshot(page, "authenticate-failed"); throw error; }
  };
  const signIn = async (key: LocalMessagingAccountKey, width = 1440, height = 1000) => {
    const context = await browser.newContext({ viewport: { width, height } });
    contexts.push(context);
    let authenticated = false;
    return withBrowserCleanup(async () => {
    const page = await context.newPage();
    let unreadRequests = 0;
    page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/messaging/unread-count") unreadRequests++; });
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(20_000);
    page.on("pageerror", (error) => { pageErrors++; authErrorCategories.add(error.name); });
    page.on("console", (entry) => {
      // Classify this React reconciliation warning without retaining or
      // printing console payloads, identifiers or private content.
      if (["warning", "error"].includes(entry.type()) && /same key|unique ["']key["'] prop/i.test(entry.text())) duplicateKeyWarnings++;
    });
    await authenticate(page, key);
    authenticated = true;
    return { context, page, unreadRequests: () => unreadRequests };
    }, [{ name: "failed-signin-context", run: () => authenticated ? undefined : context.close() }]);
  };
  const requireAvailable = () => {
    assert(browser.isConnected(), "Messaging scenario prerequisite failed: its owned browser is unavailable.");
    assert.equal(webProcess.exitCode, null, "Messaging scenario prerequisite failed: its production web process exited.");
  };
  return { ...environment, ...seeded, browser, web, signIn, authenticate, pageErrors: () => pageErrors, duplicateKeyWarnings: () => duplicateKeyWarnings, contexts, requireAvailable,
    async waitForFreshSessionBudget(page: Page) {
      requireAvailable();
      assert.equal(new URL(page.url()).pathname, "/account", "The fixture session-budget precondition requires its already signed-out account route.");
      await waitUntil(async () => await page.locator("header").getByRole("link", { name: "Sign In", exact: true }).isVisible() && await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).count() === 0 && (authPages.find((entry) => entry.page === page)?.active.size ?? 0) === 0, "The signed-out fixture did not finish its existing authentication requests.");
      // Installed Better Auth uses a per-IP/path key ending |/get-session,
      // with its unchanged generic 100-request / 10-second inactivity window.
      // Read only this isolated fixture's endpoint rows. Never reset the bucket.
      const quota = async () => (await environment.pool.query<{ used: number; remainingMs: number }>('SELECT "count" AS used,GREATEST(0,CEIL("lastRequest"::numeric+10000-EXTRACT(EPOCH FROM clock_timestamp())*1000))::int AS "remainingMs" FROM "rateLimit" WHERE RIGHT("key",CHAR_LENGTH($1))=$1', ["|/get-session"])).rows;
      const before = await quota();
      recordAuth({ kind: "session-budget-before", rows: before.length, used: before.map((row) => row.used), remainingMs: before.map((row) => row.remainingMs) });
      assert(before.length > 0, "The fixture's actual get-session quota key did not match the installed endpoint suffix.");
      if (before.some((row) => row.remainingMs > 0)) await waitUntil(async () => (await quota()).every((row) => row.remainingMs === 0), "The fixture's existing session budget did not expire naturally before its next profile transition.");
      const after = await quota();
      recordAuth({ kind: "session-budget-ready", rows: after.length, used: after.map((row) => row.used), remainingMs: after.map((row) => row.remainingMs) });
    },
    async requireReady(page: Page) {
      requireAvailable();
      assert(!page.isClosed(), "Messaging scenario prerequisite failed: its owned page is unavailable.");
      assert.equal(new URL(page.url()).origin, web.origin, "Messaging scenario prerequisite failed: its application origin changed.");
      await page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).waitFor();
      await page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
    },
  };
}

type MessageLayoutTarget = { conversationId: string; subject: string; width: number; height: number };
async function readMessageLayout(page: Page, expected: MessageLayoutTarget, fontsReady: boolean) {
  // Browser callbacks stay inline: esbuild keepNames helpers must not leak into
  // Playwright's isolated serialized page function.
  return page.evaluate(({ expected, fontsReady }) => {
      const region = document.querySelector('section[aria-label="Selected conversation"]');
      const header = region?.querySelector("header") ?? null;
      const heading = header?.querySelector("h2") ?? null;
      const history = region?.querySelector<HTMLElement>('[aria-label="Message history"]') ?? null;
      const composer = region?.querySelector<HTMLFormElement>('form[aria-label="Reply"]') ?? null;
      const input = composer?.querySelector("textarea") ?? null;
      const send = composer?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
      const inputStyle = input ? getComputedStyle(input) : null;
      const defaultHeight = inputStyle && input ? Math.max(parseFloat(inputStyle.minHeight), input.rows * parseFloat(inputStyle.lineHeight) + parseFloat(inputStyle.paddingTop) + parseFloat(inputStyle.paddingBottom) + parseFloat(inputStyle.borderTopWidth) + parseFloat(inputStyle.borderBottomWidth)) : null;
      const [headerBox, subjectBox, historyBox, composerBox, inputBox, sendBox] = [header, heading, history, composer, input, send].map((element) => element ? { x: element.getBoundingClientRect().x, y: element.getBoundingClientRect().y, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, bottom: element.getBoundingClientRect().bottom, right: element.getBoundingClientRect().right } : null);
      const visual = window.visualViewport;
      return {
        viewport: { width: innerWidth, height: innerHeight, visualWidth: visual?.width ?? innerWidth, visualHeight: visual?.height ?? innerHeight, visualTop: visual?.offsetTop ?? 0, visualLeft: visual?.offsetLeft ?? 0, scrollX, scrollY },
        fonts: { ready: fontsReady, status: document.fonts.status },
        state: { documentReady: document.readyState === "complete", visible: document.visibilityState === "visible", correctConversation: new URL(location.href).searchParams.get("conversation") === expected.conversationId, fullSubject: heading?.textContent === expected.subject, subjectCodePoints: [...(heading?.textContent ?? "")].length, subjectFocusable: heading?.getAttribute("tabindex") === "0", dialogOpen: !!document.querySelector('[role="dialog"]'), historyMessages: history?.querySelectorAll("article").length ?? 0, composerPresent: !!composer, editable: !!input && !input.disabled && !input.readOnly, emptyComposer: input?.value === "", sending: composer?.getAttribute("aria-busy") === "true", sendDisabled: send?.disabled ?? null, composerAtRest: !!inputBox && defaultHeight !== null && inputBox.height <= defaultHeight + 2 },
        rects: { header: headerBox, subject: subjectBox, history: historyBox, composer: composerBox, input: inputBox, send: sendBox },
        scrolling: { subjectTop: heading?.scrollTop ?? 0, historyTop: history?.scrollTop ?? 0, historyHeight: history?.scrollHeight ?? 0, historyClientHeight: history?.clientHeight ?? 0, visibleHistoryHeight: historyBox ? Math.max(0, Math.min(historyBox.bottom, (visual?.offsetTop ?? 0) + (visual?.height ?? innerHeight)) - Math.max(historyBox.y, visual?.offsetTop ?? 0)) : 0 },
        overflow: { scrollWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, horizontal: document.documentElement.scrollWidth > innerWidth + 1 },
      };
  }, { expected, fontsReady });
}
async function waitForStableMessageLayout(page: Page, expected: MessageLayoutTarget) {
  await page.bringToFront();
  const started = performance.now(); const deadline = started + 15_000;
  let fontTimer: ReturnType<typeof setTimeout> | undefined;
  const fontsReady = await Promise.race([
    page.evaluate(async () => { await document.fonts.ready; return true; }),
    new Promise<boolean>((resolveDeadline) => { fontTimer = setTimeout(() => resolveDeadline(false), 15_000); }),
  ]).finally(() => clearTimeout(fontTimer));
  let previous = ""; let stableFrames = 0; let frames = 0; let last = await readMessageLayout(page, expected, fontsReady);
  while (performance.now() < deadline) {
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    const painted = await Promise.race([
      page.evaluate(() => new Promise<boolean>((resolveFrame) => requestAnimationFrame(() => resolveFrame(true)))),
      new Promise<boolean>((resolveDeadline) => { frameTimer = setTimeout(() => resolveDeadline(false), Math.max(0, deadline - performance.now())); }),
    ]).finally(() => clearTimeout(frameTimer));
    if (!painted) break;
    last = await readMessageLayout(page, expected, fontsReady); frames++;
    const ready = last.viewport.width === expected.width && last.viewport.height === expected.height && last.fonts.ready && last.fonts.status === "loaded" && last.state.documentReady && last.state.visible && last.state.correctConversation && last.state.fullSubject && !last.state.dialogOpen && last.state.historyMessages === 2 && last.state.editable && last.state.emptyComposer && !last.state.sending && last.state.composerAtRest;
    const key = JSON.stringify(last);
    stableFrames = ready ? key === previous ? stableFrames + 1 : 1 : 0;
    previous = key;
    if (stableFrames >= 3) return { stable: true, frames, stableFrames, elapsedMs: performance.now() - started, layout: last };
  }
  return { stable: false, frames, stableFrames, elapsedMs: performance.now() - started, layout: last };
}

async function noHorizontalOverflow(page: Page) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "The messaging page has horizontal overflow.");
}
async function authoritativeBadge(page: Page, context: BrowserContext) {
  const response = await context.request.get(`${new URL(page.url()).origin}/api/messaging/unread-count`);
  assert.equal(response.status(), 200);
  const body: unknown = await response.json();
  assert(body && typeof body === "object" && "unreadMessages" in body && typeof body.unreadMessages === "string" && /^(0|[1-9][0-9]*)$/.test(body.unreadMessages));
  const count = body.unreadMessages;
  const expected = count === "0" ? "Messages, no unread messages" : `Messages, ${count} unread message${count === "1" ? "" : "s"}`;
  await page.locator("header").getByRole("link", { name: expected, exact: true }).waitFor();
}
async function absentPrivateNodes(locator: Locator, description: string) {
  try { await waitUntil(async () => await locator.count() === 0, description, 3_000); }
  catch {
    const metadata = await locator.evaluateAll((nodes) => nodes.slice(0, 6).map((node) => {
      const ancestors = []; let current: Element | null = node;
      for (let level = 0; current && level < 24; level++, current = current.parentElement) ancestors.push({ tag: current.tagName, hidden: current.hasAttribute("hidden"), ariaHidden: current.getAttribute("aria-hidden"), inert: current.hasAttribute("inert"), display: getComputedStyle(current).display });
      return ancestors;
    }));
    assert.fail(`${description} Remaining node metadata: ${JSON.stringify(metadata)}`);
  }
}
async function noDraftInDOM(page: Page, draft: string) {
  assert(!await page.evaluate((value) => [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")].some((field) => field.value.includes(value)), draft), "A private draft remains in a visible or hidden form control.");
}
async function selectSubject(page: Page, subject: string) {
  await page.getByRole("button", { name: new RegExp(subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await page.getByRole("heading", { name: subject, exact: true }).waitFor();
}
async function holdSuccessfulRead(page: Page, conversationId: string, trace?: (event: Record<string, unknown>) => void) {
  const pattern = `**/api/messaging/conversations/${conversationId}/read`;
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let outcome: { lastReadSequence: string; unreadCount: string } | null = null;
  const observed: { lastReadSequence: string; unreadCount: string }[] = [];
  const statuses: number[] = [];
  let delivered = false;
  let deliveryFailure: string | null = null;
  await page.route(pattern, async (route) => {
    const started = performance.now();
    const input: unknown = route.request().postDataJSON();
    const sequence = input && typeof input === "object" && "sequence" in input && typeof input.sequence === "string" && /^\d+$/.test(input.sequence) ? input.sequence : null;
    trace?.({ kind: "route-read-start", sequence });
    const response = await route.fetch();
    trace?.({ kind: "route-read-headers", sequence, status: response.status(), elapsedMs: performance.now() - started });
    statuses.push(response.status());
    if (response.status() !== 200) return route.fulfill({ response });
    const body: unknown = await response.json();
    assert(body && typeof body === "object" && "lastReadSequence" in body && typeof body.lastReadSequence === "string" && "unreadCount" in body && typeof body.unreadCount === "string");
    observed.push({ lastReadSequence: body.lastReadSequence, unreadCount: body.unreadCount });
    trace?.({ kind: "route-read-body", sequence, lastReadSequence: body.lastReadSequence, unreadCount: body.unreadCount });
    if (body.unreadCount !== "0") return route.fulfill({ response });
    outcome = { lastReadSequence: body.lastReadSequence, unreadCount: body.unreadCount };
    // Persist the real authorized read first. Delay only delivery so the test
    // can place a draft and keyboard focus before the authoritative UI update.
    await gate;
    trace?.({ kind: "route-read-released", sequence, elapsedMs: performance.now() - started });
    await route.fulfill({ response }).then(() => { delivered = true; trace?.({ kind: "route-read-fulfill-resolved", sequence, elapsedMs: performance.now() - started }); }, (error: unknown) => { deliveryFailure = error instanceof Error ? error.name : "Error"; trace?.({ kind: "route-read-fulfill-rejected", sequence, category: deliveryFailure, elapsedMs: performance.now() - started }); });
  });
  return {
    outcome: () => outcome,
    delivered: () => delivered,
    deliveryFailure: () => deliveryFailure,
    release,
    async wait(description: string) {
      try { await waitUntil(() => outcome !== null, description); }
      catch { assert.fail(`${description} Read HTTP statuses: ${JSON.stringify(statuses)}; cursor/count responses: ${JSON.stringify(observed)}`); }
    },
    async close() { release(); await page.unroute(pattern); },
  };
}
async function displayMessageHistory(page: Page) {
  await page.bringToFront();
  const history = page.locator('[aria-label="Message history"]');
  await history.scrollIntoViewIfNeeded();
  await history.evaluate((node) => { node.scrollTop = 0; });
  for (let step = 0; step < 90; step++) {
    // Wait for actual paint/visibility observers rather than assuming that
    // jumping to the latest bubble displayed every preceding unread message.
    await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
    const atEnd = await history.evaluate((node) => {
      const ended = node.scrollTop + node.clientHeight >= node.scrollHeight - 2;
      node.scrollTop += Math.max(80, node.clientHeight * 0.5);
      return ended;
    });
    if (atEnd) return;
  }
  assert.fail("The fixture history could not be displayed completely.");
}

test("real messaging browser workflows, privacy, read state and responsive accessibility", { timeout: 300_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student");
  const tutor = await environment.signIn("tutor");
  const subject = "GCSE algebra: browser enquiry";
  const initial = "Could we review x² + 4x + 4 = 0?\nI understand that 3 < 5 and would like to practise each step.";
  const reply = "Yes. We can factor the expression as (x + 2)² and work through a few examples.";
  const archiveReply = "A fresh algebra practice reply should return this archived enquiry to your active inbox.";
  let createdConversationId = "";
  const scenario = (name: string, operation: () => Promise<void>, requiresCreated = true, requiresStudent = true) => t.test(name, async () => {
    if (requiresCreated) assert.match(createdConversationId, /^[a-f0-9-]{36}$/, "Scenario prerequisite failed: the earlier persisted enquiry was not created.");
    environment.requireAvailable();
    if (requiresStudent) await environment.requireReady(student.page);
    await operation();
  });

  await t.test("the inbox uses actual stored conversations and the tutor has a reply-only new-message state", async () => {
    await student.page.getByRole("button", { name: /GCSE Mathematics tuition/ }).waitFor();
    assert(await student.page.getByLabel(/unread messages/).count() > 0);
    await noHorizontalOverflow(student.page);
    await student.page.screenshot({ path: resolve(screenshotDirectory, "desktop-inbox.png"), fullPage: true });
    const newTutorMessage = tutor.page.getByRole("button", { name: "New message", exact: true });
    await tutor.page.getByText("You can reply to your existing conversations.", { exact: true }).waitFor();
    assert(await newTutorMessage.count() === 0 || await newTutorMessage.isDisabled(), "A reply-only tutor must not have an enabled initiation action.");
    await authoritativeBadge(student.page, student.context);
  });

  await t.test("a student selects an eligible tutor and sends a persisted initial message through the accessible dialog", async () => {
    await student.page.bringToFront();
    await student.page.getByRole("button", { name: "New message", exact: true }).click();
    const dialog = student.page.getByRole("dialog", { name: "New message" });
    await dialog.waitFor();
    const recipient = dialog.getByRole("combobox", { name: "To", exact: true });
    assert(await recipient.evaluate((node) => node === document.activeElement));
    for (const direction of ["Tab", "Shift+Tab"]) for (let tab = 0; tab < 10; tab++) {
      await student.page.keyboard.press(direction);
      assert(await dialog.evaluate((node) => node.contains(document.activeElement)), "Dialog keyboard focus escaped its focus trap.");
    }
    await recipient.fill("Rowan");
    await dialog.getByRole("option", { name: /Rowan Ellis/ }).waitFor();
    await recipient.press("ArrowDown");
    await recipient.press("Enter");
    await dialog.getByLabel("Subject", { exact: true }).fill("x".repeat(151));
    await dialog.getByLabel("Message", { exact: true }).fill("x".repeat(10_001));
    await dialog.getByRole("button", { name: "Send message", exact: true }).click();
    await dialog.getByText("Use no more than 150 characters.", { exact: true }).waitFor();
    await dialog.getByText("Use no more than 10,000 characters.", { exact: true }).waitFor();
    assert(await dialog.getByLabel("Subject", { exact: true }).evaluate((node) => node === document.activeElement));
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.getByText("Discard this unsent draft?", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Keep writing", exact: true }).click();
    assert.equal(await dialog.getByLabel("Subject", { exact: true }).inputValue(), "x".repeat(151));
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.getByRole("button", { name: "Discard draft", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await student.page.getByRole("button", { name: "New message", exact: true }).click();
    assert.equal(await dialog.getByLabel("Subject", { exact: true }).inputValue(), "");
    await recipient.fill("Rowan");
    await dialog.getByRole("option", { name: /Rowan Ellis/ }).click();
    await dialog.getByLabel("Subject", { exact: true }).fill(subject);
    await dialog.getByLabel("Message", { exact: true }).fill(initial);
    await student.page.screenshot({ path: resolve(screenshotDirectory, "desktop-new-message.png"), fullPage: true });
    await dialog.getByRole("button", { name: "Send message", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
    createdConversationId = new URL(student.page.url()).searchParams.get("conversation") ?? "";
    assert.match(createdConversationId, /^[a-f0-9-]{36}$/);
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1 AND body=$2', [createdConversationId, initial])).rows[0].count, 1);
    await student.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(initial, { exact: true }).waitFor();
  });

  await scenario("the tutor manually refreshes and replies; the student retrieves chronological authoritative history", async () => {
    await tutor.page.bringToFront();
    await tutor.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await selectSubject(tutor.page, subject);
    const composer = tutor.page.getByRole("textbox", { name: /Reply|Write a reply/ }).first();
    await composer.fill(reply);
    await composer.press("Control+Enter");
    await tutor.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(reply, { exact: true }).waitFor();
    await student.page.bringToFront();
    await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click();
    await student.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(reply, { exact: true }).waitFor();
    const persisted = await environment.pool.query<{ body: string }>('SELECT body FROM message WHERE "conversationId"=$1 ORDER BY sequence', [createdConversationId]);
    assert.deepEqual(persisted.rows.map((row) => row.body), [initial, reply]);
    const positions = await student.page.getByRole("list", { name: "Conversation messages", exact: true }).evaluate((list, { initial, reply }) => {
      const nodes = [...list.querySelectorAll("p")];
      return { initial: nodes.find((node) => node.textContent === initial)?.getBoundingClientRect().top, reply: nodes.find((node) => node.textContent === reply)?.getBoundingClientRect().top };
    }, { initial, reply });
    assert(typeof positions.initial === "number" && typeof positions.reply === "number" && positions.initial < positions.reply);
    await student.page.screenshot({ path: resolve(screenshotDirectory, "desktop-conversation.png"), fullPage: true });
  });

  await scenario("visible contiguous messages advance only the current member's persistent read cursor", async () => {
    await student.page.bringToFront();
    await student.page.getByRole("list", { name: "Conversation messages", exact: true }).getByRole("article", { name: "Message from Rowan Ellis", exact: true }).last().scrollIntoViewIfNeeded();
    await student.page.locator('[aria-label="Message history"]').evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await waitUntil(async () => (await environment.pool.query<{ sequence: string }>(`SELECT p."lastReadSequence"::text AS sequence FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 AND i."userId"=$2`, [createdConversationId, environment.members.student.userId])).rows[0]?.sequence === "2", "Displayed incoming messages did not advance the student's read cursor.");
    await student.page.reload();
    await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
    const own = await environment.pool.query<{ sequence: string }>(`SELECT p."lastReadSequence"::text AS sequence FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 AND i."userId"=$2`, [createdConversationId, environment.members.student.userId]);
    assert.equal(own.rows[0].sequence, "2");
  });

  await scenario("conversation drafts stay separate and a lost reply acknowledgement retries with one client key", async () => {
    await student.page.bringToFront();
    const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
    const pending = "Please keep this algebra question while I check another conversation.";
    const other = "A separate unsent mathematics draft.";
    await composer.fill(pending);
    await selectSubject(student.page, "GCSE Mathematics tuition");
    await composer.fill(other);
    await selectSubject(student.page, subject);
    assert.equal(await composer.inputValue(), pending);
    await composer.press("End");
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), `${pending}\n`, "Enter must insert a line break.");
    await composer.fill(pending);
    const before = (await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [createdConversationId])).rows[0].count;
    await composer.dispatchEvent("compositionstart");
    await composer.press("Control+Enter");
    await composer.dispatchEvent("compositionend");
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [createdConversationId])).rows[0].count, before, "An active input composition must not submit.");
    const keys: string[] = [];
    const replyRoute = `**/api/messaging/conversations/${createdConversationId}/messages`;
    await student.page.route(replyRoute, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const payload: unknown = route.request().postDataJSON();
      assert(payload && typeof payload === "object" && "clientMessageId" in payload && typeof payload.clientMessageId === "string");
      keys.push(payload.clientMessageId);
      if (keys.length !== 1) return route.continue();
      // The authoritative write succeeds, but its acknowledgement is lost.
      // Only the generic failure reaches the browser, exercising a safe retry.
      const persisted = await route.fetch();
      assert.equal(persisted.status(), 201);
      await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"Messaging is temporarily unavailable."}' });
    });
    await withBrowserCleanup(async () => {
      await composer.press("Control+Enter");
      await student.page.getByRole("alert").filter({ hasText: /try again|unavailable|could not|unable/i }).first().waitFor();
      assert.equal(await composer.inputValue(), pending);
      await composer.press("Control+Enter");
      await waitUntil(async () => await composer.inputValue() === "", "A successful retry did not clear only the sent draft.");
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1]);
      assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1 AND body=$2', [createdConversationId, pending])).rows[0].count, 1);
      await selectSubject(student.page, "GCSE Mathematics tuition");
      assert.equal(await composer.inputValue(), other);
      await selectSubject(student.page, subject);
      assert.equal(await composer.inputValue(), "");
    }, [{ name: "reply-acknowledgement-interception", run: () => student.page.unroute(replyRoute) }]);
  });

  await scenario("latest-page visibility cannot consume an unloaded unread gap and first-unread history can be read in order", async () => {
    await student.page.goto(`${environment.web.origin}/messages?conversation=${environment.conversations.history}`);
    await student.page.getByRole("heading", { name: "Exam practice and revision notes", exact: true }).waitFor();
    const history = student.page.locator('[aria-label="Message history"]');
    await history.locator('[data-read-sequence="66"]').first().waitFor({ state: "attached" });
    assert.equal(await history.locator('[data-read-sequence="1"]').count(), 0);
    const readSequence = async () => (await environment.pool.query<{ sequence: string }>(`SELECT p."lastReadSequence"::text AS sequence FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 AND i."userId"=$2`, [environment.conversations.history, environment.members.student.userId])).rows[0].sequence;
    await history.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await student.page.waitForTimeout(650);
    assert.equal(await readSequence(), "0", "Reading a latest page must leave its sixteen-message unread gap untouched.");
    await student.page.getByRole("button", { name: "Go to first unread", exact: true }).click();
    await history.locator('[data-read-sequence="1"]').first().waitFor({ state: "attached" });
    await absentPrivateNodes(history.locator('[data-read-sequence="66"]'), "First-unread pagination retained unloaded latest-page nodes.");
    const readLoadedPage = async () => {
      await history.evaluate((node) => { node.scrollTop = 0; });
      for (let step = 0; step < 90; step++) {
        const atEnd = await history.evaluate((node) => { const ended = node.scrollTop + node.clientHeight >= node.scrollHeight - 2; node.scrollTop += Math.max(80, node.clientHeight * 0.5); return ended; });
        await student.page.waitForTimeout(35);
        if (atEnd) break;
      }
      await student.page.waitForTimeout(650);
    };
    await readLoadedPage();
    await waitUntil(async () => await readSequence() === "50", "Displayed first-unread history did not advance contiguously through its first page.");
    await student.page.getByRole("button", { name: "Load newer messages", exact: true }).click();
    await history.locator('[data-read-sequence="66"]').first().waitFor({ state: "attached" });
    await readLoadedPage();
    await waitUntil(async () => await readSequence() === "66", "Displayed second history page did not persist its final read cursor.");
    await student.page.getByRole("button", { name: "Jump to latest messages", exact: true }).click();
    await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
    await history.locator('[data-read-sequence="1"]').first().waitFor({ state: "attached" });
    assert.equal(await history.locator("article").count(), 66);
    await student.page.goto(`${environment.web.origin}/messages?conversation=${createdConversationId}`);
    await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
  });

  await scenario("search and archived filters apply to server records and restoring preserves messages", async () => {
    const search = student.page.getByLabel("Search messages", { exact: true });
    await withBrowserCleanup(async () => {
      await search.fill("A-level Physics");
      await student.page.getByRole("button", { name: "Archived", exact: true }).click();
      await selectSubject(student.page, "A-level Physics planning");
      await student.page.getByRole("button", { name: "Conversation options", exact: true }).click();
      await student.page.getByRole("menuitem", { name: "Restore conversation", exact: true }).click();
      await student.page.getByRole("button", { name: "All", exact: true }).click();
      await selectSubject(student.page, "A-level Physics planning");
      await student.page.getByRole("button", { name: "Conversation options", exact: true }).click();
      await student.page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
      await waitUntil(async () => !new URL(student.page.url()).searchParams.has("conversation"), "Archiving did not return to the inbox.");
      assert.equal(await student.page.getByRole("button", { name: /A-level Physics planning/ }).count(), 0);
      await student.page.getByRole("button", { name: "Archived", exact: true }).click();
      await selectSubject(student.page, "A-level Physics planning");
      await student.page.getByRole("button", { name: "Conversation options", exact: true }).click();
      await student.page.getByRole("menuitem", { name: "Restore conversation", exact: true }).click();
      await student.page.getByRole("button", { name: "All", exact: true }).click();
      await selectSubject(student.page, "A-level Physics planning");
      assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [environment.conversations.archived])).rows[0].count, 2);
    }, [
      { name: "archive-search", run: () => search.fill("") },
      { name: "archive-filter", run: () => student.page.getByRole("button", { name: "All", exact: true }).click() },
    ]);
  });

  await scenario("newly denied access clears the displayed history, inbox preview and unsent draft", async () => {
    await selectSubject(student.page, "GCSE Mathematics tuition");
    const deniedDraft = "This fictional mathematics draft must be cleared when access is lost.";
    await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(deniedDraft);
    await withBrowserCleanup(async () => {
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [environment.conversations.maths]);
      await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click();
      await student.page.getByRole("status").filter({ hasText: /conversation.*no longer available/i }).waitFor();
      assert.notEqual(new URL(student.page.url()).searchParams.get("conversation"), environment.conversations.maths);
      assert.equal(await student.page.getByRole("button", { name: /GCSE Mathematics tuition/ }).count(), 0);
      assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count(), 0);
      await absentPrivateNodes(student.page.getByText("Hello Rowan, could we discuss support with algebra and exam technique?", { exact: true }), "Access loss retained a private message in the DOM.");
      await noDraftInDOM(student.page, deniedDraft);
    }, [
      { name: "restriction-fixture", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [environment.conversations.maths]) },
      { name: "restriction-navigation", run: async () => { await student.page.goto(`${environment.web.origin}/messages?conversation=${environment.conversations.maths}`); await student.page.getByRole("heading", { name: "GCSE Mathematics tuition", exact: true }).waitFor(); } },
    ]);
    assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), "");
  });

  await scenario("browser Back and Forward retain one workspace and leaving Messages erases all private DOM and drafts", async () => {
    const firstDraft = "An algebra draft kept only while the messages workspace is open.";
    const secondDraft = "A different mathematics draft that must clear on Dashboard navigation.";
    const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
    const began = performance.now(); const events: Record<string, unknown>[] = []; const pending = new Set<Promise<void>>();
    const record = (event: Record<string, unknown>) => { if (events.length < 256) events.push({ atMs: Number((performance.now() - began).toFixed(3)), ...event }); };
    const responded = (response: Response) => {
      const path = new URL(response.url()).pathname;
      const selected = path === `/api/messaging/conversations/${createdConversationId}/summary` ? "first" : path === `/api/messaging/conversations/${environment.conversations.maths}/summary` ? "second" : null;
      const batch = path === "/api/messaging/draft-access";
      if (!selected && !batch) return;
      record({ kind: "permission-headers", selected, batch, status: response.status() });
      const task = response.json().then((value: unknown) => {
        if (!value || typeof value !== "object") return;
        if (selected && "conversation" in value && value.conversation && typeof value.conversation === "object" && "readAccessGeneration" in value.conversation && "canReply" in value.conversation) record({ kind: "permission-body", selected, generation: value.conversation.readAccessGeneration, canReply: value.conversation.canReply });
        if (batch && "items" in value && Array.isArray(value.items)) for (const item of value.items) if (item && typeof item === "object" && "conversationId" in item && (item.conversationId === createdConversationId || item.conversationId === environment.conversations.maths) && "canRead" in item && "readAccessGeneration" in item) record({ kind: "draft-permission-body", selected: item.conversationId === createdConversationId ? "first" : "second", canRead: item.canRead, generation: item.readAccessGeneration });
      }).catch((error: unknown) => record({ kind: "permission-body-unavailable", category: error instanceof Error ? error.name : "Error" })).finally(() => pending.delete(task)); pending.add(task);
    };
    student.page.on("response", responded);
    const snapshot = async (phase: string, expected: string, conversationId: string) => {
      const state = await composer.evaluate((node, input) => { const field = node as HTMLTextAreaElement; return { value: field.value, valueMatches: field.value === input.expected, valueEmpty: field.value === "", editable: !field.readOnly && !field.disabled, readOnly: field.readOnly, disabled: field.disabled, connected: field.isConnected, focused: field === document.activeElement,
        selectedStillCorrect: new URL(location.href).searchParams.get("conversation") === input.conversationId, checkingAccess: [...document.querySelectorAll('[role="status"]')].some((status) => status.getClientRects().length > 0 && status.textContent?.includes("Checking conversation access")), historyNodes: document.querySelectorAll("[data-message-id]").length }; }, { expected, conversationId });
      const { value, ...safe } = state; record({ kind: "composer-snapshot", phase, ...safe }); return value;
    };
    try {
    await selectSubject(student.page, subject);
    await composer.fill(firstDraft);
    await snapshot("after-first-fill", firstDraft, createdConversationId);
    await selectSubject(student.page, "GCSE Mathematics tuition");
    await composer.fill(secondDraft);
    await snapshot("after-second-fill", secondDraft, environment.conversations.maths);
    await student.page.goBack();
    await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
    await snapshot("after-back-heading", firstDraft, createdConversationId);
    const restoredBack = await editableComposerState(composer);
    assert.equal(restoredBack.value, firstDraft);
    await student.page.goForward();
    await student.page.getByRole("heading", { name: "GCSE Mathematics tuition", exact: true }).waitFor();
    await snapshot("after-forward-heading", secondDraft, environment.conversations.maths);
    const restoredForward = await editableComposerState(composer);
    assert.equal(restoredForward.value, secondDraft);
    assert.equal(await student.page.getByRole("heading", { name: "Messages", exact: true, includeHidden: true }).count(), 1);
    assert.equal(await student.page.locator('[aria-label="Selected conversation"]').count(), 1);
    await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click();
    await student.page.waitForURL(`${environment.web.origin}/dashboard`);
    await absentPrivateNodes(student.page.getByText("Hello Rowan, could we discuss support with algebra and exam technique?", { exact: true }), "Leaving Messages retained a private history node.");
    await absentPrivateNodes(student.page.getByText(subject, { exact: true }), "Leaving Messages retained a private subject node.");
    await noDraftInDOM(student.page, firstDraft);
    await noDraftInDOM(student.page, secondDraft);
    await student.page.locator("header").getByRole("link", { name: /^Messages/ }).click();
    await student.page.waitForURL(`${environment.web.origin}/messages`);
    await selectSubject(student.page, "GCSE Mathematics tuition");
    const restoredAfterDashboard = await editableComposerState(composer);
    assert.equal(restoredAfterDashboard.value, "");
    } finally {
      student.page.off("response", responded); await Promise.allSettled([...pending]);
      await writeFile(resolve(root, "dist/messaging-browser/navigation-draft-passive.json"), `${JSON.stringify(events, null, 2)}\n`);
    }
  });

  await scenario("a guardian creates supervised contact and unrelated members cannot retrieve private history", async () => {
    await environment.requireReady(tutor.page);
    const guardian = await environment.signIn("guardian");
    const ownedContexts = [guardian.context];
    await withBrowserCleanup(async () => {
    await guardian.page.getByRole("button", { name: "New message", exact: true }).click();
    const dialog = guardian.page.getByRole("dialog", { name: "New message" });
    await dialog.getByLabel("This enquiry is for", { exact: true }).selectOption(environment.members.minor.userId);
    await dialog.getByRole("combobox", { name: "To", exact: true }).fill("Rowan");
    await dialog.getByRole("option", { name: /Rowan Ellis/ }).click();
    await dialog.getByText("Supervised conversation", { exact: true }).waitFor();
    await dialog.getByText(/Taylor Morgan.*Jamie Morgan.*Rowan Ellis/).waitFor();
    const supervisedSubject = "Guardian supervised browser enquiry";
    const supervisedBody = "Could we arrange supervised revision support for Taylor?";
    await dialog.getByLabel("Subject", { exact: true }).fill(supervisedSubject);
    await dialog.getByLabel("Message", { exact: true }).fill(supervisedBody);
    await dialog.getByRole("button", { name: "Send message", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await guardian.page.getByRole("heading", { name: supervisedSubject, exact: true }).waitFor();
    const supervisedId = new URL(guardian.page.url()).searchParams.get("conversation");
    assert(supervisedId);
    const minor = await environment.signIn("minor");
    ownedContexts.push(minor.context);
    await selectSubject(minor.page, supervisedSubject);
    await minor.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(supervisedBody, { exact: true }).waitFor();
    await tutor.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await selectSubject(tutor.page, supervisedSubject);
    const supervisedReply = "I can help Taylor work through revision questions while Jamie remains included.";
    await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(supervisedReply);
    await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
    await tutor.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(supervisedReply, { exact: true }).waitFor();
    await minor.page.getByRole("button", { name: "Refresh conversation", exact: true }).click();
    await minor.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(supervisedReply, { exact: true }).waitFor();
    assert.equal((await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM conversation_participant WHERE "conversationId"=$1', [supervisedId])).rows[0].count, 3);
    await minor.page.screenshot({ path: resolve(screenshotDirectory, "desktop-supervised-conversation.png"), fullPage: true });
    const unrelated = await environment.signIn("unrelated");
    ownedContexts.push(unrelated.context);
    await unrelated.page.goto(`${environment.web.origin}/messages?conversation=${supervisedId}`);
    await unrelated.page.getByRole("status").filter({ hasText: /conversation.*no longer available/i }).waitFor();
    assert.notEqual(new URL(unrelated.page.url()).searchParams.get("conversation"), supervisedId);
    assert.equal(await unrelated.page.getByText(supervisedBody, { exact: true }).count(), 0);
    assert.equal(await unrelated.page.getByText(supervisedReply, { exact: true }).count(), 0);
    }, [{ name: "supervised-scenario-contexts", run: () => cleanupBrowserFixture(ownedContexts.map((context, index) => ({ name: `supervised-context-${index}`, run: () => context.close() }))) }]);
  }, false, false);

  await scenario("a restricted account cannot initiate contact through the browser", async () => {
    const restricted = await environment.signIn("restricted");
    await withBrowserCleanup(async () => {
    const start = restricted.page.getByRole("button", { name: "New message", exact: true });
    await waitUntil(async () => await start.count() > 0, "The restricted account's initiation state did not load.");
    assert(await start.isDisabled());
    await restricted.page.getByText("Messaging is not yet available for this account.", { exact: true }).waitFor();
    assert.equal(await restricted.page.getByRole("textbox", { name: "Write a reply", exact: true }).count(), 0);
    }, [{ name: "restricted-scenario-context", run: () => restricted.context.close() }]);
  }, false, false);

  await scenario("a valid 150-character subject and 10,000-character Unicode reply persist and wrap on mobile", async () => {
    let phase = "compose";
    let target: MessageLayoutTarget | null = null;
    let measured: Awaited<ReturnType<typeof waitForStableMessageLayout>> | null = null;
    await withBrowserCleanup(async () => {
    try {
    await student.page.bringToFront();
    const suffix = " 🧮 Mathematics x² + y²";
    const longSubject = "W".repeat(150 - [...suffix].length) + suffix;
    const ending = "\nPlease review x² + y² = z², π ≈ 3.14159 and the symbol 🧮.";
    const longBody = "L".repeat(10_000 - [...ending].length) + ending;
    await student.page.getByRole("button", { name: "New message", exact: true }).click();
    const dialog = student.page.getByRole("dialog", { name: "New message" });
    await dialog.getByRole("combobox", { name: "To", exact: true }).fill("Rowan");
    await dialog.getByRole("option", { name: /Rowan Ellis/ }).click();
    await dialog.getByLabel("Subject", { exact: true }).fill(longSubject);
    await dialog.getByLabel("Message", { exact: true }).fill("Long-subject wrapping and plain-text message checks.");
    await dialog.getByRole("button", { name: "Send message", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await student.page.getByRole("heading", { name: longSubject, exact: true }).waitFor();
    const id = new URL(student.page.url()).searchParams.get("conversation");
    assert(id);
    const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
    await composer.fill(longBody);
    await student.page.getByRole("button", { name: "Send reply", exact: true }).click();
    await waitUntil(async () => await composer.inputValue() === "", "A valid maximum-length reply was not accepted.");
    const saved = (await environment.pool.query<{ subjectLength: number; bodyLength: number; count: number }>(`SELECT char_length(c.subject) AS "subjectLength",max(char_length(m.body)) AS "bodyLength",count(*)::int AS count FROM conversation c JOIN message m ON m."conversationId"=c.id WHERE c.id=$1 GROUP BY c.subject`, [id])).rows[0];
    assert.deepEqual(saved, { subjectLength: 150, bodyLength: 10_000, count: 2 });
    assert.equal(await student.page.getByRole("list", { name: "Conversation messages", exact: true }).locator("article").count(), 2);
    target = { conversationId: id, subject: longSubject, width: 390, height: 844 };
    phase = "resize-and-settle";
    await student.page.setViewportSize({ width: 390, height: 844 });
    measured = await waitForStableMessageLayout(student.page, target);
    assert(measured.stable, "The correct mobile conversation did not reach a nonpending, nonsending layout with three stable animation-frame samples.");
    await noHorizontalOverflow(student.page);
    const subjectHeading = student.page.getByRole("heading", { name: longSubject, exact: true });
    const heading = measured.layout.rects.subject;
    assert(heading && heading.width < 390 && heading.height > 30 && heading.height <= 97, "A valid long subject must wrap within a bounded conversation header.");
    assert(measured.layout.state.fullSubject && measured.layout.state.subjectCodePoints === 150, "The complete valid subject must remain available to keyboard users.");
    assert.equal(await subjectHeading.getAttribute("tabindex"), "0");
    phase = "keyboard-subject-scroll";
    await subjectHeading.focus();
    await subjectHeading.press("End");
    await waitUntil(async () => await subjectHeading.evaluate((node) => node.scrollTop > 0), "The bounded long subject could not be scrolled with the keyboard.");
    measured = await waitForStableMessageLayout(student.page, target);
    assert(measured.stable, "The keyboard-accessible mobile conversation did not retain stable dimensions.");
    phase = "stable-layout-assertions";
    const history = student.page.locator('[aria-label="Message history"]');
    const historyBounds = measured.layout.rects.history;
    assert(historyBounds && historyBounds.height >= 120, "A valid long subject leaves too little visible message history.");
    assert(measured.layout.scrolling.visibleHistoryHeight >= 120, "The stable mobile history has fewer than120 pixels intersecting the visible viewport.");
    const sendBounds = measured.layout.rects.send;
    assert(sendBounds && sendBounds.y >= 0 && sendBounds.y + sendBounds.height <= 845, "A valid long subject clips the mobile send action.");
    assert(measured.layout.state.editable && measured.layout.state.emptyComposer && !measured.layout.state.sending, "The settled reply composer must remain usable after the acknowledged send.");
    assert(!measured.layout.overflow.horizontal, "The stable mobile conversation introduced horizontal page overflow.");
    await history.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await student.page.screenshot({ path: resolve(screenshotDirectory, "mobile-long-text-390.png"), fullPage: true });
    await writeFile(resolve(root, "dist/messaging-browser/mobile-layout.json"), `${JSON.stringify({ fictional: true, browser: { engine: "chromium", version: environment.browser.version() }, expected: { width: 390, height: 844, subjectCodePoints: 150, messageCodePoints: 10_000 }, ...measured }, null, 2)}\n`);
    console.log("Messaging mobile layout:", JSON.stringify({ stableFrames: measured.stableFrames, headerHeight: measured.layout.rects.header?.height, subjectHeight: heading.height, historyHeight: historyBounds.height, visibleHistoryHeight: measured.layout.scrolling.visibleHistoryHeight, composerHeight: measured.layout.rects.composer?.height, sendBottom: sendBounds.bottom, fonts: measured.layout.fonts.status }));
    } catch (error) {
      try {
        await cleanupBrowserFixture([
          { name: "mobile-layout-failure-diagnostics", run: async () => {
            const layout = target ? await readMessageLayout(student.page, target, measured?.layout.fonts.ready ?? false) : null;
            const diagnostics = { fictional: true, phase, browser: { engine: "chromium", version: environment.browser.version() }, expected: { width: 390, height: 844, subjectCodePoints: 150, messageCodePoints: 10_000 }, settled: measured?.stable ?? false, stableFrames: measured?.stableFrames ?? 0, layout };
            console.error("Sanitized mobile layout failure:", JSON.stringify(diagnostics));
            await writeFile(resolve(root, "dist/messaging-browser/mobile-layout-failure.json"), `${JSON.stringify(diagnostics, null, 2)}\n`);
          } },
          { name: "mobile-layout-failure-screenshot", run: () => student.page.screenshot({ path: resolve(screenshotDirectory, "mobile-long-text-390-failure.png"), fullPage: true }) },
        ]);
      } catch (diagnosticFailure) { throw new AggregateError([error, diagnosticFailure], "Mobile layout validation and diagnostic capture both failed."); }
      throw error;
    }
    }, [
      { name: "mobile-layout-viewport", run: () => student.page.setViewportSize({ width: 1440, height: 1000 }) },
      { name: "mobile-layout-conversation", run: async () => { await student.page.goto(`${environment.web.origin}/messages?conversation=${createdConversationId}`); await student.page.getByRole("heading", { name: subject, exact: true }).waitFor(); } },
    ]);
  });

  await scenario("desktop, tablet and mobile widths remain usable with accessible Back navigation", async () => {
    await withBrowserCleanup(async () => {
    await student.page.goto(`${environment.web.origin}/messages?conversation=${createdConversationId}`);
    await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
    for (const width of [360, 390, 768, 1024, 1440]) {
      await student.page.setViewportSize({ width, height: width < 768 ? 844 : 1000 });
      await noHorizontalOverflow(student.page);
      const composer = student.page.getByRole("textbox", { name: /Reply|Write a reply/ }).first();
      await composer.waitFor();
      await composer.scrollIntoViewIfNeeded();
      assert(await composer.isVisible());
      if (width === 390) {
        const sendBounds = await student.page.getByRole("button", { name: "Send reply", exact: true }).boundingBox();
        assert(sendBounds && sendBounds.y >= 0 && sendBounds.y + sendBounds.height <= 845, "The mobile send action is outside the visible viewport.");
      }
      if (width === 390 || width === 768) await student.page.screenshot({ path: resolve(screenshotDirectory, `conversation-${width}.png`), fullPage: true });
    }
    await student.page.setViewportSize({ width: 390, height: 844 });
    await student.page.getByRole("button", { name: "Back to messages", exact: true }).click();
    await student.page.getByRole("button", { name: new RegExp(subject) }).first().waitFor();
    await student.page.screenshot({ path: resolve(screenshotDirectory, "mobile-inbox-390.png"), fullPage: true });
    await student.page.getByRole("button", { name: "New message", exact: true }).click();
    const dialog = student.page.getByRole("dialog", { name: "New message" });
    await dialog.waitFor();
    const bounds = await dialog.boundingBox();
    assert(bounds && bounds.x >= -1 && bounds.x + bounds.width <= 391 && bounds.y >= -1 && bounds.y + bounds.height <= 845);
    await student.page.screenshot({ path: resolve(screenshotDirectory, "mobile-dialog-390.png"), fullPage: true });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    assert(await student.page.getByRole("button", { name: "New message", exact: true }).evaluate((node) => node === document.activeElement));
    }, [
      { name: "responsive-viewport", run: () => student.page.setViewportSize({ width: 1440, height: 1000 }) },
      { name: "responsive-workspace", run: async () => { await student.page.goto(`${environment.web.origin}/messages?conversation=${createdConversationId}`); await student.page.getByRole("heading", { name: subject, exact: true }).waitFor(); } },
    ]);
  });

  await scenario("messaging works without a realtime listener and private requests produce no unhandled errors", async () => {
    assert.equal(environment.pageErrors(), 0);
    assert(!student.page.url().includes(encodeURIComponent(initial)));
    await noHorizontalOverflow(student.page);
  });

  await scenario("a genuinely new tutor reply restores personal archives with an unread latest preview after manual refresh", async () => {
    await student.page.setViewportSize({ width: 1440, height: 1000 });
    const row = (page: Page) => page.getByRole("button", { name: new RegExp(subject) });
    for (const member of [student, tutor]) {
      await member.page.bringToFront();
      await member.page.getByRole("button", { name: "All", exact: true }).click();
      await member.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
      await selectSubject(member.page, subject);
      await member.page.getByRole("button", { name: "Conversation options", exact: true }).click();
      await member.page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
      await waitUntil(async () => !new URL(member.page.url()).searchParams.has("conversation"), "Archiving did not return to the member's inbox.");
      await waitUntil(async () => await row(member.page).count() === 0, "The personally archived conversation remains in All.");
      await member.page.getByRole("button", { name: "Archived", exact: true }).click();
      await row(member.page).waitFor();
    }
    await selectSubject(tutor.page, subject);
    const incoming = archiveReply;
    await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(incoming);
    const sent = tutor.page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/messaging/conversations/${createdConversationId}/messages`);
    await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
    assert.equal((await sent).status(), 201);
    await tutor.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(incoming, { exact: true }).waitFor();
    await waitUntil(async () => await row(tutor.page).count() === 0, "The sender's restored conversation remains in Archived.");
    await student.page.bringToFront();
    await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await waitUntil(async () => await row(student.page).count() === 0, "The recipient's restored conversation remains in Archived.");
    await student.page.getByRole("button", { name: "All", exact: true }).click();
    await row(student.page).waitFor();
    await row(student.page).getByText(incoming, { exact: true }).waitFor();
    assert.equal(await row(student.page).getByLabel(/^[1-9][0-9]* unread messages$/).count(), 1);
    const membership = await environment.pool.query<{ archived: boolean }>(`SELECT p."archivedAt" IS NOT NULL AS archived FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1 AND i."userId"=ANY($2::text[])`, [createdConversationId, [environment.members.student.userId, environment.members.tutor.userId]]);
    assert.equal(membership.rowCount, 2);
    assert(membership.rows.every((member) => !member.archived));
  });

  await scenario("Unread removes a fully read row without changing the selected history, URL, draft or keyboard focus", async () => {
    await student.page.bringToFront();
    const row = student.page.getByRole("button", { name: new RegExp(subject) });
    const held = await holdSuccessfulRead(student.page, createdConversationId);
    const draft = "Keep this unsent algebra question and my keyboard focus while the unread row disappears.";
    let originalEditor: ElementHandle<HTMLElement | SVGElement> | null = null;
    await withBrowserCleanup(async () => {
      await student.page.getByRole("button", { name: "Unread", exact: true }).click();
      await row.waitFor();
      assert.equal(await row.getByLabel(/^[1-9][0-9]* unread messages$/).count(), 1);
      await selectSubject(student.page, subject);
      const selectedURL = student.page.url();
      const history = student.page.getByRole("list", { name: "Conversation messages", exact: true });
      await history.getByText(archiveReply, { exact: true }).waitFor({ state: "attached" });
      await displayMessageHistory(student.page);
      await held.wait("The displayed incoming messages did not produce a successful read response.");
      const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
      await composer.fill(draft);
      originalEditor = await composer.elementHandle(); assert(originalEditor);
      assert(await composer.evaluate((node) => node === document.activeElement));
      const unreadRequests = student.unreadRequests();
      held.release();
      await waitUntil(() => held.delivered(), "The real read response was not delivered.");
      await waitUntil(async () => await row.count() === 0, "A fully read conversation remains in Unread without manual refresh.");
      const continuity = await editableComposerState(composer, draft, originalEditor);
      assert.equal(held.outcome()?.unreadCount, "0");
      assert.equal(student.page.url(), selectedURL);
      await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
      assert(await history.isVisible());
      assert(continuity.editable);
      assert.equal(continuity.value, draft);
      assert(continuity.focused, "Removing the Unread row moved keyboard focus.");
      assert(continuity.sameEditor, "Removing the Unread row replaced the reply editor.");
      await waitUntil(() => student.unreadRequests() > unreadRequests, "A successful local read did not refresh the global unread total while realtime is unavailable.");
      await authoritativeBadge(student.page, student.context);
      await student.page.getByRole("button", { name: "All", exact: true }).click();
      await row.waitFor();
      assert.equal(await row.getByLabel(/unread messages$/).count(), 0);
      await selectSubject(student.page, subject);
      const afterFilter = await editableComposerState(composer, draft, originalEditor);
      assert.equal(afterFilter.value, draft); assert(afterFilter.sameEditor);
    }, [{ name: "unread-acknowledgement-interception", run: () => held.close() }, { name: "original unread reply editor", run: () => originalEditor?.dispose() }]);
  });

  await scenario("a read acknowledgement received after switching to All updates its real stale inbox snapshot", async () => {
    const diagnosticStarted = performance.now();
    const diagnosticEvents: Record<string, unknown>[] = [];
    let diagnosticPhase = "before-tutor-send";
    const record = (event: Record<string, unknown>) => { if (diagnosticEvents.length < 512) diagnosticEvents.push({ atMs: Number((performance.now() - diagnosticStarted).toFixed(3)), phase: diagnosticPhase, ...event }); };
    const ordinal = new Map<Request, number>(); let nextOrdinal = 0;
    const category = (request: Request) => { const url = new URL(request.url()); return url.pathname === `/api/messaging/conversations/${createdConversationId}/read` ? "read" : url.pathname === `/api/messaging/conversations/${createdConversationId}/summary` ? "summary" : url.pathname === "/api/messaging/conversations" ? "list" : null; };
    const started = (request: Request) => { const kind = category(request); if (!kind) return; ordinal.set(request, ++nextOrdinal); const url = new URL(request.url()); const input: unknown = kind === "read" ? request.postDataJSON() : null; record({ kind: "request", category: kind, ordinal: ordinal.get(request), folder: kind === "list" && ["all", "unread", "archived"].includes(url.searchParams.get("folder") ?? "") ? url.searchParams.get("folder") : null, sequence: input && typeof input === "object" && "sequence" in input && typeof input.sequence === "string" && /^\d+$/.test(input.sequence) ? input.sequence : null }); };
    const pending = new Set<Promise<void>>();
    const responded = (response: Response) => {
      const request = response.request(), kind = category(request); if (!kind) return;
      record({ kind: "headers", category: kind, ordinal: ordinal.get(request) ?? 0, status: response.status() });
      const task = response.json().then((value: unknown) => {
        if (!value || typeof value !== "object") return;
        if (kind === "read" && "lastReadSequence" in value && "unreadCount" in value) record({ kind: "body", category: kind, ordinal: ordinal.get(request) ?? 0, lastReadSequence: value.lastReadSequence, unreadCount: value.unreadCount });
        if (kind === "summary" && "conversation" in value && value.conversation && typeof value.conversation === "object" && "lastReadSequence" in value.conversation && "unreadCount" in value.conversation) record({ kind: "body", category: kind, ordinal: ordinal.get(request) ?? 0, lastReadSequence: value.conversation.lastReadSequence, unreadCount: value.conversation.unreadCount });
        if (kind === "list" && "items" in value && Array.isArray(value.items)) { const item: unknown = value.items.find((entry: unknown) => entry && typeof entry === "object" && "id" in entry && entry.id === createdConversationId); record({ kind: "body", category: kind, ordinal: ordinal.get(request) ?? 0, selectedPresent: !!item, unreadCount: item && typeof item === "object" && "unreadCount" in item ? item.unreadCount : null }); }
      }).catch((error: unknown) => { record({ kind: "body-failed", category: kind, ordinal: ordinal.get(request) ?? 0, categoryName: error instanceof Error ? error.name : "Error" }); }).finally(() => pending.delete(task)); pending.add(task);
    };
    const finished = (request: Request) => { const kind = category(request); if (kind) record({ kind: "requestfinished", category: kind, ordinal: ordinal.get(request) ?? 0 }); };
    const failed = (request: Request) => { const kind = category(request); if (kind) record({ kind: "requestfailed", category: kind, ordinal: ordinal.get(request) ?? 0, aborted: /ERR_ABORTED|aborted|cancelled/i.test(request.failure()?.errorText ?? "") }); };
    student.page.on("request", started); student.page.on("response", responded); student.page.on("requestfinished", finished); student.page.on("requestfailed", failed);
    const capture = async (phase: string) => { diagnosticPhase = phase; const row = student.page.getByRole("button", { name: new RegExp(subject) }); record({ kind: "snapshot", state: await row.evaluateAll((nodes) => ({ rows: nodes.length, unreadLabels: nodes.flatMap((node) => [...node.querySelectorAll("[aria-label]")].map((element) => element.getAttribute("aria-label")).filter((label) => /^\d+ unread messages$/.test(label ?? ""))), folderAll: document.querySelector('button[aria-pressed="true"]')?.textContent === "All", checkingAccess: [...document.querySelectorAll('[role="status"]')].some((node) => node.getClientRects().length > 0 && node.textContent?.includes("Checking conversation access")) })), database: (await environment.pool.query<{ cursor: string; latest: string }>('SELECT participant."lastReadSequence"::text AS cursor,(SELECT max(sequence)::text FROM message WHERE "conversationId"=$1) AS latest FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [createdConversationId, environment.members.student.userId])).rows[0] }); await writeFile(resolve(root, "dist/messaging-browser/cross-filter-read-passive.json"), `${JSON.stringify(diagnosticEvents, null, 2)}\n`); };
    try {
    await tutor.page.bringToFront();
    const incoming = "This fresh reply exercises a read acknowledgement crossing an explicit inbox filter change.";
    await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(incoming);
    const sent = tutor.page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/messaging/conversations/${createdConversationId}/messages`);
    await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
    assert.equal((await sent).status(), 201);
    const snapshot = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations?folder=all&limit=30`);
    assert.equal(snapshot.status(), 200);
    const snapshotBody: unknown = await snapshot.json();
    assert(snapshotBody && typeof snapshotBody === "object" && "items" in snapshotBody && Array.isArray(snapshotBody.items));
    const item: unknown = snapshotBody.items.find((value: unknown) => value && typeof value === "object" && "id" in value && value.id === createdConversationId);
    assert(item && typeof item === "object" && "unreadCount" in item && typeof item.unreadCount === "string" && /^[1-9][0-9]*$/.test(item.unreadCount));
    const row = student.page.getByRole("button", { name: new RegExp(subject) });
    const held = await holdSuccessfulRead(student.page, createdConversationId, record);
    const listPattern = "**/api/messaging/conversations?*";
    let allRequests = 0;
    let originalEditor: ElementHandle<HTMLElement | SVGElement> | null = null;
    await withBrowserCleanup(async () => {
      await student.page.bringToFront();
      await student.page.getByRole("button", { name: "Unread", exact: true }).click();
      await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
      await row.waitFor();
      await selectSubject(student.page, subject);
      await student.page.getByRole("list", { name: "Conversation messages", exact: true }).getByText(incoming, { exact: true }).waitFor({ state: "attached" });
      await displayMessageHistory(student.page);
      await held.wait("The pending cross-filter read acknowledgement was not intercepted.");
      await capture("actual-zero-read-held");
      const selectedUrl = student.page.url();
      const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
      originalEditor = await composer.elementHandle(); assert(originalEditor);
      const draft = (await editableComposerState(composer, undefined, originalEditor)).value;
      await student.page.route(listPattern, async (route) => {
        if (route.request().method() !== "GET" || new URL(route.request().url()).searchParams.get("folder") !== "all") return route.continue();
        allRequests++;
        // This is the real authenticated pre-read response, never a fabricated
        // DTO. Its delayed arrival models an ordinary stale network response.
        if (allRequests === 1) return route.fulfill({ response: snapshot });
        return route.continue();
      });
      await student.page.getByRole("button", { name: "All", exact: true }).click();
      await waitUntil(async () => allRequests === 1 && await row.getByLabel(/^[1-9][0-9]* unread messages$/).count() === 1, "The saved real All snapshot did not arrive before the read acknowledgement.");
      await capture("stale-all-snapshot-visible");
      assert.equal(student.page.url(), selectedUrl);
      assert.equal(new URL(student.page.url()).searchParams.get("conversation"), createdConversationId);
      held.release();
      diagnosticPhase = "read-release";
      await waitUntil(() => held.delivered(), "The cross-filter read acknowledgement was not delivered.");
      await capture("read-route-delivered");
      try { await waitUntil(async () => await row.getByLabel(/unread messages$/).count() === 0, "Switching filters discarded the successful read acknowledgement."); }
      finally { await capture("after-original-unread-assertion"); }
      assert.equal(await row.count(), 1, "The fully read conversation was removed from All.");
      assert.equal(allRequests, 1, "Updating the authoritative read result unnecessarily fetched All again.");
      assert.equal(await student.page.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"), "true");
      const continuity = await editableComposerState(composer, draft, originalEditor);
      assert.equal(continuity.value, draft); assert(continuity.sameEditor);
    }, [
      { name: "cross-filter-read-interception", run: () => held.close() },
      { name: "cross-filter-list-interception", run: () => student.page.unroute(listPattern) },
      { name: "cross-filter-response", run: () => snapshot.dispose() },
      { name: "original cross-filter reply editor", run: () => originalEditor?.dispose() },
      { name: "cross-filter-navigation", run: async () => { await student.page.goto(`${environment.web.origin}/messages?conversation=${createdConversationId}`); await student.page.getByRole("heading", { name: subject, exact: true }).waitFor(); } },
    ]);
    } finally {
      student.page.off("request", started); student.page.off("response", responded); student.page.off("requestfinished", finished); student.page.off("requestfailed", failed);
      await Promise.allSettled([...pending]);
      await writeFile(resolve(root, "dist/messaging-browser/cross-filter-read-passive.json"), `${JSON.stringify(diagnosticEvents, null, 2)}\n`);
    }
  });

  await scenario("mobile reading keeps the selected conversation open and Back shows the updated Unread list", async () => {
    await tutor.page.bringToFront();
    const incoming = "Here is one more fresh practice question for the mobile unread check.";
    await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(incoming);
    const sent = tutor.page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/messaging/conversations/${createdConversationId}/messages`);
    await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
    assert.equal((await sent).status(), 201);
    const row = student.page.getByRole("button", { name: new RegExp(subject) });
    const held = await holdSuccessfulRead(student.page, createdConversationId);
    const draft = "This mobile draft must remain while its conversation leaves the unread inbox.";
    let originalEditor: ElementHandle<HTMLElement | SVGElement> | null = null;
    await withBrowserCleanup(async () => {
      await student.page.bringToFront();
      await student.page.setViewportSize({ width: 390, height: 844 });
      await student.page.getByRole("button", { name: "Back to messages", exact: true }).click();
      await student.page.getByRole("button", { name: "Unread", exact: true }).click();
      await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
      await row.waitFor();
      await row.getByText(incoming, { exact: true }).waitFor();
      assert.equal(await row.getByLabel(/^[1-9][0-9]* unread messages$/).count(), 1, "A newly incoming message did not reappear in Unread.");
      await selectSubject(student.page, subject);
      const selectedURL = student.page.url();
      const history = student.page.getByRole("list", { name: "Conversation messages", exact: true });
      await history.getByText(incoming, { exact: true }).waitFor({ state: "attached" });
      await displayMessageHistory(student.page);
      await held.wait("The mobile incoming message did not produce a successful read response.");
      const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
      await composer.fill(draft);
      originalEditor = await composer.elementHandle(); assert(originalEditor);
      held.release();
      await waitUntil(() => held.delivered(), "The mobile read response was not delivered.");
      // Inspect hidden mobile inbox state too: the update must complete before
      // Back exposes that panel, without navigating away from the conversation.
      await waitUntil(async () => await student.page.getByRole("button", { name: new RegExp(subject), includeHidden: true }).count() === 0, "The hidden mobile Unread inbox retains a fully read row.");
      const continuity = await editableComposerState(composer, draft, originalEditor);
      assert.equal(student.page.url(), selectedURL);
      await student.page.getByRole("heading", { name: subject, exact: true }).waitFor();
      assert(await history.isVisible());
      assert(continuity.editable);
      assert.equal(continuity.value, draft);
      assert(continuity.focused); assert(continuity.sameEditor);
      await noHorizontalOverflow(student.page);
      await student.page.getByRole("button", { name: "Back to messages", exact: true }).click();
      assert.equal(await student.page.getByRole("button", { name: "Unread", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(await row.count(), 0);
      await student.page.getByRole("button", { name: "All", exact: true }).click();
      await row.waitFor();
      assert.equal(await row.getByLabel(/unread messages$/).count(), 0);
    }, [
      { name: "mobile-read-interception", run: () => held.close() },
      { name: "original mobile reply editor", run: () => originalEditor?.dispose() },
      { name: "mobile-read-viewport", run: () => student.page.setViewportSize({ width: 1440, height: 1000 }) },
      { name: "mobile-read-navigation", run: async () => { await student.page.goto(`${environment.web.origin}/messages`); await student.page.getByRole("button", { name: new RegExp(subject) }).waitFor(); } },
    ]);
  });

  await scenario("sign out clears private DOM and drafts while the HTTP sign-out and an old private response are held", async () => {
    // Every tutor assertion is complete; stop its unused no-listener retries
    // before the separate same-page profile-transition privacy proof.
    await tutor.context.close();
    await student.page.setViewportSize({ width: 1440, height: 1000 });
    await selectSubject(student.page, subject);
    const privateDraft = "This fictional unsent question must disappear immediately when signing out.";
    await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(privateDraft);
    let releaseHistory!: () => void;
    let releaseSignOut!: () => void;
    const historyGate = new Promise<void>((resolveGate) => { releaseHistory = resolveGate; });
    const signOutGate = new Promise<void>((resolveGate) => { releaseSignOut = resolveGate; });
    let historyHeld = false;
    let historySettled = false;
    let signOutHeld = false;
    let signOutResponse: ReturnType<Page["waitForResponse"]> | undefined;
    const historyRoute = `**/api/messaging/conversations/${createdConversationId}/summary`;
    await student.page.route(historyRoute, async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200, "The held private summary was not actually authorised before sign-out.");
      historyHeld = true;
      await historyGate;
      await route.fulfill({ response }).catch(() => undefined);
      historySettled = true;
    });
    await student.page.route("**/api/auth/sign-out", async (route) => { signOutHeld = true; await signOutGate; await route.continue().catch(() => undefined); });
    await withBrowserCleanup(async () => {
      await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click();
      await waitUntil(() => historyHeld, "The private fixture response was not intercepted.");
      signOutResponse = student.page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/auth/sign-out");
      await student.page.getByRole("button", { name: "Sign Out", exact: true }).click();
      await waitUntil(() => signOutHeld, "The sign-out fixture request was not intercepted.");
      await waitUntil(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "Private messaging did not clear before sign-out settled.");
      assert.equal(await student.page.getByText(initial, { exact: true }).count(), 0);
      assert.equal(await student.page.getByText(subject, { exact: true }).count(), 0);
      await noDraftInDOM(student.page, privateDraft);
      releaseHistory();
      await waitUntil(() => historySettled, "The obsolete private response did not settle after its intentional release.");
      await student.page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
      assert.equal(await student.page.getByText(initial, { exact: true }).count(), 0, "A stale private response repopulated signed-out content.");
      releaseSignOut();
      assert.equal((await signOutResponse).status(), 200);
      await student.page.waitForURL(`${environment.web.origin}/account`);
      await environment.waitForFreshSessionBudget(student.page);
      await environment.authenticate(student.page, "guardian");
      assert.equal(await student.page.getByText(subject, { exact: true }).count(), 0);
      await noDraftInDOM(student.page, privateDraft);
      await selectSubject(student.page, "Supervised GCSE mathematics");
      assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), "", "The previous account's unsent draft survived an account switch.");
      assert.equal(environment.pageErrors(), 0);
      assert.equal(environment.duplicateKeyWarnings(), 0);
    }, [
      { name: "signout-held-responses", run: () => { releaseHistory(); releaseSignOut(); } },
      { name: "signout-private-summary-interception", run: () => student.page.unroute(historyRoute) },
      { name: "signout-auth-interception", run: () => student.page.unroute("**/api/auth/sign-out") },
      { name: "signout-response", run: async () => { if (signOutResponse) assert.equal((await signOutResponse).status(), 200); } },
    ]);
  });
});
