import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page, Request as BrowserRequest } from "playwright-core";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { isRoomParticipantsAcknowledgement } from "../../shared/realtime/room-occupancy-events.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";
import { verifyOccupancyWorkloads } from "./chat-occupancy-browser-performance.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const peopleList = (page: Page) => page.getByRole("list", { name: "People currently sharing room presence", exact: true });
const online = (page: Page, count: number) => page.getByRole("button", { name: `${count} online`, exact: true });
type ReadState = { requests: number; active: Set<BrowserRequest>; maximum: number; responses: Record<string, number> };

test("TS-CHAT-010 room occupancy uses explicit consent, viewer-filtered lists and the existing connection", { timeout: 420_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  for (let index = 1; index <= 16; index++) await f.send(room.id, `Fictional occupancy lesson ${index}: keep this explanation in its canonical reading order.\nA second line gives the reader a real scroll position to preserve when the participant panel changes.`);
  const tutor = await f.signIn("tutor"), student = await f.signIn("student"), parent = await f.signIn("guardian"), outsider = await f.signIn("emptyTutor");
  const members = [tutor, student, parent], pages = members.map(member => member.page), statistics = new Map<Page, ReadState>();
  const observe = (page: Page) => {
    if (statistics.has(page)) return;
    const state: ReadState = { requests: 0, active: new Set(), maximum: 0, responses: {} }; statistics.set(page, state);
    page.on("request", request => {
      if (!/^\/api\/chat-rooms\/[^/]+\/messages(?:\/authority|\/reconcile)?$/.test(new URL(request.url()).pathname) || request.method() === "POST" && !request.url().endsWith("/reconcile") && !request.url().endsWith("/authority")) return;
      state.requests++; state.active.add(request); state.maximum = Math.max(state.maximum, state.active.size);
    });
    page.on("requestfinished", request => state.active.delete(request)); page.on("requestfailed", request => state.active.delete(request));
    page.on("response", response => { if (/^\/api\/chat-rooms\/[^/]+\/messages(?:\/authority|\/reconcile)?$/.test(new URL(response.url()).pathname)) state.responses[response.status()] = (state.responses[response.status()] ?? 0) + 1; });
  };
  for (const page of [...pages, outsider.page]) observe(page);
  const setSharing = async (page: Page, value: boolean) => {
    if (new URL(page.url()).pathname !== "/account") await page.goto(`${f.web.origin}/account#privacy-settings`);
    const checkbox = page.getByRole("checkbox", { name: /Show when I.m online in chat rooms/ }); await checkbox.waitFor();
    await untilTutor(async () => !await checkbox.isDisabled(), "The room presence preference did not become authoritative.");
    if (await checkbox.isChecked() === value) return;
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = page.waitForResponse(response => new URL(response.url()).pathname === "/api/account/privacy" && response.request().method() === "PATCH");
      await checkbox.click(); const response = await result;
      if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
      assert.equal(response.status(), 200); await untilTutor(async () => !await checkbox.isDisabled() && await checkbox.isChecked() === value, "Room consent did not reach its saved state."); return;
    }
    throw new Error("Room consent exhausted its bounded observed retry budget.");
  };
  for (const member of members) {
    await member.page.goto(`${f.web.origin}/account#privacy-settings`);
    const checkbox = member.page.getByRole("checkbox", { name: /Show when I.m online in chat rooms/ });
    await checkbox.waitFor(); assert.equal(await checkbox.isChecked(), false, "New room-sharing consent must default to disabled.");
  }
  const privacy = createAccountPrivacyRepository(f.pool);
  const privatePreference = async () => (await f.pool.query('SELECT COALESCE(p."shareOnlinePresence",false) AS "shareOnlinePresence",COALESCE(p."sendReadReceipts",false) AS "sendReadReceipts" FROM unnest($1::text[]) AS u(id) LEFT JOIN account_presence_preference p ON p."userId"=u.id ORDER BY u.id', [Object.values(f.members).map(member => member.userId)])).rows;
  const preferenceBefore = await privatePreference();
  const open = async (page: Page, id = room.id) => {
    await page.bringToFront(); await page.goto(`${f.web.origin}/chat-rooms/${id}/chat`); await history(page).waitFor();
    await page.getByText("Live updates connected", { exact: true }).waitFor();
  };
  const count = async (page: Page, value: number) => {
    try { await online(page, value).waitFor(); }
    catch (error) { console.log("Sanitised occupancy wait:", JSON.stringify({ expected: value, responses: statistics.get(page)?.responses, state: await page.getByRole("status").allTextContents() })); await f.diagnose(`occupancy-count-${value}`); throw error; }
  };
  const scenario = async (name: string, action: () => Promise<void>) => {
    let failure: unknown;
    await t.test(name, async () => { try { await action(); } catch (error) { failure = error; await f.diagnose("occupancy-scenario").catch(() => undefined); throw error; } });
    if (failure) throw failure;
  };
  const settle = () => untilTutor(() => { const state = f.service().rooms.getOccupancyDiagnostics(); return state.active === 0 && state.pending === 0 && [...statistics.values()].every(value => value.active.size === 0); }, "Owned occupancy or history operations did not settle.");
  const names = (page: Page) => peopleList(page).locator("li").allTextContents();
  const list = async (page: Page, value: number) => {
    await count(page, value);
    const trigger = online(page, value);
    if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
    await untilTutor(async () => await trigger.getAttribute("aria-expanded") === "true" && await peopleList(page).isVisible() && await peopleList(page).locator("li").count() === value, "The count and authorised roster population disagree.");
  };
  const closeList = async (page: Page) => { const button = page.getByRole("button", { name: "Close people online", exact: true }); if (await button.isVisible()) await button.click(); };
  const readTotal = () => pages.reduce((sum, page) => sum + statistics.get(page)!.requests, 0);
  const assertWire = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const member of Object.values(f.members)) for (const hidden of [member.userId, member.identityId, member.email]) assert(!text.includes(hidden), "Occupancy leaked a protected account field.");
    for (const field of ["sessionId", "socketId", "userId", "identityId", "hiddenCount", "lastSeen", "ageCategory", "historyStartSequence"]) assert(!text.includes(`"${field}"`));
  };
  const parentMembership = await f.member(room.id, "guardian"); assert(parentMembership);
  await f.repository.changeMembership(f.members.tutor.actor, { roomId: room.id, userId: f.members.guardian.userId, expectedGeneration: parentMembership.membershipGeneration, expectedVersion: parentMembership.version, membershipRole: "moderator" });
  for (const page of pages) await open(page);
  for (const page of pages) await count(page, 0);
  await online(student.page, 0).click();
  await student.page.getByText("No one is currently sharing their presence in this room.", { exact: true }).waitFor();
  await closeList(student.page);
  await setSharing(tutor.page, true); await open(tutor.page);
  for (const page of pages) await count(page, 1);
  await list(tutor.page, 1); await tutor.page.getByText(/You.re the only person currently sharing your presence/).waitFor(); await closeList(tutor.page);
  for (const member of [student, parent]) { await setSharing(member.page, true); await open(member.page); }
  for (const page of pages) await list(page, 3);
  const firstNames = await names(student.page); assert(firstNames[0].includes("Rowan Chat Tutor") && firstNames[0].includes("Owner"));
  for (const label of ["Rowan Chat Tutor", "Alex Chat Student", "Jamie Chat Guardian"]) assert(firstNames.some(name => name.includes(label)));
  assert(firstNames.some(name => name.includes("Jamie Chat Guardian") && name.includes("Moderator")));
  assert(firstNames.some(name => name.includes("Alex Chat Student") && name.includes("You")));
  const privateBefore = await f.privateState(); await settle();
  let unexpectedHistoryRequests = 0;

  await scenario("one account in another tab counts once and room departure preserves durable membership", async () => {
    const before = readTotal(), tab = await student.context.newPage(); f.observe(tab); observe(tab);
    try {
      await open(tab); await count(tab, 3); for (const page of pages) await count(page, 3);
      assert.equal(f.service().connections.getUserConnectionCount(f.members.student.userId), 2);
      await tab.close(); await settle(); for (const page of pages) await count(page, 3);
      unexpectedHistoryRequests += readTotal() - before; assert.equal(unexpectedHistoryRequests, 0);
      await parent.page.goto(`${f.web.origin}/chat-rooms`); await count(student.page, 2); await count(tutor.page, 2);
      assert.equal((await f.member(room.id, "guardian"))?.membershipStatus, "active");
      await open(parent.page); for (const page of pages) await count(page, 3);
    } finally { if (!tab.isClosed()) await tab.close(); }
  });
  await scenario("an unrelated authenticated account cannot subscribe or retrieve protected participants", async () => {
    await outsider.page.goto(`${f.web.origin}/chat-rooms/${room.id}/chat`);
    await outsider.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    assert.equal(await outsider.page.getByRole("button", { name: /online$/ }).count(), 0);
    const socket = await f.connectPeer(getMessagingActorIdentity(f.members.emptyTutor.actor));
    try {
      const input = { roomId: room.id, subscriptionId: randomUUID() };
      const subscribed = await socket.timeout(3_000).emitWithAck("chat:room:subscribe", input); assert.deepEqual(subscribed, { ok: false, code: "NOT_AVAILABLE" });
      const denied = await socket.timeout(3_000).emitWithAck("chat:room:participants", { ...input, revision: "1", limit: 50 });
      assert(isRoomParticipantsAcknowledgement(denied) && !denied.ok); assertWire(denied);
      assert(!JSON.stringify(denied).includes("Rowan"));
    } finally { socket.disconnect(); }
  });
  await scenario("room consent withdrawal updates lists without history reads or private preference changes", async () => {
    // A second device's authenticated preference request must not blur or leave
    // this room; focus recovery legitimately validates message authority.
    const saveFromAnotherDevice = async (value: boolean) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await privacy.getV3(f.members.guardian.actor);
        const response = await parent.context.request.patch(`${f.web.origin}/api/account/privacy`, { headers: { Origin: f.web.origin, "X-Account-Privacy-Version": "3" }, data: { shareRoomPresence: value, version: current.version } });
        if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
        assert.equal(response.status(), 200); return;
      }
      throw new Error("The authenticated room privacy request exhausted its observed retry budget.");
    };
      await composer(parent.page).fill("Keep this room draft while presence sharing changes.");
      await settle(); const before = readTotal();
      await saveFromAnotherDevice(false); for (const page of pages) await count(page, 2);
      await list(student.page, 2); assert(!(await names(student.page)).some(name => name.includes("Jamie")));
      await list(parent.page, 2); assert(await parent.page.getByText(/You.re not sharing your presence in chat rooms/).isVisible());
      assert.equal(await composer(parent.page).inputValue(), "Keep this room draft while presence sharing changes.");
      await saveFromAnotherDevice(true); for (const page of pages) await count(page, 3);
      await settle(); unexpectedHistoryRequests += readTotal() - before; assert.equal(unexpectedHistoryRequests, 0);
      assert.deepEqual(await privatePreference(), preferenceBefore); assert.deepEqual(await f.privateState(), privateBefore);
  });
  await scenario("bilateral blocking filters the count and list for each viewer without affecting unrelated members", async () => {
    const messaging = createMessagingRepository(f.pool); await messaging.blockUser(f.members.student.actor, f.members.guardian.userId);
    try {
      await list(student.page, 2); await list(parent.page, 2); await list(tutor.page, 3);
      assert(!(await names(student.page)).some(name => name.includes("Jamie")));
      assert(!(await names(parent.page)).some(name => name.includes("Alex")));
      assert.equal((await names(tutor.page)).length, 3);
    } finally { await messaging.unblockUser(f.members.student.actor, f.members.guardian.userId); }
    for (const page of pages) await list(page, 3);
  });
  await scenario("desktop sidebar and mobile sheet preserve draft, reading state, focus and message order", async () => {
    // Finish the preceding block/unblock authority recovery in a fresh view.
    // Its deliberately paced catch-up requests belong to that security change.
    const page = student.page; await open(page); await count(page, 3); await settle();
    // Resume the whole previously read conversation before measuring panel
    // transitions. First-unread navigation can place its already-read prefix
    // behind the real older-history control.
    const initial = await f.messages(room.id);
    await history(page).getByText(initial.at(-1)!.body, { exact: true }).waitFor();
    const older = page.getByRole("button", { name: "Load older messages", exact: true });
    if (await older.isVisible()) await older.click();
    await untilTutor(async () => await history(page).locator("article[data-message-id]").count() === initial.length, "The full pre-panel history did not load.");
    assert.deepEqual(await history(page).locator("article[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id"))), initial.map(message => message.id));
    await settle();
    await composer(page).fill("A draft kept across participant panels.");
    await history(page).evaluate(node => { node.scrollTop = 120; });
    for (const width of [320, 375, 390, 768, 1024, 1440]) {
      await closeList(page); await page.setViewportSize({ width, height: 1000 }); await count(page, 3);
      const before = statistics.get(page)!.requests, top = await history(page).evaluate(node => node.scrollTop);
      await online(page, 3).click(); await untilTutor(async () => await peopleList(page).locator("li").count() === 3, "Responsive participant list did not load.");
      await f.screenshot(page, `occupancy-width-${width}`, false);
      assert.equal(await page.locator("#room-message").inputValue(), "A draft kept across participant panels.");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      if (width < 1280) { const sheet = await page.getByRole("dialog").boundingBox(); assert(sheet && sheet.x >= -1 && sheet.x + sheet.width <= width + 1 && sheet.y >= -1); await page.keyboard.press("Escape"); }
      else { assert(await page.getByRole("complementary", { name: /People online/ }).isVisible()); await f.screenshot(page, "occupancy-desktop-1440", false); await closeList(page); }
      await untilTutor(async () => await online(page, 3).evaluate(node => node === document.activeElement), "Closing participants did not restore trigger focus.");
      assert(Math.abs(await history(page).evaluate(node => node.scrollTop) - top) <= 4);
      assert.equal(statistics.get(page)!.requests, before, "Toggling participants retrieved message history.");
      if (width === 390) { await online(page, 3).click(); await f.screenshot(page, "occupancy-mobile-390", false); await page.keyboard.press("Escape"); }
    }
    const body = "A real message remains ordered while room occupancy is enabled.";
    await composer(page).fill(body); const sent = page.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${room.id}/messages` && response.request().method() === "POST");
    await page.getByRole("button", { name: "Send message", exact: true }).click(); assert.equal((await sent).status(), 200);
    const expected = (await f.messages(room.id)).map(message => message.id);
    await untilTutor(async () => history(page).locator("article[data-message-id]").count().then(count => count === expected.length), "The sent message did not reconcile.");
    assert.deepEqual(await history(page).locator("article[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id"))), expected);
  });
  await scenario("service reconnection restores authorised occupancy without discarding the draft", async () => {
    await composer(student.page).fill("Retain this draft during realtime recovery.");
    await f.stopRealtime();
    try { await student.page.getByRole("button", { name: /^(?:Updating online information|Online information is temporarily unavailable)/ }).waitFor(); assert.equal(await online(student.page, 0).count(), 0); }
    finally { await f.startRealtime(); }
    for (const page of pages) { await page.getByText("Live updates connected", { exact: true }).waitFor(); await count(page, 3); }
    assert.equal(await composer(student.page).inputValue(), "Retain this draft during realtime recovery.");
  });
  const workloads = await verifyOccupancyWorkloads({ fixture: f, pages, open, count, statistics, assertWire, privacy });
  await scenario("confirmed room revocation clears occupancy and all protected workspace content", async () => {
    for (const page of pages) await open(page);
    await list(student.page, 3); const membership = await f.member(room.id); assert(membership);
    await composer(student.page).fill("A protected draft cleared after membership removal.");
    await f.repository.changeMembership(f.members.admin.actor, { roomId: room.id, userId: f.members.student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: "removed" });
    await student.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    for (const text of ["Rowan Chat Tutor", "A protected draft cleared after membership removal.", room.name]) assert(!(await student.page.content()).includes(text));
    assert.equal(await peopleList(student.page).count(), 0); assert.equal(await history(student.page).count(), 0);
    await count(tutor.page, 2); await count(parent.page, 2);
  });
  for (const page of [...pages, outsider.page]) await page.goto(`${f.web.origin}/account`);
  await untilTutor(() => { const state = f.service().rooms.getOccupancyDiagnostics(); return state.subscriptions === 0 && state.rooms === 0 && state.active === 0 && state.pending === 0 && state.graces === 0 && state.timerCount === 0; }, "Room occupancy retained obsolete sources, timers or work after navigation cleanup.");
  const diagnostics = f.service().rooms.getOccupancyDiagnostics();
  assert(f.wire.cookieFree && f.wire.minimalEvents); assert.equal(f.diagnostics.pageErrors, 0); assert.deepEqual(f.directoryPageErrors, []);
  // Complete and measure the real service shutdown inside the scenario result;
  // fixture teardown independently reuses its same close promise afterwards.
  const visibility = f.service().rooms.getVisibilityDiagnostics();
  await f.stopRealtime();
  const result = { scope: "controlled-local-single-replica", counts: [3, 2, 3], duplicateParticipants: 0, unexpectedHistoryRequests, maximumActiveOccupancyOperations: diagnostics.maximumActive,
    outstandingSubscriptions: diagnostics.subscriptions, outstandingTimers: diagnostics.timerCount, outstandingGraces: diagnostics.graces,
    outstandingQueuedOperations: diagnostics.pending, outstandingActiveOperations: diagnostics.active,
    participantProtocol: f.occupancyProtocolMetrics(), visibilityAdmission: visibility, shutdowns: f.shutdownMeasurements,
    javascriptErrors: f.diagnostics.pageErrors + f.directoryPageErrors.length, workloads };
  assert.equal(unexpectedHistoryRequests, 0); assert(diagnostics.maximumActive <= 4);
  await writeFile(resolve(f.screenshots, "occupancy-measurements.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("Sanitised room occupancy measurements:", JSON.stringify(result));
});
