import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { TestContext } from "node:test";
import { betterAuth } from "better-auth";
import { chromium, type Browser, type BrowserContext, type Page, type APIResponse, type Response as BrowserResponse } from "playwright-core";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import {createRoomWorkflowTokenCodec} from "../../src/lib/chat-rooms/invitation-token";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { roomColumns } from "../../src/lib/chat-rooms/transactions.js";
import type { ChatRoom, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { localChatAccounts, localChatFixtureProfile, type LocalChatAccountKey } from "../../scripts/lib/local-chat-room-fixture.js";
import { chatFixture, seedChatMember } from "../chat-test-helpers.js";
import { waitForManagementAccountReady } from "./chat-management-recovery.js";
import { cleanupBrowserFixture } from "./browser-test-cleanup.js";

const workspace = resolve(__dirname, "../..");
export const tutorPrivateBody = "Fictional private teaching-room message excluded from every management payload.";
export type TutorBrowserAccount = LocalChatAccountKey;

export async function untilTutor(condition: () => boolean | Promise<boolean>, message: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (!await condition()) {
    assert(Date.now() < deadline, message);
    await new Promise<void>(resolveDelay => setTimeout(resolveDelay, 30));
  }
}

/** Only actual rate-limit headers justify this bounded delay. No budget is
 * cleared, raised or replaced by a fixture, and no readiness sleep is used. */
export async function honourTutorRetryAfter(response: APIResponse | BrowserResponse) {
  assert.equal(response.status(), 429);
  const raw = response.headers()["retry-after"] ?? response.headers()["x-retry-after"];
  assert(raw, "A rate-limited response must supply its retry deadline.");
  const seconds = Number(raw);
  assert(Number.isFinite(seconds) && seconds >= 0 && seconds <= 61, "The observed retry deadline exceeds the bounded fixture budget.");
  await new Promise<void>(resolveDelay => setTimeout(resolveDelay, Math.max(1, seconds) * 1_000));
}

function origin() {
  const configured = process.env.CHAT_TUTOR_BROWSER_WEB_URL;
  assert(configured, "Set CHAT_TUTOR_BROWSER_WEB_URL to a reserved loopback HTTP origin.");
  const value = new URL(configured);
  assert(value.protocol === "http:" && ["localhost", "127.0.0.1"].includes(value.hostname) && value.port);
  assert(value.pathname === "/" && !value.username && !value.password && !value.search && !value.hash);
  return value;
}

async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try { const stopped = once(child, "exit", { signal: controller.signal }); child.kill(); await stopped; }
  catch (error) {
    // A failed graceful shutdown must still fail the fixture, but cannot
    // leave its owned Next server holding the test process open.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    throw error;
  } finally { clearTimeout(timer); }
}

export async function tutorBrowserFixture(t: TestContext) {
  const web = origin();
  const screenshots = resolve(workspace, process.env.CHAT_TUTOR_BROWSER_SCREENSHOTS ?? "dist/chat-tutor-browser/screenshots");
  const within = relative(resolve(workspace, "dist"), screenshots);
  assert(within && !within.startsWith("..") && !isAbsolute(within), "Tutor screenshot evidence must stay below workspace dist.");
  const database = await chatFixture(undefined, { maxConnections: 10 });
  const resources: { browser?: Browser; web?: ChildProcess } = {};
  t.after(() => cleanupBrowserFixture([
    { name: "tutor-browser", run: () => resources.browser?.close() },
    { name: "tutor-web", run: () => stop(resources.web) },
    { name: "tutor-schema", run: () => database.close() },
  ]));
  const password = randomBytes(24).toString("base64url");
  const secret = randomBytes(32).toString("hex");
  const auth = betterAuth(createAuthOptions({ database: database.pool, baseURL: web.origin, secret }));
  const resolveActor = createMessagingActorResolver(headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const members = {} as Record<TutorBrowserAccount, { userId: string; identityId: string; email: string; actor: TrustedMessagingActor }>;
  for (const account of localChatAccounts) {
    const email = `ts-chat-003.${account.key}.${randomUUID()}@example.test`;
    const response = await auth.api.signUpEmail({ headers: new Headers({ origin: web.origin }), body: { name: account.name, email, password }, asResponse: true });
    assert.equal(response.status, 200);
    const value = await response.json() as { user: { id: string } };
    assert.equal(typeof value.user.id, "string");
    const userId = value.user.id;
    const cookie = response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    assert(cookie);
    await database.pool.query('UPDATE "user" SET role=$2,"emailVerified"=true WHERE id=$1', [userId, account.role]);
    const profile = localChatFixtureProfile(account);
    await database.pool.query('INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,$2,$3,$4)', [userId, profile.ageCategory, profile.tutorVerificationStatus, profile.messagingStatus]);
    const identity = await database.pool.query<{ id: string }>('INSERT INTO messaging_identity ("userId") VALUES ($1) RETURNING id', [userId]);
    members[account.key] = { userId, identityId: identity.rows[0].id, email, actor: await resolveActor(new Headers({ cookie })) };
  }
  const repository = createChatRoomRepository(database.pool);
  const rooms: Record<string, ChatRoom> = {};
  const create = async (key: string, name: string, configuration: Partial<CreateRoomInput> = {}, owner: "tutor" | "tutorB" = "tutor") => {
    rooms[key] = await repository.createTutorRoom(members[owner].actor, { name, status: "active", visibility: "private", ...configuration });
    return rooms[key];
  };
  await create("public", "Rowan's public mathematics room", { visibility: "public", subject: "Mathematics", educationLevel: "GCSE" });
  await create("private", "Rowan's private teaching room");
  await create("approval", "Rowan's approval-required teaching room", { visibility: "approval_required" });
  await create("draft", "Rowan's draft teaching room", { status: "draft" });
  await create("editable", "Editable teaching-room fixture");
  await create("suspensionRace", "Room awaiting an administrator suspension");
  await create("conflict", "Room for administrator and tutor concurrent changes");
  await create("long", "A long teaching-room name for mathematics examination revision and weekly educational discussions", { description: "Long fictional teaching-room description. ".repeat(35) });
  await create("expired", "Expired teaching-room fixture", { expiresAt: new Date(Date.now() + 3_000).toISOString() });
  for (const status of ["locked", "archived", "suspended"] as const) {
    const room = await create(status, `${status[0].toUpperCase() + status.slice(1)} teaching-room fixture`);
    rooms[status] = await repository.changeRoomStatus(status === "suspended" ? members.admin.actor : members.tutor.actor, { roomId: room.id, expectedVersion: room.version, status });
  }
  await create("otherPrivate", "Morgan's concealed private teaching room", {}, "tutorB");
  rooms.platform = await repository.createPlatformRoom(members.admin.actor, { name: "Platform-only administration fixture", status: "active" });
  for (let index = 0; index < 24; index++) await create(`pagination${index}`, "Stable tutor pagination fixture");
  await create("full", "Full hundred-member teaching room", { maxMembers: 100 });
  for (let index = 0; index < 99; index++) {
    const member = await seedChatMember(database.pool);
    await repository.addMember(members.tutor.actor, { roomId: rooms.full.id, userId: member.userId });
  }
  await repository.joinRoom(members.student.actor, { roomId: rooms.public.id });
  const student = await repository.getMembership(members.student.actor, { roomId: rooms.public.id }); assert(student);
  await repository.persistMessage(members.student.actor, { roomId: rooms.public.id, expectedGeneration: student.membershipGeneration, body: "Fictional public teaching history retained through archival.", clientMessageId: randomUUID() });
  await repository.addMember(members.tutor.actor, { roomId: rooms.public.id, userId: members.guardian.userId });
  const guardian = await repository.getMembership(members.guardian.actor, { roomId: rooms.public.id }); assert(guardian);
  await repository.changeMembership(members.admin.actor, { roomId: rooms.public.id, userId: members.guardian.userId, expectedGeneration: guardian.membershipGeneration, expectedVersion: guardian.version, membershipStatus: "banned" });
  const owner = await repository.getMembership(members.tutor.actor, { roomId: rooms.private.id }); assert(owner);
  await repository.persistMessage(members.tutor.actor, { roomId: rooms.private.id, expectedGeneration: owner.membershipGeneration, body: tutorPrivateBody, clientMessageId: randomUUID() });
  // An ordinary membership in another tutor's room must not enter owned lists.
  await repository.addMember(members.tutorB.actor, { roomId: rooms.otherPrivate.id, userId: members.tutor.userId });
  const diagnostics = { webErrors: 0, pageErrors: 0, sessionStatuses: {} as Record<string, number>, apiStatuses: {} as Record<string, number> };
  const safeErrors: { source: "web" | "client"; category: string; file?: string; line?: number; column?: number }[] = [];
  const navigationStatuses = new Map<Page, number>();
  const errorCategory = (text: string): string => {
    const react = /Minified React error #(\d+)/.exec(text);
    if (react) return `react-${react[1]}`;
    if (/Maximum update depth exceeded/i.test(text)) return "react-update-depth";
    if (/get(?:Server)?Snapshot.*cached/i.test(text)) return "react-unstable-snapshot";
    if (/Cannot update.*while rendering/i.test(text)) return "react-render-phase-update";
    if (/hydration/i.test(text)) return "react-hydration";
    if (/ReferenceError/.test(text)) return "ReferenceError";
    if (/TypeError/.test(text)) return "TypeError";
    if (/RangeError/.test(text)) return "RangeError";
    if (/SyntaxError/.test(text)) return "SyntaxError";
    if (/error|exception/i.test(text)) return "Error";
    return "console-error";
  };
  const recordError = (source: "web" | "client", text: string, location?: { url: string; lineNumber: number; columnNumber: number }) => {
    const item: typeof safeErrors[number] = { source, category: errorCategory(text) };
    if (location) {
      try {
        const path = new URL(location.url).pathname;
        if (path.startsWith("/_next/static/") && /\.[cm]?js$/.test(path)) {
          item.file = path.split("/").at(-1); item.line = location.lineNumber; item.column = location.columnNumber;
        }
      } catch { /* A diagnostic location is optional and never raw-logged. */ }
    }
    if (safeErrors.length < 16 && !safeErrors.some(previous => JSON.stringify(previous) === JSON.stringify(item))) safeErrors.push(item);
  };
  const child = resources.web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], {
    cwd: workspace,
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: database.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: secret, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false", EMAIL_PROVIDER: "log", RESEND_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const observeWeb = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (/error|exception|unavailable/i.test(text)) { diagnostics.webErrors++; recordError("web", text); }
  };
  child.stdout?.on("data", observeWeb); child.stderr?.on("data", observeWeb);
  await untilTutor(async () => {
    assert.equal(child.exitCode, null, "The owned tutor web process exited before readiness.");
    try { const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; }
    catch { return false; }
  }, "The owned tutor web process did not become ready.");
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.CHAT_TUTOR_BROWSER_EXECUTABLE ?? process.env.CHAT_ADMIN_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  await mkdir(screenshots, { recursive: true });
  const contexts = new Map<TutorBrowserAccount, { context: BrowserContext; page: Page }>();
  const observe = (page: Page) => {
    page.setDefaultTimeout(20_000); page.setDefaultNavigationTimeout(25_000);
    page.on("pageerror", () => { diagnostics.pageErrors++; });
    page.on("console", message => {
      if (message.type() === "error" || message.type() === "warning" && /Minified React error|Maximum update depth|get(?:Server)?Snapshot.*cached/i.test(message.text())) recordError("client", message.text(), message.location());
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) navigationStatuses.set(page, response.status());
      if (path === "/api/auth/get-session") { const status = String(response.status()); diagnostics.sessionStatuses[status] = (diagnostics.sessionStatuses[status] ?? 0) + 1; }
      if (path.startsWith("/api/tutor/chat-rooms") || path.startsWith("/api/admin/chat-rooms")) { const key = `${response.request().method()}:${path.endsWith("/authority") ? "authority" : path.endsWith("/status") ? "status" : "room"}:${response.status()}`; diagnostics.apiStatuses[key] = (diagnostics.apiStatuses[key] ?? 0) + 1; }
    });
  };
  const authenticate = async (page: Page, key: TutorBrowserAccount) => {
    const form = await waitForManagementAccountReady(page, web);
    await form.email.fill(members[key].email); await form.password.fill(password);
    let sessionRateLimit: BrowserResponse | undefined, unexpectedSessionStatus: number | undefined;
    const receivedSession = (response: BrowserResponse) => {
      if (new URL(response.url()).pathname !== "/api/auth/get-session") return;
      if (response.status() === 429) sessionRateLimit = response;
      else if (response.status() !== 200) unexpectedSessionStatus = response.status();
    };
    // Observe this page before the successful POST redirects. A throttled
    // client session refresh must not cause a second successful login/session.
    page.on("response", receivedSession);
    try {
      let authenticated = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        const received = page.waitForResponse(value => new URL(value.url()).pathname === "/api/auth/sign-in/email" && value.request().method() === "POST");
        await form.submit.click(); const response = await received;
        if (response.status() === 200) { authenticated = true; break; }
        await honourTutorRetryAfter(response);
      }
      assert(authenticated, "The bounded tutor authentication retry budget was exhausted.");
      await page.waitForURL(url => url.pathname === "/dashboard");
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      for (let attempt = 0; attempt < 4; attempt++) {
        await untilTutor(async () => unexpectedSessionStatus !== undefined || Boolean(sessionRateLimit) || await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible(), "The successful tutor login did not establish authenticated navigation.");
        assert(unexpectedSessionStatus === undefined, `The post-login session check returned unexpected HTTP ${unexpectedSessionStatus}.`);
        if (!sessionRateLimit) return;
        await honourTutorRetryAfter(sessionRateLimit);
        assert(attempt < 3, "The bounded post-login session GET retry budget was exhausted.");
        sessionRateLimit = undefined; unexpectedSessionStatus = undefined;
        assert.equal(new URL(page.url()).pathname, "/dashboard");
        // Only the just-authenticated page is reloaded, before entering any
        // protected form. An original account-switch form is a different Page.
        await page.reload();
        await page.waitForURL(url => url.pathname === "/dashboard");
        await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      }
    } finally {
      page.off("response", receivedSession);
    }
  };
  const signIn = async (key: TutorBrowserAccount) => {
    const existing = contexts.get(key); if (existing) return existing;
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage(); observe(page); await authenticate(page, key);
    const value = { context, page }; contexts.set(key, value); return value;
  };
  const screenshot = (page: Page, name: string, fullPage = true) => page.screenshot({ path: resolve(screenshots, `${name}.png`), fullPage });
  const room = async (roomId: string) => {
    const result = await database.pool.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=$1`, [roomId]); assert.equal(result.rowCount, 1); return result.rows[0];
  };
  const diagnose = async (scenario: string) => {
    const states = [];
    for (const [account, { page }] of contexts) {
      const state = await page.evaluate(() => ({ pathKind: location.pathname.endsWith("/edit") ? "edit" : location.pathname.endsWith("/new") ? "create" : location.pathname === "/tutor/chat-rooms" ? "overview" : location.pathname.startsWith("/tutor/chat-rooms/") ? "detail" : "other", hasAlert: Boolean(document.querySelector('[role="alert"]')), hasDialog: Boolean(document.querySelector('[role="alertdialog"]')), hasEditableDescription: document.querySelector<HTMLInputElement>("#description")?.disabled === false, hasSignOut: [...document.querySelectorAll("button")].some(node => node.getClientRects().length && node.textContent?.trim() === "Sign Out") })).catch(() => ({ unavailableDuringNavigation: true }));
      states.push({ account, state, documentStatus: navigationStatuses.get(page) ?? null }); await screenshot(page, `failure-${scenario}-${account}`).catch(() => undefined);
    }
    const value = { scenario, states, diagnostics, safeErrors };
    console.log("Sanitized tutor browser failure:", JSON.stringify(value));
    await writeFile(resolve(screenshots, `failure-${scenario}-diagnostics.json`), `${JSON.stringify(value, null, 2)}\n`);
  };
  console.log("Tutor browser runtime:", JSON.stringify({ engine: "chromium", version: browser.version(), webOrigin: web.origin, ownedSchema: true, notificationWorkers: false }));
  // Exercise production cursor classification without waiting ten minutes.
  // Only the expiry changes. The test server owns the session and key.
  async function expireContextCursor(page:Page,roomId:string,cursor:string){
    const cookie=(await page.context().cookies(web.origin)).map(c=>c.name+"="+c.value).join("; ");
    const actor=await resolveActor(new Headers({cookie}));
    const codec=createRoomWorkflowTokenCodec(secret),purpose="message-search-window-v1";
    const claims=codec.decode(actor,roomId,purpose,cursor);
    return codec.encode(actor,roomId,purpose,{...claims,expires:String(Date.now()-1000)});
  }
  return { ...database, web, browser, members, repository, rooms, expireContextCursor, signIn, authenticate, observe, screenshot, screenshots, room, diagnose, diagnostics };
}
