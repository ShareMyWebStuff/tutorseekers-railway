import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { APIResponse, BrowserContext, Page, Request as BrowserRequest } from "playwright-core";
import { roomMessageLimits } from "../../src/lib/chat-rooms/message-config.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const ids = (page: Page) => history(page).locator("article[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id")));
type ReadStats = { requests: number; active: Set<BrowserRequest>; maximum: number; statuses: Record<string, number>; sources: Record<string, number>; cooldown?: { receivedAt: number; seconds: number } };

test("TS-CHAT-009A sustained production-budget recovery across two sessions and access revocation", { timeout: 300_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  const student = await f.signIn("student"), parent = await f.signIn("guardian");
  // signIn caches by account. A genuinely different browser context must sign
  // in independently to exercise the same account's shared durable allowance.
  const secondContext = await f.browser.newContext({ viewport: { width: 1440, height: 1000 } });
  t.after(() => secondContext.close());
  const second = { context: secondContext, page: await secondContext.newPage() };
  f.observe(second.page); await f.authenticate(second.page, "student");
  assert.notEqual(student.page, second.page); assert.notEqual(student.context, second.context);
  const sessionId = async (browserContext: BrowserContext) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await browserContext.request.get(`${f.web.origin}/api/auth/get-session`);
      if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
      assert.equal(response.status(), 200);
      const value = await response.json() as { session?: { id?: string } };
      assert.equal(typeof value.session?.id, "string"); return value.session!.id!;
    }
    throw new Error("Independent session verification exhausted its observed retry deadlines.");
  };
  assert.notEqual(await sessionId(student.context), await sessionId(second.context));
  const people = [{ label: "first-student-session", ...student }, { label: "second-student-session", ...second }, { label: "parent", ...parent }];
  const contexts = new Map<Page, string>(), statistics = new Map<Page, ReadStats>();
  const readKind = (url: string, method: string) => {
    const path = new URL(url).pathname, endpoint = `/api/chat-rooms/${room.id}/messages`;
    return method === "GET" && path === endpoint ? "GET:history"
      : method === "POST" && path === endpoint + "/reconcile" ? "POST:reconcile"
        : method === "POST" && path === endpoint + "/authority" ? "POST:authority" : null;
  };
  for (const person of people) {
    const page = person.page, stats: ReadStats = { requests: 0, active: new Set(), maximum: 0, statuses: {}, sources: {} };
    statistics.set(page, stats);
    page.on("request", request => {
      const source = readKind(request.url(), request.method()); if (!source) return;
      stats.requests++; stats.active.add(request); stats.maximum = Math.max(stats.maximum, stats.active.size);
      stats.sources[source] = (stats.sources[source] ?? 0) + 1;
      const token = request.headers()["x-chat-context"]; if (token) contexts.set(page, token);
    });
    const finished = (request: BrowserRequest) => { stats.active.delete(request); };
    page.on("requestfinished", finished); page.on("requestfailed", finished);
    page.on("response", response => {
      if (!readKind(response.url(), response.request().method())) return;
      const status = String(response.status()); stats.statuses[status] = (stats.statuses[status] ?? 0) + 1;
      if (response.status() === 429) stats.cooldown = { receivedAt: performance.now(), seconds: Number(response.headers()["retry-after"]) };
    });
    await page.bringToFront(); await page.goto(`${f.web.origin}/chat-rooms/${room.id}/chat`);
    await history(page).waitFor(); await page.getByText("Live updates connected", { exact: true }).waitFor();
  }
  const privateBefore = await f.privateState();
  const visibility: { phase: string; pages: { label: string; visible: boolean; focused: boolean; requests: number }[] }[] = [];
  const sampleVisibility = async (phase: string) => {
    const pages = [];
    for (const person of people) pages.push({ label: person.label, ...await person.page.evaluate(() => ({ visible: document.visibilityState !== "hidden", focused: document.hasFocus() })), requests: statistics.get(person.page)!.requests });
    visibility.push({ phase, pages });
  };
  const assertHistory = async (page: Page, expected: readonly string[]) => {
    await history(page).waitFor();
    await untilTutor(async () => (await ids(page)).length === expected.length, "The persisted stream did not catch up automatically.");
    assert.deepEqual(await ids(page), expected, "The persisted stream contains a gap, duplicate or ordering error.");
  };

  // Preserve real browser lifecycle behavior. Report actual visibility/focus;
  // this phase measures alternating foreground sessions and later catch-up,
  // without claiming every browser window remained foreground simultaneously.
  await student.page.bringToFront(); await history(student.page).waitFor();
  await sampleVisibility("stream-first-session-foreground");
  const before = [statistics.get(student.page)!.requests, statistics.get(second.page)!.requests];
  const began = performance.now();
  for (let index = 1; index <= 120; index++) {
    const wait = began + index * 500 - performance.now(); if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait));
    await f.send(room.id, `Sustained individually timed explanation ${String(index).padStart(3, "0")}`, index % 2 ? "tutor" : "guardian");
    if (index === 60) { await second.page.bringToFront(); await history(second.page).waitFor(); await sampleVisibility("stream-second-session-foreground"); }
  }
  const streamDurationMs = performance.now() - began, expected = (await f.messages(room.id)).map(message => message.id);
  assert.equal(expected.length, 120);
  for (const person of people) { await person.page.bringToFront(); await assertHistory(person.page, expected); }
  await sampleVisibility("stream-foreground-catch-up-complete");
  const afterReads = statistics.get(student.page)!.requests + statistics.get(second.page)!.requests - before[0] - before[1];
  assert(afterReads <= 75, "The two sessions exceeded the bounded paced request budget.");
  for (const page of [student.page, second.page]) {
    assert.equal(statistics.get(page)!.statuses["429"] ?? 0, 0, "An eligible session exhausted the shared durable read budget.");
    assert(statistics.get(page)!.maximum <= 1, "An eligible session ran concurrent protected history requests.");
    assert.deepEqual(Object.keys(statistics.get(page)!.sources), ["POST:reconcile"]);
  }
  const row = (await f.pool.query<{ requestCount: number }>('SELECT "requestCount" FROM chat_room_message_rate_limit WHERE "userId"=$1 AND action=\'message-read\'', [f.members.student.userId])).rows[0];
  assert(row && row.requestCount <= roomMessageLimits.readDefault);

  // Keep the parent foreground throughout this separate real cooldown phase.
  // Only real API requests consume the unchanged production database window.
  await parent.page.bringToFront(); await assertHistory(parent.page, expected);
  const draft = "Retain this draft during a real read cooldown.";
  await composer(parent.page).fill(draft);
  const token = contexts.get(parent.page); assert(token);
  const headers = { Origin: f.web.origin, "X-Chat-Context": token };
  let oldRequests = 0, oldRefreshes = 0;
  const checked = async (response: APIResponse) => {
    if (response.status() !== 429) { assert.equal(response.status(), 200); return false; }
    const seconds = Number(response.headers()["retry-after"]); assert(seconds >= 1 && seconds <= 60); return true;
  };
  for (let index = 0; index <= roomMessageLimits.readDefault; index++) {
    const authority = await parent.context.request.post(`${f.web.origin}/api/chat-rooms/${room.id}/messages/authority`, { headers, data: { ids: [] } }); oldRequests++;
    if (await checked(authority)) break;
    const read = await parent.context.request.get(`${f.web.origin}/api/chat-rooms/${room.id}/messages`, { headers }); oldRequests++;
    if (await checked(read)) break;
    oldRefreshes++; assert(index < roomMessageLimits.readDefault, "The real legacy requests never exhausted their account allowance.");
  }
  assert(oldRefreshes < 60);
  const parentStats = statistics.get(parent.page)!, previousLimits = parentStats.statuses["429"] ?? 0;
  await f.send(room.id, "Real cooldown trigger: a persisted tutor explanation.");
  await untilTutor(() => (parentStats.statuses["429"] ?? 0) > previousLimits, "A genuine exhausted allowance did not reach the browser through its live hint.");
  const cooldown = parentStats.cooldown; assert(cooldown && cooldown.seconds >= 1 && cooldown.seconds <= 60);
  assert.equal(await composer(parent.page).inputValue(), draft, "A routine live cooldown concealed or discarded the editable draft.");
  assert(await composer(parent.page).isEditable());
  const cooldownRequests = parentStats.requests;
  for (let index = 1; index <= 3; index++) await f.send(room.id, `A bounded hint during the real cooldown ${index}.`);
  const quietMs = Math.min(2_500, cooldown.receivedAt + cooldown.seconds * 1_000 - performance.now() - 100);
  assert(quietMs > 0, "The real cooldown ended before its bounded hint burst could be checked.");
  await new Promise<void>(resolve => setTimeout(resolve, quietMs));
  assert.equal(parentStats.requests, cooldownRequests, "An incoming hint retried before the observed Retry-After deadline.");
  await sampleVisibility("real-cooldown-parent-foreground");
  const cooldownExpected = (await f.messages(room.id)).map(message => message.id);
  // No focus change, manual refresh or additional hint occurs while waiting.
  await untilTutor(() => parentStats.requests > cooldownRequests, "The real cooldown timer did not recover automatically without another hint.", 70_000);
  await assertHistory(parent.page, cooldownExpected);
  assert.equal(await composer(parent.page).inputValue(), draft);
  const timerRecoveryMs = performance.now() - cooldown.receivedAt;

  // Exhaust the newly established real parent window, then revoke during its
  // automatic cooldown. Confirmed loss must override pacing and clear text.
  for (let index = 0; index <= roomMessageLimits.readDefault; index++) {
    const response = await parent.context.request.post(`${f.web.origin}/api/chat-rooms/${room.id}/messages/reconcile`, { headers, data: { ids: [] } });
    if (await checked(response)) break;
    assert(index < roomMessageLimits.readDefault, "The new real window never exhausted its account allowance.");
  }
  const beforeRevocationLimits = parentStats.statuses["429"] ?? 0;
  await f.send(room.id, "A persisted explanation establishes the revocation cooldown.");
  await untilTutor(() => (parentStats.statuses["429"] ?? 0) > beforeRevocationLimits, "The second genuine browser cooldown was not established.");
  assert.equal(await composer(parent.page).inputValue(), draft);
  const membership = await f.member(room.id, "guardian"); assert(membership);
  await f.repository.changeMembership(f.members.admin.actor, { roomId: room.id, userId: f.members.guardian.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: "removed" });
  await parent.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
  assert.equal(await history(parent.page).count(), 0); assert.equal(await composer(parent.page).count(), 0);
  assert(!(await parent.page.content()).includes(draft));
  assert.deepEqual(await f.privateState(), privateBefore);
  assert(f.wire.cookieFree && f.wire.minimalEvents);
  assert.equal(f.diagnostics.pageErrors, 0); assert.deepEqual(f.directoryPageErrors, []);
  console.log("TS-CHAT-009A real PostgreSQL production-budget measurements:", JSON.stringify({
    streamMessages: 120, streamDurationMs, sessionMode: "distinct authenticated sessions with alternating foreground and catch-up", visibility,
    readsByPage: people.map(person => ({ label: person.label, requests: statistics.get(person.page)!.requests, statuses: statistics.get(person.page)!.statuses, maximumConcurrent: statistics.get(person.page)!.maximum })),
    oldRequests, oldRefreshesBefore429: oldRefreshes, genuineRetryAfterSeconds: cooldown.seconds, timerRecoveryMs,
    afterSharedSessionReads: afterReads, sharedReadLimit: roomMessageLimits.readDefault, finalGaps: 0, finalDuplicates: 0, privateStateUnchanged: true, pageErrors: 0,
  }));
});
