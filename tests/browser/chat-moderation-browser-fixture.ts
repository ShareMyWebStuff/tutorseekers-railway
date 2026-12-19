import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { BrowserContext, Frame, Page, Request as BrowserRequest, Response as BrowserResponse } from "playwright-core";
import type { RoomModerationActionInput, RoomModerationCaseDetail, RoomModerationQueue, RoomReportCategory } from "../../shared/chat-room-moderation";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging";
import type { ChatRoom, ChatRoomMember } from "../../src/lib/chat-rooms/types";
import { ownChatMembership } from "../chat-test-helpers";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture";
import { launchNativeVisibilityBrowser } from "./native-visibility-browser";
import { cleanupBrowserFixture } from "./browser-test-cleanup";

export const moderationPersonas = { admin: "admin", owner: "tutor", moderator: "emptyTutor", student: "student", guardian: "guardian", unrelated: "tutorB", reported: "revokedTutor" } as const;
export type ModerationPersona = keyof typeof moderationPersonas;
export const moderationPlaceholder = "This message has been removed by a moderator.";
export function roomHistory(page: Page) { return page.getByRole("region", { name: "Room message history", exact: true }); }

/** Observe real grants without substituting browser locks or coordinator state. */
function notificationOwnershipProbe() {
  const evidence = { held: 0, grants: 0, releases: 0 }; Reflect.set(window, "__tsChat014OwnershipEvidence", evidence);
  if (!navigator.locks) return;
  const request = navigator.locks.request;
  Reflect.set(navigator.locks, "request", function (this: LockManager, ...args: unknown[]) {
    const index = args.length - 1, callback = args[index]; if (typeof callback !== "function") return Reflect.apply(request, this, args);
    args[index] = function (lock: Lock | null) {
      const tracked = lock && typeof args[0] === "string" && args[0].startsWith("tutorseekers:group-notification-owner:");
      if (tracked) { evidence.held++; evidence.grants++; }
      let result;
      try { result = Reflect.apply(callback, undefined, [lock]); }
      catch (error) { if (tracked) { evidence.held--; evidence.releases++; } throw error; }
      return Promise.resolve(result).finally(() => { if (tracked) { evidence.held--; evidence.releases++; } });
    };
    return Reflect.apply(request, this, args);
  });
}

/** The original authenticated fixture retains production auth, the restricted
 * realtime login, normal PostgreSQL triggers and all independent cleanup. */
export async function moderationBrowserFixture(t: TestContext) {
  const f = await liveRoomBrowserFixture(t), contexts = new Map<Page, Map<string, string>>(), identities = new Map<BrowserContext, { userId: string; sessionId: string }>();
  // The shared fixture has no browser-factory option. Keep its real web/auth/PG
  // resources and own the established visibility harness in this fixture only.
  await f.browser.close();
  const native = await launchNativeVisibilityBrowser(process.env.CHAT_TUTOR_BROWSER_EXECUTABLE ?? process.env.CHAT_ADMIN_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe");
  const nativeContexts = new Set<BrowserContext>(), signed = new Map<ModerationPersona, { context: BrowserContext; page: Page }>();
  t.after(() => cleanupBrowserFixture([
    ...[...nativeContexts].map(context => ({ name: "moderation native context", run: () => context.close() })),
    { name: "moderation native visibility browser", run: () => native.close() },
  ]));
  const rooms: Record<string, ChatRoom> = {};
  for (const key of ["ordinary", "safeguarding", "authority", "owner", "continuity", "notifications", "report-revocation"]) {
    rooms[key] = await f.repository.createTutorRoom(f.members.tutor.actor, { name: `Moderation ${key} fictional teaching room`, status: "active", visibility: "public", audience: "adults", rules: "Respect privacy and keep fictional learning discussions safe." });
    f.observeRoom(rooms[key].id);
    for (const persona of ["moderator", "student", "guardian", "reported"] as const) await f.repository.joinRoom(f.members[moderationPersonas[persona]].actor, { roomId: rooms[key].id });
    const moderator = f.members[moderationPersonas.moderator], membership = await f.repository.getMembership(moderator.actor, { roomId: rooms[key].id }); assert(membership);
    await f.repository.changeMembership(f.members.admin.actor, { roomId: rooms[key].id, userId: moderator.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipRole: "moderator" });
  }
  const observe = (page: Page) => {
    if (contexts.has(page)) return;
    contexts.set(page, new Map());
    page.on("request", request => {
      const path = new URL(request.url()).pathname, room = /^\/api\/chat-rooms\/([^/]+)\/(?:messages|unread)(?:\/|$)/.exec(path);
      const current = request.headers()["x-chat-context"];
      if (room && current) contexts.get(page)!.set(room[1], current);
    });
  };
  const refreshIdentity = async (context: BrowserContext) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await context.request.get(f.web.origin + "/api/auth/get-session?disableCookieCache=true");
      if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
      assert.equal(response.status(), 200); const payload = await response.json();
      assert(typeof payload.user?.id === "string" && typeof payload.session?.id === "string");
      identities.set(context, { userId: payload.user.id, sessionId: payload.session.id }); return;
    }
    throw new Error("The actual authenticated identity-read retry budget was exhausted.");
  };
  const signIn = async (persona: ModerationPersona) => {
    const existing = signed.get(persona); if (existing) return existing;
    const context = await native.browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" }); nativeContexts.add(context);
    assert(!notificationOwnershipProbe.toString().includes("__name(") && !notificationOwnershipProbe.toString().includes("import_node_"));
    await context.addInitScript(notificationOwnershipProbe);
    context.on("page", page => { f.observe(page); observe(page); });
    const page = await context.newPage(); await page.bringToFront(); await f.authenticate(page, moderationPersonas[persona]); await refreshIdentity(context);
    const value = { context, page }; signed.set(persona, value); return value;
  };
  const navigate = async (page: Page, path: string) => {
    await page.bringToFront();
    let limit: BrowserResponse | undefined, unexpected: number | undefined;
    const response = (value: BrowserResponse) => {
      if (new URL(value.url()).pathname !== "/api/auth/get-session") return;
      if (value.status() === 429) limit = value;
      else if (value.status() !== 200) unexpected = value.status();
    };
    page.on("response", response);
    try {
      await page.goto(f.web.origin + path);
      for (let attempt = 0; attempt < 4; attempt++) {
        await untilTutor(async () => Boolean(limit) || unexpected !== undefined || await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible()
          || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible(), "The moderation navigation did not establish authenticated chrome.");
        assert.equal(unexpected, undefined);
        if (!limit) return;
        await honourTutorRetryAfter(limit); assert(attempt < 3, "The real navigation session retry budget was exhausted.");
        limit = undefined; unexpected = undefined; await page.reload();
      }
    } finally { page.off("response", response); }
  };
  const open = async (page: Page, roomId: string) => { observe(page); await navigate(page, `/chat-rooms/${roomId}/chat`); await roomHistory(page).waitFor(); await page.getByText("Live updates connected", { exact: true }).waitFor(); };
  const notificationNavigate = async (page: Page, path: string) => {
    let currentDocument = false; const requests = new WeakSet<BrowserRequest>();
    const committed = (frame: Frame) => { if (frame === page.mainFrame() && new URL(frame.url()).pathname === path) currentDocument = true; };
    const requested = (request: BrowserRequest) => { if (currentDocument && request.method() === "GET" && new URL(request.url()).pathname === "/api/chat-rooms/notifications/preferences") requests.add(request); };
    page.on("framenavigated", committed); page.on("request", requested);
    const loaded = page.waitForResponse(response => requests.has(response.request()) && response.status() === 200); void loaded.catch(() => undefined);
    try {
      await navigate(page, path); const response = await loaded; assert.equal(await response.finished(), null, "The current notification-preferences response body did not finish successfully.");
      await untilTutor(() => page.evaluate(() => document.visibilityState === "visible" && document.hasFocus()
        && Reflect.get(window, "__tsChat014OwnershipEvidence")?.held > 0), "The actual notification page did not receive its own connected foreground Web Locks grant.");
      return { currentDocumentPreferenceGet200: true, ...await page.evaluate(() => ({ visible: document.visibilityState === "visible", focused: document.hasFocus(), ...Reflect.get(window, "__tsChat014OwnershipEvidence") })) };
    } finally { page.off("framenavigated", committed); page.off("request", requested); }
  };
  const chatContext = async (page: Page, roomId: string) => {
    await untilTutor(() => contexts.get(page)?.has(roomId) === true, "The conversation did not establish its protected HTTP context.");
    return contexts.get(page)!.get(roomId)!;
  };
  const request = async (context: BrowserContext, method: "GET" | "POST" | "PATCH", path: string, data?: unknown, token?: string) => {
    if (!identities.has(context)) await refreshIdentity(context);
    const identity = identities.get(context)!;
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await context.request.fetch(f.web.origin + path, { method, headers: { Origin: f.web.origin, [messagingExpectedUserHeader]: identity.userId, [messagingExpectedSessionHeader]: identity.sessionId, ...(token ? { "X-Chat-Context": token } : {}) }, ...(data === undefined ? {} : { data }) });
      if (response.status() !== 429) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("The moderation fixture exhausted the actual bounded Retry-After budget.");
  };
  const queue = async (context: BrowserContext, roomId?: string): Promise<RoomModerationQueue> => {
    const response = await request(context, "GET", "/api/chat-rooms/moderation/cases" + (roomId ? `?roomId=${roomId}` : "")); assert.equal(response.status(), 200);
    return (await response.json()).queue;
  };
  const detail = async (context: BrowserContext, caseId: string): Promise<RoomModerationCaseDetail> => {
    const response = await request(context, "GET", `/api/chat-rooms/moderation/cases/${caseId}`); assert.equal(response.status(), 200); return (await response.json()).detail;
  };
  const action = async (context: BrowserContext, caseId: string, input: Omit<RoomModerationActionInput, "revision" | "clientActionId">) => {
    const current = await detail(context, caseId), at = performance.now();
    const response = await request(context, "POST", `/api/chat-rooms/moderation/cases/${caseId}/actions`, { ...input, revision: current.case.revision, clientActionId: randomUUID() });
    assert.equal(response.status(), 200); const payload = await response.json(); return { detail: payload.detail as RoomModerationCaseDetail | null, withdrawn: payload.withdrawn === true, at };
  };
  const report = async (page: Page, roomId: string, messageId: string, category: RoomReportCategory = "harassment", information = "A fictional report explanation.", clientReportId = randomUUID()) => {
    const response = await request(page.context(), "POST", `/api/chat-rooms/${roomId}/messages/${messageId}/reports`, { category, information, clientReportId }, await chatContext(page, roomId));
    assert.equal(response.status(), 200); return { acknowledgement: (await response.json()).report, clientReportId };
  };
  const member = async (roomId: string, persona: ModerationPersona): Promise<ChatRoomMember> => {
    return ownChatMembership(await f.repository.getMembership(f.members[moderationPersonas[persona]].actor, { roomId }));
  };
  const send = async (roomId: string, body: string, persona: ModerationPersona = "reported", clientMessageId = randomUUID()) => {
    const current = await member(roomId, persona);
    return f.repository.persistMessage(f.members[moderationPersonas[persona]].actor, { roomId, expectedGeneration: current.membershipGeneration, body, clientMessageId });
  };
  const privateFingerprint = async () => createHash("sha256").update(JSON.stringify((await f.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p."conversationId",p."identityId") FROM conversation_participant p) AS participants,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r."conversationId",r."identityId") FROM conversation_receipt r) AS receipts,
    (SELECT count(*) FROM message) AS messages,(SELECT count(*) FROM messaging_sync_change) AS sync,
    (SELECT count(*) FROM email_notification_intent) AS email,(SELECT count(*) FROM push_notification_job) AS push`)).rows[0])).digest("hex");
  const diagnose = async (scenario: string) => {
    await f.diagnose(scenario); const states = [];
    for (const [persona, current] of signed) {
      const state = await current.page.evaluate(() => ({ hidden: document.visibilityState === "hidden", focused: document.hasFocus(), hasDialog: !!document.querySelector('[role="dialog"],[role="alertdialog"]'), hasHistory: !!document.querySelector('[aria-label="Room message history"]'), hasEvidence: !!document.querySelector('[aria-label="Protected message evidence"]'), activeTag: document.activeElement?.tagName ?? null })).catch(() => ({ unavailableDuringNavigation: true }));
      states.push({ account: moderationPersonas[persona], state }); await f.screenshot(current.page, `failure-${scenario}-${moderationPersonas[persona]}`).catch(() => undefined);
    }
    const evidence = { scenario, nativeVisibility: native.getDiagnostics(), states }; console.log("Sanitized moderation native failure:", JSON.stringify(evidence));
    await writeFile(resolve(f.screenshots, `failure-${scenario}-native.json`), JSON.stringify(evidence, null, 2) + "\n");
  };
  console.log("Moderation native visibility runtime:", JSON.stringify({ version: native.browser.version(), ...native.getDiagnostics() }));
  return { ...f, browser: native.browser, diagnose, nativeVisibilityDiagnostics: native.getDiagnostics, notificationNavigate, moderationRooms: rooms, observeModeration: observe, signInPersona: signIn, refreshModerationIdentity: refreshIdentity, navigate, openChat: open, chatContext, request, queue, detail, action, reportMessage: report, moderationMember: member, sendModerationMessage: send, privateFingerprint };
}
