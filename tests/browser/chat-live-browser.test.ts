import assert from "node:assert/strict";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import type { Page, Request as BrowserRequest } from "playwright-core";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { roomMessageLimits } from "../../src/lib/chat-rooms/message-config.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { verifyLiveRoomWorkloads } from "./chat-live-browser-performance.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const bubbles = (page: Page) => history(page).locator("article[data-message-id]");
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const ids = (page: Page) => bubbles(page).evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id")));
const foregroundIfConcealed = async (page: Page) => {
  const state = await page.evaluate(() => ({ hidden: document.visibilityState === "hidden", focused: document.hasFocus() }));
  if (state.hidden || !state.focused && !await history(page).isVisible()) await page.bringToFront();
};
const visible = async (page: Page, body: string) => { await foregroundIfConcealed(page); await history(page).getByText(body, { exact: true }).waitFor(); };
type Account = "student" | "tutor" | "guardian";

test("TS-CHAT-009 live rooms use the existing authenticated connection and authoritative HTTP history", { timeout: 900_000 }, async t => {
  const fixture = await liveRoomBrowserFixture(t);
  const student = await fixture.signIn("student"), tutor = await fixture.signIn("tutor"), guardian = await fixture.signIn("guardian");
  const people = { student, tutor, guardian }, pages = [student.page, tutor.page, guardian.page];
  const rooms = fixture.messageRooms;
  const accounts = new Map<Page, Account>(pages.map((page, index) => [page, (["student", "tutor", "guardian"] as const)[index]]));
  const statistics = new Map<Page, { reads: number; active: Set<BrowserRequest>; maximum: number; websockets: number }>();
  const rendered = new Map<Page, Map<string, number>>();
  const latency: { submitToRenderMs: number; acceptedToRenderMs: number; renderedBeforeAck: boolean }[] = [];
  const observe = async (page: Page) => {
    if (statistics.has(page)) return;
    const state = { reads: 0, active: new Set<BrowserRequest>(), maximum: 0, websockets: 0 };
    const seen = new Map<string, number>(); statistics.set(page, state); rendered.set(page, seen);
    await page.exposeBinding("__tsChatLiveRendered", (_source, id: unknown) => { if (typeof id === "string" && !seen.has(id)) seen.set(id, performance.now()); });
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      const protectedRead = request.method() === "GET" && /^\/api\/chat-rooms\/[^/]+\/messages$/.test(path)
        || request.method() === "POST" && /^\/api\/chat-rooms\/[^/]+\/messages\/(?:reconcile|authority)$/.test(path);
      if (!protectedRead) return;
      state.reads++; state.active.add(request); state.maximum = Math.max(state.maximum, state.active.size);
    });
    const finished = (request: BrowserRequest) => { state.active.delete(request); };
    page.on("requestfinished", finished); page.on("requestfailed", finished);
    page.on("websocket", () => { state.websockets++; });
  };
  for (const page of pages) await observe(page);
  const attachRenderedObserver = (page: Page) => page.evaluate(() => {
    const browser = window as unknown as { __tsChatLiveRendered(id: string): Promise<void>; __tsChatRoomObserver?: MutationObserver };
    browser.__tsChatRoomObserver?.disconnect();
    const seen = new Set<string>();
    // Keep callbacks anonymous: tsx's keepNames helper is unavailable when
    // Playwright serialises this function into the separate browser realm.
    const observer = browser.__tsChatRoomObserver = new MutationObserver(() => {
      for (const item of document.querySelectorAll<HTMLElement>('article[data-message-id]')) { const id = item.dataset.messageId; if (id && !seen.has(id)) { seen.add(id); void browser.__tsChatLiveRendered(id); } }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    for (const item of document.querySelectorAll<HTMLElement>('article[data-message-id]')) { const id = item.dataset.messageId; if (id && !seen.has(id)) { seen.add(id); void browser.__tsChatLiveRendered(id); } }
  });
  const readHeadroom = async (page: Page) => {
    const account = accounts.get(page); assert(account);
    const row = (await fixture.pool.query<{ requestCount: number; seconds: number }>('SELECT "requestCount",GREATEST(0,ceil(extract(epoch FROM ("windowExpiresAt"-clock_timestamp()))))::int AS seconds FROM chat_room_message_rate_limit WHERE "userId"=$1 AND action=\'message-read\'', [fixture.members[account].userId])).rows[0];
    if (row && row.seconds > 0 && row.requestCount >= roomMessageLimits.readDefault - 12) {
      assert(row.seconds <= 60); console.log("Scoped live read pacing:", { requestCount: row.requestCount, limit: roomMessageLimits.readDefault, remainingSeconds: row.seconds });
      await new Promise<void>(resolve => setTimeout(resolve, row.seconds * 1_000));
    }
  };
  const connected = async (page: Page) => { await foregroundIfConcealed(page); await page.getByText("Live updates connected", { exact: true }).waitFor(); };
  const open = async (page: Page, key: string) => {
    await readHeadroom(page);
    await page.bringToFront();
    await page.goto(`${fixture.web.origin}/chat-rooms/${rooms[key].id}/chat`);
    await page.getByRole("heading", { name: rooms[key].name, exact: true, level: 1 }).waitFor();
    await history(page).waitFor(); await connected(page); await attachRenderedObserver(page);
  };
  const privateResponse = async (response: import("playwright-core").Response) => {
    assert(/private|no-store/.test(response.headers()["cache-control"] ?? ""));
    const text = await response.text();
    for (const member of Object.values(fixture.members)) for (const field of [member.email, member.identityId, member.userId]) assert(!text.includes(field), "A live history response leaked protected account information.");
    for (const field of ["senderIdentityId", "messageSequence", "membershipGeneration", "historyStartSequence", "lastReadSequence"]) assert(!text.includes(`"${field}"`));
  };
  const send = async (page: Page, key: string, body: string) => {
    await foregroundIfConcealed(page);
    await composer(page).fill(body);
    const submittedAt = performance.now();
    for (let attempt = 0; attempt < 4; attempt++) {
      let acceptedAt = 0;
      const result = page.waitForResponse(response => {
        const matches = new URL(response.url()).pathname === `/api/chat-rooms/${rooms[key].id}/messages` && response.request().method() === "POST";
        if (matches) acceptedAt = performance.now();
        return matches;
      });
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const response = await result;
      if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
      assert.equal(response.status(), 200); await privateResponse(response);
      const payload = await response.json() as { result: { message: { id: string } } };
      const request: unknown = response.request().postDataJSON();
      assert(request && typeof request === "object" && Object.keys(request).sort().join(",") === "body,clientMessageId");
      await visible(page, body);
      return { id: payload.result.message.id, submittedAt, acceptedAt };
    }
    throw new Error("The live send exceeded its bounded observed rate-limit retry budget.");
  };
  const assertOrder = async (page: Page, roomId: string) => {
    await foregroundIfConcealed(page); await history(page).waitFor();
    const expected = (await fixture.messages(roomId)).map(item => item.id);
    await untilTutor(async () => (await ids(page)).length === expected.length, "Automatic live catch-up missed a permitted message.");
    assert.deepEqual(await ids(page), expected, "Live history contains a duplicate, gap or out-of-order item.");
  };
  const delivered = async (message: Awaited<ReturnType<typeof send>>, receivers: readonly Page[], body: string) => {
    for (const page of receivers) {
      await visible(page, body);
      await untilTutor(() => rendered.get(page)?.has(message.id) === true, "The rendered delivery observer did not see the persisted ID.");
      const at = rendered.get(page)!.get(message.id)!;
      latency.push({ submitToRenderMs: at - message.submittedAt, acceptedToRenderMs: Math.max(0, at - message.acceptedAt), renderedBeforeAck: at < message.acceptedAt });
    }
  };
  const drain = () => untilTutor(() => {
    const dispatch = fixture.service().notifications.dispatcher.getDiagnostics(), room = fixture.service().rooms.getDiagnostics();
    return dispatch.pending === 0 && dispatch.active === 0 && room.pending === 0 && room.active === 0;
  }, "Bounded room routing did not finish its pending work.");
  const scenario = (name: string, operation: () => Promise<void>) => t.test(name, async () => {
    try { await operation(); }
    catch (error) { await fixture.diagnose(`live-${name.split(" ", 1)[0]}`).catch(() => undefined); throw error; }
  });

  await scenario("A three members exchange live messages in authoritative order without refreshing", async () => {
    for (const page of pages) await open(page, "shared");
    for (const [account, body] of [["tutor", "Live tutor: let us practise algebra."], ["student", "Live student: I have a quadratic question."], ["guardian", "Live parent: thank you for the explanation."]] as const) {
      const result = await send(people[account].page, "shared", body);
      await delivered(result, pages.filter(page => page !== people[account].page), body);
    }
    for (const page of pages) await assertOrder(page, rooms.shared.id);
    assert.equal(fixture.service().io.sockets.sockets.size, 3, "An open group room created another realtime socket.");
    for (const account of ["student", "tutor", "guardian"] as const) assert.equal(fixture.service().connections.getUserConnectionCount(fixture.members[account].userId), 1);
    assert.equal(fixture.service().rooms.getDiagnostics().subscriptions, 3);
  });
  await scenario("B active room subscriptions isolate activity from a different room", async () => {
    await open(guardian.page, "history");
    const old = await ids(guardian.page), reads = statistics.get(guardian.page)!.reads, outgoing = fixture.outgoing.get(fixture.members.guardian.userId) ?? 0;
    const body = "A room-isolated live explanation.";
    await send(tutor.page, "shared", body); await visible(student.page, body); await drain();
    assert.equal(statistics.get(guardian.page)!.reads, reads);
    assert.equal(fixture.outgoing.get(fixture.members.guardian.userId) ?? 0, outgoing, "Unrelated room activity was disclosed to another subscription.");
    await foregroundIfConcealed(guardian.page); await history(guardian.page).waitFor();
    assert.deepEqual(await ids(guardian.page), old);
    assert(!(await guardian.page.content()).includes(body)); await open(guardian.page, "shared");
  });
  await scenario("C the sender account receives updates in another tab exactly once", async () => {
    const tab = await student.context.newPage(); fixture.observe(tab); accounts.set(tab, "student"); await observe(tab);
    try {
      await open(tab, "shared");
      assert.equal(fixture.service().connections.getUserConnectionCount(fixture.members.student.userId), 2);
      const body = "The same account needs this message in its second tab.";
      await student.page.bringToFront(); await connected(student.page);
      await send(student.page, "shared", body);
      // The existing privacy fence conceals background tabs. Foregrounding
      // must catch up automatically, with no reload or manual refresh.
      await tab.bringToFront(); await connected(tab); await visible(tab, body); await assertOrder(tab, rooms.shared.id);
      await student.page.bringToFront(); await connected(student.page); await assertOrder(student.page, rooms.shared.id);
    } finally { await tab.close(); }
    await untilTutor(() => fixture.service().rooms.getDiagnostics().subscriptions === 3, "Closing the second tab leaked its temporary subscription.");
  });
  await scenario("D realtime interruption preserves HTTP sends and reconnect catches every missing message", async () => {
    try {
      await fixture.stopRealtime();
      const bodies = ["During disconnection: first persisted reply.", "During disconnection: second persisted reply.", "During disconnection: third persisted reply."];
      for (const body of bodies) await send(tutor.page, "shared", body);
      assert(await composer(tutor.page).isEnabled(), "A realtime outage disabled authorised HTTP messaging.");
      await fixture.startRealtime();
      for (const page of pages) { await connected(page); for (const body of bodies) await visible(page, body); await assertOrder(page, rooms.shared.id); }
      assert.equal(fixture.service().io.sockets.sockets.size, 3);
    } finally { await fixture.startRealtime(); }
  });
  await scenario("E confirmed membership revocation clears bodies and drafts and removes the subscription", async () => {
    await open(student.page, "revocation"); await visible(student.page, fixture.revokedBody);
    const draft = "A retained draft must disappear after confirmed membership removal."; await composer(student.page).fill(draft);
    const member = await fixture.member(rooms.revocation.id); assert(member);
    await fixture.repository.changeMembership(fixture.members.admin.actor, { roomId: rooms.revocation.id, userId: fixture.members.student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" });
    await student.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    const content = await student.page.content(); for (const protectedValue of [fixture.revokedBody, draft, rooms.revocation.name]) assert(!content.includes(protectedValue));
    assert.equal(await composer(student.page).count(), 0);
    await untilTutor(() => fixture.service().rooms.getDiagnostics().subscriptions === 2, "A removed member retained a room subscription.");
    const count = fixture.outgoing.get(fixture.members.student.userId) ?? 0, notifications = fixture.wire.roomMessageNotifications;
    const later = "A later protected message remains unavailable to a removed member."; await fixture.send(rooms.revocation.id, later);
    await untilTutor(() => fixture.wire.roomMessageNotifications > notifications, "The later committed message did not reach the persistent listener."); await drain();
    assert.equal(fixture.outgoing.get(fixture.members.student.userId) ?? 0, count); assert(!(await student.page.content()).includes(later));
    await open(student.page, "shared");
  });
  await scenario("F ordinary-member blocking prunes retained bodies and conceals hidden author activity", async () => {
    const messaging = createMessagingRepository(fixture.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
    const oldGuardian = (await fixture.messages(rooms.shared.id)).filter(item => item.senderIdentityId === fixture.members.guardian.identityId).map(item => item.body);
    await messaging.blockUser(fixture.members.student.actor, fixture.members.guardian.userId);
    await untilTutor(async () => !(await student.page.content()).includes(oldGuardian[0]), "Live blocking left an already displayed prohibited body.");
    await connected(student.page); await connected(guardian.page);
    await drain();
    await untilTutor(() => pages.every(page => statistics.get(page)!.active.size === 0), "The observed blocking revalidation did not settle before the hidden-activity check.");
    const hidden = "An ordinary blocked parent's activity must stay concealed.";
    const count = fixture.outgoing.get(fixture.members.student.userId) ?? 0;
    await send(guardian.page, "shared", hidden); await visible(tutor.page, hidden); await drain();
    assert(!(await student.page.content()).includes(hidden)); assert.equal(fixture.outgoing.get(fixture.members.student.userId) ?? 0, count, "A hidden author's message disclosed activity through a room signal.");
    const permitted = "The unrelated tutor can still help both ordinary members."; await send(tutor.page, "shared", permitted);
    await visible(student.page, permitted); await visible(guardian.page, permitted);
    await messaging.unblockUser(fixture.members.student.actor, fixture.members.guardian.userId);
    await visible(student.page, hidden); for (const page of pages) await assertOrder(page, rooms.shared.id);
  });
  await scenario("G incoming messages preserve an older scroll anchor and Jump to latest works", async () => {
    // Exercise older pagination from an explicitly previously read latest
    // page; first-unread backlog navigation has its dedicated unread suite.
    const stored = await fixture.messages(rooms.history.id);
    for (const key of ["student", "tutor"] as const) {
      const member = await fixture.member(rooms.history.id, key); assert(member);
      await fixture.repository.advanceRead(fixture.members[key].actor, { roomId: rooms.history.id, expectedGeneration: member.membershipGeneration, sequence: stored.at(-1)!.messageSequence });
    }
    await open(student.page, "history"); await open(tutor.page, "history");
    await student.page.bringToFront(); await connected(student.page);
    await student.page.getByRole("button", { name: "Load older messages", exact: true }).click();
    await untilTutor(async () => (await ids(student.page)).length === 62, "The older canonical history page did not settle.");
    await history(student.page).evaluate(node => { node.scrollTop = node.scrollHeight * .3; });
    const anchor = await history(student.page).evaluate(node => {
      const top = node.getBoundingClientRect().top, article = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().top >= top + 8);
      if (!article) throw new Error("No older visible anchor."); return { id: article.dataset.messageId!, y: article.getBoundingClientRect().top };
    });
    const body = "A new live explanation while another member reads older messages."; await fixture.send(rooms.history.id, body); await visible(student.page, body);
    const after = await history(student.page).locator(`article[data-message-id="${anchor.id}"]`).boundingBox(); assert(after); assert(Math.abs(after.y - anchor.y) <= 4, "Incoming activity moved the older visible anchor.");
    await student.page.getByRole("button", { name: "Jump to latest", exact: true }).click();
    assert(await history(student.page).evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 5));
    await open(student.page, "shared"); await open(tutor.page, "shared");
  });
  await scenario("H incoming bursts retain draft text, selection and keyboard focus", async () => {
    const draft = "An unfinished mathematical answer with a retained selection.";
    await student.page.bringToFront(); await connected(student.page);
    await composer(student.page).fill(draft); await composer(student.page).evaluate(node => { (node as HTMLTextAreaElement).setSelectionRange(5, 18); node.focus(); });
    const bodies = ["Live burst explanation one.", "Live burst explanation two.", "Live burst explanation three."];
    for (const body of bodies) await fixture.send(rooms.shared.id, body);
    for (const body of bodies) await visible(student.page, body);
    assert.equal(await composer(student.page).inputValue(), draft);
    assert.deepEqual(await composer(student.page).evaluate(node => ({ start: (node as HTMLTextAreaElement).selectionStart, end: (node as HTMLTextAreaElement).selectionEnd, focused: document.activeElement === node })), { start: 5, end: 18, focused: true });
    await fixture.screenshot(student.page, "01-live-desktop-1440", false);
  });
  await scenario("I room locking changes posting authority without losing authorised history", async () => {
    const before = await ids(student.page), current = await fixture.room(rooms.shared.id);
    await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: current.id, expectedVersion: current.version, status: "locked" });
    for (const page of pages) await page.getByText("This room is locked. You can still read available messages.", { exact: true }).waitFor();
    assert.equal(await composer(student.page).count(), 0); assert.deepEqual(await ids(student.page), before);
    const locked = await fixture.room(current.id); await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: locked.id, expectedVersion: locked.version, status: "active" });
    for (const page of pages) { await composer(page).waitFor(); await connected(page); }
    assert.equal(await composer(student.page).inputValue(), "An unfinished mathematical answer with a retained selection.");
  });
  await scenario("J PostgreSQL listener recovery retrieves missed committed activity without another message", async () => {
    const service = fixture.service(), sockets = service.io.sockets.sockets.size;
    await service.notifications.listener.stop();
    const bodies = ["Committed while the persistent listener is stopped: one.", "Committed while the persistent listener is stopped: two."];
    for (const body of bodies) await fixture.send(rooms.shared.id, body);
    service.notifications.listener.start(); await untilTutor(() => service.notifications.listener.isListening(), "The persistent listener did not recover.");
    for (const page of pages) {
      // Confirm the missed messages arrived automatically before traversing
      // any older history. A first-unread anchor can legitimately place an
      // earlier own message on the other side of the existing older control.
      for (const body of bodies) await visible(page, body);
      const older = page.getByRole("button", { name: "Load older messages", exact: true });
      if (await older.isVisible()) { await readHeadroom(page); await older.click(); }
      await assertOrder(page, rooms.shared.id);
    }
    assert.equal(service.io.sockets.sockets.size, sockets, "Listener recovery replaced the authenticated browser connections.");
  });
  await scenario("K controlled 3/10/25/50 connections record delivery, coalescing and cleanup", async () => {
    await verifyLiveRoomWorkloads({ fixture, pages, tutor: tutor.page, rooms, accounts, statistics, rendered, latency, open, send, visible, connected, readHeadroom, assertOrder, drain });
  });
  assert.equal(fixture.diagnostics.pageErrors, 0, "Live room workflows emitted uncaught JavaScript errors.");
  assert.equal(fixture.directoryPageErrors.length, 0);
  assert.equal(fixture.wire.pinHints,0,"Ordinary room activity generated a pin hint.");
  assert(fixture.wire.mentionResets>0,"Membership changes did not exercise the mention reset contract.");
  assert(fixture.wire.cookieFree && fixture.wire.minimalEvents);
  console.log("Sanitised live room privacy:", { cookieFree: fixture.wire.cookieFree, minimalRoomEvents: fixture.wire.minimalEvents, javascriptErrors: fixture.diagnostics.pageErrors + fixture.directoryPageErrors.length });
});
