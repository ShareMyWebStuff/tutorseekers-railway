import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page, Request as BrowserRequest, Response as BrowserResponse } from "playwright-core";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { isRoomParticipantsAcknowledgement, isRoomParticipantsInput, isRoomOccupancySummary, isRoomOccupancyUnavailableEvent, type RoomOccupancySummary } from "../../shared/realtime/room-occupancy-events.js";
import { isRoomChangedEvent, isRoomUnavailableEvent } from "../../shared/realtime/room-events.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";
import { verifyOccupancyWorkloads } from "./chat-occupancy-browser-performance.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const peopleList = (page: Page) => page.getByRole("list", { name: "People currently sharing room presence", exact: true });
const online = (page: Page, count: number) => page.getByRole("button", { name: `${count} online`, exact: true });
type ReadTrace = { relativeMs: number; phase: string; width: number | null; kind: "request" | "finished" | "failed" | "room-frame" | "participants-request" | "participants-ack" | "occupancy-summary" | "occupancy-withdrawn"; method?: string; path?: string; before?: boolean; after?: boolean; idsCount?: number; requestNumber?: number; eventName?: string;
  participantNumber?: number; summarySequence?: number; revision?: string; requestedRevision?: string; summaryRevision?: string; sameRequestedRevision?: boolean; sameSummaryRevision?: boolean; sameScope?: boolean; sameSummaryScope?: boolean; schemaValid?: boolean; ok?: boolean; code?: string; rosterCount?: number; onlineCount?: number; summaryCount?: number; selfCount?: number; summarySharing?: boolean; leaseRemainingMs?: number; summaryLeaseRemainingMs?: number; roundTripMs?: number; cursor?: boolean; nextCursor?: boolean };
type PendingParticipants = { sentAt: number; revision: string; summarySequence: number; cursor: boolean };
type RateRetryEvidence = { receivedAt: number; participantNumber: number; eligible(): boolean };
type ReadState = { requests: number; active: Set<BrowserRequest>; maximum: number; responses: Record<string, number>; trace: ReadTrace[]; participantsPending: Map<number, PendingParticipants>; rateRetry: RateRetryEvidence | null };

test("TS-CHAT-010 room occupancy uses explicit consent, viewer-filtered lists and the existing connection", { timeout: 420_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  for (let index = 1; index <= 16; index++) await f.send(room.id, `Fictional occupancy lesson ${index}: keep this explanation in its canonical reading order.\nA second line gives the reader a real scroll position to preserve when the participant panel changes.`);
  const tutor = await f.signIn("tutor"), student = await f.signIn("student"), parent = await f.signIn("guardian"), outsider = await f.signIn("emptyTutor");
  const members = [tutor, student, parent], pages = members.map(member => member.page), statistics = new Map<Page, ReadState>();
  const traceStartedAt = Date.now(); let phase = "setup", width: number | null = null, manualRosterRetries = 0;
  const mark = (value: string, viewport: number | null = width) => { phase = value; width = viewport; };
  const observe = async (page: Page) => {
    if (statistics.has(page)) return;
    const state: ReadState = { requests: 0, active: new Set(), maximum: 0, responses: {}, trace: [], participantsPending: new Map(), rateRetry: null }; statistics.set(page, state);
    let participantNumber = 0, summarySequence = 0, documentEpoch = 0, socketEpoch = 0;
    page.on("framenavigated", frame => { if (frame === page.mainFrame()) { documentEpoch++; state.rateRetry = null; } });
    const requestNumbers = new WeakMap<BrowserRequest, number>();
    const record = (value: Omit<ReadTrace, "relativeMs" | "phase" | "width">) => { if (state.trace.length >= 160) state.trace.shift(); state.trace.push({ relativeMs: Date.now() - traceStartedAt, phase, width, ...value }); };
    // Observe native focus/visibility without replacing browser APIs or clocks.
    // Inline callbacks deliberately capture no Node imports/serializer helpers.
    await page.addInitScript(({ startedAt }: { startedAt: number }) => {
      Reflect.set(window, "__occupancyLifecycleTrace", [{ relativeMs: Date.now() - startedAt, eventName: "initial-snapshot", visible: document.visibilityState === "visible", focused: document.hasFocus() }]);
      for (const eventName of ["focus", "blur", "visibilitychange"]) {
        (eventName === "visibilitychange" ? document : window).addEventListener(eventName, () => {
          const trace = Reflect.get(window, "__occupancyLifecycleTrace") as { relativeMs: number; eventName: string; visible: boolean; focused: boolean }[];
          if (trace.length >= 128) trace.shift();
          trace.push({ relativeMs: Date.now() - startedAt, eventName, visible: document.visibilityState === "visible", focused: document.hasFocus() });
        });
      }
    }, { startedAt: traceStartedAt });
    page.on("request", request => {
      if (!/^\/api\/chat-rooms\/[^/]+\/messages(?:\/authority|\/reconcile)?$/.test(new URL(request.url()).pathname) || request.method() === "POST" && !request.url().endsWith("/reconcile") && !request.url().endsWith("/authority")) return;
      state.requests++; state.active.add(request); state.maximum = Math.max(state.maximum, state.active.size);
      requestNumbers.set(request, state.requests);
      const url = new URL(request.url()); let body: Record<string, unknown> | null = null;
      try { const value: unknown = request.postDataJSON(); if (value && typeof value === "object" && !Array.isArray(value)) body = value as Record<string, unknown>; } catch { /* Diagnostic metadata never includes raw request text. */ }
      record({ kind: "request", requestNumber: state.requests, method: request.method(), path: url.pathname.replace(/^\/api\/chat-rooms\/[^/]+/, "/api/chat-rooms/:room"), before: url.searchParams.has("before") || body?.before !== undefined, after: url.searchParams.has("after") || body?.after !== undefined, idsCount: Array.isArray(body?.ids) ? body.ids.length : 0 });
    });
    page.on("requestfinished", request => { state.active.delete(request); const requestNumber = requestNumbers.get(request); if (requestNumber !== undefined) record({ kind: "finished", requestNumber }); });
    page.on("requestfailed", request => { state.active.delete(request); const requestNumber = requestNumbers.get(request); if (requestNumber !== undefined) record({ kind: "failed", requestNumber }); });
    page.on("response", response => { if (/^\/api\/chat-rooms\/[^/]+\/messages(?:\/authority|\/reconcile)?$/.test(new URL(response.url()).pathname)) state.responses[response.status()] = (state.responses[response.status()] ?? 0) + 1; });
    page.on("websocket", socket => {
      const socketDocument = documentEpoch, socketGeneration = ++socketEpoch;
      state.rateRetry = null;
      let summary: RoomOccupancySummary | null = null;
      const pending = new Map<string, { number: number; sentAt: number; roomId: string; subscriptionId: string; revision: string }>();
      socket.on("framesent", frame => {
        if (typeof frame.payload !== "string") return;
        const packet = /^42([0-9]+)(\[.*)$/s.exec(frame.payload); if (!packet) return;
        try {
          const value: unknown = JSON.parse(packet[2]);
          if (!Array.isArray(value) || value[0] !== "chat:room:participants" || !isRoomParticipantsInput(value[1])) return;
          if (pending.size >= 64) { const first = pending.keys().next().value; if (first !== undefined) { const entry = pending.get(first)!; state.participantsPending.delete(entry.number); pending.delete(first); } }
          const input = value[1], number = ++participantNumber, sentAt = Date.now();
          if (socketDocument === documentEpoch && socketGeneration === socketEpoch) state.rateRetry = null;
          pending.set(packet[1], { number, sentAt, roomId: input.roomId, subscriptionId: input.subscriptionId, revision: input.revision });
          if (state.participantsPending.size >= 64) { const first = state.participantsPending.keys().next().value; if (first !== undefined) state.participantsPending.delete(first); }
          state.participantsPending.set(number, { sentAt, revision: input.revision, summarySequence, cursor: input.cursor !== undefined });
          // Scoped identifiers are kept only for comparisons, never printed.
          record({ kind: "participants-request", participantNumber: number, requestedRevision: input.revision, summarySequence, cursor: input.cursor !== undefined,
            ...(summary ? { summaryRevision: summary.revision, summaryCount: summary.onlineCount, summarySharing: summary.sharing, summaryLeaseRemainingMs: summary.validUntil - sentAt, sameScope: input.roomId === summary.roomId && input.subscriptionId === summary.subscriptionId } : {}) });
        } catch { /* Malformed or non-event packets establish no request. */ }
      });
      socket.on("framereceived", frame => {
        if (typeof frame.payload !== "string") return;
        const ack = /^43([0-9]+)(\[.*)$/s.exec(frame.payload);
        if (ack) {
          const request = pending.get(ack[1]); if (!request) return;
          pending.delete(ack[1]); state.participantsPending.delete(request.number);
          if (socketDocument === documentEpoch && socketGeneration === socketEpoch) state.rateRetry = null;
          let result: unknown; try { const values: unknown = JSON.parse(ack[2]); result = Array.isArray(values) ? values[0] : undefined; } catch { /* Schema failure is recorded without raw packet content. */ }
          const base = { kind: "participants-ack" as const, participantNumber: request.number, requestedRevision: request.revision, summarySequence, roundTripMs: Date.now() - request.sentAt };
          if (!isRoomParticipantsAcknowledgement(result)) { record({ ...base, schemaValid: false }); return; }
          if (!result.ok) {
            record({ ...base, schemaValid: true, ok: false, code: result.code });
            if (result.code === "RATE_LIMITED") {
              const evidence: RateRetryEvidence = { receivedAt: Date.now(), participantNumber: request.number,
                eligible: () => socketDocument === documentEpoch && socketGeneration === socketEpoch && !!summary && summary.roomId === request.roomId && summary.subscriptionId === request.subscriptionId && summary.revision === request.revision && summary.validUntil > Date.now() };
              if (evidence.eligible()) state.rateRetry = evidence;
            }
            return;
          }
          record({ ...base, schemaValid: true, ok: true, revision: result.revision, sameRequestedRevision: result.revision === request.revision,
            sameScope: result.roomId === request.roomId && result.subscriptionId === request.subscriptionId, onlineCount: result.onlineCount, rosterCount: result.participants.length,
            selfCount: result.participants.filter(person => person.isSelf).length, nextCursor: result.nextCursor !== null, leaseRemainingMs: result.validUntil - Date.now(),
            ...(summary ? { summaryRevision: summary.revision, sameSummaryRevision: result.revision === summary.revision, sameSummaryScope: result.roomId === summary.roomId && result.subscriptionId === summary.subscriptionId, summaryCount: summary.onlineCount, summarySharing: summary.sharing, summaryLeaseRemainingMs: summary.validUntil - Date.now() } : {}) });
          return;
        }
        if (!frame.payload.startsWith("42[")) return;
        try {
          const value: unknown = JSON.parse(frame.payload.slice(2)); if (!Array.isArray(value)) return;
          if (value[0] === "chat:room:occupancy" && isRoomOccupancySummary(value[1])) {
            summary = value[1]; summarySequence++;
            if (state.rateRetry && !state.rateRetry.eligible()) state.rateRetry = null;
            record({ kind: "occupancy-summary", summarySequence, revision: summary.revision, onlineCount: summary.onlineCount, summarySharing: summary.sharing, leaseRemainingMs: summary.validUntil - Date.now() });
          } else if (value[0] === "chat:room:occupancy-unavailable" && isRoomOccupancyUnavailableEvent(value[1])) {
            const sameScope = !!summary && summary.roomId === value[1].roomId && summary.subscriptionId === value[1].subscriptionId; summary = null; summarySequence++;
            if (socketDocument === documentEpoch && socketGeneration === socketEpoch) state.rateRetry = null;
            record({ kind: "occupancy-withdrawn", summarySequence, sameScope });
          } else if ((value[0] === "chat:room:changed" || value[0] === "chat:room:access-changed") && isRoomChangedEvent(value[1]) || value[0] === "chat:room:unavailable" && isRoomUnavailableEvent(value[1])) record({ kind: "room-frame", eventName: value[0] as string });
        } catch { /* Socket control packets carry no diagnostic room event. */ }
      });
      socket.on("close", () => { for (const entry of pending.values()) state.participantsPending.delete(entry.number); pending.clear(); if (socketDocument === documentEpoch && socketGeneration === socketEpoch) state.rateRetry = null; });
    });
  };
  for (const page of [...pages, outsider.page]) await observe(page);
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
    mark(name, null);
    let failure: unknown;
    await t.test(name, async () => { try { await action(); } catch (error) {
      failure = error;
      const traces = [];
      for (const [page, state] of statistics) traces.push({ page: traces.length, requests: state.requests, active: state.active.size, trace: state.trace,
        participantsPending: [...state.participantsPending].map(([number, value]) => ({ number, requestedRevision: value.revision, summarySequence: value.summarySequence, cursor: value.cursor, ageMs: Date.now() - value.sentAt, exceededClientDeadline: Date.now() - value.sentAt >= 5000 })),
        lifecycle: await page.evaluate(() => Reflect.get(window, "__occupancyLifecycleTrace") ?? []).catch(() => []),
        roster: await page.evaluate(() => { const trigger = document.querySelector('[aria-controls="room-online-participants"]'), list = document.querySelector('[aria-label="People currently sharing room presence"]'), panel = document.getElementById("room-online-participants"); return { expanded: trigger?.getAttribute("aria-expanded"), rows: list?.querySelectorAll("li").length ?? 0, listVisible: !!list?.getClientRects().length, recoverableError: panel?.textContent?.includes("Online information is temporarily unavailable") ?? false, staleError: panel?.textContent?.includes("The online list changed") ?? false }; }).catch(() => null) });
      console.log("Sanitised occupancy protocol metrics:", JSON.stringify(f.occupancyProtocolMetrics()));
      console.log("Sanitised occupancy causal trace:", JSON.stringify(traces));
      await f.diagnose("occupancy-scenario").catch(() => undefined); throw error;
    } });
    if (failure) throw failure;
  };
  const settle = () => untilTutor(() => { const state = f.service().rooms.getOccupancyDiagnostics(); return state.active === 0 && state.pending === 0 && [...statistics.values()].every(value => value.active.size === 0); }, "Owned occupancy or history operations did not settle.");
  const names = (page: Page) => peopleList(page).locator("li").allTextContents();
  const list = async (page: Page, value: number) => {
    await count(page, value);
    const trigger = online(page, value);
    if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
    await untilTutor(async () => {
      if (await trigger.getAttribute("aria-expanded") === "true" && await peopleList(page).isVisible() && await peopleList(page).locator("li").count() === value) return true;
      const state = statistics.get(page)!, evidence = state.rateRetry;
      const retry = page.getByRole("button", { name: "Try online information again", exact: true });
      const recoverable = page.getByText("Online information is temporarily unavailable. Try again.", { exact: true });
      const eligible = async () => manualRosterRetries < 2 && state.rateRetry === evidence && !!evidence?.eligible() && state.participantsPending.size === 0 && await recoverable.isVisible() && await retry.isVisible();
      if (!evidence || !await eligible()) return false;
      // The unchanged source bucket refills one participant token per 2,000ms.
      // This ACK has no Retry-After field; derive the earliest retry from it.
      // This is observed RATE_LIMITED recovery, never a quiet-period barrier.
      const notBefore = evidence.receivedAt + 2000, remaining = Math.max(0, notBefore - Date.now());
      if (remaining) await new Promise<void>(resolve => setTimeout(resolve, remaining));
      if (Date.now() < notBefore || !await eligible()) return false;
      manualRosterRetries++; state.rateRetry = null;
      console.log("Sanitised occupancy explicit rate recovery:", JSON.stringify({ attempt: manualRosterRetries, code: "RATE_LIMITED", participantNumber: evidence.participantNumber, acknowledgedAtMs: evidence.receivedAt - traceStartedAt, notBeforeMs: notBefore - traceStartedAt, clickedAtMs: Date.now() - traceStartedAt, refillMs: 2000 }));
      await retry.click(); return false;
    }, "The count and authorised roster population disagree.");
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
    const before = readTotal(), tab = await student.context.newPage(); f.observe(tab); await observe(tab);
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
    let restoredHistoryCatchup: Promise<BrowserResponse> | null = null;
    if (await older.isVisible()) {
      const expectedIds = new Set(initial.map(message => message.id));
      // Explicit history navigation changes checking→ready and signals the
      // existing live coordinator. Observe that real paced follow-up before
      // measuring panels; active HTTP alone cannot reveal its owned timer.
      restoredHistoryCatchup = page.waitForResponse(response => {
        const request = response.request();
        if (new URL(response.url()).pathname !== `/api/chat-rooms/${room.id}/messages/reconcile` || request.method() !== "POST") return false;
        try {
          const query: unknown = request.postDataJSON();
          return !!query && typeof query === "object" && "after" in query && typeof query.after === "string" && !("before" in query)
            && "ids" in query && Array.isArray(query.ids) && query.ids.length === expectedIds.size && query.ids.every(id => typeof id === "string" && expectedIds.has(id));
        } catch { return false; }
      });
      void restoredHistoryCatchup.catch(() => undefined);
      await older.click();
    }
    await untilTutor(async () => await history(page).locator("article[data-message-id]").count() === initial.length, "The full pre-panel history did not load.");
    assert.deepEqual(await history(page).locator("article[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id"))), initial.map(message => message.id));
    if (restoredHistoryCatchup) {
      mark("pre-panel deliberate-history live catch-up", null);
      const response = await restoredHistoryCatchup; assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null, "The deliberate history navigation's real live catch-up did not finish successfully.");
    }
    await settle();
    await composer(page).fill("A draft kept across participant panels.");
    await history(page).evaluate(node => { node.scrollTop = 120; });
    for (const width of [320, 375, 390, 768, 1024, 1440]) {
      mark("responsive resize/count", width);
      await closeList(page); await page.setViewportSize({ width, height: 1000 }); await count(page, 3);
      const before = statistics.get(page)!.requests, top = await history(page).evaluate(node => node.scrollTop);
      mark("responsive panel open", width);
      await online(page, 3).click(); await untilTutor(async () => await peopleList(page).locator("li").count() === 3, "Responsive participant list did not load.");
      mark("responsive panel screenshot", width);
      await f.screenshot(page, `occupancy-width-${width}`, false);
      assert.equal(await page.locator("#room-message").inputValue(), "A draft kept across participant panels.");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      mark("responsive panel close", width);
      if (width < 1280) { const sheet = await page.getByRole("dialog").boundingBox(); assert(sheet && sheet.x >= -1 && sheet.x + sheet.width <= width + 1 && sheet.y >= -1); await page.keyboard.press("Escape"); }
      else { assert(await page.getByRole("complementary", { name: /People online/ }).isVisible()); await f.screenshot(page, "occupancy-desktop-1440", false); await closeList(page); }
      await untilTutor(async () => await online(page, 3).evaluate(node => node === document.activeElement), "Closing participants did not restore trigger focus.");
      assert(Math.abs(await history(page).evaluate(node => node.scrollTop) - top) <= 4);
      mark("responsive panel assertion", width);
      assert.equal(statistics.get(page)!.requests, before, "Toggling participants retrieved message history.");
      if (width === 390) { await online(page, 3).click(); await f.screenshot(page, "occupancy-mobile-390", false); await page.keyboard.press("Escape"); }
    }
    console.log("Sanitised occupancy panel trace:", JSON.stringify({ requests: statistics.get(page)!.requests, trace: statistics.get(page)!.trace,
      lifecycle: await page.evaluate(() => Reflect.get(window, "__occupancyLifecycleTrace") ?? []) }));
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
  const result = { scope: "controlled-local-single-replica", counts: [3, 2, 3], duplicateParticipants: 0, unexpectedHistoryRequests, explicitRateRecoveryClicks: manualRosterRetries, maximumActiveOccupancyOperations: diagnostics.maximumActive,
    outstandingSubscriptions: diagnostics.subscriptions, outstandingTimers: diagnostics.timerCount, outstandingGraces: diagnostics.graces,
    outstandingQueuedOperations: diagnostics.pending, outstandingActiveOperations: diagnostics.active,
    participantProtocol: f.occupancyProtocolMetrics(), visibilityAdmission: visibility, shutdowns: f.shutdownMeasurements,
    javascriptErrors: f.diagnostics.pageErrors + f.directoryPageErrors.length, workloads };
  assert.equal(unexpectedHistoryRequests, 0); assert(diagnostics.maximumActive <= 4);
  await writeFile(resolve(f.screenshots, "occupancy-measurements.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("Sanitised room occupancy measurements:", JSON.stringify(result));
});
