import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { APIResponse, Browser, Page, Request as BrowserRequest, Route } from "playwright-core";
import type { LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { isMessagingReceiptsResponse, isMessagingDeliveryResponse, isMessagingReceiptWitness, type MessagingReceiptWitness as Witness } from "../../shared/messaging-receipts.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser-test-cleanup.js";
import { absentConversation, authorizedDraft, badge, bottom, bounded, choose, conversationRow, count, displayHistory, draftAbsent, fixture, frames, historyList, historyRegion, orderedHistory, retainDraftState, until, visibleAnchor, workspace, type MessagingBrowserFixtureOptions } from "./messaging-browser-fixture.js";
import { observeRecoveryRequests, prepareWorkspaceSnapshot, recoveryReady } from "./messaging-recovery-observer.js";

const artifacts = resolve(__dirname, "../../dist/messaging-receipts-browser");
const screenshots = resolve(artifacts, "screenshots");
const receiptHeader = "X-Messaging-Receipts";
const privacyHeader = "X-Account-Privacy-Version";
type Environment = Awaited<ReturnType<typeof fixture>>;
type Member = Awaited<ReturnType<Environment["signIn"]>> & { key: LocalMessagingAccountKey; recovery: ReturnType<typeof observeRecoveryRequests> };
type Participants = Awaited<ReturnType<typeof participants>>;
type Conversation = Readonly<{ id: string; subject: string }>;
type Message = Readonly<{ id: string; sequence: string }>;
type Status = "Sent" | "Delivered" | "Read";
type Privacy = Readonly<{ eligible: boolean; shareOnlinePresence: boolean; sendReadReceipts: boolean; version: string }>;
const editor = (page: Page) => page.getByRole("textbox", { name: "Write a reply", exact: true });
const bubble = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);
const integer = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= BigInt("9223372036854775807");

function parsePrivacy(value: unknown): Privacy {
  assert(value && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), ["eligible", "sendReadReceipts", "shareOnlinePresence", "version"]);
  assert("eligible" in value && typeof value.eligible === "boolean" && "shareOnlinePresence" in value && typeof value.shareOnlinePresence === "boolean" && "sendReadReceipts" in value && typeof value.sendReadReceipts === "boolean" && "version" in value && integer(value.version));
  return value as Privacy;
}
async function privacy(environment: Environment, member: Member) {
  const response = await member.context.request.get(`${environment.web.origin}/api/account/privacy`, { headers: { [privacyHeader]: "2" } });
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store"));
  return parsePrivacy(await response.json());
}
async function patchPrivacy(environment: Environment, member: Member, changes: Partial<Pick<Privacy, "shareOnlinePresence" | "sendReadReceipts">>) {
  const current = await privacy(environment, member);
  const response = await member.context.request.patch(`${environment.web.origin}/api/account/privacy`, { headers: { Origin: environment.web.origin, "Sec-Fetch-Site": "same-origin", [privacyHeader]: "2" }, data: { ...changes, version: current.version } });
  return response;
}
async function setReadSharing(environment: Environment, member: Member, enabled: boolean) {
  const response = await patchPrivacy(environment, member, { sendReadReceipts: enabled }); assert.equal(response.status(), 200);
  const saved = parsePrivacy(await response.json()); assert.equal(saved.sendReadReceipts, enabled); return saved;
}
async function saveReadSharingThroughUi(environment: Environment, member: Member, enabled: boolean) {
  await member.page.goto(`${environment.web.origin}/account`, { waitUntil: "domcontentloaded" });
  await member.page.getByRole("heading", { name: "Privacy", exact: true }).waitFor();
  const control = member.page.getByLabel("Send read receipts", { exact: true });
  await until(async () => await control.count() === 1 && await control.isEnabled(), "The actual eligible read-sharing control did not become ready.");
  if (await control.isChecked() !== enabled) {
    const result = member.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/account/privacy" && response.request().method() === "PATCH");
    await control.click(); const response = await result; assert.equal(response.status(), 200); assert.equal(parsePrivacy(await response.json()).sendReadReceipts, enabled);
    await member.page.getByRole("status").filter({ hasText: "Privacy setting saved." }).waitFor();
  }
  assert.equal(await control.isChecked(), enabled); assert.equal((await privacy(environment, member)).sendReadReceipts, enabled);
}
async function status(page: Page, message: Message, expected: Status) {
  await until(async () => await bubble(page, message.id).getByText(expected, { exact: true }).filter({ visible: true }).count() === 1, "The outgoing message did not reach its current authoritative receipt status.");
  assert.equal(await bubble(page, message.id).getByText(expected, { exact: true }).count(), 1);
  assert.equal(await bubble(page, message.id).getByRole("img", { name: expected, exact: true }).count(), 1, "The colour-independent visible status lacks its concise accessible description.");
  assert.equal(await bubble(page, message.id).locator('[aria-live="polite"],[aria-live="assertive"],[role="status"]').count(), 0, "A per-message receipt became a noisy live region.");
}
async function noRead(page: Page, message: Message) { assert.equal(await bubble(page, message.id).getByText("Read", { exact: true }).count(), 0); }
async function stored(environment: Environment, id: string) {
  return (await environment.pool.query<{ id: string; sequence: string }>('SELECT stored.id,stored.sequence::text FROM message stored WHERE stored."conversationId"=$1 ORDER BY stored.sequence', [id])).rows;
}
async function cursor(environment: Environment, id: string, userId: string) {
  return (await environment.pool.query<{ sequence: string }>('SELECT cp."lastReadSequence"::text AS sequence FROM conversation_participant cp JOIN messaging_identity i ON i.id=cp."identityId" WHERE cp."conversationId"=$1 AND i."userId"=$2', [id, userId])).rows[0].sequence;
}
async function settledRead(environment: Environment, id: string, userId: string, sequence: string) {
  await until(async () => BigInt(await cursor(environment, id, userId)) >= BigInt(sequence), "Actual displayed private read progress did not commit.");
}
async function delivered(environment: Environment, id: string, userId: string, sequence: string) {
  const result = await environment.pool.query<{ delivered: boolean }>('SELECT EXISTS(SELECT 1 FROM conversation_receipt receipt JOIN messaging_identity i ON i.id=receipt."identityId" WHERE receipt."conversationId"=$1 AND i."userId"=$2 AND receipt."deliveredRanges" @> $3::bigint) AS delivered', [id, userId, sequence]);
  return result.rows[0].delivered;
}
async function fingerprint(environment: Environment, id: string) {
  const result = await environment.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM(SELECT id,sequence,"senderIdentityId","createdAt" FROM message WHERE "conversationId"=$1)x) AS messages,
    (SELECT to_jsonb(x) FROM(SELECT id,status,"lastMessageAt","createdAt","updatedAt" FROM conversation WHERE id=$1)x) AS conversation,
    (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."identityId") FROM(SELECT "identityId",status,"archivedAt","readAccessGeneration" FROM conversation_participant WHERE "conversationId"=$1)x) AS participants`, [id]);
  return createHash("sha256").update(JSON.stringify(result.rows[0])).digest("hex");
}
async function quiet(environment: Environment) {
  await until(() => { const state = environment.service().notifications.dispatcher.getDiagnostics(); return state.pending === 0 && state.active === 0; }, "Actual committed notification processing did not settle.");
}
function observeReceipts(page: Page) {
  const starts: { at: number; method: string; endpoint: "delivery" | "read"; sequence: string | null; proofs: number; minimal: boolean; applied: Promise<boolean> }[] = [];
  const pending = new Set<BrowserRequest>(); const deliveries = new Set<BrowserRequest>(); const responses: Record<string, number> = {}; let maximumActive = 0; let maximumDeliveryActive = 0; let invalidBodies = 0; let metadataRequests = 0; let maximumMetadataBatch = 0; let invalidMetadata = 0;
  const begun = performance.now(); let ordinal = 0;
  const identities = new WeakMap<BrowserRequest, number>(); const deliveryStatuses = new Map<BrowserRequest, number | null>();
  const deliveryTimeline: { phase: string; ordinal: number; elapsedMs: number; status?: number; unfinished: number; outstandingStatuses: (number | null)[] }[] = [];
  const record = (phase: string, value: BrowserRequest, status?: number) => { if (!identities.has(value)) return; if (deliveryTimeline.length < 200) deliveryTimeline.push({ phase, ordinal: identities.get(value)!, elapsedMs: Number((performance.now() - begun).toFixed(3)), ...(status === undefined ? {} : { status }), unfinished: deliveries.size, outstandingStatuses: [...deliveryStatuses.values()] }); };
  const request = (value: BrowserRequest) => {
    const path = new URL(value.url()).pathname;
    if (path === "/api/messaging/receipts" && value.method() === "POST") {
      metadataRequests++;
      try { const input: unknown = value.postDataJSON(); const ids: unknown = input && typeof input === "object" && "conversationIds" in input ? input.conversationIds : undefined; if (!Array.isArray(ids) || ids.length > 50 || new Set(ids).size !== ids.length) invalidMetadata++; else maximumMetadataBatch = Math.max(maximumMetadataBatch, ids.length); } catch { invalidMetadata++; }
    }
    const endpoint = path.endsWith("/delivery") ? "delivery" : path.endsWith("/read") ? "read" : null;
    if (!endpoint || value.method() !== "PATCH") return;
    pending.add(value); maximumActive = Math.max(maximumActive, pending.size);
    if (endpoint === "delivery") { identities.set(value, ++ordinal); deliveries.add(value); deliveryStatuses.set(value, null); maximumDeliveryActive = Math.max(maximumDeliveryActive, deliveries.size); record("request", value); }
    let proofs = 0; let minimal = false; let sequence: string | null = null;
    try {
      const body: unknown = value.postDataJSON();
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const record = body as Record<string, unknown>; proofs = Array.isArray(record.proofs) ? record.proofs.length : 0;
        if (endpoint === "read" && integer(record.sequence)) sequence = record.sequence;
        minimal = Object.keys(record).every((key) => endpoint === "delivery" ? key === "proofs" : key === "sequence" || key === "proofs") && (endpoint !== "read" || integer(record.sequence)) && (record.proofs === undefined && endpoint === "read" || Array.isArray(record.proofs) && proofs > 0 && proofs <= 8 && record.proofs.every((item: unknown) => !!item && typeof item === "object" && Object.keys(item).sort().join(",") === "fromSequence,proof,toSequence" && "proof" in item && typeof item.proof === "string" && "fromSequence" in item && integer(item.fromSequence) && "toSequence" in item && integer(item.toSequence)));
      }
    } catch { /* The failure count below keeps malformed evidence visible. */ }
    if (!minimal) invalidBodies++;
    // Application evidence is captured at request dispatch, separately from
    // response headers. This promise contains only a boolean, never bodies.
    const applied = page.locator("[data-message-id]").count().then((amount) => amount > 0, () => false);
    starts.push({ at: performance.now(), method: value.method(), endpoint, sequence, proofs, minimal, applied });
  };
  const response = (value: import("playwright-core").Response) => { const path = new URL(value.url()).pathname; if (path.endsWith("/delivery") || path.endsWith("/read")) responses[value.status()] = (responses[value.status()] ?? 0) + 1; if (identities.has(value.request())) { deliveryStatuses.set(value.request(), value.status()); record("response-headers", value.request(), value.status()); } };
  const settle = (value: BrowserRequest, phase: string) => { pending.delete(value); deliveries.delete(value); deliveryStatuses.delete(value); record(phase, value); };
  const finished = (value: BrowserRequest) => settle(value, "requestfinished"); const failed = (value: BrowserRequest) => settle(value, "requestfailed");
  page.on("request", request); page.on("response", response); page.on("requestfinished", finished); page.on("requestfailed", failed);
  return { starts, responses, active: () => pending.size, summary: () => ({ requests: starts.length, delivery: starts.filter((entry) => entry.endpoint === "delivery").length, read: starts.filter((entry) => entry.endpoint === "read").length, maximumActive, maximumDeliveryActive, invalidBodies, metadataRequests, maximumMetadataBatch, invalidMetadata, statuses: { ...responses }, deliveryTimeline: [...deliveryTimeline] }), dispose() { page.off("request", request); page.off("response", response); page.off("requestfinished", finished); page.off("requestfailed", failed); } };
}
async function signIn(environment: Environment, key: LocalMessagingAccountKey, options: { touch?: boolean; browser?: Browser } = {}): Promise<Member> {
  let recovery!: ReturnType<typeof observeRecoveryRequests>;
  if (options.touch) {
    const owner = options.browser; assert(owner);
    const context = await owner.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }); let success = false;
    return withBrowserCleanup(async () => { const member = await environment.newPage(context); recovery = observeRecoveryRequests(member.page); await environment.authenticate(member.page, key); await recoveryReady({ recovery }); success = true; return { context, ...member, key, recovery }; }, [{ name: "failed touch receipt observer", run: () => success ? undefined : recovery?.dispose() }, { name: "failed touch receipt context", run: () => success ? undefined : context.close() }]);
  }
  const member = await environment.signIn(key, async (page) => { recovery = observeRecoveryRequests(page); });
  await recoveryReady({ recovery }); return { ...member, key, recovery };
}
async function participants(t: TestContext, options: MessagingBrowserFixtureOptions = {}) {
  const trace: { phase: string; details: Record<string, unknown> } = { phase: "fixture-start", details: {} };
  let capture = async (): Promise<Record<string, unknown>> => ({ ...trace });
  t.after(async () => { const result = await capture().catch(() => ({ phase: trace.phase, diagnosticUnavailable: true })); await mkdir(artifacts, { recursive: true }); await writeFile(resolve(artifacts, `${t.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 90)}.json`), `${JSON.stringify({ fictional: true, ...result }, null, 2)}\n`); console.log("Sanitized receipts evidence:", result); });
  const environment = await fixture(t, { ...options, screenshotDirectory: screenshots });
  const student = await signIn(environment, "student"); const tutor = await signIn(environment, "tutor");
  const members: Member[] = [student, tutor]; const probes = members.map((member) => observeReceipts(member.page));
  const addMember = async (key: LocalMessagingAccountKey, options: { touch?: boolean } = {}) => { const owner = student.context.browser(); assert(owner); const member = await signIn(environment, key, { ...options, browser: owner }); members.push(member); probes.push(observeReceipts(member.page)); return member; };
  t.after(() => cleanupBrowserFixture([...probes.map((probe) => ({ name: "receipt HTTP observer", run: () => probe.dispose() })), ...members.map((member) => ({ name: "receipt recovery observer", run: () => member.recovery.dispose() }))]));
  await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1 && environment.service().connections.getUserConnectionCount(environment.members.tutor.userId) === 1, "Actual independent receipt sessions did not authenticate.");
  const repository = createMessagingRepository(environment.pool); const studentActor = await environment.actor(student.context); const tutorActor = await environment.actor(tutor.context);
  capture = async () => ({ phase: trace.phase, ...trace.details, http: probes.map((probe) => probe.summary()), privateWire: environment.privacy, pages: await Promise.all(members.map(async (member) => member.page.isClosed() ? { closed: true, pageErrors: member.statistics.errors } : ({ selected: new URL(member.page.url()).searchParams.has("conversation"), visibility: await member.page.evaluate(() => document.visibilityState), rows: await member.page.locator("[data-message-id]").count(), checkingAccess: await member.page.getByRole("status").filter({ hasText: "Checking conversation access" }).count() > 0, checkingDraft: await member.page.getByRole("status").filter({ hasText: "Checking draft access" }).count() > 0, pageErrors: member.statistics.errors }))) });
  return { environment, student, tutor, members, probes, addMember, repository, studentActor, tutorActor, trace };
}
async function direct(value: Participants, subject = "Fictional receipt practice") {
  const saved = await value.repository.createConversation(value.studentActor, { tutorUserId: value.environment.members.tutor.userId, subject, initialMessage: "An authorised fictional receipt enquiry.", clientMessageId: randomUUID() });
  const current = { id: saved.conversation.id, subject };
  await select(value.tutor, current); await settledRead(value.environment, current.id, value.environment.members.tutor.userId, "1"); await prepareWorkspaceSnapshot(value.tutor, "");
  await until(() => delivered(value.environment, current.id, value.environment.members.tutor.userId, "1"), "The displayed initial incoming body did not finish its actual delivery acknowledgement."); await quiet(value.environment);
  value.trace.phase = "direct-ready"; return current;
}
async function select(member: Member, current: Conversation, draft = "") { await choose(member.page, current.id, current.subject); await prepareWorkspaceSnapshot(member, draft); }
async function selectBeforeHeldBody(member: Member, current: Conversation) {
  await workspace(member.page);
  const back = member.page.getByRole("button", { name: "Back to messages", exact: true }); if (await back.isVisible()) await back.click();
  await conversationRow(member.page, current.id).click();
  await until(() => new URL(member.page.url()).searchParams.get("conversation") === current.id, "The actual held-body selection did not update its URL.");
}
async function send(value: Participants, current: Conversation, body: string): Promise<Message> {
  const saved = await value.repository.sendMessage(value.tutorActor, { conversationId: current.id, body, clientMessageId: randomUUID() });
  await bubble(value.tutor.page, saved.message.id).waitFor({ state: "attached" }); return saved.message;
}
async function fullPage(value: Participants, member: Member, current: Conversation, query = "") {
  const response = await member.context.request.get(`${value.environment.web.origin}/api/messaging/conversations/${current.id}/messages${query}`, { headers: { [receiptHeader]: "1" } });
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store"));
  const body: unknown = await response.json(); assert(body && typeof body === "object" && "items" in body && Array.isArray(body.items));
  const proof = "receiptProof" in body ? body.receiptProof : undefined;
  assert(isMessagingReceiptWitness(proof));
  return { items: body.items as { id: string; sequence: string }[], witness: proof };
}
async function acknowledge(value: Participants, member: Member, current: Conversation, proofs: readonly Witness[], read?: string) {
  return member.context.request.patch(`${value.environment.web.origin}/api/messaging/conversations/${current.id}/${read === undefined ? "delivery" : "read"}`, { headers: { Origin: value.environment.web.origin, "Sec-Fetch-Site": "same-origin", [receiptHeader]: "1" }, data: read === undefined ? { proofs } : { sequence: read, proofs } });
}
async function receiptProjection(value: Participants, member: Member, current: Conversation, fromSequence = "1", toSequence?: string) {
  const last = toSequence ?? (await stored(value.environment, current.id)).at(-1)!.sequence;
  const response = await member.context.request.post(`${value.environment.web.origin}/api/messaging/receipts`, { headers: { Origin: value.environment.web.origin, "Sec-Fetch-Site": "same-origin" }, data: { conversationIds: [current.id], window: { conversationId: current.id, fromSequence, toSequence: last } } });
  assert.equal(response.status(), 200); assert(response.headers()["cache-control"]?.includes("no-store")); const body: unknown = await response.json(); assert(isMessagingReceiptsResponse(body)); assert.equal(body.items.length, 1); return body.items[0];
}
function covers(ranges: readonly { fromSequence: string; toSequence: string }[], sequence: string) { return ranges.some((range) => BigInt(range.fromSequence) <= BigInt(sequence) && BigInt(range.toSequence) >= BigInt(sequence)); }

// Every gate fetches/fulfils the real endpoint unchanged. Only the browser's
// receipt of that response, or its request before the real write, is held.
async function holdActual(page: Page, pattern: string, options: { method: string; beforeFetch?: boolean; status?: number; claim?(request: BrowserRequest): boolean; claimed?(request: BrowserRequest): Promise<void>; inspect?(response: APIResponse): Promise<void>; acceptResponse?(response: APIResponse): Promise<boolean> }) {
  let release!: () => void; const released = new Promise<void>((resolveRelease) => { release = resolveRelease; });
  let ready!: () => void; const readyPromise = new Promise<void>((resolveReady) => { ready = resolveReady; });
  let complete!: () => void; const completed = new Promise<void>((resolveComplete) => { complete = resolveComplete; });
  let claimed = false; let failure: unknown; let owned: Route | undefined; let actual: APIResponse | undefined;
  const active = new Set<Promise<void>>();
  const intercept = async (route: Route) => {
    if (claimed || route.request().method() !== options.method || options.claim && !options.claim(route.request())) return route.fallback();
    if (options.beforeFetch) { claimed = true; owned = route; }
    let response: APIResponse | undefined; let isOwned = options.beforeFetch === true;
    try {
      if (options.beforeFetch) { await options.claimed?.(route.request()); ready(); await released; }
      try { response = await route.fetch({ timeout: 10_000 }); } catch { throw new Error("The real receipt authority HTTP operation failed before its response was available."); }
      if (!options.beforeFetch && options.acceptResponse && !await options.acceptResponse(response)) { await route.fulfill({ response }).catch((error: unknown) => { if (!route.request().failure()) throw error; }); return; }
      if (!isOwned) { if (claimed) { await route.fulfill({ response }).catch((error: unknown) => { if (!route.request().failure()) throw error; }); return; } claimed = true; owned = route; isOwned = true; }
      actual = response; if (options.status !== undefined) assert.equal(actual.status(), options.status); await options.inspect?.(actual);
      if (!options.beforeFetch) { await options.claimed?.(route.request()); ready(); await released; }
      await route.fulfill({ response: actual }).catch((error: unknown) => { if (!route.request().failure()) throw error; });
    } catch (error) { failure ??= error; ready(); await bounded(route.abort(), "The owned failed receipt interception did not abort.", 1_000).catch(() => undefined); }
    finally { await response?.dispose().catch(() => undefined); if (isOwned) complete(); }
  };
  const handler = (route: Route) => { const running = intercept(route); active.add(running); void running.then(() => active.delete(running), () => active.delete(running)); return running; };
  await page.route(pattern, handler);
  return { wait: async () => { await bounded(readyPromise, "The actual receipt authority was not intercepted."); if (failure) throw failure; }, release, completed: async () => { await bounded(completed, "The held actual receipt authority did not complete."); if (failure) throw failure; }, async dispose() { release(); await cleanupBrowserFixture([{ name: "held receipt route settle", run: () => owned ? bounded(completed, "The owned receipt route did not settle during cleanup.") : undefined }, { name: "held receipt exact route", run: () => page.unroute(pattern, handler) }, { name: "receipt interception handlers", run: () => bounded(Promise.allSettled([...active]).then((results) => { const rejected = results.find((result) => result.status === "rejected"); if (rejected?.status === "rejected") throw rejected.reason; }), "The exact receipt interception handlers did not settle.") }]); } };
}

test("A: Sending and durable Sent do not infer delivery from connection, Dashboard, presence or a sender's other device", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value);
  await student.context.setOffline(true);
  const body = "A fictional submission must commit before it is Sent.";
  const pending = await holdActual(tutor.page, `**/api/messaging/conversations/${current.id}/messages`, { method: "POST", beforeFetch: true });
  await withBrowserCleanup(async () => {
    await editor(tutor.page).fill(body); await authorizedDraft(tutor.page, body);
    await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click(); await pending.wait();
    value.trace.phase = "real-submission-pending";
    assert.equal((await stored(environment, current.id)).length, 1);
    assert.equal(await historyList(tutor.page).getByText(body, { exact: true }).count(), 0, "A duplicate optimistic bubble appeared before durable commit.");
    assert.equal(await editor(tutor.page).inputValue(), body);
    await tutor.page.getByRole("button", { name: "Sending…", exact: true }).waitFor();
    await tutor.page.screenshot({ path: resolve(screenshots, "sending-desktop-1440.png") }); await tutor.page.setViewportSize({ width: 390, height: 844 }); await tutor.page.screenshot({ path: resolve(screenshots, "sending-mobile-390.png") }); await tutor.page.setViewportSize({ width: 1440, height: 1000 });
    pending.release(); await pending.completed();
    await historyList(tutor.page).getByText(body, { exact: true }).waitFor({ state: "attached" });
    const message = (await stored(environment, current.id)).at(-1)!; await status(tutor.page, message, "Sent");
    assert.equal(await delivered(environment, current.id, environment.members.student.userId, message.sequence), false);
    await student.context.setOffline(false); await until(() => environment.service().connections.getUserConnectionCount(environment.members.student.userId) === 1, "The recipient did not reconnect on Dashboard."); await recoveryReady(student);
    assert.equal(new URL(student.page.url()).pathname, "/dashboard"); await badge(student.page, await count(student.context, environment.web.origin)); await status(tutor.page, message, "Sent");
    const peer = await value.addMember("tutor"); await select(peer, current); await status(peer.page, message, "Sent");
    assert.equal(await delivered(environment, current.id, environment.members.student.userId, message.sequence), false, "The sender's secondary device acknowledged its own outgoing body for the recipient.");
    assert.equal(tutor.statistics.sendRequests, 1); assert.equal((await stored(environment, current.id)).length, 2);
    assert(environment.privacy.minimalEvents && environment.privacy.cookieFree); value.trace.phase = "sent-without-recipient-content";
  }, [{ name: "pending actual send", run: () => pending.dispose() }, { name: "recipient actual network restoration", run: () => student.context.setOffline(false) }]);
});

test("B: only an applied full body and its committed acknowledgement produces Delivered, while an inert history is not Read", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const body = "The recipient must actually apply this full fictional message."; const message = await send(value, current, body); await status(tutor.page, message, "Sent");
  const heldBody = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/messages*`, { method: "GET", status: 200 });
  let appliedAtDispatch = false; let ackAt = 0;
  const heldAck = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/delivery`, { method: "PATCH", beforeFetch: true, status: 200, claimed: async () => { ackAt = performance.now(); appliedAtDispatch = await bubble(student.page, message.id).count() === 1; } });
  await withBrowserCleanup(async () => {
    await selectBeforeHeldBody(student, current); await heldBody.wait();
    assert.equal(await bubble(student.page, message.id).count(), 0); assert.equal(await delivered(environment, current.id, environment.members.student.userId, message.sequence), false); await status(tutor.page, message, "Sent");
    await student.page.getByRole("button", { name: "New message", exact: true }).click(); await student.page.getByRole("dialog", { name: "New message", exact: true }).waitFor();
    const releasedAt = performance.now(); heldBody.release(); await heldBody.completed(); await heldAck.wait(); value.trace.phase = "body-applied-ack-uncommitted";
    assert(appliedAtDispatch, "A delivery acknowledgement was dispatched before the real full body was applied to the selected DOM.");
    assert.equal(await bubble(student.page, message.id).count(), 1); assert.equal(await delivered(environment, current.id, environment.members.student.userId, message.sequence), false); await status(tutor.page, message, "Sent");
    heldAck.release(); await heldAck.completed(); await status(tutor.page, message, "Delivered");
    assert(await delivered(environment, current.id, environment.members.student.userId, message.sequence)); assert(BigInt(await cursor(environment, current.id, environment.members.student.userId)) < BigInt(message.sequence)); await noRead(tutor.page, message);
    await tutor.page.screenshot({ path: resolve(screenshots, "delivered-desktop-1440.png") });
    value.trace.details = { actualBodyAppliedBeforeAck: appliedAtDispatch, bodyReleaseToAckMs: Number((ackAt - releasedAt).toFixed(3)), deliveredWithoutDisplayedRead: true };
    await student.page.getByRole("dialog", { name: "New message", exact: true }).getByRole("button", { name: "Cancel", exact: true }).click();
    await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await status(tutor.page, message, "Read"); value.trace.phase = "visible-read-after-modal-dismissal";
  }, [{ name: "held actual full-body response", run: () => heldBody.dispose() }, { name: "held actual delivery request", run: () => heldAck.dispose() }]);
});

test("C: default-off private reading clears unread without disclosing public read progress", { timeout: 90_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value);
  const preference = await privacy(environment, student); assert(preference.eligible && !preference.sendReadReceipts && !preference.shareOnlinePresence);
  const message = await send(value, current, "Private reading still clears the actual unread badge."); const original = await fingerprint(environment, current.id);
  await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await status(tutor.page, message, "Delivered"); await noRead(tutor.page, message);
  const receipt = await receiptProjection(value, tutor, current); assert(receipt.available && covers(receipt.delivered, message.sequence)); assert.equal(receipt.read.length, 0);
  await badge(student.page, await count(student.context, environment.web.origin)); assert.equal(await fingerprint(environment, current.id), original, "Receipt/read progress reordered or rewrote conversation/message metadata.");
  assert.equal(tutor.statistics.sendRequests, 0); assert(environment.privacy.minimalEvents); value.trace.phase = "private-read-unread-settled";
});

test("D: the real independent read-receipt privacy control publishes only newly displayed authorised messages", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value);
  await saveReadSharingThroughUi(environment, student, true); const enabled = await privacy(environment, student); assert(enabled.sendReadReceipts && !enabled.shareOnlinePresence);
  await student.page.screenshot({ path: resolve(screenshots, "privacy-desktop-1440.png") });
  const legacyResponse = await student.context.request.get(`${environment.web.origin}/api/account/privacy`); const legacy: unknown = await legacyResponse.json(); assert(legacy && typeof legacy === "object"); assert.deepEqual(Object.keys(legacy).sort(), ["eligible", "shareOnlinePresence", "version"]);
  assert.equal((await privacy(environment, tutor)).sendReadReceipts, false, "Seeing a peer's Read status required reciprocal sharing.");
  const message = await send(value, current, "This newly displayed fictional message may share Read."); await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await status(tutor.page, message, "Read");
  const receipt = await receiptProjection(value, tutor, current); assert(covers(receipt.read, message.sequence) && covers(receipt.delivered, message.sequence));
  await tutor.page.screenshot({ path: resolve(screenshots, "read-desktop-1440.png") }); await tutor.page.setViewportSize({ width: 390, height: 844 }); await tutor.page.screenshot({ path: resolve(screenshots, "read-mobile-390.png") }); await tutor.page.setViewportSize({ width: 1440, height: 1000 });
  const changed = await patchPrivacy(environment, student, { shareOnlinePresence: true }); assert.equal(changed.status(), 200); assert(parsePrivacy(await changed.json()).sendReadReceipts);
  const mobile = await value.addMember("student", { touch: true }); await mobile.page.goto(`${environment.web.origin}/account`, { waitUntil: "domcontentloaded" }); const mobileControl = mobile.page.getByLabel("Send read receipts", { exact: true }); await until(async () => await mobileControl.isEnabled() && await mobileControl.isChecked(), "The real touch privacy control did not reflect enabled read sharing.");
  const touchResponse = mobile.page.waitForResponse((response) => new URL(response.url()).pathname === "/api/account/privacy" && response.request().method() === "PATCH"); await mobileControl.tap(); assert.equal((await touchResponse).status(), 200); await mobile.page.getByRole("status").filter({ hasText: "Privacy setting saved." }).waitFor();
  await mobile.page.screenshot({ path: resolve(screenshots, "privacy-mobile-390.png") }); const final = await privacy(environment, student); assert(final.shareOnlinePresence && !final.sendReadReceipts); await status(tutor.page, message, "Delivered");
  value.trace.phase = "independent-consent-verified";
});

test("E: off-period reads and delayed old disclosure proofs never become retroactive Read after a fresh opt-in", { timeout: 180_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); const messages: Message[] = [];
  for (let index = 0; index < 20; index++) messages.push((await value.repository.sendMessage(value.tutorActor, { conversationId: current.id, body: `Fictional off-period message ${index + 1}.`, clientMessageId: randomUUID() })).message);
  const offRead = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/read`, { method: "PATCH", beforeFetch: true, status: 200 });
  let oldOnRead: Awaited<ReturnType<typeof holdActual>> | undefined;
  await withBrowserCleanup(async () => {
    await select(student, current); await displayHistory(student.page, "Fictional off-period message 20."); await offRead.wait();
    const offProof = (await fullPage(value, student, current)).witness;
    const other = await value.addMember("student"); await setReadSharing(environment, other, true);
    offRead.release(); await offRead.completed(); await settledRead(environment, current.id, environment.members.student.userId, messages.at(-1)!.sequence);
    const delayed = await acknowledge(value, student, current, [offProof], messages.at(-1)!.sequence); assert.equal(delayed.status(), 200);
    let receipts = await receiptProjection(value, tutor, current); assert.equal(receipts.read.length, 0, "A delayed real read or body witness captured while sharing was off disclosed old reads.");
    const fresh = await send(value, current, "A new consent-period message is deliberately displayed."); await displayHistory(student.page, "A new consent-period message is deliberately displayed."); await settledRead(environment, current.id, environment.members.student.userId, fresh.sequence); await status(tutor.page, fresh, "Read");
    receipts = await receiptProjection(value, tutor, current); assert(covers(receipts.read, fresh.sequence)); for (const message of messages) assert(!covers(receipts.read, message.sequence));
    const onProof = (await fullPage(value, student, current)).witness;
    oldOnRead = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/read`, { method: "PATCH", beforeFetch: true, status: 200, claim: (request) => { const body: unknown = request.postDataJSON(); return !!body && typeof body === "object" && "sequence" in body && integer(body.sequence) && BigInt(body.sequence) > BigInt(fresh.sequence); } });
    const oldPeriod = await send(value, current, "An enabled-period observation is held across disable and fresh enable."); await displayHistory(student.page, "An enabled-period observation is held across disable and fresh enable."); await oldOnRead.wait();
    await setReadSharing(environment, other, false); await status(tutor.page, fresh, "Delivered"); await setReadSharing(environment, other, true);
    oldOnRead.release(); await oldOnRead.completed(); await settledRead(environment, current.id, environment.members.student.userId, oldPeriod.sequence);
    const staleOn = await acknowledge(value, student, current, [onProof], fresh.sequence); assert.equal(staleOn.status(), 200);
    receipts = await receiptProjection(value, tutor, current); assert.equal(receipts.read.length, 0, "An old enabled-period real read or proof resurrected the withdrawn disclosure generation."); await noRead(tutor.page, fresh); await noRead(tutor.page, oldPeriod);
    assert.equal((await stored(environment, current.id)).length, 23); value.trace.details = { realOffReadHeldAcrossEnable: true, realEnabledReadHeldAcrossDisableEnable: true }; value.trace.phase = "off-and-old-enabled-generation-races-closed";
  }, [{ name: "off-period actual read request", run: () => offRead.dispose() }, { name: "old enabled-period actual read request", run: () => oldOnRead?.dispose() }]);
});

test("F: independent sender and recipient devices converge while duplicate delivery acknowledgements remain idempotent", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const senderPeer = await value.addMember("tutor"); const recipientPeer = await value.addMember("student"); await select(senderPeer, current);
  const message = await send(value, current, "Independent devices see one durable receipt outcome.");
  const retryStarts: number[] = []; const deliveryPattern = `**/api/messaging/conversations/${current.id}/delivery`;
  const rateLimited = async (route: Route) => { if (route.request().method() !== "PATCH") return route.fallback(); retryStarts.push(performance.now()); if (retryStarts.length === 1) await route.fulfill({ status: 429, contentType: "application/json", headers: { "Retry-After": "2", "Cache-Control": "no-store" }, body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "Messaging is temporarily unavailable. Please try again." } }) }); else await route.fallback(); };
  await student.page.route(deliveryPattern, rateLimited);
  const held = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/messages*`, { method: "GET", status: 200 });
  await withBrowserCleanup(async () => {
    await selectBeforeHeldBody(student, current); await held.wait(); await student.page.getByRole("button", { name: "New message", exact: true }).click(); await student.page.getByRole("dialog", { name: "New message", exact: true }).waitFor(); held.release(); await held.completed();
    await status(tutor.page, message, "Delivered"); await status(senderPeer.page, message, "Delivered"); await noRead(tutor.page, message);
    assert.equal(retryStarts.length, 2); assert(retryStarts[1] - retryStarts[0] >= 1_990, "Delivery acknowledgement retried before the actual Retry-After deadline."); assert.equal(value.probes[0].summary().maximumDeliveryActive, 1);
    await select(recipientPeer, current); await status(tutor.page, message, "Read"); await status(senderPeer.page, message, "Read");
    await student.page.getByRole("dialog", { name: "New message", exact: true }).getByRole("button", { name: "Cancel", exact: true }).click();
  }, [{ name: "first recipient actual body", run: () => held.dispose() }, { name: "delivery Retry-After interception", run: () => student.page.unroute(deliveryPattern, rateLimited) }]);
  const actual = await fullPage(value, student, current); const before = await receiptProjection(value, tutor, current);
  for (let index = 0; index < 3; index++) { const response = await acknowledge(value, student, current, [actual.witness]); assert.equal(response.status(), 200); assert(isMessagingDeliveryResponse(await response.json())); }
  const after = await receiptProjection(value, tutor, current); assert.equal(after.revision, before.revision, "Duplicate acknowledgement wrote a new receipt revision.");
  const foreign = await acknowledge(value, recipientPeer, current, [actual.witness]); assert.equal(foreign.status(), 400); const rejected: unknown = await foreign.json(); assert(rejected && typeof rejected === "object" && "error" in rejected && rejected.error && typeof rejected.error === "object" && "code" in rejected.error && rejected.error.code === "INVALID_INPUT", "A correctly signed proof from another independent session was not rejected by the strict witness boundary.");
  for (const member of [tutor, senderPeer]) { assert.equal(await bubble(member.page, message.id).count(), 1); await orderedHistory(member.page); }
  assert.equal((await stored(environment, current.id)).length, 2); assert(environment.privacy.minimalEvents && environment.privacy.cookieFree); value.trace.details = { rateLimitResponses: 1, retryAfterMs: Number((retryStarts[1] - retryStarts[0]).toFixed(3)), maximumDeliveryActive: value.probes[0].summary().maximumDeliveryActive }; value.trace.phase = "four-device-convergence";
});

test("G: under-18, unknown-age and restricted accounts cannot opt in through UI or direct API", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment } = value;
  await environment.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [environment.members.tutor2.userId]);
  await withBrowserCleanup(async () => {
    for (const key of ["minor", "tutor2", "restricted"] as const) {
      const member = await value.addMember(key); const initial = await privacy(environment, member); assert.equal(initial.eligible, false); assert.equal(initial.sendReadReceipts, false);
      const response = await patchPrivacy(environment, member, { sendReadReceipts: true }); assert.equal(response.status(), 403); assert.equal((await privacy(environment, member)).sendReadReceipts, false);
      await member.page.goto(`${environment.web.origin}/account`, { waitUntil: "domcontentloaded" }); await member.page.getByRole("heading", { name: "Privacy", exact: true }).waitFor();
      await member.page.getByText("Read receipt sharing is only available to eligible adult accounts.", { exact: true }).waitFor();
      const control = member.page.getByLabel("Send read receipts", { exact: true }); assert.equal(await control.count(), 1); assert.equal(await control.isEnabled(), false, "An ineligible account received an enabled read-sharing control.");
      assert.equal(await member.page.locator('[data-message-id]').count(), 0); await member.context.close();
    }
    value.trace.phase = "ineligible-opt-in-denied";
  }, [{ name: "unknown-age fixture restoration", run: () => environment.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [environment.members.tutor2.userId]) }]);
});

test("H: supervised tutor, minor and guardian history keeps Sent only while private reads and unread still work", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, tutor } = value; const current = { id: environment.conversations.supervised, subject: "Supervised GCSE mathematics" };
  const guardian = await value.addMember("guardian"); const minor = await value.addMember("minor"); await setReadSharing(environment, guardian, true); await select(tutor, current);
  const message = await send(value, current, "All supervised participants receive this fictional reply without individual activity disclosure.");
  for (const member of [guardian, minor]) { await select(member, current); await displayHistory(member.page, "All supervised participants receive this fictional reply without individual activity disclosure."); await settledRead(environment, current.id, environment.members[member.key].userId, message.sequence); await badge(member.page, await count(member.context, environment.web.origin)); }
  await status(tutor.page, message, "Sent"); const projection = await receiptProjection(value, tutor, current); assert.equal(projection.available, false); assert.deepEqual(projection.delivered, []); assert.deepEqual(projection.read, []);
  for (const member of [guardian, minor]) assert.equal(await delivered(environment, current.id, environment.members[member.key].userId, message.sequence), false);
  const geometry: Record<string, unknown>[] = []; value.trace.phase = "supervised-geometry"; value.trace.details = { geometry };
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await tutor.page.setViewportSize({ width, height: width < 768 ? 844 : 1000 }); await authorizedDraft(tutor.page, ""); await frames(tutor.page); await bottom(tutor.page);
    const measured = await tutor.page.evaluate(() => {
      const history = document.querySelector<HTMLElement>('[aria-label="Message history"]')?.getBoundingClientRect(); const send = document.querySelector<HTMLButtonElement>('form[aria-label="Reply"] button[type="submit"]')?.getBoundingClientRect();
      const selected = document.querySelector<HTMLElement>('[aria-label="Selected conversation"]');
      const nodes = [{ name: "global-header", node: document.querySelector("body>div header,body>header") }, { name: "main", node: document.querySelector("main") }, { name: "selected", node: selected }, { name: "selected-header", node: selected?.firstElementChild }, { name: "subject", node: selected?.querySelector("h2") }, { name: "history", node: document.querySelector('[aria-label="Message history"]') }, { name: "typing", node: document.querySelector('[aria-label="Typing activity"]') }, { name: "reply", node: document.querySelector('form[aria-label="Reply"]') }, { name: "textarea", node: document.querySelector('form[aria-label="Reply"] textarea') }];
      return { width: innerWidth, height: innerHeight, visualViewportHeight: visualViewport?.height ?? null, fontStatus: document.fonts.status, ready: document.readyState, documentScroll: scrollY, overflow: document.documentElement.scrollWidth > innerWidth, historyHeight: history?.height ?? 0, sendBottom: send?.bottom ?? null, rectangles: nodes.map((item) => { const box = item.node?.getBoundingClientRect(); return { name: item.name, x: box?.x ?? null, y: box?.y ?? null, width: box?.width ?? null, height: box?.height ?? null, bottom: box?.bottom ?? null }; }) };
    });
    geometry.push(measured); await tutor.page.screenshot({ path: resolve(screenshots, `supervised-sent-${width}.png`) });
    assert(!measured.overflow && measured.historyHeight > 0 && measured.sendBottom !== null && measured.sendBottom <= measured.height + 1); if (width === 390) assert(measured.historyHeight >= 120);
  }
  assert(environment.privacy.minimalEvents); value.trace.details = { geometry }; value.trace.phase = "supervised-private-reading-only";
});

test("I: blocking removes prohibited receipt disclosure while readable history, private reads and a same-thread draft survive", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const normal = await send(value, current, "Normal authorised adult receipt behaviour is established before blocking."); await select(student, current); await status(tutor.page, normal, "Read");
  const held = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/messages*`, { method: "GET", status: 200, claim: (request) => new URL(request.url()).searchParams.has("afterSequence") });
  const message = await send(value, current, "A readable blocked thread must not expose new activity."); await held.wait(); const draft = "Keep this authorised same-thread reply draft while capabilities change.";
  await editor(tutor.page).fill(draft); await authorizedDraft(tutor.page, draft);
  await value.repository.blockUser(value.studentActor, environment.members.tutor.userId);
  await withBrowserCleanup(async () => {
    held.release(); await held.completed(); await displayHistory(student.page, "A readable blocked thread must not expose new activity."); await settledRead(environment, current.id, environment.members.student.userId, message.sequence);
    await until(async () => !(await receiptProjection(value, tutor, current)).available, "A blocked direct pair retained current public receipt authority."); await status(tutor.page, message, "Sent"); await noRead(tutor.page, message);
    await status(tutor.page, normal, "Sent"); await noRead(tutor.page, normal);
    assert.equal(await bubble(tutor.page, message.id).count(), 1); assert.equal(new URL(tutor.page.url()).searchParams.get("conversation"), current.id);
    await value.repository.unblockUser(value.studentActor, environment.members.tutor.userId); await authorizedDraft(tutor.page, draft);
    const fresh = await send(value, current, "Only a newly authorised visible message may share Read after unblock."); await displayHistory(student.page, "Only a newly authorised visible message may share Read after unblock."); await settledRead(environment, current.id, environment.members.student.userId, fresh.sequence); await status(tutor.page, fresh, "Read");
    const projection = await receiptProjection(value, tutor, current); assert(!covers(projection.read, message.sequence), "Unblock retroactively disclosed reading performed while communication was blocked.");
    assert.equal(tutor.statistics.sendRequests, 0); value.trace.phase = "blocked-private-read-and-fresh-restoration";
  }, [{ name: "blocked actual incoming history", run: () => held.dispose() }, { name: "direct pair block restoration", run: () => value.repository.unblockUser(value.studentActor, environment.members.tutor.userId) }]);
});

test("J: older-window body delivery preserves the anchor and cannot mark unseen, hidden or noncontiguous messages Read", { timeout: 150_000 }, async (t) => {
  const value = await participants(t, { nativeVisibility: true }); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  for (let index = 0; index < 65; index++) await value.repository.sendMessage(value.tutorActor, { conversationId: current.id, body: `Older-window receipt example ${index + 1}.`, clientMessageId: randomUUID() });
  await select(student, current); await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).click(); await until(async () => (await orderedHistory(student.page)).length > 50, "Earlier receipt history did not load.");
  await displayHistory(student.page, "Older-window receipt example 65."); await settledRead(environment, current.id, environment.members.student.userId, (await stored(environment, current.id)).at(-1)!.sequence);
  await historyRegion(student.page).evaluate((node) => { node.scrollTop = 50; }); await frames(student.page);
  await prepareWorkspaceSnapshot(student, "");
  await until(async () => { const latest = value.probes[0].starts.filter((entry) => entry.endpoint === "read").at(-1); return latest?.sequence !== null && latest?.sequence !== undefined && value.probes[0].active() === 0 && BigInt(await cursor(environment, current.id, environment.members.student.userId)) >= BigInt(latest.sequence); }, "The actual observed private-read acknowledgement did not persist before the new-tail baseline.");
  const anchor = await visibleAnchor(student.page); assert(anchor); const beforeRead = await cursor(environment, current.id, environment.members.student.userId);
  const message = await send(value, current, "A newly applied tail body is delivered while the reader remains above it.");
  await bubble(student.page, message.id).waitFor({ state: "attached" }); await status(tutor.page, message, "Delivered");
  const afterAnchor = await visibleAnchor(student.page); assert(afterAnchor); assert.equal(afterAnchor.id, anchor.id); assert(Math.abs(afterAnchor.offset - anchor.offset) <= 2); assert.equal(await cursor(environment, current.id, environment.members.student.userId), beforeRead); await noRead(tutor.page, message);
  const foreground = await student.context.newPage();
  await withBrowserCleanup(async () => { await foreground.bringToFront(); await until(() => student.page.evaluate(() => document.hidden), "The real recipient document never became hidden."); assert.equal(await cursor(environment, current.id, environment.members.student.userId), beforeRead); await noRead(tutor.page, message); await student.page.bringToFront(); await until(() => student.page.evaluate(() => !document.hidden), "The native recipient did not return to visible."); }, [{ name: "native receipt foreground target", run: () => foreground.close() }]);
  const control = student.page.getByRole("button", { name: /^(?:[0-9]+ new messages?|New messages)$/ }); await control.waitFor(); await control.focus(); await student.page.keyboard.press("Enter");
  await displayHistory(student.page, "A newly applied tail body is delivered while the reader remains above it."); await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await status(tutor.page, message, "Read");
  await prepareWorkspaceSnapshot(student, "");
  const hiddenBody = "An actual full response is released only after this recipient is natively hidden.";
  const heldHidden = await holdActual(student.page, `**/api/messaging/conversations/${current.id}/messages*`, { method: "GET", status: 200, claim: (request) => new URL(request.url()).searchParams.has("afterSequence") });
  let hiddenTarget: Page | undefined; let hiddenObservationMs = 0; let bodyAppliedWhileHidden = false; let deliveryWhileHidden = false;
  await withBrowserCleanup(async () => {
    const hiddenMessage = await send(value, current, hiddenBody); await heldHidden.wait(); const hiddenBaseline = await cursor(environment, current.id, environment.members.student.userId);
    hiddenTarget = await student.context.newPage(); await hiddenTarget.bringToFront(); await until(() => student.page.evaluate(() => document.hidden), "The held-body recipient did not enter actual native hidden state.");
    heldHidden.release(); await heldHidden.completed(); const started = performance.now();
    // Observe beyond the existing450ms read debounce and a native background
    // timer turn. No fake visibility, shortened app timer or activity replay.
    await until(async () => { assert(await student.page.evaluate(() => document.hidden)); assert.equal(await cursor(environment, current.id, environment.members.student.userId), hiddenBaseline, "A full body arriving while hidden consumed private unread progress."); await noRead(tutor.page, hiddenMessage); return performance.now() - started >= 1_100; }, "The actual hidden read-protection observation did not complete.");
    hiddenObservationMs = Number((performance.now() - started).toFixed(3)); bodyAppliedWhileHidden = await bubble(student.page, hiddenMessage.id).count() > 0; deliveryWhileHidden = await delivered(environment, current.id, environment.members.student.userId, hiddenMessage.sequence);
    await student.page.bringToFront(); await until(() => student.page.evaluate(() => !document.hidden), "The native recipient did not return after hidden body arrival.");
    await displayHistory(student.page, hiddenBody); await settledRead(environment, current.id, environment.members.student.userId, hiddenMessage.sequence); await status(tutor.page, hiddenMessage, "Read");
  }, [{ name: "held actual hidden-body response", run: () => heldHidden.dispose() }, { name: "hidden body foreground target", run: () => hiddenTarget?.close() }]);
  assert((await orderedHistory(student.page)).length <= 300); value.trace.details = { anchorShiftPx: Number((afterAnchor.offset - anchor.offset).toFixed(3)), readStayedPrivateUntilDisplayed: true, hiddenObservationMs, bodyAppliedWhileHidden, deliveryWhileHidden, nativeVisibility: environment.nativeVisibilityDiagnostics() }; value.trace.phase = "contiguous-display-and-native-hidden-protection-complete";
});

test("K: receipt recovery after offline and LISTEN-only gaps converges without message, order, unread or duplicate churn", { timeout: 150_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const first = await send(value, current, "This receipt changes while its sender is temporarily offline."); await status(tutor.page, first, "Sent"); await tutor.context.setOffline(true);
  await withBrowserCleanup(async () => {
    await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, first.sequence); const before = await fingerprint(environment, current.id);
    await tutor.context.setOffline(false); await status(tutor.page, first, "Read"); await recoveryReady(tutor); assert.equal(await fingerprint(environment, current.id), before);
    const sockets = tutor.statistics.webSockets; const currentService = environment.service(); await currentService.notifications.listener.stop();
    const second = (await value.repository.sendMessage(value.tutorActor, { conversationId: current.id, body: "This receipt commits during a listener-only gap.", clientMessageId: randomUUID() })).message;
    await student.page.getByRole("button", { name: "Refresh conversation", exact: true }).click(); await bubble(student.page, second.id).waitFor({ state: "attached" });
    await settledRead(environment, current.id, environment.members.student.userId, second.sequence); const actual = await receiptProjection(value, tutor, current); assert(covers(actual.read, second.sequence));
    const reconciliationBefore = currentService.notifications.dispatcher.getDiagnostics().reconciliations;
    const recoveryRequestBefore = tutor.recovery.statistics.requests;
    await currentService.notifications.listener.start();
    await until(() => currentService.notifications.listener.isListening(), "The existing listener did not recover.");
    // LISTEN readiness precedes the asynchronous subscription reconciliation.
    // Observe that real operation and its browser application; never trigger
    // an extra refresh or retry the receipt assertion to manufacture recovery.
    await until(() => {
      const state = currentService.notifications.dispatcher.getDiagnostics();
      return state.reconciliations > reconciliationBefore
        && !state.reconciling && !state.reconciliationNeeded
        && state.pending === 0 && state.active === 0;
    }, "The listener's new authoritative reconciliation did not complete.");
    await recoveryReady(tutor, { afterRequest: recoveryRequestBefore });
    await status(tutor.page, second, "Read");
    assert.equal(tutor.statistics.webSockets, sockets); await orderedHistory(tutor.page, await stored(environment, current.id)); for (const message of [first, second]) assert.equal(await bubble(tutor.page, message.id).count(), 1);
    await badge(tutor.page, await count(tutor.context, environment.web.origin)); assert.equal(tutor.statistics.sendRequests, 0); value.trace.phase = "receipt-durable-recovery-settled";
  }, [{ name: "receipt sender network restoration", run: () => tutor.context.setOffline(false) }, { name: "receipt listener restoration", run: () => environment.service().notifications.listener.start() }]);
});

test("L: a lost submission response reconciles its committed UUID to Sent without a duplicate or automatic resubmission", { timeout: 120_000 }, async (t) => {
  const value = await participants(t); const { environment, tutor } = value; const current = await direct(value); const body = "A committed fictional message whose HTTP acknowledgement is lost.";
  const keys = new Set<string>(); let first = true; let committed = false;
  const pattern = `**/api/messaging/conversations/${current.id}/messages`;
  const handler = async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const input: unknown = route.request().postDataJSON(); assert(input && typeof input === "object" && "clientMessageId" in input && typeof input.clientMessageId === "string"); keys.add(input.clientMessageId);
    if (!first) return route.continue(); first = false;
    let response: APIResponse; try { response = await route.fetch({ timeout: 10_000 }); } catch { throw new Error("The real deliberately interrupted submission did not produce an HTTP response."); } try { assert.equal(response.status(), 201); committed = true; await route.abort("connectionfailed"); } finally { await response.dispose(); }
  };
  await tutor.page.route(pattern, handler);
  await withBrowserCleanup(async () => {
    await editor(tutor.page).fill(body); await authorizedDraft(tutor.page, body); await tutor.page.getByRole("button", { name: "Send reply", exact: true }).click();
    await until(() => committed, "The deliberately lost response never followed a real database commit."); await tutor.page.getByRole("alert").filter({ hasText: /^Message submission could not be confirmed\./ }).waitFor(); await authorizedDraft(tutor.page, body);
    await tutor.page.screenshot({ path: resolve(screenshots, "unconfirmed-desktop-1440.png") }); await tutor.page.setViewportSize({ width: 390, height: 844 }); await tutor.page.screenshot({ path: resolve(screenshots, "unconfirmed-mobile-390.png") }); await tutor.page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal((await stored(environment, current.id)).length, 2); assert.equal(tutor.statistics.sendRequests, 1);
    await prepareWorkspaceSnapshot(tutor, ""); await authorizedDraft(tutor.page, ""); assert.equal(tutor.statistics.sendRequests, 1, "Recovery automatically resubmitted an uncertain committed message.");
    const message = (await stored(environment, current.id)).at(-1)!; await status(tutor.page, message, "Sent"); assert.equal(keys.size, 1); assert.equal((await stored(environment, current.id)).length, 2); assert.equal(await bubble(tutor.page, message.id).count(), 1);
    const correlated = await environment.pool.query<{ matches: boolean }>('SELECT "clientMessageId"=$2 AS matches FROM message WHERE id=$1 AND "conversationId"=$3', [message.id, [...keys][0], current.id]); assert.equal(correlated.rows[0].matches, true, "Authoritative recovery cleared a draft without matching the original submitted UUID.");
    value.trace.phase = "lost-response-idempotent-reconciliation";
  }, [{ name: "lost send response interception", run: () => tutor.page.unroute(pattern, handler) }]);
});

test("M: a held authorised Read projection and an old enabled witness cannot resurrect withdrawn activity", { timeout: 150_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const message = await send(value, current, "An old authorised receipt response must remain fenced after opt-out.");
  let capturedRead = false;
  const freshBrowserResponses: { disclosureGeneration: string; emptyRead: boolean }[] = []; const parsing = new Set<Promise<void>>(); let observationFailure: unknown;
  const observe = (response: import("playwright-core").Response) => {
    if (new URL(response.url()).pathname !== "/api/messaging/receipts" || response.request().method() !== "POST" || response.status() !== 200) return;
    const task = bounded(response.json(), "The actual browser receipt-withdrawal response did not finish.").then((body: unknown) => { assert(isMessagingReceiptsResponse(body)); for (const item of body.items) if (item.conversationId === current.id) freshBrowserResponses.push({ disclosureGeneration: item.disclosureGeneration, emptyRead: item.read.length === 0 }); });
    parsing.add(task); void task.then(() => parsing.delete(task), (error: unknown) => { observationFailure ??= error; parsing.delete(task); });
  };
  tutor.page.on("response", observe);
  const held = await holdActual(tutor.page, "**/api/messaging/receipts", { method: "POST", status: 200, claim: (request) => { const input: unknown = request.postDataJSON(); return !!input && typeof input === "object" && "conversationIds" in input && Array.isArray(input.conversationIds) && input.conversationIds.includes(current.id); }, acceptResponse: async (response) => { const body: unknown = await response.json(); assert(isMessagingReceiptsResponse(body)); return body.items.some((item) => item.conversationId === current.id && covers(item.read, message.sequence)); }, inspect: async () => { capturedRead = true; } });
  await withBrowserCleanup(async () => {
    await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await held.wait(); assert(capturedRead, "The stale-response gate did not capture an actual authorised Read projection.");
    const old = (await fullPage(value, student, current)).witness; const other = await value.addMember("student"); await setReadSharing(environment, other, false);
    const withdrawn = await receiptProjection(value, tutor, current); assert.equal(withdrawn.read.length, 0, "Opt-out failed to withdraw current Read metadata.");
    await until(() => { if (observationFailure) throw observationFailure; return freshBrowserResponses.some((response) => response.emptyRead && response.disclosureGeneration === withdrawn.disclosureGeneration); }, "The sender browser did not receive its fresh withdrawn disclosure generation while the old Read response was still held."); await frames(tutor.page); await status(tutor.page, message, "Delivered"); await noRead(tutor.page, message);
    held.release(); await held.completed(); await status(tutor.page, message, "Delivered"); await noRead(tutor.page, message);
    await setReadSharing(environment, other, true); const response = await acknowledge(value, student, current, [old], message.sequence); assert.equal(response.status(), 200);
    assert.equal((await receiptProjection(value, tutor, current)).read.length, 0); await noRead(tutor.page, message); value.trace.phase = "withdrawn-stale-response-and-witness-fenced";
  }, [{ name: "old actual Read projection", run: () => held.dispose() }, { name: "browser withdrawal response observer", run: async () => { tutor.page.off("response", observe); await bounded(Promise.all([...parsing]), "Receipt withdrawal response parsers did not settle."); if (observationFailure) throw observationFailure; } }]);
});

test("N: one thousand partial-history messages and a large inbox keep exact disjoint delivery coverage and bounded requests", { timeout: 360_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value;
  for (const member of [student, tutor]) { await member.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await member.page.waitForURL(/\/dashboard$/); }
  const inboxIds = [];
  for (let index = 0; index < 330; index++) inboxIds.push((await value.repository.createConversation(value.studentActor, { tutorUserId: environment.members.tutor.userId, subject: `Receipt inbox ${String(index).padStart(3, "0")}`, initialMessage: "A fictional bounded inbox example.", clientMessageId: randomUUID() })).conversation.id);
  const subject = "One thousand exact receipt ranges"; const saved = await value.repository.createConversation(value.studentActor, { tutorUserId: environment.members.tutor.userId, subject, initialMessage: "A fictional history range origin.", clientMessageId: randomUUID() }); const current = { id: saved.conversation.id, subject };
  for (let index = 0; index < 1_000; index++) await value.repository.sendMessage(value.tutorActor, { conversationId: current.id, body: `Exact coverage message ${index + 1}: ½ + ½ = 1 🙂`, clientMessageId: randomUUID() });
  await select(tutor, current); await select(student, current);
  const persisted = await stored(environment, current.id); const initial = await orderedHistory(student.page); assert(initial.length <= 100); assert(BigInt(initial[0].sequence) > BigInt(1));
  await until(() => delivered(environment, current.id, environment.members.student.userId, persisted.at(-1)!.sequence), "The actual latest body page was not acknowledged.");
  assert.equal(await delivered(environment, current.id, environment.members.student.userId, "2"), false, "A latest-page delivery proof incorrectly filled the unloaded earlier gap.");
  const union = new Set(initial.map((message) => message.id)); let pageLoads = 0;
  while (await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).count()) {
    assert(pageLoads++ < 25, "The bounded history walk did not terminate."); const before = (await orderedHistory(student.page))[0].sequence;
    await student.page.getByRole("button", { name: "Load earlier messages", exact: true }).click();
    await until(async () => { if (await student.page.locator("[data-message-id]").count() === 0) return false; return BigInt((await orderedHistory(student.page))[0].sequence) < BigInt(before); }, "A real earlier receipt page failed to advance.");
    const page = await orderedHistory(student.page); assert(page.length <= 300); for (const message of page) union.add(message.id);
  }
  assert.equal(union.size, persisted.length); for (const message of persisted) assert(union.has(message.id));
  await until(() => delivered(environment, current.id, environment.members.student.userId, "2"), "The genuinely loaded older incoming body did not acquire delivery coverage.");
  const projection = await receiptProjection(value, tutor, current, "2", "301"); assert(covers(projection.delivered, "2") && covers(projection.delivered, "301")); assert.equal(projection.read.length, 0);
  const stats = value.probes[0].summary(); assert(stats.invalidBodies === 0 && stats.invalidMetadata === 0); assert(stats.delivery <= pageLoads + 4 && stats.maximumDeliveryActive === 1, "Body application generated unbounded or concurrent delivery acknowledgements."); assert(stats.maximumMetadataBatch <= 50 && stats.metadataRequests <= pageLoads * 3 + 20, "Receipt projection became a per-message HTTP request loop."); assert((await student.page.getByRole("list", { name: "Conversations", exact: true }).locator("button[data-conversation-id]").count()) <= 300);
  assert.equal(inboxIds.length, 330); value.trace.details = { historyMessages: persisted.length, visitedIds: union.size, maximumRetainedMessages: 300, pageLoads, deliveryRequests: stats.delivery, inboxFixture: inboxIds.length }; value.trace.phase = "exact-bounded-history-coverage";
});

test("O: real sign-out and account switching reject a delayed old-account receipt response and erase private cached state", { timeout: 150_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const current = await direct(value); await setReadSharing(environment, student, true);
  const draft = "A private old-account draft must never appear for an unrelated member."; await editor(tutor.page).fill(draft); await authorizedDraft(tutor.page, draft);
  const message = await send(value, current, "An old account's fictional body and receipt must leave together.");
  const held = await holdActual(tutor.page, "**/api/messaging/receipts", { method: "POST", status: 200, acceptResponse: async (response) => { const body: unknown = await response.json(); assert(isMessagingReceiptsResponse(body)); return body.items.some((item) => item.conversationId === current.id && covers(item.read, message.sequence)); } });
  await withBrowserCleanup(async () => {
    await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, message.sequence); await held.wait();
    await environment.signOutThroughUi(tutor.page); await environment.authenticate(tutor.page, "unrelated");
    await absentConversation(tutor.page, current.id, current.subject, "An old account's fictional body and receipt must leave together.", draft); await draftAbsent(tutor.page, [draft]); assert.equal(await bubble(tutor.page, message.id).count(), 0);
    held.release(); await held.completed(); await frames(tutor.page);
    await absentConversation(tutor.page, current.id, current.subject, "An old account's fictional body and receipt must leave together.", draft); assert.equal(await bubble(tutor.page, message.id).count(), 0);
    await tutor.page.locator("header").getByRole("link", { name: /^Messages/ }).click(); await recoveryReady(tutor); assert.equal(await bubble(tutor.page, message.id).count(), 0); assert.equal(await conversationRow(tutor.page, current.id).count(), 0); assert.equal(new URL(tutor.page.url()).searchParams.get("conversation"), null);
    value.trace.phase = "old-account-receipts-and-cache-erased";
  }, [{ name: "old-account receipt response", run: () => held.dispose() }, { name: "receipt expected account restoration", run: () => environment.restoreAccount(tutor.page, "tutor") }]);
});

test("P: accessible receipt states coexist with long Unicode bodies, drafts, typing and presence at every supported width", { timeout: 180_000 }, async (t) => {
  const value = await participants(t); const { environment, student, tutor } = value; const subject = "Fictional accessible receipt layout ".repeat(5).slice(0, 150); assert.equal([...subject].length, 150); const current = await direct(value, subject); await setReadSharing(environment, student, true);
  const seen = await send(value, current, "A concise fictional message with a visible Read label."); await select(student, current); await settledRead(environment, current.id, environment.members.student.userId, seen.sequence); await status(tutor.page, seen, "Read");
  const presence = await patchPrivacy(environment, student, { shareOnlinePresence: true }); assert.equal(presence.status(), 200); await prepareWorkspaceSnapshot(student, "");
  await until(async () => await tutor.page.locator(`[data-presence-participant-id="${environment.members.student.userId}"][data-presence-status="online"]`).filter({ visible: true }).count() > 0, "Authorised presence did not coexist with the read indicator.");
  const typingBefore = await tutor.page.getByRole("status", { name: "Typing activity", exact: true }).boundingBox(); assert(typingBefore);
  await editor(student.page).fill("A genuine fictional typing draft."); await authorizedDraft(student.page, "A genuine fictional typing draft.");
  await until(async () => (await tutor.page.getByRole("status", { name: "Typing activity", exact: true }).innerText()).includes("is typing"), "Real typing did not coexist with receipt labels.");
  const typingAfter = await tutor.page.getByRole("status", { name: "Typing activity", exact: true }).boundingBox(); assert(typingAfter); assert.equal(typingAfter.height, typingBefore.height);
  const longBody = "½🙂界".repeat(3333) + "x"; assert.equal([...longBody].length, 10_000); const long = await send(value, current, longBody); await status(tutor.page, long, "Delivered"); await noRead(tutor.page, long);
  await student.page.locator("header").getByRole("link", { name: "Dashboard", exact: true }).click(); await student.page.waitForURL(/\/dashboard$/);
  const sent = await send(value, current, "This final fictional message has not been retrieved by the Dashboard recipient."); await status(tutor.page, sent, "Sent");
  const draft = "Unicode receipt draft 🙂\n" + "界½🙂".repeat(3310); assert([...draft].length <= 10_000); const keep = await retainDraftState(tutor.page, draft);
  const geometry: Record<string, unknown>[] = []; value.trace.phase = "direct-status-geometry"; value.trace.details = { geometry };
  for (const width of [320, 375, 390, 768, 1024, 1440]) {
    await tutor.page.setViewportSize({ width, height: width < 768 ? 844 : 1000 }); await frames(tutor.page); await bottom(tutor.page); await authorizedDraft(tutor.page, draft); await keep();
    const measure = await tutor.page.evaluate(() => {
      const history = document.querySelector<HTMLElement>('[aria-label="Message history"]'); const reply = document.querySelector<HTMLFormElement>('form[aria-label="Reply"]'); const send = reply?.querySelector<HTMLButtonElement>('button[type="submit"]'); const typing = document.querySelector<HTMLElement>('[aria-label="Typing activity"]');
      const historyBox = history?.getBoundingClientRect(); const replyBox = reply?.getBoundingClientRect(); const sendBox = send?.getBoundingClientRect(); const typingBox = typing?.getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth,
        history: historyBox ? { x: historyBox.x, y: historyBox.y, width: historyBox.width, height: historyBox.height, bottom: historyBox.bottom } : null,
        reply: replyBox ? { x: replyBox.x, y: replyBox.y, width: replyBox.width, height: replyBox.height, bottom: replyBox.bottom } : null,
        send: sendBox ? { x: sendBox.x, y: sendBox.y, width: sendBox.width, height: sendBox.height, bottom: sendBox.bottom } : null,
        typing: typingBox ? { x: typingBox.x, y: typingBox.y, width: typingBox.width, height: typingBox.height, bottom: typingBox.bottom } : null };
    });
    geometry.push(measure); await tutor.page.screenshot({ path: resolve(screenshots, `statuses-and-unicode-${width}.png`) });
    assert(!measure.overflow && measure.send && measure.send.bottom <= measure.height + 1 && measure.send.x >= 0 && measure.send.x + measure.send.width <= width + 1); assert(measure.history && measure.history.height > 0); if (width === 390) assert(measure.history.height >= 120);
    assert.equal(await bubble(tutor.page, long.id).locator('[data-message-content]').innerText(), longBody); assert.equal(await bubble(tutor.page, sent.id).getByText("Sent", { exact: true }).count(), 1); assert.equal(await bubble(tutor.page, long.id).getByText("Delivered", { exact: true }).count(), 1); assert.equal(await bubble(tutor.page, seen.id).getByText("Read", { exact: true }).count(), 1);
    assert.equal(await bubble(tutor.page, sent.id).getByText("Sent", { exact: true }).locator("button,a,[tabindex]").count(), 0); assert.equal(await tutor.page.getByRole("heading", { name: subject, exact: true }).textContent(), subject);
    const footer = await bubble(tutor.page, long.id).evaluate((node) => { const body = node.querySelector<HTMLElement>("[data-message-content]"); const time = node.querySelector("time"); const receipt = node.querySelector<HTMLElement>('[data-message-status="delivered"]'); const footer = time?.parentElement; if (!body || !footer || !receipt) return null; return { bodyBottom: body.getBoundingClientRect().bottom, footerTop: footer.getBoundingClientRect().top, focusable: receipt.tabIndex >= 0 || !!receipt.querySelector("button,a,[tabindex]"), accessible: receipt.getAttribute("aria-label") === "Delivered", iconHidden: receipt.querySelector("svg")?.getAttribute("aria-hidden") === "true" }; });
    assert(footer && footer.footerTop >= footer.bodyBottom && !footer.focusable && footer.accessible && footer.iconHidden, "Receipt icons overlap the message body or introduce a focus stop/inaccessible icon.");
  }
  assert.equal(tutor.statistics.sendRequests, 0); assert.equal((await stored(environment, current.id)).length, 4); assert(environment.privacy.minimalEvents && environment.privacy.cookieFree); value.trace.details = { geometry, typingSlotStable: typingBefore.height === typingAfter.height, subjectCodePoints: [...subject].length, bodyCodePoints: [...longBody].length }; value.trace.phase = "six-width-accessible-statuses";
});
