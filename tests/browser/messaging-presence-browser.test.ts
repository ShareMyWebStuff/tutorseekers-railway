import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { io, type Socket as ClientSocket } from "socket.io-client";
import type { Page } from "playwright-core";
import type { LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { accountPrivacyVersionHeader, isAccountPrivacyV4 } from "../../shared/account-privacy.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { isPresenceActivity, isPresenceChanged, isPresencePreference, isPresenceRemoved, isPresenceSnapshot, isPresenceSubscribe, isPresenceVisibility, presenceLimits, presenceTiming, type PresenceChanged, type PresencePreference, type PresenceRemoved, type PresenceSnapshot, type PresenceStatus, type PresenceSubscribe } from "../../shared/realtime/presence-events.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { authorizedDraft, badge, choose, count, fixture, frames, historyList, orderedHistory, retainDraftState, settleInitialAppliedDelivery, until, visibleAnchor, type MessagingBrowserFixtureOptions } from "./messaging-browser-fixture.js";
import { observeRecoveryRequests, prepareWorkspaceSnapshot, recoveryReady } from "./messaging-recovery-observer.js";

const artifacts = resolve(__dirname, "../../dist/messaging-presence-browser");
const screenshots = resolve(artifacts, "screenshots");
type Environment = Awaited<ReturnType<typeof fixture>>;
type Member = Awaited<ReturnType<Environment["signIn"]>> & { key: LocalMessagingAccountKey; recovery: ReturnType<typeof observeRecoveryRequests> };
type LiveSocket = ReturnType<Environment["service"]>["io"]["sockets"]["sockets"] extends Map<string, infer Value> ? Value : never;
type PresencePacket = PresenceSnapshot | PresenceChanged | PresenceRemoved | PresencePreference;
type Privacy = Readonly<{ eligible: boolean; shareOnlinePresence: boolean; version: string }>;
const composer = (page: Page) => page.getByRole("textbox", { name: "Write a reply", exact: true });
const selected = (page: Page) => page.getByRole("region", { name: "Selected conversation", exact: true });
const presenceNodes = (page: Page, userId: string, status?: PresenceStatus) => page.locator(`[data-presence-participant-id="${userId}"]${status ? `[data-presence-status="${status}"]` : ""}`);
const elapsed = (started: number) => Number((performance.now() - started).toFixed(3));

// The service receives its normal production constants. Only its presence
// scheduler uses this trusted Node clock; authentication/PG/typing stay real.
class PresenceClock {
  value = 0;
  next = 0;
  maximumTimers = 0;
  private advancing = false;
  readonly timers = new Map<number, { at: number; callback(): void }>();
  now = () => this.value;
  setTimeout = (callback: () => void, delay: number) => {
    assert(Number.isFinite(delay) && delay >= 0);
    const handle = ++this.next; this.timers.set(handle, { at: this.value + delay, callback });
    this.maximumTimers = Math.max(this.maximumTimers, this.timers.size); return handle;
  };
  clearTimeout = (handle: ReturnType<typeof setTimeout> | number) => { assert.equal(typeof handle, "number"); if (typeof handle === "number") this.timers.delete(handle); };
  async advance(milliseconds: number, settle: () => Promise<void>) {
    assert(Number.isSafeInteger(milliseconds) && milliseconds >= 0 && !this.advancing);
    this.advancing = true;
    try {
      const target = this.value + milliseconds;
      for (let turn = 0; turn < 10_000; turn++) {
        const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= target).sort((first, second) => first[1].at - second[1].at || first[0] - second[0])[0];
        if (!due) { this.value = target; await settle(); return; }
        this.value = due[1].at; this.timers.delete(due[0]); due[1].callback();
        // Complete actual permission I/O before another virtual deadline can
        // overtake its response. No production timeout is shortened or removed.
        await settle();
      }
      assert.fail("The controlled presence scheduler exceeded its bounded deadline walk.");
    } finally { this.advancing = false; }
  }
}

function privacy(value: unknown): Privacy {
  assert(value && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), ["eligible", "shareOnlinePresence", "version"]);
  assert("eligible" in value && typeof value.eligible === "boolean");
  assert("shareOnlinePresence" in value && typeof value.shareOnlinePresence === "boolean");
  assert("version" in value && typeof value.version === "string" && /^(?:0|[1-9][0-9]{0,18})$/.test(value.version) && BigInt(value.version) <= BigInt("9223372036854775807"));
  return value as Privacy;
}
async function currentPrivacy(environment: Environment, member: Member) {
  const response = await member.context.request.get(`${environment.web.origin}/api/account/privacy`);
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store"));
  return privacy(await response.json());
}
async function patchPrivacy(environment: Environment, member: Member, shareOnlinePresence: boolean, version?: string) {
  const current = version ?? (await currentPrivacy(environment, member)).version;
  return member.context.request.patch(`${environment.web.origin}/api/account/privacy`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { shareOnlinePresence, version: current } });
}
async function accountPrivacy(environment: Environment, member: Member) {
  if (new URL(member.page.url()).pathname !== "/account") await member.page.goto(`${environment.web.origin}/account`, { waitUntil: "domcontentloaded" });
  await member.page.getByRole("heading", { name: "Privacy", exact: true }).waitFor();
  const control = member.page.getByLabel("Show when I’m online", { exact: true });
  await until(async () => await control.count() === 1 && await member.page.getByRole("region", { name: "Privacy", exact: true }).getByRole("status").filter({ hasText: /^(?:Loading|Saving) privacy setting…$/ }).count() === 0, "The real account privacy operation did not finish before its authoritative control was inspected.");
  return control;
}
async function savePrivacy(environment: Environment, member: Member, enabled: boolean) {
  const control = await accountPrivacy(environment, member);
  assert(await control.isEnabled());
  if (await control.isChecked() !== enabled) {
    const response = member.page.waitForResponse((item) => new URL(item.url()).pathname === "/api/account/privacy" && item.request().method() === "PATCH");
    await control.click(); const saved = await response; assert.equal(saved.status(), 200);
    assert.equal(await saved.request().headerValue(accountPrivacyVersionHeader), "4");
    const authoritative: unknown = await saved.json(); assert(isAccountPrivacyV4(authoritative), "The actual privacy interface did not return the exact negotiated six-field contract."); assert.equal(authoritative.sendReadReceipts, false, "Changing presence unexpectedly enabled read sharing in a legacy default-off fixture."); assert.equal(authoritative.shareRoomPresence, false, "Changing private presence unexpectedly enabled room sharing."); assert.equal(authoritative.shareRoomTyping, false, "Changing private presence unexpectedly enabled room typing."); assert.equal(authoritative.shareOnlinePresence, enabled); assert(authoritative.eligible);
    await member.page.getByRole("status").filter({ hasText: "Privacy setting saved." }).waitFor();
  }
  assert.equal(await control.isChecked(), enabled);
  assert.equal((await currentPrivacy(environment, member)).shareOnlinePresence, enabled);
}
async function showing(page: Page, userId: string, status: PresenceStatus) {
  await until(async () => await presenceNodes(page, userId, status).filter({ visible: true }).count() > 0, "The currently authorised participant presence did not reach its expected state.");
}
async function absent(page: Page, userId: string) {
  await until(async () => await presenceNodes(page, userId).count() === 0, "Unavailable or privacy-withdrawn presence remained in the document.");
}

function observePresence(environment: Environment, clock?: Pick<PresenceClock, "now">) {
  const servers = new Set<ReturnType<Environment["service"]>["io"]>();
  const incoming: { socket: LiveSocket; name: string; value: unknown; at: number; presenceAt?: number }[] = [];
  const outgoing: { socket: LiveSocket; name: string; value: PresencePacket; at: number }[] = [];
  const listeners = new Map<LiveSocket, { receive(name: string, ...args: unknown[]): void; send(name: string, ...args: unknown[]): void }>();
  let invalidIncoming = 0; let invalidOutgoing = 0;
  const typing = { starts: 0, stops: 0, active: 0, inactive: 0 };
  const attach = (socket: LiveSocket) => {
    if (listeners.has(socket)) return;
    const receive = (name: string, ...args: unknown[]) => {
      if (name === "conversation:typing-start") typing.starts++;
      if (name === "conversation:typing-stop") typing.stops++;
      if (!name.startsWith("presence:")) return;
      const value = args[0];
      const valid = args.length === 1 && (name === "presence:subscribe" && isPresenceSubscribe(value) || name === "presence:activity" && isPresenceActivity(value) || name === "presence:visibility" && isPresenceVisibility(value));
      if (!valid) invalidIncoming++;
      if (incoming.length < 4_000) incoming.push({ socket, name, value, at: performance.now(), presenceAt: clock?.now() }); else invalidIncoming++;
    };
    const send = (name: string, ...args: unknown[]) => {
      if (name === "conversation:typing-changed" && args[0] && typeof args[0] === "object" && "isTyping" in args[0]) {
        if (args[0].isTyping === true) typing.active++; else if (args[0].isTyping === false) typing.inactive++;
      }
      if (!name.startsWith("presence:")) return;
      const value = args[0];
      if (args.length !== 1 || !(name === "presence:snapshot" && isPresenceSnapshot(value) || name === "presence:changed" && isPresenceChanged(value) || name === "presence:removed" && isPresenceRemoved(value) || name === "presence:preference" && isPresencePreference(value))) { invalidOutgoing++; return; }
      if (outgoing.length < 8_000) outgoing.push({ socket, name, value, at: performance.now() }); else invalidOutgoing++;
    };
    socket.onAny(receive); socket.onAnyOutgoing(send); listeners.set(socket, { receive, send });
  };
  const attachService = () => { const server = environment.service().io; if (servers.has(server)) return; servers.add(server); for (const socket of server.sockets.sockets.values()) attach(socket); server.on("connection", attach); };
  attachService();
  return {
    incoming, outgoing, attachService, typing,
    subscriptions: (userId: string) => incoming.filter((entry) => entry.socket.data.userId === userId && entry.name === "presence:subscribe" && isPresenceSubscribe(entry.value)).map((entry) => entry.value as PresenceSubscribe),
    summary: () => ({ subscriptions: incoming.filter((entry) => entry.name === "presence:subscribe").length, activity: incoming.filter((entry) => entry.name === "presence:activity").length, visibility: incoming.filter((entry) => entry.name === "presence:visibility").length, delivered: outgoing.length, invalidIncoming, invalidOutgoing }),
    assertPrivate(expectedInvalidIncoming = 0) { assert.equal(invalidIncoming, expectedInvalidIncoming); assert.equal(invalidOutgoing, 0); assert(environment.privacy.cookieFree && environment.privacy.minimalEvents); },
    dispose() { for (const server of servers) server.off("connection", attach); for (const [socket, listener] of listeners) { socket.offAny(listener.receive); socket.offAnyOutgoing(listener.send); } },
  };
}

async function observedSignIn(environment: Environment, key: LocalMessagingAccountKey): Promise<Member> {
  let recovery!: ReturnType<typeof observeRecoveryRequests>;
  const member = await environment.signIn(key, async (page) => { recovery = observeRecoveryRequests(page); });
  await recoveryReady({ recovery }); return { ...member, key, recovery };
}
function recoveryEvidence(member: Member) {
  const pages = member.recovery.pages.slice(-16);
  return { ...member.recovery.statistics, responses: { ...member.recovery.statistics.responses }, active: member.recovery.active(), parsing: member.recovery.parsing(), pages: pages.map((page, index) => ({ request: page.requestNumber, hadCursor: !!page.requestCursor, linkedToPrevious: index > 0 && page.requestCursor === pages[index - 1].response.nextCursor, full: page.response.requiresFullSync, more: page.response.hasMore, changes: page.response.changes.length })) };
}
let snapshotPhaseNumber = 0;
async function observeSetupSnapshot(member: Member, expectedDraft: string) {
  // Capture the shared setup handshake without adding a readiness condition.
  const number = ++snapshotPhaseNumber; const started = performance.now(); const events: Record<string, unknown>[] = [];
  const record = (phase: string, extra: Record<string, unknown> = {}) => { events.push({ phase, elapsedMs: elapsed(started), ...extra, recovery: recoveryEvidence(member) }); };
  const endpoint = (url: string) => { const path = new URL(url).pathname; return !path.startsWith("/api/messaging/") ? null : path.endsWith("/summary") ? "summary" : path.endsWith("/messages") ? "history" : path.endsWith("/draft-access") ? "draft-access" : path.endsWith("/unread") ? "unread" : path.endsWith("/sync") ? "sync" : path === "/api/messaging/conversations" ? "list" : "other-messaging"; };
  const request = (value: import("playwright-core").Request) => { const kind = endpoint(value.url()); if (kind) record("request", { endpoint: kind }); };
  const response = (value: import("playwright-core").Response) => { const kind = endpoint(value.url()); if (kind) record("response", { endpoint: kind, status: value.status() }); };
  member.page.on("request", request); member.page.on("response", response);
  return withBrowserCleanup(async () => {
    record("before-setup-handshake");
    const result = await prepareWorkspaceSnapshot(member, expectedDraft);
    record("snapshot-ready", result);
  }, [{ name: "presence setup phase listeners", run: () => { member.page.off("request", request); member.page.off("response", response); } }, { name: "presence setup phase evidence", run: async () => { await mkdir(artifacts, { recursive: true }); const evidence = { fictional: true, number, account: member.key, events }; await writeFile(resolve(artifacts, `setup-snapshot-${number}-${member.key}.json`), `${JSON.stringify(evidence, null, 2)}\n`); console.log("Sanitized setup snapshot evidence:", JSON.stringify(evidence)); } }]);
}
async function participants(t: TestContext, options: MessagingBrowserFixtureOptions = {}) {
  const trace: { phase: string; snapshot?: () => Promise<unknown> } = { phase: "fixture-start" };
  t.after(async () => {
    await mkdir(artifacts, { recursive: true });
    const diagnostic = trace.snapshot ? await trace.snapshot().catch(() => ({ phase: trace.phase, unavailable: true })) : { phase: trace.phase };
    await writeFile(resolve(artifacts, `${t.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 90)}-diagnostic.json`), `${JSON.stringify(diagnostic, null, 2)}\n`);
    console.log("Sanitized presence phase diagnostic:", diagnostic);
  });
  const environment = await fixture(t, { ...options, screenshotDirectory: screenshots });
  const probe = observePresence(environment, options.presenceClock);
  const student = await observedSignIn(environment, "student"); const tutor = await observedSignIn(environment, "tutor");
  const assertPrivate = probe.assertPrivate;
  probe.assertPrivate = (expectedInvalidIncoming = 0) => { assertPrivate(expectedInvalidIncoming); assert.equal(student.statistics.errors, 0); assert.equal(tutor.statistics.errors, 0); };
  t.after(() => cleanupBrowserFixture([
    { name: "presence transport observers", run: () => probe.dispose() },
    { name: "presence student recovery observer", run: () => student.recovery.dispose() },
    { name: "presence tutor recovery observer", run: () => tutor.recovery.dispose() },
  ]));
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The authenticated presence connection set did not become ready.");
  await until(() => [...environment.service().io.sockets.sockets.values()].every((socket) => socket.conn.transport.name === "websocket"), "Presence verification began before real WebSocket upgrades.");
  const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
  trace.snapshot = async () => ({ fictional: true, phase: trace.phase, ...probe.summary(), manager: environment.service().presence.getDiagnostics(), listenerReady: environment.service().notifications.listener.isListening(), pages: await Promise.all([student, tutor].map(async (member) => ({ visible: await member.page.evaluate(() => document.visibilityState).catch(() => "unavailable"), selected: new URL(member.page.url()).searchParams.has("conversation"), presenceNodes: await member.page.locator("[data-presence-participant-id]").count(), pageErrors: member.statistics.errors, recovery: recoveryEvidence(member), messagingRequests: { history: member.statistics.historyRequests, summary: member.statistics.summaryRequests, list: member.statistics.listRequests, drafts: member.statistics.draftRequests, unread: member.statistics.unreadRequests } }))) });
  return { environment, student, tutor, probe, repository, studentActor, tutorActor, trace };
}
type Participants = Awaited<ReturnType<typeof participants>>;
function sharingSourceConfirmed(value: Participants, socket: LiveSocket) {
  const preference = value.probe.outgoing.slice().reverse().find((entry) => entry.socket === socket && isPresencePreference(entry.value))?.value;
  return isPresencePreference(preference) && preference.eligible && preference.shareOnlinePresence;
}
async function direct(value: Participants, subject = "Fictional presence practice") {
  const saved = await value.repository.createConversation(value.studentActor, { tutorUserId: value.environment.members.tutor.userId, subject, initialMessage: "An authorised fictional presence enquiry.", clientMessageId: randomUUID() });
  for (const member of [value.student, value.tutor]) { await choose(member.page, saved.conversation.id, subject); await prepareWorkspaceSnapshot(member, ""); }
  await until(async () => (await value.environment.pool.query<{ settled: boolean }>('SELECT bool_and(participant."lastReadSequence">=(SELECT max(sequence) FROM message WHERE "conversationId"=$1)) AS settled FROM conversation_participant participant WHERE participant."conversationId"=$1', [saved.conversation.id])).rows[0].settled, "The displayed initial presence conversation did not finish its actual read acknowledgements.");
  for (const member of [value.student, value.tutor]) await settleInitialAppliedDelivery(value.environment, member, saved.conversation.id);
  for (const member of [value.student, value.tutor]) await prepareWorkspaceSnapshot(member, "");
  value.trace.phase = "direct-ready"; return { id: saved.conversation.id, subject, body: "An authorised fictional presence enquiry." };
}
async function presenceIdle(environment: Environment) {
  await until(() => { const diagnostics = environment.service().presence.getDiagnostics(); assert(Number.isInteger(diagnostics.activeLookups) && Number.isInteger(diagnostics.pending)); return diagnostics.activeLookups === 0 && diagnostics.pending === 0; }, "The bounded presence permission work did not settle before its next controlled deadline.");
}
async function advance(clock: PresenceClock, environment: Environment, milliseconds: number) { await presenceIdle(environment); await clock.advance(milliseconds, () => presenceIdle(environment)); }
async function rawClient(t: TestContext, environment: Environment, member: Member) {
  const response = await member.context.request.post(`${environment.web.origin}/api/realtime/ticket`, { headers: { Origin: environment.web.origin } }); assert.equal(response.status(), 200);
  const value: unknown = await response.json(); assert(value && typeof value === "object" && "ticket" in value && typeof value.ticket === "string");
  const socket: ClientSocket = io(environment.realtime.origin, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: environment.web.origin }, auth: { ticket: value.ticket } });
  t.after(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
  await new Promise<void>((resolveConnected, reject) => {
    const finish = (error?: Error) => { clearTimeout(timeout); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolveConnected(); };
    const connected = () => finish(); const failed = () => finish(new Error("The actual authenticated presence test client was rejected."));
    const timeout = setTimeout(() => finish(new Error("The actual authenticated presence test client did not connect.")), 5_000);
    socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
  });
  return socket;
}

async function latestSnapshot(value: Participants, member: Member) {
  const userId = value.environment.members[member.key].userId;
  await until(() => {
    const latest = value.probe.subscriptions(userId).at(-1);
    return !!latest && value.probe.outgoing.some((entry) => entry.socket.data.userId === userId && entry.name === "presence:snapshot" && isPresenceSnapshot(entry.value) && entry.value.subscriptionId === latest.subscriptionId);
  }, "The browser did not receive the authoritative snapshot for its current presence subscription.");
}
async function nativeForegroundActivity(value: Participants, member: Member) {
  let foreground: Page | undefined;
  await withBrowserCleanup(async () => {
    const before = value.probe.incoming.length;
    foreground = await member.context.newPage(); await foreground.bringToFront();
    await until(() => member.page.evaluate(() => document.hidden), "The native sender document did not actually become hidden.");
    await until(() => value.probe.incoming.slice(before).some((entry) => entry.socket.data.userId === value.environment.members[member.key].userId && entry.name === "presence:visibility" && isPresenceVisibility(entry.value) && !entry.value.visible), "The native hidden transition did not reach the actual presence handler.");
    await member.page.bringToFront(); await until(() => member.page.evaluate(() => !document.hidden), "The native sender document did not actually become visible.");
    await member.page.keyboard.press("ArrowRight");
  }, [{ name: "native foreground activity page", run: () => foreground?.close() }]);
}
function report(t: TestContext, name: string, values: () => Record<string, unknown>) {
  t.after(async () => { await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${name}.json`), `${JSON.stringify({ fictional: true, productionCapacityClaim: false, ...values() }, null, 2)}\n`); });
}

test("A: eligible accounts default to private presence without a misleading Offline label", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  assert.deepEqual(await currentPrivacy(environment, student), { eligible: true, shareOnlinePresence: false, version: "0" });
  assert.deepEqual(await currentPrivacy(environment, tutor), { eligible: true, shareOnlinePresence: false, version: "0" });
  await latestSnapshot(value, student); await latestSnapshot(value, tutor);
  assert.equal(await student.page.locator("[data-presence-participant-id]").count(), 0);
  assert.equal(await tutor.page.locator("[data-presence-participant-id]").count(), 0);
  const control = await accountPrivacy(environment, tutor); assert(await control.isEnabled()); assert.equal(await control.isChecked(), false);
  await presenceIdle(environment);
  assert(probe.outgoing.every((entry) => !isPresenceSnapshot(entry.value) || entry.value.participants.length === 0 && entry.value.conversations.length === 0), "A fresh default-private decision disclosed public presence.");
  assert(!probe.outgoing.some((entry) => isPresenceChanged(entry.value)), "A default-private account published an activity change.");
  for (const member of [student, tutor]) assert.equal(await member.page.locator("[data-presence-participant-id]").count(), 0);
  probe.assertPrivate(); report(t, "default-privacy", () => ({ disabledByDefault: true, noMisleadingOffline: true, ...probe.summary() }));
});

test("B: an adult enables the saved account preference and only authorised conversation viewers learn Online", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const accessible = selected(student.page).locator(`[data-presence-participant-id="${environment.members.tutor.userId}"]`);
  assert.equal(await accessible.getAttribute("aria-label"), `${environment.members.tutor.name}: Online`);
  await tutor.page.getByRole("region", { name: "Privacy", exact: true }).screenshot({ path: resolve(screenshots, "privacy-enabled.png") });
  assert.equal((await currentPrivacy(environment, student)).shareOnlinePresence, false, "A viewer was required to disclose their own presence.");
  const unrelated = await observedSignIn(environment, "unrelated"); t.after(() => unrelated.recovery.dispose());
  const raw = await rawClient(t, environment, unrelated); const subscriptionId = randomUUID();
  const replies: PresenceSnapshot[] = []; raw.on("presence:snapshot", (payload: unknown) => { if (isPresenceSnapshot(payload) && payload.subscriptionId === subscriptionId) replies.push(payload); });
  raw.emit("presence:subscribe", { version: 1, subscriptionId, conversationIds: [current.id] });
  await until(() => replies.length > 0, "The real unrelated socket did not receive its bounded empty subscription result.");
  assert(replies.every((reply) => reply.participants.length === 0 && reply.conversations.length === 0));
  await presenceIdle(environment);
  const acknowledged: unknown = await raw.timeout(3_000).emitWithAck("system:ping");
  assert(acknowledged && typeof acknowledged === "object" && "success" in acknowledged && acknowledged.success === true && "timestamp" in acknowledged && typeof acknowledged.timestamp === "number");
  // The ordered ACK follows every packet emitted by the completed actual
  // authorisation; an immediate empty checking snapshot cannot satisfy this.
  assert(replies.every((reply) => reply.participants.length === 0 && reply.conversations.length === 0));
  assert(probe.outgoing.filter((entry) => entry.socket.id === raw.id && isPresenceSnapshot(entry.value)).every((entry) => isPresenceSnapshot(entry.value) && entry.value.participants.length === 0 && entry.value.conversations.length === 0));
  const queries = environment.service().presence.getDiagnostics().queries;
  raw.emit("presence:subscribe", { version: 1, subscriptionId: randomUUID(), conversationIds: [current.id], userIds: [environment.members.tutor.userId] });
  await until(() => probe.summary().invalidIncoming === 1, "The real malformed arbitrary-participant subscription did not reach validation.");
  await presenceIdle(environment); assert.equal(environment.service().presence.getDiagnostics().queries, queries);
  probe.assertPrivate(1); report(t, "adult-enable-authorisation", () => ({ saved: true, viewerSharingRequired: false, unrelatedParticipants: 0, malformedLookups: 0, ...probe.summary() }));
});

test("C: opt-out removes connected viewers and persists after a real sign-out and sign-in", { timeout: 100_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; const current = await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const device = await observedSignIn(environment, "student"); t.after(() => device.recovery.dispose());
  await choose(device.page, current.id, current.subject); await prepareWorkspaceSnapshot(device, ""); await showing(device.page, environment.members.tutor.userId, "online");
  const ownerDevice = await observedSignIn(environment, "tutor"); t.after(() => ownerDevice.recovery.dispose());
  const ownerControl = await accountPrivacy(environment, ownerDevice); assert.equal(await ownerControl.isChecked(), true);
  const start = performance.now(); await savePrivacy(environment, tutor, false);
  await absent(student.page, environment.members.tutor.userId); await absent(device.page, environment.members.tutor.userId); const removedMs = elapsed(start);
  await until(async () => !await ownerControl.isChecked(), "The other connected owner device did not apply the confirmed privacy opt-out.");
  await environment.signOutThroughUi(tutor.page); await environment.authenticate(tutor.page, "tutor");
  const control = await accountPrivacy(environment, tutor); assert.equal(await control.isChecked(), false);
  await tutor.page.getByRole("region", { name: "Privacy", exact: true }).screenshot({ path: resolve(screenshots, "privacy-disabled.png") });
  assert.equal((await currentPrivacy(environment, tutor)).shareOnlinePresence, false); await absent(student.page, environment.members.tutor.userId);
  assert.equal(device.statistics.errors + ownerDevice.statistics.errors, 0);
  probe.assertPrivate(); report(t, "preference-opt-out", () => ({ removedMs, propagatedAcrossOwnerDevices: true, persistedAcrossSessions: true, noOfflineSubstitution: true, ...probe.summary() }));
});

test("D: the real inactivity deadline yields Away and genuine native foreground activity restores Online", { timeout: 90_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock, nativeVisibility: true }); const { environment, student, tutor, probe } = value; await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online"); await presenceIdle(environment);
  await advance(clock, environment, presenceTiming.inactivityMs - 1);
  assert.equal(await presenceNodes(student.page, environment.members.tutor.userId, "away").count(), 0, "Presence became Away before its unchanged production threshold.");
  await advance(clock, environment, 1); await showing(student.page, environment.members.tutor.userId, "away");
  await student.page.screenshot({ path: resolve(screenshots, "presence-away-desktop.png") });
  await nativeForegroundActivity(value, tutor); await showing(student.page, environment.members.tutor.userId, "online");
  await student.page.screenshot({ path: resolve(screenshots, "presence-online-desktop.png") });
  assert.equal(environment.service().connections.getUserConnectionCount(environment.members.tutor.userId), 1); probe.assertPrivate();
  report(t, "inactivity-return", () => ({ controlledPresenceClock: true, advancedMs: presenceTiming.inactivityMs, nativeVisibility: true, physicalInput: true, sameConnectionRemained: true, ...probe.summary() }));
});

test("E: independent devices aggregate and the final disconnected source becomes Offline only after grace", { timeout: 100_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock }); const { environment, student, tutor, probe } = value; await direct(value);
  const controlled = observeControlledPhase(value, clock);
  await savePrivacy(environment, tutor, true); const device = await observedSignIn(environment, "tutor"); t.after(() => device.recovery.dispose());
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 2, "Both independent adult devices did not connect.");
  await controlled.capture("independent-device-connected");
  await until(() => {
    const sources = [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.tutor.userId);
    return sources.length === 2 && sources.every((socket) => {
      const visibility = probe.incoming.slice().reverse().find((entry) => entry.socket === socket && entry.name === "presence:visibility")?.value;
      return sharingSourceConfirmed(value, socket) && isPresenceVisibility(visibility) && visibility.visible;
    });
  }, "Both independent devices did not confirm their actual sharing permission and visible-source signals.");
  await controlled.capture("both-independent-visible-sources-confirmed");
  const sessions = new Set([...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.tutor.userId).map((socket) => socket.data.sessionId)); assert.equal(sessions.size, 2);
  await showing(student.page, environment.members.tutor.userId, "online");
  await withBrowserCleanup(async () => {
    await tutor.context.setOffline(true); await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The first device did not actually disconnect.");
    await advance(clock, environment, presenceTiming.disconnectGraceMs); await controlled.capture("first-device-disconnected-after-grace"); await showing(student.page, environment.members.tutor.userId, "online");
    await advance(clock, environment, presenceTiming.inactivityMs); await showing(student.page, environment.members.tutor.userId, "away");
    await device.context.setOffline(true); await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 0, "The last device did not actually disconnect.");
    await advance(clock, environment, presenceTiming.disconnectGraceMs - 1); assert.equal(await presenceNodes(student.page, environment.members.tutor.userId, "offline").count(), 0);
    await advance(clock, environment, 1); await showing(student.page, environment.members.tutor.userId, "offline");
    await student.page.screenshot({ path: resolve(screenshots, "presence-offline-desktop.png") });
  }, [{ name: "first presence device network", run: () => tutor.context.setOffline(false) }, { name: "second presence device network", run: () => device.context.setOffline(false) }]);
  probe.assertPrivate(); report(t, "independent-devices", () => ({ independentSessions: 2, firstDisconnectKeptOnline: true, finalGraceMs: presenceTiming.disconnectGraceMs, controlledPresenceClock: true, ...probe.summary() }));
});

test("F: real hidden tabs preserve an active sibling and all-hidden grace changes only the aggregate state", { timeout: 100_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock, nativeVisibility: true }); const { environment, student, tutor, probe } = value; await direct(value);
  const controlled = observeControlledPhase(value, clock);
  await savePrivacy(environment, tutor, true);
  const sibling = await environment.newPage(tutor.context); await sibling.page.goto(`${environment.web.origin}/dashboard`); await environment.requireAccount(sibling.page, "tutor");
  let foreground: Page | undefined;
  await withBrowserCleanup(async () => {
    await tutor.page.bringToFront(); await until(() => sibling.page.evaluate(() => document.hidden), "The real sibling document did not become hidden.");
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 2, "The two authenticated tabs did not connect.");
    await controlled.capture("same-session-sibling-connected");
    await until(() => {
      const sources = [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.tutor.userId);
      if (sources.length !== 2 || !sources.every((socket) => sharingSourceConfirmed(value, socket))) return false;
      const signals = sources.map((socket) => probe.incoming.slice().reverse().find((entry) => entry.socket === socket && entry.name === "presence:visibility")?.value);
      return signals.filter((signal) => isPresenceVisibility(signal) && signal.visible).length === 1 && signals.filter((signal) => isPresenceVisibility(signal) && !signal.visible).length === 1;
    }, "The actual active/hidden tab signals did not settle before advancing the shared presence deadline.");
    await controlled.capture("same-session-visible-hidden-signals-confirmed");
    await advance(clock, environment, presenceTiming.backgroundGraceMs); await showing(student.page, environment.members.tutor.userId, "online");
    foreground = await tutor.context.newPage(); await foreground.bringToFront();
    await until(async () => await tutor.page.evaluate(() => document.hidden) && await sibling.page.evaluate(() => document.hidden), "Both native tutor documents did not actually become hidden.");
    await until(() => [...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.tutor.userId).every((socket) => { const event = probe.incoming.slice().reverse().find((entry) => entry.socket === socket && entry.name === "presence:visibility"); return !!event && isPresenceVisibility(event.value) && !event.value.visible; }), "The actual hidden visibility signals did not reach both current authenticated sources.");
    await advance(clock, environment, presenceTiming.backgroundGraceMs); await showing(student.page, environment.members.tutor.userId, "away");
    await tutor.page.bringToFront(); await tutor.page.keyboard.press("ArrowRight"); await showing(student.page, environment.members.tutor.userId, "online");
    assert.equal(await tutor.page.evaluate(() => document.visibilityState), "visible"); assert.equal(await sibling.page.evaluate(() => document.visibilityState), "hidden");
    assert.equal(await student.page.evaluate(() => document.visibilityState), "visible");
  }, [{ name: "native presence foreground page", run: () => foreground?.close() }, { name: "native presence sibling page", run: () => sibling.page.close() }]);
  probe.assertPrivate(); report(t, "native-hidden-tabs", () => ({ actualVisibility: true, noPropertyOverrides: true, controlledPresenceClock: true, backgroundGraceMs: presenceTiming.backgroundGraceMs, ...probe.summary() }));
});

test("G: a brief real network interruption does not announce Offline and reconnects with fresh authorisation", { timeout: 90_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock }); const { environment, student, tutor, probe } = value; await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const before = probe.outgoing.length; const previousSources = new Set([...environment.service().io.sockets.sockets.values()].filter((socket) => socket.data.userId === environment.members.tutor.userId)); let tickets = 0;
  const ticket = (request: import("playwright-core").Request) => { if (new URL(request.url()).pathname === "/api/realtime/ticket") tickets++; };
  tutor.page.on("request", ticket);
  await withBrowserCleanup(async () => {
    await tutor.context.setOffline(true); await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 0, "The presence source did not actually go offline.");
    await advance(clock, environment, presenceTiming.disconnectGraceMs - 1); await showing(student.page, environment.members.tutor.userId, "online");
    await tutor.context.setOffline(false); await until(() => environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "The interrupted presence source did not authenticate again.");
    await until(() => {
      const current = [...environment.service().io.sockets.sockets.values()].find((socket) => socket.data.userId === environment.members.tutor.userId);
      if (!current || previousSources.has(current)) return false;
      const own = probe.outgoing.slice().reverse().find((entry) => entry.socket === current && isPresencePreference(entry.value))?.value;
      const visibility = probe.incoming.slice().reverse().find((entry) => entry.socket === current && entry.name === "presence:visibility")?.value;
      return isPresencePreference(own) && own.eligible && own.shareOnlinePresence && isPresenceVisibility(visibility) && visibility.visible;
    }, "The new authenticated socket did not confirm its own sharing permission and current visible state.");
    await showing(student.page, environment.members.tutor.userId, "online"); assert(tickets > 0);
    assert(!probe.outgoing.slice(before).some((entry) => entry.socket.data.userId === environment.members.student.userId && (isPresenceChanged(entry.value) && entry.value.participantId === environment.members.tutor.userId && entry.value.status === "offline" || isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.tutor.userId && item.status === "offline"))));
  }, [{ name: "briefly interrupted presence network", run: () => tutor.context.setOffline(false) }, { name: "brief presence ticket observer", run: () => tutor.page.off("request", ticket) }]);
  probe.assertPrivate(); report(t, "brief-network-grace", () => ({ freshAuthentication: true, noOfflineFlicker: true, controlledPresenceClock: true, ...probe.summary() }));
});

test("H: under-18 and unknown accounts cannot opt in or expose activity while supervised messaging still works", { timeout: 100_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value;
  const minor = await observedSignIn(environment, "minor"); t.after(() => minor.recovery.dispose());
  await savePrivacy(environment, tutor, true);
  await choose(tutor.page, environment.conversations.supervised, "Supervised GCSE mathematics"); await prepareWorkspaceSnapshot(tutor, "");
  await choose(minor.page, environment.conversations.supervised, "Supervised GCSE mathematics"); await prepareWorkspaceSnapshot(minor, "");
  await showing(minor.page, environment.members.tutor.userId, "online");
  const preference = await currentPrivacy(environment, minor); assert.equal(preference.eligible, false); assert.equal(preference.shareOnlinePresence, false);
  const rejected = await patchPrivacy(environment, minor, true); assert.equal(rejected.status(), 403);
  await accountPrivacy(environment, minor); const control = minor.page.getByLabel("Show when I’m online", { exact: true });
  assert(await control.count() === 0 || !await control.isEnabled());
  await minor.page.getByText("Online presence sharing is only available to eligible adult accounts.", { exact: true }).waitFor();
  const raw = await rawClient(t, environment, minor);
  raw.emit("presence:visibility", { version: 1, visible: true }); raw.emit("presence:activity", { version: 1 });
  raw.emit("presence:activity", { version: 1, userId: environment.members.minor.userId });
  await until(() => probe.summary().invalidIncoming === 1, "The real forged minor activity packet did not reach strict validation.");
  await absent(tutor.page, environment.members.minor.userId);
  const body = "An under-18 fictional student can still send an authorised supervised mathematics reply.";
  await environment.send(minor.context, body, environment.conversations.supervised); await historyList(tutor.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
  await withBrowserCleanup(async () => {
    await environment.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [environment.members.student.userId]);
    assert.equal((await currentPrivacy(environment, student)).eligible, false);
    assert.equal((await patchPrivacy(environment, student, true)).status(), 403);
  }, [{ name: "unknown presence age fixture", run: () => environment.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [environment.members.student.userId]) }]);
  assert(!probe.outgoing.some((entry) => isPresenceChanged(entry.value) && entry.value.participantId === environment.members.minor.userId || isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.minor.userId)));
  probe.assertPrivate(1); report(t, "minor-and-unknown-safeguarding", () => ({ minorOptInRejected: true, unknownOptInRejected: true, noMinorActivityDisclosure: true, supervisedReplyPersisted: true, ...probe.summary() }));
});

test("I: supervised adults may share but guardian revocation removes every affected presence and private draft", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, tutor, probe } = value;
  const guardian = await observedSignIn(environment, "guardian"); const minor = await observedSignIn(environment, "minor");
  t.after(() => cleanupBrowserFixture([{ name: "presence guardian recovery", run: () => guardian.recovery.dispose() }, { name: "presence minor recovery", run: () => minor.recovery.dispose() }]));
  await savePrivacy(environment, tutor, true); await savePrivacy(environment, guardian, true);
  for (const member of [tutor, guardian, minor]) { await choose(member.page, environment.conversations.supervised, "Supervised GCSE mathematics"); await prepareWorkspaceSnapshot(member, ""); }
  for (const member of [guardian, minor]) await showing(member.page, environment.members.tutor.userId, "online");
  for (const member of [tutor, minor]) await showing(member.page, environment.members.guardian.userId, "online");
  await absent(tutor.page, environment.members.minor.userId); await absent(guardian.page, environment.members.minor.userId);
  const sizes: { width: number; historyHeight: number | null; sendBottom: number }[] = [];
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await minor.page.setViewportSize({ width, height: width < 768 ? 844 : 1_000 }); const geometry = await capturePresenceLayout(minor.page, `presence-supervised-${width}`);
    assert(geometry.scrollWidth <= width + 1 && geometry.send && geometry.send.left >= -1 && geometry.send.right <= width + 1 && geometry.send.bottom <= geometry.height + 1);
    if (width === 390) assert(geometry.history && geometry.history.height >= 120, "Supervised presence reduced390px history below its existing usable minimum.");
    for (const member of [environment.members.tutor, environment.members.guardian]) {
      const indicator = selected(minor.page).locator(`[data-presence-participant-id="${member.userId}"]`);
      assert.equal(await indicator.getAttribute("aria-label"), `${member.name}: Online`);
      assert.equal(await indicator.evaluate((node) => (node as HTMLElement).tabIndex), -1);
      assert(!["status", "alert"].includes(await indicator.getAttribute("role") ?? ""));
      assert([null, "off"].includes(await indicator.getAttribute("aria-live")));
    }
    sizes.push({ width, historyHeight: geometry.history?.height ?? null, sendBottom: geometry.send.bottom });
  }
  const privateDraft = "Erase this fictional supervised draft when the guardian relationship is revoked.";
  await authorizedDraft(minor.page, ""); await composer(minor.page).fill(privateDraft); await authorizedDraft(minor.page, privateDraft);
  const restore = () => environment.pool.query(`INSERT INTO guardian_student(id,"guardianIdentityId","studentIdentityId",status,"verifiedAt") SELECT $1,g.id,s.id,'verified',clock_timestamp() FROM messaging_identity g,messaging_identity s WHERE g."userId"=$2 AND s."userId"=$3 AND NOT EXISTS(SELECT 1 FROM guardian_student link WHERE link."guardianIdentityId"=g.id AND link."studentIdentityId"=s.id AND link.status='verified' AND link."revokedAt" IS NULL)`, [randomUUID(), environment.members.guardian.userId, environment.members.minor.userId]);
  await withBrowserCleanup(async () => {
    await environment.pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE "guardianIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$2) AND status='verified'`, [environment.members.guardian.userId, environment.members.minor.userId]);
    for (const member of [tutor, guardian, minor]) { await absent(member.page, environment.members.tutor.userId); await absent(member.page, environment.members.guardian.userId); }
    await until(() => Promise.all([guardian, minor].map(async (member) => !new URL(member.page.url()).searchParams.has("conversation"))).then((values) => values.every(Boolean)), "Guardian revocation retained a selected private conversation URL.");
    assert.equal(await minor.page.locator("[data-message-content]").count(), 0);
    assert(await minor.page.locator("textarea").evaluateAll((nodes, forbidden) => nodes.every((node) => (node as HTMLTextAreaElement).value !== forbidden), privateDraft));
  }, [{ name: "presence verified guardian relationship", run: restore }]);
  probe.assertPrivate(); report(t, "supervised-revocation", () => ({ sizes, adultPresenceOnly: true, colourIndependentLabels: true, nonFocusableNonLive: true, revokedPresenceRemoved: true, revokedDraftErased: true, ...probe.summary() }));
});

test("J: direct blocking removes both directions without changing readable history and unblock reauthorises", { timeout: 100_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, repository, studentActor, probe } = value; const current = await direct(value);
  await savePrivacy(environment, tutor, true); await savePrivacy(environment, student, true);
  for (const member of [student, tutor]) { await choose(member.page, current.id, current.subject); await observeSetupSnapshot(member, ""); }
  await showing(student.page, environment.members.tutor.userId, "online"); await showing(tutor.page, environment.members.student.userId, "online");
  const body = "Preserve this readable fictional draft when optional presence is blocked."; await composer(student.page).fill(body); await authorizedDraft(student.page, body);
  const before = environment.service().presence.getDiagnostics().queries;
  await withBrowserCleanup(async () => {
    await repository.blockUser(studentActor, environment.members.tutor.userId);
    await absent(student.page, environment.members.tutor.userId); await absent(tutor.page, environment.members.student.userId);
    await student.page.getByRole("status").filter({ hasText: /(?:no longer reply|replies are not available)/i }).waitFor();
    await until(async () => await historyList(student.page).getByText(current.body, { exact: true }).count() === 1, "A presence block incorrectly removed readable historical content.");
    await repository.unblockUser(studentActor, environment.members.tutor.userId);
    await showing(student.page, environment.members.tutor.userId, "online"); await showing(tutor.page, environment.members.student.userId, "online");
    assert(environment.service().presence.getDiagnostics().queries > before); await authorizedDraft(student.page, body);
    assert.equal(new URL(student.page.url()).searchParams.get("conversation"), current.id);
    assert.equal((await environment.pool.query('SELECT count(*)::int AS total FROM message WHERE "conversationId"=$1', [current.id])).rows[0].total, 1);
  }, [{ name: "presence direct block", run: () => repository.unblockUser(studentActor, environment.members.tutor.userId) }]);
  probe.assertPrivate(); report(t, "direct-block-unblock", () => ({ bothDirectionsRemoved: true, freshUnblockAuthorisation: true, historicalContentRetained: true, noAutomaticSend: true, ...probe.summary() }));
});

test("K: logout and another account cannot inherit a delayed old presence permission result", { timeout: 100_000 }, async (t) => {
  let hold = false; let held = false; let targetUser = ""; let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const value = await participants(t, { configureRealtimeStore(store) {
    const messaging = store.messaging; assert(messaging); const lookup = messaging.presenceState; assert(lookup);
    return { ...store, messaging: { ...messaging, async presenceState(...args) { const result = await lookup(...args); if (hold && args[1] === targetUser && args[0].length > 0) { held = true; await gate; } return result; } } };
  } });
  const { environment, student, tutor, probe } = value; const current = await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  targetUser = environment.members.student.userId; hold = true;
  await withBrowserCleanup(async () => {
    await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill(current.subject);
    await until(() => held, "The actual old-account presence permission response was not held.");
    const outgoingBefore = probe.outgoing.length;
    await environment.signOutThroughUi(student.page); await environment.authenticate(student.page, "restricted"); await environment.requireAccount(student.page, "restricted");
    release(); hold = false; await presenceIdle(environment); await frames(student.page);
    assert.equal(await student.page.locator("[data-presence-participant-id]").count(), 0);
    assert.equal(await student.page.getByText(current.subject, { exact: true }).count(), 0);
    assert(!probe.outgoing.slice(outgoingBefore).some((entry) => entry.socket.data.userId === environment.members.restricted.userId && (isPresenceChanged(entry.value) && entry.value.participantId === environment.members.tutor.userId || isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.tutor.userId))));
    assert.equal(environment.service().connections.getUserConnectionCount(environment.members.student.userId), 0);
  }, [{ name: "old-account presence response gate", run: () => { hold = false; release(); } }]);
  probe.assertPrivate(); report(t, "account-switch-held-presence", () => ({ oldResponseReleased: true, oldPresenceInherited: false, oldScopeConnected: false, ...probe.summary() }));
});

test("L: a real service restart discards old memory and obsolete snapshots cannot replace the fresh subscription", { timeout: 100_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock }); const { environment, student, tutor, probe } = value; await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const oldSnapshot = probe.outgoing.slice().reverse().find((entry) => entry.socket.data.userId === environment.members.student.userId && isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.tutor.userId && item.status === "online"))?.value;
  assert(oldSnapshot && isPresenceSnapshot(oldSnapshot)); const oldManager = environment.service().presence;
  await withBrowserCleanup(async () => {
    await environment.stopRealtime(); await absent(student.page, environment.members.tutor.userId);
    const diagnostics = oldManager.getDiagnostics(); for (const field of ["sources", "accounts", "subscriptions", "participants", "relationships", "graceSessions", "pending", "activeLookups", "expiryEntries"] as const) assert.equal(diagnostics[field], 0); assert.equal(diagnostics.timerActive, false);
    await environment.startRealtime(); probe.attachService();
    await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "Presence did not establish fresh authenticated connections after restart.");
    await showing(student.page, environment.members.tutor.userId, "online"); await latestSnapshot(value, student);
    const latest = probe.subscriptions(environment.members.student.userId).at(-1); assert(latest && latest.subscriptionId !== oldSnapshot.subscriptionId);
    await advance(clock, environment, presenceTiming.inactivityMs); await showing(student.page, environment.members.tutor.userId, "away");
    const receiver = [...environment.service().io.sockets.sockets.values()].find((socket) => socket.data.userId === environment.members.student.userId); assert(receiver);
    receiver.emit("presence:snapshot", oldSnapshot); await frames(student.page);
    assert(await presenceNodes(student.page, environment.members.tutor.userId, "away").count() > 0);
    assert.equal(await presenceNodes(student.page, environment.members.tutor.userId, "online").count(), 0);
  }, [{ name: "restarted presence service", run: () => environment.startRealtime() }]);
  probe.assertPrivate(); report(t, "service-restart", () => ({ oldResourcesZero: true, freshSubscription: true, obsoleteSnapshotIgnored: true, controlledPresenceClock: true, ...probe.summary() }));
});

test("M: a large paginated inbox watches bounded visible rows and prioritises its selected conversation", { timeout: 180_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, repository, studentActor, probe } = value;
  await savePrivacy(environment, tutor, true);
  for (let index = 0; index < 120; index++) await repository.createConversation(studentActor, { tutorUserId: environment.members.tutor.userId, subject: `Presence page ${String(index).padStart(3, "0")}`, initialMessage: "A fictional inbox row used only for bounded visible subscriptions.", clientMessageId: randomUUID() });
  const current = await direct(value, "Pinned selected presence enquiry"); await showing(student.page, environment.members.tutor.userId, "online");
  const body = "Keep this fictional selected draft while its presence subscriptions follow the visible inbox.";
  await composer(student.page).fill(body); await authorizedDraft(student.page, body); const selectedUrl = student.page.url();
  const rows = student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]");
  for (let page = 0; page < 8 && await rows.count() < 120; page++) {
    const before = await rows.count(); const older = student.page.getByRole("button", { name: "Load more conversations", exact: true }); if (!await older.isVisible()) break;
    await older.click(); await until(async () => await rows.count() > before, "The presence inbox page did not advance its actual contiguous window.");
  }
  assert(await rows.count() >= 120 && await rows.count() <= 300);
  const scroll = student.page.getByTestId("conversation-scroll"); const before = probe.subscriptions(environment.members.student.userId).length;
  await scroll.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await until(() => probe.subscriptions(environment.members.student.userId).length > before, "Scrolling did not replace the bounded visible presence scope.");
  await latestSnapshot(value, student); await showing(student.page, environment.members.tutor.userId, "online");
  const currentScope = probe.subscriptions(environment.members.student.userId).at(-1); assert(currentScope && currentScope.conversationIds.includes(current.id));
  assert(currentScope.conversationIds.length < await rows.count());
  const initialId = currentScope.subscriptionId;
  await student.page.getByRole("searchbox", { name: "Search messages", exact: true }).fill("Presence page 01");
  await until(() => probe.subscriptions(environment.members.student.userId).at(-1)?.subscriptionId !== initialId, "Search did not replace its obsolete presence subscription.");
  await latestSnapshot(value, student); await showing(student.page, environment.members.tutor.userId, "online");
  await student.page.getByRole("button", { name: "Unread", exact: true }).click();
  await until(() => { const scope = probe.subscriptions(environment.members.student.userId).at(-1); return !!scope && scope.conversationIds.includes(current.id) && scope.conversationIds.length <= presenceLimits.conversations; }, "The selected conversation lost subscription priority in an empty filtered inbox.");
  await showing(student.page, environment.members.tutor.userId, "online"); await authorizedDraft(student.page, body); assert.equal(student.page.url(), selectedUrl);
  const subscriptions = probe.subscriptions(environment.members.student.userId); assert(subscriptions.every((entry) => entry.conversationIds.length <= presenceLimits.conversations && new Set(entry.conversationIds).size === entry.conversationIds.length));
  for (const entry of probe.outgoing) if (entry.socket.data.userId === environment.members.student.userId && isPresenceSnapshot(entry.value)) assert(entry.value.participants.filter((item) => item.participantId === environment.members.tutor.userId).length <= 1);
  await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await student.page.waitForURL(`${environment.web.origin}/dashboard`);
  await until(() => probe.subscriptions(environment.members.student.userId).at(-1)?.conversationIds.length === 0, "Leaving Messages did not release the conversation presence scope.");
  assert.equal(await student.page.locator("[data-presence-participant-id]").count(), 0);
  await tutor.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await tutor.page.waitForURL(`${environment.web.origin}/dashboard`);
  await until(() => [environment.members.student.userId, environment.members.tutor.userId].every((userId) => probe.subscriptions(userId).at(-1)?.conversationIds.length === 0), "Both real Dashboard transitions did not release their owned presence scopes.");
  await presenceIdle(environment);
  const released = environment.service().presence.getDiagnostics();
  assert.equal(released.subscriptions, 0); assert.equal(released.participants, 0); assert.equal(released.relationships, 0);
  assert.equal(await tutor.page.locator("[data-presence-participant-id]").count(), 0);
  probe.assertPrivate(); report(t, "bounded-inbox-subscriptions", () => ({ inboxRows: 120, maximumWatched: Math.max(...subscriptions.map((entry) => entry.conversationIds.length)), selectedPrioritised: true, duplicateTargets: 0, unsubscribedOnLeave: true, ...probe.summary() }));
});

async function fingerprint(environment: Environment, id: string) {
  const row = (await environment.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM message x WHERE x."conversationId"=$1) AS messages,
    (SELECT to_jsonb(x) FROM conversation x WHERE x.id=$1) AS conversation,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."identityId") FROM conversation_participant x WHERE x."conversationId"=$1) AS participants,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."userId") FROM messaging_sync_state x WHERE x."userId" IN(SELECT i."userId" FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1)) AS versions,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."userId",x.version) FROM messaging_sync_change x WHERE x."userId" IN(SELECT i."userId" FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1)) AS journal,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."userId") FROM account_presence_preference x WHERE x."userId" IN(SELECT i."userId" FROM conversation_participant p JOIN messaging_identity i ON i.id=p."identityId" WHERE p."conversationId"=$1)) AS preferences`, [id])).rows[0];
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}
async function storageFingerprint(page: Page) {
  const stored = await page.evaluate(() => JSON.stringify({ local: Object.entries(localStorage).sort(), session: Object.entries(sessionStorage).sort() }));
  return createHash("sha256").update(stored).digest("hex");
}
test("N: repeated real presence transitions leave messaging and durable recovery untouched and typing remains independent", { timeout: 150_000 }, async (t) => {
  let notifications = 0; const clock = new PresenceClock();
  const value = await participants(t, { presenceClock: clock, nativeVisibility: true, filterNotification() { notifications++; return true; } });
  const { environment, student, tutor, probe } = value; const current = await direct(value);
  const controlled = observeControlledPhase(value, clock);
  value.trace.phase = "before-tutor-privacy-navigation";
  await savePrivacy(environment, tutor, true); value.trace.phase = "before-tutor-selected-navigation"; await choose(tutor.page, current.id, current.subject);
  value.trace.phase = "before-pre-isolation-tutor-snapshot"; await controlled.capture("before-pre-isolation-tutor-snapshot"); await observeSetupSnapshot(tutor, "");
  value.trace.phase = "after-pre-isolation-tutor-snapshot"; await controlled.capture("after-pre-isolation-tutor-snapshot");
  const raw = await rawClient(t, environment, tutor); controlled.raw(raw); raw.emit("presence:visibility", { version: 1, visible: true });
  await showing(student.page, environment.members.tutor.userId, "online"); let foreground: Page | undefined;
  await withBrowserCleanup(async () => {
    foreground = await tutor.context.newPage(); await foreground.bringToFront(); await until(() => tutor.page.evaluate(() => document.hidden), "The native browser source did not become hidden before the isolated presence measurement.");
    await advance(clock, environment, presenceTiming.backgroundGraceMs); await showing(student.page, environment.members.tutor.userId, "online");
    await until(() => { const diagnostics = environment.service().notifications.dispatcher.getDiagnostics(); return diagnostics.pending === 0 && diagnostics.active === 0 && !diagnostics.reconciling && student.recovery.active() === 0 && tutor.recovery.active() === 0; }, "Existing business notifications/recovery did not settle before the presence-only measurement.");
    const before = await fingerprint(environment, current.id); const unread = await count(student.context, environment.web.origin); const notificationsBefore = notifications;
    const recoveryBefore = student.recovery.statistics.requests + tutor.recovery.statistics.requests;
    const storage = [await storageFingerprint(student.page), await storageFingerprint(tutor.page)];
    const http = [student, tutor].map((member) => ({ history: member.statistics.historyRequests, summary: member.statistics.summaryRequests, list: member.statistics.listRequests, drafts: member.statistics.draftRequests, unread: member.statistics.unreadRequests }));
    for (let turn = 0; turn < 3; turn++) {
      const received = probe.incoming.length; raw.emit("presence:visibility", { version: 1, visible: false });
      await until(() => probe.incoming.slice(received).some((entry) => entry.socket.id === raw.id && entry.name === "presence:visibility" && isPresenceVisibility(entry.value) && !entry.value.visible), "The real isolated visibility packet did not arrive.");
      await advance(clock, environment, presenceTiming.backgroundGraceMs); await showing(student.page, environment.members.tutor.userId, "away");
      raw.emit("presence:visibility", { version: 1, visible: true }); await showing(student.page, environment.members.tutor.userId, "online");
    }
    assert.equal(await fingerprint(environment, current.id), before, "Presence changed stored messages, metadata, read/archive/generation state, preferences or durable recovery.");
    assert.equal(notifications, notificationsBefore, "Ordinary presence published PostgreSQL NOTIFY.");
    assert.equal(await count(student.context, environment.web.origin), unread);
    assert.equal(student.recovery.statistics.requests + tutor.recovery.statistics.requests, recoveryBefore, "Presence started durable messaging recovery.");
    assert.deepEqual([await storageFingerprint(student.page), await storageFingerprint(tutor.page)], storage, "Presence persisted personal activity in browser storage.");
    assert.deepEqual([student, tutor].map((member) => ({ history: member.statistics.historyRequests, summary: member.statistics.summaryRequests, list: member.statistics.listRequests, drafts: member.statistics.draftRequests, unread: member.statistics.unreadRequests })), http, "Presence caused messaging HTTP work.");
    await controlled.capture("before-native-foreground"); await tutor.page.bringToFront(); await until(() => tutor.page.evaluate(() => !document.hidden), "The native receiving browser did not return before its separate typing proof."); await controlled.capture("after-native-foreground");
    // Returning a genuinely hidden document starts normal access recovery.
    // The separate one-shot typing proof begins after that authority settles;
    // the presence-only measurement above has already finished unchanged.
    await prepareWorkspaceSnapshot(tutor, ""); for (const member of [student, tutor]) await authorizedDraft(member.page, "");
    for (const member of [student, tutor]) {
      assert(await member.page.evaluate(() => !document.hidden));
      assert.equal(new URL(member.page.url()).searchParams.get("conversation"), current.id);
      assert(await composer(member.page).isEditable());
      assert.equal(await member.page.getByRole("status").filter({ hasText: /Checking (?:conversation|draft) access/ }).count(), 0);
    }
    await controlled.capture("authoritative-before-typing-input");
    await composer(student.page).fill("A separate genuine fictional typing draft remains independent of presence.");
    await controlled.capture("after-genuine-typing-input");
    await tutor.page.getByRole("status", { name: "Typing activity", exact: true }).filter({ hasText: `${environment.members.student.name} is typing` }).waitFor();
    await composer(student.page).fill("");
    probe.assertPrivate(); report(t, "durable-isolation", () => ({ businessFingerprintUnchanged: true, preferenceWrites: 0, journalAndVersionsUnchanged: true, storageUnchanged: true, presenceNotifications: notifications - notificationsBefore, presenceTriggeredHttp: 0, presenceTriggeredSync: 0, unreadUnchanged: true, typingIndependent: true, controlledPresenceClock: true, ...probe.summary() }));
  }, [{ name: "presence isolation foreground page", run: () => foreground?.close() }]);
});

async function presenceGeometry(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('section[aria-label="Selected conversation"]');
    const history = panel?.querySelector<HTMLElement>('[aria-label="Message history"]');
    const form = panel?.querySelector<HTMLFormElement>('form[aria-label="Reply"]');
    const send = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const typing = panel?.querySelector('[aria-label="Typing activity"]');
    const title = panel?.querySelector("h2");
    return { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, history: history ? { top: history.getBoundingClientRect().top, height: history.getBoundingClientRect().height } : null, form: form ? { top: form.getBoundingClientRect().top, bottom: form.getBoundingClientRect().bottom } : null, send: send ? { left: send.getBoundingClientRect().left, right: send.getBoundingClientRect().right, bottom: send.getBoundingClientRect().bottom } : null, typingHeight: typing?.getBoundingClientRect().height ?? 0, titleCodePoints: [...(title?.textContent ?? "")].length };
  });
}
async function capturePresenceLayout(page: Page, label: string) {
  const initial = await presenceGeometry(page); await page.evaluate(() => document.fonts.ready); let stable = initial; let framesStable = 0;
  await until(async () => { await frames(page); const current = await presenceGeometry(page); framesStable = JSON.stringify(current) === JSON.stringify(stable) ? framesStable + 1 : 0; stable = current; return framesStable >= 3; }, "Presence layout did not reach three independently stable frames.");
  await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${label}-geometry.json`), `${JSON.stringify({ fictional: true, initial, stable, framesStable }, null, 2)}\n`);
  await page.screenshot({ path: resolve(screenshots, `${label}.png`) }); return stable;
}
async function rawVisibility(value: Participants, raw: ClientSocket, visible: boolean) {
  const before = value.probe.incoming.length; raw.emit("presence:visibility", { version: 1, visible });
  await until(() => value.probe.incoming.slice(before).some((entry) => entry.socket.id === raw.id && entry.name === "presence:visibility" && isPresenceVisibility(entry.value) && entry.value.visible === visible), "The actual controlled visibility packet did not reach its authenticated source.");
}
function observeControlledPhase(value: Participants, clock: PresenceClock) {
  const phases: unknown[] = []; let raw: ClientSocket | undefined; const sourceLabels = new Map<LiveSocket, string>();
  const snapshot = async (phase: string) => {
    const { environment, student, tutor, probe } = value;
    const targetId = environment.members.tutor.userId;
    const sourceLabel = (socket: LiveSocket) => {
      if (socket.id === raw?.id) return "raw-tutor";
      let label = sourceLabels.get(socket); if (!label) { label = `${socket.data.userId === targetId ? "browser-tutor" : "browser-viewer"}-${sourceLabels.size + 1}`; sourceLabels.set(socket, label); }
      return label;
    };
    const packets = probe.incoming.filter((entry) => entry.name === "presence:visibility" || entry.name === "presence:activity").slice(-40).map((entry) => ({ source: sourceLabel(entry.socket), event: entry.name, visible: isPresenceVisibility(entry.value) ? entry.value.visible : null, presenceAt: entry.presenceAt }));
    const statuses = probe.outgoing.filter((entry) => entry.socket.data.userId === environment.members.student.userId && (entry.name === "presence:snapshot" || entry.name === "presence:changed" || entry.name === "presence:removed")).slice(-20).map((entry) => {
      const latest = probe.incoming.filter((request) => request.socket === entry.socket && request.name === "presence:subscribe" && isPresenceSubscribe(request.value)).at(-1);
      const currentSubscriptionMatch = !!latest && isPresenceSubscribe(latest.value) && "subscriptionId" in entry.value && latest.value.subscriptionId === entry.value.subscriptionId;
      return { event: entry.name, currentSubscriptionMatch, targetStatus: isPresenceSnapshot(entry.value) ? entry.value.participants.find((participant) => participant.participantId === targetId)?.status ?? null : isPresenceChanged(entry.value) && entry.value.participantId === targetId ? entry.value.status : null };
    });
    const preferences = new Map<LiveSocket, string>(); for (const entry of probe.outgoing) if (entry.socket.connected && entry.socket.data.userId === targetId && isPresencePreference(entry.value)) preferences.set(entry.socket, entry.value.preferenceVersion);
    const pages = await Promise.all([student, tutor].map(async (member) => ({ account: member.key, recovery: recoveryEvidence(member), ...await member.page.evaluate(() => {
      const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a reply"]') ?? [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].find((node) => node.id && document.querySelector(`label[for="${node.id}"]`)?.textContent === "Write a reply");
      const statuses = [...document.querySelectorAll('[role="status"]')];
      return { visible: document.visibilityState, selected: new URL(location.href).searchParams.has("conversation"), composer: field ? { editable: !field.readOnly && !field.disabled, nonempty: field.value.length > 0, focused: field === document.activeElement } : null, checkingConversation: statuses.some((node) => node.textContent?.includes("Checking conversation access")), checkingDraft: statuses.some((node) => node.textContent?.includes("Checking draft access")), typingPresent: !!document.querySelector('[aria-label="Typing activity"]')?.textContent?.trim() };
    }) })));
    const indicators = await presenceNodes(student.page, targetId).evaluateAll((nodes) => nodes.map((node) => ({ status: node.getAttribute("data-presence-status"), visible: !!node.getClientRects().length && getComputedStyle(node).visibility !== "hidden", selected: !!node.closest('section[aria-label="Selected conversation"]') })));
    const sources = [...environment.service().io.sockets.sockets.values()].map((socket) => {
      const preference = probe.outgoing.slice().reverse().find((entry) => entry.socket === socket && isPresencePreference(entry.value))?.value;
      const visibility = probe.incoming.slice().reverse().find((entry) => entry.socket === socket && entry.name === "presence:visibility");
      const activity = probe.incoming.slice().reverse().find((entry) => entry.socket === socket && entry.name === "presence:activity");
      return { source: sourceLabel(socket), connected: socket.connected, transport: socket.conn.transport.name, ownPreferenceSeen: isPresencePreference(preference), eligible: isPresencePreference(preference) ? preference.eligible : null, sharing: isPresencePreference(preference) ? preference.shareOnlinePresence : null, visible: isPresenceVisibility(visibility?.value) ? visibility.value.visible : null, visibilityAt: visibility?.presenceAt ?? null, activityAt: activity?.presenceAt ?? null };
    });
    return { phase, presenceAt: clock.now(), rawRegistered: !!raw?.id && environment.service().io.sockets.sockets.has(raw.id), packets, statuses, sources, currentPreferenceVersionsMatch: new Set(preferences.values()).size <= 1, typing: { ...probe.typing }, typingManager: environment.service().typing.getDiagnostics(), pages, indicators };
  };
  const initial = value.trace.snapshot;
  value.trace.snapshot = async () => ({ base: await initial?.(), phases, finalControlledPhase: await snapshot("after-test") });
  return { raw(socket: ClientSocket) { raw = socket; }, async capture(phase: string) { const current = await snapshot(phase); phases.push(current); console.log("Sanitized controlled presence phase:", { phase, presenceAt: current.presenceAt, lastPacket: current.packets.at(-1), lastStatus: current.statuses.at(-1), sources: current.sources, typing: current.typing, pages: current.pages, indicators: current.indicators }); } };
}
test("O: six widths and long names preserve accessible presence, typing, history, draft focus and keyboard access", { timeout: 180_000 }, async (t) => {
  const clock = new PresenceClock(); const value = await participants(t, { presenceClock: clock }); const { environment, student, tutor, probe } = value;
  const controlled = observeControlledPhase(value, clock);
  const name = "Rowan Alexandra Beatrice Chen-Wellington"; await environment.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', [name, environment.members.tutor.userId]);
  const current = await direct(value, "W".repeat(150)); await savePrivacy(environment, tutor, true);
  const raw = await rawClient(t, environment, tutor); controlled.raw(raw); await controlled.capture("before-inactivity-advance"); await advance(clock, environment, presenceTiming.inactivityMs); await controlled.capture("after-inactivity-advance");
  raw.emit("presence:visibility", { version: 1, visible: true }); await showing(student.page, environment.members.tutor.userId, "online"); await controlled.capture("after-raw-online");
  const draft = Array.from("Preserve fictional mathematics working 🙂 ½ + ½ = 1. ".repeat(230)).slice(0, 10_000).join("");
  const keep = await retainDraftState(student.page, draft); const url = student.page.url(); const sizes: Record<string, unknown>[] = [];
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await student.page.setViewportSize({ width, height: width < 768 ? 844 : 1_000 }); await frames(student.page); const before = await presenceGeometry(student.page); const anchor = await visibleAnchor(student.page);
    await controlled.capture("before-raw-hidden"); await rawVisibility(value, raw, false); await controlled.capture("after-raw-hidden"); await advance(clock, environment, presenceTiming.backgroundGraceMs); await controlled.capture("after-background-grace"); await showing(student.page, environment.members.tutor.userId, "away");
    const away = await presenceGeometry(student.page);
    assert(away.history && before.history && Math.abs(away.history.top - before.history.top) <= 1 && Math.abs(away.history.height - before.history.height) <= 1, "Away presence shifted usable message history.");
    assert(away.form && before.form && Math.abs(away.form.top - before.form.top) <= 1, "Away presence shifted the reply composer.");
    raw.emit("presence:visibility", { version: 1, visible: true }); await showing(student.page, environment.members.tutor.userId, "online");
    raw.emit("conversation:typing-start", { version: 1, conversationId: current.id });
    await student.page.getByRole("status", { name: "Typing activity", exact: true }).filter({ hasText: `${name} is typing` }).waitFor();
    const geometry = await capturePresenceLayout(student.page, `presence-direct-${width}`); await keep();
    const node = selected(student.page).locator(`[data-presence-participant-id="${environment.members.tutor.userId}"]`);
    assert.equal(await node.getAttribute("aria-label"), `${name}: Online`); assert.equal(await node.evaluate((element) => (element as HTMLElement).tabIndex), -1);
    assert(!["status", "alert"].includes(await node.getAttribute("role") ?? "")); assert([null, "off"].includes(await node.getAttribute("aria-live")));
    assert.equal(geometry.titleCodePoints, 150); assert(geometry.scrollWidth <= width + 1); assert(geometry.send && geometry.send.left >= -1 && geometry.send.right <= width + 1 && geometry.send.bottom <= geometry.height + 1);
    assert(geometry.history && before.history && Math.abs(geometry.history.top - before.history.top) <= 1 && Math.abs(geometry.history.height - before.history.height) <= 1, "A presence transition shifted usable message history.");
    assert(geometry.form && before.form && Math.abs(geometry.form.top - before.form.top) <= 1, "Presence shifted the reply composer.");
    assert.equal(geometry.typingHeight, 24); if (width === 390) assert(geometry.history.height >= 120, "Presence reduced390px history below its existing usable minimum.");
    const afterAnchor = anchor ? await visibleAnchor(student.page, anchor.id) : null; const drift = anchor && afterAnchor ? Math.abs(anchor.offset - afterAnchor.offset) : 0; assert(drift <= 2);
    assert.equal(student.page.url(), url); sizes.push({ width, historyHeight: geometry.history.height, sendBottom: geometry.send.bottom, anchorDrift: drift });
    raw.emit("conversation:typing-stop", { version: 1, conversationId: current.id });
  }
  await student.page.emulateMedia({ reducedMotion: "reduce" });
  assert(await presenceNodes(student.page, environment.members.tutor.userId).evaluateAll((nodes) => nodes.every((node) => getComputedStyle(node).animationName === "none")));
  probe.assertPrivate(); report(t, "responsive-accessibility", () => ({ sizes, colourIndependentLabels: true, nonFocusableNonLive: true, fullLongName: true, draftCodePoints: Array.from(draft).length, focusCaretAndUrlPreserved: true, ...probe.summary() }));
});

function suppressStatusPackets(socket: LiveSocket) {
  const original = socket.emit; let dropped = 0;
  socket.emit = function (name: string, ...args: unknown[]) {
    if (["presence:snapshot", "presence:changed", "presence:removed"].includes(name)) {
      assert(args.length === 1 && (isPresenceSnapshot(args[0]) || isPresenceChanged(args[0]) || isPresenceRemoved(args[0])));
      dropped++; return socket;
    }
    return Reflect.apply(original, socket, [name, ...args]);
  } as LiveSocket["emit"];
  return { count: () => dropped, dispose() { socket.emit = original; } };
}

test("P: real client freshness expires lost renewals while genuine ordinary activity stays coalesced", { timeout: 180_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor, probe } = value; await direct(value);
  await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const receiver = [...environment.service().io.sockets.sockets.values()].find((socket) => socket.data.userId === environment.members.student.userId); assert(receiver);
  const last = probe.outgoing.slice().reverse().find((entry) => entry.socket === receiver && (isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.tutor.userId && item.status === "online") || isPresenceChanged(entry.value) && entry.value.participantId === environment.members.tutor.userId && entry.value.status === "online")); assert(last);
  assert(performance.now() - last.at < 1_000, "The freshness measurement did not start beside a confirmed current packet.");
  const suppression = suppressStatusPackets(receiver); const started = performance.now(); let activityTested = false; let burstEvents = 0; let burstQueries = 0;
  const connected = () => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1;
  await withBrowserCleanup(async () => {
    await until(async () => {
      assert(connected(), "Presence freshness cleared only because an authenticated socket disconnected.");
      assert(await presenceNodes(student.page, environment.members.tutor.userId, "online").count() > 0, "An unchanged presence lease disappeared substantially before its configured freshness deadline.");
      if (!activityTested && performance.now() - started >= presenceTiming.permissionLeaseMs) {
        await presenceIdle(environment);
        const before = probe.incoming.filter((entry) => entry.socket.data.userId === environment.members.tutor.userId && entry.name === "presence:activity").length;
        const queries = environment.service().presence.getDiagnostics().queries;
        for (let index = 0; index < 100; index++) await tutor.page.mouse.move(30 + index % 15, 35 + index % 11);
        for (let index = 0; index < 12; index++) await tutor.page.keyboard.press("Tab");
        await until(() => probe.incoming.filter((entry) => entry.socket.data.userId === environment.members.tutor.userId && entry.name === "presence:activity").length > before, "Real renewed ordinary browser activity did not publish after its unchanged reporting interval.");
        burstEvents = probe.incoming.filter((entry) => entry.socket.data.userId === environment.members.tutor.userId && entry.name === "presence:activity").length - before;
        burstQueries = environment.service().presence.getDiagnostics().queries - queries;
        assert.equal(burstEvents, 1, "A genuine pointer/keyboard burst was emitted per interaction."); assert.equal(burstQueries, 0, "Ordinary presence activity caused a PostgreSQL authorisation query per interaction."); activityTested = true;
      }
      return performance.now() - started >= presenceTiming.freshnessMs - 3_000;
    }, "The real presence freshness observation did not reach its production deadline.", presenceTiming.freshnessMs + 3_000);
    await until(async () => { assert(connected()); return await presenceNodes(student.page, environment.members.tutor.userId).count() === 0; }, "A lost presence renewal survived its configured client freshness lease.", 6_000);
    const expiredMs = elapsed(started); assert(expiredMs >= presenceTiming.freshnessMs - 3_000 && expiredMs <= presenceTiming.freshnessMs + 3_000);
    assert(suppression.count() > 0); assert(activityTested); probe.assertPrivate();
    report(t, "client-freshness-and-activity", () => ({ actualElapsedMs: expiredMs, productionFreshnessMs: presenceTiming.freshnessMs, renewalPacketsSuppressed: suppression.count(), socketsContinuouslyConnected: true, physicalInteractions: 112, activityEvents: burstEvents, activityQueries: burstQueries, noFakeBrowserClock: true, ...probe.summary() }));
  }, [{ name: "suppressed presence renewal transport", run: () => suppression.dispose() }]);
});

test("Q: a missed privacy invalidation is repaired by the existing bounded server permission lease", { timeout: 100_000 }, async (t) => {
  let drop = false; let suppressed = 0; const clock = new PresenceClock();
  const value = await participants(t, { presenceClock: clock, filterNotification(event) { if (drop && event.type === "presence.preference_changed") { suppressed++; return false; } return true; } });
  const { environment, student, tutor, probe } = value; await direct(value); await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  drop = true;
  await withBrowserCleanup(async () => {
    const changed = await patchPrivacy(environment, tutor, false); assert.equal(changed.status(), 200); assert.equal(privacy(await changed.json()).shareOnlinePresence, false);
    await until(() => suppressed > 0, "The committed privacy preference notification was not actually suppressed by the trusted fixture.");
    await advance(clock, environment, presenceTiming.permissionLeaseMs + 1); await absent(student.page, environment.members.tutor.userId);
    assert.equal((await currentPrivacy(environment, tutor)).shareOnlinePresence, false); probe.assertPrivate();
    report(t, "missed-preference-invalidation", () => ({ actualNotificationSuppressed: true, suppressed, controlledPresenceClock: true, maximumLeaseMs: presenceTiming.permissionLeaseMs, noOfflineSubstitution: true, ...probe.summary() }));
  }, [{ name: "presence notification filter", run: () => { drop = false; } }]);
});

test("R: failed optional presence authorisation clears status without blocking messages, reads or drafts", { timeout: 100_000 }, async (t) => {
  let fail = false; let targetUser = "";
  const value = await participants(t, { configureRealtimeStore(store) {
    const messaging = store.messaging; assert(messaging); const lookup = messaging.presenceState; assert(lookup);
    return { ...store, messaging: { ...messaging, async presenceState(...args) { if (fail && args[1] === targetUser) throw new Error("Controlled optional presence metadata failure."); return lookup(...args); } } };
  } });
  const { environment, student, tutor, probe } = value; const current = await direct(value); await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const draft = "Keep this unrelated fictional working through an optional presence outage."; await composer(student.page).fill(draft); await authorizedDraft(student.page, draft);
  const url = student.page.url(); targetUser = environment.members.student.userId; fail = true;
  await withBrowserCleanup(async () => {
    environment.service().presence.invalidateConversation(current.id); await absent(student.page, environment.members.tutor.userId);
    const body = "A real mathematics reply arrives while optional presence is unavailable."; await environment.send(tutor.context, body, current.id);
    await historyList(student.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
    await orderedHistory(student.page, (await environment.pool.query<{ id: string; sequence: string }>('SELECT id,sequence::text AS sequence FROM message WHERE "conversationId"=$1 ORDER BY sequence::bigint', [current.id])).rows);
    await authorizedDraft(student.page, draft); assert.equal(student.page.url(), url); assert.equal(student.statistics.sendRequests, 0);
    await until(async () => (await environment.pool.query<{ settled: boolean }>('SELECT participant."lastReadSequence">=(SELECT max(sequence) FROM message WHERE "conversationId"=$1) AS settled FROM conversation_participant participant JOIN messaging_identity identity ON identity.id=participant."identityId" WHERE participant."conversationId"=$1 AND identity."userId"=$2', [current.id, environment.members.student.userId])).rows[0].settled, "A failed optional presence operation blocked the actual visible read acknowledgement.");
    await badge(student.page, await count(student.context, environment.web.origin));
    fail = false; environment.service().presence.invalidateConversation(current.id); await showing(student.page, environment.members.tutor.userId, "online");
    await authorizedDraft(student.page, draft); assert.equal(student.statistics.sendRequests, 0); probe.assertPrivate();
    report(t, "optional-presence-failure", () => ({ failedClosed: true, replyPersisted: true, historyOrdered: true, readAndUnreadContinued: true, draftPreserved: true, noAutomaticSend: true, ...probe.summary() }));
  }, [{ name: "optional presence fault", run: () => { fail = false; } }]);
});

test("S: a delayed authorised lookup and an obsolete positive snapshot cannot undo confirmed opt-out", { timeout: 100_000 }, async (t) => {
  let hold = false; let held = false; let targetUser = ""; let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const value = await participants(t, { configureRealtimeStore(store) {
    const messaging = store.messaging; assert(messaging); const lookup = messaging.presenceState; assert(lookup);
    return { ...store, messaging: { ...messaging, async presenceState(...args) { const state = await lookup(...args); if (hold && args[1] === targetUser && args[0].length > 0) { held = true; await gate; } return state; } } };
  } });
  const { environment, student, tutor, probe } = value; const current = await direct(value); await savePrivacy(environment, tutor, true); await showing(student.page, environment.members.tutor.userId, "online");
  const old = probe.outgoing.slice().reverse().find((entry) => entry.socket.data.userId === environment.members.student.userId && isPresenceSnapshot(entry.value) && entry.value.participants.some((item) => item.participantId === environment.members.tutor.userId && item.status === "online"))?.value; assert(old && isPresenceSnapshot(old));
  targetUser = environment.members.student.userId; hold = true;
  await withBrowserCleanup(async () => {
    environment.service().presence.invalidateConversation(current.id); await until(() => held, "The actual previously authorised presence lookup was not held.");
    await savePrivacy(environment, tutor, false); await absent(student.page, environment.members.tutor.userId);
    hold = false; release(); await presenceIdle(environment); await frames(student.page);
    assert.equal(await presenceNodes(student.page, environment.members.tutor.userId).count(), 0, "A delayed successful presence permission lookup restored opt-out information.");
    const receiver = [...environment.service().io.sockets.sockets.values()].find((socket) => socket.data.userId === environment.members.student.userId); assert(receiver);
    receiver.emit("presence:snapshot", old); await frames(student.page);
    assert.equal(await presenceNodes(student.page, environment.members.tutor.userId).count(), 0, "An obsolete positive snapshot restored withdrawn presence.");
    assert.equal((await currentPrivacy(environment, tutor)).shareOnlinePresence, false); probe.assertPrivate();
    report(t, "late-opt-out-response", () => ({ actualPermissionHeld: true, confirmedOptOut: true, oldLookupIgnored: true, oldSnapshotIgnored: true, ...probe.summary() }));
  }, [{ name: "opt-out stale lookup gate", run: () => { hold = false; release(); } }]);
});

