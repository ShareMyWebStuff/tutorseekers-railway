import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page, Response as BrowserResponse, Route } from "playwright-core";
import { roomMessageLimits } from "../../src/lib/chat-rooms/message-config.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { messagesBrowserFixture } from "./chat-messages-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const bubbles = (page: Page) => history(page).locator("article[data-message-id]");
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const endpoint = (id: string) => `/api/chat-rooms/${id}/messages`;
type Submission = { body: string; clientMessageId: string };

test("TS-CHAT-008 persistent group messages use real Next.js, Better Auth and PostgreSQL", { timeout: 900_000 }, async t => {
  const fixture = await messagesBrowserFixture(t);
  const student = await fixture.signIn("student"), tutor = await fixture.signIn("tutor"), guardian = await fixture.signIn("guardian");
  const rooms = fixture.messageRooms;
  const accounts = new Map<Page, "student" | "guardian" | "tutor">([[student.page, "student"], [guardian.page, "guardian"], [tutor.page, "tutor"]]);
  let privateBefore = await fixture.privateState();
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`messages-${name.split(" ", 1)[0]}`).catch(() => t.diagnostic("Sanitised message diagnostics were unavailable.")); throw error; }
  });
  const readHeadroom = async (page: Page) => {
    const account = accounts.get(page); assert(account);
    const current = (await fixture.pool.query<{ requestCount: number; remainingSeconds: number }>('SELECT "requestCount",GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS "remainingSeconds" FROM chat_room_message_rate_limit WHERE "userId"=$1 AND action=\'message-read\'', [fixture.members[account].userId])).rows[0];
    if (!current || current.remainingSeconds === 0 || current.requestCount < roomMessageLimits.readDefault - 6) return;
    assert(Number.isSafeInteger(current.remainingSeconds) && current.remainingSeconds > 0 && current.remainingSeconds <= 60);
    console.log("Scoped room read pacing:", { requestCount: current.requestCount, limit: roomMessageLimits.readDefault, remainingSeconds: current.remainingSeconds });
    await new Promise<void>(resolve => setTimeout(resolve, current.remainingSeconds * 1_000));
  };
  const authenticatedNavigation = async (page: Page, path: string, title: string, operation?: () => Promise<unknown>) => {
    const target = new URL(path, fixture.web);
    let limited: BrowserResponse | undefined;
    const received = (response: BrowserResponse) => { if (new URL(response.url()).pathname === "/api/auth/get-session" && response.status() === 429) limited = response; };
    page.on("response", received);
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (target.pathname.endsWith("/chat")) await readHeadroom(page);
        limited = undefined;
        if (attempt === 0 && operation) await operation(); else await page.goto(target.href);
        await page.waitForURL(url => url.pathname === target.pathname && url.search === target.search);
        await untilTutor(async () => Boolean(limited) || (await page.getByRole("heading", { level: 1, name: title, exact: true }).isVisible()
          && (await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible() || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible())), "Message navigation did not establish the current authenticated page.");
        if (!limited) return;
        // The operation runs once. Only its selected GET URL is replayed after
        // an actual observed deadline; a confirmed write is never repeated.
        await honourTutorRetryAfter(limited);
      }
      throw new Error("Message navigation exhausted its bounded observed session retry budget.");
    } finally { page.off("response", received); }
  };
  const open = async (page: Page, key: string) => {
    await authenticatedNavigation(page, `/chat-rooms/${rooms[key].id}/chat`, rooms[key].name);
    await history(page).waitFor();
    await untilTutor(async () => !await page.getByText("Checking room access…", { exact: true }).isVisible(), "The room's initial authority check did not settle.");
  };
  const assertPrivate = (value: string) => {
    for (const member of Object.values(fixture.members)) for (const field of [member.email, member.identityId, member.userId]) assert(!value.includes(field), "A room message response exposed protected sender information.");
    for (const field of ["senderIdentityId", "senderMembershipGeneration", "messageSequence", "membershipGeneration", "historyStartSequence", "lastReadSequence", "restrictionRevision"]) assert(!value.includes(`"${field}"`), `A message response exposed ${field}.`);
  };
  const privateResponse = async (response: BrowserResponse) => {
    const cache = response.headers()["cache-control"] ?? "";
    assert(/private|no-store/.test(cache) && !/\bpublic\b|s-maxage/.test(cache), "A message response permits shared caching.");
    assertPrivate(await response.text());
  };
  const submitted = (response: BrowserResponse): Submission => {
    const body: unknown = response.request().postDataJSON();
    assert(body && typeof body === "object" && !Array.isArray(body));
    assert.deepEqual(Object.keys(body).sort(), ["body", "clientMessageId"]);
    assert("body" in body && typeof body.body === "string" && "clientMessageId" in body && typeof body.clientMessageId === "string");
    assert.match(body.clientMessageId, /^[0-9a-f-]{36}$/i);
    assert(response.request().headers()["x-chat-context"], "A send did not carry the displayed session-bound context.");
    return { body: body.body, clientMessageId: body.clientMessageId };
  };
  const request = async (page: Page, roomId: string, kind: "read" | "send", operation: () => Promise<void>) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await readHeadroom(page);
      let response: BrowserResponse | undefined;
      const path = endpoint(roomId) + (kind === "read" ? "/reconcile" : "");
      const received = (value: BrowserResponse) => { if (new URL(value.url()).pathname === path && value.request().method() === "POST") response = value; };
      page.on("response", received);
      try {
        // A definitive 429 keeps an editable draft. After its actual deadline,
        // the user submits it with Send; ambiguous delivery alone has Retry.
        await (attempt === 0 || kind === "read" ? operation() : page.getByRole("button", { name: "Send message", exact: true }).click());
        await untilTutor(() => Boolean(response), "The message control did not complete its authenticated HTTP request.");
        assert(response);
        if (response.status() !== 429) return response;
        await honourTutorRetryAfter(response);
      } finally { page.off("response", received); }
    }
    throw new Error("Message HTTP actions exhausted their bounded actual rate-limit deadlines.");
  };
  const visible = async (page: Page, body: string) => history(page).getByText(body, { exact: true }).waitFor();
  const send = async (page: Page, key: string, body: string, keyboard = false) => {
    await composer(page).fill(body);
    const response = await request(page, rooms[key].id, "send", () => keyboard ? composer(page).press("Enter") : page.getByRole("button", { name: "Send message", exact: true }).click());
    assert.equal(response.status(), 200); assert.equal(submitted(response).body, body);
    await privateResponse(response); await visible(page, body);
    return response;
  };
  const refresh = async (page: Page, key: string) => {
    const response = await request(page, rooms[key].id, "read", () => page.getByRole("button", { name: "Refresh messages", exact: true }).click());
    assert.equal(response.status(), 200); await privateResponse(response);
    return response;
  };
  const ids = (page: Page) => bubbles(page).evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id")));
  const noOverflow = async (page: Page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "The message workspace overflows horizontally.");
  const assertSharedHistory = async (page: Page, expected: readonly string[]) => {
    await untilTutor(async () => (await ids(page)).length === expected.length, "The shared conversation did not reconcile all authorised messages.");
    assert.deepEqual(await ids(page), expected, "Shared history has a gap, duplicate or incorrect sequence order.");
  };

  await scenario("A two members exchange persisted messages and joined navigation preserves directory criteria", async () => {
    const search = new URLSearchParams({ tab: "my-rooms", q: rooms.shared.name, subject: "Mathematics", sort: "name_asc" });
    await authenticatedNavigation(student.page, `/chat-rooms?${search}`, "Chat Rooms");
    const card = student.page.getByRole("article").filter({ has: student.page.getByRole("heading", { name: rooms.shared.name, exact: true }) });
    const link = card.getByRole("link", { name: "Open chat", exact: true });
    const href = new URL((await link.getAttribute("href"))!, fixture.web);
    assert.equal(href.pathname, `/chat-rooms/${rooms.shared.id}/chat`);
    for (const [key, value] of search) assert.equal(href.searchParams.get(key), value);
    await authenticatedNavigation(student.page, href.href, rooms.shared.name, () => link.click()); await history(student.page).waitFor();
    const back = new URL((await student.page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).getAttribute("href"))!, fixture.web);
    for (const [key, value] of search) assert.equal(back.searchParams.get(key), value);
    await open(tutor.page, "shared");
    const question = "Tutor: shall we practise algebra together?";
    const reply = "Student: yes, let us start with a quadratic equation.";
    await send(tutor.page, "shared", question); await refresh(student.page, "shared"); await visible(student.page, question);
    await send(student.page, "shared", reply); await refresh(tutor.page, "shared"); await visible(tutor.page, reply);
    const stored = await fixture.messages(rooms.shared.id); assert.equal(stored.length, 2);
    for (const page of [student.page, tutor.page]) {
      await open(page, "shared"); await visible(page, reply);
      // A first-unread anchor can place the earlier own message on the older
      // side. Traverse the actual history control before asserting that the
      // entire persisted exchange survives reload in canonical order.
      const older = page.getByRole("button", { name: "Load older messages", exact: true });
      if (await older.isVisible()) {
        const response = await request(page, rooms.shared.id, "read", () => older.click());
        assert.equal(response.status(), 200); await privateResponse(response);
      }
      await assertSharedHistory(page, stored.map(message => message.id));
      assert.equal(await bubbles(page).filter({ hasText: page === student.page ? reply : question }).getAttribute("data-own"), "true");
      assert.equal(await bubbles(page).filter({ hasText: page === student.page ? question : reply }).getAttribute("data-own"), "false");
      assert.equal(await history(page).locator("time[dateTime]").count(), 2);
    }
    const detail = await student.context.request.get(`${fixture.web.origin}/chat-rooms/${rooms.shared.id}`);
    assert.equal(detail.status(), 200);
    const html = await detail.text(); assert(!html.includes(question) && !html.includes(reply), "Room information exposed conversation bodies.");
    await student.page.getByText("Room information", { exact: true }).click();
    assert((await student.page.locator("main").innerText()).includes(rooms.shared.rules!));
    assert.equal(await student.page.getByRole("button", { name: "Leave room", exact: true }).count(), 1);
    assert.deepEqual(await fixture.privateState(), privateBefore);
  });

  await scenario("B three real members share chronological history and sends do not skip intervening sequence 101", async () => {
    // Reach exactly sequence 100 through canonical persistence. Browsers then
    // explicitly resume previously read history. TS-CHAT-012 opens an unread
    // backlog at its first unread item; that separate behavior is covered by
    // chat-unread-browser.test.ts rather than changing this latest-page race.
    for (let index = (await fixture.messages(rooms.shared.id)).length + 1; index <= 100; index++) await fixture.send(rooms.shared.id, `Shared preparation ${String(index).padStart(3, "0")}.`);
    for (const key of ["student", "tutor", "guardian"] as const) {
      const member = await fixture.member(rooms.shared.id, key); assert(member);
      await fixture.repository.advanceRead(fixture.members[key].actor, { roomId: rooms.shared.id, expectedGeneration: member.membershipGeneration, sequence: "100" });
    }
    const readBefore = await fixture.sharedReadState();
    for (const page of [student.page, tutor.page, guardian.page]) await open(page, "shared");
    const first = "Tutor sequence 101: an intervening explanation.";
    const second = "Student sequence 102: my answer follows that explanation.";
    const third = "Guardian sequence 103: thank you both.";
    await send(tutor.page, "shared", first);
    await send(student.page, "shared", second);
    await visible(student.page, first);
    await send(guardian.page, "shared", third);
    const stored = await fixture.messages(rooms.shared.id);
    assert.deepEqual(stored.slice(-3).map(message => message.messageSequence), ["101", "102", "103"]);
    const expected = stored.slice(50).map(message => message.id);
    for (const page of [student.page, tutor.page, guardian.page]) {
      await refresh(page, "shared"); await assertSharedHistory(page, expected);
      for (const body of [first, second, third]) await visible(page, body);
    }
    assert.deepEqual(await fixture.privateState(), privateBefore);
    const readAfter = await fixture.sharedReadState(), maximum = BigInt(stored.at(-1)!.messageSequence);
    assert.deepEqual(readAfter.map(member => member.identityId), readBefore.map(member => member.identityId));
    for (const member of readAfter) {
      const prior = readBefore.find(value => value.identityId === member.identityId); assert(prior);
      assert(BigInt(member.lastReadSequence) >= BigInt(prior.lastReadSequence), "A persisted room cursor moved backwards.");
      assert(BigInt(member.lastReadSequence) <= maximum, "A room cursor advanced beyond committed messages.");
      assert(member.lastReadAt !== null, "The explicit existing read position lost its persisted timestamp.");
    }
  });

  await scenario("C older pages preserve a visible anchor and blocking removes already displayed author content", async () => {
    const stored = await fixture.messages(rooms.history.id);
    const member = await fixture.member(rooms.history.id); assert(member);
    await fixture.repository.advanceRead(fixture.members.student.actor, { roomId: rooms.history.id, expectedGeneration: member.membershipGeneration, sequence: stored.at(-1)!.messageSequence });
    await open(student.page, "history");
    await assertSharedHistory(student.page, stored.slice(-50).map(message => message.id));
    assert(await history(student.page).evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 5), "Opening history did not position the latest message.");
    await history(student.page).evaluate(node => { node.scrollTop = node.scrollHeight * 0.35; });
    const anchor = await history(student.page).evaluate(node => {
      const top = node.getBoundingClientRect().top;
      const article = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().top >= top + 8);
      assertElement(article); return { id: article.dataset.messageId!, y: article.getBoundingClientRect().top };
      function assertElement(value: HTMLElement | undefined): asserts value is HTMLElement { if (!value) throw new Error("No visible history anchor."); }
    });
    const older = student.page.getByRole("button", { name: "Load older messages", exact: true });
    await older.evaluate(node => (node as HTMLElement).focus({ preventScroll: true }));
    const response = await request(student.page, rooms.history.id, "read", () => student.page.keyboard.press("Enter"));
    assert.equal(response.status(), 200); await privateResponse(response);
    await assertSharedHistory(student.page, stored.map(message => message.id));
    const after = await history(student.page).locator(`article[data-message-id="${anchor.id}"]`).boundingBox(); assert(after);
    assert(Math.abs(after.y - anchor.y) <= 4, "Prepending older history moved the visible message anchor.");
    assert.equal(await student.page.getByRole("button", { name: "Load older messages", exact: true }).count(), 0);
    const appended = "A new tutor explanation while the student reads older history.";
    await fixture.send(rooms.history.id, appended); await refresh(student.page, "history"); await visible(student.page, appended);
    await student.page.getByRole("button", { name: "Jump to latest", exact: true }).click();
    assert(await history(student.page).evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 5));
    assert.deepEqual(await fixture.privateState(), privateBefore);
    const messaging = createMessagingRepository(fixture.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
    await messaging.blockUser(fixture.members.student.actor, fixture.members.guardian.userId);
    await refresh(student.page, "history");
    await untilTutor(async () => !(await history(student.page).innerText()).includes(fixture.historyBodies[61]), "A completed authority refresh retained a newly blocked author's message.");
    assert((await history(student.page).innerText()).includes(appended));
    for (const body of fixture.historyBodies.filter((_, index) => index % 2 === 1)) assert(!(await history(student.page).innerText()).includes(body));
    await messaging.unblockUser(fixture.members.student.actor, fixture.members.guardian.userId);
    // Blocking deliberately uses the private messaging policy. Snapshot its
    // own effects separately from the room operations checked above/below.
    privateBefore = await fixture.privateState();
  });

  await scenario("D a lost successful response retries the original logical ID exactly once", async () => {
    await open(student.page, "shared");
    const url = fixture.web.origin + endpoint(rooms.shared.id);
    const body = "A persisted message whose successful HTTP response is deliberately lost.";
    let original: Submission | undefined, committed = false;
    const lose = async (route: Route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      original = route.request().postDataJSON() as Submission;
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await route.fetch();
        if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
        assert.equal(response.status(), 200); committed = true; await route.abort("failed"); return;
      }
      throw new Error("The real lost-response request exhausted observed rate-limit deadlines.");
    };
    await student.page.route(url, lose);
    try {
      await composer(student.page).fill(body); await student.page.getByRole("button", { name: "Send message", exact: true }).click();
      await untilTutor(() => committed, "The interrupted response was not backed by actual successful persistence.");
      await student.page.getByRole("button", { name: "Retry message", exact: true }).waitFor();
      assert.equal(await composer(student.page).inputValue(), body, "A temporary failure discarded unsent text.");
      assert(original); assert.equal((await fixture.messages(rooms.shared.id)).filter(message => message.clientMessageId === original!.clientMessageId).length, 1);
    } finally { await student.page.unroute(url, lose); }
    const response = await request(student.page, rooms.shared.id, "send", () => student.page.getByRole("button", { name: "Retry message", exact: true }).click());
    assert.equal(response.status(), 200); assert.deepEqual(submitted(response), original);
    assert.equal((await response.json() as { result: { idempotent: boolean } }).result.idempotent, true);
    await visible(student.page, body);
    const stored = (await fixture.messages(rooms.shared.id)).filter(message => message.clientMessageId === original!.clientMessageId);
    assert.equal(stored.length, 1); assert.equal(stored[0].body, body);
    assert.equal(await bubbles(student.page).filter({ hasText: body }).count(), 1);
    assert.equal(await composer(student.page).inputValue(), "");
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pendingBody = "A saved submission with its successful response temporarily held.";
    const newerDraft = "New typing entered while the preceding submission is still pending.";
    const hold = async (route: Route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      const response = await route.fetch(); assert.equal(response.status(), 200); held = true;
      await gate; await route.fulfill({ response });
    };
    await student.page.route(url, hold);
    try {
      await composer(student.page).fill(pendingBody);
      const pending = request(student.page, rooms.shared.id, "send", () => student.page.getByRole("button", { name: "Send message", exact: true }).click());
      await untilTutor(() => held, "The actual saved submission did not remain pending for the typing check.");
      assert(await student.page.getByRole("button", { name: "Sending…", exact: true }).isDisabled());
      await composer(student.page).fill(newerDraft); release();
      const previous = await pending; assert.equal(previous.status(), 200);
      await visible(student.page, pendingBody);
      assert.equal(await composer(student.page).inputValue(), newerDraft, "Confirmed persistence discarded text entered after submission.");
      await student.page.unroute(url, hold);
      const next = await send(student.page, "shared", newerDraft);
      assert.notEqual(submitted(next).clientMessageId, submitted(previous).clientMessageId, "Changed text reused the preceding logical submission ID.");
    } finally { release(); await student.page.unroute(url, hold); }
    assert.deepEqual(await fixture.privateState(), privateBefore);
  });

  await scenario("E owner-only and locked rooms retain permitted history without an enabled member composer", async () => {
    await open(student.page, "readonly"); await visible(student.page, fixture.readOnlyBody);
    assert.equal(await composer(student.page).count(), 0);
    assert((await student.page.locator("main").innerText()).includes("Only the room tutor can post messages."));
    await open(tutor.page, "readonly");
    const announcement = "The eligible tutor can post this follow-up announcement.";
    await send(tutor.page, "readonly", announcement); await refresh(student.page, "readonly"); await visible(student.page, announcement);
    const current = await fixture.room(rooms.readonly.id);
    await fixture.repository.changeRoomStatus(fixture.members.tutor.actor, { roomId: current.id, expectedVersion: current.version, status: "locked" });
    await open(student.page, "readonly"); await visible(student.page, announcement);
    assert.equal(await composer(student.page).count(), 0);
    assert((await student.page.locator("main").innerText()).includes("This room is locked. You can still read available messages."));
    assert.deepEqual(await fixture.privateState(), privateBefore);
  });

  await scenario("F confirmed membership removal clears protected messages and drafts", async () => {
    await open(student.page, "revocation"); await visible(student.page, fixture.revokedBody);
    const draft = "Protected unsent revision draft cleared after removal.";
    await composer(student.page).fill(draft);
    const member = await fixture.member(rooms.revocation.id); assert(member);
    await fixture.repository.changeMembership(fixture.members.admin.actor, { roomId: rooms.revocation.id, userId: fixture.members.student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" });
    await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await student.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    assert.equal(await history(student.page).count(), 0); assert.equal(await composer(student.page).count(), 0);
    const text = await student.page.locator("body").innerText(); assert(!text.includes(fixture.revokedBody) && !text.includes(draft));
    assert(!(await student.page.content()).includes(fixture.revokedBody), "Revocation retained protected message text in the DOM.");
    const denied = await student.context.request.get(`${fixture.web.origin}/chat-rooms/${rooms.revocation.id}/chat`);
    assert.equal(denied.status(), 200); assert(!(await denied.text()).includes(fixture.revokedBody));
    assert.deepEqual(await fixture.privateState(), privateBefore);
  });

  await scenario("G real sign-out and account switching cannot restore an old private response or draft", async () => {
    await open(student.page, "switch"); await visible(student.page, fixture.switchedBody);
    const draft = "The original student's private unsent draft.";
    await composer(student.page).fill(draft);
    const latePrivateBody = "A later private response that must never populate the replacement account.";
    await fixture.send(rooms.switch.id, latePrivateBody);
    const url = fixture.web.origin + endpoint(rooms.switch.id) + "/reconcile";
    let release!: () => void, captured = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const hold = async (route: Route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      const response = await route.fetch(); assert.equal(response.status(), 200);
      assert((await response.text()).includes(latePrivateBody), "The held read did not contain actual protected message content."); captured = true;
      await gate; await route.fulfill({ response }).catch(() => undefined);
    };
    await student.page.route(url, hold);
    try {
      await student.page.getByRole("button", { name: "Refresh messages", exact: true }).click();
      await untilTutor(() => captured, "The old account's actual successful read was not held before switching.");
      await student.page.getByRole("button", { name: "Sign Out", exact: true }).click();
      await student.page.waitForURL(value => value.pathname === "/account");
      await fixture.authenticate(student.page, "guardian");
      accounts.set(student.page, "guardian");
      await open(student.page, "shared");
      release(); await student.page.unroute(url, hold);
      await student.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const text = await student.page.locator("body").innerText(); assert(!text.includes(fixture.switchedBody) && !text.includes(latePrivateBody) && !text.includes(draft));
      assert.equal(await composer(student.page).inputValue(), "");
      assert.equal(await student.page.evaluate(value => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(item => item.includes(value)), draft), false);
      await authenticatedNavigation(student.page, `/chat-rooms/${rooms.switch.id}/chat`, "Room chat unavailable");
      const concealed = await student.page.locator("body").innerText();
      for (const value of [rooms.switch.name, fixture.switchedBody, latePrivateBody, draft]) assert(!concealed.includes(value));
      assert.equal(await composer(student.page).count(), 0);
    } finally { release(); await student.page.unroute(url, hold); }
    assert.deepEqual(await fixture.privateState(), privateBefore);
  });

  await scenario("H responsive composer supports Unicode, multiline, IME and plain long text", async () => {
    const page = guardian.page; await open(page, "shared");
    const path = endpoint(rooms.shared.id); let sends = 0, reads = 0;
    const observed = (response: BrowserResponse) => {
      const actual = new URL(response.url()).pathname, method = response.request().method();
      if (method === "POST" && actual === path) sends++;
      else if (method === "GET" && actual === path || method === "POST" && [path + "/reconcile", path + "/authority"].includes(actual)) reads++;
    };
    page.on("response", observed);
    try {
      const initialReads = reads;
      await composer(page).fill("A multiline mathematical explanation 🙂");
      await composer(page).press("Shift+Enter"); await composer(page).press("End"); await composer(page).type("Second line: α + β = γ.");
      const multiline = await composer(page).inputValue(); assert(multiline.includes("\n")); assert.equal(sends, 0);
      await composer(page).evaluate(node => {
        node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "数" }));
        node.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter", isComposing: true }));
        node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "数" }));
      });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(sends, 0, "Enter submitted while an input method editor was composing."); assert.equal(reads, initialReads, "Typing started background room-history retrieval.");
      const response = await request(page, rooms.shared.id, "send", () => composer(page).press("Enter"));
      assert.equal(response.status(), 200); assert.equal(submitted(response).body, multiline); await visible(page, multiline);
      await composer(page).fill(" "); assert(await page.getByRole("button", { name: "Send message", exact: true }).isDisabled());
      await composer(page).fill("x".repeat(10_001)); assert(await page.getByRole("button", { name: "Send message", exact: true }).isDisabled());
      const long = `Unicode revision 🧮\n${"unbroken".repeat(180)}\n<img src=x onerror=alert('unsafe')>`;
      await send(page, "shared", long); assert.equal(await history(page).locator('img[src="x"]').count(), 0);
      for (const width of [320, 375, 768, 1440]) {
        await page.setViewportSize({ width, height: 1000 }); await noOverflow(page);
        const input = await composer(page).boundingBox(), button = await page.getByRole("button", { name: "Send message", exact: true }).boundingBox(); assert(input && button);
        assert(input.width >= 120 && button.width >= 40 && button.height >= 40, "The composer has unusable mobile controls.");
        assert(await composer(page).evaluate(node => getComputedStyle(node).resize !== "horizontal"));
        await composer(page).focus(); assert(await composer(page).evaluate(node => document.activeElement === node));
        if (width === 375) await fixture.screenshot(page, "02-messages-mobile-375", false);
        if (width === 1440) await fixture.screenshot(page, "01-messages-desktop-1440", false);
      }
      assert.deepEqual(await fixture.privateState(), privateBefore);
    } finally { page.off("response", observed); }
  });
  assert.equal(fixture.diagnostics.pageErrors, 0, "Message workflows emitted uncaught JavaScript errors.");
  assert.equal(fixture.directoryPageErrors.length, 0);
});
