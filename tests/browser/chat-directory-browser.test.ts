import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Page, Response as BrowserResponse } from "playwright-core";
import { directoryBrowserFixture } from "./chat-directory-browser-fixture.js";
import { honourTutorRetryAfter, tutorPrivateBody, untilTutor } from "./chat-tutor-browser-fixture.js";

const root = "/chat-rooms";
const noOverflow = async (page: Page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "The member directory has horizontal page overflow.");
const card = (page: Page, name: string) => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
const viewRoom = (page: Page, name: string) => page.getByRole("link", { name: `View ${name} room`, exact: true });

test("TS-CHAT-004 directory workflows use real Next.js, Better Auth and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await directoryBrowserFixture(t);
  const student = await fixture.signIn("student");
  const tutor = await fixture.signIn("tutor");
  const rooms = fixture.directoryRooms;
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`directory-${name.slice(0, 1)}`).catch(() => t.diagnostic("Sanitised fixture diagnostics were unavailable.")); throw error; }
  });
  const goto = async (page: Page, path: string, title = "Chat Rooms") => {
    const target = new URL(path, fixture.web);
    for (let attempt = 0; attempt < 4; attempt++) {
      let limited: BrowserResponse | undefined;
      const received = (response: BrowserResponse) => {
        if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) limited = response;
      };
      page.on("response", received);
      try {
        await page.goto(target.href);
        await page.waitForURL(url => url.pathname === target.pathname && url.search === target.search);
        await untilTutor(async () => Boolean(limited) || (await page.getByRole("heading", { level: 1, name: title, exact: true }).isVisible() && (await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible() || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible())), "Directory navigation did not establish authenticated, visible content.");
        if (limited) { await honourTutorRetryAfter(limited); continue; }
        return;
      } finally { page.off("response", received); }
    }
    throw new Error("Directory navigation exhausted the bounded observed authentication retry budget.");
  };
  const unavailable = async (page: Page, id: string, concealedName?: string) => {
    const response = await page.goto(`${fixture.web.origin}${root}/${id}`);
    assert(response);
    assert.equal(response.status(), 200, "Missing, invalid and inaccessible rooms must use the same concealed informational response.");
    await page.getByRole("heading", { level: 1, name: /unavailable|not found/i }).waitFor();
    assert.equal(await page.getByRole("article").count(), 0);
    if (concealedName) assert(!await page.locator("body").innerText().then(value => value.includes(concealedName)), "An inaccessible room name remained visible.");
    const back = page.getByRole("link", { name: "Back to Chat Rooms", exact: true });
    assert((await back.getAttribute("href"))?.startsWith(root));
  };

  await scenario("A authenticated navigation preserves ordering, unread badge and existing destinations", async () => {
    await goto(student.page, `${root}?tab=community`);
    const navigation = student.page.getByRole("navigation", { name: "Account", exact: true });
    const links = await navigation.locator("a").evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => ({ href: node.getAttribute("href"), label: node.getAttribute("aria-label") })));
    assert.deepEqual(links.map(link => link.href), ["/dashboard", "/messages", root, "/lessons"]);
    await untilTutor(async () => (await navigation.locator('a[href="/messages"]').getAttribute("aria-label")) === "Messages, 1 unread message", "The existing unread badge lost its authoritative accessible label.");
    assert.equal(await navigation.locator('a[href="/chat-rooms"]').getAttribute("aria-current"), "page");
    assert.equal(await navigation.locator('a[href="/chat-rooms"]').locator('[aria-live]').count(), 0, "A room unread indicator was introduced prematurely.");
    await navigation.getByRole("link", { name: "Dashboard", exact: true }).click();
    await student.page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
    await student.page.getByRole("navigation", { name: "Account", exact: true }).getByRole("link", { name: "Lessons", exact: true }).click();
    await student.page.waitForURL(url => url.pathname === "/lessons");
    await student.page.getByRole("navigation", { name: "Account", exact: true }).locator('a[href="/messages"]').click();
    await student.page.waitForURL(url => url.pathname === "/messages");
    await goto(student.page, `${root}?tab=community`);
  });

  await scenario("B community rooms come from PostgreSQL and preserve tutor-only audience separation", async () => {
    for (const key of ["general", "mathematics", "science", "english", "exam"] as const) await card(student.page, rooms[key].name).waitFor();
    assert.equal(await card(student.page, rooms.lounge.name).count(), 0);
    for (const key of ["draft", "private", "archived", "restricted"] as const) assert.equal(await card(student.page, rooms[key].name).count(), 0);
    assert.equal(await student.page.getByRole("link", { name: "Manage my rooms", exact: true }).count(), 0);
    assert.equal(await student.page.getByRole("link", { name: "Manage community rooms", exact: true }).count(), 0);
    assert((await card(student.page, rooms.approval.name).innerText()).includes("Approval required"));
    const newRoom = await fixture.platform("newlyPublished", "A newly published community from the real administrator repository");
    await goto(student.page, `${root}?tab=community`);
    await card(student.page, newRoom.name).waitFor();
    await fixture.screenshot(student.page, "01-community-directory-1440");
    await goto(tutor.page, `${root}?tab=community`);
    await card(tutor.page, rooms.lounge.name).waitFor();
    assert.equal(await tutor.page.getByRole("link", { name: "Manage my rooms", exact: true }).getAttribute("href"), "/tutor/chat-rooms");
  });

  await scenario("C My Rooms includes authorised private, locked and full memberships without side effects", async () => {
    const before = await fixture.snapshotRoomState();
    await goto(student.page, `${root}?tab=my-rooms`);
    for (const room of [fixture.rooms.private, fixture.rooms.public, rooms.general, rooms.locked, rooms.full]) await card(student.page, room.name).waitFor();
    assert((await card(student.page, fixture.rooms.private.name).innerText()).includes("Private"));
    assert((await card(student.page, fixture.rooms.private.name).innerText()).includes("Joined"));
    assert((await card(student.page, rooms.locked.name).innerText()).includes("Locked"));
    const full = await card(student.page, rooms.full.name).innerText();
    assert(full.includes("2 of 2 members") && full.includes("Full") && full.includes("Joined"));
    assert.equal(await card(student.page, rooms.restricted.name).count(), 0);
    await fixture.screenshot(student.page, "03-my-rooms-1440");
    await viewRoom(student.page, fixture.rooms.private.name).click();
    await student.page.getByRole("heading", { level: 1, name: fixture.rooms.private.name, exact: true }).waitFor();
    assert(!await student.page.locator("body").innerText().then(value => value.includes(tutorPrivateBody)));
    assert.equal(await student.page.getByRole("textbox").count(), 0);
    assert.deepEqual(await fixture.snapshotRoomState(), before, "Directory or details mutated memberships, history boundaries, messages or read cursors.");
    const guardian = await fixture.signIn("guardian");
    await goto(guardian.page, `${root}?tab=my-rooms`);
    assert.equal(await guardian.page.getByRole("article").count(), 0);
    await fixture.screenshot(guardian.page, "06-empty-my-rooms-1440");
    await unavailable(guardian.page, fixture.rooms.private.id, fixture.rooms.private.name);
    await unavailable(guardian.page, fixture.rooms.otherPrivate.id, fixture.rooms.otherPrivate.name);
    await unavailable(guardian.page, fixture.rooms.public.id, fixture.rooms.public.name);
  });

  await scenario("D tutor directory exposes safe public information and eligible owner management links", async () => {
    await goto(student.page, `${root}?tab=tutors`);
    for (const room of [fixture.rooms.public, rooms.teaching, rooms.full, rooms.locked, rooms.revoked]) await card(student.page, room.name).waitFor();
    for (const room of [fixture.rooms.private, fixture.rooms.draft, fixture.rooms.archived, fixture.rooms.suspended, fixture.rooms.expired]) assert.equal(await card(student.page, room.name).count(), 0);
    const teaching = await card(student.page, rooms.teaching.name).innerText();
    assert(teaching.includes("Mathematics") && teaching.includes("GCSE") && teaching.includes("Rowan Chat Tutor"));
    const response = await student.context.request.get(`${fixture.web.origin}${root}?tab=tutors`);
    assert.equal(response.status(), 200);
    const cache = response.headers()["cache-control"] ?? "";
    assert(/private|no-store/.test(cache) && !/\bpublic\b|s-maxage/.test(cache), "Protected directory HTML permits shared caching.");
    const html = await response.text();
    for (const secret of [fixture.members.tutor.email, fixture.members.tutor.identityId, fixture.members.tutor.userId, tutorPrivateBody]) assert(!html.includes(secret), "Member HTML exposed a protected owner identifier, email or private message.");
    for (const field of ["ownerIdentityId", "createdByIdentityId", "nextMessageSequence", "membershipGeneration", "lastReadSequence", "historyStartSequence"]) assert(!html.includes(field), `Directory HTML exposed ${field}.`);
    await fixture.screenshot(student.page, "04-tutor-rooms-1440");
    await goto(tutor.page, `${root}/${rooms.teaching.id}?tab=tutors`, rooms.teaching.name);
    assert.equal(await tutor.page.getByRole("link", { name: "Manage room", exact: true }).getAttribute("href"), `/tutor/chat-rooms/${rooms.teaching.id}`);
    await goto(student.page, `${root}/${rooms.teaching.id}?tab=tutors`, rooms.teaching.name);
    assert.equal(await student.page.getByRole("link", { name: "Manage room", exact: true }).count(), 0);
  });

  await scenario("E room information is complete, read-only and returns to the selected section", async () => {
    const before = await fixture.snapshotRoomState();
    await goto(student.page, `${root}?tab=tutors`);
    await viewRoom(student.page, rooms.teaching.name).click();
    await student.page.getByRole("heading", { level: 1, name: rooms.teaching.name, exact: true }).waitFor();
    const detailResponse = await student.context.request.get(student.page.url());
    const cache = detailResponse.headers()["cache-control"] ?? "";
    assert(/private|no-store/.test(cache) && !/\bpublic\b|s-maxage/.test(cache), "Protected detail HTML permits shared caching.");
    const detailHTML = await detailResponse.text();
    for (const secret of [fixture.members.tutor.identityId, fixture.members.tutor.userId, fixture.members.tutor.email, tutorPrivateBody]) assert(!detailHTML.includes(secret));
    for (const field of ["ownerIdentityId", "createdByIdentityId", "nextMessageSequence", "membershipGeneration", "lastReadSequence", "historyStartSequence"]) assert(!detailHTML.includes(field), `Details HTML exposed ${field}.`);
    const text = await student.page.locator("main").innerText();
    for (const value of [rooms.teaching.description!.trim(), rooms.teaching.rules!.trim(), "Mathematics", "GCSE", "30", "Public"]) assert(text.includes(value));
    assert.equal(await student.page.getByRole("textbox").count(), 0);
    assert.equal(await student.page.getByRole("button", { name: /join|request access|invite|send/i }).count(), 0);
    await fixture.screenshot(student.page, "05-room-details-1440");
    await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).click();
    await student.page.waitForURL(url => url.pathname === root && url.searchParams.get("tab") === "tutors");
    assert.deepEqual(await fixture.snapshotRoomState(), before);
    await goto(student.page, `${root}/${rooms.locked.id}?tab=my-rooms`, rooms.locked.name);
    assert((await student.page.locator("main").innerText()).includes("Locked"));
  });

  await scenario("F current administrator suspension and owner verification revocation conceal previously listed rooms", async () => {
    await goto(student.page, `${root}?tab=community`);
    await card(student.page, rooms.suspension.name).waitFor();
    const current = await fixture.room(rooms.suspension.id);
    await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: current.id, expectedVersion: current.version, status: "suspended" });
    await unavailable(student.page, current.id, current.name);
    await goto(student.page, `${root}?tab=tutors`);
    await card(student.page, rooms.revoked.name).waitFor();
    await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [fixture.members.revokedTutor.userId]);
    await unavailable(student.page, rooms.revoked.id, rooms.revoked.name);
    await goto(student.page, `${root}?tab=tutors`);
    assert.equal(await card(student.page, rooms.revoked.name).count(), 0);
    await unavailable(student.page, randomUUID());
    await unavailable(student.page, "not-a-valid-uuid");
  });

  await scenario("G keyset pages have no duplicates and details retain the exact section and cursor", async () => {
    await goto(student.page, `${root}?tab=community`);
    const first = await student.page.getByRole("article").getByRole("heading").allTextContents();
    assert.equal(first.length, 12);
    await student.page.getByRole("link", { name: "Next page", exact: true }).click();
    await student.page.waitForURL(url => url.pathname === root && Boolean(url.searchParams.get("cursor")));
    await student.page.getByRole("article").first().waitFor();
    const pageURL = student.page.url();
    const second = await student.page.getByRole("article").getByRole("heading").allTextContents();
    assert.equal(second.length, 12);
    assert(!second.some(name => first.includes(name)));
    const open = student.page.getByRole("article").first().getByRole("link");
    await open.click();
    await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).click();
    await student.page.waitForURL(pageURL);
    await student.page.getByRole("article").first().waitFor();
    assert.deepEqual(await student.page.getByRole("article").getByRole("heading").allTextContents(), second);
    await student.page.goBack();
    await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).waitFor();
    await student.page.goForward();
    await student.page.waitForURL(pageURL);
    await student.page.getByRole("article").first().waitFor();
    assert.deepEqual(await student.page.getByRole("article").getByRole("heading").allTextContents(), second);
    await student.page.getByRole("link", { name: "First page", exact: true }).click();
    await student.page.waitForURL(url => url.pathname === root && !url.searchParams.has("cursor"));
  });

  await scenario("H administrator management authority and ineligible accounts cannot become participant authority", async () => {
    const admin = await fixture.signIn("admin");
    await goto(admin.page, `${root}?tab=community`);
    assert.equal(await admin.page.getByRole("article").count(), 0);
    assert.equal(await admin.page.getByRole("link", { name: "Manage community rooms", exact: true }).getAttribute("href"), "/admin/chat-rooms");
    assert.equal(await admin.page.getByRole("link", { name: "Manage my rooms", exact: true }).count(), 0);
    await unavailable(admin.page, fixture.rooms.private.id, fixture.rooms.private.name);
    for (const key of ["unverifiedTutor", "unknownAgeTutor", "under18Tutor", "restrictedTutor"] as const) {
      const member = await fixture.signIn(key);
      await goto(member.page, `${root}?tab=community`);
      assert.equal(await member.page.getByRole("article").count(), 0);
      assert((await member.page.locator("main").innerText()).includes("Chat rooms are currently unavailable for your account."));
      assert.equal(await member.page.getByRole("link", { name: "Manage my rooms", exact: true }).count(), 0);
      await unavailable(member.page, rooms.general.id, rooms.general.name);
    }
  });

  await scenario("I responsive cards, mobile navigation and keyboard controls remain usable", async () => {
    for (const width of [320, 375, 768, 1440]) {
      await student.page.setViewportSize({ width, height: 1000 });
      await goto(student.page, `${root}?tab=tutors`);
      await card(student.page, rooms.teaching.name).waitFor();
      await noOverflow(student.page);
      const names = student.page.getByRole("article").getByRole("heading");
      assert(await names.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1)), "A long room name was clipped.");
      const menu = student.page.getByRole("button", { name: /menu/i });
      if (await menu.isVisible()) {
        const trigger = await menu.elementHandle(); assert(trigger);
        try {
          await menu.focus(); await student.page.keyboard.press("Enter");
          const popup = student.page.getByRole("menu");
          await popup.getByRole("menuitem", { name: "Chat Rooms", exact: true }).waitFor();
          assert.deepEqual(await popup.locator("a").evaluateAll(nodes => nodes.map(node => node.getAttribute("href"))), ["/dashboard", "/messages", root, "/lessons"]);
          assert(await popup.getByRole("menuitem", { name: "Sign Out", exact: true }).isVisible());
          assert.equal(await popup.getByRole("menuitem", { name: "Chat Rooms", exact: true }).getAttribute("aria-current"), "page");
          // The modal popup correctly conceals its trigger from the accessibility
          // tree while open; retain the real element to inspect its state.
          assert.equal(await trigger.getAttribute("aria-expanded"), "true");
          await noOverflow(student.page);
          await student.page.keyboard.press("Escape");
          await popup.waitFor({ state: "hidden" });
          assert.equal(await trigger.getAttribute("aria-expanded"), "false");
          await untilTutor(() => trigger.evaluate(node => document.activeElement === node), "Closing the mobile menu lost keyboard focus.");
        } finally { await trigger.dispose(); }
      }
      const community = student.page.getByRole("navigation", { name: "Room sections", exact: true }).getByRole("link", { name: "Community Rooms", exact: true });
      await community.focus(); assert(await community.evaluate(node => node === document.activeElement));
      await student.page.keyboard.press("Enter");
      await student.page.waitForURL(url => url.searchParams.get("tab") === "community");
      await card(student.page, rooms.general.name).waitFor();
      assert.equal(await community.getAttribute("aria-current"), "page");
      await noOverflow(student.page);
      if (width === 375) await fixture.screenshot(student.page, "02-community-directory-375");
    }
    await student.page.setViewportSize({ width: 1440, height: 1000 });
  });

  await scenario("J invalid directory parameters recover safely without exposing concealed room information", async () => {
    for (const query of ["tab=unknown-section", "tab=community&cursor=invalid-cursor", "tab=tutors&cursor=%25%25%25"]) {
      await goto(student.page, `${root}?${query}`);
      const body = await student.page.locator("main").innerText();
      assert(!body.includes(fixture.rooms.otherPrivate.name));
      assert(!body.includes("SELECT ") && !body.includes("PostgreSQL") && !body.includes("stack"));
      assert(await student.page.getByRole("navigation", { name: "Room sections", exact: true }).isVisible());
      await student.page.getByRole("heading", { name: "This room page could not be opened", exact: true }).waitFor();
      assert.equal(await student.page.getByRole("article").count(), 0);
      await student.page.getByRole("link", { name: /^Return to (My Rooms|Community Rooms|Tutor Rooms)$/ }).click();
      await student.page.waitForURL(url => url.pathname === root && !url.searchParams.has("cursor") && ["my-rooms", "community", "tutors"].includes(url.searchParams.get("tab") ?? ""));
      await student.page.getByRole("heading", { level: 1, name: "Chat Rooms", exact: true }).waitFor();
    }
  });

  await scenario("K authentication loss and account switching clear cached private information", async () => {
    await goto(student.page, `${root}/${fixture.rooms.private.id}?tab=my-rooms`, fixture.rooms.private.name);
    const originalHeading = await student.page.getByRole("heading", { level: 1, name: fixture.rooms.private.name, exact: true }).elementHandle(); assert(originalHeading);
    const switching = await student.context.newPage(); fixture.observe(switching);
    try {
      await goto(switching, `${root}?tab=community`);
      await switching.getByRole("button", { name: "Sign Out", exact: true }).click();
      await switching.waitForURL(url => url.pathname === "/account");
      await untilTutor(() => originalHeading.evaluate(node => !node.isConnected || node.getClientRects().length === 0).catch(() => true), "Cross-tab sign-out retained visible private room information.");
      await fixture.authenticate(switching, "guardian");
      await student.page.bringToFront();
      await student.page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await untilTutor(() => originalHeading.evaluate(node => !node.isConnected || node.getClientRects().length === 0).catch(() => true), "Account switching restored the prior member's protected room information.");
      await unavailable(student.page, fixture.rooms.private.id, fixture.rooms.private.name);
      await unavailable(student.page, fixture.rooms.otherPrivate.id, fixture.rooms.otherPrivate.name);
    } finally { await originalHeading.dispose(); await switching.close(); }
  });

  await scenario("L signed-out visitors retain public navigation and existing sign-in flow", async () => {
    const context = await fixture.browser.newContext({ viewport: { width: 375, height: 900 } });
    try {
      const page = await context.newPage(); fixture.observe(page);
      await page.goto(`${fixture.web.origin}${root}`);
      await page.waitForURL(url => url.pathname === "/account");
      assert.equal(await page.getByRole("article").count(), 0);
      await page.goto(`${fixture.web.origin}/help`);
      await page.getByRole("heading", { name: "Help", exact: true }).waitFor();
      const account = page.getByRole("navigation", { name: "Account", exact: true });
      await account.getByRole("link", { name: "Sign In", exact: true }).waitFor();
      assert.equal(await account.locator('a[href="/chat-rooms"]').count(), 0);
      await noOverflow(page);
    } finally { await context.close(); }
  });
  assert.equal(fixture.diagnostics.pageErrors, 0, "The browser reported uncaught JavaScript errors.");
});
