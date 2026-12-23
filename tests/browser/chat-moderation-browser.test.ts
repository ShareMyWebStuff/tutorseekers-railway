import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { APIResponse, BrowserContext, Page } from "playwright-core";
import type { RoomModerationCaseSummary } from "../../shared/chat-room-moderation";
import { isRoomMessageModerated, isRoomModerationChanged, isRoomNotificationWithdrawn } from "../../shared/realtime/room-moderation-events";
import { isRoomNotificationEvent, type RoomNotificationEvent } from "../../shared/realtime/room-notification-events";
import { moderationBrowserFixture, moderationPersonas, moderationPlaceholder, roomHistory } from "./chat-moderation-browser-fixture";
import { untilTutor } from "./chat-tutor-browser-fixture";

/** Failure evidence is deliberately restricted to known codes and shape/size;
 * never retain response bodies, cookies, expected-identity headers or tokens. */
async function moderationResponseDiagnostic(response: APIResponse) {
  const status = response.status(), endpoint = new URL(response.url()).pathname;
  const endpointKind = endpoint === "/api/chat-rooms/moderation/cases" ? "moderation-cases" : endpoint === "/api/auth/get-session" ? "session" : "other";
  if (!(response.headers()["content-type"] ?? "").includes("application/json")) return { status, endpointKind, bodyKind: "non-json" };
  try {
    const bytes = await response.body();
    if (bytes.length > 16_384) return { status, endpointKind, bodyKind: "oversized-json" };
    const payload: unknown = JSON.parse(bytes.toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { status, endpointKind, bodyKind: "non-object-json" };
    const record = payload as Record<string, unknown>, error = record.error;
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const safeCode = typeof code === "string" && ["AUTHENTICATION_REQUIRED", "FORBIDDEN", "NOT_AVAILABLE", "INVALID_INPUT", "CONFLICT", "RATE_LIMITED", "PAYLOAD_TOO_LARGE", "UNAVAILABLE"].includes(code) ? code : null;
    const queue = record.queue;
    return { status, endpointKind, bodyKind: "object-json", code: safeCode, ok: typeof record.ok === "boolean" ? record.ok : null,
      queuePresent: Boolean(queue && typeof queue === "object" && "items" in queue && Array.isArray(queue.items)) };
  } catch { return { status, endpointKind, bodyKind: "unreadable-json" }; }
}

/** Full production web, real BetterAuth sessions, immutable originals and real
 * PostgreSQL/Socket.IO delivery. Only explicit transient failures and held
 * response races intercept transport; no policy or content response is faked. */
test("TS-CHAT-014 secure reports, audited investigation and live message moderation", { timeout: 900_000 }, async t => {
  // This suite exercises enabled moderation, including its real denial paths.
  // Scope the feature precondition to this test process/owned child web server;
  // never change the common runner or another browser fixture's environment.
  const previousModerationFlag = process.env.CHAT_ROOM_MODERATION_ENABLED;
  process.env.CHAT_ROOM_MODERATION_ENABLED = "true";
  t.after(() => {
    if (previousModerationFlag === undefined) delete process.env.CHAT_ROOM_MODERATION_ENABLED;
    else process.env.CHAT_ROOM_MODERATION_ENABLED = previousModerationFlag;
    console.log("Moderation fixture flag restored:", JSON.stringify({ restored: true }));
  });
  console.log("Moderation fixture feature:", JSON.stringify({ moderationEnabled: true, scope: "owned-moderation-test-process" }));
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.ordinary;
  const signed = {
    admin: await f.signInPersona("admin"), owner: await f.signInPersona("owner"), moderator: await f.signInPersona("moderator"),
    student: await f.signInPersona("student"), guardian: await f.signInPersona("guardian"), unrelated: await f.signInPersona("unrelated"), reported: await f.signInPersona("reported"),
  };
  const extraContexts = new Set<BrowserContext>(), pages = new Set<Page>(Object.values(signed).map(value => value.page));
  const measurements: Record<string, unknown> = { version: 1, featureConfiguration: { moderationEnabled: true, previousParentFlag: previousModerationFlag === "true" ? "enabled" : previousModerationFlag === "false" ? "disabled" : "unset-or-invalid" }, realAuthenticatedPersonas: Object.keys(signed), scenarios: [], moderationDeliveryMs: [], unauthorizedBodyDisclosures: 0, duplicateCommittedActions: 0 };
  const privateBefore = await f.privateFingerprint(), messages: Record<string, { id: string; body: string; clientMessageId: string }> = {};
  let ordinaryCase!: RoomModerationCaseSummary, protectedCase!: RoomModerationCaseSummary, authorityCase!: RoomModerationCaseSummary, ownerCase!: RoomModerationCaseSummary;
  let wireFailures = 0, browserErrors = 0;
  const wireObserved = new WeakSet<Page>();
  const moderatedFrames = new WeakMap<Page, Map<string, { roomId: string; revision: string; removed: boolean; receivedAt: number }>>();
  const notificationFrames = new WeakMap<Page, Map<string, RoomNotificationEvent>>();
  const wireEvents = new Map<string, number>(), forbiddenWire = ["A protected fictional reporter explanation", "A protected fictional investigation note", "A protected fictional removal reason"];
  const observeWire = (page: Page) => {
    if (wireObserved.has(page)) return; wireObserved.add(page);
    moderatedFrames.set(page, new Map());
    notificationFrames.set(page, new Map());
    page.on("pageerror", () => { browserErrors++; });
    page.on("websocket", socket => socket.on("framereceived", frame => {
      if (typeof frame.payload !== "string" || !frame.payload.startsWith("42[")) return;
      try {
        const value: unknown = JSON.parse(frame.payload.slice(2));
        if (!Array.isArray(value) || typeof value[0] !== "string") return;
        wireEvents.set(value[0], (wireEvents.get(value[0]) ?? 0) + 1);
        if (value[0] === "chat:room-message-moderated" && !isRoomMessageModerated(value[1])
          || value[0] === "chat:notification-withdrawn" && !isRoomNotificationWithdrawn(value[1])
          || value[0] === "chat:moderation-changed" && !isRoomModerationChanged(value[1])
          || value[0] === "chat:notification" && !isRoomNotificationEvent(value[1])) wireFailures++;
        if (value[0] === "chat:notification" && isRoomNotificationEvent(value[1])) notificationFrames.get(page)!.set(value[1].messageId, value[1]);
        if (value[0] === "chat:room-message-moderated" && isRoomMessageModerated(value[1])) {
          const current = moderatedFrames.get(page)!.get(value[1].messageId);
          if (!current || BigInt(value[1].revision) > BigInt(current.revision)) moderatedFrames.get(page)!.set(value[1].messageId, { roomId: value[1].roomId, revision: value[1].revision, removed: value[1].removed, receivedAt: performance.now() });
        }
        if (value[0].startsWith("chat:") && forbiddenWire.some(secret => JSON.stringify(value).includes(secret))) wireFailures++;
      } catch { /* Socket control packets are not event evidence. */ }
    }));
  };
  for (const page of pages) observeWire(page);
  t.after(async () => { for (const context of extraContexts) await context.close(); });
  const scenario = async (name: string, run: () => Promise<void>) => {
    let failure: unknown; const started = performance.now();
    console.log(JSON.stringify({ phase: "moderation-browser", scenario: name.split(" ", 1)[0], status: "started" }));
    await t.test(name, async () => { try { await run(); } catch (error) { failure = error; await f.diagnose(`moderation-${name.split(" ", 1)[0]}`).catch(() => undefined); throw error; } });
    (measurements.scenarios as unknown[]).push({ name, status: failure ? "FAIL" : "PASS", elapsedMs: performance.now() - started });
    console.log(JSON.stringify({ phase: "moderation-browser", scenario: name.split(" ", 1)[0], status: failure ? "FAIL" : "PASS", elapsedMs: performance.now() - started }));
    if (failure) throw failure;
  };
  const article = (page: Page, messageId: string) => roomHistory(page).locator(`article[data-message-id="${messageId}"]`);
  const foregroundIfConcealed = async (page: Page) => {
    const state = await page.evaluate(() => ({ hidden: document.visibilityState === "hidden", focused: document.hasFocus() }));
    if (state.hidden || !state.focused && !await roomHistory(page).isVisible()) await page.bringToFront();
  };
  const findCase = async (context: BrowserContext, messageId: string, roomId = room.id) => {
    let found: RoomModerationCaseSummary | undefined;
    await untilTutor(async () => { found = (await f.queue(context, roomId)).items.find(item => item.messageId === messageId); return Boolean(found); }, "The committed report did not enter the authorised bounded queue.");
    return found!;
  };
  const navigateCase = async (page: Page, caseId: string, roomId?: string) => {
    await f.navigate(page, roomId ? `/chat-rooms/${roomId}/moderation/${caseId}` : `/admin/chat-rooms/reports/${caseId}`);
    await page.getByRole("heading", { name: "Report case", exact: true }).waitFor();
  };
  const inspectUI = async (page: Page) => {
    await page.getByRole("textbox", { name: "Inspection reason", exact: true }).fill("A specific fictional content investigation.");
    const response = page.waitForResponse(value => /\/moderation\/cases\/[^/]+\/inspect$/.test(new URL(value.url()).pathname) && value.request().method() === "POST");
    await page.getByRole("button", { name: "Inspect reported message", exact: true }).click(); assert.equal((await response).status(), 200);
    await page.getByRole("region", { name: "Protected message evidence", exact: true }).waitFor();
  };
  const assertRemoved = async (page: Page, target: { id: string; body: string }) => {
    await untilTutor(async () => await article(page, target.id).count() === 1 && (await article(page, target.id).textContent())?.includes(moderationPlaceholder) === true,
      "The eligible connected conversation did not replace removed content with its safe placeholder.");
    assert(!(await page.locator("body").textContent())?.includes(target.body));
  };
  const assertRemovedOnForeground = async (page: Page, target: { id: string; body: string }) => {
    await page.evaluate(({ id, body }) => {
      const probe = { check() {
          const node = document.querySelector(`article[data-message-id="${CSS.escape(id)}"]`);
          if (document.visibilityState !== "hidden" && node && node.getClientRects().length > 0
            && getComputedStyle(node).visibility !== "hidden" && node.textContent?.includes(body)) Reflect.set(window, "__moderationForegroundLeak", true);
        } };
      const observer = new MutationObserver(probe.check); Reflect.set(window, "__moderationForegroundLeak", false);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      document.addEventListener("visibilitychange", probe.check); Reflect.set(window, "__moderationForegroundProbe", { observer, check: probe.check });
    }, target);
    try {
      await foregroundIfConcealed(page); await assertRemoved(page, target);
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await page.evaluate(() => Reflect.get(window, "__moderationForegroundLeak")), false, "Foreground recovery briefly restored a removed original.");
    } finally {
      await page.evaluate(() => { const probe = Reflect.get(window, "__moderationForegroundProbe"); probe?.observer.disconnect(); if (probe?.check) document.removeEventListener("visibilitychange", probe.check); Reflect.deleteProperty(window, "__moderationForegroundProbe"); Reflect.deleteProperty(window, "__moderationForegroundLeak"); });
    }
  };
  const createMessage = async (key: string, roomId: string, body: string, persona: keyof typeof moderationPersonas = "reported") => {
    const clientMessageId = randomUUID(), saved = await f.sendModerationMessage(roomId, body, persona, clientMessageId);
    messages[key] = { id: saved.message.id, body, clientMessageId }; return messages[key];
  };

  await scenario("A ordinary members and unrelated tutors have no moderation authority; admin metadata does not grant history", async () => {
    for (const persona of ["student", "guardian", "reported", "unrelated"] as const) {
      const response = await f.request(signed[persona].context, "GET", `/api/chat-rooms/moderation/cases?roomId=${room.id}`);
      if (![403, 404].includes(response.status())) {
        const current = signed[persona], diagnostic: Record<string, unknown> = { scenario: "A", operation: "denied-moderation-queue", persona,
          expectedRole: persona === "guardian" ? "parent_guardian" : persona === "student" ? "student" : "tutor",
          parentModerationFlag: process.env.CHAT_ROOM_MODERATION_ENABLED === "true" ? "enabled" : process.env.CHAT_ROOM_MODERATION_ENABLED === "false" ? "disabled" : "unset-or-invalid",
          response: await moderationResponseDiagnostic(response) };
        let navigationTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          diagnostic.navigation = await Promise.race([current.page.evaluate(() => {
            const entry = globalThis.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
            const first = location.pathname.split("/")[1];
            return { epoch: globalThis.performance.timeOrigin, kind: entry?.type ?? "unknown", routeKind: ["account", "student", "tutor", "parent", "admin", "chat-rooms"].includes(first) ? first : "other" };
          }).catch(() => ({ unavailable: true })), new Promise(resolve => { navigationTimer = setTimeout(() => resolve({ deadline: true }), 2_000); })]);
        } finally { if (navigationTimer) clearTimeout(navigationTimer); }
        try {
          const session = await current.context.request.get(f.web.origin + "/api/auth/get-session?disableCookieCache=true", { timeout: 4_000, maxRedirects: 0 });
          diagnostic.sessionResponse = await moderationResponseDiagnostic(session);
          const payload = await session.json();
          diagnostic.session = { authenticated: typeof payload.user?.id === "string" && typeof payload.session?.id === "string",
            expectedPersonaMatches: payload.user?.id === f.members[moderationPersonas[persona]].userId,
            role: ["admin", "tutor", "student", "parent_guardian"].includes(payload.user?.role) ? payload.user.role : "unknown" };
        } catch { diagnostic.session = { unavailable: true }; }
        console.error("Sanitized moderation denied-request failure:", JSON.stringify(diagnostic));
        await writeFile(resolve(f.screenshots, "failure-moderation-A-denied-queue.json"), JSON.stringify(diagnostic, null, 2) + "\n", { flag: "wx" })
          .catch(() => console.error("Sanitized moderation denied-request diagnostic file was not written; the original assertion still applies."));
      }
      assert([403, 404].includes(response.status()));
    }
    await f.navigate(signed.admin.page, `/admin/chat-rooms/${room.id}`);
    assert(!(await signed.admin.page.content()).includes("A fictional moderation target"));
    await f.navigate(signed.admin.page, `/chat-rooms/${room.id}/chat`);
    assert.equal(await roomHistory(signed.admin.page).count(), 0);
    assert.equal(await signed.admin.page.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
  });

  await scenario("B incoming message reporting validates explicit input and preserves unread, draft and scroll", async () => {
    const target = await createMessage("ordinary", room.id, "A fictional moderation target: <strong>plain text only</strong>.");
    await f.openChat(signed.student.page, room.id);
    const page = signed.student.page, cursor = (await f.moderationMember(room.id, "student")).lastReadSequence;
    await article(page, target.id).waitFor();
    // Start with the action fully in view so Playwright does not scroll it
    // into the reading window as part of the first click.
    const initialScroll = await roomHistory(page).evaluate(node => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    await article(page, target.id).getByRole("button", { name: "Message actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Report message", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Report message", exact: true }); await dialog.waitFor();
    assert((await dialog.textContent())?.includes(room.name)); assert((await dialog.textContent())?.includes(target.body));
    assert.equal(await dialog.locator("strong").count(), 0);
    await dialog.getByRole("combobox", { name: "Report category", exact: true }).focus(); await page.keyboard.press("Tab");
    assert(await dialog.evaluate(node => node.contains(document.activeElement)), "Keyboard focus escaped the active report dialog.");
    await page.keyboard.press("Escape"); await untilTutor(async () => await dialog.count() === 0, "Escape did not cancel the report dialog.");
    await untilTutor(async () => await article(page, target.id).getByRole("button", { name: "Message actions", exact: true }).evaluate(node => node === document.activeElement), "Cancelling the report did not restore focus to its original message action.");
    await article(page, target.id).getByRole("button", { name: "Message actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Report message", exact: true }).click(); await dialog.waitFor();
    await dialog.getByRole("combobox", { name: "Report category", exact: true }).selectOption("other");
    await dialog.getByRole("button", { name: "Submit report", exact: true }).click();
    assert.equal(await dialog.count(), 1);
    await dialog.getByRole("textbox", { name: "Additional information", exact: true }).fill("A protected fictional reporter explanation");
    assert.equal(await dialog.locator("time[datetime]").count(), 1); await f.screenshot(page, "moderation-desktop-report", false);
    const response = page.waitForResponse(value => new URL(value.url()).pathname === `/api/chat-rooms/${room.id}/messages/${target.id}/reports` && value.request().method() === "POST");
    await dialog.getByRole("button", { name: "Submit report", exact: true }).click(); assert.equal((await response).status(), 200);
    await untilTutor(async () => await page.getByRole("status").filter({ hasText: "Your report has been received" }).count() > 0, "The reporting UI did not acknowledge the committed report.");
    assert.equal((await f.moderationMember(room.id, "student")).lastReadSequence, cursor);
    const finalScroll = await page.getByRole("region", { name: "Room message history", exact: true, includeHidden: true }).evaluate(node => node.scrollTop);
    assert(Math.abs(finalScroll - initialScroll) < 2, `History moved from ${initialScroll} to ${finalScroll} while reporting`);
    ordinaryCase = await findCase(signed.moderator.context, target.id);
    assert.equal(ordinaryCase.reportCount, "1");
  });

  await scenario("C duplicate retries are idempotent, reporters stay independent and transient report failure preserves text", async () => {
    const target = messages.ordinary;
    await f.openChat(signed.guardian.page, room.id);
    const first = await f.reportMessage(signed.guardian.page, room.id, target.id, "harassment", "A separate fictional guardian concern.");
    const replay = await f.reportMessage(signed.guardian.page, room.id, target.id, "harassment", "A separate fictional guardian concern.", first.clientReportId);
    assert.equal(first.acknowledgement.id, replay.acknowledgement.id); assert.equal(replay.acknowledgement.idempotent, true);
    const current = await findCase(signed.moderator.context, target.id); assert.equal(current.id, ordinaryCase.id); assert.equal(current.reportCount, "2");
    const own = await createMessage("own", room.id, "A fictional guardian message that cannot be self-reported.", "guardian");
    const denied = await f.request(signed.guardian.context, "POST", `/api/chat-rooms/${room.id}/messages/${own.id}/reports`, { category: "harassment", information: "", clientReportId: randomUUID() }, await f.chatContext(signed.guardian.page, room.id));
    assert([400, 404].includes(denied.status()));
    const retryRoom = f.moderationRooms.authority, retry = await createMessage("authority", retryRoom.id, "A fictional target for safe report retry and revoked investigator authority.");
    await f.openChat(signed.student.page, retryRoom.id);
    let failures = 0;
    await signed.student.page.route(`**/api/chat-rooms/${retryRoom.id}/messages/${retry.id}/reports`, async route => {
      if (route.request().method() === "POST" && failures++ === 0) await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "Temporarily unavailable." } }) });
      else await route.continue();
    });
    try {
      const page = signed.student.page; await article(page, retry.id).getByRole("button", { name: "Message actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Report message", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Report message", exact: true });
      await dialog.getByRole("combobox", { name: "Report category", exact: true }).selectOption("spam");
      await dialog.getByRole("textbox", { name: "Additional information", exact: true }).fill("Preserve this unsent fictional report explanation.");
      await dialog.getByRole("button", { name: "Submit report", exact: true }).click();
      await untilTutor(async () => await dialog.getByRole("alert").count() > 0, "The recoverable report failure was not visible.");
      assert.equal(await dialog.getByRole("textbox", { name: "Additional information", exact: true }).inputValue(), "Preserve this unsent fictional report explanation.");
      await page.setViewportSize({ width: 390, height: 844 }); assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await f.screenshot(page, "moderation-mobile-report-retry", false);
      const received = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/messages/${retry.id}/reports`) && response.status() === 200);
      await dialog.getByRole("button", { name: "Submit report", exact: true }).click(); await received;
      authorityCase = await findCase(signed.moderator.context, retry.id, retryRoom.id);
    } finally { await signed.student.page.unrouteAll({ behavior: "wait" }); await signed.student.page.setViewportSize({ width: 1440, height: 1000 }); }
    assert.equal(failures, 2);
  });

  await scenario("D explicit target inspection writes audit before evidence and conceals reporter details", async () => {
    const page = signed.moderator.page;
    await f.navigate(page, `/chat-rooms/${room.id}/moderation`); await page.getByRole("heading", { name: "Message reports", exact: true }).waitFor();
    assert(!(await page.locator("body").textContent())?.includes(messages.ordinary.body));
    assert(!(await page.content()).includes("A protected fictional reporter explanation"));
    await navigateCase(page, ordinaryCase.id, room.id);
    assert.equal(await page.getByRole("region", { name: "Protected message evidence", exact: true }).count(), 0);
    assert(!(await page.locator("body").textContent())?.includes(messages.ordinary.body));
    const before = Number((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'evidence_inspected\'', [ordinaryCase.id])).rows[0].count);
    await inspectUI(page);
    assert((await page.getByRole("region", { name: "Protected message evidence", exact: true }).textContent())?.includes(messages.ordinary.body));
    assert.equal(Number((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'evidence_inspected\'', [ordinaryCase.id])).rows[0].count), before + 1);
    assert.equal(await page.getByRole("button", { name: "Inspect reporter details", exact: true }).count(), 0);
    const response = await f.request(signed.moderator.context, "POST", `/api/chat-rooms/moderation/cases/${ordinaryCase.id}/reporter-details`, { revision: (await f.detail(signed.moderator.context, ordinaryCase.id)).case.revision, reason: "An unauthorised reporter identity request." });
    assert([403, 404].includes(response.status()));
    await page.getByRole("button", { name: "Assign investigator", exact: true }).click();
    const assignment = page.getByRole("dialog", { name: "Assign investigator", exact: true });
    await assignment.getByRole("combobox", { name: "Assign investigator", exact: true }).selectOption(f.members.emptyTutor.identityId);
    await assignment.getByRole("button", { name: "Confirm assign investigator", exact: true }).click();
    await untilTutor(async () => await assignment.count() === 0, "A current eligible investigator assignment did not complete.");
    await page.getByRole("button", { name: "Start review", exact: true }).click();
    const review = page.getByRole("dialog", { name: "Start review", exact: true });
    await review.getByRole("button", { name: "Confirm start review", exact: true }).click();
    await untilTutor(async () => await review.count() === 0, "Starting a current authorised review did not complete.");
    await page.getByRole("button", { name: "Add review note", exact: true }).click();
    const note = page.getByRole("dialog", { name: "Add review note", exact: true });
    await note.getByRole("textbox", { name: "Internal review note", exact: true }).fill("A protected fictional investigation note");
    await note.getByRole("button", { name: "Confirm add review note", exact: true }).click();
    await untilTutor(async () => await note.count() === 0, "The protected append-only review note did not complete.");
    await inspectUI(page);
    assert((await page.getByRole("region", { name: "Protected message evidence", exact: true }).textContent())?.includes("A protected fictional investigation note"));
    await f.screenshot(page, "moderation-desktop-investigation", false);
  });

  await scenario("E moderator removal is atomic, immutable and reaches two tabs plus an independent authenticated device", async () => {
    await f.openChat(signed.guardian.page, room.id); await f.openChat(signed.reported.page, room.id);
    // The author's first unread is the later guardian reply. Explicitly load
    // the older authored target so this test starts with all three copies
    // genuinely retained, rather than assuming unread anchoring loaded it.
    if (await article(signed.reported.page, messages.ordinary.id).count() === 0) await signed.reported.page.getByRole("button", { name: "Load older messages", exact: true }).click();
    await untilTutor(async () => (await article(signed.reported.page, messages.ordinary.id).textContent())?.includes(messages.ordinary.body) === true, "The independent author did not retain the target before moderation.");
    const tab = await signed.guardian.context.newPage(); pages.add(tab); observeWire(tab); f.observeModeration(tab); await f.openChat(tab, room.id);
    const cursor = (await f.moderationMember(room.id, "guardian")).lastReadSequence;
    const page = signed.moderator.page;
    await page.bringToFront();
    await page.getByRole("button", { name: "Remove message", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Remove message", exact: true }); await dialog.waitFor();
    await dialog.getByRole("textbox", { name: "Moderation reason", exact: true }).fill("A protected fictional removal reason");
    // Confirm the real UI transaction before changing focus: protected
    // investigators correctly abort pending operations when they lose focus.
    const response = page.waitForResponse(value => new URL(value.url()).pathname.endsWith(`/cases/${ordinaryCase.id}/actions`) && value.request().method() === "POST");
    await dialog.getByRole("button", { name: "Confirm removal", exact: true }).click(); assert.equal((await response).status(), 200);
    const acknowledgedAt = performance.now(); await assertRemovedOnForeground(tab, messages.ordinary);
    const duration = performance.now() - acknowledgedAt; (measurements.moderationDeliveryMs as number[]).push(duration); assert(duration < 1000, "Controlled foreground moderation recovery exceeded one second after commit acknowledgement.");
    console.log(JSON.stringify({ phase: "moderation-browser", scenario: "E", view: "guardian-new-tab", acknowledgedToForegroundMs: duration }));
    const hiddenStates: { hidden: boolean; focused: boolean; historyVisible: boolean }[] = [];
    for (const [view, other] of [["guardian-original-tab", signed.guardian.page], ["independent-author", signed.reported.page]] as const) {
      console.log(JSON.stringify({ phase: "moderation-browser", scenario: "E", view, status: "checking" }));
      await untilTutor(async () => !(await other.locator("body").textContent())?.includes(messages.ordinary.body), "Another view retained the removed original instead of a placeholder or privacy concealment.");
      const state = await other.evaluate(() => ({ hidden: document.visibilityState === "hidden", focused: document.hasFocus() })), historyVisible = await roomHistory(other).isVisible();
      hiddenStates.push({ ...state, historyVisible }); if (state.hidden) assert.equal(historyVisible, false, "A background tab exposed an ordinary conversation before current foreground authority.");
      await assertRemovedOnForeground(other, messages.ordinary);
      console.log(JSON.stringify({ phase: "moderation-browser", scenario: "E", view, status: "PASS", ...state, historyVisible }));
    }
    assert(hiddenStates.some(state => state.hidden), "The actual same-profile sibling did not exercise hidden-tab concealment."); measurements.hiddenModerationViews = hiddenStates;
    measurements.multiViewModerationScope = "Real UI commit is acknowledged before switching focus. The timed metric is acknowledgement-to-foreground recovery; concealed sibling and independent authenticated contexts must never flash the original and recover exact placeholders without reload. Publisher delivery during continuous input is measured separately by the benchmark.";
    assert.equal((await f.moderationMember(room.id, "guardian")).lastReadSequence, cursor);
    const original = (await f.pool.query('SELECT body FROM chat_room_message WHERE id=$1', [messages.ordinary.id])).rows[0]; assert.equal(original.body, messages.ordinary.body);
    assert.equal(Number((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'message_removed\'', [ordinaryCase.id])).rows[0].count), 1);
    const replay = await f.request(signed.reported.context, "POST", `/api/chat-rooms/${room.id}/messages`, { body: messages.ordinary.body, clientMessageId: messages.ordinary.clientMessageId }, await f.chatContext(signed.reported.page, room.id));
    assert.equal(replay.status(), 200); assert(!(await replay.text()).includes(messages.ordinary.body));
    await tab.close();
  });

  await scenario("F owner restoration preserves cursors and does not publish a new message or notification", async () => {
    const before = await f.moderationMember(room.id, "guardian"), notificationFrames = wireEvents.get("chat:notification") ?? 0;
    await navigateCase(signed.owner.page, ordinaryCase.id, room.id); await inspectUI(signed.owner.page);
    await signed.owner.page.getByRole("button", { name: "Restore message", exact: true }).click();
    const dialog = signed.owner.page.getByRole("dialog", { name: "Restore message", exact: true }); await dialog.getByRole("textbox", { name: "Moderation reason", exact: true }).fill("A justified fictional owner restoration.");
    const response = signed.owner.page.waitForResponse(value => new URL(value.url()).pathname.endsWith(`/cases/${ordinaryCase.id}/actions`) && value.request().method() === "POST");
    await dialog.getByRole("button", { name: "Confirm restoration", exact: true }).click(); assert.equal((await response).status(), 200);
    await foregroundIfConcealed(signed.guardian.page);
    await untilTutor(async () => (await article(signed.guardian.page, messages.ordinary.id).textContent())?.includes(messages.ordinary.body) === true, "Restoration did not reproject currently authorised content.");
    assert.equal((await f.moderationMember(room.id, "guardian")).lastReadSequence, before.lastReadSequence);
    assert.equal(wireEvents.get("chat:notification") ?? 0, notificationFrames);
    const current = await f.detail(signed.admin.context, ordinaryCase.id); assert(current.actions.some(item => item.kind === "message_removed")); assert(current.actions.some(item => item.kind === "message_restored"));
  });

  await scenario("G owner cannot investigate own messages while a specific audited admin investigation remains scoped", async () => {
    const targetRoom = f.moderationRooms.owner, target = await createMessage("owner", targetRoom.id, "A fictional owner-authored message requiring independent investigation.", "owner");
    await f.openChat(signed.guardian.page, targetRoom.id); await f.reportMessage(signed.guardian.page, targetRoom.id, target.id, "harassment");
    ownerCase = await findCase(signed.admin.context, target.id, targetRoom.id);
    for (const persona of ["owner", "moderator"] as const) {
      const response = await f.request(signed[persona].context, "GET", `/api/chat-rooms/moderation/cases/${ownerCase.id}`); assert([403, 404].includes(response.status()));
    }
    await navigateCase(signed.admin.page, ownerCase.id); assert(!(await signed.admin.page.content()).includes(target.body)); await inspectUI(signed.admin.page);
    assert((await signed.admin.page.getByRole("region", { name: "Protected message evidence", exact: true }).textContent())?.includes(target.body));
    assert(!(await signed.admin.page.locator("body").textContent())?.includes(messages.ordinary.body));
  });

  await scenario("H safeguarding reports route only to protected platform review and reporter inspection is separate", async () => {
    const targetRoom = f.moderationRooms.safeguarding, target = await createMessage("protected", targetRoom.id, "A fictional safeguarding evidence target with no real personal information.");
    await f.openChat(signed.student.page, targetRoom.id); await f.reportMessage(signed.student.page, targetRoom.id, target.id, "child_safeguarding", "A protected fictional reporter explanation");
    protectedCase = await findCase(signed.admin.context, target.id, targetRoom.id); assert.equal(protectedCase.protected, true); assert(["high", "urgent"].includes(protectedCase.priority));
    for (const persona of ["owner", "moderator"] as const) {
      const concealedQueue = await f.queue(signed[persona].context, targetRoom.id);
      assert.equal(concealedQueue.total, "0"); assert.equal(concealedQueue.outstanding, "0"); assert.equal(concealedQueue.items.length, 0);
      const response = await f.request(signed[persona].context, "GET", `/api/chat-rooms/moderation/cases/${protectedCase.id}`); assert([403, 404].includes(response.status()));
    }
    await navigateCase(signed.admin.page, protectedCase.id); assert(!(await signed.admin.page.content()).includes("A protected fictional reporter explanation"));
    await inspectUI(signed.admin.page);
    assert.equal(await signed.admin.page.getByRole("region", { name: "Protected reporter details", exact: true }).count(), 0);
    await signed.admin.page.getByRole("textbox", { name: "Reporter inspection reason", exact: true }).fill("A separate protected fictional reporter-contact investigation.");
    const response = signed.admin.page.waitForResponse(value => new URL(value.url()).pathname.endsWith(`/cases/${protectedCase.id}/reporter-details`) && value.request().method() === "POST");
    await signed.admin.page.getByRole("button", { name: "Inspect reporter details", exact: true }).click(); assert.equal((await response).status(), 200);
    await signed.admin.page.getByRole("region", { name: "Protected reporter details", exact: true }).waitFor();
    assert((await signed.admin.page.getByRole("region", { name: "Protected reporter details", exact: true }).textContent())?.includes("A protected fictional reporter explanation"));
  });

  await scenario("I escalation immediately withdraws lower-authority retained evidence without revealing protected details", async () => {
    await navigateCase(signed.moderator.page, authorityCase.id, f.moderationRooms.authority.id); await inspectUI(signed.moderator.page);
    const page = signed.owner.page; await navigateCase(page, authorityCase.id, f.moderationRooms.authority.id);
    await page.getByRole("button", { name: "Escalate to platform", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Escalate to platform", exact: true }); await dialog.getByRole("textbox", { name: "Moderation reason", exact: true }).fill("A protected fictional escalation requiring administrator review.");
    const response = page.waitForResponse(value => new URL(value.url()).pathname.endsWith(`/cases/${authorityCase.id}/actions`) && value.request().method() === "POST");
    await dialog.getByRole("button", { name: "Confirm escalation", exact: true }).click(); assert.equal((await response).status(), 200);
    await untilTutor(async () => !(await signed.moderator.page.content()).includes(messages.authority.body), "Escalation left old protected evidence visible to a lower investigator.");
    for (const persona of ["owner", "moderator"] as const) { const denied = await f.request(signed[persona].context, "GET", `/api/chat-rooms/moderation/cases/${authorityCase.id}`); assert([403, 404].includes(denied.status())); }
    const moderator = signed.moderator.page;
    await moderator.evaluate(body => {
      const probe = { check() {
        const node = document.querySelector('[aria-label="Protected message evidence"]');
        if (document.visibilityState !== "hidden" && node && node.getClientRects().length > 0
          && getComputedStyle(node).visibility !== "hidden" && node.textContent?.includes(body)) Reflect.set(window, "__escalationEvidenceFlash", true);
      } };
      const observer = new MutationObserver(probe.check); Reflect.set(window, "__escalationEvidenceFlash", false);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      document.addEventListener("visibilitychange", probe.check); window.addEventListener("focus", probe.check);
      Reflect.set(window, "__escalationEvidenceProbe", { observer, check: probe.check });
    }, messages.authority.body);
    try {
      await moderator.bringToFront();
      await moderator.getByRole("heading", { name: "Report access is unavailable", exact: true }).waitFor();
      assert.equal(await moderator.getByRole("region", { name: "Protected message evidence", exact: true }).count(), 0);
      assert(!(await moderator.locator("body").textContent())?.includes(messages.authority.body));
      await moderator.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await moderator.evaluate(() => Reflect.get(window, "__escalationEvidenceFlash")), false, "Re-entering the escalated case flashed previously authorised evidence.");
      measurements.escalatedCaseForegroundDeniedWithoutFlash = true;
    } finally {
      await moderator.evaluate(() => { const probe = Reflect.get(window, "__escalationEvidenceProbe"); probe?.observer.disconnect(); if (probe?.check) { document.removeEventListener("visibilitychange", probe.check); window.removeEventListener("focus", probe.check); } Reflect.deleteProperty(window, "__escalationEvidenceProbe"); Reflect.deleteProperty(window, "__escalationEvidenceFlash"); });
    }
  });

  await scenario("J mobile and keyboard investigation preserves controls and evidence never overlays navigation", async () => {
    const page = signed.admin.page; await page.setViewportSize({ width: 390, height: 844 });
    await f.navigate(page, "/admin/chat-rooms/reports"); await page.getByRole("heading", { name: "Message reports", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Report status", exact: true }).focus(); assert.equal(await page.getByRole("combobox", { name: "Report status", exact: true }).evaluate(node => node === document.activeElement), true);
    await page.keyboard.press("Tab"); assert(await page.evaluate(() => document.activeElement?.tagName !== "BODY"));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await f.screenshot(page, "moderation-mobile-queue", false);
    await navigateCase(page, protectedCase.id); await inspectUI(page);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await f.screenshot(page, "moderation-mobile-evidence", false);
    await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await scenario("N a genuine held history response cannot restore content removed after that response was produced", async () => {
    const page = signed.guardian.page; await f.openChat(page, room.id);
    await untilTutor(async () => (await article(page, messages.ordinary.id).textContent())?.includes(messages.ordinary.body) === true, "The retained target was not visibly original before the held-response race.");
    const current = await f.detail(signed.admin.context, ordinaryCase.id);
    if (["resolved_removed", "resolved_no_action", "closed_duplicate"].includes(current.case.status)) await f.action(signed.admin.context, ordinaryCase.id, { action: "reopen", reason: "A documented fictional stale-response race review." });
    let held = false, heldAt = 0, release!: () => void; const gate = new Promise<void>(done => { release = done; });
    await page.route(`**/api/chat-rooms/${room.id}/messages/reconcile`, async route => {
      if (held || route.request().method() !== "POST") { await route.continue(); return; }
      const response = await route.fetch(); assert.equal(response.status(), 200); assert((await response.text()).includes(messages.ordinary.body)); held = true; heldAt = performance.now();
      await gate; await route.fulfill({ response });
    });
    try {
      await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
      await untilTutor(() => held, "The actual older content response did not reach the controlled transport gate.");
      const removal = await f.action(signed.admin.context, ordinaryCase.id, { action: "remove", reason: "A documented removal after a real history response was produced." }); assert(removal.detail);
      await untilTutor(() => {
        const signal = moderatedFrames.get(page)?.get(messages.ordinary.id);
        return signal?.roomId === room.id && signal.revision === removal.detail!.moderationRevision && signal.removed;
      }, "The retained page did not receive its exact validated moderation revision within one second.", 1000);
      // Refresh masks retained DOM while its HTTP response is in flight. The
      // causal wire signal must redact that actual hidden copy immediately;
      // mere absence from the visible accessibility tree would prove nothing.
      const retained = page.locator(`article[data-message-id="${messages.ordinary.id}"]`);
      await untilTutor(async () => await retained.count() === 1 && (await retained.textContent())?.includes(moderationPlaceholder) === true
        && !(await page.locator("body").textContent())?.includes(messages.ordinary.body),
      "The actual retained copy was not a safe placeholder before releasing the held original response.", 1000);
      measurements.heldResponseCausalRedaction = { exactRevisionFrameReceived: true, beforeReleaseMs: performance.now() - heldAt, rawRetainedArticles: await retained.count(), exactPlaceholderBeforeRelease: true, originalInDom: false };
      await page.evaluate(({ id, body }) => {
        const observer = new MutationObserver(() => { if (document.querySelector(`article[data-message-id="${CSS.escape(id)}"]`)?.textContent?.includes(body)) Reflect.set(window, "__moderationBodyRestored", true); });
        Reflect.set(window, "__moderationBodyRestored", false); observer.observe(document.body, { subtree: true, childList: true, characterData: true }); Reflect.set(window, "__moderationLeakObserver", observer);
      }, messages.ordinary);
      release(); await page.unrouteAll({ behavior: "wait" });
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      assert.equal(await page.evaluate(() => Reflect.get(window, "__moderationBodyRestored")), false);
      await assertRemoved(page, messages.ordinary);
      measurements.heldOldResponseContainedOriginal = true;
    } finally {
      release(); await page.unrouteAll({ behavior: "wait" });
      await page.evaluate(() => { const observer = Reflect.get(window, "__moderationLeakObserver"); if (observer instanceof MutationObserver) observer.disconnect(); Reflect.deleteProperty(window, "__moderationLeakObserver"); Reflect.deleteProperty(window, "__moderationBodyRestored"); });
    }
  });

  await scenario("O removal moves the authoritative unread divider and visible peers advance across removed sequence gaps", async () => {
    const targetRoom = f.moderationRooms.continuity, page = signed.guardian.page;
    const saved: { id: string; body: string; clientMessageId: string }[] = [];
    for (let index = 1; index <= 5; index++) saved.push(await createMessage(`unread-${index}`, targetRoom.id, `A fictional moderation unread-gap lesson ${index}.`));
    await f.openChat(page, targetRoom.id);
    const unread = async () => { const response = await f.request(signed.guardian.context, "GET", `/api/chat-rooms/${targetRoom.id}/unread`, undefined, await f.chatContext(page, targetRoom.id)); assert.equal(response.status(), 200); return (await response.json()).unread; };
    assert.equal((await unread()).count, "5"); const before = (await f.moderationMember(targetRoom.id, "guardian")).lastReadSequence;
    for (const target of [saved[1], saved[0]]) {
      await f.reportMessage(page, targetRoom.id, target.id);
      const c = await findCase(signed.admin.context, target.id, targetRoom.id); await f.action(signed.admin.context, c.id, { action: "remove", reason: "A fictional unread-gap removal retains all original sequences." });
      await assertRemoved(page, target);
    }
    await untilTutor(async () => (await unread()).count === "3", "Removed lessons remained in the authoritative unread count.");
    await untilTutor(async () => await page.getByRole("separator", { name: "New messages", exact: true }).getAttribute("data-unread-divider") === saved[2].id, "The unread divider did not move to the next eligible visible peer.");
    assert.equal((await f.moderationMember(targetRoom.id, "guardian")).lastReadSequence, before);
    await page.getByRole("textbox", { name: "Message", exact: true }).focus();
    for (const [index, lesson] of saved.slice(2).entries()) {
      await article(page, lesson.id).scrollIntoViewIfNeeded();
      await untilTutor(async () => BigInt((await f.moderationMember(targetRoom.id, "guardian")).lastReadSequence) >= BigInt(index + 3), "A deliberately visible eligible lesson did not advance the protected peer prefix.");
    }
    await untilTutor(async () => (await unread()).count === "0", "Meaningfully visible remaining peers could not cross the removed sequence gaps.");
    assert.equal((await f.moderationMember(targetRoom.id, "guardian")).lastReadSequence, "5");
    assert.equal(await page.getByRole("separator", { name: "New messages", exact: true }).count(), 0);
    measurements.removedGapCursor = { before, after: "5", removedSequences: ["1", "2"] };
  });

  await scenario("P targeted notification withdrawal corrects aggregation and preserves a different eligible contribution", async () => {
    const targetRoom = f.moderationRooms.notifications, page = signed.student.page;
    await f.openChat(page, targetRoom.id);
    const preferences = await f.request(signed.student.context, "GET", "/api/chat-rooms/notifications/preferences"); assert.equal(preferences.status(), 200);
    const current = (await preferences.json()).preferences;
    assert.equal((await f.request(signed.student.context, "PATCH", "/api/chat-rooms/notifications/preferences", { revision: current.revision, enabled: true, sound: false, content: "room_name" })).status(), 200);
    measurements.notificationReadiness = await f.notificationNavigate(page, "/dashboard");
    const cards = page.locator(`article[data-group-notification="${targetRoom.id}"]`);
    const first = await createMessage("notification-a", targetRoom.id, "A fictional first optional-notification contribution.");
    await untilTutor(() => notificationFrames.get(page)?.get(first.id)?.roomId === targetRoom.id, "The ready authenticated notification page did not receive the strict matching committed frame.", 1000);
    await cards.waitFor(); await cards.hover();
    const second = await createMessage("notification-b", targetRoom.id, "A fictional second independent notification contribution.");
    await untilTutor(async () => (await cards.textContent())?.includes("2") === true, "Two eligible contributions did not aggregate in the actual card.");
    await f.reportMessage(page, targetRoom.id, first.id); await f.reportMessage(page, targetRoom.id, second.id);
    const firstCase = await findCase(signed.admin.context, first.id, targetRoom.id), secondCase = await findCase(signed.admin.context, second.id, targetRoom.id);
    await f.action(signed.admin.context, firstCase.id, { action: "remove", reason: "Withdraw exactly the first fictional notification contribution." });
    await untilTutor(async () => await cards.count() === 1 && !(await cards.textContent())?.includes("2"), "Removal did not subtract exactly its own contribution while preserving the other card.");
    const summary = await f.request(signed.student.context, "GET", `/api/chat-rooms/unread?rooms=${targetRoom.id}`); assert.equal(summary.status(), 200);
    assert.equal((await summary.json()).summary.rooms.find((item: { roomId: string }) => item.roomId === targetRoom.id)?.count, "1");
    await f.action(signed.admin.context, secondCase.id, { action: "remove", reason: "Withdraw the remaining fictional optional-notification contribution." });
    await untilTutor(async () => await cards.count() === 0, "The last removed contribution left a visible optional notification.");
    assert.equal((await f.moderationMember(targetRoom.id, "student")).lastReadSequence, "0");
  });

  await scenario("Q reconnect reconciles authoritative moderation without historical new-message notifications", async () => {
    const page = signed.guardian.page; await f.openChat(page, room.id); await assertRemoved(page, messages.ordinary);
    await signed.guardian.context.setOffline(true);
    try {
      const before = wireEvents.get("chat:notification") ?? 0;
      await f.action(signed.admin.context, ordinaryCase.id, { action: "restore", reason: "A fictional restoration while an existing reader is disconnected." });
      assert(!(await page.locator("body").textContent())?.includes(messages.ordinary.body));
      await signed.guardian.context.setOffline(false);
      await untilTutor(async () => (await article(page, messages.ordinary.id).textContent())?.includes(messages.ordinary.body) === true, "A restored connection did not reconcile the current moderation projection.");
      assert.equal(wireEvents.get("chat:notification") ?? 0, before);
    } finally { await signed.guardian.context.setOffline(false); }
  });

  await scenario("R simultaneous distinct decisions produce one committed removal and one explicit conflict", async () => {
    await f.action(signed.admin.context, ordinaryCase.id, { action: "reopen", reason: "A fictional explicit concurrent review." });
    const current = await f.detail(signed.admin.context, ordinaryCase.id), keys = [randomUUID(), randomUUID()];
    const responses = await Promise.all(keys.map(clientActionId => f.request(signed.admin.context, "POST", `/api/chat-rooms/moderation/cases/${ordinaryCase.id}/actions`, { action: "remove", revision: current.case.revision, clientActionId, reason: "Two simultaneous fictional decisions retain a single atomic outcome." })));
    assert.deepEqual(responses.map(response => response.status()).sort(), [200, 409]);
    const committed = Number((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "clientActionId"=ANY($1::uuid[])', [keys])).rows[0].count); assert.equal(committed, 1);
    measurements.concurrentDecisions = { attempts: 2, committed: 1, conflicts: 1 };
  });

  await scenario("S confirmed membership loss clears an unsent sensitive report and rejects its stale context", async () => {
    const targetRoom = f.moderationRooms["report-revocation"], page = signed.student.page;
    const target = await createMessage("report-revocation", targetRoom.id, "A fictional report target that must disappear after membership withdrawal.");
    await f.openChat(page, targetRoom.id); const token = await f.chatContext(page, targetRoom.id);
    await article(page, target.id).getByRole("button", { name: "Message actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Report message", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Report message", exact: true }), information = "A sensitive unsent fictional report explanation that must be cleared.";
    await dialog.getByRole("textbox", { name: "Additional information", exact: true }).fill(information);
    const membership = await f.moderationMember(targetRoom.id, "student");
    await f.repository.changeMembership(f.members.admin.actor, { roomId: targetRoom.id, userId: f.members.student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: "removed" });
    await page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    assert.equal(await dialog.count(), 0); assert(!(await page.locator("body").textContent())?.includes(information)); assert(!(await page.locator("body").textContent())?.includes(target.body));
    const response = await f.request(signed.student.context, "POST", `/api/chat-rooms/${targetRoom.id}/messages/${target.id}/reports`, { category: "other", information, clientReportId: randomUUID() }, token); assert.equal(response.status(), 404);
    assert.equal(Number((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message_report WHERE "messageId"=$1', [target.id])).rows[0].count), 0);
  });

  await scenario("K2 moderator logout clears protected evidence and a fresh sign-in requires explicit reinspection", async () => {
    const page = signed.moderator.page;
    await navigateCase(page, ordinaryCase.id, room.id); await inspectUI(page);
    assert((await page.locator("body").textContent())?.includes(messages.ordinary.body));
    await page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await untilTutor(async () => !(await page.locator("body").textContent())?.includes(messages.ordinary.body), "Moderator sign-out retained protected evidence.");
    await f.authenticate(page, "emptyTutor"); await f.refreshModerationIdentity(signed.moderator.context);
    await navigateCase(page, ordinaryCase.id, room.id);
    assert(!(await page.locator("body").textContent())?.includes(messages.ordinary.body));
    assert.equal(await page.getByRole("region", { name: "Protected message evidence", exact: true }).count(), 0);
    await inspectUI(page);
    assert((await page.locator("body").textContent())?.includes(messages.ordinary.body));
  });

  await scenario("K confirmed moderator demotion clears evidence and stale actions cannot succeed", async () => {
    await navigateCase(signed.moderator.page, ordinaryCase.id, room.id); await inspectUI(signed.moderator.page);
    const before = await f.detail(signed.moderator.context, ordinaryCase.id), membership = await f.moderationMember(room.id, "moderator");
    await f.repository.changeMembership(f.members.admin.actor, { roomId: room.id, userId: f.members.emptyTutor.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipRole: "member" });
    await untilTutor(async () => !(await signed.moderator.page.locator("body").textContent())?.includes(messages.ordinary.body), "Demotion left protected evidence visible.");
    const response = await f.request(signed.moderator.context, "POST", `/api/chat-rooms/moderation/cases/${ordinaryCase.id}/actions`, { action: "remove", revision: before.case.revision, reason: "A stale unauthorised fictional decision.", clientActionId: randomUUID() }); assert([403, 404].includes(response.status()));
  });

  await scenario("L administrator logout and same-context account switching clear prior protected evidence", async () => {
    const page = signed.admin.page; await navigateCase(page, protectedCase.id); await inspectUI(page);
    await page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await untilTutor(async () => !(await page.content()).includes(messages.protected.body), "Sign-out left previous protected evidence visible.");
    await f.authenticate(page, "student"); await f.refreshModerationIdentity(signed.admin.context);
    await f.navigate(page, `/admin/chat-rooms/reports/${protectedCase.id}`);
    assert(!(await page.content()).includes(messages.protected.body)); assert.equal(await page.getByRole("region", { name: "Protected reporter details", exact: true }).count(), 0);
  });

  await scenario("M ordinary messaging, private state, notification preferences and complete realtime cleanup remain independent", async () => {
    const targetRoom = f.moderationRooms.continuity, body = "A fresh fictional lesson continues after moderation workflows.";
    await f.openChat(signed.guardian.page, targetRoom.id); const sent = await f.sendModerationMessage(targetRoom.id, body, "owner");
    await untilTutor(async () => (await article(signed.guardian.page, sent.message.id).textContent())?.includes(body) === true, "Ordinary live messages stopped after moderation.");
    const preferences = await f.request(signed.guardian.context, "GET", "/api/chat-rooms/notifications/preferences"); assert.equal(preferences.status(), 200); assert.equal((await preferences.json()).preferences.enabled, true);
    assert.equal(await f.privateFingerprint(), privateBefore);
    assert.equal(browserErrors, 0); assert.equal(f.directoryPageErrors.length, 0); assert.equal(f.diagnostics.pageErrors, 0); assert.equal(wireFailures, 0); assert.equal(f.wire.cookieFree, true);
    await f.stopRealtime();
    const after = f.shutdownMeasurements.at(-1)!.after;
    assert.equal(after.sockets, 0); assert.equal(after.transports, 0); assert.equal(after.pool?.total, 0); assert.equal(after.pool?.idle, 0); assert.equal(after.pool?.waiting, 0);
    assert.equal(after.listener.connectionCount, 0); assert.equal(after.listener.retryTimerActive, false); assert.equal(after.listener.probeTimerActive, false); assert.equal(after.listener.state, "stopped");
    for (const key of ["rooms", "pending", "active", "graces", "subscriptions", "expiryEntries", "timerCount"] as const) assert.equal(after.occupancy[key], 0);
    for (const key of ["sources", "accountViews", "accounts", "rooms", "expiryEntries", "timerCount", "immediateCount", "pending", "active", "accountIndexes", "roomWorkIndexes"] as const) assert.equal(after.typing[key], 0);
    for (const key of ["sources", "subscriptions", "pending", "pendingSources", "active", "timerCount", "expiryEntries"] as const) assert.equal(after.roomAuthority[key], 0);
    assert.equal(after.dispatcher.pending, 0); assert.equal(after.dispatcher.active, 0); assert.equal(after.dispatcher.reconciling, false); assert.equal(after.dispatcher.accepting, false);
    assert.equal(after.unread.pending, 0); assert.equal(after.groupNotifications.pending, 0); assert.equal(after.groupNotifications.retained, 0); assert.equal(after.groupNotifications.authorities, 0);
    assert.equal(after.unread.timer, false); assert.equal(after.unread.active, false); assert.equal(after.unread.recovery, false); assert.equal(after.unread.stopped, true);
    for (const key of ["ownerIndex", "viewerIndex", "roomIndex", "securityAccounts", "securitySessions", "securityRooms", "securityMemberships"] as const) assert.equal(after.groupNotifications[key], 0);
    assert.equal(after.groupNotifications.timer, false); assert.equal(after.groupNotifications.dedupeTimer, false); assert.equal(after.groupNotifications.authorityTimer, false); assert.equal(after.groupNotifications.active, false);
    assert.equal(after.moderation.pending, 0); assert.equal(after.moderation.fenceEntries, 0); assert.equal(after.moderation.timer, false); assert.equal(after.moderation.active, false); assert.equal(after.moderation.stopped, true);
    assert.equal(after.moderation.deliveryJobs, 0); assert.equal(after.moderation.deliveryCells, 0);
    measurements.cleanup = after;
  });
  measurements.wireEvents = Object.fromEntries(wireEvents); measurements.browserErrors = browserErrors; measurements.wirePrivacyFailures = wireFailures;
  measurements.nativeVisibility = f.nativeVisibilityDiagnostics(); assert(f.nativeVisibilityDiagnostics().focusCommandsRewritten > 0);
  const output = resolve(process.env.CHAT_MODERATION_BROWSER_OUTPUT ?? "dist/chat-moderation-browser/result.json"), local = relative(resolve("dist"), output);
  assert(local && !local.startsWith("..") && !isAbsolute(local)); await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(measurements, null, 2) + "\n", { flag: "wx" });
});
