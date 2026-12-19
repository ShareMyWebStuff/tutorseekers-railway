import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { memberManagementBrowserFixture } from "./chat-member-management-browser-fixture";
import { untilTutor } from "./chat-tutor-browser-fixture";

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
  const open = async (page: Page, path = route) => { await page.bringToFront(); await page.goto(f.web.origin + path); await loaded(page); };
  const apply = async (page: Page) => {
    const response = page.waitForResponse(value => new URL(value.url()).pathname === api && value.request().method() === "GET" && value.status() === 200);
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    assert.equal(await (await response).finished(), null); await loaded(page);
  };
  await scenario("A authorized navigation and bounded dashboard metadata", async () => {
    for (const [key, path] of [["admin", `/admin/chat-rooms/${f.room.id}`], ["owner", `/tutor/chat-rooms/${f.room.id}`], ["moderator", `/chat-rooms/${f.room.id}/chat`]] as const) {
      const page = signed[key].page; await page.bringToFront(); await page.goto(f.web.origin + path);
      const link = page.getByRole("link", { name: "Manage members", exact: true }); await link.waitFor(); await link.click(); await loaded(page);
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
    const switchPage = await signed.owner.context.newPage();
    try {
      await switchPage.goto(f.web.origin + "/dashboard");
      await switchPage.getByRole("button", { name: "Sign Out", exact: true }).click();
      await switchPage.waitForURL(value => value.pathname === "/account");
      await f.authenticate(switchPage, "member");
      await page.bringToFront(); await dialog.waitFor({ state: "hidden" });
      await untilTutor(async () => await rows(page).count() === 0 && await page.getByText("Avery Active Member", { exact: true }).count() === 0,
        "The previous account's member metadata remained after real sign-out/account switching.");
      const response = await f.request(signed.owner.context, api); assert([403, 404].includes(response.status()));
    } finally { await switchPage.close(); }
  });
  assert.equal(f.diagnostics.browserErrors, 0);
  await writeFile(resolve(f.evidence, "results.json"), JSON.stringify({ status: "PASS", scenarios: results,
    realAuthenticatedPersonas: Object.keys(signed), privacyAssertions: true, initialReadOnlyRegression: true, membershipModerationActions: true, browserErrors: f.diagnostics.browserErrors,
    resourceCleanup: "Recorded after actual browser/web/realtime/schema shutdown in cleanup.json" }, null, 2) + "\n");
});
