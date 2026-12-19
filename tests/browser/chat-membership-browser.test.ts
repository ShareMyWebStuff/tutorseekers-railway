import assert from "node:assert/strict";
import { test } from "node:test";
import type { APIResponse, BrowserContext, Page, Response as BrowserResponse, Route } from "playwright-core";
import { membershipBrowserFixture } from "./chat-membership-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";

type ActionBody = { token: string };
const directory = "/chat-rooms";
const actionPath = (roomId: string, action: "join" | "leave") => `/api/chat-rooms/${roomId}/${action}`;
const card = (page: Page, name: string) => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
const noOverflow = async (page: Page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Membership controls overflow the page.");

const authenticatedNavigation = async <T>(page: Page, operation: () => Promise<T>, expected: (url: URL) => boolean, title: string | RegExp, settled?: () => Promise<boolean>): Promise<T> => {
  let result!: T, performed = false, readURL: string | undefined, limited: BrowserResponse | undefined;
  const received = (response: BrowserResponse) => { if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) limited = response; };
  const navigated = (frame: import("playwright-core").Frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    // Keep the original selected read URL, including a genuine post-action
    // success fragment, before the page consumes that fragment once.
    if (!readURL && expected(url)) readURL = url.href;
  };
  page.on("response", received); page.on("framenavigated", navigated);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      limited = undefined;
      if (!performed) { result = await operation(); performed = true; }
      else {
        assert(readURL, "A retry must retain the already selected read URL.");
        const response = await page.goto(readURL);
        // Restoring a consumed success fragment can be same-document only.
        // That cannot recover a failed session GET, so force the selected read.
        if (response === null) await page.reload();
      }
      await page.waitForURL(expected);
      readURL ??= page.url();
      await untilTutor(async () => Boolean(limited) || (await page.getByRole("heading", { level: 1, name: title, exact: true }).isVisible()
        && (await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible() || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible())
        && (!settled || await settled())), "Membership navigation did not establish current authenticated content.");
      if (!limited) return result;
      // Only a read is replayed after the observed deadline. An operation
      // that confirmed HTTP 200 is never submitted again by this helper.
      await honourTutorRetryAfter(limited);
    }
    throw new Error("Membership navigation exhausted the bounded observed session retry budget.");
  } finally { page.off("response", received); page.off("framenavigated", navigated); }
};

test("TS-CHAT-006 membership workflows use real Next.js, Better Auth and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await membershipBrowserFixture(t);
  const student = await fixture.signIn("student");
  const rooms = fixture.membershipRooms;
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`membership-${name.split(" ", 1)[0]}`).catch(() => t.diagnostic("Sanitised membership diagnostics were unavailable.")); throw error; }
  });
  const goto = async (page: Page, path: string, title: string | RegExp = "Chat Rooms", initialNavigation?: () => Promise<unknown>) => {
    const url = new URL(path, fixture.web);
    await authenticatedNavigation(page, initialNavigation ?? (() => page.goto(url.href)), value => value.origin === url.origin && value.pathname === url.pathname && value.search === url.search, title);
  };
  const actionBody = (response: BrowserResponse): ActionBody => {
    const value: unknown = response.request().postDataJSON();
    assert(value && typeof value === "object" && !Array.isArray(value));
    assert.deepEqual(Object.keys(value), ["token"], "Membership actions must not send browser-selected identities, roles or generations.");
    assert("token" in value && typeof value.token === "string" && value.token.length > 40);
    return { token: value.token };
  };
  const post = async (context: BrowserContext, roomId: string, action: "join" | "leave", body: ActionBody): Promise<APIResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await context.request.post(fixture.web.origin + actionPath(roomId, action), { headers: { Origin: fixture.web.origin }, data: body });
      if (response.status() !== 429) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("Membership HTTP retries exhausted their bounded actual rate-limit deadlines.");
  };
  const mutate = async (page: Page, roomId: string, action: "join" | "leave", press: () => Promise<void>): Promise<BrowserResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      let response: BrowserResponse | undefined;
      const received = (value: BrowserResponse) => { if (new URL(value.url()).pathname === actionPath(roomId, action) && value.request().method() === "POST") response = value; };
      page.on("response", received);
      try {
        await press();
        await untilTutor(() => Boolean(response), "The membership control did not submit its authenticated request.");
        assert(response);
        if (response.status() !== 429) return response;
        await honourTutorRetryAfter(response);
      } finally { page.off("response", received); }
    }
    throw new Error("Membership controls exhausted their bounded actual rate-limit deadlines.");
  };
  const join = async (page: Page, roomId: string, roomName: string) => {
    const response = await mutate(page, roomId, "join", () => card(page, roomName).getByRole("button", { name: "Join room", exact: true }).click());
    assert.equal(response.status(), 200);
    const body = await response.json() as { ok?: boolean; result?: { membership?: string } };
    assert(body.ok && body.result?.membership === "joined");
    await page.getByRole("status").filter({ hasText: "You have joined" }).waitFor();
    return response;
  };
  const leave = async (page: Page, roomId: string) => {
    return authenticatedNavigation(page, async () => {
      const response = await mutate(page, roomId, "leave", async () => {
        const dialog = page.getByRole("alertdialog");
        if (!await dialog.isVisible()) await page.getByRole("button", { name: "Leave room", exact: true }).click();
        await dialog.getByRole("button", { name: "Leave room", exact: true }).click();
      });
      assert.equal(response.status(), 200);
      return response;
    }, url => url.origin === fixture.web.origin && url.pathname === directory, "Chat Rooms", () => page.getByRole("status").filter({ hasText: "You have left" }).isVisible());
  };
  const detail = (page: Page, key: string, tab = "my-rooms") => goto(page, `${directory}/${rooms[key].id}?${new URLSearchParams({ tab, q: rooms[key].name })}`, rooms[key].name);
  const list = (page: Page, key: string, tab = "tutors", criteria: Record<string, string> = {}) => goto(page, `${directory}?${new URLSearchParams({ tab, q: rooms[key].name, ...criteria })}`);

  let originalGeneration = "", studentHistoricalMessage = "";

  await scenario("A public joining updates counts, My Rooms, refresh and real sign-in persistence", async () => {
    await list(student.page, "primary", "community");
    const beforeURL = student.page.url();
    assert((await card(student.page, rooms.primary.name).innerText()).includes(`1 of ${rooms.primary.maxMembers} members`));
    const response = await join(student.page, rooms.primary.id, rooms.primary.name);
    assert.equal(student.page.url(), beforeURL, "Card joining navigated away from the selected directory.");
    await untilTutor(async () => (await card(student.page, rooms.primary.name).innerText()).includes(`2 of ${rooms.primary.maxMembers} members`), "Joining did not refresh the authoritative member count.");
    assert((await card(student.page, rooms.primary.name).innerText()).includes("Joined"));
    assert.equal(await card(student.page, rooms.primary.name).getByRole("button", { name: "Join room", exact: true }).count(), 0);
    const member = await fixture.membership(rooms.primary.id); assert(member);
    assert.equal(member.membershipRole, "member"); originalGeneration = member.membershipGeneration;
    const audit = await fixture.audit(rooms.primary.id);
    const repeated = await post(student.context, rooms.primary.id, "join", actionBody(response));
    assert.equal(repeated.status(), 200);
    assert.equal((await repeated.json() as { result: { idempotent: boolean } }).result.idempotent, true);
    assert.deepEqual(await fixture.audit(rooms.primary.id), audit);
    assert.equal(await fixture.activeMembers(rooms.primary.id), 2);
    await fixture.screenshot(student.page, "01-membership-joined-1440");
    await list(student.page, "primary", "my-rooms");
    await card(student.page, rooms.primary.name).waitFor();
    await student.page.reload(); await card(student.page, rooms.primary.name).waitFor();
    await student.page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await student.page.waitForURL(url => url.pathname === "/account");
    await fixture.authenticate(student.page, "student");
    await list(student.page, "primary", "my-rooms");
    await card(student.page, rooms.primary.name).waitFor();
    assert.equal((await fixture.membership(rooms.primary.id))?.membershipGeneration, originalGeneration);
    const message = await fixture.send(rooms.primary.id, "Fictional retained student authorship before leaving.", "student");
    studentHistoricalMessage = message.message.id;
    const current = await fixture.membership(rooms.primary.id); assert(current);
    await fixture.repository.changeMembership(fixture.members.admin.actor, { roomId: rooms.primary.id, userId: fixture.members.student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" });
  });

  await scenario("B cancellation keeps membership and confirmed voluntary departure retains history and audits", async () => {
    await detail(student.page, "primary");
    const before = await fixture.membership(rooms.primary.id); assert(before);
    const messages = await fixture.messages(rooms.primary.id);
    const button = student.page.getByRole("button", { name: "Leave room", exact: true });
    await button.click();
    const dialog = student.page.getByRole("alertdialog"); await dialog.waitFor();
    assert(await dialog.getAttribute("aria-labelledby")); assert(await dialog.getAttribute("aria-describedby"));
    assert((await dialog.innerText()).toLowerCase().includes("moderator"));
    await fixture.screenshot(student.page, "02-leave-confirmation-1440");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await untilTutor(() => button.evaluate(node => node === document.activeElement), "Cancelling departure lost focus.");
    assert.deepEqual(await fixture.membership(rooms.primary.id), before);
    const response = await leave(student.page, rooms.primary.id);
    assert.equal(new URL(student.page.url()).searchParams.get("tab"), "my-rooms");
    assert.equal(new URL(student.page.url()).searchParams.get("q"), rooms.primary.name);
    assert.equal(await card(student.page, rooms.primary.name).count(), 0);
    assert.equal((await fixture.membership(rooms.primary.id))?.membershipStatus, "left");
    assert.deepEqual(await fixture.messages(rooms.primary.id), messages);
    const audit = await fixture.audit(rooms.primary.id);
    const repeated = await post(student.context, rooms.primary.id, "leave", actionBody(response));
    assert.equal(repeated.status(), 200);
    assert.equal((await repeated.json() as { result: { idempotent: boolean } }).result.idempotent, true);
    assert.deepEqual(await fixture.audit(rooms.primary.id), audit);
    assert.equal(await fixture.activeMembers(rooms.primary.id), 1);
  });

  await scenario("C rejoining preserves authorship, resets moderator authority and establishes a new history boundary", async () => {
    const departed = await fixture.membership(rooms.primary.id); assert(departed);
    assert.equal(departed.membershipStatus, "left");
    await fixture.send(rooms.primary.id, "Fictional message sent while the member was absent.");
    const expectedStart = (await fixture.room(rooms.primary.id)).nextMessageSequence;
    await list(student.page, "primary", "community");
    await join(student.page, rooms.primary.id, rooms.primary.name);
    const member = await fixture.membership(rooms.primary.id); assert(member);
    assert.equal(member.membershipStatus, "active"); assert.equal(member.membershipRole, "member");
    assert.equal(member.membershipGeneration, String(BigInt(departed.membershipGeneration) + 1n));
    assert.equal(member.version, String(BigInt(departed.version) + 1n));
    assert(BigInt(member.membershipGeneration) > BigInt(originalGeneration));
    assert.equal(member.historyStartSequence, expectedStart);
    assert.equal(member.lastReadSequence, String(BigInt(expectedStart) - 1n));
    const after = await fixture.send(rooms.primary.id, "Fictional message available after the new admission.");
    const history = await fixture.repository.listMessages(fixture.members.student.actor, { roomId: rooms.primary.id, expectedGeneration: member.membershipGeneration });
    assert.deepEqual(history.items.map(message => message.id), [after.message.id]);
    assert((await fixture.messages(rooms.primary.id)).some(message => message.id === studentHistoricalMessage && message.senderIdentityId === fixture.members.student.identityId));
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS amount FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [rooms.primary.id, fixture.members.student.identityId])).rows[0].amount, 1);
  });

  await scenario("D full, locked and approval rooms cannot be joined and private rooms remain concealed", async () => {
    for (const key of ["full", "locked", "approval"] as const) {
      await list(student.page, key);
      const room = card(student.page, rooms[key].name); await room.waitFor();
      assert.equal(await room.getByRole("button", { name: "Join room", exact: true }).count(), 0);
      assert.equal(await room.getByRole("button", { name: "Request to join", exact: true }).count(), key === "approval" ? 1 : 0);
      assert((await room.innerText()).toLowerCase().includes(key === "approval" ? "approval" : key));
      await detail(student.page, key, "tutors");
      assert.equal(await student.page.getByRole("button", { name: "Join room", exact: true }).count(), 0);
      assert.equal(await student.page.getByRole("button", { name: "Request to join", exact: true }).count(), key === "approval" ? 1 : 0);
      assert.equal(await student.page.getByRole("button", { name: /request access|invite|send/i }).count(), 0);
    }
    await list(student.page, "private");
    assert.equal(await student.page.getByRole("article").count(), 0);
    const response = await student.page.goto(`${fixture.web.origin}${directory}/${rooms.private.id}`); assert(response);
    assert.equal(response.status(), 200);
    await student.page.getByRole("heading", { name: "This room is unavailable", exact: true }).waitFor();
    assert(!(await student.page.locator("body").innerText()).includes(rooms.private.name));
    const denied = await post(student.context, rooms.private.id, "join", { token: "invalid-private-admission-capability" });
    assert([400, 401, 403, 404, 409].includes(denied.status()));
    assert(!(await denied.text()).includes(rooms.private.name));
    assert.equal(await fixture.membership(rooms.private.id), null);
  });

  await scenario("E tutor ownership retains Manage room and compulsory membership", async () => {
    const tutor = await fixture.signIn("tutor");
    for (const section of ["my-rooms", "tutors"]) {
      await list(tutor.page, "owner", section);
      const owned = card(tutor.page, rooms.owner.name); await owned.waitFor();
      assert.equal(await owned.getByRole("link", { name: "Manage room", exact: true }).getAttribute("href"), `/tutor/chat-rooms/${rooms.owner.id}`);
      assert.equal(await owned.getByRole("button", { name: "Leave room", exact: true }).count(), 0);
      assert.equal(await owned.getByRole("button", { name: "Join room", exact: true }).count(), 0);
    }
    await list(student.page, "owner", "tutors");
    assert.equal(await card(student.page, rooms.owner.name).getByRole("link", { name: "Manage room", exact: true }).count(), 0);
    await detail(tutor.page, "owner", "tutors");
    assert.equal(await tutor.page.getByRole("link", { name: "Manage room", exact: true }).getAttribute("href"), `/tutor/chat-rooms/${rooms.owner.id}`);
    assert.equal(await tutor.page.getByRole("button", { name: "Leave room", exact: true }).count(), 0);
    assert.equal(await tutor.page.getByRole("button", { name: "Join room", exact: true }).count(), 0);
    assert.equal((await fixture.membership(rooms.owner.id, "tutor"))?.membershipStatus, "active");
  });

  await scenario("F an original leave request held in another tab cannot remove a newer membership", async () => {
    const second = await student.context.newPage(); fixture.observe(second);
    const url = fixture.web.origin + actionPath(rooms.stale.id, "leave");
    let release!: () => void, held: ActionBody | undefined, staleResponse: BrowserResponse | undefined, failed = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const received = (response: BrowserResponse) => { if (response.url() === url && response.request().method() === "POST") staleResponse = response; };
    const requestFailed = (request: import("playwright-core").Request) => { if (request.url() === url && request.method() === "POST") failed = true; };
    const handler = async (route: Route) => {
      const value: unknown = route.request().postDataJSON();
      assert(value && typeof value === "object" && "token" in value && typeof value.token === "string");
      held = { token: value.token };
      await gate;
      await route.continue().catch(() => { failed = true; });
    };
    second.on("response", received); second.on("requestfailed", requestFailed);
    await second.route(url, handler);
    try {
      await detail(second, "stale", "tutors");
      const before = await fixture.membership(rooms.stale.id); assert(before);
      await second.getByRole("button", { name: "Leave room", exact: true }).click();
      const dialog = second.getByRole("alertdialog");
      const confirmation = dialog.getByRole("button", { name: "Leave room", exact: true });
      const submittedButton = await confirmation.elementHandle(); assert(submittedButton);
      await confirmation.click();
      await untilTutor(() => Boolean(held), "The second tab did not retain its original submitted action.");
      assert(await submittedButton.isDisabled(), "A pending departure could be submitted twice.");
      await submittedButton.dispose();
      await student.page.bringToFront();
      await detail(student.page, "stale", "tutors");
      await leave(student.page, rooms.stale.id);
      const departed = await fixture.membership(rooms.stale.id); assert(departed);
      assert.equal(departed.membershipStatus, "left");
      assert.equal(departed.membershipGeneration, String(BigInt(before.membershipGeneration) + 1n));
      await list(student.page, "stale");
      await join(student.page, rooms.stale.id, rooms.stale.name);
      const newer = await fixture.membership(rooms.stale.id); assert(newer);
      assert.equal(newer.membershipGeneration, String(BigInt(departed.membershipGeneration) + 1n));
      const audit = await fixture.audit(rooms.stale.id);
      release();
      await untilTutor(() => Boolean(staleResponse) || failed, "The original second-tab request did not finish or abort safely.");
      assert(held);
      let status = staleResponse?.status();
      if (status === 429) { assert(staleResponse); await honourTutorRetryAfter(staleResponse); }
      if (failed || status === 429) status = (await post(student.context, rooms.stale.id, "leave", held)).status();
      assert.equal(status, 409, "An original departure intention applied to a newer membership.");
      assert.deepEqual(await fixture.membership(rooms.stale.id), newer);
      assert.deepEqual(await fixture.audit(rooms.stale.id), audit);
    } finally {
      release(); await second.unroute(url, handler);
      second.off("response", received); second.off("requestfailed", requestFailed);
      await second.close();
    }
  });

  await scenario("G joining from Not joined results preserves search criteria and removes the joined room", async () => {
    const criteria = { subject: "Mathematics", level: "GCSE", visibility: "public", availability: "available", membership: "not_joined", sort: "name_asc" };
    await list(student.page, "search", "tutors", criteria);
    const before = new URL(student.page.url()).searchParams;
    await join(student.page, rooms.search.id, rooms.search.name);
    await untilTutor(async () => await card(student.page, rooms.search.name).count() === 0, "Joining did not remove the room from Not joined results.");
    const after = new URL(student.page.url()).searchParams;
    for (const [key, value] of before) if (key !== "cursor") assert.equal(after.get(key), value);
    assert(!after.has("cursor"));
    assert.equal((await fixture.membership(rooms.search.id))?.membershipStatus, "active");
  });

  await scenario("H mobile membership and confirmation controls support keyboard interaction without overflow", async () => {
    for (const width of [320, 375, 768, 1440]) {
      await student.page.setViewportSize({ width, height: 1000 });
      await list(student.page, "mobile");
      await card(student.page, rooms.mobile.name).getByRole("button", { name: "Join room", exact: true }).waitFor();
      await noOverflow(student.page);
      if (width !== 375) continue;
      await join(student.page, rooms.mobile.id, rooms.mobile.name);
      await detail(student.page, "mobile", "tutors");
      const leaveButton = student.page.getByRole("button", { name: "Leave room", exact: true });
      await leaveButton.focus(); await student.page.keyboard.press("Enter");
      const dialog = student.page.getByRole("alertdialog"); await dialog.waitFor();
      await student.page.keyboard.press("Tab");
      assert(await dialog.evaluate(node => node.contains(document.activeElement)), "Keyboard focus escaped the leave confirmation.");
      await noOverflow(student.page); await fixture.screenshot(student.page, "03-membership-mobile-375");
      await student.page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await untilTutor(() => leaveButton.evaluate(node => node === document.activeElement), "Escape did not restore focus to Leave room.");
      assert.equal((await fixture.membership(rooms.mobile.id))?.membershipStatus, "active");
      await leave(student.page, rooms.mobile.id);
      assert.equal((await fixture.membership(rooms.mobile.id))?.membershipStatus, "left");
    }
    await student.page.setViewportSize({ width: 1440, height: 1000 });
  });

  await scenario("I private departure conceals metadata and suspended members retain minimal self-only departure", async () => {
    await detail(student.page, "privateJoined");
    await student.page.getByRole("button", { name: "Leave room", exact: true }).click();
    const dialog = student.page.getByRole("alertdialog"); await dialog.waitFor();
    assert(/invitation|approval/.test((await dialog.innerText()).toLowerCase()));
    await leave(student.page, rooms.privateJoined.id);
    await goto(student.page, `${directory}/${rooms.privateJoined.id}`, "This room is unavailable");
    assert(!(await student.page.locator("body").innerText()).includes(rooms.privateJoined.name));
    await detail(student.page, "suspendedDeparture");
    const current = await fixture.room(rooms.suspendedDeparture.id);
    await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: current.id, expectedVersion: current.version, status: "suspended" });
    await goto(student.page, `${directory}/${current.id}`, "This room is unavailable");
    const concealed = await student.page.locator("body").innerText();
    assert(!concealed.includes(current.name) && !concealed.includes(current.description!));
    const departure = student.page.getByRole("link", { name: "Manage my departure", exact: true });
    const departureHref = (await departure.getAttribute("href"))!;
    assert.equal(new URL(departureHref, fixture.web).pathname, `${directory}/${current.id}/leave`);
    await goto(student.page, departureHref, "Leave a room", () => departure.click());
    const minimal = await student.page.locator("body").innerText();
    for (const protectedValue of [current.name, current.description!, current.subject!, current.rules!, "Protected suspended message excluded from minimal departure."]) assert(!minimal.includes(protectedValue));
    const history = await fixture.messages(current.id);
    await fixture.screenshot(student.page, "04-minimal-self-departure-1440");
    await leave(student.page, current.id);
    assert.equal((await fixture.membership(current.id))?.membershipStatus, "left");
    assert.deepEqual(await fixture.messages(current.id), history);
    await goto(student.page, `${directory}/${current.id}`, "This room is unavailable");
    assert.equal(await student.page.getByRole("link", { name: "Manage my departure", exact: true }).count(), 0);
  });

  await scenario("J a real account switch cannot apply the previous member's original action token", async () => {
    await list(student.page, "switch");
    const url = fixture.web.origin + actionPath(rooms.switch.id, "join");
    let captured: ActionBody | undefined;
    const capture = async (route: Route) => {
      const body: unknown = route.request().postDataJSON();
      assert(body && typeof body === "object" && "token" in body && typeof body.token === "string");
      captured = { token: body.token };
      // A controlled transport loss records the real displayed capability
      // without performing its mutation. Permissions are never mocked.
      await route.abort("failed");
    };
    await student.page.route(url, capture);
    try {
      await card(student.page, rooms.switch.name).getByRole("button", { name: "Join room", exact: true }).click();
      await untilTutor(() => Boolean(captured), "The displayed action did not carry its original session capability.");
      const failure = card(student.page, rooms.switch.name).getByRole("alert");
      await failure.waitFor();
      assert((await failure.innerText()).includes("try this same action again"));
      assert.equal(await fixture.membership(rooms.switch.id), null);
    } finally { await student.page.unroute(url, capture); }
    const audit = await fixture.audit(rooms.switch.id);
    await student.page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await student.page.waitForURL(value => value.pathname === "/account");
    await fixture.authenticate(student.page, "guardian");
    assert(captured);
    const response = await post(student.context, rooms.switch.id, "join", captured);
    assert.equal(response.status(), 409);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "CONFLICT");
    assert.equal(await fixture.membership(rooms.switch.id), null);
    assert.equal(await fixture.membership(rooms.switch.id, "guardian"), null);
    assert.deepEqual(await fixture.audit(rooms.switch.id), audit);
  });
  assert.equal(fixture.diagnostics.pageErrors, 0, "Membership workflows reported uncaught JavaScript errors.");
  assert.equal(fixture.directoryPageErrors.length, 0);
});

test("same-document session retry reloads only the selected read after a successful action", async () => {
  const selected = "http://localhost:3000/chat-rooms?tab=my-rooms#room-left";
  let current = selected, mutations = 0, reads = 0, reloads = 0, ready = false, sameDocument = false;
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const emit = (name: string, value: unknown) => { for (const listener of listeners.get(name) ?? []) listener(value); };
  const frame = { url: () => current };
  const page = {
    on(name: string, listener: (value: unknown) => void) { const entries = listeners.get(name) ?? new Set(); entries.add(listener); listeners.set(name, entries); },
    off(name: string, listener: (value: unknown) => void) { listeners.get(name)?.delete(listener); },
    mainFrame: () => frame,
    url: () => current,
    async goto(url: string) { assert.equal(url, selected); reads++; current = url; sameDocument = true; return null; },
    async reload() { assert.equal(current, selected); reloads++; ready = true; return {}; },
    async waitForURL(expected: (url: URL) => boolean) { assert(expected(new URL(current))); },
    getByRole: () => ({ isVisible: async () => {
      assert(!sameDocument || reloads > 0, "A fragment-only retry must reload before inspecting stale authenticated content");
      return ready;
    } }),
  } as unknown as Page;
  const result = await authenticatedNavigation(page, async () => {
    mutations++; emit("framenavigated", frame);
    current = selected.replace("#room-left", "");
    emit("response", { url: () => "http://localhost:3000/api/auth/get-session", status: () => 429, headers: () => ({ "retry-after": "0" }) });
    return "confirmed mutation";
  }, url => url.pathname === "/chat-rooms", "Chat Rooms", async () => ready);
  assert.equal(result, "confirmed mutation");
  assert.equal(mutations, 1, "A successful membership mutation is never replayed");
  assert.equal(reads, 1); assert.equal(reloads, 1);
  assert.equal(current, selected, "The original success fragment and directory criteria survive the fresh read");
  assert([...listeners.values()].every(entries => entries.size === 0), "Navigation listeners are released");
});
