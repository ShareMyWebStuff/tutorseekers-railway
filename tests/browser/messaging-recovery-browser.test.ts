import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserContext, Page, Request as BrowserRequest, Route } from "playwright-core";
import { isMessagingSyncResponse, messagingSyncCursorHeader, type MessagingSyncResponse } from "../../shared/messaging-sync.js";
import { messagingExpectedUserHeader } from "../../shared/messaging.js";
import { isPresencePreference } from "../../shared/realtime/presence-events.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import type { LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { absentConversation, authoritativeDraftAccess, authorizedDraft, badge, bottom, bounded, choose, conversationRow, count, displayHistory, draftAbsent, enterDraft, fixture, frames, historyList, historyRegion, holdResponses, messagesLink, observeDraftResponses, orderedHistory, retainDraftState, until, visibleAnchor, workspace } from "./messaging-browser-fixture.js";
import type { MessagingBrowserFixtureOptions } from "./messaging-browser-fixture.js";

import { observeRecoveryRequests, prepareWorkspaceSnapshot, recoveryReady } from "./messaging-recovery-observer.js";

const artifacts = resolve(__dirname, "../../dist/messaging-recovery-browser");
const screenshots = resolve(artifacts, "screenshots");
const healthyIntegrityMaximumMs = 90_000;
const healthyProcessingBudgetMs = 25_000;

type Environment = Awaited<ReturnType<typeof fixture>>;
async function signInObserved(environment: Environment, key: LocalMessagingAccountKey, prepare?: (page: Page) => Promise<void>) {
  let recovery!: ReturnType<typeof observeRecoveryRequests>;
  const member = await environment.signIn(key, async (page) => { recovery = observeRecoveryRequests(page); await prepare?.(page); });
  return { ...member, recovery };
}
async function connected(environment: Environment, counts: Partial<Record<LocalMessagingAccountKey, number>>) {
  await until(() => Object.entries(counts).every(([key, expected]) => environment.service().connections.getUserConnectionCount(environment.members[key as LocalMessagingAccountKey].userId) === expected), "The complete expected authenticated recovery socket set did not converge.");
  await until(() => [...environment.service().io.sockets.sockets.values()].every((socket) => socket.conn.transport.name === "websocket"), "The recovery scenario did not finish its actual WebSocket upgrades.");
}
async function participants(t: TestContext, options: MessagingBrowserFixtureOptions = {}) {
  const environment = await fixture(t, { ...options, screenshotDirectory: screenshots });
  const student = await signInObserved(environment, "student"); const tutor = await signInObserved(environment, "tutor");
  t.after(() => cleanupBrowserFixture([{ name: "student recovery observers", run: () => student.recovery.dispose() }, { name: "tutor recovery observers", run: () => tutor.recovery.dispose() }]));
  await connected(environment, { student: 1, tutor: 1 }); await recoveryReady(student); await recoveryReady(tutor);
  const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
  return { environment, student, tutor, repository, studentActor, tutorActor };
}
async function persisted(environment: Environment, conversationId: string) {
  return (await environment.pool.query<{ id: string; sequence: string }>('SELECT stored.id,stored.sequence::text AS sequence FROM message stored WHERE stored."conversationId"=$1 ORDER BY stored.sequence', [conversationId])).rows;
}
async function readCursor(environment: Environment, conversationId: string, userId: string) {
  return (await environment.pool.query<{ sequence: string }>('SELECT participant."lastReadSequence"::text AS sequence FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [conversationId, userId])).rows[0].sequence;
}
async function newConversation(value: Awaited<ReturnType<typeof participants>>, name: string) {
  const subject = `Durable recovery ${name}`;
  const result = await value.repository.createConversation(value.studentActor, { tutorUserId: value.environment.members.tutor.userId, subject, initialMessage: "An authorised fictional recovery enquiry.", clientMessageId: randomUUID() });
  await value.repository.advanceReadPosition(value.studentActor, { conversationId: result.conversation.id, sequence: "1" });
  await choose(value.student.page, result.conversation.id, subject); await prepareWorkspaceSnapshot(value.student, "");
  return { id: result.conversation.id, subject };
}
async function trustedReplies(value: Awaited<ReturnType<typeof participants>>, id: string, amount: number, prefix: string) {
  const messages = [];
  for (let index = 0; index < amount; index++) messages.push((await value.repository.sendMessage(value.tutorActor, { conversationId: id, body: `${prefix} ${index + 1}: ½ + ½ = 1 🙂`, clientMessageId: randomUUID() })).message);
  return messages;
}
async function currentBadge(environment: Environment, page: Page, context: BrowserContext) { await badge(page, await count(context, environment.web.origin)); }
async function assertRecoveryBounds(member: Awaited<ReturnType<typeof signInObserved>>) {
  await until(() => member.recovery.active() === 0 && member.recovery.parsing() === 0, "Owned recovery requests did not settle.");
  assert(member.recovery.statistics.maximumActive <= 1, "More than one durable recovery request was active in one tab.");
  assert(member.recovery.statistics.maximumPageSize <= 200 && member.recovery.statistics.invalidBodies === 0, "Recovery returned an unbounded or non-minimal page.");
  assert((await orderedHistory(member.page)).length <= 300, "Recovery exceeded the selected message window.");
}

test("A/J: short offline recovery preserves the multiline draft and recovers five ordered replies exactly once", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value;
  const current = await newConversation(value, "short interruption"); await choose(tutor.page, current.id, current.subject);
  const body = "Keep this authorised multiline working.\nThe caret and selected algebra must survive ordinary recovery.\nNo automatic submission.";
  const keepDraft = await retainDraftState(student.page, body); const selectedUrl = student.page.url();
  const sends = student.statistics.sendRequests; const recoveryBefore = student.recovery.statistics.requests;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const messages = [];
    for (let index = 0; index < 5; index++) messages.push(await environment.send(tutor.context, `A short-gap fictional reply ${index + 1}.`, current.id));
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => student.recovery.statistics.requests > recoveryBefore, "Reconnection did not initiate durable recovery.");
    await historyList(student.page).locator(`li[data-message-id="${messages.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await recoveryReady(student, { afterRequest: recoveryBefore });
    await authorizedDraft(student.page, body); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    await orderedHistory(student.page, await persisted(environment, current.id));
    assert.equal(student.statistics.sendRequests, sends, "Recovery automatically submitted a retained draft.");
    await displayHistory(student.page, "A short-gap fictional reply 5.");
    await until(async () => await value.repository.getConversationUnreadCount(value.studentActor, current.id) === "0", "Displayed recovered messages did not persist their own read position.");
    await currentBadge(environment, student.page, student.context); await assertRecoveryBounds(student);
  }, [{ name: "short-gap recipient network", run: () => student.context.setOffline(false) }]);
});

test("C: realtime service restart recovers committed history with a fresh authenticated WebSocket and ready listener", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "service restart");
  const body = "This authorised service-restart draft stays local and unsent."; const keepDraft = await retainDraftState(student.page, body);
  const previous = environment.service(); const before = student.recovery.statistics.requests;
  await withBrowserCleanup(async () => {
    await environment.stopRealtime(); assert(previous.isShuttingDown && !previous.httpServer.listening);
    const replies = await trustedReplies(value, current.id, 5, "Committed during service downtime");
    await environment.startRealtime(); assert(environment.service() !== previous, "Recovery reused a shutting-down realtime instance.");
    await connected(environment, { student: 1, tutor: 1 }); assert(environment.service().notifications.listener.isListening());
    const ready = await fetch(`${environment.realtime.origin}/ready`); assert.equal(ready.status, 200); await ready.arrayBuffer();
    await until(() => student.recovery.statistics.requests > before, "The fresh real-time connection did not request durable recovery.");
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await recoveryReady(student, { afterRequest: before });
    await authorizedDraft(student.page, body); await keepDraft(); await orderedHistory(student.page, await persisted(environment, current.id));
    await currentBadge(environment, student.page, student.context); await assertRecoveryBounds(student);
  }, [{ name: "recovery realtime service", run: () => environment.startRealtime() }]);
});

test("a real web-process restart recovers failed HTTP reconciliation while existing realtime sockets stay connected", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "web restart");
  const draft = "Keep this authorised draft through a real Next.js process restart."; const keepDraft = await retainDraftState(student.page, draft);
  const sockets = [...environment.service().io.sockets.sockets.values()]; const webSocketsBefore = student.statistics.webSockets; let interrupted = false;
  const failed = (request: BrowserRequest) => { if (new URL(request.url()).pathname.startsWith("/api/messaging/")) interrupted = true; };
  student.page.on("requestfailed", failed);
  await withBrowserCleanup(async () => {
    await environment.stopWeb(); const replies = await trustedReplies(value, current.id, 3, "Committed while the web application is restarting");
    await until(() => interrupted, "The fixture did not observe an actual browser HTTP failure during web downtime.");
    assert(sockets.every((socket) => environment.service().io.sockets.sockets.get(socket.id) === socket));
    await environment.startWeb();
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" }); await authorizedDraft(student.page, draft); await keepDraft();
    await orderedHistory(student.page, await persisted(environment, current.id)); await currentBadge(environment, student.page, student.context); await assertRecoveryBounds(student);
    assert(sockets.every((socket) => environment.service().io.sockets.sockets.get(socket.id) === socket), "A web restart replaced a healthy realtime connection.");
    assert.equal(student.statistics.webSockets, webSocketsBefore); assert.equal(student.statistics.sendRequests, 0);
  }, [
    { name: "restarted Next.js web process", run: () => environment.startWeb() },
    { name: "web-restart transport observer", run: () => student.page.off("requestfailed", failed) },
  ]);
});

test("D: listener-only recovery repairs committed changes without replacing established browser sockets", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "listener interruption");
  const service = environment.service(); await connected(environment, { student: 1, tutor: 1 });
  const sockets = [...service.io.sockets.sockets.values()]; const before = student.recovery.statistics.requests;
  await withBrowserCleanup(async () => {
    await service.notifications.listener.stop(); assert(!service.notifications.listener.isListening());
    const readiness = await fetch(`${environment.realtime.origin}/ready`); assert.equal(readiness.status, 503); await readiness.arrayBuffer();
    const replies = await trustedReplies(value, current.id, 5, "Committed while LISTEN is stopped");
    assert(sockets.every((socket) => service.io.sockets.sockets.get(socket.id) === socket));
    service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The real PostgreSQL listener did not resubscribe.");
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await until(() => student.recovery.statistics.requests > before, "Listener resubscription did not initiate durable recovery.");
    assert(sockets.every((socket) => service.io.sockets.sockets.get(socket.id) === socket), "Listener recovery replaced a healthy authenticated browser socket.");
    await orderedHistory(student.page, await persisted(environment, current.id)); await assertRecoveryBounds(student);
  }, [{ name: "recovery PostgreSQL listener", run: async () => { service.notifications.listener.start(); await until(() => service.notifications.listener.isListening(), "The fixture listener did not recover during cleanup."); } }]);
});

test("G: independent devices recover their own missed messages and another device's authoritative read position", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await newConversation(value, "independent devices");
  const peer = await signInObserved(environment, "student");
  await withBrowserCleanup(async () => {
    await recoveryReady(peer); await connected(environment, { student: 2, tutor: 1 }); await choose(peer.page, current.id, current.subject);
    const before = peer.recovery.statistics.requests;
    await peer.context.setOffline(true); await connected(environment, { student: 1, tutor: 1 });
    const messages = await trustedReplies(value, current.id, 5, "Another independent device reads this reply");
    await displayHistory(student.page, messages.at(-1)!.body);
    await until(async () => await value.repository.getConversationUnreadCount(value.studentActor, current.id) === "0", "The connected device did not persist its actual visible read position.");
    const cursor = await readCursor(environment, current.id, environment.members.student.userId);
    await peer.context.setOffline(false); await connected(environment, { student: 2, tutor: 1 });
    await until(() => peer.recovery.statistics.requests > before, "The disconnected device did not retain its own durable recovery position.");
    await historyList(peer.page).locator(`li[data-message-id="${messages.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await orderedHistory(peer.page, await persisted(environment, current.id)); await currentBadge(environment, peer.page, peer.context); await currentBadge(environment, student.page, student.context);
    assert.equal(await readCursor(environment, current.id, environment.members.student.userId), cursor);
    await assertRecoveryBounds(peer); assert(tutor.statistics.webSockets >= 1);
  }, [
    { name: "independent recovery device network", run: () => peer.context.setOffline(false) },
    { name: "independent recovery observers", run: () => peer.recovery.dispose() },
    { name: "independent recovery device context", run: () => peer.context.close() },
  ]);
});

test("P: Dashboard recovers its exact unread badge before Messages is mounted", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value;
  const before = await count(student.context, environment.web.origin); await badge(student.page, before);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    await trustedReplies(value, environment.conversations.maths, 5, "A missed Dashboard reply");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    const expected = await count(student.context, environment.web.origin); assert.equal(BigInt(expected), BigInt(before) + BigInt(5)); await badge(student.page, expected);
    assert.equal(student.page.url(), `${environment.web.origin}/dashboard`); assert.equal(student.statistics.historyRequests, 0);
    await workspace(student.page); await conversationRow(student.page, environment.conversations.maths).getByText("A missed Dashboard reply 5: ½ + ½ = 1 🙂", { exact: true }).waitFor();
    assert.equal(await student.page.getByRole("list", { name: "Conversation messages", exact: true }).count(), 0);
    assert(student.recovery.statistics.maximumActive <= 1); assert.equal(tutor.statistics.historyRequests, 0);
  }, [{ name: "Dashboard recipient network", run: () => student.context.setOffline(false) }]);
});

test("B: one thousand missed replies remain reachable through a bounded ordered history window", { timeout: 300_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "large backlog");
  await bottom(student.page);
  const cursorBefore = await readCursor(environment, current.id, environment.members.student.userId);
  const requestsBefore = student.recovery.statistics.requests;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const replies = await trustedReplies(value, current.id, 1_000, "A large fictional missed-message checkpoint");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached", timeout: 90_000 });
    await authorizedDraft(student.page, "");
    await recoveryReady(student);
    assert.equal(await readCursor(environment, current.id, environment.members.student.userId), cursorBefore, "Recovery marked an unloaded unread gap as displayed.");
    const expected = await persisted(environment, current.id); const reached = new Set<string>(); let maximumWindow = 0; let emptyObservations = 0; let protectedObservations = 0;
    const renderedIds = async () => {
      const ids = await historyList(student.page).locator("li[data-message-id]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.messageId!));
      const protectedAccess = await student.page.getByRole("status").filter({ hasText: "Checking conversation access…" }).isVisible();
      if (protectedAccess) protectedObservations++; if (!ids.length) emptyObservations++;
      return protectedAccess ? [] : ids;
    };
    const record = async () => {
      await recoveryReady(student); await until(async () => (await renderedIds()).length > 0, "Recovered history did not finish its current access and page transition.");
      const rows = await orderedHistory(student.page); maximumWindow = Math.max(maximumWindow, rows.length); assert(rows.length <= 300); for (const row of rows) reached.add(row.id); return rows.map((row) => row.id).join(",");
    };
    const walk = async (name: "Load earlier messages" | "Load newer messages") => {
      for (let step = 0; step < 30; step++) {
        const before = await record(); const control = student.page.getByRole("button", { name, exact: true });
        if (!await control.isVisible()) return;
        await control.click(); await until(async () => { const rows = await renderedIds(); return rows.length > 0 && rows.join(",") !== before; }, "A bounded recovered history page did not advance.");
      }
      assert.fail("Recovered history did not reach its finite pagination boundary.");
    };
    await walk("Load earlier messages");
    assert.deepEqual([...reached].sort(), expected.map((row) => row.id).sort(), "The large recovered gap left an authorised message unreachable.");
    const firstUnread = student.page.getByRole("button", { name: "Go to first unread", exact: true });
    if (await firstUnread.isVisible()) { const previous = await record(); await firstUnread.click(); await until(async () => { const rows = await renderedIds(); return rows.length > 0 && rows.join(",") !== previous; }, "First-unread recovery did not load its authoritative forward window."); await walk("Load newer messages"); }
    await assertRecoveryBounds(student); await currentBadge(environment, student.page, student.context);
    assert.equal(student.statistics.sendRequests, 0);
    await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, "large-backlog.json"), `${JSON.stringify({ fictional: true, committedReplies: replies.length, reachableMessages: reached.size, maximumWindow, duplicateMessages: 0, completedEmptyTailBeforePagination: true, emptyReadinessObservations: emptyObservations, protectedReadinessObservations: protectedObservations, syncRequests: student.recovery.statistics.requests - requestsBefore, maximumSyncPage: student.recovery.statistics.maximumPageSize, maximumSyncConcurrency: student.recovery.statistics.maximumActive, productionCapacityClaim: false }, null, 2)}\n`);
  }, [{ name: "large-backlog recipient network", run: () => student.context.setOffline(false) }]);
});

test("K: recovery preserves the older message body anchor and leaves new messages unread until viewed", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const id = environment.conversations.history;
  const previous = await persisted(environment, id); await value.repository.advanceReadPosition(value.studentActor, { conversationId: id, sequence: previous.at(-1)!.sequence });
  await choose(student.page, id, "Exam practice and revision notes"); await prepareWorkspaceSnapshot(student, ""); await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
  await until(async () => (await orderedHistory(student.page)).length === previous.length, "The older-history fixture did not load its complete existing bounded range.");
  await historyRegion(student.page).evaluate((node) => { node.scrollTop = 0; }); await frames(student.page);
  const anchor = await visibleAnchor(student.page); assert(anchor); const oldCursor = await readCursor(environment, id, environment.members.student.userId);
  const body = "Keep this older-history working draft and its selected text while recovery runs."; const keepDraft = await retainDraftState(student.page, body); const selectedUrl = student.page.url();
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const replies = await trustedReplies(value, id, 5, "An unseen reply after an older reading position");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await authorizedDraft(student.page, body); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    const restored = await visibleAnchor(student.page, anchor.id); assert(restored && Math.abs(restored.offset - anchor.offset) <= 2, "Recovery moved the older message body reading anchor.");
    assert.equal(await readCursor(environment, id, environment.members.student.userId), oldCursor, "Unseen recovered replies advanced the persistent read cursor.");
    const newer = student.page.getByRole("button", { name: /^(?:[0-9]+ new messages?|New messages)$/ }); await newer.waitFor();
    await student.page.screenshot({ path: resolve(screenshots, "older-recovery-new-messages-1440.png") });
    await newer.focus(); await student.page.keyboard.press("Enter"); await displayHistory(student.page, replies.at(-1)!.body);
    await until(async () => await value.repository.getConversationUnreadCount(value.studentActor, id) === "0", "Explicitly displayed recovered replies did not become read.");
    await authorizedDraft(student.page, body); await assertRecoveryBounds(student);
  }, [{ name: "older-history recipient network", run: () => student.context.setOffline(false) }]);
});

test("F: duplicate and reverse-order persisted change signals cannot skip a sequence or duplicate a reply", { timeout: 90_000 }, async (t) => {
  const loss = { active: false, conversationId: "", suppressed: 0 };
  const value = await participants(t, { filterNotification(event) { if (loss.active && event.type === "message.created" && event.conversationId === loss.conversationId) { loss.suppressed++; return false; } return true; } });
  const { environment, student } = value; const current = await newConversation(value, "duplicate out-of-order signals"); loss.conversationId = current.id;
  const draft = "Keep the authorised duplicate-event working draft unchanged."; const keepDraft = await retainDraftState(student.page, draft); const selectedUrl = student.page.url();
  await withBrowserCleanup(async () => {
    loss.active = true; const replies = await trustedReplies(value, current.id, 5, "Persisted sequence-gap fixture");
    await until(() => loss.suppressed === replies.length, "The sequence-gap fixture did not suppress its original message signals."); loss.active = false;
    for (const index of [4, 0, 3, 1, 4, 2, 0]) {
      const message = replies[index]; environment.service().connections.emitToUser(environment.members.student.userId, "message:created", { version: 1, conversationId: current.id, messageId: message.id, sequence: message.sequence });
    }
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await orderedHistory(student.page, await persisted(environment, current.id)); await authorizedDraft(student.page, draft); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    const first = await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").first().getAttribute("data-conversation-id");
    assert(first === current.id, "Recovered reverse-order signals left the inbox in stale ordering.");
    await currentBadge(environment, student.page, student.context); assert.equal(student.statistics.sendRequests, 0); await assertRecoveryBounds(student);
  }, [{ name: "sequence-gap notification filter", run: () => { loss.active = false; } }]);
});

async function restoreGuardian(environment: Environment) {
  await environment.pool.query(`INSERT INTO guardian_student (id,"guardianIdentityId","studentIdentityId",status,"verifiedAt")
    SELECT $1,guardian.id,student.id,'verified',clock_timestamp() FROM messaging_identity guardian,messaging_identity student
    WHERE guardian."userId"=$2 AND student."userId"=$3 AND NOT EXISTS(SELECT 1 FROM guardian_student active
      WHERE active."guardianIdentityId"=guardian.id AND active."studentIdentityId"=student.id AND active.status='verified' AND active."revokedAt" IS NULL)`, [randomUUID(), environment.members.guardian.userId, environment.members.minor.userId]);
}

test("H: guardian revocation while offline purges cached history and never retrieves newly restricted content", { timeout: 120_000 }, async (t) => {
  const environment = await fixture(t, { screenshotDirectory: screenshots });
  const guardian = await signInObserved(environment, "guardian"); const tutor = await signInObserved(environment, "tutor");
  const id = environment.conversations.supervised; const subject = "Supervised GCSE mathematics";
  const original = (await environment.pool.query<{ body: string }>('SELECT body FROM message WHERE "conversationId"=$1 ORDER BY sequence LIMIT 1', [id])).rows[0].body;
  const draft = "Permanently discard this fictional supervised draft after guardian access is revoked."; const unrelated = "Keep this separately authorised guardian enquiry draft.";
  let deniedWindow = false; let restrictedHistoryResponses = 0;
  const received = (response: import("playwright-core").Response) => { if (deniedWindow && response.status() === 200 && new URL(response.url()).pathname === `/api/messaging/conversations/${id}/messages`) restrictedHistoryResponses++; };
  guardian.page.on("response", received);
  await withBrowserCleanup(async () => {
    await connected(environment, { guardian: 1, tutor: 1 }); await recoveryReady(guardian); await recoveryReady(tutor);
    await choose(guardian.page, environment.conversations.enquiry, "Science tuition availability"); await prepareWorkspaceSnapshot(guardian, ""); await enterDraft(guardian.page, unrelated);
    await choose(guardian.page, id, subject); await prepareWorkspaceSnapshot(guardian, ""); await historyList(guardian.page).getByText(original, { exact: true }).waitFor({ state: "attached" }); await enterDraft(guardian.page, draft);
    const pagesBefore = guardian.recovery.pages.length;
    await guardian.context.setOffline(true); await connected(environment, { guardian: 0, tutor: 1 });
    const missingBody = "This fictional missed supervised reply becomes restricted before recovery.";
    await environment.send(tutor.context, missingBody, id);
    await environment.pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp()
      WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2) AND status='verified'`, [environment.members.guardian.userId, environment.members.minor.userId]);
    deniedWindow = true; await guardian.context.setOffline(false); await connected(environment, { guardian: 1, tutor: 1 });
    await absentConversation(guardian.page, id, subject, original, draft); await draftAbsent(guardian.page, [draft]);
    await until(() => guardian.recovery.pages.length > pagesBefore && guardian.recovery.active() === 0 && guardian.recovery.parsing() === 0, "Revoked guardian recovery did not finish its current-authorisation check.");
    assert.equal(restrictedHistoryResponses, 0, "Recovery returned successful restricted supervised history.");
    assert(guardian.recovery.pages.slice(pagesBefore).every((page) => page.response.changes.every((change) => change.conversationId !== id)), "A revoked conversation identifier leaked through durable recovery.");
    assert.equal(await guardian.page.getByText(missingBody, { exact: true }).count(), 0);
    await choose(guardian.page, environment.conversations.enquiry, "Science tuition availability"); await authorizedDraft(guardian.page, unrelated);
    deniedWindow = false; await restoreGuardian(environment);
    await conversationRow(guardian.page, id).waitFor(); await choose(guardian.page, id, subject); await authorizedDraft(guardian.page, "");
    assert.equal(guardian.statistics.sendRequests, 0); await currentBadge(environment, guardian.page, guardian.context); await assertRecoveryBounds(guardian);
  }, [
    { name: "guardian recovery browser network", run: () => guardian.context.setOffline(false) },
    { name: "guardian recovery response observer", run: () => guardian.page.off("response", received) },
    { name: "guardian recovery verified relationship", run: () => restoreGuardian(environment) },
    { name: "guardian recovery request observers", run: () => guardian.recovery.dispose() },
    { name: "supervised tutor request observers", run: () => tutor.recovery.dispose() },
  ]);
});

test("I: rapid offline revoke and restore discards the old generation while preserving unrelated working", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value;
  const first = await newConversation(value, "generation A"); const second = await newConversation(value, "generation B");
  const oldDraft = "This fictional draft cannot survive an intervening complete access revocation."; const otherDraft = "The unrelated authorised draft keeps its caret throughout recovery.";
  await choose(student.page, first.id, first.subject); await enterDraft(student.page, oldDraft);
  await choose(student.page, second.id, second.subject); await prepareWorkspaceSnapshot(student, ""); const keepOther = await retainDraftState(student.page, otherDraft); const selectedUrl = student.page.url();
  const before = (await authoritativeDraftAccess(student.context, environment.web.origin, [first.id])).items[0].readAccessGeneration; assert(before !== null);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [first.id]);
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]);
    await trustedReplies(value, first.id, 2, "Freshly authorised generation history");
    const after = (await authoritativeDraftAccess(student.context, environment.web.origin, [first.id])).items[0].readAccessGeneration; assert(after !== null && BigInt(after) > BigInt(before));
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await authorizedDraft(student.page, otherDraft); await keepOther(); assert.equal(student.page.url(), selectedUrl);
    await conversationRow(student.page, first.id).waitFor(); await choose(student.page, first.id, first.subject); await authorizedDraft(student.page, "");
    await historyList(student.page).getByText("Freshly authorised generation history 2: ½ + ½ = 1 🙂", { exact: true }).waitFor({ state: "attached" });
    await draftAbsent(student.page, [oldDraft]); await orderedHistory(student.page, await persisted(environment, first.id)); assert.equal(student.statistics.sendRequests, 0);
    await choose(student.page, second.id, second.subject); await authorizedDraft(student.page, otherDraft); await assertRecoveryBounds(student);
  }, [
    { name: "generation recovery browser network", run: () => student.context.setOffline(false) },
    { name: "generation recovery conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [first.id]) },
  ]);
});

test("missed archive, restore, block and closure changes reconcile current folders and readable reply permissions", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "personal metadata");
  const body = "Preserve this readable draft through missed personal archive and reply-only transitions."; await enterDraft(student.page, body);
  const initialGeneration = (await authoritativeDraftAccess(student.context, environment.web.origin, [current.id])).items[0].readAccessGeneration;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    await value.repository.archiveConversation(value.studentActor, { conversationId: current.id, archived: true }); await value.repository.blockUser(value.tutorActor, environment.members.student.userId);
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await student.page.getByRole("status").filter({ hasText: "You can no longer reply to this conversation." }).waitFor(); await historyList(student.page).waitFor();
    assert.equal(await conversationRow(student.page, current.id).count(), 0); assert(new URL(student.page.url()).searchParams.get("conversation") === current.id);
    await student.page.getByRole("button", { name: "Archived", exact: true }).click(); await conversationRow(student.page, current.id).waitFor();
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    await value.repository.unblockUser(value.tutorActor, environment.members.student.userId); await value.repository.archiveConversation(value.studentActor, { conversationId: current.id, archived: false });
    await environment.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [current.id]);
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await student.page.getByRole("status").filter({ hasText: "You can no longer reply to this conversation." }).waitFor();
    await until(async () => await conversationRow(student.page, current.id).count() === 0, "A restored conversation remained in the Archived folder.");
    await student.page.getByRole("button", { name: "All", exact: true }).click(); await conversationRow(student.page, current.id).waitFor();
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]);
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 }); await authorizedDraft(student.page, body);
    const finalGeneration = (await authoritativeDraftAccess(student.context, environment.web.origin, [current.id])).items[0].readAccessGeneration;
    assert(finalGeneration === initialGeneration, "Readable archive/block/closure transitions changed a complete-access generation.");
    assert.equal((await persisted(environment, current.id)).length, 1); assert.equal(student.statistics.sendRequests, 0); await assertRecoveryBounds(student);
  }, [
    { name: "metadata recovery browser network", run: () => student.context.setOffline(false) },
    { name: "metadata recovery direct block", run: () => value.repository.unblockUser(value.tutorActor, environment.members.student.userId) },
    { name: "metadata recovery conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]) },
    { name: "metadata recovery personal archive", run: () => value.repository.archiveConversation(value.studentActor, { conversationId: current.id, archived: false }) },
  ]);
});

test("L: real journal expiry forces a safe snapshot while preserving messages, generations and an authorised draft", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "expired cursor");
  const draft = "Keep this authorised draft and selected working through a full expired-cursor reconciliation."; const keepDraft = await retainDraftState(student.page, draft); const selectedUrl = student.page.url();
  const previousFull = student.recovery.statistics.fullReconciliations;
  const generationBefore = (await authoritativeDraftAccess(student.context, environment.web.origin, [current.id])).items[0].readAccessGeneration;
  const messagesBefore = (await environment.pool.query<{ count: number }>("SELECT count(*)::int AS count FROM message")).rows[0].count;
  let removed = 0;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const floorBefore = (await environment.pool.query<{ floor: string }>('SELECT "retainedThrough"::text AS floor FROM messaging_sync_state WHERE "userId"=$1', [environment.members.student.userId])).rows[0].floor;
    // Make the pruned prefix extend beyond every position the offline client
    // could have acknowledged, without changing actual message records.
    await value.repository.archiveConversation(value.studentActor, { conversationId: current.id, archived: true });
    await value.repository.archiveConversation(value.studentActor, { conversationId: current.id, archived: false });
    await environment.pool.query('UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval \'8 days\' WHERE "userId"=$1', [environment.members.student.userId]);
    for (let batch = 0; batch < 20; batch++) { const count = (await environment.pool.query<{ removed: number }>("SELECT messaging_cleanup_sync_changes(current_schema(),1000) AS removed")).rows[0].removed; removed += count; if (count === 0) break; assert(batch < 19, "The owned expiry fixture did not finish bounded cleanup."); }
    const floorAfter = (await environment.pool.query<{ floor: string }>('SELECT "retainedThrough"::text AS floor FROM messaging_sync_state WHERE "userId"=$1', [environment.members.student.userId])).rows[0].floor;
    assert(removed > 0 && BigInt(floorAfter) > BigInt(floorBefore), "Actual retention cleanup did not advance the durable expiry floor.");
    assert.equal((await environment.pool.query<{ count: number }>("SELECT count(*)::int AS count FROM message")).rows[0].count, messagesBefore);
    const replies = await trustedReplies(value, current.id, 3, "A reply after recovery metadata expires");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => student.recovery.statistics.fullReconciliations > previousFull, "The expired cursor did not require a fresh authoritative snapshot.");
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" }); await authorizedDraft(student.page, draft); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    assert((await authoritativeDraftAccess(student.context, environment.web.origin, [current.id])).items[0].readAccessGeneration === generationBefore, "Journal cleanup deleted or altered access-generation protection.");
    await orderedHistory(student.page, await persisted(environment, current.id)); await currentBadge(environment, student.page, student.context); assert.equal(student.statistics.sendRequests, 0); await assertRecoveryBounds(student);
    await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, "expired-cursor.json"), `${JSON.stringify({ fictional: true, expiredRecordsRemoved: removed, fullReconciliationObserved: true, actualMessagesPreserved: messagesBefore, accessGenerationPreserved: true, oldDraftPreservedWhenStillAuthorised: true, maximumSyncConcurrency: student.recovery.statistics.maximumActive }, null, 2)}\n`);
  }, [{ name: "expired-cursor browser network", run: () => student.context.setOffline(false) }]);
});

async function recoveryFault(page: Page, mode: "429" | "503" | "hanging" | "interrupted", failureLimit = mode === "503" ? 2 : 1) {
  const pattern = "**/api/messaging/sync?*";
  const starts: number[] = []; const requestCursors: (string | undefined)[] = [];
  let release!: () => void; let held = false; let injected = 0; let actualSuccess = false;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const handler = async (route: Route) => {
    starts.push(performance.now()); requestCursors.push(route.request().headers()[messagingSyncCursorHeader.toLowerCase()]);
    if (injected >= failureLimit) return route.continue();
    injected++;
    if (mode === "429" || mode === "503") return route.fulfill({ status: Number(mode), headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(mode === "429" ? { "Retry-After": "15" } : {}) }, body: JSON.stringify({ error: { code: mode === "429" ? "RATE_LIMITED" : "UNAVAILABLE", message: "Messaging is temporarily unavailable." } }) });
    const actual = await route.fetch({ timeout: 10_000 }); assert.equal(actual.status(), 200); assert(isMessagingSyncResponse(await bounded(actual.json(), "The actual intercepted recovery response did not finish."))); actualSuccess = true;
    if (mode === "interrupted") return route.abort("connectionreset");
    held = true; await gate; await route.fulfill({ response: actual }).catch(() => undefined);
  };
  await page.route(pattern, handler);
  return { starts, requestCursors, injected: () => injected, held: () => held, actualSuccess: () => actualSuccess, release, async dispose() { release(); await bounded(page.unroute(pattern, handler), "The recovery fault route did not release."); } };
}

for (const mode of ["503", "interrupted"] as const) test(`M: ${mode} recovery failure retries the unacknowledged position and preserves authorised working`, { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, `${mode} recovery`);
  const body = "Keep this authorised multiline draft.\nA failed recovery request must neither skip messages nor send it."; const keepDraft = await retainDraftState(student.page, body);
  const fault = await recoveryFault(student.page, mode);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const replies = await trustedReplies(value, current.id, 5, "Committed before an interrupted recovery");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => fault.injected() > 0, "The controlled recovery transport failure was not observed.");
    await historyList(student.page).locator(`li[data-message-id="${replies.at(-1)!.id}"]`).waitFor({ state: "attached" });
    await authorizedDraft(student.page, body); await keepDraft(); await orderedHistory(student.page, await persisted(environment, current.id));
    await until(() => fault.starts.length > fault.injected() && student.recovery.active() === 0, "Failed recovery work did not finish a bounded successful retry.");
    assert(fault.requestCursors.slice(0, fault.injected() + 1).every((cursor) => cursor === fault.requestCursors[0]), "A failed page advanced past its unacknowledged recovery position.");
    assert(fault.starts.length <= 6 && student.recovery.statistics.maximumActive <= 1); assert.equal(student.statistics.sendRequests, 0);
    if (mode === "interrupted") assert(fault.actualSuccess(), "The interrupted response was not obtained from the real recovery endpoint.");
    await currentBadge(environment, student.page, student.context); await assertRecoveryBounds(student);
  }, [
    { name: "failed recovery browser network", run: () => student.context.setOffline(false) },
    { name: "failed recovery transport route", run: () => fault.dispose() },
  ]);
});

for (const mode of ["429", "hanging"] as const) test(`M: ${mode} recovery cannot delay selected access denial or restore an erased draft`, { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, `${mode} independent access`);
  const initialBody = "An authorised fictional recovery enquiry."; const draft = "Permanently erase this selected private draft after actual read-access denial."; await enterDraft(student.page, draft);
  const fault = await recoveryFault(student.page, mode);
  const heldDraft = await observeDraftResponses(student.page, { holdDeniedConversationId: current.id });
  let denialDelayMs = 0;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    const replies = await trustedReplies(value, current.id, 1, "Committed before an independent access denial");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => mode === "hanging" ? fault.held() : fault.injected() === 1, "The controlled recovery failure did not start.");
    await historyList(student.page).getByText(replies[0].body, { exact: true }).waitFor({ state: "attached" }); await authorizedDraft(student.page, draft);
    await until(async () => await value.repository.getConversationUnreadCount(value.studentActor, current.id) === "0", "Initial visible recovery work did not settle before the independent revocation race."); await frames(student.page);
    const denied = student.page.waitForResponse((response) => new URL(response.url()).pathname === `/api/messaging/conversations/${current.id}/summary` && response.status() === 404, { timeout: 5_000 });
    const restrictionAt = performance.now(); await environment.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [current.id]); await denied;
    await absentConversation(student.page, current.id, current.subject, initialBody, draft); denialDelayMs = performance.now() - restrictionAt;
    assert(denialDelayMs < 5_000, "A blocked recovery endpoint delayed independent selected-access cleanup.");
    if (mode === "hanging") {
      await until(() => fault.starts.length >= 2, "The hung recovery request did not time out and retry finitely.");
      fault.release(); await frames(student.page); await absentConversation(student.page, current.id, current.subject, initialBody, draft);
    } else {
      await until(() => fault.starts.length >= 2, "The rate-limited recovery request did not resume after Retry-After.");
      assert(fault.starts[1] - fault.starts[0] >= 15_000, "Recovery retried before its actual Retry-After deadline.");
    }
    heldDraft.release(); await until(() => student.recovery.active() === 0 && student.recovery.parsing() === 0, "Recovery did not finish after the controlled failure.");
    await absentConversation(student.page, current.id, current.subject, initialBody, draft);
    await environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]);
    await conversationRow(student.page, current.id).waitFor(); await choose(student.page, current.id, current.subject); await authorizedDraft(student.page, "");
    assert.equal(student.statistics.sendRequests, 0); assert(fault.starts.length <= 6 && student.recovery.statistics.maximumActive <= 1); await assertRecoveryBounds(student);
    await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `independent-recovery-${mode}.json`), `${JSON.stringify({ fictional: true, mode, selectedDenialDelayMs: Number(denialDelayMs.toFixed(3)), recoveryAttempts: fault.starts.length, earliestRetryMs: fault.starts[1] === undefined ? null : Number((fault.starts[1] - fault.starts[0]).toFixed(3)), maximumSyncConcurrency: student.recovery.statistics.maximumActive, restrictedPrivateStateRestored: false }, null, 2)}\n`);
  }, [
    { name: "independent selected-access browser network", run: () => student.context.setOffline(false) },
    { name: "independent selected-access recovery route", run: () => fault.dispose() },
    { name: "independent selected-access draft route", run: () => heldDraft.dispose() },
    { name: "independent selected-access conversation status", run: () => environment.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [current.id]) },
  ]);
});

test("N: logout and account switching reject a delayed old-account recovery response and cursor", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "old account ownership");
  const body = "Erase this previous-account private draft before a held recovery response returns."; await enterDraft(student.page, body);
  const old = await holdResponses(student.page, "**/api/messaging/sync?*", 200, (request) => request.method() === "GET" && request.headers()[messagingExpectedUserHeader.toLowerCase()] === environment.members.student.userId);
  await withBrowserCleanup(async () => {
    environment.service().connections.disconnectUser(environment.members.student.userId);
    await old.wait(); await environment.signOutThroughUi(student.page);
    await draftAbsent(student.page, [body]); await environment.authenticate(student.page, "unrelated"); await workspace(student.page);
    await until(() => student.recovery.pages.some((page) => page.expectedUser === environment.members.unrelated.userId), "The new authenticated account did not establish its own recovery boundary.");
    const first = student.recovery.pages.find((page) => page.expectedUser === environment.members.unrelated.userId)!;
    assert(first.requestCursor === undefined, "The new account inherited the old account's recovery cursor.");
    old.release(); await old.completed(); await absentConversation(student.page, current.id, current.subject, "An authorised fictional recovery enquiry.", body);
    await draftAbsent(student.page, [body]);
    assert(student.recovery.pages.filter((page) => page.expectedUser === environment.members.unrelated.userId).every((page) => page.response.changes.every((change) => change.conversationId !== current.id)), "Previous-account recovery metadata reached the unrelated account.");
    const denied = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${current.id}`); assert.equal(denied.status(), 404);
    await currentBadge(environment, student.page, student.context); assert.equal(student.statistics.sendRequests, 0);
  }, [
    { name: "old-account recovery route", run: () => old.dispose() },
    { name: "account-switch recovery network", run: () => student.context.setOffline(false) },
    { name: "account-switch expected fixture account", run: () => environment.restoreAccount(student.page, "student") },
  ]);
});

test("O: a bounded multi-page cycle completes its fixed range then reconciles concurrent new commits", { timeout: 180_000 }, async (t) => {
  const loss = { active: false, conversationId: "", suppressed: 0 };
  const value = await participants(t, { filterNotification(event) { if (loss.active && event.type === "message.created" && event.conversationId === loss.conversationId) { loss.suppressed++; return false; } return true; } });
  const { environment, student } = value; const current = await newConversation(value, "fixed upper pagination"); loss.conversationId = current.id;
  const pattern = "**/api/messaging/sync?*"; let release!: () => void; let held = false; let firstPage: MessagingSyncResponse | null = null;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const handler = async (route: Route) => {
    const actual = await route.fetch({ timeout: 10_000 });
    if (actual.status() === 200) {
      const data: unknown = await bounded(actual.json(), "A real paged recovery response did not finish."); assert(isMessagingSyncResponse(data));
      if (!held && data.hasMore) { held = true; firstPage = data; await gate; }
    }
    await route.fulfill({ response: actual }).catch(() => undefined);
  };
  await student.page.route(pattern, handler); const pagesBefore = student.recovery.pages.length;
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); loss.active = true;
    await trustedReplies(value, current.id, 250, "A fixed-bound recovery backlog");
    const beforeConcurrent = (await environment.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM messaging_sync_change WHERE "userId"=$1', [environment.members.student.userId])).rows[0].count;
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => held, "The actual durable backlog did not produce a bounded continuation page.");
    const concurrent = await trustedReplies(value, current.id, 5, "Committed after the recovery upper bound was captured");
    await until(() => loss.suppressed === 255, "The concurrent fixture accidentally delivered a business signal.");
    release();
    await historyList(student.page).locator(`li[data-message-id="${concurrent.at(-1)!.id}"]`).waitFor({ state: "attached", timeout: 60_000 });
    await until(() => {
      const pages = student.recovery.pages.slice(pagesBefore); const first = pages.findIndex((page) => page.response === firstPage || page.response.nextCursor === firstPage?.nextCursor);
      if (first < 0) return false;
      const cycleEnd = pages.findIndex((page, index) => index >= first && !page.response.hasMore);
      return cycleEnd >= first && pages.slice(cycleEnd + 1).some((page) => page.requestCursor === pages[cycleEnd].response.nextCursor && page.response.changes.length > 0);
    }, "Changes committed after the fixed recovery bound were not processed by a following cycle.", 60_000);
    const pages = student.recovery.pages.slice(pagesBefore); const first = pages.findIndex((page) => page.response.nextCursor === firstPage!.nextCursor); const end = pages.findIndex((page, index) => index >= first && !page.response.hasMore);
    assert(first >= 0 && end >= first && end - first + 1 <= Math.ceil(beforeConcurrent / 100) + 1, "Concurrent commits extended the original bounded recovery cycle indefinitely.");
    for (let index = first + 1; index <= end; index++) assert(pages[index].requestCursor === pages[index - 1].response.nextCursor, "Recovery skipped a continuation position.");
    await orderedHistory(student.page, await persisted(environment, current.id)); await assertRecoveryBounds(student); await currentBadge(environment, student.page, student.context);
    await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, "concurrent-recovery.json"), `${JSON.stringify({ fictional: true, initialReplies: 250, concurrentReplies: concurrent.length, firstCyclePages: end - first + 1, followingCycleObserved: true, maximumPageSize: student.recovery.statistics.maximumPageSize, maximumSyncConcurrency: student.recovery.statistics.maximumActive, duplicateMessages: 0, rawCursorRecorded: false }, null, 2)}\n`);
  }, [
    { name: "concurrent recovery response gate", run: () => release() },
    { name: "concurrent recovery route", run: () => student.page.unroute(pattern, handler) },
    { name: "concurrent recovery notification filter", run: () => { loss.active = false; } },
    { name: "concurrent recovery browser network", run: () => student.context.setOffline(false) },
  ]);
});

test("initial boundary capture precedes snapshots and cannot miss an intervening committed message", { timeout: 120_000 }, async (t) => {
  const loss = { id: "", suppressed: 0 };
  const environment = await fixture(t, { screenshotDirectory: screenshots, filterNotification(event) { if (event.type === "message.created" && event.conversationId === loss.id && loss.suppressed === 0) { loss.suppressed++; return false; } return true; } });
  const pattern = "**/api/messaging/sync?*"; let release!: () => void; let held = false;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let student: Awaited<ReturnType<typeof signInObserved>> | undefined; let tutor: Awaited<ReturnType<typeof signInObserved>> | undefined; let preparedPage: Page | undefined;
  const handler = async (route: Route) => {
    const actual = await route.fetch({ timeout: 10_000 });
    if (actual.status() === 200 && !held) { const value: unknown = await bounded(actual.json(), "Initial boundary capture did not finish."); assert(isMessagingSyncResponse(value) && value.requiresFullSync); held = true; await gate; }
    await route.fulfill({ response: actual }).catch(() => undefined);
  };
  await withBrowserCleanup(async () => {
    const recipient = student = await signInObserved(environment, "student", async (page) => { preparedPage = page; await page.route(pattern, handler); });
    const sender = tutor = await signInObserved(environment, "tutor"); await recoveryReady(sender); await connected(environment, { student: 1, tutor: 1 });
    await until(() => held, "The actual initial recovery boundary was not held.");
    await workspace(recipient.page);
    assert.equal(recipient.statistics.listRequests, 0, "An inbox snapshot started before its authoritative recovery boundary.");
    assert.equal(recipient.statistics.historyRequests, 0); assert.equal(recipient.statistics.unreadRequests, 0);
    const before = await count(recipient.context, environment.web.origin); loss.id = environment.conversations.maths;
    const body = "A fictional message commits after the boundary but before initial HTTP snapshots.";
    await environment.send(sender.context, body); await until(() => loss.suppressed === 1, "The intervening message accidentally relied on a delivered live signal.");
    release(); await recoveryReady(recipient);
    await badge(recipient.page, String(BigInt(before) + BigInt(1))); await conversationRow(recipient.page, loss.id).getByText(body, { exact: true }).waitFor();
    await choose(recipient.page, loss.id, "GCSE Mathematics tuition"); await historyList(recipient.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
    await assertRecoveryBounds(recipient); assert.equal(recipient.statistics.sendRequests, 0);
  }, [
    { name: "initial boundary response gate", run: () => release() },
    { name: "initial boundary route", run: () => preparedPage?.unroute(pattern, handler) },
    { name: "initial boundary recipient observers", run: () => student?.recovery.dispose() },
    { name: "initial boundary sender observers", run: () => tutor?.recovery.dispose() },
  ]);
});

test("a participant removed while offline loses private DOM and cannot recover an inaccessible conversation", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "removed membership");
  const body = "Remove this retained fictional draft when current membership is withdrawn."; await enterDraft(student.page, body);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await trustedReplies(value, current.id, 2, "Missed before membership withdrawal");
    await environment.pool.query(`UPDATE conversation_participant SET status='removed',"leftAt"=clock_timestamp()
      WHERE "conversationId"=$1 AND "identityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2)`, [current.id, environment.members.student.userId]);
    const before = student.recovery.pages.length; await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await absentConversation(student.page, current.id, current.subject, "An authorised fictional recovery enquiry.", body);
    await until(() => student.recovery.pages.length > before && student.recovery.active() === 0 && student.recovery.parsing() === 0, "Removed-member recovery did not finish its authoritative check.");
    assert(student.recovery.pages.slice(before).every((page) => page.response.changes.every((change) => change.conversationId !== current.id)), "Removed membership leaked a private recovery identifier.");
    const denied = await student.context.request.get(`${environment.web.origin}/api/messaging/conversations/${current.id}/messages`); assert.equal(denied.status(), 404); assert.equal(student.statistics.sendRequests, 0);
    await currentBadge(environment, student.page, student.context);
  }, [
    { name: "removed-member browser network", run: () => student.context.setOffline(false) },
    { name: "removed-member participation", run: () => environment.pool.query(`UPDATE conversation_participant SET status='active',"leftAt"=NULL WHERE "conversationId"=$1 AND "identityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2)`, [current.id, environment.members.student.userId]) },
  ]);
});

test("exhausted recovery retries stay finite and the accessible retry action resumes unacknowledged work", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value; const current = await newConversation(value, "finite retry recovery");
  const draft = "An authorised draft remains local after finite recovery retries are exhausted."; const keepDraft = await retainDraftState(student.page, draft);
  const fault = await recoveryFault(student.page, "503", 4);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 }); await trustedReplies(value, current.id, 2, "A reply before finite retry exhaustion");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await until(() => fault.injected() === 4 && student.recovery.active() === 0, "The documented initial attempt and three recovery retries did not finish.");
    await authorizedDraft(student.page, draft); await keepDraft();
    const exhaustedAt = performance.now();
    await until(() => performance.now() - exhaustedAt >= 1_000 + 750, "The exhausted recovery observation did not finish.");
    assert.equal(fault.starts.length, 4, "Recovery continued retrying beyond its finite budget without a new trigger.");
    const retry = student.page.getByRole("button", { name: "Retry message update", exact: true }); await retry.waitFor(); assert(await retry.isEnabled()); await retry.click();
    await until(() => fault.starts.length > 4 && student.recovery.active() === 0, "The accessible recovery action did not resume pending work.");
    await historyList(student.page).getByText("A reply before finite retry exhaustion 2: ½ + ½ = 1 🙂", { exact: true }).waitFor({ state: "attached" }); await authorizedDraft(student.page, draft);
    // The explicit retry click owns focus; recovery must preserve the body and
    // original submission rather than automatically sending it.
    assert(await student.page.getByRole("textbox", { name: "Write a reply", exact: true }).inputValue() === draft); assert.equal(student.statistics.sendRequests, 0);
    assert(fault.requestCursors.slice(0, 5).every((cursor) => cursor === fault.requestCursors[0]), "Retry exhaustion advanced beyond a failed recovery position.");
    await orderedHistory(student.page, await persisted(environment, current.id)); await assertRecoveryBounds(student);
  }, [
    { name: "exhausted recovery browser network", run: () => student.context.setOffline(false) },
    { name: "exhausted recovery fault route", run: () => fault.dispose() },
  ]);
});

test("missed changes outside an older330-conversation inbox window preserve anchors and bidirectional reachability", { timeout: 240_000 }, async (t) => {
  const value = await participants(t); const { environment, student } = value;
  const ids: string[] = [];
  for (let index = 1; index <= 330; index++) {
    const created = await value.repository.createConversation(value.studentActor, { tutorUserId: environment.members.tutor.userId, subject: `Recovery inbox ${String(index).padStart(3, "0")}`, initialMessage: `A fictional recovery inbox enquiry ${index}.`, clientMessageId: randomUUID() }); ids.push(created.conversation.id);
  }
  await environment.pool.query(`WITH fixture AS (SELECT id,(ordinal-1)/3 AS bucket FROM unnest($1::uuid[]) WITH ORDINALITY AS input(id,ordinal)), moment AS MATERIALIZED(SELECT clock_timestamp() AS at)
    UPDATE conversation stored SET "lastMessageAt"=moment.at-fixture.bucket*interval '1 second' FROM fixture,moment WHERE stored.id=fixture.id`, [ids]);
  const beforeWorkspace = student.recovery.statistics.requests; await workspace(student.page);
  await until(() => student.recovery.statistics.requests > beforeWorkspace, "The mounted inbox did not register its own authoritative recovery snapshot."); await recoveryReady(student, { afterRequest: beforeWorkspace });
  const search = "Recovery inbox"; const searched = student.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/messaging/conversations" && response.request().headers()["x-messaging-search"] === encodeURIComponent(search));
  await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill(search); assert.equal((await searched).status(), 200);
  await until(async () => { const rows = await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId!)); return rows.length > 0 && rows.every((id) => ids.includes(id)); }, "The bounded recovery inbox did not apply its current server search.");
  await recoveryReady(student);
  const oracle = async () => (await environment.pool.query<{ id: string }>('SELECT id FROM conversation WHERE id=ANY($1::uuid[]) ORDER BY "lastMessageAt" DESC,id DESC', [ids])).rows.map((row) => row.id);
  let expected = await oracle(); let maximumRows = 0;
  const rows = () => student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]");
  const record = async (reached: Set<string>) => {
    const current = await rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId!)); maximumRows = Math.max(maximumRows, current.length);
    assert(current.length <= 300 && new Set(current).size === current.length, "Recovery exceeded or duplicated the bounded inbox window.");
    const positions = current.map((id) => expected.indexOf(id)); assert(positions.every((position, index) => position >= 0 && (index === 0 || position === positions[index - 1] + 1)), "Recovery left a permanent middle hole in the inbox window.");
    for (const id of current) reached.add(id); return current.join(",");
  };
  const walk = async (direction: "older" | "newer", reached: Set<string>) => {
    for (let page = 0; page < 20; page++) {
      const before = await record(reached); const control = student.page.getByRole("button", { name: direction === "older" ? "Load more conversations" : "Load newer conversations", exact: true });
      if (!await control.isVisible()) return;
      await control.click(); await until(async () => (await rows().evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.conversationId!).join(","))) !== before, "A durable-recovery inbox page did not advance.");
    }
    assert.fail("The bounded recovery inbox did not reach a finite directional edge.");
  };
  const outside = expected[0]; const selected = expected[190]; const subject = (await environment.pool.query<{ subject: string }>("SELECT subject FROM conversation WHERE id=$1", [selected])).rows[0].subject;
  await walk("older", new Set()); assert.equal(await conversationRow(student.page, outside).count(), 0); await choose(student.page, selected, subject); await prepareWorkspaceSnapshot(student, "");
  const draft = "Keep this older-window selected conversation and its caret through durable inbox recovery."; const keepDraft = await retainDraftState(student.page, draft); const selectedUrl = student.page.url();
  const scroll = student.page.getByTestId("conversation-scroll"); await scroll.evaluate((node) => { node.scrollTop = Math.max(0, node.scrollTop - 180); }); await frames(student.page);
  const anchor = await scroll.evaluate((node) => { const top = node.getBoundingClientRect().top; const item = [...node.querySelectorAll<HTMLElement>("button[data-conversation-id]")].find((row) => row.getBoundingClientRect().bottom > top + 5); return item ? { id: item.dataset.conversationId!, offset: item.getBoundingClientRect().top - top } : null; }); assert(anchor && anchor.id !== selected);
  await withBrowserCleanup(async () => {
    await student.context.setOffline(true); await connected(environment, { student: 0, tutor: 1 });
    await trustedReplies(value, outside, 1, "A missed reply outside the loaded inbox window"); const replies = await trustedReplies(value, selected, 1, "A missed reply promotes the selected older conversation");
    await student.context.setOffline(false); await connected(environment, { student: 1, tutor: 1 });
    await historyList(student.page).locator(`li[data-message-id="${replies[0].id}"]`).waitFor({ state: "attached" }); await authorizedDraft(student.page, draft); await keepDraft(); assert.equal(student.page.url(), selectedUrl);
    await recoveryReady(student);
    assert.equal(await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).inputValue(), search); assert.equal(await student.page.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"), "true");
    const offset = await scroll.evaluate((node, id) => { const row = [...node.querySelectorAll<HTMLElement>("button[data-conversation-id]")].find((item) => item.dataset.conversationId === id); return row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top : null; }, anchor.id);
    assert(offset !== null && Math.abs(offset - anchor.offset) <= 2, "Durable inbox reconciliation moved the older-window reading anchor.");
    expected = await oracle(); const reached = new Set<string>(); await walk("newer", reached); await walk("older", reached); assert.deepEqual([...reached].sort(), [...ids].sort(), "An off-window missed update left conversations unreachable.");
    await student.page.screenshot({ path: resolve(screenshots, "older-inbox-recovery-1440.png") }); await assertRecoveryBounds(student); assert.equal(student.statistics.sendRequests, 0);
    await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, "inbox-window.json"), `${JSON.stringify({ fictional: true, conversations: ids.length, reached: reached.size, maximumRows, duplicateRows: 0, contiguous: true, anchorDriftPixels: Number(Math.abs(offset - anchor.offset).toFixed(3)) }, null, 2)}\n`);
  }, [{ name: "older-inbox recovery browser network", run: () => student.context.setOffline(false) }]);
});

async function observeNativeRecoveryEvents(page: Page) {
  await page.evaluate(() => {
    const target = window as unknown as { recoveryBrowserEvents?: { counts: { online: number; offline: number; visibility: number; pageshow: number; focus: number }; handlers: [EventTarget, string, EventListener][] } };
    const counts = { online: 0, offline: 0, visibility: 0, pageshow: 0, focus: 0 };
    const handlers: [EventTarget, string, EventListener][] = [
      [window, "online", () => { counts.online++; }],
      [window, "offline", () => { counts.offline++; }],
      [document, "visibilitychange", () => { counts.visibility++; }],
      [window, "pageshow", () => { counts.pageshow++; }],
      [window, "focus", () => { counts.focus++; }],
    ];
    for (const [owner, event, listener] of handlers) owner.addEventListener(event, listener);
    target.recoveryBrowserEvents = { counts, handlers };
  });
  return {
    snapshot: () => page.evaluate(() => {
      const target = window as unknown as { recoveryBrowserEvents?: { counts: { online: number; offline: number; visibility: number; pageshow: number; focus: number } } };
      return { ...target.recoveryBrowserEvents!.counts, onlineNow: navigator.onLine, visibilityNow: document.visibilityState };
    }),
    dispose: () => page.evaluate(() => {
      const target = window as unknown as { recoveryBrowserEvents?: { handlers: [EventTarget, string, EventListener][] } };
      for (const [owner, event, listener] of target.recoveryBrowserEvents?.handlers ?? []) owner.removeEventListener(event, listener);
      delete target.recoveryBrowserEvents;
    }),
  };
}

test("E: a silently lost committed notification recovers without another business signal", { timeout: 180_000 }, async (t) => {
  let suppressed = 0; let suppressConversation: string | null = null;
  const environment = await fixture(t, { screenshotDirectory: screenshots, filterNotification(event) {
    if (suppressed === 0 && event.type === "message.created" && event.conversationId === suppressConversation) { suppressed++; return false; }
    return true;
  } });
  const student = await signInObserved(environment, "student"); const tutor = await signInObserved(environment, "tutor");
  await student.page.bringToFront();
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The silent-loss fixture did not establish both authenticated connections.");
  await until(() => { const state = environment.service().notifications.dispatcher.getDiagnostics(); return state.pending === 0 && state.active === 0 && !state.reconciling && !state.reconciliationNeeded; }, "Initial subscription reconciliation did not settle before silent signal loss.");
  const before = await count(student.context, environment.web.origin); await badge(student.page, before);
  // The old-bundle RED has no sync owner. A current owner must finish its
  // initial full snapshot/follow-up before the one silent change is committed.
  if (student.recovery.statistics.requests > 0) await recoveryReady(student);
  if (tutor.recovery.statistics.requests > 0) await recoveryReady(tutor);
  await until(() => student.statistics.active === 0, "The initial unread request did not settle before the quiet observation window.");
  const actor = await environment.actor(student.context); const identity = getMessagingActorIdentity(actor);
  const ownPreference = await createAccountPrivacyRepository(environment.pool).get(actor);
  assert.deepEqual(ownPreference, { eligible: true, shareOnlinePresence: false, version: "0" });
  let quietSince = performance.now(); let settledRequests = student.recovery.statistics.requests;
  // Observe a quiet interval covering the existing one-second start spacing
  // plus maximum coalescing wait; a late connected-trigger cycle resets it.
  await until(() => {
    if (student.recovery.statistics.requests !== settledRequests || student.recovery.active() !== 0 || student.recovery.parsing() !== 0 || student.statistics.active !== 0) { settledRequests = student.recovery.statistics.requests; quietSince = performance.now(); return false; }
    return performance.now() - quietSince >= 1_000 + 750;
  }, "Initial connection-trigger recovery did not become quiescent before silent notification loss.");
  const probe = student.recovery; const recoveryRequestsBefore = probe.statistics.requests; const native = await observeNativeRecoveryEvents(student.page);
  const owned = [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.student.userId);
  assert.equal(owned.length, 1); const originalSocket = owned[0]; let privateSignals = 0; let validatedOwnPreferenceSignals = 0;
  assert.equal(originalSocket.data.userId, identity.userId); assert.equal(originalSocket.data.sessionId, identity.sessionId);
  const signalCategories: Record<string, unknown>[] = [];
  const emitted = (name: string, ...args: unknown[]) => {
    const own = name === "presence:preference" && args.length === 1 && isPresencePreference(args[0]) ? args[0] : null;
    const expectedOwnPreference = !!own && originalSocket.data.userId === identity.userId && originalSocket.data.sessionId === identity.sessionId && own.eligible === ownPreference.eligible && own.shareOnlinePresence === ownPreference.shareOnlinePresence && own.preferenceVersion === ownPreference.version;
    if (expectedOwnPreference) validatedOwnPreferenceSignals++; else privateSignals++;
    signalCategories.push({ event: ["presence:preference", "presence:snapshot", "presence:changed", "presence:removed", "message:created", "message:unread-count-changed", "conversation:changed", "conversation:read-position-changed", "conversation:typing-changed", "system:auth-revalidate", "system:status"].includes(name) ? name : "unexpected-event", exactOwnPreference: !!own, validatedExpectedOwnPreference: expectedOwnPreference, eligible: own?.eligible ?? null, sharing: own?.shareOnlinePresence ?? null, zeroPreferenceVersion: own?.preferenceVersion === "0", expectedOwnUser: originalSocket.data.userId === identity.userId, expectedOwnSession: originalSocket.data.sessionId === identity.sessionId, elapsedMs: Number((performance.now() - started).toFixed(3)) });
  }; originalSocket.onAnyOutgoing(emitted);
  const navigationBefore = probe.statistics.navigationEvents; const webSocketsBefore = student.statistics.webSockets;
  const started = performance.now(); let converged = false;
  await withBrowserCleanup(async () => {
    suppressConversation = environment.conversations.maths;
    const committed = await environment.send(tutor.context, "One fictional reply whose notification is deliberately lost.");
    await until(() => suppressed === 1, "The actual committed database notification was not suppressed by the isolated fixture.");
    const expected = await count(student.context, environment.web.origin);
    const expectedLabel = `Messages, ${expected} unread message${expected === "1" ? "" : "s"}`;
    assert.equal(BigInt(expected), BigInt(before) + BigInt(1));
    assert.equal((await environment.pool.query<{ present: boolean }>("SELECT EXISTS(SELECT 1 FROM message WHERE id=$1) AS present", [committed.id])).rows[0].present, true);
    await until(async () => {
      converged = await messagesLink(student.page).getAttribute("aria-label") === expectedLabel;
      return converged;
    }, "A silently lost committed change did not recover within the documented healthy integrity interval and bounded processing budget.", healthyIntegrityMaximumMs + healthyProcessingBudgetMs);
    await badge(student.page, expected);
    assert.equal(student.statistics.historyRequests, 0, "Dashboard recovery downloaded an unselected private history.");
    assert.equal(student.page.url(), `${environment.web.origin}/dashboard`);
  }, [
    { name: "silent-loss aggregate evidence", run: async () => {
      const lifecycle = await native.snapshot();
      const state = { fictional: true, productionCapacityClaim: false, suppressedNotifications: suppressed, converged, elapsedMs: Number((performance.now() - started).toFixed(3)), integrityMaximumMs: healthyIntegrityMaximumMs, processingBudgetMs: healthyProcessingBudgetMs, recoveryRequests: probe.statistics.requests - recoveryRequestsBefore, maximumRecoveryRequests: probe.statistics.maximumActive, responseStatuses: probe.statistics.responses, privateSignals, validatedOwnPreferenceSignals, signalCategories, socketUnchanged: environment.service().io.sockets.sockets.get(originalSocket.id) === originalSocket, newWebSockets: student.statistics.webSockets - webSocketsBefore, navigations: probe.statistics.navigationEvents - navigationBefore, lifecycle, manualRefreshes: 0 };
      await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, "silent-loss.json"), `${JSON.stringify(state, null, 2)}\n`); console.log("Sanitized silent-loss recovery evidence:", state);
      assert(state.socketUnchanged && state.newWebSockets === 0 && state.privateSignals === 0 && state.navigations === 0);
      assert(lifecycle.onlineNow && lifecycle.visibilityNow === "visible" && lifecycle.online === 0 && lifecycle.offline === 0 && lifecycle.visibility === 0 && lifecycle.pageshow === 0 && lifecycle.focus === 0);
    } },
    { name: "silent-loss outgoing observer", run: () => originalSocket.offAnyOutgoing(emitted) },
    { name: "silent-loss request observers", run: () => probe.dispose() },
    { name: "silent-loss tutor request observers", run: () => tutor.recovery.dispose() },
    { name: "silent-loss native listeners", run: () => native.dispose() },
  ]);
});
