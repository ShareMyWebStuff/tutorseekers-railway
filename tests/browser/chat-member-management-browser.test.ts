import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { memberManagementBrowserFixture } from "./chat-member-management-browser-fixture";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture";
import { randomUUID } from "node:crypto";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { isRoomTypingChanged, type RoomTypingChanged } from "../../shared/realtime/room-typing-events";
import type { PostingMuteDuration, PostingMuteStatus } from "../../shared/chat-room-posting-mutes";

test("TS-CHAT-015A focused real-browser member management", { timeout: 300_000 }, async t => {
  const f = await memberManagementBrowserFixture(t);
  const signed = { admin: await f.signIn("admin"), owner: await f.signIn("owner"), moderator: await f.signIn("moderator"), member: await f.signIn("member"), unrelated: await f.signIn("unrelated") };
  const api = `/api/chat-rooms/${f.room.id}/members/manage`, route = `/tutor/chat-rooms/${f.room.id}/members`;
  const rows = (page: Page) => page.locator("[data-member-ref]:visible");
  const results: { name: string; elapsedMs: number; status: string }[] = [];
  const scenario = async (name: string, run: () => Promise<void>) => {
    let failure: unknown; const start = performance.now();
    await t.test(name, async () => { try { await run(); } catch (error) { failure = error; await f.diagnose(name.split(" ")[0]).catch(() => undefined); throw error; } });
    results.push({ name, elapsedMs: performance.now() - start, status: failure ? "FAIL" : "PASS" });
    if (failure) throw failure;
  };
  const loaded = async (page: Page) => {
    await page.getByRole("heading", { name: "Manage members", exact: true }).waitFor();
    await page.getByRole("heading", { name: f.room.name, exact: true }).waitFor();
  };
  const observeDialogFocusCleanup = async (page: Page) => {
    // Installed Radix FocusScope dispatches this native cleanup event in a
    // queued unmount callback. Hidden content alone precedes focus restoration.
    await page.getByRole("dialog", { name: "Member details", exact: true }).evaluate(node => {
      Reflect.set(window, "__memberManagementFocusCleanup", false);
      node.addEventListener("focusScope.autoFocusOnUnmount", () => Reflect.set(window, "__memberManagementFocusCleanup", true), { once: true });
    });
  };
  const dialogFocusCleanup = (page: Page) => untilTutor(() => page.evaluate(() => Reflect.get(window, "__memberManagementFocusCleanup") === true),
    "The actual dialog focus cleanup event did not complete.");
  const sessionReadinessRetries: { path: string; attempt: number; status: number; retryAfter: string | null }[] = [];
  const open = async (page: Page, path = route) => {
    let limited: import("playwright-core").Response | undefined;
    const received = (response: import("playwright-core").Response) => {
      if (new URL(response.url()).pathname === "/api/auth/get-session" && response.request().method() === "GET" && response.status() === 429) limited = response;
    };
    page.on("response", received);
    try {
      await page.bringToFront(); await page.goto(f.web.origin + path);
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await loaded(page); return; }
        catch (error) {
          if (!limited || attempt === 2) throw error;
          await page.getByRole("status").filter({ hasText: "We couldn't check your session just now." }).waitFor();
          assert.equal(await rows(page).count(), 0, "A temporary session failure must conceal the previous member page.");
          const response = limited; limited = undefined;
          sessionReadinessRetries.push({ path, attempt: attempt + 1, status: response.status(), retryAfter: response.headers()["retry-after"] ?? response.headers()["x-retry-after"] ?? null });
          await honourTutorRetryAfter(response);
          await page.reload({ waitUntil: "domcontentloaded" });
        }
      }
    } finally {
      page.off("response", received);
      await writeFile(resolve(f.evidence, "observed-session-recovery.json"), JSON.stringify({ maximumRetriesPerNavigation: 2, retries: sessionReadinessRetries }, null, 2) + "\n");
    }
  };
  const apply = async (page: Page) => {
    const response = page.waitForResponse(value => new URL(value.url()).pathname === api && value.request().method() === "GET" && value.status() === 200);
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    assert.equal(await (await response).finished(), null); await loaded(page);
  };
  const rateLimit = { status: 429, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", "Retry-After": "2" },
    body: JSON.stringify({ ok: false, error: { code: "RATE_LIMITED", message: "A controlled member-management rate limit." } }) };
  const noFalseLoading = async (page: Page) => assert.equal(await page.getByRole("status").filter({ hasText: /^Loading current member information/ }).count(), 0,
    "Waiting for Retry-After must not claim that an HTTP request is loading.");
  await scenario("015E1 initial dashboard 429 recovers automatically and coalesces refreshes without an early or duplicate read", async () => {
    const page = signed.owner.page; let requests = 0, limitedAt = 0;
    const started: number[] = [], target = (url: URL) => url.origin === f.web.origin && url.pathname === api;
    const phases: { phase: string; elapsedMs: number; focused: boolean; visibility: string; visibleMembers: number; alerts: string[] }[] = [];
    const authResponses: { elapsedMs: number; status: number; retryAfter: string | null }[] = [];
    const record = async (phase: string) => phases.push({ phase, elapsedMs: performance.now() - limitedAt,
      ...await page.evaluate(() => ({ focused: document.hasFocus(), visibility: document.visibilityState })),
      visibleMembers: await rows(page).count(), alerts: await page.getByRole("alert").allTextContents() });
    const received = (response: import("playwright-core").Response) => {
      if (new URL(response.url()).pathname === "/api/auth/get-session") authResponses.push({ elapsedMs: performance.now() - limitedAt,
        status: response.status(), retryAfter: response.headers()["retry-after"] ?? response.headers()["x-retry-after"] ?? null });
    };
    const handler = async (intercept: import("playwright-core").Route) => {
      if (intercept.request().method() !== "GET") { await intercept.continue(); return; }
      requests++;
      if (requests === 1) { limitedAt = performance.now(); await intercept.fulfill(rateLimit); }
      else { started.push(performance.now() - limitedAt); await intercept.continue(); }
    };
    await page.route(target, handler); page.on("response", received);
    try {
      await page.bringToFront(); await page.goto(f.web.origin + route);
      await page.getByRole("heading", { name: "Manage members", exact: true }).waitFor();
      await page.getByRole("alert").filter({ hasText: /rate limited/i }).waitFor();
      await noFalseLoading(page); await record("initial-rate-limit");
      const recovered = page.waitForResponse(value => new URL(value.url()).pathname === api && value.request().method() === "GET" && value.status() === 200);
      // The global security boundary deliberately reloads the page on focus.
      // Retained-controller suspend/resume is covered deterministically; this
      // browser case measures natural recovery and real refresh coalescing.
      for (let index = 0; index < 3; index++) await page.getByRole("button", { name: "Refresh members", exact: true }).click();
      await record("refreshes-coalesced");
      if (performance.now() - limitedAt < 2_000) {
        assert.equal(requests, 1, "Refresh must retain the server's cooldown rather than issue an early read.");
        assert.equal(await rows(page).count(), 0); await noFalseLoading(page);
      }
      assert.equal(await (await recovered).finished(), null); await loaded(page);
      assert.equal(await rows(page).count(), 25); assert.equal(requests, 2); await noFalseLoading(page); await record("recovered");
      assert(started.every(elapsed => elapsed >= 2_000), `A resumed dashboard read preceded Retry-After: ${JSON.stringify(started)}`);
    } finally {
      await writeFile(resolve(f.evidence, "015E1-rate-limit-recovery.json"), JSON.stringify({ cooldownInteraction: "three-explicit-refresh-clicks", requests, retryAfterMs: 2_000, recoveryReadDelayMs: started, phases, authResponses }, null, 2) + "\n");
      page.off("response", received); await page.unroute(target, handler);
    }
  });
  await scenario("015E2 a filter submitted after detail 429 hides stale results and recovers with accurate mute terminology", async () => {
    const page = signed.owner.page; await open(page); let limitedAt = 0, injected = false;
    await rows(page).first().waitFor();
    const listReads: { elapsedMs: number; status: string | null; search: string | null }[] = [];
    const target = (url: URL) => url.origin === f.web.origin && url.pathname === api;
    const detailTarget = (url: URL) => url.origin === f.web.origin && url.pathname.startsWith(api + "/") && url.pathname.endsWith("/actions");
    const handler = async (intercept: import("playwright-core").Route) => {
      const address = new URL(intercept.request().url());
      listReads.push({ elapsedMs: performance.now() - limitedAt, status: address.searchParams.get("status"), search: address.searchParams.get("search") });
      await intercept.continue();
    };
    const detailHandler = async (intercept: import("playwright-core").Route) => {
      if (!injected && intercept.request().method() === "GET") { injected = true; limitedAt = performance.now(); await intercept.fulfill(rateLimit); }
      else await intercept.continue();
    };
    await page.route(target, handler); await page.route(detailTarget, detailHandler);
    try {
      const failed = page.waitForResponse(value => detailTarget(new URL(value.url())) && value.status() === 429);
      await page.getByRole("button", { name: "View details for Avery Active Member", exact: true }).click(); await failed;
      const dialog = page.getByRole("dialog", { name: "Member details", exact: true });
      await dialog.getByText("Member details could not be loaded.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Close member details", exact: true }).click(); await dialog.waitFor({ state: "hidden" });
      await page.getByRole("alert").filter({ hasText: /rate limited/i }).waitFor();
      await page.getByRole("searchbox", { name: "Search members", exact: true }).fill("Page Member 03");
      await page.getByRole("combobox", { name: "Membership status", exact: true }).selectOption("banned");
      const recovered = page.waitForResponse(value => new URL(value.url()).pathname === api && value.status() === 200);
      await page.getByRole("button", { name: "Apply filters", exact: true }).click();
      assert.equal(new URL(page.url()).searchParams.get("status"), "banned");
      assert.equal(new URL(page.url()).searchParams.get("search"), "Page Member 03");
      assert.equal(await rows(page).count(), 0); assert.equal(await page.getByText("Avery Active Member", { exact: true }).count(), 0);
      assert.equal(await page.locator('dl[aria-label="Filtered visible membership summary"]:visible').count(), 0);
      assert.equal(await page.getByRole("navigation", { name: "Member pages", exact: true }).count(), 0);
      assert.equal(await page.getByRole("button", { name: /^View details/ }).count(), 0);
      await page.getByRole("alert").filter({ hasText: /rate limited/i }).waitFor(); await noFalseLoading(page);
      assert.equal(listReads.length, 0, "Changing filters must not bypass an active detail cooldown.");
      assert.equal(await (await recovered).finished(), null); await loaded(page);
      assert.equal(listReads.length, 1, JSON.stringify(listReads)); assert.equal(listReads[0].status, "banned"); assert.equal(listReads[0].search, "Page Member 03");
      assert(listReads[0].elapsedMs >= 2_000, `The filtered read preceded Retry-After: ${JSON.stringify(listReads)}`);
      assert.equal(await rows(page).count(), 1); await rows(page).getByText("Page Member 03", { exact: true }).waitFor();
      assert.equal(await rows(page).getByText("Banned", { exact: true }).count(), 1);
      assert.equal(await page.getByRole("columnheader", { name: "Posting mute", exact: true }).count(), 1);
      assert.equal(await rows(page).getByText("No active mute", { exact: true }).count(), 1);
      assert.equal(await rows(page).getByText(/^(Allowed|Posting allowed)$/).count(), 0);
      await page.setViewportSize({ width: 375, height: 812 });
      assert.equal(await rows(page).locator("dt").filter({ hasText: /^Posting mute$/ }).count(), 1);
      assert.equal(await rows(page).getByText("No active mute", { exact: true }).count(), 1);
      await page.getByRole("button", { name: "View details for Page Member 03", exact: true }).click();
      await dialog.getByText("No active mute", { exact: true }).waitFor();
      assert.equal(await dialog.locator("dt").filter({ hasText: /^Posting mute$/ }).count(), 1);
      assert.equal(await dialog.getByText(/^(Allowed|Posting allowed)$/).count(), 0);
      await page.getByRole("button", { name: "Close member details", exact: true }).click(); await dialog.waitFor({ state: "hidden" });
      await writeFile(resolve(f.evidence, "015E2-filter-recovery.json"), JSON.stringify({ retryAfterMs: 2_000, listReads, staleResultsConcealed: true, desktopMobileAndDetailMuteLabels: true }, null, 2) + "\n");
    } finally { await page.setViewportSize({ width: 1440, height: 1000 }); await page.unroute(target, handler); await page.unroute(detailTarget, detailHandler); }
  });
  await scenario("015E3 authority revoked during rate-limit recovery cannot restore protected member data", async () => {
    const page = signed.moderator.page; await open(page, `/chat-rooms/${f.room.id}/members/manage`);
    let injected = false, demoted = false;
    const target = (url: URL) => url.origin === f.web.origin && url.pathname.startsWith(api + "/") && url.pathname.endsWith("/actions");
    const handler = async (intercept: import("playwright-core").Route) => {
      if (!injected && intercept.request().method() === "GET") { injected = true; await intercept.fulfill(rateLimit); }
      else await intercept.continue();
    };
    await page.route(target, handler);
    try {
      const failed = page.waitForResponse(value => target(new URL(value.url())) && value.status() === 429);
      await page.getByRole("button", { name: "View details for Avery Active Member", exact: true }).click(); await failed;
      const dialog = page.getByRole("dialog", { name: "Member details", exact: true });
      await dialog.getByText("Member details could not be loaded.", { exact: true }).waitFor();
      const current = await f.repository.getMembershipForManagement(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId });
      await f.repository.changeMembership(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "member" }); demoted = true;
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("heading", { name: "Member management is unavailable", exact: true }).waitFor();
      assert.equal(await rows(page).count(), 0); assert.equal(await page.getByText("Avery Active Member", { exact: true }).count(), 0);
      assert.equal(await page.getByRole("button", { name: /^View details/ }).count(), 0);
      const response = await f.request(signed.moderator.context, api); assert([403, 404].includes(response.status()));
    } finally {
      await page.unroute(target, handler);
      if (demoted) {
        const current = await f.repository.getMembershipForManagement(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId });
        await f.repository.changeMembership(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" });
      }
    }
  });
  await scenario("A authorized navigation and bounded dashboard metadata", async () => {
    for (const [key, path] of [["admin", `/admin/chat-rooms/${f.room.id}`], ["owner", `/tutor/chat-rooms/${f.room.id}`], ["moderator", `/chat-rooms/${f.room.id}/chat`]] as const) {
      const page = signed[key].page; await page.bringToFront(); await page.goto(f.web.origin + path);
      const link = page.getByRole("link", { name: "Manage members", exact: true }); await link.waitFor(); await link.click(); await loaded(page);
      await rows(page).first().waitFor();
      assert.equal(await rows(page).count(), 25);
      assert((await page.locator("body").textContent())?.includes("Membership capacity: 100"));
      assert.equal(await page.getByRole("button", { name: /^(Remove|Ban|Reinstate|Mute|Promote|Demote) / }).count(), 0);
    }
  });
  await scenario("B ordinary and unrelated accounts have neither navigation nor direct access", async () => {
    const page = signed.member.page; await page.bringToFront(); await page.goto(f.web.origin + `/chat-rooms/${f.room.id}/chat`);
    await page.getByRole("region", { name: "Room message history", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Manage members", exact: true }).count(), 0);
    for (const key of ["member", "unrelated"] as const) {
      const response = await f.request(signed[key].context, api); assert([403, 404].includes(response.status()));
      const body = await response.json(); assert.equal(body.ok, false); assert.equal(body.page, undefined);
    }
    const crossRoom = await f.request(signed.owner.context, `/api/chat-rooms/${f.unrelatedRoom.id}/members/manage`);
    assert([403, 404].includes(crossRoom.status()));
    const anonymous = await f.browser.newContext();
    try { const response = await anonymous.request.get(f.web.origin + api); assert.equal(response.status(), 401); }
    finally { await anonymous.close(); }
  });
  await scenario("C submitted search, state and role filters preserve deterministic pagination", async () => {
    const page = signed.owner.page; await open(page);
    let requests = 0;
    const observed = (request: import("playwright-core").Request) => { if (new URL(request.url()).pathname === api) requests++; };
    page.on("request", observed);
    try {
      const before = requests; await page.getByRole("searchbox", { name: "Search members", exact: true }).fill("pAgE");
      await page.evaluate(() => new Promise<void>(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
      assert.equal(requests, before, "Typing a filter must not issue a database search.");
      await page.getByRole("combobox", { name: "Membership status", exact: true }).selectOption("active");
      await page.getByRole("combobox", { name: "Room role", exact: true }).selectOption("member"); await apply(page);
      assert.equal(await rows(page).count(), 25); assert((await page.locator("body").textContent())?.includes("26 members match these filters"));
      const firstNames = await rows(page).locator("th[scope=row],h3").allTextContents();
      const next = page.waitForResponse(value => new URL(value.url()).pathname === api && new URL(value.url()).searchParams.has("cursor") && value.status() === 200);
      await page.getByRole("button", { name: "Next member page", exact: true }).click(); await next; await loaded(page);
      assert.equal(await rows(page).count(), 1); assert(!firstNames.includes((await rows(page).locator("th[scope=row],h3").allTextContents())[0]));
      const address = new URL(page.url()); assert.equal(address.searchParams.get("search"), "pAgE"); assert.equal(address.searchParams.get("status"), "active"); assert.equal(address.searchParams.get("role"), "member");
      await page.getByRole("searchbox", { name: "Search members", exact: true }).fill("Page Member 03");
      await page.getByRole("combobox", { name: "Membership status", exact: true }).selectOption("banned"); await apply(page);
      assert.equal(await rows(page).count(), 1); assert.equal(new URL(page.url()).searchParams.has("cursor"), false);
      const response = await f.request(signed.owner.context, api + "?search=Page%20Member%2003&status=banned"); assert.equal(response.status(), 200);
      assert.match(response.headers()["cache-control"], /private/); assert.match(response.headers()["cache-control"], /no-store/);
      const payload = await response.json(); assert(!/"(?:identityId|userId|sessionId|email|lastReadSequence|historyStartSequence|notificationPreferences|reporterIdentityId|protectedText)"/.test(JSON.stringify(payload)));
    } finally { page.off("request", observed); }
  });
  await scenario("D keyboard details preserve filters, conceal higher authority and restore focus", async () => {
    const page = signed.owner.page, trigger = page.getByRole("button", { name: "View details for Page Member 03", exact: true });
    await trigger.focus(); await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Member details", exact: true }); await dialog.waitFor();
    await dialog.getByText("Page Member 03", { exact: true }).waitFor();
    assert((await dialog.textContent())?.includes("A higher-authority restriction applies"));
    assert.equal(await dialog.getByRole("region", { name: "Permitted restriction metadata", exact: true }).count(), 0);
    await page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement)));
    await observeDialogFocusCleanup(page); await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" }); await dialogFocusCleanup(page);
    assert(await trigger.evaluate(node => node === document.activeElement));
    assert.equal(await page.getByRole("searchbox", { name: "Search members", exact: true }).inputValue(), "Page Member 03");
    assert.equal(await page.getByRole("combobox", { name: "Membership status", exact: true }).inputValue(), "banned");
  });
  await scenario("E responsive mobile layout, text statuses and dialog keyboard containment", async () => {
    const page = signed.owner.page; await open(page); await page.setViewportSize({ width: 375, height: 812 });
    const list = page.getByRole("list", { name: "Permitted room members", exact: true }); await list.waitFor();
    assert.equal(await rows(page).count(), 25);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
    const trigger = page.getByRole("button", { name: "View details for Avery Active Member", exact: true }); await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Member details", exact: true }); await dialog.getByText("Avery Active Member", { exact: true }).waitFor();
    assert((await dialog.textContent())?.includes("Active"));
    for (let index = 0; index < 4; index++) { await page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement))); }
    assert(await dialog.evaluate(node => node.getBoundingClientRect().right <= innerWidth + 1 && node.getBoundingClientRect().left >= -1));
    await observeDialogFocusCleanup(page); await page.getByRole("button", { name: "Close member details", exact: true }).click(); await dialog.waitFor({ state: "hidden" }); await dialogFocusCleanup(page);
    assert(await trigger.evaluate(node => node === document.activeElement));
    await page.screenshot({ path: resolve(f.evidence, "mobile-members.png"), fullPage: true }); await page.setViewportSize({ width: 1440, height: 1000 });
  });
  await scenario("F temporary read failure conceals stale members and explicit retry restores current data", async () => {
    const page = signed.owner.page; let injected = false;
    const target = (url: URL) => url.origin === f.web.origin && url.pathname === api;
    const handler = async (route: import("playwright-core").Route) => {
      if (!injected) { injected = true; await route.fulfill({ status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" }, body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "A controlled temporary read failure." } }) }); }
      else await route.continue();
    };
    await page.route(target, handler);
    try {
      const failed = page.waitForResponse(value => new URL(value.url()).pathname === api && value.status() === 503);
      await page.getByRole("button", { name: "Refresh members", exact: true }).click(); await failed;
      await page.getByRole("alert").filter({ hasText: "We couldn’t check member access" }).waitFor();
      assert.equal(await rows(page).count(), 0); assert.equal(await page.getByText("Avery Active Member", { exact: true }).count(), 0);
      const refreshed = page.waitForResponse(value => new URL(value.url()).pathname === api && value.status() === 200);
      await page.getByRole("button", { name: "Refresh members", exact: true }).click(); await refreshed; await loaded(page); assert.equal(await rows(page).count(), 25);
    } finally { await page.unroute(target, handler); }
  });
  await scenario("G an older actual search response cannot replace a newer result", async () => {
    const page = signed.owner.page; let release!: () => void, oldCaptured = false, oldSettled = false;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const target = (url: URL) => url.origin === f.web.origin && url.pathname === api;
    const handler = async (route: import("playwright-core").Route) => {
      if (new URL(route.request().url()).searchParams.get("search") !== "Page Member 00") { await route.continue(); return; }
      const response = await route.fetch(); assert.equal(response.status(), 200); oldCaptured = true; await gate;
      try { await route.fulfill({ response }); }
      catch (error) { if (!route.request().failure()?.errorText.includes("ERR_ABORTED")) throw error; }
      finally { oldSettled = true; }
    };
    await page.route(target, handler);
    try {
      await page.getByRole("searchbox", { name: "Search members", exact: true }).fill("Page Member 00");
      await page.getByRole("button", { name: "Apply filters", exact: true }).click();
      await untilTutor(() => oldCaptured, "The controlled older search did not finish its actual authorized server response.");
      await page.getByRole("searchbox", { name: "Search members", exact: true }).fill("Page Member 29"); await apply(page);
      assert.equal(await rows(page).count(), 1); assert((await rows(page).textContent())?.includes("Page Member 29"));
      release(); await untilTutor(() => oldSettled, "The controlled older response did not settle after release.");
      await page.evaluate(() => new Promise<void>(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
      assert((await rows(page).textContent())?.includes("Page Member 29")); assert.equal(await page.getByText("Page Member 00", { exact: true }).count(), 0);
    } finally { release(); await page.unroute(target, handler); }
  });
  const actionApi = `/api/chat-rooms/${f.actionRoom.id}/members/manage`;
  const actionTarget = "Avery Active Member";
  const actionMembership = async () => (await f.pool.query<{ membershipStatus: string; membershipRole: string; generation: string }>(`SELECT "membershipStatus","membershipRole","membershipGeneration"::text AS generation FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [f.actionRoom.id, f.members.member.identityId])).rows[0];
  const openActions = async (key: "owner" | "admin" | "moderator") => {
    const page = signed[key].page;
    const path = key === "admin" ? `/admin/chat-rooms/${f.actionRoom.id}/members` : key === "owner" ? `/tutor/chat-rooms/${f.actionRoom.id}/members` : `/chat-rooms/${f.actionRoom.id}/members/manage`;
    await page.bringToFront(); await page.goto(f.web.origin + path);
    await page.getByRole("heading", { name: f.actionRoom.name, exact: true }).waitFor();
    await page.getByRole("button", { name: `View details for ${actionTarget}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Member details", exact: true }); await dialog.getByText(actionTarget, { exact: true }).waitFor();
    return page;
  };
  const confirmAction = async (page: Page, label: "Remove member" | "Restrict member" | "Ban member" | "Clear restriction" | "Reinstate member", reason = "administrative_correction") => {
    await page.getByRole("button", { name: new RegExp(`^${label}(?:$| )`) }).click();
    await page.getByRole("dialog", { name: `${label}?`, exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Moderation reason", exact: true }).selectOption(reason);
    await page.getByRole("textbox", { name: "Additional information", exact: true }).fill("Fictional protected membership moderation reason.");
    await page.getByRole("checkbox", { name: "I confirm this membership action", exact: true }).check();
    const saved = page.waitForResponse(value => new URL(value.url()).pathname.startsWith(actionApi + "/") && new URL(value.url()).pathname.endsWith("/actions") && value.request().method() === "POST" && value.status() === 200);
    await page.getByRole("button", { name: label, exact: true }).click();
    const response = await saved; assert.equal(await response.finished(), null);
    const payload = await response.json(); assert.equal(payload.ok, true); assert.equal(payload.result.idempotent, false);
    assert(!JSON.stringify(payload).includes("Fictional protected membership moderation reason"));
    await page.getByRole("dialog", { name: "Member details", exact: true }).waitFor();
    return payload.result;
  };
  await scenario("J membership confirmation cancellation and invalid Other reasons preserve current membership", async () => {
    const page = await openActions("owner"), before = await actionMembership();
    await page.getByRole("button", { name: "Remove member", exact: true }).click();
    await page.getByRole("dialog", { name: "Remove member?", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Moderation reason", exact: true }).selectOption("other");
    await page.getByRole("checkbox", { name: "I confirm this membership action", exact: true }).check();
    let submissions = 0;
    const submitted = (request: import("playwright-core").Request) => { if (request.method() === "POST" && new URL(request.url()).pathname.startsWith(actionApi + "/")) submissions++; };
    page.on("request", submitted);
    try {
      const save = page.getByRole("button", { name: "Remove member", exact: true });
      if (await save.isEnabled()) await save.click();
      assert.equal(submissions, 0, "Invalid Other reason must never reach a mutation request.");
      assert.deepEqual(await actionMembership(), before);
      await page.getByRole("button", { name: "Cancel moderation", exact: true }).click();
      await page.getByRole("dialog", { name: "Member details", exact: true }).waitFor();
      assert.deepEqual(await actionMembership(), before);
    } finally { page.off("request", submitted); }
  });
  await scenario("K tutor removal updates persisted state and access, then authorized reinstatement creates a fresh admission", async () => {
    const page = signed.owner.page, before = await actionMembership(), context = await f.messageContext("member", f.actionRoom.id);
    const removed = await confirmAction(page, "Remove member"); assert.equal(removed.outcome, "removed");
    assert.equal((await actionMembership()).membershipStatus, "removed");
    assert(BigInt((await actionMembership()).generation) > BigInt(before.generation));
    await page.getByRole("dialog").getByText("Removed", { exact: true }).first().waitFor();
    const denied = await f.request(signed.member.context, `/api/chat-rooms/${f.actionRoom.id}/messages`, { "X-Chat-Context": context }); assert([403, 404].includes(denied.status()));
    const restored = await confirmAction(page, "Reinstate member"); assert.equal(restored.outcome, "reinstated");
    assert.equal((await actionMembership()).membershipStatus, "active"); assert.equal((await actionMembership()).membershipRole, "member");
    const original = (await f.pool.query<{ body: string }>('SELECT body FROM chat_room_message WHERE id=$1', [f.retainedActionMessage.message.id])).rows[0];
    assert.equal(original.body, "Fictional immutable message preserved through membership moderation.");
    const summary = await f.request(signed.owner.context, actionApi); assert.equal(summary.status(), 200);
    const body = await summary.json(); assert.equal(body.page.summary.active, 3); assert.equal(body.page.summary.removed, 0);
  });
  await scenario("L canonical membership restriction denies access and administrator reinstatement preserves ordinary membership", async () => {
    const context = await f.messageContext("member", f.actionRoom.id), owner = await openActions("owner"), restricted = await confirmAction(owner, "Restrict member");
    assert.equal(restricted.outcome, "restricted"); assert.equal((await actionMembership()).membershipStatus, "restricted");
    assert([403, 404].includes((await f.request(signed.member.context, `/api/chat-rooms/${f.actionRoom.id}/messages`, { "X-Chat-Context": context })).status()));
    const admin = await openActions("admin"), restored = await confirmAction(admin, "Reinstate member");
    assert.equal(restored.outcome, "reinstated"); assert.equal((await actionMembership()).membershipStatus, "active");
  });
  await scenario("M a room ban preserves unrelated access and lower moderators cannot clear its higher authority", async () => {
    const owner = await openActions("owner"), banned = await confirmAction(owner, "Ban member");
    assert.equal(banned.outcome, "banned"); assert.equal((await actionMembership()).membershipStatus, "banned");
    const lower = await openActions("moderator");
    await lower.getByRole("button", { name: "Review restrictions", exact: true }).click();
    await lower.getByText(/higher-authority restriction applies/i).first().waitFor();
    assert.equal(await lower.getByRole("button", { name: /^(Clear restriction|Reinstate member)/ }).count(), 0);
    assert.equal(await lower.getByText("Fictional protected membership moderation reason.", { exact: true }).count(), 0);
    const original = await f.repository.getMembership(f.members.member.actor, { roomId: f.room.id }); assert(original); assert.equal(original.membershipStatus, "active");
    const admin = await openActions("admin"), restored = await confirmAction(admin, "Reinstate member");
    assert.equal(restored.outcome, "reinstated"); assert.equal((await actionMembership()).membershipStatus, "active");
  });
  await scenario("N stale confirmation conflicts without repeating an action or overwriting the newer restriction", async () => {
    const page = await openActions("owner");
    await page.getByRole("button", { name: "Remove member", exact: true }).click();
    await page.getByRole("dialog", { name: "Remove member?", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "Moderation reason", exact: true }).selectOption("administrative_correction");
    await page.getByRole("checkbox", { name: "I confirm this membership action", exact: true }).check();
    const current = await f.repository.getMembershipForManagement(f.members.admin.actor, { roomId: f.actionRoom.id, userId: f.members.member.userId });
    await f.repository.changeMembership(f.members.admin.actor, { roomId: f.actionRoom.id, userId: f.members.member.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "restricted" });
    let submissions = 0;
    const observed = (request: import("playwright-core").Request) => { if (request.method() === "POST" && new URL(request.url()).pathname.startsWith(actionApi + "/")) submissions++; };
    page.on("request", observed);
    try {
      const changed = page.waitForResponse(value => new URL(value.url()).pathname.startsWith(actionApi + "/") && value.request().method() === "POST" && value.status() === 409);
      await page.getByRole("button", { name: "Remove member", exact: true }).click(); await changed;
      await page.getByText(/This membership has changed since you opened it/).waitFor();
      assert.equal(submissions, 1); assert.equal((await actionMembership()).membershipStatus, "restricted");
    } finally { page.off("request", observed); }
    const admin = await openActions("admin"); await confirmAction(admin, "Reinstate member");
  });
  await scenario("O mobile membership confirmations preserve keyboard focus and explicit destructive confirmation", async () => {
    const page = signed.owner.page; await page.bringToFront(); await page.setViewportSize({ width: 375, height: 812 }); await openActions("owner");
    await page.getByRole("button", { name: "Ban member", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Ban member?", exact: true }); await dialog.waitFor();
    assert(await dialog.evaluate(node => node.getBoundingClientRect().left >= -1 && node.getBoundingClientRect().right <= innerWidth + 1));
    for (let index = 0; index < 4; index++) { await page.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement))); }
    await page.getByRole("button", { name: "Cancel moderation", exact: true }).click();
    await page.getByRole("dialog", { name: "Member details", exact: true }).waitFor();
    assert.equal((await actionMembership()).membershipStatus, "active");
    assert(await page.getByRole("button", { name: "Ban member", exact: true }).evaluate(node => node === document.activeElement));
    await confirmAction(page, "Ban member"); assert.equal((await actionMembership()).membershipStatus, "banned");
    const admin = await openActions("admin"); await confirmAction(admin, "Reinstate member");
    await page.setViewportSize({ width: 1440, height: 1000 });
  });
  const typingFrames = new Map<Page, RoomTypingChanged>(), postingStates = new Map<Page, PostingMuteStatus>(), messageContexts = new Map<Page, string>();
  const observedPages = new Set<Page>();
  const observePosting = (page: Page) => {
    if (observedPages.has(page)) return; observedPages.add(page);
    page.on("websocket", socket => socket.on("framereceived", frame => {
      if (typeof frame.payload !== "string" || !frame.payload.startsWith("42[")) return;
      try { const event: unknown = JSON.parse(frame.payload.slice(2)); if (Array.isArray(event) && event[0] === "chat:room:typing-changed" && isRoomTypingChanged(event[1])) typingFrames.set(page, event[1]); }
      catch { /* Unrelated protocol frames are not activity evidence. */ }
    }));
    page.on("request", request => {
      const path = new URL(request.url()).pathname, base = `/api/chat-rooms/${f.actionRoom.id}/messages`;
      if (path === base || path.startsWith(base + "/")) {
        const context = request.headers()["x-chat-context"]; if (context) messageContexts.set(page, context);
      }
    });
    page.on("response", response => {
      if (!new URL(response.url()).pathname.startsWith(`/api/chat-rooms/${f.actionRoom.id}/messages`) || response.status() !== 200) return;
      void response.json().then(body => {
        const room = body.page?.room ?? body.result?.room ?? body.result?.page?.room;
        if (room?.postingMute) postingStates.set(page, room.postingMute);
      }).catch(() => undefined);
    });
  };
  const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
  const readingPosition = (page: Page) => history(page).evaluate(element => {
    const bounds = element.getBoundingClientRect(), anchor = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().bottom > bounds.top + 3);
    return { scrollTop: element.scrollTop, height: bounds.height, anchorId: anchor?.dataset.messageId ?? null, anchorTop: anchor ? anchor.getBoundingClientRect().top - bounds.top : null };
  });
  const openConversation = async (page: Page) => {
    observePosting(page); await page.bringToFront(); await page.goto(f.web.origin + `/chat-rooms/${f.actionRoom.id}/chat`);
    await history(page).waitFor(); await page.getByText("Live updates connected", { exact: true }).waitFor();
    await untilTutor(() => typingFrames.get(page)?.roomId === f.actionRoom.id, "The current conversation did not receive authoritative typing permission.");
  };
  const postingAction = async (page: Page, label: "Mute posting" | "Extend posting mute" | "Unmute posting", duration?: PostingMuteDuration, authority?: string) => {
    const button = page.getByRole("button", { name: authority ? new RegExp(`^${label}.*${authority}`) : new RegExp(`^${label}(?:$| )`) }).first();
    await button.click(); await page.getByRole("dialog", { name: `${label}?`, exact: true }).waitFor();
    if (duration) await page.getByRole("combobox", { name: "Mute duration", exact: true }).selectOption(duration);
    await page.getByRole("combobox", { name: "Moderation reason", exact: true }).selectOption("administrative_correction");
    await page.getByRole("textbox", { name: "Additional information", exact: true }).fill("Fictional protected posting reason, never participant content.");
    await page.getByRole("checkbox", { name: "I confirm this posting action", exact: true }).check();
    const saved = page.waitForResponse(value => new URL(value.url()).pathname.startsWith(actionApi + "/") && new URL(value.url()).pathname.endsWith("/posting-mutes") && value.request().method() === "POST");
    await page.getByRole("button", { name: label, exact: true }).click();
    const response = await saved; assert.equal(response.status(), 200); const body = await response.json(); assert.equal(body.ok, true);
    assert(!JSON.stringify(body).includes("Fictional protected posting reason"));
    await page.getByRole("dialog", { name: "Member details", exact: true }).waitFor(); return body.result;
  };
  const reloadIndefinitelyMutedParticipant = async (page: Page) => {
    const notice = page.locator("[data-room-posting-status]").filter({ hasText: /until a moderator restores/ });
    for (let attempt = 0; attempt < 3; attempt++) {
      let rateLimited: import("playwright-core").Response | undefined;
      const observed = (response: import("playwright-core").Response) => {
        if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) rateLimited ??= response;
      };
      page.on("response", observed);
      try {
        await page.reload();
        await untilTutor(async () => !!rateLimited || await notice.isVisible(), "The refreshed participant did not establish current muted authority.");
        if (await notice.isVisible()) return;
        assert(rateLimited && attempt < 2, "The bounded observed session rate-limit recovery budget was exhausted.");
        const retryAfter = Number(rateLimited.headers()["retry-after"] ?? rateLimited.headers()["x-retry-after"]);
        await honourTutorRetryAfter(rateLimited);
        f.diagnostics.sessionQuotaRetries++; f.diagnostics.maximumSessionRetryAfterSeconds = Math.max(f.diagnostics.maximumSessionRetryAfterSeconds, retryAfter);
      } finally { page.off("response", observed); }
    }
    assert.fail("Indefinite posting authority was not restored after the bounded authenticated reload checks.");
  };
  let secondTab: Page, ownerConversation: Page;
  const preservedDraft = "A fictional draft preserved through posting restriction and recovery.";
  await scenario("P temporary posting mute preserves reading, drafts, occupancy and incoming delivery across two authenticated tabs", async () => {
    const privacy = createAccountPrivacyRepository(f.pool);
    for (const key of ["owner", "member"] as const) {
      const current = await privacy.getV4(f.members[key].actor);
      await privacy.updateV4(f.members[key].actor, { version: current.version, shareRoomPresence: true, shareRoomTyping: true });
    }
    const ownerMembership = await f.repository.getMembershipForManagement(f.members.admin.actor, { roomId: f.actionRoom.id, userId: f.members.owner.userId });
    for (let index = 0; index < 12; index++) await f.repository.persistMessage(f.members.owner.actor, { roomId: f.actionRoom.id, expectedGeneration: ownerMembership.membershipGeneration,
      body: `Preserved posting history ${index}: ${"Fictional lesson material. ".repeat(10)}` });
    secondTab = await signed.member.context.newPage(); ownerConversation = await signed.owner.context.newPage();
    for (const page of [secondTab, ownerConversation]) { page.on("pageerror", () => f.diagnostics.browserErrors++); page.on("crash", () => f.diagnostics.browserCrashes++); }
    await openConversation(ownerConversation); await openConversation(secondTab); const member = signed.member.page; await openConversation(member);
    await untilTutor(() => typingFrames.get(member)?.canPublish === true, "The member did not receive legitimate typing consent and posting authority.");
    await member.getByRole("textbox", { name: "Message", exact: true }).fill(preservedDraft);
    await untilTutor(() => typingFrames.get(ownerConversation)?.displayNames.includes(actionTarget) === true, "The member's actual typing activity did not reach the owner.");
    // Establish a stable read boundary through the existing authenticated UI
    // before measuring the separate posting-permission viewport transition.
    const markAll = member.getByRole("button", { name: "Mark all as read", exact: true });
    if (await markAll.isEnabled()) {
      const marked = member.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${f.actionRoom.id}/unread` && response.request().method() === "POST" && response.status() === 200);
      await markAll.click(); await marked;
    }
    await untilTutor(async () => await markAll.isDisabled() && await member.getByRole("separator", { name: "New messages", exact: true }).count() === 0, "The initial explicit read boundary did not settle before the viewport measurement.");
    await history(member).evaluate(element => { element.scrollTop = 80; element.dispatchEvent(new Event("scroll")); });
    const beforeScroll = await readingPosition(member), before = await actionMembership();
    const page = await openActions("owner"), muted = await postingAction(page, "Mute posting", "15_minutes"); assert.equal(muted.outcome, "muted");
    assert.deepEqual(await actionMembership(), before, "Posting mutes must not change membership status, role or generation.");
    for (const participant of [member, secondTab]) {
      await participant.bringToFront(); await participant.locator("[data-room-posting-status]").filter({ hasText: /You have been muted/ }).waitFor();
      assert.equal(await participant.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
      assert.equal(await participant.getByRole("button", { name: "Send message", exact: true }).count(), 0);
      await history(participant).getByText(/^Preserved posting history 0:/).waitFor();
      assert(!await participant.locator("body").textContent().then(text => text?.includes("Fictional protected posting reason")));
    }
    await member.bringToFront(); const draft = member.getByRole("textbox", { name: "Unsent draft", exact: true }); await draft.waitFor(); assert.equal(await draft.inputValue(), preservedDraft);
    const afterScroll = await readingPosition(member);
    await writeFile(resolve(f.evidence, "P-reading-position.json"), JSON.stringify({ before: beforeScroll, after: afterScroll }, null, 2) + "\n");
    assert(Math.abs(afterScroll.scrollTop - beforeScroll.scrollTop) <= 2, `Posting permission refresh moved the reading position: ${JSON.stringify({ before: beforeScroll, after: afterScroll })}`);
    assert.equal(afterScroll.anchorId, beforeScroll.anchorId, "A posting-only permission update replaced the reader's current article.");
    assert(beforeScroll.anchorTop !== null && afterScroll.anchorTop !== null && Math.abs(afterScroll.anchorTop - beforeScroll.anchorTop) <= 2, "A posting-only permission update moved the reader's article within the history viewport.");
    await untilTutor(() => typingFrames.get(member)?.canPublish === false && !typingFrames.get(ownerConversation)?.displayNames.includes(actionTarget), "A committed mute failed to withdraw target typing.");
    await ownerConversation.bringToFront(); await ownerConversation.getByRole("button", { name: /^2 online$/ }).waitFor();
    const countBefore = Number((await f.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM chat_room_message WHERE "roomId"=$1', [f.actionRoom.id])).rows[0].count);
    await member.bringToFront(); await draft.press("Enter");
    const originalContext = messageContexts.get(member); assert(typeof originalContext === "string" && originalContext.startsWith("v1."), "Capture the actual authorised reconciliation context before probing direct submission.");
    const readable = await signed.member.context.request.get(f.web.origin + `/api/chat-rooms/${f.actionRoom.id}/messages`, {
      headers: { Origin: f.web.origin, "X-Chat-Context": originalContext },
    });
    assert.equal(readable.status(), 200, "The direct probe must have a currently authorised reading context.");
    assert.equal((await readable.json()).page.room.postingMute.muted, true);
    const direct = await signed.member.context.request.post(f.web.origin + `/api/chat-rooms/${f.actionRoom.id}/messages`, {
      headers: { Origin: f.web.origin, "X-Chat-Context": originalContext }, data: { body: "A forbidden direct API posting attempt.", clientMessageId: randomUUID() },
    });
    assert.equal(direct.status(), 403); assert.equal(Number((await f.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM chat_room_message WHERE "roomId"=$1', [f.actionRoom.id])).rows[0].count), countBefore);
    const incoming = "An incoming lesson message remains available during the posting mute.";
    await f.repository.persistMessage(f.members.owner.actor, { roomId: f.actionRoom.id, expectedGeneration: ownerMembership.membershipGeneration, body: incoming });
    await history(member).getByText(incoming, { exact: true }).waitFor(); await secondTab.bringToFront(); await history(secondTab).getByText(incoming, { exact: true }).waitFor();
    const manager = await openActions("owner"); await postingAction(manager, "Unmute posting");
    await member.bringToFront(); const restored = member.getByRole("textbox", { name: "Message", exact: true }); await restored.waitFor(); assert.equal(await restored.inputValue(), preservedDraft);
    assert.equal(Number((await f.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM chat_room_message WHERE "roomId"=$1', [f.actionRoom.id])).rows[0].count), countBefore + 1, "Recovery must not automatically submit the preserved draft.");
  });
  await scenario("Q authoritative temporary expiry restores posting while an obsolete deadline cannot undo an extension", async () => {
    const member = signed.member.page, manager = await openActions("owner"); await postingAction(manager, "Mute posting", "5_minutes");
    await member.bringToFront(); await member.locator("[data-room-posting-status]").filter({ hasText: /You have been muted/ }).waitFor();
    // Controlled timestamps are confined to this disposable fixture. The real
    // migration guard, notification, expiry lookup and browser scheduler run.
    const old = (await f.pool.query<{ expiresAt: string }>(`UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval '5 seconds'
      WHERE "roomId"=$1 AND "identityId"=$2 AND authority='room_owner' RETURNING "expiresAt"::text`, [f.actionRoom.id, f.members.member.identityId])).rows[0];
    await untilTutor(() => { const state = postingStates.get(member); return !!state?.expiresAt && Math.abs(Date.parse(state.expiresAt) - Date.parse(old.expiresAt)) < 2; }, "The browser did not receive the controlled authoritative expiry.");
    const extended = await openActions("owner"); await postingAction(extended, "Extend posting mute", "15_minutes");
    await member.bringToFront();
    await untilTutor(async () => (await f.pool.query<{ passed: boolean }>('SELECT clock_timestamp()>$1::timestamptz AS passed', [old.expiresAt])).rows[0].passed, "The obsolete test deadline was never reached.");
    assert.equal(await member.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
    const effective = (await f.pool.query<{ active: boolean }>(`SELECT "expiresAt">clock_timestamp()+interval '10 minutes' AS active FROM chat_room_posting_mute WHERE "roomId"=$1 AND "identityId"=$2 AND authority='room_owner'`, [f.actionRoom.id, f.members.member.identityId])).rows[0]; assert(effective.active);
    await f.pool.query(`UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval '2 seconds' WHERE "roomId"=$1 AND "identityId"=$2 AND authority='room_owner'`, [f.actionRoom.id, f.members.member.identityId]);
    await member.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    assert.equal(await member.getByRole("textbox", { name: "Message", exact: true }).inputValue(), preservedDraft);
    assert.equal((await f.pool.query<{ active: boolean }>(`SELECT "expiresAt">clock_timestamp() AS active FROM chat_room_posting_mute WHERE "roomId"=$1 AND "identityId"=$2 AND authority='room_owner'`, [f.actionRoom.id, f.members.member.identityId])).rows[0].active, false);
  });
  await scenario("R indefinite and higher-authority mutes survive refresh, individual clearing and accessible mobile management", async () => {
    const owner = await openActions("owner"); await owner.setViewportSize({ width: 375, height: 812 });
    await owner.getByRole("button", { name: /^Mute posting/ }).click(); const dialog = owner.getByRole("dialog", { name: "Mute posting?", exact: true }); await dialog.waitFor();
    assert(await dialog.evaluate(node => node.getBoundingClientRect().left >= -1 && node.getBoundingClientRect().right <= innerWidth + 1));
    for (let index = 0; index < 4; index++) { await owner.keyboard.press("Tab"); assert(await dialog.evaluate(node => node.contains(document.activeElement))); }
    await owner.getByRole("button", { name: "Cancel posting action", exact: true }).click();
    assert(await owner.getByRole("button", { name: /^Mute posting/ }).evaluate(node => node === document.activeElement));
    await postingAction(owner, "Mute posting", "indefinite"); await owner.setViewportSize({ width: 1440, height: 1000 });
    const member = signed.member.page; await member.bringToFront(); await reloadIndefinitelyMutedParticipant(member);
    await member.locator("[data-room-posting-status]").filter({ hasText: /until a moderator restores/ }).waitFor(); assert.equal(await member.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
    const admin = await openActions("admin"); await postingAction(admin, "Mute posting", "indefinite");
    const lower = await openActions("owner"); await lower.getByRole("button", { name: "Review posting mutes", exact: true }).click();
    await lower.getByText(/A higher-authority posting mute applies/).waitFor();
    assert.equal(await lower.getByRole("button", { name: /^Unmute posting.*Platform administrator/ }).count(), 0);
    await postingAction(lower, "Unmute posting", undefined, "Room owner"); await member.bringToFront();
    await member.locator("[data-room-posting-status]").filter({ hasText: /until a moderator restores/ }).waitFor();
    assert.equal(await member.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
    const higher = await openActions("admin"); await postingAction(higher, "Unmute posting", undefined, "Platform administrator");
    await member.bringToFront(); await member.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    await secondTab.close(); await ownerConversation.close();
  });
  await scenario("S actual web restart retains the active posting mute, receipts and authenticated recovery", async () => {
    await postingAction(await openActions("admin"), "Mute posting", "indefinite");
    const member = signed.member.page;
    await member.bringToFront(); await member.locator("[data-room-posting-status]").filter({ hasText: /until a moderator restores/ }).waitFor();
    const persisted = async () => (await f.pool.query(`SELECT
      (SELECT count(*)::int FROM chat_room_member_moderation_operation WHERE "roomId"=$1) AS receipts,
      (SELECT count(*)::int FROM chat_room_message WHERE "roomId"=$1) AS messages,
      (SELECT jsonb_agg(jsonb_build_array(authority,version::text,"expiresAt","revokedAt") ORDER BY authority)
        FROM chat_room_posting_mute WHERE "roomId"=$1 AND "identityId"=$2) AS mutes`, [f.actionRoom.id, f.members.member.identityId])).rows[0];
    const before = await persisted();
    await f.restartWeb(); await reloadIndefinitelyMutedParticipant(member);
    await member.locator("[data-room-posting-status]").filter({ hasText: /until a moderator restores/ }).waitFor();
    assert.equal(await member.getByRole("textbox", { name: "Message", exact: true }).count(), 0);
    assert.deepEqual(await persisted(), before, "Restart must retain mute/evidence and cannot auto-send the preserved draft.");
    await postingAction(await openActions("admin"), "Unmute posting", undefined, "Platform administrator");
    await member.bringToFront(); await member.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    assert.equal(f.diagnostics.webRestarts, 1);
  });
  await scenario("H loss of moderator authority clears retained member details through existing security delivery", async () => {
    const page = signed.moderator.page; await open(page, `/chat-rooms/${f.room.id}/members/manage`);
    const trigger = page.getByRole("button", { name: "View details for Avery Active Member", exact: true }); await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Member details", exact: true }); await dialog.getByText("Avery Active Member", { exact: true }).waitFor();
    const current = await f.repository.getMembershipForManagement(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId });
    await f.repository.changeMembership(f.members.admin.actor, { roomId: f.room.id, userId: f.members.moderator.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "member" });
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "Member management is unavailable", exact: true }).waitFor();
    assert.equal(await rows(page).count(), 0); assert.equal(await page.getByText("Avery Active Member", { exact: true }).count(), 0);
    const response = await f.request(signed.moderator.context, api); assert([403, 404].includes(response.status()));
  });
  await scenario("I signing out and switching accounts clears previously displayed membership data", async () => {
    const page = signed.owner.page; await open(page);
    await page.getByRole("button", { name: "View details for Avery Active Member", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Member details", exact: true }); await dialog.getByText("Avery Active Member", { exact: true }).waitFor();
    await f.sampleRuntime("before-account-switch", page);
    const switchPage = await signed.owner.context.newPage();
    try {
      await switchPage.goto(f.web.origin + "/dashboard");
      await switchPage.getByRole("button", { name: "Sign Out", exact: true }).click();
      await switchPage.waitForURL(value => value.pathname === "/account");
      await f.sampleRuntime("after-sign-out", page);
      await f.authenticate(switchPage, "member");
      await page.bringToFront(); await dialog.waitFor({ state: "hidden" });
      await untilTutor(async () => await rows(page).count() === 0 && await page.getByText("Avery Active Member", { exact: true }).count() === 0,
        "The previous account's member metadata remained after real sign-out/account switching.");
      const response = await f.request(signed.owner.context, api); assert([403, 404].includes(response.status()));
      await f.sampleRuntime("after-account-switch", page);
    } finally { await switchPage.close(); }
  });
  assert.equal(f.diagnostics.browserErrors, 0);
  assert.equal(f.diagnostics.browserCrashes, 0);
  assert.equal(f.diagnostics.applicationConsoleErrors, 0);
  await writeFile(resolve(f.evidence, "results.json"), JSON.stringify({ status: "PASS", scenarios: results,
    realAuthenticatedPersonas: Object.keys(signed), privacyAssertions: true, initialReadOnlyRegression: true, membershipModerationActions: true, postingMutes: true,
    memberManagementRateLimitRecovery: true, postingMuteTerminology: true, browserErrors: f.diagnostics.browserErrors,
    resourceCleanup: "Recorded after actual browser/web/realtime/schema shutdown in cleanup.json" }, null, 2) + "\n");
});
