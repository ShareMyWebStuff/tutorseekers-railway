import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { TestContext } from "node:test";
import { betterAuth } from "better-auth";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createRealtimeServer } from "../../realtime/src/server";
import { createAuthenticationStore } from "../../realtime/src/database";
import { loadRealtimeConfig } from "../../realtime/src/config";
import type { Logger } from "../../realtime/src/logger";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging";
import { createAuthOptions } from "../../src/lib/auth-options";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../../src/lib/messaging/actor";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember } from "../chat-test-helpers";
import { cleanupBrowserFixture } from "./browser-test-cleanup";
import { waitForManagementAccountReady } from "./chat-management-recovery";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture";

const workspace = resolve(__dirname, "../..");
const personas = {
  admin: { name: "Avery Platform Administrator", role: "admin" },
  owner: { name: "Rowan Tutor Owner", role: "tutor" },
  moderator: { name: "Nico Room Moderator", role: "student" },
  member: { name: "Avery Active Member", role: "student" },
  unrelated: { name: "Morgan Unrelated Tutor", role: "tutor" },
} as const;
export type MemberManagementPersona = keyof typeof personas;

async function stopOwnedWeb(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10_000);
  try { const stopped = once(child, "exit", { signal: controller.signal }); child.kill(); await stopped; }
  finally { clearTimeout(timer); }
}

/** Fresh nonce-owned schema and real Better Auth accounts. No existing server,
 * development account or normal DATABASE_URL is used. The existing realtime
 * service consumes the same isolated fixture, without new event infrastructure. */
export async function memberManagementBrowserFixture(t: TestContext) {
  const configured = process.env.CHAT_MEMBER_MANAGEMENT_BROWSER_WEB_URL ?? process.env.CHAT_TUTOR_BROWSER_WEB_URL;
  assert(configured, "Set CHAT_MEMBER_MANAGEMENT_BROWSER_WEB_URL to an explicitly reserved loopback HTTP origin.");
  const web = new URL(configured);
  assert(web.protocol === "http:" && ["localhost", "127.0.0.1"].includes(web.hostname) && web.port);
  assert(web.pathname === "/" && !web.username && !web.password && !web.search && !web.hash);
  const evidence = resolve(workspace, process.env.CHAT_MEMBER_MANAGEMENT_BROWSER_ARTIFACTS ?? "dist/chat-member-management-browser");
  const within = relative(resolve(workspace, "dist"), evidence);
  assert(within && !within.startsWith("..") && !isAbsolute(within));
  await mkdir(evidence, { recursive: true });
  const database = await chatFixture(undefined, { maxConnections: 8 });
  const resources: { browser?: Browser; web?: ChildProcess; realtime?: ReturnType<typeof createRealtimeServer> } = {};
  const diagnostics = { browserErrors: 0, browserCrashes: 0, webErrorChunks: 0, sessionQuotaRetries: 0, maximumSessionRetryAfterSeconds: 0, cleanupComplete: false,
    authenticationFailures: [] as { status: number; retryAfter: string | null }[],
    rendererExitDetails: [] as { status: string; errorCode: number }[],
    consoleErrors: 0, applicationConsoleErrors: 0, webRestarts: 0, requestCounts: {} as Record<string, number>,
    runtimeSamples: [] as { label: string; at: string; available: boolean; metrics?: Record<string, number>; processes?: { type: string; cpuTime: number }[] }[] };
  t.after(async () => {
    await cleanupBrowserFixture([
      { name: "member-management-browser", run: () => resources.browser?.close() },
      { name: "member-management-web", run: () => stopOwnedWeb(resources.web) },
      { name: "member-management-realtime", run: async () => {
        if (!resources.realtime) return;
        await resources.realtime.close();
        assert.equal(resources.realtime.io.sockets.sockets.size, 0);
        assert.equal(resources.realtime.io.engine.clientsCount, 0);
        assert.equal(resources.realtime.httpServer.listening, false);
        assert.equal(resources.realtime.notifications.listener.isListening(), false);
      } },
      { name: "member-management-schema", run: () => database.close() },
    ]);
    diagnostics.cleanupComplete = true;
    await writeFile(resolve(evidence, "cleanup.json"), JSON.stringify(diagnostics, null, 2) + "\n");
  });
  const password = randomBytes(24).toString("base64url"), secret = randomBytes(32).toString("hex");
  const auth = betterAuth(createAuthOptions({ database: database.pool, baseURL: web.origin, secret }));
  const resolver = createMessagingActorResolver(headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const members = {} as Record<MemberManagementPersona, { userId: string; identityId: string; email: string; actor: TrustedMessagingActor }>;
  for (const [key, profile] of Object.entries(personas) as [MemberManagementPersona, typeof personas[MemberManagementPersona]][]) {
    const email = `ts-chat-015a.${key}.${randomUUID()}@example.test`;
    const response = await auth.api.signUpEmail({ headers: new Headers({ origin: web.origin }), body: { name: profile.name, email, password }, asResponse: true });
    assert.equal(response.status, 200);
    const userId = (await response.json() as { user: { id: string } }).user.id;
    const cookie = response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; "); assert(cookie);
    await database.pool.query('UPDATE "user" SET role=$2,"emailVerified"=true WHERE id=$1', [userId, profile.role]);
    await database.pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,'adult',$2,'enabled')`, [userId, profile.role === "tutor" ? "verified" : "unverified"]);
    const identity = await database.pool.query<{ id: string }>('INSERT INTO messaging_identity ("userId") VALUES ($1) RETURNING id', [userId]);
    members[key] = { userId, identityId: identity.rows[0].id, email, actor: await resolver(new Headers({ cookie })) };
  }
  const repository = createChatRoomRepository(database.pool);
  const room = await repository.createTutorRoom(members.owner.actor, { name: "Read-only member management fixture", visibility: "public", status: "active", maxMembers: 100 });
  const unrelatedRoom = await repository.createTutorRoom(members.unrelated.actor, { name: "Unrelated private teaching room", visibility: "private", status: "active" });
  for (const key of ["moderator", "member"] as const) await repository.joinRoom(members[key].actor, { roomId: room.id });
  const moderatorMembership = ownChatMembership(await repository.getMembership(members.moderator.actor, { roomId: room.id }));
  await repository.changeMembership(members.admin.actor, { roomId: room.id, userId: members.moderator.userId,
    expectedGeneration: moderatorMembership.membershipGeneration, expectedVersion: moderatorMembership.version, membershipRole: "moderator" });
  const fixtureMembers: { userId: string; sessionId: string; identityId: string; name: string }[] = [];
  for (let index = 0; index < 30; index++) {
    const member = await seedChatMember(database.pool), name = `Page Member ${index.toString().padStart(2, "0")}`;
    await database.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [member.userId, name]);
    await repository.addMember(members.owner.actor, { roomId: room.id, userId: member.userId });
    fixtureMembers.push({ ...member, name });
  }
  for (const [index, status] of ["left", "removed", "restricted", "banned"].entries()) {
    const target = fixtureMembers[index], actor = await chatActorFor(target);
    const membership = ownChatMembership(await repository.getMembership(actor, { roomId: room.id }));
    if (status === "left") await repository.leaveRoom(actor, { roomId: room.id, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version });
    else await repository.changeMembership(members.admin.actor, { roomId: room.id, userId: target.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: status as "removed" | "restricted" | "banned" });
  }
  // Independent action-room admissions preserve every exact 015A page/count.
  const actionRoom = await repository.createTutorRoom(members.owner.actor, { name: "Membership action journeys", visibility: "public", status: "active", maxMembers: 10 });
  await repository.addMember(members.owner.actor, { roomId: actionRoom.id, userId: members.moderator.userId, membershipRole: "moderator" });
  await repository.joinRoom(members.member.actor, { roomId: actionRoom.id });
  const actionMember = ownChatMembership(await repository.getMembership(members.member.actor, { roomId: actionRoom.id }));
  const retainedActionMessage = await repository.persistMessage(members.member.actor, { roomId: actionRoom.id, expectedGeneration: actionMember.membershipGeneration, body: "Fictional immutable message preserved through membership moderation." });
  const realtime = new URL(process.env.CHAT_MEMBER_MANAGEMENT_BROWSER_REALTIME_URL ?? process.env.CHAT_LIVE_BROWSER_REALTIME_URL ?? "");
  assert(realtime.protocol === "http:" && ["localhost", "127.0.0.1"].includes(realtime.hostname) && realtime.port);
  assert.notEqual(realtime.hostname, web.hostname, "Separate loopback hostnames keep browser cookies off realtime.");
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
  const config = loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: database.connectionString, REALTIME_PORT: realtime.port,
    REALTIME_ALLOWED_ORIGINS: web.origin, REALTIME_DB_POOL_MAX: "4", REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60", REALTIME_LOG_LEVEL: "error" });
  const store = createAuthenticationStore(config, quiet);
  resources.realtime = createRealtimeServer(config, quiet, { store });
  await resources.realtime.listen();
  await untilTutor(() => resources.realtime!.notifications.listener.isListening(), "The existing realtime listener did not subscribe.");
  const launchWeb = () => {
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", web.port], {
    cwd: workspace,
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: database.connectionString, BETTER_AUTH_URL: web.origin, BETTER_AUTH_SECRET: secret,
      GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", WEB_PUSH_ENABLED: "false", EMAIL_NOTIFICATIONS_ENABLED: "false", EMAIL_PROVIDER: "log", RESEND_API_KEY: "", CHAT_ROOM_POSTING_MUTES_ENABLED: "true" },
    stdio: ["ignore", "pipe", "pipe"],
    });
    const observeOutput = (chunk: Buffer) => { if (/error|exception/i.test(chunk.toString("utf8"))) diagnostics.webErrorChunks++; };
    child.stdout?.on("data", observeOutput); child.stderr?.on("data", observeOutput);
    return child;
  };
  const waitForWeb = () => untilTutor(async () => {
    assert.equal(resources.web?.exitCode, null, "The owned web process exited before readiness.");
    try { const response = await fetch(web.origin + "/help", { signal: AbortSignal.timeout(1_000) }); await response.arrayBuffer(); return response.ok; }
    catch { return false; }
  }, "The owned member management web process did not become ready.");
  resources.web = launchWeb(); await waitForWeb();
  const restartWeb = async () => {
    await stopOwnedWeb(resources.web); resources.web = launchWeb(); await waitForWeb(); diagnostics.webRestarts++;
  };
  const browser = resources.browser = await chromium.launch({ executablePath: process.env.CHAT_MEMBER_MANAGEMENT_BROWSER_EXECUTABLE ?? process.env.CHAT_TUTOR_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  const browserDiagnostics = await browser.newBrowserCDPSession();
  await browserDiagnostics.send("Target.setDiscoverTargets", { discover: true });
  browserDiagnostics.on("Target.targetCrashed", event => {
    if (diagnostics.rendererExitDetails.length < 16) diagnostics.rendererExitDetails.push({ status: event.status, errorCode: event.errorCode });
  });
  const signed = new Map<MemberManagementPersona, { context: BrowserContext; page: Page }>();
  const authenticate = async (page: Page, key: MemberManagementPersona) => {
    const form = await waitForManagementAccountReady(page, web);
    await form.email.fill(members[key].email); await form.password.fill(password);
    let authenticated = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const received = page.waitForResponse(value => new URL(value.url()).pathname === "/api/auth/sign-in/email" && value.request().method() === "POST");
      await form.submit.click(); const response = await received;
      if (response.status() === 200) { authenticated = true; break; }
      await honourTutorRetryAfter(response);
    }
    assert(authenticated);
    await page.waitForURL(value => value.pathname === "/dashboard");
    await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
  };
  const signIn = async (key: MemberManagementPersona) => {
    const existing = signed.get(key); if (existing) return existing;
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), page = await context.newPage();
    page.setDefaultTimeout(20_000); page.setDefaultNavigationTimeout(25_000);
    page.on("pageerror", () => diagnostics.browserErrors++);
    page.on("crash", () => diagnostics.browserCrashes++);
    page.on("console", message => {
      if (message.type() !== "error") return;
      diagnostics.consoleErrors++;
      if (!/^Failed to load resource:/.test(message.text())) diagnostics.applicationConsoleErrors++;
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      const bucket = path.startsWith("/api/auth/") ? `auth:${response.status()}` : path.startsWith("/api/chat-rooms/") ? `chat:${response.status()}` : `other:${response.status()}`;
      diagnostics.requestCounts[bucket] = (diagnostics.requestCounts[bucket] ?? 0) + 1;
      if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() >= 400 && diagnostics.authenticationFailures.length < 64)
        diagnostics.authenticationFailures.push({ status: response.status(), retryAfter: response.headers()["retry-after"] ?? response.headers()["x-retry-after"] ?? null });
    });
    await authenticate(page, key); const result = { context, page }; signed.set(key, result); return result;
  };
  const request = async (context: BrowserContext, path: string, headers: Record<string, string> = {}) => {
    let session = await context.request.get(web.origin + "/api/auth/get-session");
    // The actual accounts share this loopback endpoint's existing allowance.
    // Only observed 429s permit a bounded retry after the supplied deadline.
    // No old account/session identity is cached across these requests.
    for (let attempt = 0; attempt < 2 && session.status() === 429; attempt++) {
      const retryAfter = Number(session.headers()["retry-after"] ?? session.headers()["x-retry-after"]);
      await honourTutorRetryAfter(session);
      diagnostics.sessionQuotaRetries++; diagnostics.maximumSessionRetryAfterSeconds = Math.max(diagnostics.maximumSessionRetryAfterSeconds, retryAfter);
      session = await context.request.get(web.origin + "/api/auth/get-session");
    }
    assert.equal(session.status(), 200, "The bounded current-session rate-limit recovery budget was exhausted or session access failed.");
    const identity = await session.json() as { user: { id: string }; session: { id: string } };
    const scope = createHash("sha256").update(JSON.stringify(["chat-directory-v1", identity.user.id, identity.session.id])).digest("base64url");
    return context.request.get(web.origin + path, { headers: { Origin: web.origin, [messagingExpectedUserHeader]: identity.user.id, [messagingExpectedSessionHeader]: identity.session.id, "X-Chat-Member-Management-Scope": scope, ...headers } });
  };
  const diagnose = async (name: string) => {
    for (const [key, { page }] of signed) await page.screenshot({ path: resolve(evidence, `${name}-${key}.png`), fullPage: true }).catch(() => undefined);
    await writeFile(resolve(evidence, `${name}-diagnostics.json`), JSON.stringify(diagnostics, null, 2) + "\n");
  };
  const sampleRuntime = async (label: string, page: Page) => {
    assert(/^[a-z0-9-]{1,64}$/.test(label));
    if (diagnostics.runtimeSamples.length >= 12) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sample = { label, at: new Date().toISOString(), available: false } as typeof diagnostics.runtimeSamples[number];
    try {
      const metrics = await Promise.race([(async () => {
        const session = await page.context().newCDPSession(page);
        try {
          await session.send("Performance.enable");
          const [values, processes] = await Promise.all([session.send("Performance.getMetrics"), browserDiagnostics.send("SystemInfo.getProcessInfo")]);
          return { metrics: Object.fromEntries(values.metrics.filter(value => ["JSHeapUsedSize", "Nodes", "Documents", "JSEventListeners", "LayoutCount", "RecalcStyleCount", "TaskDuration"].includes(value.name)).map(value => [value.name, value.value])),
            processes: processes.processInfo.map(value => ({ type: value.type, cpuTime: value.cpuTime })) };
        } finally { void session.detach().catch(() => undefined); }
      })(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Runtime diagnostic deadline exceeded.")), 1_000); })]);
      Object.assign(sample, metrics, { available: true });
    } catch { /* A diagnostic failure is retained and cannot turn a crash into a pass. */ }
    finally { clearTimeout(timer); diagnostics.runtimeSamples.push(sample); }
  };
  console.log("Member management browser runtime:", JSON.stringify({ browser: browser.version(), accounts: Object.keys(personas), isolatedSchema: true, existingRealtimeService: true }));
  const messageContext = async (key: MemberManagementPersona, roomId: string) => (await createRoomMessageRepository(database.pool, { secret }).openShell(members[key].actor, { roomId })).context;
  return { ...database, web, browser, repository, members, room, unrelatedRoom, actionRoom, retainedActionMessage, fixtureMembers, signIn, authenticate, request, messageContext, diagnose, sampleRuntime, restartWeb, evidence, diagnostics };
}
