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

test("TS-CHAT-004/005 directory and discovery workflows use real Next.js, Better Auth and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await directoryBrowserFixture(t);
  const student = await fixture.signIn("student");
  const tutor = await fixture.signIn("tutor");
  const rooms = fixture.directoryRooms;
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`directory-${name.split(" ", 1)[0]}`).catch(() => t.diagnostic("Sanitised fixture diagnostics were unavailable.")); throw error; }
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
  const searchForm = (page: Page) => page.getByRole("form", { name: "Search and filter rooms", exact: true });
  // The outer action remains available with the collapsible panel closed;
  // the panel repeats the same working action beside Apply filters.
  const clearAll = (page: Page) => searchForm(page).getByRole("link", { name: "Clear all", exact: true }).first();
  const filtersSummary = (page: Page) => searchForm(page).locator("summary").filter({ hasText: /^Filters/ });
  const openFilters = async (page: Page, keyboard = false) => {
    const form = searchForm(page);
    assert.equal(await form.count(), 1, "The directory must expose one current search and filter form.");
    assert(await form.isVisible());
    const summary = filtersSummary(page);
    if (await summary.locator("..").getAttribute("open") !== null) return;
    if (keyboard) { await summary.focus(); await page.keyboard.press("Enter"); }
    else await summary.click();
    await form.getByLabel("Subject", { exact: true }).waitFor();
  };
  /** Search/filter actions are native read-only GET navigations. Only an
   * observed session 429 can replay that already submitted URL, after its real
   * retry deadline. No populated form, rate budget or successful login is reset. */
  const readNavigation = async (page: Page, operation: () => Promise<unknown>) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      let limited: BrowserResponse | undefined, navigated = false;
      const received = (response: BrowserResponse) => {
        if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) limited = response;
      };
      const loaded = () => { navigated = true; };
      page.on("response", received); page.on("domcontentloaded", loaded);
      try {
        if (attempt === 0) await operation(); else await page.reload();
        await untilTutor(async () => Boolean(limited) || (navigated && await page.getByRole("heading", { level: 1, name: "Chat Rooms", exact: true }).isVisible() && await page.getByRole("searchbox", { name: "Search rooms", exact: true }).isVisible()), "The submitted discovery state did not establish a ready authenticated directory.");
        if (!limited) return;
        await honourTutorRetryAfter(limited);
      } finally { page.off("response", received); page.off("domcontentloaded", loaded); }
    }
    throw new Error("Discovery navigation exhausted the bounded observed session retry budget.");
  };

  await scenario("A authenticated navigation preserves ordering, unread badge and existing destinations", async () => {
    await goto(student.page, `${root}?tab=community`);
    const navigation = student.page.getByRole("navigation", { name: "Account", exact: true });
    const links = await navigation.locator("a").evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => ({ href: node.getAttribute("href"), label: node.getAttribute("aria-label") })));
    assert.deepEqual(links.map(link => link.href), ["/dashboard", "/messages", root, "/lessons"]);
    await untilTutor(async () => (await navigation.locator('a[href="/messages"]').getAttribute("aria-label")) === "Messages, 1 unread message", "The existing unread badge lost its authoritative accessible label.");
    assert.equal(await navigation.locator('a[href="/chat-rooms"]').getAttribute("aria-current"), "page");
    const unreadResponse = await student.context.request.get(`${fixture.web.origin}/api/chat-rooms/unread`, { headers: { Origin: fixture.web.origin } }); assert.equal(unreadResponse.status(), 200);
    const unread = (await unreadResponse.json()).summary;
    await untilTutor(async () => await navigation.locator('a[href="/chat-rooms"]').getAttribute("data-chat-unread-count") === unread.total, "The room unread badge did not show its independent authoritative total.");
    assert.equal(await navigation.locator('a[href="/chat-rooms"]').getAttribute("aria-label"), `Chat Rooms, ${unread.total} unread group messages`);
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
    assert.equal(await student.page.getByRole("button", { name: "Join room", exact: true }).count(), 1, "An eligible public room must expose its implemented membership action.");
    assert.equal(await student.page.getByRole("button", { name: /request access|invite|send/i }).count(), 0);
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
          const roomMenuItem = popup.getByRole("menuitem", { name: /^Chat Rooms, (?:[0-9]+ unread group messages|checking unread messages)$/ });
          await roomMenuItem.waitFor();
          assert.deepEqual(await popup.locator("a").evaluateAll(nodes => nodes.map(node => node.getAttribute("href"))), ["/dashboard", "/messages", root, "/lessons"]);
          assert(await popup.getByRole("menuitem", { name: "Sign Out", exact: true }).isVisible());
          assert.equal(await roomMenuItem.getAttribute("aria-current"), "page");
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

  const discovery = await fixture.seedSearchRooms();
  const searchSnapshot = await fixture.snapshotRoomState();
  const queryURL = (parameters: Record<string, string>) => `${root}?${new URLSearchParams(parameters)}`;
  const visibleNames = (page: Page) => page.getByRole("article").getByRole("heading").allTextContents();
  let returnedSearchURL = "";

  await scenario("005A explicit keyword and Enter submission find names and safely encode Unicode and literal punctuation", async () => {
    await goto(student.page, `${root}?tab=community`);
    const input = student.page.getByRole("searchbox", { name: "Search rooms", exact: true });
    const requests: string[] = [];
    const received = (request: import("playwright-core").Request) => { if (request.isNavigationRequest() && new URL(request.url()).pathname === root) requests.push(request.url()); };
    student.page.on("request", received);
    try {
      for (const [value, valid] of [
        ["e\u0301".repeat(100), true],
        ["😀".repeat(100), true],
        ["a".repeat(101), false],
        [" ".repeat(30) + "a".repeat(100) + " ".repeat(30), true],
      ] as const) {
        await input.fill(value);
        assert.equal(await input.evaluate(node => node instanceof HTMLInputElement && node.checkValidity()), valid, "Client search length validation disagreed with normalised Unicode characters.");
      }
      await input.fill("  dIsCoVeRy beacon 01  ");
      await student.page.evaluate(() => new Promise<void>(done => setTimeout(done, 350)));
      assert.equal(requests.length, 0, "Typing submitted an unsolicited directory search.");
      await readNavigation(student.page, () => input.press("Enter"));
      assert(requests.length >= 1, "Enter did not submit the search.");
    } finally { student.page.off("request", received); }
    assert.deepEqual(await visibleNames(student.page), [discovery.matches[0].name]);
    assert.equal(await student.page.getByRole("searchbox", { name: "Search rooms", exact: true }).inputValue(), "dIsCoVeRy beacon 01");
    assert.equal(new URL(student.page.url()).searchParams.get("q")?.trim(), "dIsCoVeRy beacon 01");
    await student.page.getByRole("searchbox", { name: "Search rooms", exact: true }).fill(discovery.unicode.name);
    await readNavigation(student.page, () => searchForm(student.page).getByRole("button", { name: "Search", exact: true }).click());
    assert.deepEqual(await visibleNames(student.page), [discovery.unicode.name]);
    assert.equal(new URL(student.page.url()).searchParams.get("q"), discovery.unicode.name);
    assert(student.page.url().includes("%25") && student.page.url().includes("%C3%AB"), "Search punctuation and Unicode were not URL encoded.");
  });

  await scenario("005B combined subject, education, availability and visibility filters apply together", async () => {
    await goto(student.page, queryURL({ tab: "community", q: "Discovery beacon" }));
    await openFilters(student.page);
    const form = searchForm(student.page);
    await form.getByLabel("Subject", { exact: true }).fill("Mathematics");
    await form.getByLabel("Education level", { exact: true }).fill("GCSE");
    await form.getByLabel("Availability", { exact: true }).selectOption("available");
    await form.getByLabel("Visibility", { exact: true }).selectOption("public");
    await form.getByLabel("Sort by", { exact: true }).selectOption("newest");
    await readNavigation(student.page, () => form.getByRole("button", { name: "Apply filters", exact: true }).click());
    const parameters = new URL(student.page.url()).searchParams;
    for (const [key, value] of Object.entries({ q: "Discovery beacon", subject: "Mathematics", level: "GCSE", availability: "available", visibility: "public", sort: "newest" })) assert.equal(parameters.get(key), value);
    assert(!parameters.has("cursor"));
    const names = await visibleNames(student.page);
    assert.equal(names.length, 12);
    for (const excluded of [1, 2, 3, 4, 5]) assert(!names.includes(discovery.matches[excluded].name));
    await student.page.getByRole("link", { name: "Remove Subject: Mathematics", exact: true }).waitFor();
    await student.page.getByRole("link", { name: "Remove Education level: GCSE", exact: true }).waitFor();
    await student.page.getByRole("link", { name: "Remove Availability: Spaces available", exact: true }).waitFor();
    assert((await student.page.locator('[role="status"]').allTextContents()).some(value => /12/.test(value)), "Results did not announce their bounded size.");
  });

  await scenario("005C removing one filter preserves the other selected criteria", async () => {
    await readNavigation(student.page, () => student.page.getByRole("link", { name: "Remove Subject: Mathematics", exact: true }).click());
    const parameters = new URL(student.page.url()).searchParams;
    assert(!parameters.has("subject") && !parameters.has("cursor"));
    for (const [key, value] of Object.entries({ tab: "community", q: "Discovery beacon", level: "GCSE", availability: "available", visibility: "public", sort: "newest" })) assert.equal(parameters.get(key), value);
    assert.equal(await student.page.getByRole("link", { name: "Remove Subject: Mathematics", exact: true }).count(), 0);
    await student.page.getByRole("link", { name: "Remove Education level: GCSE", exact: true }).waitFor();
    await student.page.getByRole("link", { name: "Remove Availability: Spaces available", exact: true }).waitFor();
  });

  await scenario("005D Clear all resets search, filters and explicit sorting within the current section", async () => {
    await readNavigation(student.page, () => clearAll(student.page).click());
    const parameters = new URL(student.page.url()).searchParams;
    assert.deepEqual([...parameters.entries()], [["tab", "community"]]);
    assert.equal(await student.page.getByRole("searchbox", { name: "Search rooms", exact: true }).inputValue(), "");
    assert.equal(await searchForm(student.page).getByLabel("Sort by", { exact: true }).inputValue(), "");
    assert.equal(await student.page.getByRole("link", { name: /^Remove / }).count(), 0);
    assert((await visibleNames(student.page)).length > 0);
  });

  await scenario("005E no matching results have a distinct accessible state and a working clear action", async () => {
    await student.page.getByRole("searchbox", { name: "Search rooms", exact: true }).fill("Unmatched quasar observatory keyword");
    await readNavigation(student.page, () => searchForm(student.page).getByRole("button", { name: "Search", exact: true }).click());
    await student.page.getByRole("heading", { name: "No rooms match your search", exact: true }).waitFor();
    assert.equal(await student.page.getByRole("article").count(), 0);
    assert.equal(await student.page.getByRole("heading", { name: "No community rooms are available right now.", exact: true }).count(), 0);
    await readNavigation(student.page, () => student.page.getByRole("link", { name: "Clear search and filters", exact: true }).click());
    assert.deepEqual([...new URL(student.page.url()).searchParams.entries()], [["tab", "community"]]);
    assert((await visibleNames(student.page)).length > 0);
  });

  await scenario("005F all four deterministic sorts paginate matching results and reset an earlier cursor", async () => {
    for (const sort of ["newest", "oldest", "name_asc", "name_desc"] as const) {
      await goto(student.page, queryURL({ tab: "community", q: "Discovery beacon" }));
      await searchForm(student.page).getByLabel("Sort by", { exact: true }).selectOption(sort);
      await readNavigation(student.page, () => searchForm(student.page).getByRole("button", { name: "Search", exact: true }).click());
      const expected = [...discovery.matches].sort((a, b) => {
        const field = sort.startsWith("name") ? "name" : "createdAt";
        const order = a[field].localeCompare(b[field]) || a.id.localeCompare(b.id);
        return sort === "newest" || sort === "name_desc" ? -order : order;
      }).map(room => room.name);
      assert.deepEqual(await visibleNames(student.page), expected.slice(0, 12));
      assert(!new URL(student.page.url()).searchParams.has("cursor"));
      await readNavigation(student.page, () => student.page.getByRole("link", { name: "Next page", exact: true }).click());
      assert.deepEqual(await visibleNames(student.page), expected.slice(12));
      assert(new URL(student.page.url()).searchParams.has("cursor"));
      await searchForm(student.page).getByLabel("Sort by", { exact: true }).selectOption(sort === "newest" ? "oldest" : "newest");
      await readNavigation(student.page, () => searchForm(student.page).getByRole("button", { name: "Search", exact: true }).click());
      assert(!new URL(student.page.url()).searchParams.has("cursor"), "Changing sorting retained an incompatible pagination cursor.");
      assert.equal((await visibleNames(student.page)).length, 12);
    }
  });

  await scenario("005G details return to the exact combined filtered page without changing membership or read state", async () => {
    await goto(student.page, queryURL({ tab: "community", q: "Discovery beacon", subject: "Mathematics", level: "GCSE", sort: "name_asc" }));
    await readNavigation(student.page, () => student.page.getByRole("link", { name: "Next page", exact: true }).click());
    returnedSearchURL = student.page.url();
    const expected = await visibleNames(student.page);
    assert.equal(expected.length, 3);
    await student.page.getByRole("article").first().getByRole("link").click();
    await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).waitFor();
    const back = new URL((await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).getAttribute("href"))!, fixture.web);
    assert.equal(back.href, returnedSearchURL);
    assert.equal(back.origin, fixture.web.origin);
    await readNavigation(student.page, () => student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).click());
    assert.equal(student.page.url(), returnedSearchURL);
    assert.deepEqual(await visibleNames(student.page), expected);
    assert.deepEqual(await fixture.snapshotRoomState(), searchSnapshot);
  });

  await scenario("005H refresh, browser history and section changes preserve supported state and reset pagination", async () => {
    await readNavigation(student.page, () => student.page.reload());
    assert.equal(student.page.url(), returnedSearchURL);
    assert.equal(await student.page.getByRole("searchbox", { name: "Search rooms", exact: true }).inputValue(), "Discovery beacon");
    await openFilters(student.page);
    assert.equal(await searchForm(student.page).getByLabel("Subject", { exact: true }).inputValue(), "Mathematics");
    assert.equal(await searchForm(student.page).getByLabel("Education level", { exact: true }).inputValue(), "GCSE");
    await readNavigation(student.page, () => student.page.getByRole("link", { name: "Remove Education level: GCSE", exact: true }).click());
    const changedURL = student.page.url();
    assert(!new URL(changedURL).searchParams.has("cursor"));
    await readNavigation(student.page, () => student.page.goBack());
    assert.equal(student.page.url(), returnedSearchURL);
    await openFilters(student.page);
    assert.equal(await searchForm(student.page).getByLabel("Education level", { exact: true }).inputValue(), "GCSE");
    await readNavigation(student.page, () => student.page.goForward());
    assert.equal(student.page.url(), changedURL);
    await openFilters(student.page);
    assert.equal(await searchForm(student.page).getByLabel("Education level", { exact: true }).inputValue(), "");
    await goto(student.page, queryURL({ tab: "my-rooms", visibility: "private", q: "Rowan" }));
    assert.equal(await searchForm(student.page).getByLabel("Membership", { exact: true }).count(), 0);
    await readNavigation(student.page, () => student.page.getByRole("navigation", { name: "Room sections", exact: true }).getByRole("link", { name: "Community Rooms", exact: true }).click());
    assert(!new URL(student.page.url()).searchParams.has("visibility") && !new URL(student.page.url()).searchParams.has("cursor"));
    await openFilters(student.page);
    assert(!await searchForm(student.page).getByLabel("Visibility", { exact: true }).locator("option").evaluateAll(nodes => nodes.some(node => (node as HTMLOptionElement).value === "private")));
  });

  await scenario("005I exact private searches and authorised filter options reveal no inaccessible metadata", async () => {
    const emptyStates: string[] = [];
    for (const q of [fixture.rooms.otherPrivate.name, "A nonexistent private learning group 2099"]) {
      await goto(student.page, queryURL({ tab: "community", q }));
      const empty = student.page.getByRole("heading", { name: "No rooms match your search", exact: true });
      await empty.waitFor();
      assert.equal(await student.page.getByRole("article").count(), 0);
      emptyStates.push(await empty.innerText());
      const options = await student.page.locator("datalist option").evaluateAll(nodes => nodes.map(node => (node as HTMLOptionElement).value));
      assert(!options.includes(discovery.hiddenSubject) && !options.includes(discovery.hiddenLevel));
      assert(!options.includes(discovery.privateSubject) && !options.includes(discovery.privateLevel));
      const response = await student.context.request.get(student.page.url());
      assert.equal(response.status(), 200);
      const cache = response.headers()["cache-control"] ?? "";
      assert(/private|no-store/.test(cache) && !/\bpublic\b|s-maxage/.test(cache));
      const html = await response.text();
      for (const hidden of [discovery.hiddenSubject, discovery.hiddenLevel, discovery.privateSubject, discovery.privateLevel, fixture.members.tutorB.identityId, fixture.members.tutorB.email]) assert(!html.includes(hidden), "Search HTML disclosed inaccessible metadata or tutor identity information.");
    }
    assert.deepEqual(emptyStates, ["No rooms match your search", "No rooms match your search"]);
    await goto(student.page, queryURL({ tab: "community", subject: discovery.hiddenSubject, level: discovery.hiddenLevel }));
    await student.page.getByRole("heading", { name: "No rooms match your search", exact: true }).waitFor();
    assert.equal(await student.page.getByRole("article").count(), 0);
    await goto(student.page, queryURL({ tab: "my-rooms", q: fixture.rooms.private.name, visibility: "private" }));
    assert.deepEqual(await visibleNames(student.page), [fixture.rooms.private.name]);
    const allowedOptions = await student.page.locator("datalist option").evaluateAll(nodes => nodes.map(node => (node as HTMLOptionElement).value));
    assert(allowedOptions.includes(discovery.privateSubject) && allowedOptions.includes(discovery.privateLevel));
    assert(!allowedOptions.includes(discovery.hiddenSubject) && !allowedOptions.includes(discovery.hiddenLevel));
  });

  await scenario("005J search and filter controls work with a keyboard at mobile, tablet and desktop widths", async () => {
    for (const width of [320, 375, 768, 1440]) {
      await student.page.setViewportSize({ width, height: 1000 });
      await goto(student.page, queryURL({ tab: "community", q: "Discovery beacon" }));
      await openFilters(student.page, true);
      const form = searchForm(student.page);
      await form.getByLabel("Subject", { exact: true }).fill("Mathematics");
      await form.getByLabel("Education level", { exact: true }).fill("GCSE");
      await form.getByLabel("Availability", { exact: true }).selectOption("available");
      const apply = form.getByRole("button", { name: "Apply filters", exact: true });
      await apply.focus(); assert(await apply.evaluate(node => node === document.activeElement));
      await readNavigation(student.page, () => student.page.keyboard.press("Enter"));
      assert.equal(new URL(student.page.url()).searchParams.get("subject"), "Mathematics");
      assert.equal(new URL(student.page.url()).searchParams.get("availability"), "available");
      assert.equal((await visibleNames(student.page)).length, 12);
      await openFilters(student.page, true);
      for (const label of ["Subject", "Education level", "Visibility", "Availability", "Membership"]) assert(await form.getByLabel(label, { exact: true }).isVisible());
      await noOverflow(student.page);
      if (width === 375) await fixture.screenshot(student.page, "08-filters-mobile-375");
      if (width === 1440) await fixture.screenshot(student.page, "07-search-desktop-1440");
      await readNavigation(student.page, () => clearAll(student.page).click());
      assert.deepEqual([...new URL(student.page.url()).searchParams.entries()], [["tab", "community"]]);
      await noOverflow(student.page);
    }
    await student.page.setViewportSize({ width: 1440, height: 1000 });
    assert.deepEqual(await fixture.snapshotRoomState(), searchSnapshot, "Discovery changed membership, restrictions, private history boundaries or read state.");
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
