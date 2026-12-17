import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { TestContext } from "node:test";
import { betterAuth } from "better-auth";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { roomColumns } from "../../src/lib/chat-rooms/transactions.js";
import type { ChatRoom, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { chatFixture } from "../chat-test-helpers.js";
import { waitForManagementAccountReady } from "./chat-management-recovery.js";
import { cleanupBrowserFixture } from "./browser-test-cleanup.js";

const root = resolve(__dirname, "../..");
export const screenshotDirectory = resolve(root, "dist/chat-admin-browser/screenshots");
export const privacyMessage = "Fictional private tutor message: administration must never receive this body.";
const profiles = {
  admin: { name: "Avery Platform Administrator", role: "admin" },
  secondAdmin: { name: "Blair Platform Administrator", role: "admin" },
  tutor: { name: "Rowan Verified Tutor", role: "tutor" },
  student: { name: "Alex Adult Student", role: "student" },
  joiningStudent: { name: "Taylor Joining Student", role: "student" },
  guardian: { name: "Jamie Adult Guardian", role: "parent_guardian" },
  unavailableTutor: { name: "Quinn Unavailable Tutor", role: "tutor" },
} as const;
export type AdminBrowserAccount = keyof typeof profiles;

export async function untilAdmin(condition: () => boolean | Promise<boolean>, message: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (!await condition()) {
    assert(Date.now() < deadline, message);
    await new Promise<void>(resolveDelay => setTimeout(resolveDelay, 30));
  }
}

async function stopOwnedWeb(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const stopped = once(child, "exit", { signal: controller.signal });
    child.kill();
    await stopped;
  } finally { clearTimeout(timer); }
}

function webOrigin() {
  const configured = process.env.CHAT_ADMIN_BROWSER_WEB_URL;
  assert(configured, "Set CHAT_ADMIN_BROWSER_WEB_URL to an explicitly reserved loopback HTTP origin.");
  const value = new URL(configured);
  assert(value.protocol === "http:" && ["localhost", "127.0.0.1"].includes(value.hostname) && value.port);
  assert(value.pathname === "/" && !value.username && !value.password && !value.search && !value.hash);
  return value;
}

/** All writes belong to the nonce-owned chatFixture schema. No normal
 * DATABASE_URL, development accounts, provider credentials or existing server
 * is used. Each invocation owns a new schema, listener, secret and browser. */
export async function adminBrowserFixture(t: TestContext) {
  const web = webOrigin();
  const screenshots = process.env.CHAT_ADMIN_BROWSER_SCREENSHOTS ? resolve(root, process.env.CHAT_ADMIN_BROWSER_SCREENSHOTS) : screenshotDirectory;
  const evidenceRelativePath = relative(resolve(root, "dist"), screenshots);
  assert(evidenceRelativePath && !evidenceRelativePath.startsWith("..") && !isAbsolute(evidenceRelativePath), "Administrator screenshots must remain in a named directory below workspace dist.");
  const database = await chatFixture(undefined, { maxConnections: 10 });
  const webDiagnostics = { errorChunks: 0, authentication: 0, rateLimited: 0, database: 0, unavailable: 0 };
  const resources: { web?: ChildProcess; browser?: Browser } = {};
  t.after(() => cleanupBrowserFixture([
    { name: "administrator-browser", run: () => resources.browser?.close() },
    { name: "administrator-web", run: () => stopOwnedWeb(resources.web) },
    { name: "administrator-schema", run: () => database.close() },
  ]));
  const password = randomBytes(24).toString("base64url");
  const secret = randomBytes(32).toString("hex");
  const auth = betterAuth(createAuthOptions({ database: database.pool, baseURL: web.origin, secret }));
  const resolver = createMessagingActorResolver(headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const members = {} as Record<AdminBrowserAccount, { userId: string; identityId: string; email: string; actor: TrustedMessagingActor }>;
  for (const [key, profile] of Object.entries(profiles) as [AdminBrowserAccount, typeof profiles[AdminBrowserAccount]][]) {
    const email = `${key}.${randomUUID()}@example.test`;
    const response = await auth.api.signUpEmail({ headers: new Headers({ origin: web.origin }), body: { name: profile.name, email, password }, asResponse: true });
    assert.equal(response.status, 200, "Supported Better Auth registration must create a fictional account.");
    const value = await response.json() as { user: { id: string } };
    assert.equal(typeof value.user.id, "string");
    const userId = value.user.id;
    const cookies = response.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]).join("; ");
    assert(cookies);
    await database.pool.query('UPDATE "user" SET role=$2,"emailVerified"=true WHERE id=$1', [userId, profile.role]);
    await database.pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,'adult',$2,'enabled')`, [userId, profile.role === "tutor" ? "verified" : "unverified"]);
    const identity = await database.pool.query<{ id: string }>('INSERT INTO messaging_identity ("userId") VALUES ($1) RETURNING id', [userId]);
    members[key] = { userId, email, identityId: identity.rows[0].id, actor: await resolver(new Headers({ cookie: cookies })) };
  }
  const repository = createChatRoomRepository(database.pool);
  const rooms: Record<string, ChatRoom> = {};
  const platform = async (key: string, name: string, extra: Partial<CreateRoomInput> = {}) => rooms[key] = await repository.createPlatformRoom(members.admin.actor, { name, status: "active", ...extra });
  for (const [key, name] of [["general", "General Chat"], ["mathematics", "Mathematics"], ["science", "Science"], ["english", "English"], ["exam", "Exam Preparation"], ["lounge", "Tutors' Lounge"]]) {
    await platform(key, name, { visibility: "public", ...(key === "lounge" ? { audience: "verified_tutors" } : {}) });
  }
  await platform("draft", "Draft publication fixture", { status: "draft" });
  await platform("editable", "Editable configuration fixture", { description: "Preserved room description.", visibility: "private", maxMembers: 500 });
  await platform("long", "An extended community room name for mathematics revision and examination preparation discussions", { description: "Long fictional room description. ".repeat(30) });
  for (let index = 0; index < 28; index++) await platform(`pagination${index}`, "Pagination ordering fixture");
  for (const [key, visibility] of [["tutorPublic", "public"], ["tutorApproval", "approval_required"], ["tutorPrivate", "private"]] as const) {
    rooms[key] = await repository.createTutorRoom(members.tutor.actor, { name: `Rowan's ${visibility.replaceAll("_", " ")} room`, visibility, status: "active", subject: "Mathematics", educationLevel: "GCSE" });
  }
  rooms.unavailable = await repository.createTutorRoom(members.unavailableTutor.actor, { name: "Tutor verification required fixture", status: "active" });
  await database.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [members.unavailableTutor.userId]);
  const studentMembership = await repository.joinRoom(members.student.actor, { roomId: rooms.tutorPublic.id });
  await repository.addMember(members.tutor.actor, { roomId: rooms.tutorPublic.id, userId: members.guardian.userId });
  const guardianMembership = await repository.getMembership(members.guardian.actor, { roomId: rooms.tutorPublic.id });
  assert(guardianMembership);
  await repository.changeMembership(members.admin.actor, { roomId: rooms.tutorPublic.id, userId: members.guardian.userId, expectedGeneration: guardianMembership.membershipGeneration, expectedVersion: guardianMembership.version, membershipStatus: "banned" });
  const ownerMembership = await repository.getMembership(members.tutor.actor, { roomId: rooms.tutorPrivate.id });
  assert(ownerMembership);
  await repository.persistMessage(members.tutor.actor, { roomId: rooms.tutorPrivate.id, expectedGeneration: ownerMembership.membershipGeneration, body: privacyMessage, clientMessageId: randomUUID() });
  // No realtime/notification worker is launched. Explicitly suppress inherited
  // external provider settings in the child application environment.
  const child = resources.web = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: database.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: secret, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false", EMAIL_PROVIDER: "log", RESEND_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const classifyWebOutput = (chunk: Buffer) => {
    const value = chunk.toString("utf8");
    if (/error|exception|unavailable/i.test(value)) webDiagnostics.errorChunks++;
    if (/authentication|required.*session|invalid.*session/i.test(value)) webDiagnostics.authentication++;
    if (/rate.?limit|too many requests/i.test(value)) webDiagnostics.rateLimited++;
    if (/postgres|database|ECONNREFUSED|timeout/i.test(value)) webDiagnostics.database++;
    if (/temporarily unavailable/i.test(value)) webDiagnostics.unavailable++;
  };
  child.stdout?.on("data", classifyWebOutput);
  child.stderr?.on("data", classifyWebOutput);
  await untilAdmin(async () => {
    assert.equal(child.exitCode, null, "The owned administrator web listener exited during startup.");
    try { const response = await fetch(`${web.origin}/help`, { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; }
    catch { return false; }
  }, "The administrator production web application did not become ready.");
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.CHAT_ADMIN_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  await mkdir(screenshots, { recursive: true });
  let pageErrors = 0;
  const pageErrorSamples: { name: string; message: string }[] = [];
  const sanitisePageError = (value: string) => {
    let safe = value.replaceAll(password, "[redacted]").replaceAll(secret, "[redacted]").replaceAll(privacyMessage, "[fixture content]");
    for (const member of Object.values(members)) for (const field of [member.userId, member.identityId, member.email]) safe = safe.replaceAll(field, "[fixture account]");
    return safe.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[uuid]")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/\bv1\.[A-Za-z0-9_.-]{16,4096}/g, "[redacted token]")
      .replace(/\?[^\s"'<>)]*/g, "?[redacted query]")
      .replace(/[\r\n]+/g, " ").slice(0, 800);
  };
  const httpStatuses: Record<string, number> = {};
  const contexts = new Map<AdminBrowserAccount, { context: BrowserContext; page: Page }>();
  const signIn = async (key: AdminBrowserAccount) => {
    const existing = contexts.get(key);
    if (existing) return existing;
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000); page.setDefaultNavigationTimeout(25_000);
    page.on("pageerror", error => {
      pageErrors++;
      // Preserve the strict count; retain only bounded redacted diagnostics,
      // without raw frames, credentials or fixture account identifiers.
      if (pageErrorSamples.length < 8) pageErrorSamples.push({ name: sanitisePageError(error.name).slice(0, 80), message: sanitisePageError(error.message) });
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      const category = path === "/api/auth/get-session" ? "session" : path === "/api/auth/sign-in/email" ? "signin" : path.startsWith("/api/admin/chat-rooms") ? path.endsWith("/authority") ? "authority" : path.endsWith("/status") ? "status" : path.endsWith("/audit") ? "audit" : "room" : null;
      if (category) { const status = `${key}:${category}:${response.status()}`; httpStatuses[status] = (httpStatuses[status] ?? 0) + 1; }
    });
    const form = await waitForManagementAccountReady(page, web);
    await form.email.fill(members[key].email); await form.password.fill(password);
    let authenticated = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const received = page.waitForResponse(result => new URL(result.url()).pathname === "/api/auth/sign-in/email" && result.request().method() === "POST");
      await form.submit.click();
      const response = await received;
      if (response.status() === 200) { authenticated = true; break; }
      assert.equal(response.status(), 429, "A fictional account failed supported browser authentication.");
      const retry = Number(response.headers()["retry-after"] ?? response.headers()["x-retry-after"] ?? "10");
      assert(Number.isFinite(retry) && retry >= 0 && retry <= 60, "Unexpected authentication retry deadline.");
      // This delay is prescribed by the actual 429 response, never a readiness sleep.
      await new Promise<void>(resolveDelay => setTimeout(resolveDelay, Math.max(1, retry) * 1_000));
    }
    assert(authenticated, "The bounded browser sign-in retry budget was exhausted.");
    await page.waitForURL(`${web.origin}/dashboard`);
    await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
    const result = { context, page }; contexts.set(key, result); return result;
  };
  const screenshot = (page: Page, name: string) => page.screenshot({ path: resolve(screenshots, `${name}.png`), fullPage: true });
  const room = async (roomId: string) => {
    const value = await database.pool.query<ChatRoom>(`SELECT ${roomColumns} FROM chat_room r WHERE r.id=$1`, [roomId]);
    assert.equal(value.rowCount, 1); return value.rows[0];
  };
  const diagnose = async (scenario: string) => {
    const safeScenario = /^[A-O]$/.test(scenario) ? scenario.toLowerCase() : "unknown";
    const states = [];
    const rateCounts = [];
    for (const [account, member] of Object.entries(members)) {
      const rate = await database.pool.query<{ action: string; requestCount: number; remainingSeconds: number }>('SELECT action,"requestCount",GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds" FROM chat_room_admin_rate_limit WHERE "userId"=$1 ORDER BY action', [member.userId]);
      for (const row of rate.rows) rateCounts.push({ account, action: row.action, requestCount: row.requestCount, remainingSeconds: row.remainingSeconds });
    }
    for (const [key, { page }] of contexts) {
      if (page.isClosed()) continue;
      const state = await page.evaluate(() => {
        const main = document.querySelector("main");
        const text = main?.textContent ?? "";
        const knownButtons = ["Save changes", "Save as draft", "Create and publish", "Lock room", "Unlock room", "Suspend room", "Archive room", "Restore room", "Publish room", "Check access again"];
        return { pathKind: location.pathname.endsWith("/edit") ? "edit" : location.pathname.endsWith("/new") ? "create" : location.pathname === "/admin/chat-rooms" ? "overview" : location.pathname.startsWith("/admin/chat-rooms/") ? "detail" : location.pathname === "/account" ? "account" : "other", main: Boolean(main), loading: text.includes("Loading chat room administration"), sessionMasked: text.includes("Administration access needs checking"), genericFailure: text.includes("Something went wrong") || text.includes("temporarily unavailable"), alert: Boolean(document.querySelector('[role="alert"]')), dialog: Boolean(document.querySelector('[role="alertdialog"]')), descriptionField: Boolean(document.querySelector("#description")), lifecycleLabels: ["Draft", "Active", "Locked", "Archived", "Suspended"].filter(label => [...document.querySelectorAll("main span")].some(node => node.getClientRects().length > 0 && node.textContent === label)), buttons: [...document.querySelectorAll("main button")].filter(node => node.getClientRects().length > 0).map(node => node.textContent?.trim()).filter(label => knownButtons.includes(label ?? "")) };
      }).catch(() => ({ unavailableDuringNavigation: true }));
      states.push({ account: key, state });
      await screenshot(page, `failure-${safeScenario}-${key}`).catch(() => undefined);
    }
    const value = { scenario: safeScenario, states, httpStatuses, rateCounts, webDiagnostics, pageErrors, pageErrorSamples };
    console.log("Sanitized administrator browser failure:", JSON.stringify(value));
    await writeFile(resolve(screenshots, `failure-${safeScenario}-diagnostics.json`), `${JSON.stringify(value, null, 2)}\n`);
  };
  console.log("Administrator browser runtime:", JSON.stringify({ engine: "chromium", version: browser.version(), webOrigin: web.origin, ownedSchema: true, notificationWorkers: false }));
  return { ...database, web, browser, members, repository, rooms, studentMembership, signIn, screenshot, room, diagnose, pageErrors: () => pageErrors };
}
