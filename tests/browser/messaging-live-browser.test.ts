import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { type BrowserContext, type Page, type Request as BrowserRequest, type Route } from "playwright-core";
import { type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { holdMessagingAuthority } from "./messaging-authority-gate.js";
import { observeRecoveryRequests, prepareWorkspaceSnapshot, recoveryReady } from "./messaging-recovery-observer.js";

import { until, fixture, displayHistory, messagesLink, openAccountMenu, badge, count, historyList, historyRegion, conversationRow, workspace, choose, orderedHistory, draftSelection, visibleAnchor, bottom, frames, bounded, holdResponses, absentConversation, enterDraft, retainDraftState, draftAccessResponse, authoritativeDraftAccess, authorizedDraft, draftAbsent, observeDraftResponses } from "./messaging-browser-fixture.js";

const root = resolve(__dirname, "../..");
const screenshots = resolve(root, "dist/messaging-live-browser/screenshots");
const navbarGeometry = new Map<number, { x: number; y: number; width: number; height: number }[]>();

async function captureNavbar(page: Page, state: string, expected: string) {
  const viewport = page.viewportSize() ?? { width: 1440, height: 1000 };
  const priorFocus = await page.evaluateHandle(() => document.activeElement);
  try {
    for (const width of [360, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 768 ? 844 : 1000 }); await badge(page, expected);
      const opened = await openAccountMenu(page);
      try {
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        const menu = page.getByRole("menu"), mobile = await menu.isVisible();
        const bounds = [];
        for (const name of [/^Messages/, /^Lessons$/, /^Sign Out$/]) {
          const element = mobile ? menu.getByRole("menuitem", { name }) : page.locator("header").getByRole(name.source.includes("Sign Out") ? "button" : "link", { name });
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
        const path = resolve(screenshots, `navbar-${state}-${width}.png`);
        if (mobile) {
          const box = await menu.boundingBox(); assert(box);
          await page.screenshot({ path, clip: { x: 0, y: 0, width, height: Math.ceil(box.y + box.height + 8) } });
        } else await page.locator("header").first().screenshot({ path });
      } finally { if (opened && await page.getByRole("menu").isVisible()) await page.keyboard.press("Escape"); }
    }
  } finally {
    await page.setViewportSize(viewport);
    await priorFocus.evaluate(node => { if (node instanceof HTMLElement && node.isConnected) node.focus({ preventScroll: true }); });
    await priorFocus.dispose();
  }
}

function observePermissionScheduling(environment: Awaited<ReturnType<typeof fixture>>, page: Page, conversationId: string, userId: string) {
  const active = new Map<BrowserRequest, "draft" | "summary">();
  let notificationAt: number | null = null; let summaryAt: number | null = null; let denialAt: number | null = null;
  let maximumTracked = 0; let maximumDraft = 0; let maximumSummary = 0;
  const deniedEndpoints: Record<string, number> = {};
  const sockets = [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === userId);
  const event = (name: string, ...args: unknown[]) => {
    const payload = args[0];
    if (name === "conversation:changed" && payload && typeof payload === "object" && "conversationId" in payload && (payload.conversationId === null || payload.conversationId === conversationId)) notificationAt ??= performance.now();
  };
  for (const socket of sockets) socket.onAnyOutgoing(event);
  const request = (item: BrowserRequest) => {
    const path = new URL(item.url()).pathname;
    const kind = path === "/api/messaging/draft-access" ? "draft" : path === `/api/messaging/conversations/${conversationId}/summary` ? "summary" : null;
    if (!kind) return;
    if (kind === "summary" && notificationAt !== null) summaryAt ??= performance.now();
    active.set(item, kind); maximumTracked = Math.max(maximumTracked, active.size);
    maximumDraft = Math.max(maximumDraft, [...active.values()].filter((value) => value === "draft").length);
    maximumSummary = Math.max(maximumSummary, [...active.values()].filter((value) => value === "summary").length);
  };
  const finished = (item: BrowserRequest) => { active.delete(item); };
  const response = (item: import("playwright-core").Response) => {
    active.delete(item.request()); const path = new URL(item.url()).pathname;
    if (path.startsWith(`/api/messaging/conversations/${conversationId}`) && [403, 404].includes(item.status())) { const category = path.split("/").at(-1) === conversationId ? "detail" : path.split("/").at(-1)!; deniedEndpoints[category] = (deniedEndpoints[category] ?? 0) + 1; }
    if (path === `/api/messaging/conversations/${conversationId}/summary` && item.status() === 404) denialAt ??= performance.now();
  };
  page.on("request", request); page.on("requestfinished", finished); page.on("requestfailed", finished); page.on("response", response);
  return {
    notification: () => notificationAt, summary: () => summaryAt, denial: () => denialAt,
    measurements: () => ({ maximumTracked, maximumDraft, maximumSummary, deniedEndpoints }),
    dispose() { for (const socket of sockets) socket.offAnyOutgoing(event); page.off("request", request); page.off("requestfinished", finished); page.off("requestfailed", finished); page.off("response", response); },
  };
}

async function schedulingParticipants(t: TestContext) {
  const environment = await fixture(t); let recovery!: ReturnType<typeof observeRecoveryRequests>;
  const student = await environment.signIn("student", async (page) => { recovery = observeRecoveryRequests(page); }); const tutor = await environment.signIn("tutor");
  t.after(() => recovery.dispose());
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The independent scheduling sessions did not connect.");
  await workspace(student.page); const baseline = await prepareWorkspaceSnapshot({ ...student, recovery });
  console.log("Sanitized controlled scheduling baseline:", { ...baseline, retainedDrafts: 0, faultRoutesInstalled: 0 });
  return { environment, student, tutor, recovery };
}
async function settleDisplayedRead(environment: Awaited<ReturnType<typeof fixture>>, page: Page, conversationId: string) {
  await until(async () => (await environment.pool.query<{ complete: boolean }>(`SELECT cp."lastReadSequence">=COALESCE((SELECT max(m.sequence) FROM message m WHERE m."conversationId"=cp."conversationId"),0) AS complete
    FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1 AND i."userId"=$2`, [conversationId, environment.members.student.userId])).rows[0]?.complete === true, "Initial displayed history did not finish its actual read acknowledgement before the revocation fixture.");
  await frames(page);
}
async function notifyAccess(environment: Awaited<ReturnType<typeof fixture>>, userId = environment.members.student.userId) {
  const client = await environment.pool.connect();
  try { await client.query("BEGIN"); await publishRealtimeEvent(client, { type: "user.access_changed", userId }); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function temporaryDraftFailures(page: Page, options: { status: 429 | 503; failures: number; retryAfter?: number; holdSuccess?: boolean }) {
  const starts: number[] = []; let failures = 0; let successes = 0; let held = false; let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; }); const pattern = "**/api/messaging/draft-access";
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    starts.push(performance.now());
    if (starts.length <= options.failures) {
      await route.fulfill({ status: options.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(options.status === 429 ? { "Retry-After": String(options.retryAfter ?? 15) } : {}) }, body: JSON.stringify({ error: { code: options.status === 429 ? "RATE_LIMITED" : "UNAVAILABLE", message: "Messaging is temporarily unavailable." } }) }); failures++; return;
    }
    const actual = await route.fetch({ timeout: 10_000 }); assert.equal(actual.status(), 200); draftAccessResponse(await bounded(actual.json(), "The authoritative draft recovery response did not complete."));
    if (options.holdSuccess) { held = true; await gate; }
    await route.fulfill({ response: actual }).catch(() => undefined); successes++;
  };
  await page.route(pattern, handler);
  return { starts, failed: () => failures, recovered: () => successes, release, waitHeld: () => until(() => held, "The actual authorized draft response was not held."), async dispose() { release(); await bounded(page.unroute(pattern, handler), "Draft failure interception did not clean up."); } };
}

test("Draft rate limiting does not delay selected conversation access revocation", { timeout: 90_000 }, async (t) => {
  const { environment, student } = await schedulingParticipants(t);
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The scheduling-regression sessions did not connect.");
  const selected = environment.conversations.maths; const other = environment.conversations.history;
  const privateDraft = "A fictional selected draft must remain protected while its permission endpoint backs off.";
  const otherDraft = "An unrelated authorized retained draft allows the actual retry deadline to be observed.";
  await choose(student.page, other, "Exam practice and revision notes"); await enterDraft(student.page, otherDraft);
  await choose(student.page, selected, "GCSE Mathematics tuition"); await enterDraft(student.page, privateDraft);
  const sentinel = await historyList(student.page).locator("[data-message-content]").first().textContent(); assert(sentinel);
  const sentinelId = await historyList(student.page).locator("li[data-message-id]").first().getAttribute("data-message-id"); assert(sentinelId);
  const sentinelNode = student.page.locator(`li[data-message-id="${sentinelId}"] [data-message-content]`);
  assert(await sentinelNode.isVisible(), "The restricted-history sentinel was not displayed before the permission change.");
  await settleDisplayedRead(environment, student.page, selected);
  const requests: number[] = []; let limitedAt = 0; let recovered = false; let prompt = false; let removedAt: number | null = null;
  const pattern = "**/api/messaging/draft-access";
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(performance.now());
    if (requests.length === 1) {
      limitedAt = performance.now();
      await route.fulfill({ status: 429, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "15" }, body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "Messaging is temporarily unavailable." } }) });
      return;
    }
    const actual = await route.fetch({ timeout: 10_000 }); assert.equal(actual.status(), 200); draftAccessResponse(await bounded(actual.json(), "The actual retry response did not complete."));
    await route.fulfill({ response: actual }).catch(() => undefined); recovered = true;
  };
  await student.page.route(pattern, handler);
  const scheduling = observePermissionScheduling(environment, student.page, selected, environment.members.student.userId);
  const sentBefore = student.statistics.sendRequests;
  await withBrowserCleanup(async () => {
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [selected]);
    await until(() => limitedAt > 0 && scheduling.notification() !== null, "The real committed permission signal did not reach the browser's draft permission request.");
    await draftAbsent(student.page, [privateDraft]);
    try { await until(() => scheduling.summary() !== null, "Selected access validation waited for draft backoff.", 5_000); prompt = true; } catch { prompt = false; }
    const visibleAfterPromptWindow = await sentinelNode.isVisible();
    const historyRowsAfterPromptWindow = await student.page.locator(`li[data-message-id="${sentinelId}"]`).count();
    const historySampleAt = performance.now();
    await absentConversation(student.page, selected, "GCSE Mathematics tuition", sentinel, privateDraft); removedAt = performance.now();
    const notification = scheduling.notification(); const summary = scheduling.summary(); const denial = scheduling.denial(); const requestBounds = scheduling.measurements(); scheduling.dispose();
    const authoritative = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${selected}/summary`); assert.equal(authoritative.status(), 404);
    await student.page.getByText("This conversation is no longer available.", { exact: true }).waitFor();
    await until(() => requests.length >= 2 && recovered, "The retained authorized draft never reached its permitted retry.");
    assert(requests[1] >= limitedAt + 15_000, "Draft permission validation retried before Retry-After allowed it.");
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]); await conversationRow(student.page, selected).waitFor();
    await choose(student.page, selected, "GCSE Mathematics tuition"); await authorizedDraft(student.page, "");
    await choose(student.page, other, "Exam practice and revision notes"); await authorizedDraft(student.page, otherDraft);
    assert.equal(student.statistics.sendRequests, sentBefore);
    const measurements = { fictional: true, selectedSummaryBeforeDraftDeadline: prompt, notificationToSummaryMs: notification !== null && summary !== null ? Number((summary - notification).toFixed(3)) : null, denialToRemovalMs: denial !== null && removedAt !== null ? Number(Math.max(0, removedAt - denial).toFixed(3)) : null, notificationToRemovalMs: notification !== null ? Number((removedAt - notification).toFixed(3)) : null, earliestDraftRetryMs: Number((requests[1] - limitedAt).toFixed(3)), historySampleAfterNotificationMs: notification !== null ? Number((historySampleAt - notification).toFixed(3)) : null, restrictedHistoryVisibleAfterPromptWindow: visibleAfterPromptWindow, historyRowsAfterPromptWindow, concurrencyDefinition: "tracked request start to response headers or transport failure during notification-to-cleanup", ...requestBounds };
    await writeFile(resolve(root, "dist/messaging-live-browser/independent-permission-scheduling.json"), `${JSON.stringify(measurements, null, 2)}\n`);
    console.log("Sanitized permission-scheduling measurements:", measurements);
    assert(prompt, "The selected conversation summary was not issued within five seconds while only draft access was rate-limited for 15 seconds.");
    assert(notification !== null && summary !== null && summary - notification < 5_000, "Selected conversation access validation did not proceed independently.");
    assert(denial !== null && removedAt !== null && removedAt - denial < 2_000, "Confirmed denial did not promptly clear restricted content.");
    assert(requestBounds.maximumTracked <= 2 && requestBounds.maximumDraft <= 1 && requestBounds.maximumSummary <= 1, "Tracked response-header concurrency exceeded the independent-lane bounds.");
  }, [
    { name: "permission scheduling observers", run: () => scheduling.dispose() },
    { name: "rate-limit route", run: () => student.page.unroute(pattern, handler) },
    { name: "restricted conversation", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]) },
  ]);
});

test("a hanging draft response times out without delaying selected denial and its late success stays obsolete", { timeout: 90_000 }, async (t) => {
  const { environment, student } = await schedulingParticipants(t);
  const selected = environment.conversations.maths; const other = environment.conversations.history;
  const draftA = "Discard this fictional selected draft even when its old permission response hangs."; const draftB = "Keep this unrelated authorized draft through another request's timeout.";
  await choose(student.page, other, "Exam practice and revision notes"); await enterDraft(student.page, draftB);
  await choose(student.page, selected, "GCSE Mathematics tuition"); await enterDraft(student.page, draftA);
  await settleDisplayedRead(environment, student.page, selected);
  const sentinel = await historyList(student.page).locator("[data-message-content]").first().textContent(); assert(sentinel);
  let first: BrowserRequest | undefined; let startedAt = 0; let failedAt = 0;
  const requested = (request: BrowserRequest) => { if (!first && new URL(request.url()).pathname === "/api/messaging/draft-access") { first = request; startedAt = performance.now(); } };
  const failed = (request: BrowserRequest) => { if (request === first) failedAt = performance.now(); };
  student.page.on("request", requested); student.page.on("requestfailed", failed);
  const held = await observeDraftResponses(student.page, { holdFirst: true });
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await held.wait();
    const denied = student.page.waitForResponse((response) => new URL(response.url()).pathname === `/api/messaging/conversations/${selected}/summary` && response.status() === 404, { timeout: 5_000 });
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [selected]); assert.equal((await denied).status(), 404);
    await absentConversation(student.page, selected, "GCSE Mathematics tuition", sentinel, draftA);
    assert.equal(held.delivered(), 0, "Restricted history cleanup waited for the held draft response.");
    await until(() => failedAt > 0 && held.requested() >= 2 && held.delivered() > 0, "The unresponsive draft request did not time out and release its independent retry.");
    assert(failedAt - startedAt >= 11_000, "The hanging draft operation was not observed through the real HTTP timeout.");
    held.release(); await until(() => held.delivered() >= 2, "The obsolete actual draft response did not release."); await absentConversation(student.page, selected, "GCSE Mathematics tuition", sentinel, draftA);
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]); await conversationRow(student.page, selected).waitFor(); await choose(student.page, selected, "GCSE Mathematics tuition"); await authorizedDraft(student.page, "");
    await choose(student.page, other, "Exam practice and revision notes"); await authorizedDraft(student.page, draftB); assert.equal(student.statistics.sendRequests, 0);
  }, [
    { name: "hanging request observers", run: () => { student.page.off("request", requested); student.page.off("requestfailed", failed); } },
    { name: "held draft response", run: () => held.dispose() },
    { name: "restricted conversation", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]) },
  ]);
});

test("temporary draft503 and slow selected checks preserve authorized history and recover its draft caret", { timeout: 90_000 }, async (t) => {
  const { environment, student, tutor } = await schedulingParticipants(t); const selected = environment.conversations.history; const subject = "Exam practice and revision notes";
  await choose(student.page, selected, subject); const body = "Keep this fictional authorized draft through independent503 and selected verification recovery."; const keepDraft = await retainDraftState(student.page, body);
  await historyRegion(student.page).evaluate((node) => { node.scrollTop = node.scrollHeight * 0.4; }); await frames(student.page); const anchor = await visibleAnchor(student.page); assert(anchor);
  const oldBody = await historyList(student.page).locator("[data-message-content]").first().textContent(); assert(oldBody);
  const oldPreview = await conversationRow(student.page, selected).locator(".line-clamp-2").textContent(); assert(oldPreview);
  const slow = await holdResponses(student.page, `**/api/messaging/conversations/${selected}/summary`, 200);
  const failures = await temporaryDraftFailures(student.page, { status: 503, failures: 1, holdSuccess: true });
  const summaries = student.statistics.summaryRequests;
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await until(() => failures.failed() === 1 && student.statistics.summaryRequests > summaries, "Selected access validation did not run independently of the draft503 failure."); await slow.wait(); await draftAbsent(student.page, [body]);
    await student.page.getByRole("status").filter({ hasText: "Checking conversation access…" }).waitFor();
    assert.equal(await student.page.locator("[data-message-content]").count(), 0, "An unresolved own-access check retained private history anywhere in the DOM.");
    assert.equal(await student.page.getByRole("heading", { name: subject, exact: true, includeHidden: true }).count(), 0, "The protected selected header retained its subject in the DOM.");
    assert.equal(await student.page.locator(`button[data-conversation-id="${selected}"]`).getByText(subject, { exact: true }).count(), 0, "The protected inbox row retained a private subject or preview.");
    assert(await student.page.locator(`button[data-conversation-id="${selected}"] .line-clamp-2`).evaluateAll((nodes, preview) => nodes.every((node) => node.textContent !== preview), oldPreview), "The protected selected preview remained in the DOM.");
    assert.equal(new URL(student.page.url()).searchParams.get("conversation"), selected);
    await student.page.screenshot({ path: resolve(screenshots, "independent-selected-access-pending-desktop.png") });
    slow.release(); await historyList(student.page).getByText(oldBody, { exact: true }).waitFor({ state: "attached" }); await frames(student.page);
    const restoredAnchor = await visibleAnchor(student.page, anchor.id); assert(restoredAnchor && Math.abs(restoredAnchor.offset - anchor.offset) <= 2, "Temporary own-access protection moved the retained history reading anchor.");
    const incoming = "A real authorized reply arrives while draft validation is unavailable."; await environment.send(tutor.context, incoming, selected);
    await historyList(student.page).getByText(incoming, { exact: true }).waitFor({ state: "attached" }); await failures.waitHeld();
    assert(await student.page.getByRole("button", { name: "Send reply", exact: true }).isDisabled()); assert(await historyList(student.page).isVisible());
    failures.release(); await authorizedDraft(student.page, body); await keepDraft();
    assert.equal(student.statistics.sendRequests, 0); assert(failures.starts.length <= 3, "Temporary draft recovery created duplicate or unbounded requests."); await orderedHistory(student.page);
  }, [
    { name: "temporary draft failure route", run: () => failures.dispose() },
    { name: "held selected summary", run: () => slow.dispose() },
  ]);
});

test("incoming history previews and unread totals reconcile while the draft bucket respects its15second deadline", { timeout: 90_000 }, async (t) => {
  const { environment, student, tutor } = await schedulingParticipants(t); const selected = environment.conversations.maths;
  await choose(student.page, selected, "GCSE Mathematics tuition"); const body = "Preserve this fictional local draft during an independent rate-limited permission check."; await enterDraft(student.page, body);
  const failures = await temporaryDraftFailures(student.page, { status: 429, failures: 1, retryAfter: 15 });
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await until(() => failures.failed() === 1, "The independent draft rate limit was not observed.");
    const incoming = "An ordinary incoming reply must not wait for a draft rate-limit deadline."; const sent = await environment.send(tutor.context, incoming, selected);
    await historyList(student.page).getByText(incoming, { exact: true }).waitFor({ state: "attached" }); await conversationRow(student.page, selected).getByText(incoming, { exact: true }).waitFor();
    assert.equal(failures.starts.length, 1); await draftAbsent(student.page, [body]); assert(await student.page.getByRole("button", { name: "Send reply", exact: true }).isDisabled());
    await displayHistory(student.page, incoming);
    await until(async () => (await environment.pool.query<{ sequence: string }>(`SELECT cp."lastReadSequence"::text AS sequence FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1 AND i."userId"=$2`, [selected, environment.members.student.userId])).rows[0].sequence === sent.sequence, "Visible history did not acknowledge its actual incoming sequence.");
    await badge(student.page, await count(student.context, environment.web.origin)); await orderedHistory(student.page);
    await until(() => failures.recovered() > 0, "The rate-limited authorized draft did not recover."); assert(failures.starts[1] - failures.starts[0] >= 15_000, "Unrelated reconciliation reset the draft retry deadline.");
    await authorizedDraft(student.page, body); assert.equal(student.statistics.sendRequests, 0);
  }, [{ name: "draft rate-limit route", run: () => failures.dispose() }]);
});

test("switching selected conversations fences a pending draft result and preserves unrelated authorized state", { timeout: 90_000 }, async (t) => {
  const { environment, student } = await schedulingParticipants(t); const selected = environment.conversations.maths; const other = environment.conversations.history;
  const draftA = "Discard this fictional A draft after loss while another conversation is selected."; const draftB = "Keep the independent B draft and its authorized conversation state.";
  await choose(student.page, other, "Exam practice and revision notes"); await enterDraft(student.page, draftB); await choose(student.page, selected, "GCSE Mathematics tuition"); await enterDraft(student.page, draftA);
  const held = await observeDraftResponses(student.page, { holdFirst: true });
  let otherAuthorities = 0;
  const otherAuthority = (response: import("playwright-core").Response) => { if (new URL(response.url()).pathname === `/api/messaging/conversations/${other}/summary` && response.status() === 200) otherAuthorities++; };
  student.page.on("response", otherAuthority);
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await held.wait(); await choose(student.page, other, "Exam practice and revision notes"); const selectedUrl = student.page.url();
    const beforeOtherAuthority = otherAuthorities;
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [selected]); await until(async () => await conversationRow(student.page, selected).count() === 0, "Independent inbox reconciliation did not remove the revoked unselected row.");
    assert.equal(student.page.url(), selectedUrl);
    await until(async () => otherAuthorities > beforeOtherAuthority && !await student.page.getByRole("status").filter({ hasText: "Checking conversation access" }).count() && await student.page.getByRole("heading", { name: "Exam practice and revision notes", exact: true }).isVisible(), "The unrelated selected conversation did not finish its own authoritative access check.");
    assert(await student.page.getByRole("heading", { name: "Exam practice and revision notes", exact: true }).isVisible());
    held.release(); await until(() => held.requested() >= 2 && held.delivered() >= 2, "The newer access invalidation lost its pending draft batch."); await authorizedDraft(student.page, draftB);
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]); await conversationRow(student.page, selected).waitFor();
    await choose(student.page, selected, "GCSE Mathematics tuition"); await authorizedDraft(student.page, ""); await choose(student.page, other, "Exam practice and revision notes"); await authorizedDraft(student.page, draftB);
    assert.equal(student.statistics.sendRequests, 0);
  }, [
    { name: "selected-change held response", run: () => held.dispose() },
    { name: "unrelated authoritative-summary listener", run: () => student.page.off("response", otherAuthority) },
    { name: "restricted conversation", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]) },
  ]);
});

test("independent devices clear selected restricted history when one draft endpoint is rate-limited", { timeout: 90_000 }, async (t) => {
  const { environment, student } = await schedulingParticipants(t); const peer = await environment.signIn("student"); const selected = environment.conversations.maths;
  const values = ["A fictional primary-device draft must be discarded.", "A separate fictional device draft must also be discarded."];
  for (const [index, entry] of [student, peer].entries()) { await choose(entry.page, selected, "GCSE Mathematics tuition"); await enterDraft(entry.page, values[index]); }
  await settleDisplayedRead(environment, student.page, selected); await frames(peer.page);
  const sentinel = await historyList(student.page).locator("[data-message-content]").first().textContent(); assert(sentinel);
  const failures = await temporaryDraftFailures(student.page, { status: 429, failures: 1, retryAfter: 15 });
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await until(() => failures.failed() === 1, "The primary device did not enter the independent draft backoff before revocation.");
    const denied = student.page.waitForResponse((response) => new URL(response.url()).pathname === `/api/messaging/conversations/${selected}/summary` && response.status() === 404, { timeout: 5_000 });
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [selected]); assert.equal((await denied).status(), 404);
    for (const [index, entry] of [student, peer].entries()) await absentConversation(entry.page, selected, "GCSE Mathematics tuition", sentinel, values[index]);
    assert.equal(failures.starts.length, 1, "The rate-limited device waited for a draft retry before clearing history.");
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]);
    for (const entry of [student, peer]) { await conversationRow(entry.page, selected).waitFor(); await choose(entry.page, selected, "GCSE Mathematics tuition"); await authorizedDraft(entry.page, ""); assert.equal(entry.statistics.sendRequests, 0); }
  }, [
    { name: "device draft failure route", run: () => failures.dispose() },
    { name: "independent device context", run: () => peer.context.close() },
    { name: "restricted conversation", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [selected]) },
  ]);
});

test("exhausted draft retries remain finite while messages reconcile and manual refresh recovers authorization", { timeout: 120_000 }, async (t) => {
  const { environment, student, tutor, recovery: replay } = await schedulingParticipants(t); const selected = environment.conversations.maths;
  await choose(student.page, selected, "GCSE Mathematics tuition"); await settleDisplayedRead(environment, student.page, selected);
  const readBaseline = await prepareWorkspaceSnapshot({ ...student, recovery: replay }, "");
  console.log("Sanitized consumed-read scheduling baseline:", { ...readBaseline, retainedDrafts: 0, faultRoutesInstalled: 0 });
  const body = "Keep this fictional authorized draft in memory after its finite retry budget is exhausted."; await enterDraft(student.page, body);
  let phase = "exhaustion";
  const attempts: { phase: string; syncPages: number; lastPageMore: boolean | null; afterMs: number }[] = []; const started = performance.now();
  const attempt = (request: BrowserRequest) => { if (new URL(request.url()).pathname === "/api/messaging/draft-access") attempts.push({ phase, syncPages: replay.pages.length, lastPageMore: replay.pages.at(-1)?.response.hasMore ?? null, afterMs: Number((performance.now() - started).toFixed(3)) }); };
  student.page.on("request", attempt);
  const failures = await temporaryDraftFailures(student.page, { status: 503, failures: 4, holdSuccess: true });
  await withBrowserCleanup(async () => {
    await notifyAccess(environment); await until(() => failures.failed() === 4, "The expected finite draft retry budget did not exhaust.");
    phase = "ordinary";
    const summaries = student.statistics.summaryRequests;
    for (let index = 0; index < 9; index++) {
      const incoming = `Ordinary authorized recovery checkpoint ${index + 1}.`; await environment.send(tutor.context, incoming, selected); await historyList(student.page).getByText(incoming, { exact: true }).waitFor({ state: "attached" });
      assert.equal(failures.starts.length, 4, "Exhausted draft retries continued without a recovery trigger.");
    }
    assert(student.statistics.summaryRequests > summaries, "Exhausted draft work blocked independent selected reconciliation."); await draftAbsent(student.page, [body]); assert(await student.page.getByRole("button", { name: "Send reply", exact: true }).isDisabled());
    await settleDisplayedRead(environment, student.page, selected);
    assert.equal(failures.starts.length, 4, "Settling actual visible read acknowledgements introduced an unsolicited draft retry.");
    phase = "manual"; await until(() => replay.active() === 0 && replay.parsing() === 0, "An earlier recovery request did not settle before the explicit finite-budget retry."); const beforeRecovery = replay.statistics.requests;
    await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click(); await failures.waitHeld(); failures.release(); await authorizedDraft(student.page, body);
    await recoveryReady({ recovery: replay }, { afterRequest: beforeRecovery }); await authorizedDraft(student.page, body);
    assert.equal(failures.starts.length, 6, "Manual recovery must perform its immediate access retry and one fresh post-boundary snapshot check, without an empty-tail retry."); assert.equal(student.statistics.sendRequests, 0); await orderedHistory(student.page);
  }, [
    { name: "exhausted draft aggregate evidence", run: async () => { const pages = replay.pages.map((page) => ({ request: page.requestNumber, full: page.response.requiresFullSync, more: page.response.hasMore, changes: page.response.changes.length })); console.log("Sanitized finite draft retry phases:", { attempts, pages }); await writeFile(resolve(root, "dist/messaging-live-browser/finite-draft-retries.json"), `${JSON.stringify({ attempts, pages, syncRequests: replay.statistics.requests, maximumSyncActive: replay.statistics.maximumActive }, null, 2)}\n`); } },
    { name: "exhausted draft failure route", run: () => failures.dispose() },
    { name: "exhausted draft request listener", run: () => student.page.off("request", attempt) },
  ]);
});

test("real live messaging across authenticated tabs, devices, notifications and recovery", { timeout: 600_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student");
  const recovery = observeRecoveryRequests(student.page); const browseStarted = performance.now(); let browsePhase = "live";
  const browseResponses: { phase: string; category: string; status: number; afterMs: number; retryAfter: string | null }[] = [];
  const browseResponse = (response: import("playwright-core").Response) => {
    const path = new URL(response.url()).pathname;
    if (response.request().method() !== "GET" || !/^\/api\/messaging\/conversations(?:\/|$)/.test(path)) return;
    const category = path === "/api/messaging/conversations" ? "list" : path.endsWith("/summary") ? "summary" : path.endsWith("/messages") ? "history" : "detail";
    browseResponses.push({ phase: browsePhase, category, status: response.status(), afterMs: Number((performance.now() - browseStarted).toFixed(3)), retryAfter: response.headers()["retry-after"] ?? null });
  };
  student.page.on("response", browseResponse);
  t.after(() => cleanupBrowserFixture([
    { name: "live browse aggregate evidence", run: async () => { const failures = browseResponses.filter((response) => response.status >= 400); console.log("Sanitized live browse failure categories:", failures); await writeFile(resolve(root, "dist/messaging-live-browser/browse-response-phases.json"), `${JSON.stringify({ responses: browseResponses, syncRequests: recovery.statistics.requests }, null, 2)}\n`); } },
    { name: "live browse response listener", run: () => student.page.off("response", browseResponse) },
    { name: "live recovery observer", run: () => recovery.dispose() },
  ]));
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
    await withBrowserCleanup(async () => {
    await environment.stopRealtime(); await environment.send(tutor.context, "A fictional reply committed during the realtime service outage."); expected = String(BigInt(expected) + BigInt(1));
    await environment.startRealtime();
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && environment.service().io.sockets.sockets.size === 4, "All independent browser tabs did not reconnect after service restart.");
    await allStudentBadges(); for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
    }, [{ name: "restarted live realtime service", run: () => environment.startRealtime() }]);
  });
  await t.test("listener-only recovery repairs missed counts while the same sockets remain established", async () => {
    const service = environment.service();
    await until(() => service.connections.getUserConnectionCount(environment.members.student.userId) === 3 && service.connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && service.io.sockets.sockets.size === 4, "The complete independent-session socket set was not established before listener interruption.");
    const socketIds = [...service.io.sockets.sockets.keys()].sort();
    await withBrowserCleanup(async () => {
      await service.notifications.listener.stop();
      assert.equal(service.notifications.listener.isListening(), false);
      const ready = await fetch(`${environment.realtime.origin}/ready`); assert.equal(ready.status, 503); await ready.arrayBuffer();
      await environment.send(tutor.context, "A fictional reply committed while only PostgreSQL LISTEN was unavailable."); expected = String(BigInt(expected) + BigInt(1));
      assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
    }, [{ name: "live notification listener", run: async () => { service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The PostgreSQL listener did not recover."); } }]);
    await allStudentBadges(); assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), socketIds);
  });
  await t.test("offline tabs reconcile after online recovery without a page reload", async () => {
    await withBrowserCleanup(async () => {
      await student.context.setOffline(true);
      await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1, "Offline tabs did not release their sockets.");
      await environment.send(tutor.context, "A fictional reply committed while the student's two tabs were offline."); expected = String(BigInt(expected) + BigInt(1));
      await badge(device.page, expected);
    }, [{ name: "student browser network", run: () => student.context.setOffline(false) }]);
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "Online recovery did not reauthenticate both tabs."); await allStudentBadges();
  });
  await t.test("messaging permission changes remove unauthorized totals without refreshing or signing out valid sessions", async () => {
    const before = expected;
    await withBrowserCleanup(async () => {
      await environment.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [environment.members.tutor.userId]);
      expected = await count(student.context, environment.web.origin);
      assert(BigInt(expected) < BigInt(before));
      await allStudentBadges();
      assert.equal(environment.service().connections.getUserConnectionCount(environment.members.student.userId), 3);
      for (const page of studentPages) assert.equal(page.url(), `${environment.web.origin}/dashboard`);
    }, [
      { name: "tutor messaging permission", run: () => environment.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [environment.members.tutor.userId]) },
      { name: "expected student badge count", run: () => { expected = before; } },
    ]);
    await allStudentBadges(); assert.equal(await count(student.context, environment.web.origin), expected);
  });
  await t.test("sign-out clears held old totals and a different account never inherits the student's count", async () => {
    let releaseCount!: () => void; let releaseSignOut!: () => void;
    const countGate = new Promise<void>((resolveGate) => { releaseCount = resolveGate; });
    const signOutGate = new Promise<void>((resolveGate) => { releaseSignOut = resolveGate; });
    let countHeld = false; let signOutHeld = false;
    let signedOut: (() => Promise<void>) | undefined;
    await device.page.route("**/api/messaging/unread-count", async (route) => { const response = await route.fetch(); countHeld = true; await countGate; await route.fulfill({ response }).catch(() => undefined); });
    await device.page.route("**/api/auth/sign-out", async (route) => { signOutHeld = true; await signOutGate; await route.continue().catch(() => undefined); });
    await withBrowserCleanup(async () => {
      await environment.send(tutor.context, "A final incoming reply before a fictional account switch."); expected = String(BigInt(expected) + BigInt(1));
      await until(() => countHeld, "The real unread response was not held.");
      signedOut = environment.observeSignOut(device.page);
      await device.page.getByRole("button", { name: "Sign Out", exact: true }).click(); await until(() => signOutHeld, "The sign-out request was not held.");
      await until(async () => await messagesLink(device.page).getAttribute("aria-label") === "Messages, unread count unavailable", "Sign-out did not immediately clear the private badge.");
      releaseCount(); await device.page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
      assert.equal(await messagesLink(device.page).getAttribute("aria-label"), "Messages, unread count unavailable");
      releaseSignOut(); await signedOut();
      await environment.authenticate(device.page, "unrelated"); await badge(device.page, "0");
    }, [
      { name: "account-switch response gates", run: () => { releaseCount(); releaseSignOut(); } },
      { name: "account-switch unread interception", run: () => device.page.unroute("**/api/messaging/unread-count") },
      { name: "account-switch sign-out interception", run: () => device.page.unroute("**/api/auth/sign-out") },
      { name: "account-switch sign-out completion", run: () => signedOut?.() },
      { name: "independent account-switch state", run: () => environment.restoreAccount(device.page, "unrelated") },
    ]);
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
  const multilineDraft = "A multiline draft stays here.\nThe selected working remains unchanged: x² + 2x + 1.";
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
    const traceStarted = performance.now(), trace: Record<string, unknown>[] = [], pages = [student.page, tutor.page, peer.page];
    let tracePhase = "student-send", traceDropped = 0, traceRequest = 0;
    let releaseControlledAuthority: (() => void) | undefined;
    let completeControlledAuthority: (() => Promise<void>) | undefined;
    const recordTrace = (value: Record<string, unknown>) => { if (trace.length === 128) { trace.shift(); traceDropped++; } trace.push({ phase: tracePhase, afterMs: Number((performance.now() - traceStarted).toFixed(3)), ...value }); };
    const requests = new WeakMap<BrowserRequest, { number: number; started: number; device: number; category: string }>();
    const requestListeners = pages.map((page, device) => {
      const request = (value: BrowserRequest) => {
        const path = new URL(value.url()).pathname, prefix = `/api/messaging/conversations/${liveId}`;
        if (![prefix, `${prefix}/summary`, `${prefix}/messages`, `${prefix}/read`].includes(path)) return;
        const category = path.endsWith("/summary") ? "summary" : path.endsWith("/messages") ? "history" : path.endsWith("/read") ? "read" : "detail";
        const state = { number: ++traceRequest, started: performance.now(), device, category }; requests.set(value, state);
        recordTrace({ event: "request", request: state.number, device, category, method: value.method() });
      };
      const response = (value: import("playwright-core").Response) => { const state = requests.get(value.request()); if (state) recordTrace({ event: "response", request: state.number, device, category: state.category, status: value.status(), elapsedMs: Number((performance.now() - state.started).toFixed(3)) }); };
      const failed = (value: BrowserRequest) => { const state = requests.get(value); if (state) recordTrace({ event: "failed", request: state.number, device, category: state.category, elapsedMs: Number((performance.now() - state.started).toFixed(3)) }); };
      page.on("request", request); page.on("response", response); page.on("requestfailed", failed);
      return () => { page.off("request", request); page.off("response", response); page.off("requestfailed", failed); };
    });
    const snapshot = async (page: Page, event: string, expectedCount: number) => {
      const observation = await page.evaluate(target => {
        const history = document.querySelector('[aria-label="Message history"]');
        const lists = [...document.querySelectorAll('ol[aria-label="Conversation messages"],ul[aria-label="Conversation messages"],[role="list"][aria-label="Conversation messages"]')];
        const exposedLists = lists.filter(list => list.getClientRects().length && getComputedStyle(list).visibility === "visible" && !list.closest('[aria-hidden="true"],[hidden],[inert]'));
        const editor = document.querySelector<HTMLTextAreaElement>('form[aria-label="Reply"] textarea');
        const selectedMatches = new URL(location.href).searchParams.get("conversation") === target;
        const checkingAccess = Boolean(history && [...history.querySelectorAll('[role="status"]')].some(node => node.textContent?.includes("Checking conversation access")));
        const historyConcealed = Boolean(history?.closest('[aria-hidden="true"],[hidden],[inert]'));
        const historyExposed = Boolean(history?.getClientRects().length && getComputedStyle(history).visibility === "visible" && !historyConcealed);
        const authenticatedNavbar = [...document.querySelectorAll("button")].some(node => node.textContent?.trim() === "Sign Out" && node.getClientRects().length && !node.closest('[aria-hidden="true"],[hidden],[inert]'));
        const authorityReady = selectedMatches && historyExposed && !checkingAccess && authenticatedNavbar && Boolean(editor && !editor.disabled && !editor.readOnly);
        // List existence and content never decide readiness. A ready empty or
        // missing list is captured as [] and must fail the one-shot assertions.
        const items = authorityReady ? exposedLists.flatMap(list => [...list.querySelectorAll<HTMLElement>('li[data-message-id][data-message-sequence]')].map(node => ({ id: node.dataset.messageId!, sequence: node.dataset.messageSequence! }))) : [];
        return { items, authorityReady, selectedMatches, historyPresent: Boolean(history), historyExposed, authenticatedNavbar, listPresent: lists.length > 0, exposedListCount: exposedLists.length, rowCount: exposedLists.reduce((count, list) => count + list.querySelectorAll('li[data-message-id][data-message-sequence]').length, 0), checkingAccess, historyConcealed, listVisible: exposedLists.length > 0, editorPresent: Boolean(editor), editorDisabled: editor?.disabled ?? null, editorReadOnly: editor?.readOnly ?? null, markupElements: authorityReady ? exposedLists.reduce((count, list) => count + list.querySelectorAll("b").length, 0) : 0 };
      }, liveId);
      const { items, ...state } = observation;
      recordTrace({ event, device: pages.indexOf(page), expectedCount, ...state });
      return { items, ...state };
    };
    const verifyOrdered = async (page: Page) => {
      const expected = await persisted(liveId);
      let authorized: Awaited<ReturnType<typeof snapshot>> | undefined;
      await until(async () => {
        const observation = await snapshot(page, "authority-observation", expected.length);
        if (releaseControlledAuthority) {
          const releaseAuthority = releaseControlledAuthority, completed = completeControlledAuthority;
          releaseControlledAuthority = undefined; completeControlledAuthority = undefined;
          releaseAuthority(); await completed?.();
          recordTrace({ event: "controlled-authority-response-completed", device: pages.indexOf(page) });
          return false;
        }
        if (observation.authorityReady) { authorized = observation; return true; }
        return false;
      }, "The selected history did not finish its actual current-authority presentation.");
      assert(authorized);
      const items = authorized.items;
      assert(items.length > 0);
      assert.equal(new Set(items.map(item => item.id)).size, items.length, "A live message was rendered more than once.");
      for (let index = 1; index < items.length; index++) assert(BigInt(items[index].sequence) > BigInt(items[index - 1].sequence), "History is not in authoritative sequence order.");
      assert.deepEqual(items, expected);
      assert.equal(authorized.markupElements, 0);
      recordTrace({ event: "strict-history-verified", device: pages.indexOf(page), expectedCount: expected.length, capturedCount: items.length });
    };
    let held = false; let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    await student.page.route(`**/api/messaging/conversations/${liveId}/messages`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch(); assert.equal(response.status(), 201); held = true; await gate; await route.fulfill({ response }).catch(() => undefined);
    });
    await withBrowserCleanup(async () => {
      await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(body);
      await student.page.getByRole("button", { name: "Send reply", exact: true }).click();
      await until(() => held, "The successful authenticated send acknowledgement was not held.");
      for (const page of [student.page, tutor.page, peer.page]) await historyList(page).getByText(body, { exact: true }).waitFor({ state: "attached" });
      release(); await until(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === "", "The acknowledged send did not clear its own composer.");
      tracePhase = "tutor-reply";
      const reply = "Yes — factorise x² − 9 = (x − 3)(x + 3). ✓";
      await tutor.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(reply);
      await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
      for (const page of [student.page, tutor.page, peer.page]) {
        await historyList(page).getByText(reply, { exact: true }).waitFor({ state: "attached" });
        if (page === student.page) {
          let authorityClaimed = false;
          const heldAuthority = await holdResponses(page, `**/api/messaging/conversations/${liveId}/summary`, 200, request => {
            if (authorityClaimed || request.method() !== "GET") return false;
            authorityClaimed = true; return true;
          });
          await withBrowserCleanup(async () => {
            tracePhase = "controlled-authority";
            await page.getByRole("button", { name: "Refresh conversation", exact: true }).click();
            await heldAuthority.wait();
            await page.getByRole("status").filter({ hasText: "Checking conversation access" }).waitFor();
            await snapshot(page, "controlled-checking", (await persisted(liveId)).length);
            releaseControlledAuthority = heldAuthority.release;
            completeControlledAuthority = heldAuthority.completed;
            await verifyOrdered(page);
            await heldAuthority.completed();
          }, [
            { name: "Unicode current-authority response release", run: () => { heldAuthority.release(); releaseControlledAuthority = undefined; completeControlledAuthority = undefined; } },
            { name: "Unicode current-authority response completion", run: () => heldAuthority.completed() },
            { name: "Unicode current-authority route cleanup", run: () => heldAuthority.dispose() },
          ]);
          tracePhase = "tutor-reply";
        } else await verifyOrdered(page);
      }
      tracePhase = "repeat-replies";
      const repeated = "Two legitimate messages may contain exactly the same text.";
      const first = await trustedSend(liveId, repeated); const second = await trustedSend(liveId, repeated); assert.notEqual(first.id, second.id);
      for (const page of [student.page, tutor.page, peer.page]) { await until(async () => await historyList(page).getByText(repeated, { exact: true }).count() === 2, "Body-text deduplication removed a legitimate distinct message."); await verifyOrdered(page); }
    }, [
      { name: "outgoing acknowledgement gate", run: () => release() },
      { name: "Unicode authority gate", run: () => releaseControlledAuthority?.() },
      { name: "outgoing acknowledgement route", run: () => student.page.unroute(`**/api/messaging/conversations/${liveId}/messages`) },
      { name: "Unicode history passive observers", run: () => { for (const dispose of requestListeners) dispose(); } },
      { name: "Unicode history passive evidence", run: async () => { const evidence = { fictional: true, dropped: traceDropped, entries: trace }; console.log("Sanitized Unicode history trace:", JSON.stringify(evidence)); await writeFile(resolve(root, "dist/messaging-live-browser/private-unicode-history-trace.json"), `${JSON.stringify(evidence, null, 2)}\n`); } },
    ]);
  });

  await t.test("live incoming replies preserve a multiline draft, focus, caret and selected URL", async () => {
    await bottom(student.page);
    const keepDraft = await draftSelection(student.page, multilineDraft);
    const previousUrl = student.page.url();
    const body = "The next live explanation arrives while the student is writing a draft.";
    await environment.send(tutor.context, body, liveId); await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
    await keepDraft(); assert.equal(student.page.url(), previousUrl);
    await until(async () => await historyRegion(student.page).getAttribute("data-following-latest") === "true", "A reader already at the bottom did not follow the new reply.");
  });

  await t.test("live previews and ordering use authoritative summaries while preserving the active search", async () => {
    await authorizedDraft(student.page, multilineDraft);
    const previousUrl = student.page.url(), draft = multilineDraft;
    otherId = await environment.create(student.context, "Physics live practice", "A separate physics enquiry for checking inbox order.");
    await conversationRow(student.page, otherId).waitFor();
    const body = "This algebra preview becomes the latest conversation without changing selection.";
    await environment.send(tutor.context, body, liveId);
    await conversationRow(student.page, liveId).getByText(body, { exact: true }).waitFor();
    await until(async () => await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").first().getAttribute("data-conversation-id") === liveId, "The updated conversation did not move to its authoritative latest position.");
    // Preview ordering and draft authority complete independently.
    assert.equal(student.page.url(), previousUrl); await authorizedDraft(student.page, draft);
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
    await withBrowserCleanup(async () => {
      await trustedSend(liveId, body);
      await until(async () => await student.page.locator('[aria-label="Conversation messages"]').getByText(body, { exact: true }).count() === 1, "The modal-hidden live message was not reconciled.");
      assert(await student.page.locator('[aria-label="Message history"]').evaluate((node) => !!node.closest('[aria-hidden="true"], [inert]')));
      await student.page.waitForTimeout(650); assert.equal(await cursor(liveId), before, "A modal-hidden conversation marked its incoming message read.");
    }, [
      { name: "live message dialog", run: () => student.page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click() },
    ]);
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
    await withBrowserCleanup(async () => {
      const body = "Read this latest checkpoint on another independent device."; await trustedSend(liveId, body);
      await conversationRow(peer.page, liveId).waitFor(); await choose(peer.page, liveId, liveSubject); await displayHistory(peer.page, body);
      await until(() => held, "The secondary device's read request was not held before committing.");
      const keepDraft = await draftSelection(peer.page, "Keep the Unread selected conversation and this unsent draft."); const selectedUrl = peer.page.url();
      await choose(student.page, liveId, liveSubject); await displayHistory(student.page, body);
      await until(async () => await repository.getConversationUnreadCount(studentActor, liveId) === "0", "The other device did not persist its read.");
      await until(async () => await conversationRow(peer.page, liveId).count() === 0, "The secondary Unread row did not disappear after a read-position event.");
      assert.equal(peer.page.url(), selectedUrl); await keepDraft(); assert.equal(await historyList(peer.page).getByText(body, { exact: true }).count(), 1);
      await badge(peer.page, await count(peer.context, environment.web.origin));
    }, [
      { name: "independent read acknowledgement gate", run: () => release() },
      { name: "independent read acknowledgement route", run: () => peer.page.unroute(`**/api/messaging/conversations/${liveId}/read`) },
    ]);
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
    let originalEditor: import("playwright-core").ElementHandle<HTMLElement | SVGElement> | null = null;
    await withBrowserCleanup(async () => {
    let stage = "selecting";
    try {
    await choose(student.page, liveId, liveSubject); await choose(peer.page, liveId, liveSubject);
    await prepareWorkspaceSnapshot({ ...student, recovery });
    const reconnectDraft = "Reconnect must keep this working draft and caret selection.";
    const keepDraft = await draftSelection(student.page, reconnectDraft);
    originalEditor = await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).elementHandle(); assert(originalEditor);
    const beforeReconnect = recovery.statistics.requests;
    stage = "transport-stopped";
    await environment.stopRealtime();
    const first = "An open-thread reply committed while realtime is restarting."; const last = "A second missed reply recovered by authoritative incremental HTTP.";
    await environment.send(tutor.context, first, liveId); await environment.send(tutor.context, last, liveId);
    await environment.startRealtime();
    stage = "transport-rejoining";
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.unrelated.userId) === 1 && environment.service().io.sockets.sockets.size === 5, "All five open-thread sessions did not reconnect before the continuity snapshot.");
    for (const page of [student.page, peer.page]) { await historyList(page).getByText(last, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); }
    stage = "transport-caret";
    await recoveryReady({ recovery }, { afterRequest: beforeReconnect });
    await authorizedDraft(student.page, reconnectDraft);
    assert(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).evaluate((node, original) => node === original, originalEditor), "Recovery replaced the captured reply editor.");
    await keepDraft();
    const service = environment.service(); const sockets = [...service.io.sockets.sockets.keys()].sort();
    stage = "listener-stopped";
    const listenerMissed = "An open-thread reply recovered after LISTEN alone reconnects.";
    const beforeListener = recovery.statistics.requests;
    await withBrowserCleanup(async () => {
      await service.notifications.listener.stop();
      await trustedSend(liveId, listenerMissed); assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), sockets, "An established socket changed while only the listener was stopped.");
    }, [{ name: "open-thread notification listener", run: async () => { service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The open-thread listener did not recover."); } }]);
    for (const page of [student.page, peer.page]) { await historyList(page).getByText(listenerMissed, { exact: true }).waitFor({ state: "attached" }); await orderedHistory(page, await persisted(liveId)); }
    stage = "listener-caret";
    assert.deepEqual([...service.io.sockets.sockets.keys()].sort(), sockets);
    await recoveryReady({ recovery }, { afterRequest: beforeListener });
    await authorizedDraft(student.page, reconnectDraft); await keepDraft();
    } catch (error) {
      const editor = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
      const selection = await editor.evaluate((node) => ({ focused: node === document.activeElement, start: (node as HTMLTextAreaElement).selectionStart, end: (node as HTMLTextAreaElement).selectionEnd, readOnly: (node as HTMLTextAreaElement).readOnly, empty: (node as HTMLTextAreaElement).value.length === 0 })).catch(() => null);
      console.log("Private-free reconnect diagnostics:", JSON.stringify({ stage, selection, studentSockets: environment.service().connections.getUserConnectionCount(environment.members.student.userId), socketCount: environment.service().io.sockets.sockets.size, draftRequests: student.statistics.draftRequests, draftActive: student.statistics.draftActive, statuses: student.statistics.statuses }));
      throw error;
    }
    }, [{ name: "open-thread realtime service", run: () => environment.startRealtime() }, { name: "original reconnect editor handle", run: () => originalEditor?.dispose() }]);
  });

  await t.test("supervised live replies reach the verified guardian and minor then disappear on guardian revocation", async () => {
    const minor = await environment.signIn("minor");
    await withBrowserCleanup(async () => {
    const guardian = await environment.signIn("guardian");
    await withBrowserCleanup(async () => {
    statistics.push(minor.statistics, guardian.statistics);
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
    }, [{ name: "supervised live guardian context", run: () => guardian.context.close() }]);
    }, [{ name: "supervised live minor context", run: () => minor.context.close() }]);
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

  const scenario = async (name: string) => {
    const subject = `Corrective ${name}`; const body = `Fictional initial content for ${name}.`;
    const result = await repository.createConversation(studentActor, { tutorUserId: environment.members.tutor.userId, subject, initialMessage: body, clientMessageId: randomUUID() });
    await repository.advanceReadPosition(studentActor, { conversationId: result.conversation.id, sequence: "1" });
    return { id: result.conversation.id, subject, body };
  };
  const inboxReady = async (page: Page) => {
    await page.setViewportSize({ width: 1440, height: 1000 }); await workspace(page);
    const search = page.getByRole("searchbox", { name: "Search messages", exact: true });
    await search.fill(""); await page.getByRole("button", { name: "All", exact: true }).click();
  };
  const emptySearch = (request: BrowserRequest) => request.method() === "GET" && !(request.headers()["x-messaging-search"] ?? "");
  const changeFilter = async (page: Page, filter: "search" | "folder", value: string) => {
    const received = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === "GET" && url.pathname === "/api/messaging/conversations" && (filter === "folder" ? url.searchParams.get("folder") === "unread" : response.request().headers()["x-messaging-search"] === encodeURIComponent(value));
    });
    if (filter === "search") await page.getByRole("searchbox", { name: "Search messages", exact: true }).fill(value);
    else await page.getByRole("button", { name: "Unread", exact: true }).click();
    assert.equal((await received).status(), 200);
  };

  for (const filter of ["search", "folder"] as const) await t.test(`a delayed selected summary survives an unrelated inbox ${filter} change`, async () => {
    await inboxReady(student.page); const current = await scenario(`incoming during ${filter}`); await choose(student.page, current.id, current.subject);
    const draft = `Keep this ${filter} draft, its caret and keyboard focus while a selected refresh is pending.`;
    const keepDraft = await draftSelection(student.page, draft);
    const composer = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
    const editorId = await composer.getAttribute("id"); assert(editorId);
    const held = await holdResponses(student.page, `**/api/messaging/conversations/${current.id}/summary`, 200, emptySearch);
    await withBrowserCleanup(async () => {
      const body = `An incoming reply survives the pending ${filter} transition without manual refresh.`;
      await trustedSend(current.id, body); await held.wait();
      await changeFilter(student.page, filter, "unrelated search value");
      assert.equal(await composer.getAttribute("id"), editorId); await composer.focus(); const selectedUrl = student.page.url();
      held.release(); await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
      await keepDraft(); assert.equal(student.page.url(), selectedUrl); assert.equal(new URL(selectedUrl).searchParams.get("conversation"), current.id);
      if (filter === "search") { assert.equal(await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).inputValue(), "unrelated search value"); assert.equal(await conversationRow(student.page, current.id).count(), 0); }
      else assert.equal(await student.page.getByRole("button", { name: "Unread", exact: true }).getAttribute("aria-pressed"), "true");
      await orderedHistory(student.page, await persisted(current.id));
    }, [
      { name: "selected incoming summary route", run: () => held.dispose() },
      { name: "selected incoming inbox state", run: () => inboxReady(student.page) },
    ]);
  });

  for (const filter of ["search", "folder"] as const) await t.test(`confirmed access loss during an inbox ${filter} change fences a delayed successful old response`, async () => {
    await inboxReady(student.page); const current = await scenario(`private ${filter} race`); await choose(student.page, current.id, current.subject);
    await historyList(student.page).getByText(current.body, { exact: true }).waitFor({ state: "attached" });
    const draft = `Private ${filter} draft that must never return after confirmed access loss.`;
    await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(draft);
    const { old, denied } = await holdMessagingAuthority(student.page, `**/api/messaging/conversations/${current.id}/summary`);
    let stage = "before-refresh"; let draftDenied = false; const started = performance.now(); const authorityOrder: { kind: string; status: number; afterMs: number }[] = [];
    const observed = (kind: string, status: number, at = performance.now()) => { if (authorityOrder.length < 40) authorityOrder.push({ kind, status, afterMs: Number((at - started).toFixed(3)) }); };
    const authorityResponse = (response: import("playwright-core").Response) => {
      const path = new URL(response.url()).pathname; const at = performance.now();
      if (path === "/api/messaging/draft-access" && response.status() === 200) {
        void bounded(response.json(), "The private permission diagnostic did not finish.").then((value: unknown) => { if (draftAccessResponse(value).items.some((item) => item.conversationId === current.id && !item.canRead)) { draftDenied = true; observed("draft-denied", 200, at); } }).catch(() => { observed("draft-diagnostic-unavailable", 0, at); });
      } else if (path.startsWith(`/api/messaging/conversations/${current.id}`)) observed(path === `/api/messaging/conversations/${current.id}` ? "detail" : path.split("/").at(-1)!, response.status(), at);
    };
    student.page.on("response", authorityResponse);
    const competing = await observeDraftResponses(student.page, { holdDeniedConversationId: current.id, onResult: (result) => { if (result.items.some((item) => item.conversationId === current.id && !item.canRead)) observed("competing-draft-denial-held", 200); } });
    await withBrowserCleanup(async () => {
    try {
      await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click(); await old.wait(); stage = "old-summary-held"; observed(stage, 200);
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [current.id]); stage = "restriction-committed"; observed(stage, 0); await denied.wait(); stage = "denied-summary-held"; observed(stage, 404);
      await changeFilter(student.page, filter, "private race search");
      denied.release(); await absentConversation(student.page, current.id, current.subject, current.body, draft);
      await student.page.getByRole("status").filter({ hasText: /conversation.*no longer available/i }).waitFor();
      old.release(); await old.completed(); await absentConversation(student.page, current.id, current.subject, current.body, draft);
      const deliveredBefore = competing.delivered(); const hadHeldDenial = competing.isHeld(); competing.release();
      if (hadHeldDenial) await until(() => competing.delivered() > deliveredBefore, "The actual competing draft denial did not release after the selected-summary stale-success checks.");
      await absentConversation(student.page, current.id, current.subject, current.body, draft);
      if (filter === "search") await student.page.screenshot({ path: resolve(screenshots, "corrective-access-denied-desktop.png") });
      const summary = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${current.id}/summary`); assert.equal(summary.status(), 404);
      const messages = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${current.id}/messages`); assert.equal(messages.status(), 404);
      const rejected = await student.context.request.post(`${environment.web.origin}/api/messaging/conversations/${current.id}/messages`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { body: "This restricted attempt must not persist.", clientMessageId: randomUUID() } }); assert([403, 404].includes(rejected.status()));
      assert.equal((await persisted(current.id)).length, 1);
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]); await inboxReady(student.page); await choose(student.page, current.id, current.subject);
      await authorizedDraft(student.page, "");
      assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), "", "Restored read access revived a draft erased by complete access loss.");
    } catch (error) {
      console.log("Sanitized selected-denial ordering:", { filter, stage, draftDenied, selectedStillCurrent: new URL(student.page.url()).searchParams.get("conversation") === current.id, privateHistoryInDom: await student.page.locator("[data-message-content]").evaluateAll((nodes, body) => nodes.some((node) => node.textContent === body), current.body), unavailableNotice: await student.page.getByText("This conversation is no longer available.", { exact: true }).count() > 0, authorityOrder });
      throw error;
    }
    }, [
      { name: "selected-denial ordering observer", run: () => student.page.off("response", authorityResponse) },
      { name: "competing selected-denial draft route", run: () => competing.dispose() },
      { name: "obsolete selected detail route", run: () => old.dispose() },
      { name: "current selected-denial summary route", run: () => denied.dispose() },
      { name: "selected-denial conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]) },
      { name: "selected-denial inbox state", run: () => inboxReady(student.page) },
    ]);
  });

  await t.test("a transient selected-summary failure retries without revoking readable history or its draft", async () => {
    await inboxReady(student.page); const current = await scenario("temporary selected network failure"); await choose(student.page, current.id, current.subject);
    await prepareWorkspaceSnapshot({ ...student, recovery }, "");
    const workingDraft = "Preserve this authorized working draft across a temporary request failure."; const keepDraft = await draftSelection(student.page, workingDraft);
    const pattern = `**/api/messaging/conversations/${current.id}/summary`; let interrupted = false;
    let verified = false; const authoritative = (response: import("playwright-core").Response) => { if (new URL(response.url()).pathname === `/api/messaging/conversations/${current.id}/summary` && response.status() === 200) verified = true; }; student.page.on("response", authoritative);
    await student.page.route(pattern, async (route) => { if (!interrupted) { interrupted = true; await route.abort("connectionreset"); } else await route.continue(); });
    await withBrowserCleanup(async () => {
      const body = "The selected conversation recovers after one interrupted summary request."; await trustedSend(current.id, body);
      await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" }); assert(interrupted);
      await until(() => verified, "The temporary summary failure did not finish a real successful authoritative retry.");
      await recoveryReady({ recovery }); await authorizedDraft(student.page, workingDraft);
      await keepDraft(); assert.equal(new URL(student.page.url()).searchParams.get("conversation"), current.id); await orderedHistory(student.page, await persisted(current.id));
    }, [
      { name: "temporary selected summary route", run: () => student.page.unroute(pattern) },
      { name: "temporary selected summary authority listener", run: () => student.page.off("response", authoritative) },
    ]);
  });

  await t.test("direct block and unblock update both independent devices while preserving readable history and unsent drafts", async () => {
    await inboxReady(student.page); await inboxReady(peer.page); await inboxReady(tutor.page);
    const current = await scenario("direct block devices");
    for (const page of [student.page, peer.page, tutor.page]) await choose(page, current.id, current.subject);
    const drafts = ["Student primary draft remains unsent while reply permissions change.", "Independent student device draft remains private and unsent."];
    await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(drafts[0]); await peer.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(drafts[1]);
    await withBrowserCleanup(async () => {
      await repository.blockUser(tutorActor, environment.members.student.userId);
      for (const page of [student.page, peer.page, tutor.page]) {
        await until(async () => await page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "Direct block did not remove an enabled reply editor automatically.");
        assert.equal(await historyList(page).getByText(current.body, { exact: true }).count(), 1); assert.equal(new URL(page.url()).searchParams.get("conversation"), current.id);
        await page.getByRole("status").filter({ hasText: /(?:no longer reply|replies are not available)/i }).waitFor();
      }
      await peer.context.setOffline(true); await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 2, "The independent permission-test device did not disconnect.");
      await repository.unblockUser(tutorActor, environment.members.student.userId);
      for (const page of [student.page, tutor.page]) await page.getByRole("textbox", { name: "Write a reply", exact: true }).waitFor();
      await authorizedDraft(tutor.page, "");
      await peer.context.setOffline(false); await peer.page.getByRole("textbox", { name: "Write a reply", exact: true }).waitFor();
      await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 3, "The independent device did not reconnect with current reply permissions.");
      await authorizedDraft(student.page, drafts[0]); await authorizedDraft(peer.page, drafts[1]);
      assert.equal(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), drafts[0]); assert.equal(await peer.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), drafts[1]);
      await frames(student.page); assert.equal((await persisted(current.id)).length, 1, "Restoring reply permission automatically submitted a draft.");
    }, [
      { name: "independent permission-test network", run: () => peer.context.setOffline(false) },
      { name: "direct reply permission", run: () => repository.unblockUser(tutorActor, environment.members.student.userId) },
      { name: "independent permission-test workspace", run: async () => { await peer.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await peer.page.waitForURL(`${environment.web.origin}/dashboard`); } },
    ]);
  });

  await t.test("a real forbidden send reconciles reply permission without removing history or automatically retrying", { timeout: 45_000 }, async () => {
    await inboxReady(student.page); const current = await scenario("send permission race"); await choose(student.page, current.id, current.subject);
    const draft = "This already entered draft must remain unsent after a server-forbidden reply."; await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).fill(draft);
    const held = await holdResponses(student.page, `**/api/messaging/conversations/${current.id}/summary`, 200, emptySearch);
    const sendPattern = `**/api/messaging/conversations/${current.id}/messages`;
    let validatedError = false; let sendHeld = false; let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolveGate) => { releaseSend = resolveGate; });
    const passThrough = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      sendHeld = true; await sendGate;
      const actual = await route.fetch({ timeout: 10_000 }); assert.equal(actual.status(), 404);
      const error: unknown = await bounded(actual.json(), "The actual denied-send JSON did not complete.");
      assert(error && typeof error === "object" && "error" in error && error.error && typeof error.error === "object" && "code" in error.error && error.error.code === "NOT_AVAILABLE");
      validatedError = true; await route.fulfill({ response: actual });
    };
    await student.page.route(sendPattern, passThrough);
    const stage = (value: string) => console.log("Corrective denied-send stage:", value);
    const sends = student.statistics.sendRequests;
    await withBrowserCleanup(async () => {
      const response = student.page.waitForResponse((reply) => new URL(reply.url()).pathname === `/api/messaging/conversations/${current.id}/messages` && reply.request().method() === "POST");
      await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); stage("clicked");
      await until(() => sendHeld, "The legitimate outgoing request was not held before actual server authorization.");
      await repository.blockUser(tutorActor, environment.members.student.userId); await held.wait(); stage("blocked-summary-held"); releaseSend();
      const rejected = await response; assert.equal(rejected.status(), 404); assert(validatedError); stage("actual-error-validated");
      const checkingAccess = student.page.getByRole("status").filter({ hasText: "Checking conversation access…" });
      await checkingAccess.waitFor();
      const pendingState = { checkingAccess: await checkingAccess.isVisible(), historyRoleCount: await historyList(student.page).count(), allHistoryBodyNodes: await student.page.locator("[data-message-content]").count(), replyEditorCount: await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count() };
      console.log("Sanitized denied-send pending readiness:", pendingState);
      assert(pendingState.checkingAccess && pendingState.historyRoleCount === 0 && pendingState.allHistoryBodyNodes === 0 && pendingState.replyEditorCount === 0, "A held own-access check did not protect the selected conversation while reply permission was unresolved.");
      held.release(); await until(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "The forbidden send did not reconcile current reply permission.");
      await held.completed();
      await student.page.getByRole("status").filter({ hasText: "You can no longer reply to this conversation." }).waitFor();
      await until(async () => await checkingAccess.count() === 0 && await historyList(student.page).isVisible(), "The authoritative read-only summary did not finish restoring authorized history.");
      assert.equal(await historyList(student.page).getByText(current.body, { exact: true }).count(), 1); assert.equal(new URL(student.page.url()).searchParams.get("conversation"), current.id); stage("readable-history-retained");
      await repository.unblockUser(tutorActor, environment.members.student.userId); stage("unblocked"); await authorizedDraft(student.page, draft); stage("editor-restored");
      assert(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === draft, "Reply restoration changed the retained authorized draft."); await frames(student.page);
      assert.equal(student.statistics.sendRequests - sends, 1); assert.equal((await persisted(current.id)).length, 1);
    }, [
      { name: "denied send gate", run: () => releaseSend() },
      { name: "denied send summary route", run: () => bounded(held.dispose(), "The summary interception did not release during cleanup.") },
      { name: "denied send request route", run: () => student.page.unroute(sendPattern, passThrough) },
      { name: "denied send reply permission", run: () => repository.unblockUser(tutorActor, environment.members.student.userId) },
      { name: "denied send cleanup diagnostic", run: () => stage("cleaned") },
    ]);
  });

  await t.test("closing and reopening a readable direct conversation updates reply permissions on every device", async () => {
    const inactive = [...new Set([...studentPages, peer.page, tutor.page])].map((page) => ({ page, recovery: observeRecoveryRequests(page), mounted: new URL(page.url()).pathname === "/messages" }));
    await withBrowserCleanup(async () => {
      for (const entry of inactive) {
        if (new URL(entry.page.url()).pathname !== "/dashboard") { await entry.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await entry.page.waitForURL(`${environment.web.origin}/dashboard`); }
        if (entry.mounted) await until(() => { const last = entry.recovery.pages.at(-1)?.response; return entry.recovery.statistics.requests > 0 && entry.recovery.active() === 0 && entry.recovery.parsing() === 0 && !!last && !last.requiresFullSync && !last.hasMore && last.changes.length === 0; }, "An inactive inbox did not settle its actual unregister recovery before the closure fixture.");
      }
    }, inactive.map((entry, index) => ({ name: `closure prerequisite recovery observer ${index + 1}`, run: () => entry.recovery.dispose() })));
    const quotaEvidence = await Promise.all([environment.members.student.userId, environment.members.tutor.userId].map(async (userId, index) => {
      const quota = async () => (await environment.pool.query<{ used: number; remainingSeconds: number; expired: boolean }>(`SELECT "requestCount" AS used,GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds","windowExpiresAt"<=clock_timestamp() AS expired FROM messaging_api_rate_limit WHERE "userId"=$1 AND action='browse'`, [userId])).rows[0];
      const before = await quota();
      if (before && !before.expired) await until(async () => (await quota())?.expired === true, "The prior scenarios' real browse quota window did not expire before the closure fixture.", 65_000);
      const after = await quota();
      return { account: index === 0 ? "student" : "tutor", beforeUsed: before?.used ?? 0, beforeRemainingSeconds: before?.remainingSeconds ?? 0, naturallyExpired: !after || after.expired };
    }));
    console.log("Sanitized closure quota readiness:", { accounts: quotaEvidence, inactiveMessageWorkspaces: inactive.length });
    await inboxReady(student.page); await inboxReady(peer.page); await inboxReady(tutor.page); const current = await scenario("closed conversation devices");
    const closurePages = [student.page, peer.page, tutor.page]; const closureStarted = performance.now(); let closurePhase = "before-close";
    const closureEvidence: Record<string, unknown>[] = []; const closurePending = new Set<Promise<void>>();
    const recordClosure = (data: Record<string, unknown>) => { const entry = { phase: closurePhase, afterMs: Number((performance.now() - closureStarted).toFixed(3)), ...data }; closureEvidence.push(entry); console.log("Sanitized closure diagnostic:", JSON.stringify(entry)); };
    const closureSnapshot = async (device: number) => {
      const state = await closurePages[device].evaluate(({ id, expected }) => {
        const editor = [...document.querySelectorAll<HTMLTextAreaElement>('textarea[id$="-reply"]')].find((node) => node.getClientRects().length > 0);
        const statuses = [...document.querySelectorAll('[role="status"]')].filter((node) => node.getClientRects().length > 0).map((node) => node.textContent ?? "");
        return { selectedMatches: new URL(location.href).searchParams.get("conversation") === id, editor: editor ? { valueMatches: editor.value === expected, empty: editor.value.length === 0, readOnly: editor.readOnly, disabled: editor.disabled } : null, checkingAccess: statuses.some((text) => text.includes("Checking conversation access")), checkingDraft: statuses.some((text) => text.includes("Checking draft access")), replyOnly: statuses.some((text) => /(?:no longer reply|replies are not available)/i.test(text)) };
      }, { id: current.id, expected: "Preserve this draft without automatically sending it after reopening." });
      recordClosure({ kind: "dom", device, ...state }); return state;
    };
    const closureDatabase = async () => { const rows = (await environment.pool.query<{ generation: string; status: string }>('SELECT participant."readAccessGeneration"::text AS generation,conversation.status FROM conversation_participant participant JOIN conversation ON conversation.id=participant."conversationId" WHERE participant."conversationId"=$1 ORDER BY participant."identityId"', [current.id])).rows; recordClosure({ kind: "database", participants: rows }); };
    const closureObservers = closurePages.map((_, device) => (response: import("playwright-core").Response) => {
      const path = new URL(response.url()).pathname; const category = path === `/api/messaging/conversations/${current.id}/summary` ? "summary" : path === "/api/messaging/draft-access" ? "draft" : null; if (!category) return;
      recordClosure({ kind: "headers", device, category, status: response.status() }); if (response.status() !== 200) return;
      const task = bounded(response.json(), "The passive closure authority observation did not complete.").then((value: unknown) => {
        if (!value || typeof value !== "object") return;
        if (category === "summary" && "conversation" in value && value.conversation && typeof value.conversation === "object") { const conversation = value.conversation as Record<string, unknown>; recordClosure({ kind: "authority", device, category, canReply: conversation.canReply, generation: conversation.readAccessGeneration }); }
        else if (category === "draft" && "items" in value && Array.isArray(value.items)) { const item = value.items.find((item: Record<string, unknown>) => item.conversationId === current.id); recordClosure({ kind: "authority", device, category, containsCurrent: !!item, canRead: item?.canRead, generation: item?.readAccessGeneration }); }
      }).catch(() => { recordClosure({ kind: "observation-unavailable", device, category }); });
      closurePending.add(task); void task.finally(() => closurePending.delete(task));
    });
    for (const page of [student.page, peer.page, tutor.page]) { await choose(page, current.id, current.subject); await page.getByRole("textbox", { name: "Write a reply", exact: true }).fill("Preserve this draft without automatically sending it after reopening."); }
    await withBrowserCleanup(async () => {
      for (let device = 0; device < closurePages.length; device++) closurePages[device].on("response", closureObservers[device]);
      for (let device = 0; device < closurePages.length; device++) { const state = await closureSnapshot(device); assert(state.selectedMatches && state.editor?.valueMatches && !state.editor.readOnly && !state.editor.disabled && !state.checkingAccess && !state.checkingDraft, "The closure fixture did not start with its exact accepted editable draft on every device."); } await closureDatabase();
      await environment.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [current.id]);
      for (const page of [student.page, peer.page, tutor.page]) { closurePhase = `closed-${closurePages.indexOf(page)}`; await until(async () => await page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "A connected device retained an enabled composer after closure."); assert.equal(await historyList(page).getByText(current.body, { exact: true }).count(), 1); await page.getByRole("status").filter({ hasText: /(?:no longer reply|replies are not available)/i }).waitFor(); await closureSnapshot(closurePages.indexOf(page)); }
      await student.page.screenshot({ path: resolve(screenshots, "corrective-read-only-desktop.png") });
      await student.page.setViewportSize({ width: 390, height: 844 });
      assert(await student.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.equal(await student.page.getByRole("button", { name: "Send reply", exact: true }).count(), 0);
      await student.page.screenshot({ path: resolve(screenshots, "corrective-read-only-390.png") }); await student.page.setViewportSize({ width: 1440, height: 1000 });
      closurePhase = "reopening"; await closureDatabase(); await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]); await closureDatabase();
      for (const page of [student.page, peer.page, tutor.page]) { closurePhase = `restore-${closurePages.indexOf(page)}`; await closureSnapshot(closurePages.indexOf(page)); try { await authorizedDraft(page, "Preserve this draft without automatically sending it after reopening."); assert.equal(await page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue(), "Preserve this draft without automatically sending it after reopening."); } finally { await closureSnapshot(closurePages.indexOf(page)); } }
      await frames(student.page); assert.equal((await persisted(current.id)).length, 1);
    }, [
      { name: "closed direct conversation passive snapshot", run: async () => { for (let device = 0; device < closurePages.length; device++) await closureSnapshot(device); await closureDatabase(); } },
      { name: "closed direct conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]) },
      { name: "closed direct conversation passive observers", run: async () => { for (let device = 0; device < closurePages.length; device++) closurePages[device].off("response", closureObservers[device]); await Promise.allSettled([...closurePending]); } },
      { name: "closed direct conversation passive evidence", run: () => writeFile(resolve(root, "dist/messaging-live-browser/closure-reopening-passive.json"), `${JSON.stringify({ fictional: true, events: closureEvidence }, null, 2)}\n`) },
    ]);
  });

  await t.test("330 tied-timestamp conversations remain reachable forwards and backwards through a bounded live window", async () => {
    browsePhase = "paging-fixture";
    const inactive = [...new Set([...studentPages, peer.page, tutor.page])].map((page) => ({ page, recovery: observeRecoveryRequests(page), mounted: new URL(page.url()).pathname === "/messages" }));
    await withBrowserCleanup(async () => {
      for (const entry of inactive) {
        if (new URL(entry.page.url()).pathname !== "/dashboard") { await entry.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await entry.page.waitForURL(`${environment.web.origin}/dashboard`); }
        if (entry.mounted) await until(() => { const last = entry.recovery.pages.at(-1)?.response; return entry.recovery.statistics.requests > 0 && entry.recovery.active() === 0 && entry.recovery.parsing() === 0 && !!last && !last.requiresFullSync && !last.hasMore && last.changes.length === 0; }, "An inactive inbox did not settle its actual unregister recovery before the paging fixture.");
      }
    }, inactive.map((entry, index) => ({ name: `inactive inbox recovery observer ${index + 1}`, run: () => entry.recovery.dispose() })));
    const quota = async () => (await environment.pool.query<{ used: number; remainingSeconds: number; expired: boolean }>(`SELECT "requestCount" AS used,GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds","windowExpiresAt"<=clock_timestamp() AS expired FROM messaging_api_rate_limit WHERE "userId"=$1 AND action='browse'`, [environment.members.student.userId])).rows[0];
    const beforeQuota = await quota();
    if (beforeQuota && !beforeQuota.expired) await until(async () => (await quota())?.expired === true, "The prior browser scenarios' real browse quota window did not expire before the isolated paging phase.", 65_000);
    const afterQuota = await quota();
    const quotaEvidence = { beforeUsed: beforeQuota?.used ?? 0, beforeRemainingSeconds: beforeQuota?.remainingSeconds ?? 0, naturallyExpired: !afterQuota || afterQuota.expired, inactiveMessageWorkspaces: inactive.length };
    console.log("Sanitized isolated paging quota readiness:", quotaEvidence);
    const receivedBefore = environment.createdEvents.get(environment.members.tutor.userId) ?? 0;
    const ids: string[] = [];
    for (let index = 1; index <= 330; index++) {
      const result = await repository.createConversation(studentActor, { tutorUserId: environment.members.tutor.userId, subject: `Paging regression ${String(index).padStart(3, "0")}`, initialMessage: "A fictional paging fixture enquiry.", clientMessageId: randomUUID() }); ids.push(result.conversation.id);
    }
    // Controlled fixture metadata creates groups of equal ordering timestamps;
    // every conversation/message is still created by the real authorized repo.
    await environment.pool.query(`WITH fixture AS (SELECT id,(ordinal-1)/3 AS bucket FROM unnest($1::uuid[]) WITH ORDINALITY AS input(id,ordinal)), moment AS MATERIALIZED (SELECT clock_timestamp() AS at)
      UPDATE conversation c SET "lastMessageAt"=moment.at-fixture.bucket*interval '1 second' FROM fixture,moment WHERE c.id=fixture.id`, [ids]);
    await until(() => {
      const diagnostics = environment.service().notifications.dispatcher.getDiagnostics();
      return (environment.createdEvents.get(environment.members.tutor.userId) ?? 0) >= receivedBefore + 330 && diagnostics.pending === 0 && diagnostics.active === 0;
    }, "The actual fixture-created notifications did not finish before paging verification.");
    const oracle = async () => (await environment.pool.query<{ id: string }>('SELECT id FROM conversation WHERE id=ANY($1::uuid[]) ORDER BY "lastMessageAt" DESC,id DESC', [ids])).rows.map((row) => row.id);
    let expected = await oracle(); const expectedSet = new Set(expected);
    const pagingTrace: Record<string, unknown>[] = [];
    const traceStarted = performance.now();
    let tracePhase = "bootstrap", traceDropped = 0, traceRequests = 0, traceAfterLive = false;
    let traceSelected: string | null = null;
    let controlledFirstNewerPage: { itemCount: number; firstRank: number | null; lastRank: number | null; selectedIncluded: boolean; previousPresent: boolean; authorized: boolean } | undefined;
    let currentNewerPage: { request: number; previousNull: boolean; authorized: boolean; ids: string[] } | undefined;
    let terminalNoopCompletions = 0;
    const traceRequestState = new WeakMap<BrowserRequest, { number: number; startedAt: number; phase: string; direction: string; hasCursor: boolean; exactFixtureSearch: boolean }>();
    const traceBodies = new Set<Promise<void>>();
    const trace = (event: Record<string, unknown>) => {
      if (pagingTrace.length === 200) { pagingTrace.shift(); traceDropped++; }
      pagingTrace.push({ phase: tracePhase, afterMs: Number((performance.now() - traceStarted).toFixed(3)), afterLive: traceAfterLive, ...event });
    };
    const tracedRequest = (request: BrowserRequest) => {
      const url = new URL(request.url());
      if (request.method() !== "GET" || url.pathname !== "/api/messaging/conversations") return;
      const direction = url.searchParams.get("direction") === "newer" ? "newer" : "older";
      const state = { number: ++traceRequests, startedAt: performance.now(), phase: tracePhase, direction, hasCursor: url.searchParams.has("cursor"), exactFixtureSearch: request.headers()["x-messaging-search"] === encodeURIComponent("Paging regression") };
      traceRequestState.set(request, state);
      trace({ event: "request", request: state.number, direction, limit: Number(url.searchParams.get("limit")), hasCursor: url.searchParams.has("cursor"), inclusive: url.searchParams.get("inclusive") === "true", exactFixtureSearch: request.headers()["x-messaging-search"] === encodeURIComponent("Paging regression") });
    };
    const tracedResponse = (response: import("playwright-core").Response) => {
      const state = traceRequestState.get(response.request()); if (!state) return;
      trace({ event: "response", request: state.number, requestPhase: state.phase, direction: state.direction, status: response.status(), elapsedMs: Number((performance.now() - state.startedAt).toFixed(3)) });
      if (response.status() !== 200) return;
      const body = bounded(response.json(), "The passive paging diagnostic response did not finish.", 2_500).then((value: unknown) => {
        const page = value as { items?: { id?: unknown }[]; nextCursor?: unknown; previousCursor?: unknown };
        const items = Array.isArray(page?.items) ? page.items : [];
        const ranks = items.map(item => typeof item?.id === "string" ? expected.indexOf(item.id) : -1);
        if (traceAfterLive && state.phase === "after-live-newer" && state.direction === "newer" && state.hasCursor && state.exactFixtureSearch) currentNewerPage = { request: state.number, previousNull: page?.previousCursor === null, authorized: items.every(item => typeof item?.id === "string" && expectedSet.has(item.id)), ids: items.flatMap(item => typeof item?.id === "string" ? [item.id] : []) };
        if (traceAfterLive && state.phase === "after-live-newer" && state.direction === "newer" && controlledFirstNewerPage === undefined) controlledFirstNewerPage = { itemCount: items.length, firstRank: ranks[0] ?? null, lastRank: ranks.at(-1) ?? null, selectedIncluded: traceSelected !== null && items.some(item => item?.id === traceSelected), previousPresent: typeof page?.previousCursor === "string", authorized: items.every(item => typeof item?.id === "string" && expectedSet.has(item.id)) };
        trace({ event: "body", request: state.number, requestPhase: state.phase, direction: state.direction, itemCount: items.length, firstRank: ranks[0] ?? null, lastRank: ranks.at(-1) ?? null, unknownRanks: ranks.filter(rank => rank < 0).length, nextPresent: typeof page?.nextCursor === "string", previousPresent: typeof page?.previousCursor === "string", nextNull: page?.nextCursor === null, previousNull: page?.previousCursor === null, selectedIncluded: traceSelected !== null && items.some(item => item?.id === traceSelected) });
      }, () => { trace({ event: "body-unavailable", request: state.number, direction: state.direction }); }).finally(() => { traceBodies.delete(body); });
      traceBodies.add(body);
    };
    const tracedFinished = (request: BrowserRequest) => { const state = traceRequestState.get(request); if (state) trace({ event: "finished", request: state.number, direction: state.direction, elapsedMs: Number((performance.now() - state.startedAt).toFixed(3)) }); };
    const tracedFailed = (request: BrowserRequest) => { const state = traceRequestState.get(request); if (state) trace({ event: "failed", request: state.number, direction: state.direction, elapsedMs: Number((performance.now() - state.startedAt).toFixed(3)) }); };
    student.page.on("request", tracedRequest); student.page.on("response", tracedResponse); student.page.on("requestfinished", tracedFinished); student.page.on("requestfailed", tracedFailed);
    t.after(async () => {
      student.page.off("request", tracedRequest); student.page.off("response", tracedResponse); student.page.off("requestfinished", tracedFinished); student.page.off("requestfailed", tracedFailed);
      await Promise.allSettled([...traceBodies]);
      const evidence = { fictional: true, requests: traceRequests, dropped: traceDropped, entries: pagingTrace };
      console.log("Sanitized bounded paging progress trace:", JSON.stringify(evidence));
      await writeFile(resolve(root, "dist/messaging-live-browser/corrective-pagination-trace.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    });
    await inboxReady(student.page); await changeFilter(student.page, "search", "Paging regression");
    const rows = () => student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]");
    const displayed = () => rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId!));
    const traceWindow = async (event: string, direction: "older" | "newer", iteration: number) => {
      const dom = await student.page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
        const controls = [];
        for (const text of ["Load more conversations", "Load newer conversations"]) {
          const node = buttons.find(button => button.textContent?.trim() === text); const visible = Boolean(node?.getClientRects().length);
          controls.push({ visible, enabled: visible && node ? !node.disabled : null });
        }
        return { ids: [...document.querySelectorAll<HTMLElement>('ul[aria-label="Conversations"] button[data-conversation-id]')].map(node => node.dataset.conversationId!), older: controls[0], newer: controls[1], loadingControls: buttons.filter(node => node.getClientRects().length && /^Loading (?:newer )?conversations/.test(node.textContent?.trim() ?? "")).length, alertCount: document.querySelectorAll('[role="alert"]').length };
      });
      trace({ event, direction, iteration, rowCount: dom.ids.length, firstRank: dom.ids.length ? expected.indexOf(dom.ids[0]) : null, lastRank: dom.ids.length ? expected.indexOf(dom.ids.at(-1)!) : null, olderVisible: dom.older.visible, olderEnabled: dom.older.enabled, newerVisible: dom.newer.visible, newerEnabled: dom.newer.enabled, loadingControls: dom.loadingControls, alertCount: dom.alertCount, recoveryActive: recovery.active(), recoveryParsing: recovery.parsing(), recoveryRequests: recovery.statistics.requests, recoveryPages: recovery.pages.length, lastRecoveryChanges: recovery.pages.at(-1)?.response.changes.length ?? null, lastRecoveryMore: recovery.pages.at(-1)?.response.hasMore ?? null });
    };
    await until(async () => { const visible = await displayed(); return visible.length > 0 && visible.every((id) => expectedSet.has(id)); }, "The large-inbox search did not load its first authorized page.");
    browsePhase = "paging-bootstrap";
    await until(() => recovery.active() === 0 && recovery.parsing() === 0, "The previous recovery request did not settle before the explicit paging snapshot.");
    const beforeSnapshot = recovery.statistics.requests;
    await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await recoveryReady({ recovery }, { afterRequest: beforeSnapshot });
    browsePhase = "paging-walk";
    let maximumRows = 0;
    const record = async (seen: Set<string>) => {
      const visible = await displayed(); assert(visible.length > 0 && visible.length <= 300); maximumRows = Math.max(maximumRows, visible.length);
      assert.equal(new Set(visible).size, visible.length, "The visible pagination window contains duplicate conversations.");
      const position = expected.indexOf(visible[0]); assert(position >= 0); assert.deepEqual(visible, expected.slice(position, position + visible.length), "The bounded inbox window has a silently missing middle range.");
      for (const id of visible) seen.add(id); return visible;
    };
    const walk = async (direction: "older" | "newer", seen: Set<string>, pass: string) => {
      tracePhase = pass;
      for (let page = 0; page < 30; page++) {
        const before = await record(seen); const control = student.page.getByRole("button", { name: direction === "older" ? "Load more conversations" : "Load newer conversations", exact: true });
        await traceWindow("before-click", direction, page);
        if (!await control.isVisible()) return;
        const requestsBeforeClick = traceRequests, beforeKey = JSON.stringify(before);
        let canonicalTerminal = false;
        await control.click(); await traceWindow("after-click", direction, page);
        try { await until(async () => {
          const visible = await displayed();
          if (JSON.stringify(visible) !== beforeKey) return true;
          // A selected summary can project the promoted row before its own
          // terminal page arrives. That real page still advances the cursor,
          // even when every returned row is already in the current window.
          const terminal = currentNewerPage;
          if (pass !== "after-live-newer" || direction !== "newer" || !terminal || terminal.request <= requestsBeforeClick || !terminal.previousNull || !terminal.authorized || !terminal.ids.length || !terminal.ids.every(id => before.includes(id))) return false;
          if (visible.length !== 300 || !visible.every((id, index) => id === expected[index]) || await control.isVisible()) return false;
          const ready = await student.page.evaluate(() => {
            const refresh = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh messages"]');
            const list = document.querySelector('ul[aria-label="Conversations"]');
            return Boolean(refresh?.getClientRects().length && !refresh.disabled && list?.getClientRects().length)
              && document.querySelectorAll('[role="alert"]').length === 0
              && ![...document.querySelectorAll("button")].some(node => node.getClientRects().length && /^Loading (?:newer )?conversations/.test(node.textContent?.trim() ?? ""));
          });
          if (!ready) return false;
          canonicalTerminal = true; return true;
        }, "A pagination cursor failed to advance the contiguous window."); }
        catch (error) { await traceWindow("stalled", direction, page); throw error; }
        if (canonicalTerminal) {
          await frames(student.page);
          const stable = await record(seen);
          assert(JSON.stringify(stable) === beforeKey && stable[0] === expected[0], "The canonical terminal page must preserve the complete contiguous endpoint window.");
          assert(!await control.isVisible(), "The canonical exhausted newer cursor must remove its paging action.");
          terminalNoopCompletions++;
          trace({ event: "canonical-terminal-unchanged-window", request: currentNewerPage?.request, status: 200, previousNull: true, duplicateOnly: true, rowCount: stable.length, firstRank: 0 });
          return;
        }
        if (pass === "after-live-newer" && page === 0) {
          await until(() => controlledFirstNewerPage !== undefined, "The real held newer-page body did not finish its passive verification.");
          assert.deepEqual(controlledFirstNewerPage, { itemCount: 30, firstRank: 1, lastRank: 30, selectedIncluded: false, previousPresent: true, authorized: true }, "The canonical held page must exclude the separately promoted conversation.");
          const projected = await record(seen);
          assert.equal(projected.length, 300);
          assert(projected[0] === expected[0], "The cached authoritative selected summary was not projected before the next newer-page click.");
          trace({ event: "controlled-summary-projection-confirmed", rowCount: projected.length, firstRank: 0, canonicalPageExcludedSelected: true });
        }
        await traceWindow("advanced", direction, page);
      }
      assert.fail("The finite 330-conversation fixture did not reach its pagination boundary.");
    };
    const forwards = new Set<string>(); await walk("older", forwards, "initial-forwards"); assert.deepEqual([...forwards].sort(), [...expected].sort());
    const backwards = new Set<string>(); await walk("newer", backwards, "initial-backwards"); assert.deepEqual([...backwards].sort(), [...expected].sort());
    await walk("older", new Set(), "return-to-older");
    const selected = expected[190]; const subject = (await environment.pool.query<{ subject: string }>('SELECT subject FROM conversation WHERE id=$1', [selected])).rows[0].subject;
    traceSelected = selected; tracePhase = "live-selection";
    browsePhase = "paging-selection";
    await choose(student.page, selected, subject); const keepDraft = await draftSelection(student.page, "Keep this older-page conversation selected while a live reply moves its row.");
    const selectedUrl = student.page.url(); const list = student.page.getByTestId("conversation-scroll");
    await list.evaluate((node) => { node.scrollTop = Math.max(0, node.scrollTop - 180); }); await frames(student.page);
    const anchor = await list.evaluate((node) => { const top = node.getBoundingClientRect().top; const item = [...node.querySelectorAll<HTMLElement>("button[data-conversation-id]")].find((element) => element.getBoundingClientRect().bottom > top + 5); return item ? { id: item.dataset.conversationId!, offset: item.getBoundingClientRect().top - top } : null; }); assert(anchor && anchor.id !== selected);
    const body = "A live reply promotes this older-page conversation while preserving selection and paging."; await trustedSend(selected, body);
    await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" }); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    const anchorOffset = await list.evaluate((node, id) => { const item = [...node.querySelectorAll<HTMLElement>("button[data-conversation-id]")].find((element) => element.dataset.conversationId === id); return item ? item.getBoundingClientRect().top - node.getBoundingClientRect().top : null; }, anchor.id); assert(anchorOffset !== null && Math.abs(anchorOffset - anchor.offset) <= 2, "Live reorder moved the older-page inbox reading anchor.");
    expected = await oracle(); traceAfterLive = true; assert.equal(expected[0], selected); await record(new Set());
    await student.page.screenshot({ path: resolve(screenshots, "corrective-paging-older-desktop.png") });
    const afterLive = new Set<string>();
    let firstNewerClaimed = false, newerWalk: Promise<void> | undefined;
    const heldNewer = await holdResponses(student.page, "**/api/messaging/conversations?*", 200, request => {
      if (firstNewerClaimed || request.method() !== "GET" || new URL(request.url()).searchParams.get("direction") !== "newer" || request.headers()["x-messaging-search"] !== encodeURIComponent("Paging regression")) return false;
      firstNewerClaimed = true; return true;
    });
    await withBrowserCleanup(async () => {
      newerWalk = walk("newer", afterLive, "after-live-newer");
      void newerWalk.catch(() => undefined);
      await heldNewer.wait();
      trace({ event: "controlled-newer-response-held" });
      // This second real committed reply causes the production realtime path
      // to apply a newer selected summary while the actual page is in flight.
      // Refresh conversation would instead replace and cancel that page.
      const overlappingBody = "A second actual live reply overlaps the held newer inbox page.";
      const selectedSummary = student.page.waitForResponse(response => response.request().method() === "GET" && new URL(response.url()).pathname === `/api/messaging/conversations/${selected}/summary` && response.status() === 200);
      void selectedSummary.catch(() => undefined);
      await trustedSend(selected, overlappingBody); await selectedSummary;
      await historyList(student.page).getByText(overlappingBody, { exact: true }).waitFor({ state: "attached" });
      await authorizedDraft(student.page, "Keep this older-page conversation selected while a live reply moves its row.");
      await frames(student.page);
      expected = await oracle(); assert(expected[0] === selected, "The second real reply must preserve the canonical promoted endpoint.");
      assert(!(await displayed()).includes(selected), "The held page must preserve the older window until its current response is released.");
      await traceWindow("controlled-before-release", "newer", 0);
      trace({ event: "controlled-selected-history-applied", expectedEndpointRank: 0 });
      heldNewer.release(); await heldNewer.completed();
      await newerWalk;
    }, [
      { name: "controlled newer-page response release", run: () => heldNewer.release() },
      { name: "controlled newer-page walk settlement", run: () => newerWalk?.catch(() => undefined) },
      { name: "controlled newer-page route cleanup", run: () => heldNewer.dispose() },
    ]);
    assert.equal(terminalNoopCompletions, 1, "The controlled schedule must exercise a canonical terminal page containing only an already projected row.");
    await walk("older", afterLive, "after-live-older"); assert.deepEqual([...afterLive].sort(), [...expected].sort());
    const stale = await holdResponses(student.page, "**/api/messaging/conversations?*", 200, (request) => request.method() === "GET" && request.headers()["x-messaging-search"] === encodeURIComponent("Paging regression 0"));
    await withBrowserCleanup(async () => {
      await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("Paging regression 0"); await stale.wait();
      await changeFilter(student.page, "search", "Paging regression 3");
      const matching = new Set((await environment.pool.query<{ id: string }>("SELECT id FROM conversation WHERE id=ANY($1::uuid[]) AND subject LIKE 'Paging regression 3%'", [ids])).rows.map((row) => row.id));
      await until(async () => { const visible = await displayed(); return visible.length > 0 && visible.every((id) => matching.has(id)); }, "The newer search did not replace the old paging scope.");
      stale.release(); await stale.completed(); assert((await displayed()).every((id) => matching.has(id)), "A delayed previous search polluted the current inbox.");
    }, [
      { name: "obsolete paging-search route", run: () => stale.dispose() },
    ]);
    await writeFile(resolve(root, "dist/messaging-live-browser/corrective-pagination.json"), `${JSON.stringify({ fictional: true, conversations: 330, forwardsReached: forwards.size, backwardsReached: backwards.size, afterLiveReached: afterLive.size, maximumRenderedRows: maximumRows, duplicateRows: 0, contiguous: true, terminalNoopCompletions, anchorDriftPixels: Number(Math.abs(anchorOffset - anchor.offset).toFixed(3)), quotaReadiness: quotaEvidence }, null, 2)}\n`);
    assert(environment.privacy.cookieFree && environment.privacy.minimalEvents);
    assert(statistics.every((item) => item.errors === 0 && item.maxActive <= 1), "Corrective flows produced an unhandled page error or overlapping unread request.");
  });

});

test("a draft outside the 300-row inbox window remains authorized then is erased after unselected read loss", { timeout: 120_000 }, async (t) => {
    const environment = await fixture(t); const student = await environment.signIn("student");
    const replay = observeRecoveryRequests(student.page); let phase = "fixture"; const started = performance.now();
    const ordering: { phase: string; afterMs: number; syncPages: number; lastPageChanges: number; lastPageMore: boolean; syncActive: number }[] = [];
    const draftRequest = (request: BrowserRequest) => { if (new URL(request.url()).pathname === "/api/messaging/draft-access" && ordering.length < 40) { const last = replay.pages.at(-1)?.response; ordering.push({ phase, afterMs: Number((performance.now() - started).toFixed(3)), syncPages: replay.pages.length, lastPageChanges: last?.changes.length ?? 0, lastPageMore: last?.hasMore ?? false, syncActive: replay.active() }); } };
    student.page.on("request", draftRequest);
    t.after(() => cleanupBrowserFixture([
      { name: "off-window bootstrap aggregate evidence", run: async () => { const evidence = { phase, syncRequests: replay.statistics.requests, pages: replay.pages.map((page) => ({ changes: page.response.changes.length, more: page.response.hasMore, full: page.response.requiresFullSync })), draftRequests: student.statistics.draftRequests, ordering }; console.log("Sanitized off-window replay phase evidence:", evidence); await writeFile(resolve(root, "dist/messaging-live-browser/offwindow-bootstrap.json"), `${JSON.stringify(evidence, null, 2)}\n`); } },
      { name: "off-window bootstrap request listener", run: () => student.page.off("request", draftRequest) },
      { name: "off-window bootstrap sync observer", run: () => replay.dispose() },
    ]));
    await environment.signIn("tutor");
    const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context);
    t.after(() => { console.log("Sanitized off-window-draft HTTP status counts:", student.statistics.statuses); });
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The off-window-draft sessions did not connect.");
    const receivedBefore = environment.createdEvents.get(environment.members.tutor.userId) ?? 0;
    const pagingDraftIds: string[] = [];
    for (let index = 1; index <= 330; index++) {
      const result = await repository.createConversation(studentActor, { tutorUserId: environment.members.tutor.userId, subject: `Paging regression ${String(index).padStart(3, "0")}`, initialMessage: "A fictional off-window retained-draft enquiry.", clientMessageId: randomUUID() }); pagingDraftIds.push(result.conversation.id);
    }
    await environment.pool.query(`WITH fixture AS (SELECT id,(ordinal-1)/3 AS bucket FROM unnest($1::uuid[]) WITH ORDINALITY AS input(id,ordinal)), moment AS MATERIALIZED (SELECT clock_timestamp() AS at)
      UPDATE conversation c SET "lastMessageAt"=moment.at-fixture.bucket*interval '1 second' FROM fixture,moment WHERE c.id=fixture.id`, [pagingDraftIds]);
    await until(() => { const diagnostics = environment.service().notifications.dispatcher.getDiagnostics(); return (environment.createdEvents.get(environment.members.tutor.userId) ?? 0) >= receivedBefore + 330 && diagnostics.pending === 0 && diagnostics.active === 0; }, "Off-window fixture notifications did not finish before retaining drafts.");
    phase = "workspace"; await workspace(student.page);
    const searched = student.page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/messaging/conversations" && response.request().headers()["x-messaging-search"] === encodeURIComponent("Paging regression"));
    await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("Paging regression"); assert.equal((await searched).status(), 200);
    const first = pagingDraftIds[0]; const second = pagingDraftIds[3];
    const subject = async (id: string) => (await environment.pool.query<{ subject: string }>("SELECT subject FROM conversation WHERE id=$1", [id])).rows[0].subject;
    const firstSubject = await subject(first); const secondSubject = await subject(second);
    const firstDraft = "Retain this older-window draft only while its read access remains valid.";
    const secondDraft = "Keep the selected authorized paging draft and its caret.";
    await choose(student.page, first, firstSubject); await enterDraft(student.page, firstDraft);
    await choose(student.page, second, secondSubject); await enterDraft(student.page, secondDraft);
    const rows = () => student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]");
    const walk = async (name: string) => {
      for (let step = 0; step < 30; step++) {
        const control = student.page.getByRole("button", { name, exact: true });
        if (!await control.isVisible()) return;
        const before = await rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId).join(","));
        await control.click(); await until(async () => await rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId).join(",")) !== before, "Draft-window pagination did not advance.");
        const ids = await rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId));
        assert(ids.length <= 300 && new Set(ids).size === ids.length);
      }
      assert.fail("Draft-window pagination did not reach its finite boundary.");
    };
    phase = "bootstrap-settling";
    await until(() => replay.active() === 0 && replay.parsing() === 0, "The previous recovery request did not settle before the explicit off-window snapshot.");
    const beforeBootstrap = replay.statistics.requests;
    await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await until(() => replay.statistics.requests > beforeBootstrap, "The setup refresh did not start a fresh durable recovery cycle.");
    await recoveryReady({ recovery: replay }, { afterRequest: beforeBootstrap });
    await until(() => student.statistics.draftActive === 0, "Setup draft revalidation did not settle before ordinary pagination.");
    await authorizedDraft(student.page, secondDraft);
    const checksBeforePaging = student.statistics.draftRequests;
    phase = "paging";
    await walk("Load more conversations"); assert.equal(await conversationRow(student.page, first).count(), 0);
    await walk("Load newer conversations"); await choose(student.page, first, firstSubject); await authorizedDraft(student.page, firstDraft);
    await choose(student.page, second, secondSubject); await walk("Load more conversations");
    assert.equal(await conversationRow(student.page, first).count(), 0);
    try { assert.equal(student.statistics.draftRequests, checksBeforePaging, "Ordinary inbox pagination triggered draft permission requests."); }
    catch (error) { console.log("Sanitized off-window bootstrap ordering:", { syncRequests: replay.statistics.requests, pages: replay.pages.map((page) => ({ changes: page.response.changes.length, more: page.response.hasMore, full: page.response.requiresFullSync })), draftRequests: student.statistics.draftRequests, baselineDraftRequests: checksBeforePaging, ordering }); throw error; }
    phase = "revocation";
    const keepSecond = await retainDraftState(student.page, secondDraft); const selectedUrl = student.page.url();
    let denied = false;
    const probe = await observeDraftResponses(student.page, { onResult: (result) => { denied ||= result.items.some((item) => item.conversationId === first && !item.canRead); } });
    await withBrowserCleanup(async () => {
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first]);
      await until(() => denied && probe.delivered() > 0, "An off-window retained draft was not checked after access loss.");
      assert.equal(student.page.url(), selectedUrl); await authorizedDraft(student.page, secondDraft); await keepSecond();
      assert.equal(await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).inputValue(), "Paging regression");
      const beforeRestore = probe.delivered(); await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first]);
      await until(() => probe.delivered() > beforeRestore, "The access-restoration invalidation did not complete a fresh retained-draft batch.");
      await authorizedDraft(student.page, secondDraft);
      await keepSecond(); await walk("Load newer conversations"); await choose(student.page, first, firstSubject); await authorizedDraft(student.page, "");
      await choose(student.page, second, secondSubject); await authorizedDraft(student.page, secondDraft);
    }, [
      { name: "off-window draft permission route", run: () => probe.dispose() },
      { name: "off-window conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first]) },
    ]);
});

test("An unselected conversation permanently loses its retained draft after complete read-access revocation", { timeout: 90_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student"); const tutor = await environment.signIn("tutor");
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "Both authenticated fixture members did not connect.");
  const first = environment.conversations.maths; const second = environment.conversations.history;
  const draftA = "unsent private draft\nA unique fictional draft must be discarded permanently.";
  const draftB = "An unrelated authorized draft remains unchanged.\nKeep its working, focus and selected text.";
  const messageCount = async () => (await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=ANY($1::uuid[])', [[first, second]])).rows[0].count;
  const before = await messageCount();
  await choose(student.page, first, "GCSE Mathematics tuition"); await enterDraft(student.page, draftA);
  await choose(student.page, second, "Exam practice and revision notes"); const keepSecond = await retainDraftState(student.page, draftB); const selectedUrl = student.page.url();
  await withBrowserCleanup(async () => {
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first]);
    await until(async () => await conversationRow(student.page, first).count() === 0, "The revoked unselected conversation remained in the inbox.");
    const denied = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${first}/summary`); assert.equal(denied.status(), 404);
    assert.equal(student.page.url(), selectedUrl); await authorizedDraft(student.page, draftB); await keepSecond();
    assert(await historyList(student.page).isVisible(), "Revoking another conversation removed authorized selected history.");
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first]);
    await conversationRow(student.page, first).waitFor(); assert.equal(student.page.url(), selectedUrl); await authorizedDraft(student.page, draftB); await keepSecond();
    await choose(student.page, first, "GCSE Mathematics tuition");
    await authorizedDraft(student.page, "");
    assert(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === "", "An unselected revoked conversation restored its discarded draft after access returned.");
    await choose(student.page, second, "Exam practice and revision notes");
    await authorizedDraft(student.page, draftB);
    assert(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === draftB, "Discarding the revoked draft changed the unrelated authorized draft.");
    assert.equal(await messageCount(), before); assert.equal(student.statistics.sendRequests, 0); assert.equal(tutor.statistics.sendRequests, 0);
  }, [{ name: "unselected conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first]) }]);
});

test("retained drafts follow authoritative read access independently of inbox and selected conversation", { timeout: 480_000 }, async (t) => {
  const environment = await fixture(t);
  const student = await environment.signIn("student"); const tutor = await environment.signIn("tutor");
  const repository = createMessagingRepository(environment.pool);
  t.after(() => { console.log("Sanitized retained-draft HTTP status counts:", student.statistics.statuses); });
  let studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The draft regression sessions did not connect.");
  const reset = async (page: Page, key: LocalMessagingAccountKey = "student") => {
    await environment.requireAccount(page, key);
    if (page === student.page) studentActor = await environment.actor(student.context);
    await page.setViewportSize({ width: 1440, height: 1000 }); await workspace(page);
    await page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("");
    await page.getByRole("button", { name: "All", exact: true }).click();
  };
  const make = async (name: string, tutorKey: "tutor" | "tutor2" = "tutor") => {
    const subject = `Draft access ${name}`;
    const result = await repository.createConversation(studentActor, { tutorUserId: environment.members[tutorKey].userId, subject, initialMessage: "A fictional draft access regression enquiry.", clientMessageId: randomUUID() });
    await repository.advanceReadPosition(studentActor, { conversationId: result.conversation.id, sequence: "1" });
    return { id: result.conversation.id, subject };
  };
  const invalidate = async (userId = environment.members.student.userId) => {
    const client = await environment.pool.connect();
    try { await client.query("BEGIN"); await publishRealtimeEvent(client, { type: "user.access_changed", userId }); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  const generation = async (context: BrowserContext, id: string) => {
    const item = (await authoritativeDraftAccess(context, environment.web.origin, [id])).items[0];
    assert(item.canRead && item.readAccessGeneration !== null); return item.readAccessGeneration;
  };
  const rowCount = async (id: string) => (await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [id])).rows[0].count;

  await t.test("a guardian's unselected supervised draft is discarded while an unrelated enquiry stays intact", async () => {
    const guardian = await environment.signIn("guardian");
    await withBrowserCleanup(async () => {
    await reset(guardian.page, "guardian");
    const first = environment.conversations.supervised; const second = environment.conversations.enquiry;
    const draftA = "A fictional supervised draft must not return after guardian access is revoked.";
    const draftB = "Keep this unrelated guardian enquiry and its caret selection.";
    await choose(guardian.page, first, "Supervised GCSE mathematics"); await enterDraft(guardian.page, draftA);
    await choose(guardian.page, second, "Science tuition availability"); const keepSecond = await retainDraftState(guardian.page, draftB); const selectedUrl = guardian.page.url();
    let denied = false;
    const probe = await observeDraftResponses(guardian.page, { onResult: (result) => { denied ||= result.items.some((item) => item.conversationId === first && !item.canRead); } });
    const restore = async () => environment.pool.query(`INSERT INTO guardian_student (id,"guardianIdentityId","studentIdentityId",status,"verifiedAt")
      SELECT $1,g.id,s.id,'verified',clock_timestamp() FROM messaging_identity g,messaging_identity s WHERE g."userId"=$2 AND s."userId"=$3
      AND NOT EXISTS (SELECT 1 FROM guardian_student x WHERE x."guardianIdentityId"=g.id AND x."studentIdentityId"=s.id AND x.status='verified' AND x."revokedAt" IS NULL)`, [randomUUID(), environment.members.guardian.userId, environment.members.minor.userId]);
    await withBrowserCleanup(async () => {
      await environment.pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2) AND status='verified'`, [environment.members.guardian.userId, environment.members.minor.userId]);
      await until(() => denied && probe.delivered() > 0, "The unselected supervised draft did not receive authoritative access denial.");
      assert.equal(guardian.page.url(), selectedUrl); await authorizedDraft(guardian.page, draftB); await keepSecond(); await draftAbsent(guardian.page, [draftA]);
      await restore(); await conversationRow(guardian.page, first).waitFor(); await authorizedDraft(guardian.page, draftB); await keepSecond();
      await choose(guardian.page, first, "Supervised GCSE mathematics"); await authorizedDraft(guardian.page, "");
      await choose(guardian.page, second, "Science tuition availability"); await authorizedDraft(guardian.page, draftB);
      assert.equal(guardian.statistics.sendRequests, 0);
    }, [
      { name: "guardian draft permission route", run: () => probe.dispose() },
      { name: "verified guardian relationship", run: () => restore() },
    ]);
    }, [{ name: "guardian draft-test context", run: () => guardian.context.close() }]);
  });

  await t.test("unselected direct blocking and closure preserve readable drafts and never submit them on restoration", async () => {
    await reset(student.page); const first = await make("reply-only A"); const second = await make("unaffected B", "tutor2");
    const draftA = "Preserve this readable reply-only draft without sending it automatically.";
    const draftB = "The other tutor enquiry remains editable and focused.";
    await choose(student.page, first.id, first.subject); await enterDraft(student.page, draftA);
    await choose(student.page, second.id, second.subject); await enterDraft(student.page, draftB);
    const originalGeneration = await generation(student.context, first.id); const sends = student.statistics.sendRequests;
    await withBrowserCleanup(async () => {
      await repository.blockUser(tutorActor, environment.members.student.userId);
      await until(async () => (await authoritativeDraftAccess(student.context, environment.web.origin, [first.id])).items[0].canRead, "Blocking incorrectly removed readable historical access.");
      await choose(student.page, first.id, first.subject);
      await until(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "A blocked direct conversation retained an editable composer.");
      assert(await historyList(student.page).isVisible());
      await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, draftB);
      await repository.unblockUser(tutorActor, environment.members.student.userId);
      await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, draftA);
      await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, draftB);
      await environment.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [first.id]);
      await choose(student.page, first.id, first.subject);
      await until(async () => await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).count() === 0, "A closed readable conversation retained an editable composer.");
      await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, draftB);
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
      await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, draftA);
      assert.equal(await generation(student.context, first.id), originalGeneration);
      assert.equal(await rowCount(first.id), 1); assert.equal(student.statistics.sendRequests, sends);
    }, [
      { name: "unselected direct reply permission", run: () => repository.unblockUser(tutorActor, environment.members.student.userId) },
      { name: "unselected direct conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
    ]);
  });

  await t.test("archived and search-hidden read loss erases only its draft and discarded submission identifier", async () => {
    await reset(student.page); const first = await make("archived A"); const second = await make("retained B", "tutor2"); const third = await make("retained C", "tutor2");
    const drafts = ["An archived fictional draft with a discarded submission fingerprint.", "Keep the unaffected B draft and selected working.", "Keep the unaffected C draft independently."];
    await choose(student.page, first.id, first.subject); await enterDraft(student.page, drafts[0]);
    let oldKey: string | undefined; let newKey: string | undefined;
    const sendPattern = `**/api/messaging/conversations/${first.id}/messages`;
    const failedSend = async (route: Route) => { if (route.request().method() !== "POST") return route.continue(); const body: unknown = route.request().postDataJSON(); assert(body && typeof body === "object" && "clientMessageId" in body && typeof body.clientMessageId === "string"); oldKey = body.clientMessageId; await route.abort("connectionreset"); };
    await student.page.route(sendPattern, failedSend);
    await withBrowserCleanup(async () => { await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); await until(() => !!oldKey, "The failed legitimate submission did not create a local identifier."); await until(async () => await student.page.getByRole("button", { name: "Send reply", exact: true }).isEnabled(), "The failed submission did not settle."); }, [{ name: "failed draft submission route", run: () => student.page.unroute(sendPattern, failedSend) }]);
    await student.page.getByRole("button", { name: "Conversation options", exact: true }).click(); await student.page.getByRole("menuitem", { name: "Archive conversation", exact: true }).click();
    await choose(student.page, second.id, second.subject); await enterDraft(student.page, drafts[1]);
    await choose(student.page, third.id, third.subject); await enterDraft(student.page, drafts[2]);
    await student.page.getByRole("button", { name: "Archived", exact: true }).click(); await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, drafts[0]);
    await student.page.getByRole("button", { name: "All", exact: true }).click(); await choose(student.page, second.id, second.subject);
    await student.page.getByRole("button", { name: "Unread", exact: true }).click(); await authorizedDraft(student.page, drafts[1]);
    await student.page.getByRole("button", { name: "All", exact: true }).click();
    await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill(second.subject); await conversationRow(student.page, second.id).waitFor();
    const keepSecond = await retainDraftState(student.page, drafts[1]); const selectedUrl = student.page.url(); let denied = false;
    const probe = await observeDraftResponses(student.page, { onResult: (result) => { denied ||= result.items.some((item) => item.conversationId === first.id && !item.canRead); } });
    const captureKey = (request: BrowserRequest) => { if (request.method() === "POST" && new URL(request.url()).pathname === `/api/messaging/conversations/${first.id}/messages`) { const body: unknown = request.postDataJSON(); if (body && typeof body === "object" && "clientMessageId" in body && typeof body.clientMessageId === "string") newKey = body.clientMessageId; } };
    await withBrowserCleanup(async () => {
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]);
      await until(() => denied && probe.delivered() > 0, "The archived search-hidden draft was not checked.");
      assert.equal(student.page.url(), selectedUrl); await authorizedDraft(student.page, drafts[1]); await keepSecond();
      assert.equal(await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).inputValue(), second.subject);
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
      await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill(""); await student.page.getByRole("button", { name: "Archived", exact: true }).click();
      await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, "");
      await enterDraft(student.page, drafts[0]); student.page.on("request", captureKey);
      const sent = student.page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/messaging/conversations/${first.id}/messages`);
      await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); assert.equal((await sent).status(), 201);
      assert(!!oldKey && !!newKey && oldKey !== newKey, "A discarded draft reused its previous submission identifier.");
      assert.equal(await rowCount(first.id), 2);
      await reset(student.page); await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, drafts[1]);
      await choose(student.page, third.id, third.subject); await authorizedDraft(student.page, drafts[2]);
    }, [
      { name: "discarded submission observer", run: () => student.page.off("request", captureKey) },
      { name: "archived draft permission route", run: () => probe.dispose() },
      { name: "archived draft conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
    ]);
  });

  await t.test("a temporary batch failure hides and disables a pending draft then restores its authorized caret", async () => {
    await reset(student.page); const current = await make("temporary batch recovery"); await choose(student.page, current.id, current.subject);
    const body = "Keep this private draft in memory through a temporary permission request failure."; const keepDraft = await retainDraftState(student.page, body);
    const summary = await holdResponses(student.page, `**/api/messaging/conversations/${current.id}/summary`, 200);
    const started = performance.now(), trace: unknown[] = [], active = new Set<BrowserRequest>(), decisions: unknown[] = [], ordinals = new WeakMap<BrowserRequest, number>();
    let phase = "prepared", summaryHeld = false, summaryReleased = false, batchReleased = false, passed = false, nextOrdinal = 0, preparedDom: unknown;
    const kind = (request: BrowserRequest) => {
      const path = new URL(request.url()).pathname;
      return path === `/api/messaging/conversations/${current.id}/summary` ? "selected-summary"
        : path === "/api/messaging/draft-access" ? "draft-access" : path === "/api/messaging/sync" ? "sync"
          : path === "/api/messaging/unread-count" ? "unread" : path === "/api/auth/get-session" ? "session" : undefined;
    };
    const record = (value: Record<string, unknown>) => { if (trace.length === 80) trace.shift(); trace.push({ afterMs: Math.round(performance.now() - started), phase, ...value }); };
    const requested = (request: BrowserRequest) => { const category = kind(request); if (category) { ordinals.set(request, ++nextOrdinal); active.add(request); record({ event: "request", ordinal: nextOrdinal, category, method: request.method(), hasSyncCursor: !!request.headers()["x-messaging-sync-cursor"] }); } };
    const responded = (response: import("playwright-core").Response) => { const category = kind(response.request()); if (category) record({ event: "response", ordinal: ordinals.get(response.request()) ?? 0, category, status: response.status() }); };
    const finished = (request: BrowserRequest) => { if (active.delete(request)) record({ event: "finished", ordinal: ordinals.get(request), category: kind(request) }); };
    const failed = (request: BrowserRequest) => { if (active.delete(request)) record({ event: "failed", ordinal: ordinals.get(request), category: kind(request), cancelled: /abort|cancel/i.test(request.failure()?.errorText ?? "") }); };
    student.page.on("request", requested); student.page.on("response", responded); student.page.on("requestfinished", finished); student.page.on("requestfailed", failed);
    const probe = await observeDraftResponses(student.page, { failFirst: true, holdFirst: true, onResult(result) {
      if (decisions.length === 8) decisions.shift(); const decision = result.items.find(item => item.conversationId === current.id);
      decisions.push({ afterMs: Math.round(performance.now() - started), phase, containsCurrent: !!decision, canRead: decision?.canRead, generation: decision?.readAccessGeneration });
    } }); const sends = student.statistics.sendRequests; const firstUnread = student.statistics.unreadRequests;
    const snapshot = () => bounded(student.page.evaluate(({ expectedBody, selectedId }) => ({ selectedMatches: new URL(location.href).searchParams.get("conversation") === selectedId,
      visible: document.visibilityState, focused: document.hasFocus(), checkingDraft: document.body.innerText.includes("Checking draft access"), checkingAccess: document.body.innerText.includes("Checking conversation access"),
      historyRegions: [...document.querySelectorAll('[aria-label="Message history"]')].map(node => ({ painted: node.getClientRects().length > 0, masked: !!node.closest("[inert],[hidden],[aria-hidden='true']"), rows: node.querySelectorAll("li[data-message-id]").length })),
      fields: [...document.querySelectorAll("textarea")].map(input => ({ valueLength: input.value.length, expectedValue: input.value === expectedBody, disabled: input.disabled, readOnly: input.readOnly,
        selectionStart: input.selectionStart, selectionEnd: input.selectionEnd, active: document.activeElement === input, painted: input.getClientRects().length > 0, inertAncestor: !!input.closest("[inert],[hidden],[aria-hidden='true']") })) }), { expectedBody: body, selectedId: current.id }), "The passive pending-draft diagnostic did not finish.", 2_000).catch(() => ({ unavailable: true }));
    await withBrowserCleanup(async () => {
      preparedDom = await snapshot(); phase = "first-invalidation"; await invalidate(); await probe.wait(); assert.equal(probe.failures(), 1);
      await student.page.getByRole("status").filter({ hasText: "Checking draft access…" }).waitFor();
      const editor = student.page.getByRole("textbox", { name: "Write a reply", exact: true });
      assert(await editor.isVisible() && !await editor.isEditable()); await draftAbsent(student.page, [body]);
      assert(await student.page.getByRole("button", { name: "Send reply", exact: true }).isDisabled());
      await student.page.screenshot({ path: resolve(screenshots, "draft-access-pending-desktop.png") });
      phase = "first-batch-release"; batchReleased = true; probe.release(); await until(() => probe.delivered() > 0, "The first authorized batch did not finish while the selected summary remained held."); await summary.wait(); summaryHeld = true;
      await until(() => student.statistics.unreadRequests > firstUnread && student.statistics.active === 0, "The first actual generic access signal did not finish its independent unread reconciliation.");
      assert(!await editor.isEditable()); await draftAbsent(student.page, [body]);
      const secondUnread = student.statistics.unreadRequests; phase = "second-invalidation"; await invalidate();
      await until(() => student.statistics.unreadRequests > secondUnread, "The second actual generic access signal did not reach the browser while its selected summary remained held.");
      phase = "summary-release"; summaryReleased = true; summary.release(); await authorizedDraft(student.page, body); await keepDraft(); phase = "authorized-draft-recovered";
      await until(() => probe.requested() >= 3 && student.statistics.draftActive === 0, "The newer access invalidation lost its trailing authoritative draft batch.");
      assert.equal(student.statistics.sendRequests, sends); assert(probe.requested() <= 4, "A temporary batch failure created unbounded retries.");
      passed = true;
    }, [
      { name: "passive pending-draft qualification diagnostics", run: async () => {
        try {
          if (!passed) {
            const dom = await snapshot();
            const evidence = { phase, elapsedMs: Math.round(performance.now() - started), expectedBodyHash: createHash("sha256").update(body).digest("hex"), summaryHeld, summaryReleased, batchReleased,
              probe: { requested: probe.requested(), attemptedDelivered: probe.delivered(), failures: probe.failures(), held: probe.isHeld() }, preparedDom, dom, statistics: student.statistics,
              active: [...active].map(request => ({ ordinal: ordinals.get(request), category: kind(request) })), decisions, trace };
            console.log("Sanitized pending-draft recovery failure:", JSON.stringify(evidence));
            await writeFile(resolve(screenshots, "pending-draft-recovery-failure.json"), JSON.stringify(evidence, null, 2) + "\n");
          } else console.log("Sanitized pending-draft recovery success:", JSON.stringify({ elapsedMs: Math.round(performance.now() - started), requested: probe.requested(), attemptedDelivered: probe.delivered(), failures: probe.failures(), preparedDom }));
        } catch { console.log("Sanitized pending-draft diagnostic unavailable:", { phase }); }
        finally { student.page.off("request", requested); student.page.off("response", responded); student.page.off("requestfinished", finished); student.page.off("requestfailed", failed); active.clear(); }
      } },
      { name: "temporary draft permission route", run: () => probe.dispose() },
      { name: "temporary selected summary route", run: () => summary.dispose() },
    ]);
  });

  await t.test("independent devices discard only their own revoked draft and sign-out fences every retained body", async () => {
    await reset(student.page); const peer = await environment.signIn("student");
    await withBrowserCleanup(async () => {
    await reset(peer.page);
    const first = await make("independent A"); const second = await make("independent B", "tutor2");
    const values = ["Primary A private fictional draft.", "Other device A private fictional draft.", "Primary B stays local and unchanged.", "Other device B stays local and unchanged."];
    for (const [index, entry] of [student, peer].entries()) { await choose(entry.page, first.id, first.subject); await enterDraft(entry.page, values[index]); await choose(entry.page, second.id, second.subject); await enterDraft(entry.page, values[index + 2]); }
    const denied = [false, false];
    const probes = await Promise.all([student, peer].map((entry, index) => observeDraftResponses(entry.page, { onResult: (result) => { denied[index] ||= result.items.some((item) => item.conversationId === first.id && !item.canRead); } })));
    await withBrowserCleanup(async () => {
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]);
      await until(() => denied.every(Boolean) && probes.every((probe) => probe.delivered() > 0), "Not every independent device validated its local drafts.");
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
      for (const [index, entry] of [student, peer].entries()) { await conversationRow(entry.page, first.id).waitFor(); await choose(entry.page, first.id, first.subject); await authorizedDraft(entry.page, ""); await choose(entry.page, second.id, second.subject); await authorizedDraft(entry.page, values[index + 2]); }
      const held = await holdResponses(student.page, "**/api/auth/sign-out", 200);
      const signedOut = environment.observeSignOut(student.page);
      await withBrowserCleanup(async () => {
        await student.page.locator("header").getByRole("button", { name: "Sign Out", exact: true }).click(); await held.wait(); await draftAbsent(student.page, values);
        held.release(); await signedOut(); await environment.authenticate(student.page, "unrelated"); await workspace(student.page); await draftAbsent(student.page, values);
        assert((await authoritativeDraftAccess(student.context, environment.web.origin, [first.id, second.id])).items.every((item) => !item.canRead && item.readAccessGeneration === null));
        await environment.signOutThroughUi(student.page); await environment.authenticate(student.page, "student"); studentActor = await environment.actor(student.context);
      }, [
        { name: "retained-draft sign-out route", run: () => held.dispose() },
        { name: "retained-draft sign-out completion", run: () => signedOut() },
      ]);
    }, [
      ...probes.map((probe) => ({ name: "independent retained-draft permission route", run: () => probe.dispose() })),
      { name: "independent retained-draft conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
    ]);
    }, [
      { name: "primary retained-draft network", run: () => student.context.setOffline(false) },
      { name: "independent retained-draft context", run: () => peer.context.close() },
      { name: "primary retained-draft account", run: () => environment.restoreAccount(student.page, "student") },
      { name: "primary retained-draft workspace", run: async () => {
        await environment.requireAccount(student.page, "student");
        await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click();
        await student.page.waitForURL(`${environment.web.origin}/dashboard`, { waitUntil: "domcontentloaded" });
      } },
      { name: "primary retained-draft actor", run: async () => { await environment.requireAccount(student.page, "student"); studentActor = await environment.actor(student.context); } },
    ]);
  });

  await t.test("a delayed authorized batch cannot revive a draft erased by a newer confirmed denial", async () => {
    await reset(student.page); const first = await make("stale success A"); const second = await make("stale success B", "tutor2");
    const body = "This discarded private draft must not return with an obsolete authorized batch.";
    const other = "Keep the separate authorized draft after a delayed response.";
    await choose(student.page, first.id, first.subject); await enterDraft(student.page, body); await choose(student.page, second.id, second.subject); await enterDraft(student.page, other);
    const probe = await observeDraftResponses(student.page, { holdFirst: true });
    await withBrowserCleanup(async () => {
      await invalidate(); await probe.wait(); await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]);
      await student.page.goBack();
      await until(async () => new URL(student.page.url()).searchParams.get("conversation") !== first.id && await student.page.getByText("This conversation is no longer available.", { exact: true }).isVisible(), "The fresh selected request did not confirm the newer read denial.");
      probe.release(); await until(() => probe.delivered() > 0, "The delayed actual authorized response did not complete."); await draftAbsent(student.page, [body]);
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
      await conversationRow(student.page, first.id).waitFor(); await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, "");
      await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, other);
    }, [
      { name: "obsolete authorized draft route", run: () => probe.dispose() },
      { name: "obsolete-response conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
    ]);
  });

  await t.test("durable access generations discard drafts across rapid restoration and a fully offline gap", async () => {
    await reset(student.page); const first = await make("generation A"); const second = await make("generation B", "tutor2");
    const body = "Discard this fictional draft even when current access is restored before validation."; const other = "This unrelated authorized draft survives both recovery paths.";
    await choose(student.page, first.id, first.subject); await enterDraft(student.page, body); await choose(student.page, second.id, second.subject); const keepSecond = await retainDraftState(student.page, other);
    const before = await generation(student.context, first.id); let restoredGeneration: string | null = null;
    const probe = await observeDraftResponses(student.page, { holdBeforeFetch: true, onResult: (result) => { const item = result.items.find((entry) => entry.conversationId === first.id); if (item?.canRead) restoredGeneration = item.readAccessGeneration; } });
    await withBrowserCleanup(async () => {
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]); await probe.wait();
      await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]); probe.release();
      await until(() => restoredGeneration !== null && BigInt(restoredGeneration) > BigInt(before) && probe.delivered() > 0, "The restored current-state permission result did not carry the durable revocation generation.");
      await authorizedDraft(student.page, other); await keepSecond(); await conversationRow(student.page, first.id).waitFor(); await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, "");
      await enterDraft(student.page, body); await choose(student.page, second.id, second.subject); const keepOfflineSecond = await retainDraftState(student.page, other);
      const beforeOffline = await generation(student.context, first.id);
      await student.context.setOffline(true); await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 0, "The draft-test session did not go fully offline.");
      await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]); await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
      const afterOffline = await generation(student.context, first.id); assert(BigInt(afterOffline) > BigInt(beforeOffline));
      await student.context.setOffline(false); await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1, "The draft-test session did not reconnect.");
      await authorizedDraft(student.page, other); await keepOfflineSecond(); await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, "");
      assert.equal(await rowCount(first.id), 1);
    }, [
      { name: "offline draft-test browser network", run: () => student.context.setOffline(false) },
      { name: "durable generation draft route", run: () => probe.dispose() },
      { name: "durable generation conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
    ]);
  });

});

test("twenty retained drafts use a minimal bounded batch without ordinary-message or search validation churn", { timeout: 120_000 }, async (t) => {
    const environment = await fixture(t); const student = await environment.signIn("student"); const tutor = await environment.signIn("tutor");
    const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
    t.after(() => { console.log("Sanitized bounded-draft HTTP status counts:", student.statistics.statuses); });
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The bounded-draft sessions did not connect.");
    const receivedBefore = environment.createdEvents.get(environment.members.tutor.userId) ?? 0;
    const make = async (name: string) => {
      const subject = `Draft access ${name}`;
      const result = await repository.createConversation(studentActor, { tutorUserId: environment.members.tutor.userId, subject, initialMessage: "A fictional bounded draft enquiry.", clientMessageId: randomUUID() });
      await repository.advanceReadPosition(studentActor, { conversationId: result.conversation.id, sequence: "1" }); return { id: result.conversation.id, subject };
    };
    const invalidate = async () => {
      const client = await environment.pool.connect();
      try { await client.query("BEGIN"); await publishRealtimeEvent(client, { type: "user.access_changed", userId: environment.members.student.userId }); await client.query("COMMIT"); }
      catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    };
    const conversations: Awaited<ReturnType<typeof make>>[] = [];
    for (let index = 0; index < 20; index++) conversations.push(await make(`bounded ${String(index).padStart(2, "0")}`));
    await until(() => { const diagnostics = environment.service().notifications.dispatcher.getDiagnostics(); return (environment.createdEvents.get(environment.members.tutor.userId) ?? 0) >= receivedBefore + 20 && diagnostics.pending === 0 && diagnostics.active === 0; }, "Fixture creation signals did not finish before retaining the20 measured drafts.");
    await workspace(student.page);
    for (const [index, current] of conversations.entries()) { await choose(student.page, current.id, current.subject); await enterDraft(student.page, `A fictional bounded draft ${index} remains local.`); }
    const probe = await observeDraftResponses(student.page); const before = student.statistics.draftRequests;
    await withBrowserCleanup(async () => {
      await invalidate(); await until(() => probe.delivered() > 0 && student.statistics.draftActive === 0, "The bounded retained-draft permission batch did not complete.");
      assert.equal(student.statistics.maximumDraftBatch, 20); assert(student.statistics.draftRequests - before <= 2); assert(student.statistics.maxDraftActive <= 1 && student.statistics.draftRequestsMinimal);
      const current = conversations.at(-1)!; await authorizedDraft(student.page, "A fictional bounded draft 19 remains local.");
      const stable = student.statistics.draftRequests;
      const searched = student.page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/messaging/conversations" && response.request().headers()["x-messaging-search"] === encodeURIComponent("Draft access bounded"));
      await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("Draft access bounded"); assert.equal((await searched).status(), 200); await conversationRow(student.page, current.id).waitFor();
      const body = "An ordinary incoming message does not validate every retained draft.";
      await repository.sendMessage(tutorActor, { conversationId: current.id, body, clientMessageId: randomUUID() }); await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
      await historyRegion(student.page).evaluate((node) => { node.scrollTop = 0; }); await frames(student.page);
      assert.equal(student.statistics.draftRequests, stable, "Ordinary messages, searches or scrolling triggered retained-draft permission checks.");
      assert(await student.page.evaluate(() => [localStorage, sessionStorage].every((storage) => Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!)).every((value) => !value?.includes("A fictional bounded draft")))), "A local draft was persisted in browser storage.");
      assert(environment.privacy.cookieFree && environment.privacy.minimalEvents);
      await writeFile(resolve(root, "dist/messaging-live-browser/draft-access.json"), `${JSON.stringify({ fictional: true, retainedDraftLimit: 20, maximumBatch: student.statistics.maximumDraftBatch, maximumConcurrentChecks: student.statistics.maxDraftActive, accessEventRequests: student.statistics.draftRequests - before, ordinaryActivityRequests: student.statistics.draftRequests - stable, minimalRequestsAndResponses: student.statistics.draftRequestsMinimal, privateDraftPayloadFields: false }, null, 2)}\n`);
    }, [
      { name: "bounded draft permission route", run: () => probe.dispose() },
    ]);
});
