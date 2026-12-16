import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Locator, Page, Route } from "playwright-core";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { isConversationTypingChanged, isConversationTypingInput, typingTiming, type ConversationTypingChanged } from "../../shared/realtime/typing-events.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { absentConversation, authorizedDraft, badge, choose, count, draftAbsent, fixture, frames, historyList, historyRegion, orderedHistory, retainDraftState, settleInitialAppliedDelivery, until, visibleAnchor, workspace, type MessagingBrowserFixtureOptions } from "./messaging-browser-fixture.js";
import { observeRecoveryRequests, prepareWorkspaceSnapshot, recoveryReady } from "./messaging-recovery-observer.js";
import type { LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";

const artifacts = resolve(__dirname, "../../dist/messaging-typing-browser");
const screenshots = resolve(artifacts, "screenshots");
type Environment = Awaited<ReturnType<typeof fixture>>;
type LiveSocket = ReturnType<Environment["service"]>["io"]["sockets"]["sockets"] extends Map<string, infer S> ? S : never;
const editor = (page: Page) => page.getByRole("textbox", { name: "Write a reply", exact: true });
const indicator = (page: Page) => page.getByRole("status", { name: "Typing activity", exact: true });
const text = async (page: Page) => await indicator(page).count() ? (await indicator(page).innerText()).trim() : "";
const elapsed = (start: number) => Number((performance.now() - start).toFixed(3));

async function showing(page: Page, names: readonly string[]) {
  const candidates = names.length === 1 ? [`${names[0]} is typing`] : [`${names[0]} and ${names[1]} are typing`, `${names[1]} and ${names[0]} are typing`];
  await until(async () => candidates.includes(await text(page)), "The currently authorised typing participant wording did not appear.");
}
async function absent(page: Page) { await until(async () => await text(page) === "", "Typing activity did not clear within its bounded lifecycle.", typingTiming.clientExpiryMs + 3_000); }
async function input(page: Page, value: string) { await editor(page).press("End"); await page.keyboard.insertText(value); }
async function clear(page: Page) { await editor(page).press("ControlOrMeta+A"); await editor(page).press("Backspace"); }
async function connected(environment: Environment, accounts: Partial<Record<LocalMessagingAccountKey, number>>) {
  await until(() => Object.entries(accounts).every(([key, expected]) => environment.service().connections.getUserConnectionCount(environment.members[key as LocalMessagingAccountKey].userId) === expected), "The complete authenticated typing socket set did not become ready.");
  await until(() => [...environment.service().io.sockets.sockets.values()].every((socket) => socket.conn.transport.name === "websocket"), "Typing verification began before real WebSocket upgrades completed.");
}
async function observedSignIn(environment: Environment, key: LocalMessagingAccountKey) {
  let recovery!: ReturnType<typeof observeRecoveryRequests>;
  const member = await environment.signIn(key, async (page) => { recovery = observeRecoveryRequests(page); });
  await recoveryReady({ recovery });
  return { ...member, recovery };
}
function observeTyping(environment: Environment) {
  const attached = new Set<LiveSocket>();
  const starts: { userId: string; conversationId: string; at: number }[] = [];
  const stops: { userId: string; conversationId: string; at: number }[] = [];
  const changes: { recipient: string; event: ConversationTypingChanged; at: number }[] = [];
  const listeners = new Map<LiveSocket, { incoming(event: string, ...args: unknown[]): void; outgoing(event: string, ...args: unknown[]): void }>();
  let invalid = 0; let selfDeliveries = 0;
  const attach = (socket: LiveSocket) => {
    if (attached.has(socket)) return;
    attached.add(socket);
    const incoming = (event: string, ...args: unknown[]) => {
      if (event !== "conversation:typing-start" && event !== "conversation:typing-stop") return;
      const value = args[0];
      if (args.length !== 1 || !isConversationTypingInput(value)) { invalid++; return; }
      const events = event.endsWith("start") ? starts : stops;
      if (events.length < 500) events.push({ userId: socket.data.userId, conversationId: value.conversationId, at: performance.now() });
      else invalid++;
    };
    const outgoing = (event: string, ...args: unknown[]) => {
      if (event !== "conversation:typing-changed") return;
      const value = args[0];
      if (args.length !== 1 || !isConversationTypingChanged(value)) { invalid++; return; }
      if (value.participantId === socket.data.userId) selfDeliveries++;
      if (changes.length < 500) changes.push({ recipient: socket.data.userId, event: value, at: performance.now() }); else invalid++;
    };
    socket.onAny(incoming); socket.onAnyOutgoing(outgoing); listeners.set(socket, { incoming, outgoing });
  };
  const server = environment.service().io;
  for (const socket of server.sockets.sockets.values()) attach(socket);
  server.on("connection", attach);
  return {
    starts, stops, changes,
    countStarts: (userId: string) => starts.filter((entry) => entry.userId === userId).length,
    countStops: (userId: string) => stops.filter((entry) => entry.userId === userId).length,
    summary: () => ({ starts: starts.length, stops: stops.length, changes: changes.length, invalidPayloads: invalid, selfDeliveries }),
    assertPrivate() { assert.equal(invalid, 0, "Typing traffic contained an invalid or nonminimal payload."); assert.equal(selfDeliveries, 0, "An account received its own typing activity on a tab or device."); assert(environment.privacy.cookieFree && environment.privacy.minimalEvents); },
    dispose() { server.off("connection", attach); for (const [socket, value] of listeners) { socket.offAny(value.incoming); socket.offAnyOutgoing(value.outgoing); } },
  };
}
type Probe = ReturnType<typeof observeTyping>;
async function noNewStart(probe: Probe, userId: string, page: Page, duration = typingTiming.refreshMs + 200) {
  const before = probe.countStarts(userId); const started = performance.now();
  await until(async () => { assert.equal(probe.countStarts(userId), before, "Typing restarted without new genuine composing input."); assert.equal(await text(page), "", "Obsolete typing became visible without fresh genuine input."); return performance.now() - started >= duration; }, "The no-replay observation window did not complete.", duration + 3_000);
  await absent(page);
}
async function settledReads(environment: Environment, id: string, keys: readonly LocalMessagingAccountKey[]) {
  await until(async () => (await environment.pool.query<{ complete: boolean }>(`SELECT bool_and(cp."lastReadSequence">=COALESCE((SELECT max(m.sequence) FROM message m WHERE m."conversationId"=cp."conversationId"),0)) AS complete FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1 AND i."userId"=ANY($2::text[])`, [id, keys.map((key) => environment.members[key].userId)])).rows[0]?.complete === true, "Visible short-history acknowledgements did not finish before the typing measurement.");
}
async function fingerprint(environment: Environment, id: string) {
  const result = await environment.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM (SELECT id,sequence,"senderIdentityId","createdAt" FROM message WHERE "conversationId"=$1) x) AS messages,
    (SELECT to_jsonb(x) FROM (SELECT id,status,"lastMessageAt","createdAt","updatedAt" FROM conversation WHERE id=$1) x) AS conversation,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."identityId") FROM (SELECT "identityId",status,"lastReadSequence","lastReadAt","archivedAt","readAccessGeneration" FROM conversation_participant WHERE "conversationId"=$1) x) AS participants,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."userId") FROM (SELECT s.* FROM messaging_sync_state s WHERE s."userId" IN(SELECT i."userId" FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1)) x) AS versions,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."userId",x.version) FROM (SELECT j.* FROM messaging_sync_change j WHERE j."userId" IN(SELECT i."userId" FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1)) x) AS journal`, [id]);
  return createHash("sha256").update(JSON.stringify(result.rows[0])).digest("hex");
}
function report(t: TestContext, name: string, values: () => Record<string, unknown>) {
  t.after(async () => { await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${name}.json`), `${JSON.stringify({ fictional: true, productionCapacityClaim: false, ...values() }, null, 2)}\n`); });
}
async function participants(t: TestContext, options: MessagingBrowserFixtureOptions = {}) {
  const trace = { phase: "fixture-start" };
  let capture: () => Promise<Record<string, unknown>> = async () => ({ ...trace });
  t.after(async () => { const result = await capture().catch(() => ({ ...trace, diagnosticUnavailable: true })); console.log("Sanitized typing phase diagnostic:", result); await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${t.name.replaceAll(/[^a-z0-9]+/gi, "-").slice(0, 80)}-diagnostic.json`), `${JSON.stringify({ fictional: true, ...result }, null, 2)}\n`); });
  const environment = await fixture(t, { ...options, screenshotDirectory: screenshots });
  const student = await observedSignIn(environment, "student"); const tutor = await observedSignIn(environment, "tutor");
  const observed = observeTyping(environment); const errorCategories: { typeError: boolean; illegalInvocation: boolean }[] = [];
  const pageError = (error: Error) => { errorCategories.push({ typeError: error.name === "TypeError", illegalInvocation: /illegal invocation/i.test(error.message) }); };
  for (const member of [student, tutor]) member.page.on("pageerror", pageError);
  const probe = { ...observed, assertPrivate() { observed.assertPrivate(); assert.equal(student.statistics.errors, 0, "The composing browser produced an unhandled page error."); assert.equal(tutor.statistics.errors, 0, "The receiving browser produced an unhandled page error."); } };
  capture = async () => {
    const pages = [];
    for (const member of [student, tutor]) {
      const input = editor(member.page);
      const composer = await input.count() ? await input.evaluate((node) => { const field = node as HTMLTextAreaElement; return { editable: !field.readOnly && !field.disabled, readOnly: field.readOnly, disabled: field.disabled, nonempty: !!field.value.trim(), focused: node === document.activeElement }; }).catch(() => null) : null;
      pages.push({ selected: new URL(member.page.url()).searchParams.has("conversation"), visible: await member.page.evaluate(() => document.visibilityState), composer, typingStatusPresent: await indicator(member.page).count(), typingWordingPresent: !!await text(member.page), checkingAccess: await member.page.getByRole("status").filter({ hasText: "Checking conversation access" }).count() > 0, checkingDraft: await member.page.getByRole("status").filter({ hasText: "Checking draft access" }).count() > 0, historyRows: await member.page.locator("[data-message-id]").count(), pageErrors: member.statistics.errors });
    }
    return { ...trace, ...probe.summary(), manager: environment.service().typing.getDiagnostics(), listenerReady: environment.service().notifications.listener.isListening(), errorCategories, pages };
  };
  t.after(() => cleanupBrowserFixture([{ name: "typing transport observers", run: () => probe.dispose() }, { name: "typing page-error category observers", run: () => { for (const member of [student, tutor]) member.page.off("pageerror", pageError); } }, { name: "student recovery observer", run: () => student.recovery.dispose() }, { name: "tutor recovery observer", run: () => tutor.recovery.dispose() }]));
  await connected(environment, { student: 1, tutor: 1 });
  const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
  return { environment, student, tutor, probe, repository, studentActor, tutorActor, trace };
}
async function direct(value: Awaited<ReturnType<typeof participants>>, subject = "Fictional typing practice") {
  value.trace.phase = "direct-create";
  const saved = await value.repository.createConversation(value.studentActor, { tutorUserId: value.environment.members.tutor.userId, subject, initialMessage: "An authorised fictional typing enquiry.", clientMessageId: randomUUID() });
  for (const [index, member] of [value.student, value.tutor].entries()) { value.trace.phase = `direct-select-and-snapshot-${index + 1}`; await choose(member.page, saved.conversation.id, subject); await prepareWorkspaceSnapshot(member, ""); }
  value.trace.phase = "direct-read-acknowledgements";
  await settledReads(value.environment, saved.conversation.id, ["student", "tutor"]);
  for (const member of [value.student, value.tutor]) await settleInitialAppliedDelivery(value.environment, member, saved.conversation.id);
  for (const [index, member] of [value.student, value.tutor].entries()) { value.trace.phase = `direct-post-read-snapshot-${index + 1}`; await prepareWorkspaceSnapshot(member, ""); }
  await until(() => { const state = value.environment.service().notifications.dispatcher.getDiagnostics(); return state.pending === 0 && state.active === 0; }, "Business notification setup did not settle before genuine typing input.");
  value.trace.phase = "direct-ready"; return { id: saved.conversation.id, subject };
}

test("A: genuine direct typing appears promptly, never self-delivers and expires without sending", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  await editor(student.page).focus(); await frames(student.page); assert.equal(probe.countStarts(environment.members.student.userId), 0);
  value.trace.phase = "genuine-input"; const started = performance.now(); await input(student.page, "A fictional working draft."); value.trace.phase = "awaiting-recipient-typing"; await showing(tutor.page, [environment.members.student.name]); const appearedMs = elapsed(started);
  value.trace.phase = "inactivity-wait"; assert.equal(await text(student.page), ""); const stopped = performance.now(); await absent(tutor.page); const inactivityMs = elapsed(stopped);
  assert(inactivityMs <= typingTiming.inactivityMs + 3_000); assert.equal(student.statistics.sendRequests, 0);
  assert.equal((await environment.pool.query<{ total: number }>('SELECT count(*)::int AS total FROM message WHERE "conversationId"=$1', [current.id])).rows[0].total, 1);
  probe.assertPrivate(); report(t, "direct-inactivity", () => ({ appearedMs, inactivityMs, ...probe.summary() }));
});

test("B: HTTP send stops typing, failed send stays stopped, and an explicit retry persists once", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  const body = "This fictional reply is sent once after its explicit retry."; await input(student.page, body); await showing(tutor.page, [environment.members.student.name]);
  const path = `**/api/messaging/conversations/${current.id}/messages`; let fail = true; const keys = new Set<string>();
  const intercept = async (route: Route) => { if (route.request().method() !== "POST") return route.continue(); const data = route.request().postDataJSON() as { clientMessageId: string }; keys.add(data.clientMessageId); if (fail) { fail = false; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "Messaging is temporarily unavailable." } }) }); } else await route.continue(); };
  await student.page.route(path, intercept);
  await withBrowserCleanup(async () => {
    await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); await absent(tutor.page); await authorizedDraft(student.page, body);
    await noNewStart(probe, environment.members.student.userId, tutor.page); assert.equal(student.statistics.sendRequests, 1);
    await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); await historyList(tutor.page).getByText(body, { exact: true }).waitFor({ state: "attached" }); await absent(tutor.page);
    assert.equal(await historyList(tutor.page).getByText(body, { exact: true }).count(), 1); assert.equal(keys.size, 1); assert.equal(student.statistics.sendRequests, 2);
    assert.equal((await environment.pool.query<{ total: number }>('SELECT count(*)::int AS total FROM message WHERE "conversationId"=$1', [current.id])).rows[0].total, 2);
    await badge(tutor.page, await count(tutor.context, environment.web.origin)); probe.assertPrivate();
  }, [{ name: "typing send failure interception", run: () => student.page.unroute(path, intercept) }]);
});

test("C: deleting and replacing composer text stops empty and whitespace-only activity immediately", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  await input(student.page, "A temporary fictional draft."); await showing(tutor.page, [environment.members.student.name]); const stopped = performance.now();
  await clear(student.page); await absent(tutor.page); assert(elapsed(stopped) < typingTiming.inactivityMs);
  const before = probe.countStarts(environment.members.student.userId); await input(student.page, "  \n  "); await frames(student.page); assert.equal(probe.countStarts(environment.members.student.userId), before); assert.equal(student.statistics.sendRequests, 0); probe.assertPrivate();
});

test("D: selection and route changes stop typing and restored drafts never advertise composing", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value); const body = "Preserve this fictional draft when returning to its conversation.";
  await input(student.page, body); await showing(tutor.page, [environment.members.student.name]);
  await choose(student.page, environment.conversations.history, "Exam practice and revision notes"); await absent(tutor.page); await noNewStart(probe, environment.members.student.userId, student.page);
  await choose(student.page, current.id, current.subject); await authorizedDraft(student.page, body); await noNewStart(probe, environment.members.student.userId, tutor.page);
  await input(student.page, " More working."); await showing(tutor.page, [environment.members.student.name]);
  await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await student.page.waitForURL(`${environment.web.origin}/dashboard`); await absent(tutor.page);
  await workspace(student.page); await choose(student.page, current.id, current.subject); await authorizedDraft(student.page, ""); await noNewStart(probe, environment.members.student.userId, tutor.page); probe.assertPrivate();
});

test("E: supervised participants see safe one-person and two-person wording without unrelated delivery", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, tutor, probe } = value;
  const minor = await observedSignIn(environment, "minor"); const guardian = await observedSignIn(environment, "guardian"); const unrelated = await observedSignIn(environment, "unrelated");
  await withBrowserCleanup(async () => {
    await connected(environment, { student: 1, tutor: 1, minor: 1, guardian: 1, unrelated: 1 });
    for (const member of [minor, guardian, tutor]) { await choose(member.page, environment.conversations.supervised, "Supervised GCSE mathematics"); await prepareWorkspaceSnapshot(member, ""); }
    await settledReads(environment, environment.conversations.supervised, ["minor", "guardian", "tutor"]);
    await input(minor.page, "A fictional supervised algebra question."); await showing(tutor.page, [environment.members.minor.name]); await showing(guardian.page, [environment.members.minor.name]); assert.equal(await text(minor.page), "");
    await input(guardian.page, "A fictional parent or guardian clarification."); await showing(tutor.page, [environment.members.minor.name, environment.members.guardian.name]); await showing(minor.page, [environment.members.guardian.name]); await showing(guardian.page, [environment.members.minor.name]);
    for (const width of [320, 375, 390, 768, 1024, 1440]) {
      await tutor.page.setViewportSize({ width, height: width < 768 ? 844 : 1_000 }); await input(minor.page, "x"); await input(guardian.page, "x"); await showing(tutor.page, [environment.members.minor.name, environment.members.guardian.name]);
      await captureLayout(tutor.page, "Supervised GCSE mathematics", `supervised-${width}`);
      assert(await tutor.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const button = await tutor.page.getByRole("button", { name: "Send reply", exact: true }).boundingBox(); assert(button && button.y + button.height <= (width < 768 ? 844 : 1_000) + 1);
      await tutor.page.screenshot({ path: resolve(screenshots, `supervised-two-people-${width}.png`) });
    }
    await clear(minor.page); await showing(tutor.page, [environment.members.guardian.name]); await absent(guardian.page);
    await clear(guardian.page); await absent(tutor.page); await absent(minor.page);
    assert.equal(probe.changes.filter((entry) => entry.recipient === environment.members.unrelated.userId).length, 0, "An unrelated account received supervised activity.");
    assert.equal(await text(unrelated.page), ""); probe.assertPrivate();
  }, [
    ...[minor, guardian, unrelated].map((member, index) => ({ name: `supervised typing observer ${index + 1}`, run: () => member.recovery.dispose() })),
    ...[minor, guardian, unrelated].map((member, index) => ({ name: `supervised typing context ${index + 1}`, run: () => member.context.close() })),
  ]);
});

test("F: two tabs aggregate one participant and one socket cannot stop another device's contribution", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  const tab = await environment.newPage(student.context); const tabRecovery = observeRecoveryRequests(tab.page); const device = await observedSignIn(environment, "student");
  await withBrowserCleanup(async () => {
    await tab.page.goto(`${environment.web.origin}/dashboard`); await recoveryReady({ recovery: tabRecovery });
    for (const member of [{ ...tab, recovery: tabRecovery }, device]) { await choose(member.page, current.id, current.subject); await prepareWorkspaceSnapshot(member, ""); }
    await connected(environment, { student: 3, tutor: 1 });
    await input(student.page, "First tab working."); await showing(tutor.page, [environment.members.student.name]);
    await input(tab.page, "Second tab working."); await showing(tutor.page, [environment.members.student.name]);
    assert.equal(await indicator(tutor.page).locator("span").first().innerText(), `${environment.members.student.name} is typing`);
    for (const page of [student.page, tab.page, device.page]) assert.equal(await text(page), "");
    await clear(student.page); await showing(tutor.page, [environment.members.student.name]);
    assert.equal(environment.service().typing.getDiagnostics().activeSources, 1);
    await clear(tab.page); await absent(tutor.page); assert.equal(environment.service().typing.getDiagnostics().activeSources, 0);
    await input(device.page, "A separate authenticated device starts fresh activity."); await showing(tutor.page, [environment.members.student.name]); await clear(device.page); await absent(tutor.page);
    probe.assertPrivate(); report(t, "multiple-sources", () => ({ studentConnections: 3, ...probe.summary(), manager: environment.service().typing.getDiagnostics() }));
  }, [
    { name: "second typing tab observer", run: () => tabRecovery.dispose() }, { name: "second typing tab", run: () => tab.page.close() },
    { name: "independent typing device observer", run: () => device.recovery.dispose() }, { name: "independent typing device", run: () => device.context.close() },
  ]);
});

function dropIncomingStops(socket: LiveSocket) {
  const wire = socket as unknown as { onevent(packet: { data?: unknown[] }): void };
  const original = wire.onevent; let dropped = 0;
  wire.onevent = function (packet) { if (packet.data?.[0] === "conversation:typing-stop") { dropped++; return; } original.call(wire, packet); };
  return { dropped: () => dropped, dispose() { wire.onevent = original; } };
}
function dropOutgoingStops(socket: LiveSocket) {
  const wire = socket as unknown as { emit(event: string, ...args: unknown[]): boolean };
  const original = wire.emit; let dropped = 0;
  wire.emit = function (event, ...args) { if (event === "conversation:typing-changed" && isConversationTypingChanged(args[0]) && !args[0].isTyping) { dropped++; return true; } return original.call(wire, event, ...args); };
  return { dropped: () => dropped, dispose() { wire.emit = original; } };
}
function socketFor(environment: Environment, key: LocalMessagingAccountKey) {
  const sockets = [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members[key].userId);
  assert.equal(sockets.length, 1, "A single-socket typing scenario has unexpected authenticated ownership."); return sockets[0];
}

test("G: unexpected disconnect clears abandoned activity and reconnection never replays the draft", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  const body = "This fictional draft survives an unexpected connection loss."; const owned = socketFor(environment, "student"); const lost = dropIncomingStops(owned);
  await withBrowserCleanup(async () => {
    await input(student.page, body); await showing(tutor.page, [environment.members.student.name]); const stopped = performance.now();
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await absent(tutor.page); const disappearanceMs = elapsed(stopped); assert(disappearanceMs <= typingTiming.serverExpiryMs + 3_000);
    const before = student.recovery.statistics.requests;
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 }); await recoveryReady(student, { afterRequest: before }); await authorizedDraft(student.page, body);
    await noNewStart(probe, environment.members.student.userId, tutor.page); await input(student.page, " Fresh input."); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
    probe.assertPrivate(); report(t, "unexpected-disconnect", () => ({ disappearanceMs, lostStopPackets: lost.dropped(), ...probe.summary() }));
  }, [{ name: "unexpected typing loss network", run: () => student.context.setOffline(false) }, { name: "lost stop packet interception", run: () => lost.dispose() }]);
});

test("H: direct block, closure and restriction suppress typing while readable history remains protected", { timeout: 150_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe, repository, tutorActor } = value; const current = await direct(value); const initial = "An authorised fictional typing enquiry.";
  await withBrowserCleanup(async () => {
    await input(student.page, "Keep this readable draft when reply permission changes."); await showing(tutor.page, [environment.members.student.name]); await repository.blockUser(tutorActor, environment.members.student.userId); await absent(tutor.page);
    for (const page of [student.page, tutor.page]) { await page.getByRole("status").filter({ hasText: "You can no longer reply" }).waitFor(); assert.equal(await historyList(page).getByText(initial, { exact: true }).count(), 1); }
    const before = probe.changes.length; await student.page.keyboard.insertText("An unavailable editor cannot publish this input."); await noNewStart(probe, environment.members.student.userId, tutor.page); assert.equal(probe.changes.slice(before).filter((entry) => entry.event.isTyping).length, 0);
    await repository.unblockUser(tutorActor, environment.members.student.userId); await authorizedDraft(student.page, "Keep this readable draft when reply permission changes."); await noNewStart(probe, environment.members.student.userId, tutor.page);
    await input(student.page, " More working."); await showing(tutor.page, [environment.members.student.name]); await environment.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [current.id]); await absent(tutor.page);
    for (const page of [student.page, tutor.page]) { await page.getByRole("status").filter({ hasText: "You can no longer reply" }).waitFor(); assert.equal(await historyList(page).getByText(initial, { exact: true }).count(), 1); }
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]); await authorizedDraft(student.page, "Keep this readable draft when reply permission changes. More working."); await noNewStart(probe, environment.members.student.userId, tutor.page);
    await input(student.page, " Restricted next."); await showing(tutor.page, [environment.members.student.name]); await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [current.id]);
    await absent(tutor.page); await absentConversation(student.page, current.id, current.subject, initial, "Keep this readable draft when reply permission changes. More working. Restricted next.");
    probe.assertPrivate();
  }, [{ name: "typing direct block", run: () => repository.unblockUser(tutorActor, environment.members.student.userId) }, { name: "typing conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]) }]);
});

test("I: guardian revocation removes activity and private drafts before any restored supervision can resume typing", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, tutor, probe } = value; const minor = await observedSignIn(environment, "minor"); const guardian = await observedSignIn(environment, "guardian");
  const id = environment.conversations.supervised; const subject = "Supervised GCSE mathematics"; const draft = "A fictional supervised draft must disappear after its guardian relationship is revoked.";
  const restore = async () => environment.pool.query(`INSERT INTO guardian_student(id,"guardianIdentityId","studentIdentityId",status,"verifiedAt") SELECT $1,g.id,s.id,'verified',clock_timestamp() FROM messaging_identity g,messaging_identity s WHERE g."userId"=$2 AND s."userId"=$3 AND NOT EXISTS(SELECT 1 FROM guardian_student x WHERE x."guardianIdentityId"=g.id AND x."studentIdentityId"=s.id AND x.status='verified' AND x."revokedAt" IS NULL)`, [randomUUID(), environment.members.guardian.userId, environment.members.minor.userId]);
  await withBrowserCleanup(async () => {
    await connected(environment, { student: 1, tutor: 1, guardian: 1, minor: 1 });
    for (const member of [minor, guardian, tutor]) { await choose(member.page, id, subject); await prepareWorkspaceSnapshot(member, ""); }
    await input(minor.page, draft); await showing(tutor.page, [environment.members.minor.name]); await showing(guardian.page, [environment.members.minor.name]);
    await environment.pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2)`, [environment.members.guardian.userId, environment.members.minor.userId]);
    for (const member of [minor, guardian, tutor]) { await absent(member.page); await until(async () => new URL(member.page.url()).searchParams.get("conversation") !== id && await member.page.getByRole("heading", { name: subject, exact: true, includeHidden: true }).count() === 0 && await member.page.locator("[data-message-id]").count() === 0, "Guardian revocation retained private conversation selection, header or hidden history."); await draftAbsent(member.page, [draft]); }
    await restore();
    for (const member of [minor, guardian, tutor]) { await choose(member.page, id, subject); await authorizedDraft(member.page, ""); }
    await noNewStart(probe, environment.members.minor.userId, tutor.page); await input(minor.page, "A fresh authorised supervised question."); await showing(tutor.page, [environment.members.minor.name]); await clear(minor.page); await absent(tutor.page); probe.assertPrivate();
  }, [
    { name: "verified typing guardian relationship", run: () => restore() },
    { name: "minor typing recovery observer", run: () => minor.recovery.dispose() }, { name: "guardian typing recovery observer", run: () => guardian.recovery.dispose() },
    { name: "minor typing context", run: () => minor.context.close() }, { name: "guardian typing context", run: () => guardian.context.close() },
  ]);
});

test("J: one hundred genuine keystrokes and continued activity coalesce bounded events and authorisation reads", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  const before = environment.service().typing.getDiagnostics(); const starts = probe.countStarts(environment.members.student.userId); const started = performance.now();
  await editor(student.page).pressSequentially("x".repeat(100)); const inputMs = elapsed(started); await showing(tutor.page, [environment.members.student.name]);
  const burstStarts = probe.countStarts(environment.members.student.userId) - starts;
  assert(burstStarts >= 1 && burstStarts <= Math.ceil(inputMs / typingTiming.refreshMs) + 1 && burstStarts < 10, "Rapid input produced typing events per keystroke.");
  const line = indicator(tutor.page).locator("span").first();
  await line.evaluate((node) => { const owner = window as unknown as { typingAnnouncementProbe?: { count: number; observer: MutationObserver } }; const state = { count: 0, observer: new MutationObserver(() => { state.count++; }) }; state.observer.observe(node, { subtree: true, childList: true, characterData: true }); owner.typingAnnouncementProbe = state; });
  await withBrowserCleanup(async () => {
    for (let index = 0; index < 2; index++) { const last = probe.starts.filter((entry) => entry.userId === environment.members.student.userId).at(-1)!.at; await until(() => performance.now() - last >= typingTiming.refreshMs + 100, "The configured continued-input interval did not arrive.", typingTiming.refreshMs + 2_000); const previous = probe.countStarts(environment.members.student.userId); await input(student.page, String(index)); await until(() => probe.countStarts(environment.members.student.userId) > previous, "Continued genuine input did not refresh activity at its configured interval."); await showing(tutor.page, [environment.members.student.name]); }
    const after = environment.service().typing.getDiagnostics(); assert(after.queries - before.queries <= 4); assert(after.maximumActiveLookups <= 8); assert(after.activeSources <= 1 && after.participants <= 1);
    assert.equal(await tutor.page.evaluate(() => (window as unknown as { typingAnnouncementProbe?: { count: number } }).typingAnnouncementProbe?.count), 0, "Unchanged typing refreshes repeatedly changed the announced participant text.");
    await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); await absent(tutor.page);
    await until(async () => (await environment.pool.query<{ total: number }>('SELECT count(*)::int AS total FROM message WHERE "conversationId"=$1', [current.id])).rows[0].total === 2, "Typing rate controls interfered with ordinary HTTP sending.");
    probe.assertPrivate(); report(t, "rapid-input", () => ({ characters: 100, inputMs, burstStarts, totalStarts: probe.countStarts(environment.members.student.userId) - starts, authorisationQueries: after.queries - before.queries, maximumActiveLookups: after.maximumActiveLookups, ...probe.summary() }));
  }, [{ name: "typing announcement observer", run: () => tutor.page.evaluate(() => { const owner = window as unknown as { typingAnnouncementProbe?: { observer: MutationObserver } }; owner.typingAnnouncementProbe?.observer.disconnect(); delete owner.typingAnnouncementProbe; }) }]);
});

test("K: offline drafts remain protected and reconnect advertises only fresh genuine input", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  let body = "Keep this fictional offline draft without replaying its typing activity."; await input(student.page, body); await showing(tutor.page, [environment.members.student.name]);
  let editedOffline = false;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await absent(tutor.page); const before = probe.countStarts(environment.members.student.userId);
    if (await editor(student.page).isEditable()) { await input(student.page, " Offline local working."); body += " Offline local working."; editedOffline = true; }
    else assert(await editor(student.page).getAttribute("readonly") !== null, "An offline protected composer has an unknown editable state.");
    assert.equal(probe.countStarts(environment.members.student.userId), before);
    const recoveryBefore = student.recovery.statistics.requests; await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 }); await recoveryReady(student, { afterRequest: recoveryBefore }); await authorizedDraft(student.page, body);
    await noNewStart(probe, environment.members.student.userId, tutor.page); await input(student.page, " Fresh online working."); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
    probe.assertPrivate(); report(t, "offline-draft", () => ({ editedOffline, queuedTypingReplayed: false, ...probe.summary() }));
  }, [{ name: "offline typing context network", run: () => student.context.setOffline(false) }]);
});

async function geometry(page: Page, composer: Locator) {
  await page.evaluate(() => document.fonts.ready); await frames(page);
  const history = await historyRegion(page).boundingBox(); const reply = await composer.boundingBox(); const send = await page.getByRole("button", { name: "Send reply", exact: true }).boundingBox(); const slot = await indicator(page).boundingBox();
  assert(history && reply && send && slot); return { history, reply, send, slot };
}
async function captureLayout(page: Page, subject: string, label: string) {
  const title = page.getByRole("heading", { name: subject, exact: true }); const column = title.locator(".."); const header = column.locator("..");
  const measure = async () => ({
    viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollX, scrollY })),
    header: await header.boundingBox(), titleColumn: await column.boundingBox(), title: await title.boundingBox(), participants: await column.locator("p").first().boundingBox(),
    history: await historyRegion(page).boundingBox(), typing: await indicator(page).boundingBox(), form: await page.getByRole("form", { name: "Reply", exact: true }).boundingBox(), textarea: await editor(page).boundingBox(), send: await page.getByRole("button", { name: "Send reply", exact: true }).boundingBox(),
  });
  const initial = await measure(); await page.evaluate(() => document.fonts.ready); let stable = initial; let consecutive = 0;
  await until(async () => { await frames(page); const next = await measure(); consecutive = JSON.stringify(next) === JSON.stringify(stable) ? consecutive + 1 : 0; stable = next; return consecutive >= 3; }, "Typing layout did not reach an independent three-frame geometry boundary.");
  await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${label}-geometry.json`), `${JSON.stringify({ fictional: true, initial, stable, consecutiveStableFrames: consecutive }, null, 2)}\n`);
  await page.screenshot({ path: resolve(screenshots, `${label}-before-assertion.png`) });
  return stable;
}
async function classifyAlerts(page: Page) {
  return page.getByRole("alert").evaluateAll((nodes) => nodes.map((node) => { const root = node.getRootNode(); return { element: node.tagName.toLowerCase(), shadowHost: root instanceof ShadowRoot ? root.host.tagName.toLowerCase() : null, frameworkAnnouncer: root instanceof ShadowRoot && root.host.tagName.toLowerCase() === "next-route-announcer", nonempty: !!node.textContent?.trim(), inApplicationMain: !!node.closest("main") }; }));
}
async function storageFingerprint(page: Page) {
  const stored = await page.evaluate(async () => JSON.stringify({ local: Object.entries(localStorage).sort(), session: Object.entries(sessionStorage).sort(), databases: (await indexedDB.databases()).map((database) => database.name).sort() }));
  return createHash("sha256").update(stored).digest("hex");
}

test("L: six widths, long text and reduced motion preserve accessible status, draft focus and geometry", { timeout: 180_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value;
  const longName = "Rowan Alexandra Beatrice Chen-Wellington";
  await environment.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', [longName, environment.members.tutor.userId]);
  const current = await direct(value, "W".repeat(150));
  const working = Array.from("Preserve this fictional mathematics working 🙂 ½ + ½ = 1. ".repeat(220)).slice(0, 10_000).join(""); const keepDraft = await retainDraftState(student.page, working);
  await absent(tutor.page);
  const sizes: { width: number; historyHeight: number; sendBottom: number; slotHeight: number; anchorDrift: number }[] = [];
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await student.page.setViewportSize({ width, height: width < 768 ? 844 : 1_000 }); const before = await geometry(student.page, editor(student.page)); const anchor = await visibleAnchor(student.page);
    await input(tutor.page, "x"); await showing(student.page, [longName]); await captureLayout(student.page, current.subject, `direct-${width}`); const after = await geometry(student.page, editor(student.page)); await keepDraft();
    assert.equal(await indicator(student.page).getAttribute("aria-live"), "polite"); assert.equal(await indicator(student.page).getAttribute("aria-atomic"), "true");
    assert.equal(await indicator(student.page).evaluate((node) => (node as HTMLElement).tabIndex), -1); assert.equal(await indicator(student.page).locator('[aria-hidden="true"]').count(), 1);
    assert(await student.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert(Math.abs(before.reply.y - after.reply.y) <= 1 && Math.abs(before.history.height - after.history.height) <= 1 && Math.abs(before.slot.height - after.slot.height) <= 1, "Typing changed stable composer or history geometry.");
    assert(after.send.y + after.send.height <= (width < 768 ? 844 : 1_000) + 1); if (width === 390) assert(after.history.height >= 120, "Typing reduced the existing 390px long-subject history below its usable minimum.");
    const afterAnchor = anchor ? await visibleAnchor(student.page, anchor.id) : null; const drift = anchor && afterAnchor ? Math.abs(anchor.offset - afterAnchor.offset) : 0; assert(drift <= 2, "Displaying typing activity moved the message body anchor.");
    sizes.push({ width, historyHeight: Number(after.history.height.toFixed(3)), sendBottom: Number((after.send.y + after.send.height).toFixed(3)), slotHeight: Number(after.slot.height.toFixed(3)), anchorDrift: Number(drift.toFixed(3)) });
    await student.page.screenshot({ path: resolve(screenshots, `direct-long-text-${width}.png`) }); await clear(tutor.page); await absent(student.page); await keepDraft();
  }
  await student.page.emulateMedia({ reducedMotion: "reduce" }); await input(tutor.page, "Reduced-motion working."); await showing(student.page, [longName]);
  assert(await indicator(student.page).locator('[aria-hidden="true"] > span').evaluateAll((nodes) => nodes.length === 3 && nodes.every((node) => getComputedStyle(node).animationName === "none")), "Reduced motion left decorative typing animation enabled.");
  await student.page.screenshot({ path: resolve(screenshots, "direct-reduced-motion-1440.png") }); await clear(tutor.page); await absent(student.page); probe.assertPrivate();
  report(t, "responsive-accessibility", () => ({ sizes, reducedMotion: true, focusAndCaretPreserved: true, actualConversationIdRetained: new URL(student.page.url()).searchParams.get("conversation") === current.id }));
});

test("M: repeated typing leaves business records, unread totals and durable recovery positions unchanged", { timeout: 120_000 }, async (t) => {
  let databaseNotifications = 0;
  const value = await participants(t, { filterNotification() { databaseNotifications++; return true; } }); const { environment, student, tutor, probe } = value; const current = await direct(value);
  const before = await fingerprint(environment, current.id); const unread = await count(tutor.context, environment.web.origin); const notifications = databaseNotifications; const sync = student.recovery.statistics.requests + tutor.recovery.statistics.requests;
  const storage = [await storageFingerprint(student.page), await storageFingerprint(tutor.page)];
  const requests = [student, tutor].map((member) => ({ list: member.statistics.listRequests, summary: member.statistics.summaryRequests, history: member.statistics.historyRequests, draft: member.statistics.draftRequests, unread: member.statistics.unreadRequests }));
  for (let index = 0; index < 3; index++) { await input(student.page, `Fictional ephemeral activity ${index + 1}.`); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page); }
  await until(() => { const manager = environment.service().typing.getDiagnostics(); return manager.activeSources === 0 && manager.pending === 0 && manager.activeLookups === 0 && manager.expiryEntries === 0; }, "Stopped typing retained active work or expiry entries.");
  assert.equal(await fingerprint(environment, current.id), before, "Typing changed business records, read/archive/generation state or recovery journal metadata."); assert.equal(databaseNotifications, notifications, "Typing published a PostgreSQL notification."); assert.equal(await count(tutor.context, environment.web.origin), unread);
  assert.equal(student.recovery.statistics.requests + tutor.recovery.statistics.requests, sync, "Typing initiated a durable recovery cycle.");
  assert.deepEqual([await storageFingerprint(student.page), await storageFingerprint(tutor.page)], storage, "Typing introduced persistent browser state.");
  assert.deepEqual([student, tutor].map((member) => ({ list: member.statistics.listRequests, summary: member.statistics.summaryRequests, history: member.statistics.historyRequests, draft: member.statistics.draftRequests, unread: member.statistics.unreadRequests })), requests, "Typing caused unnecessary messaging HTTP activity.");
  const recoveryBefore = student.recovery.statistics.requests; await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 }); await recoveryReady(student, { afterRequest: recoveryBefore });
  await noNewStart(probe, environment.members.student.userId, tutor.page); probe.assertPrivate(); report(t, "durable-isolation", () => ({ businessFingerprintUnchanged: true, journalAndVersionsUnchanged: true, browserStorageUnchanged: true, typingNotifications: databaseNotifications - notifications, typingTriggeredSync: 0, typingTriggeredHttp: 0, unreadUnchanged: true, ...probe.summary() }));
});

test("lost stop packets expire independently on the server and receiving browser and obsolete events stay ignored", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  const receiver = socketFor(environment, "tutor"); const droppedClientStop = dropOutgoingStops(receiver); let receiverExpiryMs = 0; let serverExpiryMs = 0;
  await withBrowserCleanup(async () => {
    await input(student.page, "An activity whose server stop packet is deliberately lost."); await showing(tutor.page, [environment.members.student.name]);
    const old = probe.changes.find((entry) => entry.recipient === environment.members.tutor.userId && entry.event.isTyping)?.event; assert(old);
    const first = performance.now(); await clear(student.page); await until(() => droppedClientStop.dropped() > 0 && environment.service().typing.getDiagnostics().activeSources === 0, "The actual outgoing stop was not lost after server-side cleanup.");
    await absent(tutor.page); receiverExpiryMs = elapsed(first); assert(receiverExpiryMs >= typingTiming.clientExpiryMs - 1_000 && receiverExpiryMs <= typingTiming.clientExpiryMs + 3_000);
    receiver.emit("conversation:typing-changed", old); await noNewStart(probe, environment.members.student.userId, tutor.page);
  }, [{ name: "receiving expiry lost-stop interception", run: () => droppedClientStop.dispose() }]);
  const sender = socketFor(environment, "student"); const droppedServerStop = dropIncomingStops(sender);
  await withBrowserCleanup(async () => {
    const expired = environment.service().typing.getDiagnostics().expired;
    await input(student.page, "An activity whose client stop packet is deliberately lost."); await showing(tutor.page, [environment.members.student.name]); const second = performance.now();
    await until(() => droppedServerStop.dropped() > 0, "The genuine inactivity stop was not dropped before server expiry.", typingTiming.inactivityMs + 2_000);
    await absent(tutor.page); serverExpiryMs = elapsed(second);
    assert(environment.service().typing.getDiagnostics().expired > expired); assert(serverExpiryMs >= typingTiming.serverExpiryMs - 1_000 && serverExpiryMs <= typingTiming.serverExpiryMs + 3_000);
    assert.equal(environment.service().typing.getDiagnostics().activeSources, 0); probe.assertPrivate(); report(t, "independent-expiry", () => ({ receiverExpiryMs, serverExpiryMs, obsoletePositiveIgnored: true, ...probe.summary() }));
  }, [{ name: "server expiry lost-stop interception", run: () => droppedServerStop.dispose() }]);
});

test("genuine input sources and native hidden visibility stop activity without keyboard-navigation false starts", { timeout: 120_000 }, async (t) => {
  const value = await participants(t, { nativeVisibility: true }); const { environment, student, tutor, probe } = value; await direct(value);
  assert(await student.page.evaluate(() => document.visibilityState === "visible") && await tutor.page.evaluate(() => document.visibilityState === "visible"), "The independent native browser windows did not both start visible.");
  await editor(student.page).focus(); for (const key of ["ArrowLeft", "Home", "Shift", "ControlOrMeta+A"]) await editor(student.page).press(key);
  await noNewStart(probe, environment.members.student.userId, tutor.page);
  await editor(student.page).pressSequentially("Physical keyboard working."); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
  // This documented DOM paste fixture exercises the browser input path without
  // touching the user's operating-system clipboard.
  await editor(student.page).evaluate((node) => { const input = node as HTMLTextAreaElement; const data = new DataTransfer(); data.setData("text/plain", "Fictional pasted working."); input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true })); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, data.getData("text/plain")); input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: data.getData("text/plain"), bubbles: true })); });
  await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
  await input(student.page, "Mobile or dictation-style Unicode insertion: Δx = ½ 🙂"); await showing(tutor.page, [environment.members.student.name]);
  await editor(student.page).press("ControlOrMeta+A"); await student.page.keyboard.insertText("A genuine text replacement."); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
  const cdp = await student.context.newCDPSession(student.page); let foreground: Page | undefined; let nativeHidden = false; let hiddenStopMs = 0; let hiddenStopCount = 0;
  await withBrowserCleanup(async () => {
    await student.page.bringToFront(); await editor(student.page).focus(); await cdp.send("Input.imeSetComposition", { text: "数学", selectionStart: 2, selectionEnd: 2 }); await cdp.send("Input.insertText", { text: "数学" });
    await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page);
    await input(student.page, "Real browser visibility hides this temporary activity."); await showing(tutor.page, [environment.members.student.name]);
    const stopsBeforeHide = probe.countStops(environment.members.student.userId); const expiredBeforeHide = environment.service().typing.getDiagnostics().expired; const hiddenStarted = performance.now();
    foreground = await student.context.newPage(); await foreground.bringToFront();
    await until(async () => { nativeHidden = await student.page.evaluate(() => document.visibilityState === "hidden"); return nativeHidden; }, "The installed browser did not enter native hidden visibility; no visibility getter was overridden.");
    assert(await tutor.page.evaluate(() => document.visibilityState === "visible"), "Hiding the sender also hid the independent receiving window.");
    await until(async () => probe.countStops(environment.members.student.userId) > stopsBeforeHide && await text(tutor.page) === "", "Native hiding did not deliver a genuine stop and recipient clear before inactivity or expiry.", 2_000);
    hiddenStopMs = elapsed(hiddenStarted); hiddenStopCount = probe.countStops(environment.members.student.userId) - stopsBeforeHide;
    assert(hiddenStopMs < 2_000); assert.equal(hiddenStopCount, 1); assert.equal(environment.service().typing.getDiagnostics().expired, expiredBeforeHide); await connected(environment, { student: 1, tutor: 1 });
    await student.page.bringToFront(); await until(async () => student.page.evaluate(() => document.visibilityState === "visible"), "The sender did not return to actual visible state.");
    await noNewStart(probe, environment.members.student.userId, tutor.page); probe.assertPrivate(); const native = environment.nativeVisibilityDiagnostics(); assert(native && native.focusCommandsRewritten > 0); report(t, "input-and-visibility", () => ({ nativeHidden, nativeVisibleAfter: true, hiddenStopMs, hiddenStopCount, expiryFallbackUsed: false, bothSocketsStayedConnected: true, physicalKeyboard: true, domPasteFixture: true, unicodeTextInsertion: true, replacement: true, nativeImeComposition: true, noPropertyOverrides: true, native, ...probe.summary() }));
  }, [{ name: "native typing visibility page", run: () => foreground?.close() }, { name: "native typing protocol session", run: () => cdp.detach() }]);
});

test("typing lookup failure and delayed successful authority cannot block sending or resurrect stopped activity", { timeout: 120_000 }, async (t) => {
  let fail = false; let hold = false; let held = false; let release!: () => void; const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const value = await participants(t, { configureRealtimeStore(store) { assert(store.messaging); const messaging = store.messaging; const lookup = messaging.typingState; assert(lookup); return { ...store, messaging: { ...messaging, async typingState(...args) { if (fail) throw new Error("Controlled optional typing permission failure."); const result = await lookup(...args); if (hold) { held = true; await gate; } return result; } } }; } });
  const { environment, student, tutor, probe } = value; const current = await direct(value);
  await withBrowserCleanup(async () => {
    const beforeAlerts = await classifyAlerts(student.page);
    assert(beforeAlerts.every((entry) => entry.frameworkAnnouncer), "The optional typing failure fixture already contains an application error alert.");
    fail = true; const before = environment.service().typing.getDiagnostics().rejected; const body = "HTTP messaging remains usable while optional typing permission is unavailable.";
    await input(student.page, body); await until(() => environment.service().typing.getDiagnostics().rejected > before, "The actual typing permission adapter did not exercise its transient failure."); await absent(tutor.page);
    const afterAlerts = await classifyAlerts(student.page); const alertEvidence = { before: beforeAlerts, after: afterAlerts }; console.log("Sanitized optional typing alert baseline:", alertEvidence); await writeFile(resolve(artifacts, "optional-typing-alert-baseline.json"), `${JSON.stringify(alertEvidence, null, 2)}\n`);
    assert.deepEqual(afterAlerts, beforeAlerts, "Typing permission failure changed the existing framework announcement or introduced an alert.");
    assert.equal(afterAlerts.filter((entry) => !entry.frameworkAnnouncer).length, 0, "Typing permission failure introduced an intrusive application alert.");
    assert.equal(await student.page.locator("main").getByRole("alert").count(), 0, "Typing permission failure displayed an application error banner.");
    await student.page.getByRole("button", { name: "Send reply", exact: true }).click(); await historyList(tutor.page).getByText(body, { exact: true }).waitFor({ state: "attached" }); assert.equal(await historyList(tutor.page).getByText(body, { exact: true }).count(), 1);
    fail = false; hold = true; await authorizedDraft(student.page, ""); await input(student.page, "Stop this input before the real successful permission result is released."); await until(() => held, "The genuine successful typing permission result was not held.");
    await clear(student.page); hold = false; release(); await until(() => environment.service().typing.getDiagnostics().activeLookups === 0, "The obsolete typing permission lookup did not settle.");
    await noNewStart(probe, environment.members.student.userId, tutor.page); assert.equal(environment.service().typing.getDiagnostics().activeSources, 0);
    assert.equal((await environment.pool.query<{ total: number }>('SELECT count(*)::int AS total FROM message WHERE "conversationId"=$1', [current.id])).rows[0].total, 2); probe.assertPrivate();
  }, [{ name: "typing permission fault and held result", run: () => { fail = false; hold = false; release(); } }]);
});

test("sign-out and account switching clear activity without transferring the old participant or draft", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value); const body = "A fictional private typing draft must disappear at sign-out.";
  await input(student.page, body); await showing(tutor.page, [environment.members.student.name]); await environment.signOutThroughUi(student.page); await absent(tutor.page); await draftAbsent(student.page, [body]);
  await environment.authenticate(student.page, "unrelated"); await connected(environment, { student: 0, tutor: 1, unrelated: 1 });
  assert.equal(new URL(student.page.url()).searchParams.get("conversation"), null); await noNewStart(probe, environment.members.student.userId, tutor.page);
  assert.equal(await student.page.getByRole("heading", { name: current.subject, exact: true, includeHidden: true }).count(), 0); await draftAbsent(student.page, [body]); probe.assertPrivate();
});

test("typing above an older history window preserves the body anchor, local draft, focus and caret", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const id = environment.conversations.history;
  for (const member of [student, tutor]) { await choose(member.page, id, "Exam practice and revision notes"); await prepareWorkspaceSnapshot(member, ""); }
  await tutor.page.getByRole("button", { name: "Load earlier messages", exact: true }).click(); await until(async () => await historyList(tutor.page).locator("li[data-message-sequence]").first().getAttribute("data-message-sequence") === "1", "The actual older history page did not load its initial sequence."); await orderedHistory(tutor.page);
  await historyRegion(tutor.page).evaluate((node) => { node.scrollTop = Math.min(180, node.scrollHeight / 3); }); await frames(tutor.page);
  const keep = await retainDraftState(tutor.page, "Keep this unrelated fictional older-history working and its selected text."); const anchor = await visibleAnchor(tutor.page); assert(anchor);
  const scroll = await historyRegion(tutor.page).evaluate((node) => node.scrollTop); await input(student.page, "A new composing activity without a message or read event."); await showing(tutor.page, [environment.members.student.name]); await keep();
  const after = await visibleAnchor(tutor.page, anchor.id); assert(after && Math.abs(after.offset - anchor.offset) <= 2); assert(Math.abs(await historyRegion(tutor.page).evaluate((node) => node.scrollTop) - scroll) <= 2);
  await tutor.page.screenshot({ path: resolve(screenshots, "older-history-typing-1440.png") }); await clear(student.page); await absent(tutor.page); await keep(); probe.assertPrivate();
});

test("a real-time service restart discards old activity and a fresh authenticated connection requires new input", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; await direct(value); const body = "This fictional draft survives a real-time service restart.";
  await input(student.page, body); await showing(tutor.page, [environment.members.student.name]); const old = environment.service(); const before = student.recovery.statistics.requests;
  await withBrowserCleanup(async () => {
    await environment.stopRealtime(); await absent(tutor.page); assert.equal(old.typing.getDiagnostics().sources, 0); assert.equal(old.typing.getDiagnostics().timerActive, false);
    await environment.startRealtime(); await connected(environment, { student: 1, tutor: 1 }); await recoveryReady(student, { afterRequest: before }); await authorizedDraft(student.page, body);
    const fresh = observeTyping(environment);
    await withBrowserCleanup(async () => { await noNewStart(fresh, environment.members.student.userId, tutor.page); await input(student.page, " Fresh post-restart working."); await showing(tutor.page, [environment.members.student.name]); await clear(student.page); await absent(tutor.page); fresh.assertPrivate(); }, [{ name: "restarted typing socket observer", run: () => fresh.dispose() }]);
  }, [{ name: "typing service restart recovery", run: () => environment.startRealtime() }]);
});
