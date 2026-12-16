import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
import { createAccountPrivacyRepository, AccountPrivacyError } from "../../src/lib/account-privacy/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createMessagingReceipts } from "../../src/lib/messaging/receipts.js";
import { createReceiptProofCodec } from "../../src/lib/messaging/receipt-proof.js";
import { createMessagingApi } from "../../src/lib/messaging/api.js";
import { createAccountPrivacyApi } from "../../src/lib/account-privacy/api.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { isMessagingReceiptsResponse } from "../../shared/messaging-receipts.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";
import { withBrowserCleanup } from "../browser/browser-test-cleanup.js";

async function receiptFixture(t: Parameters<typeof messagingFixture>[0], count = 3) {
  const fixture = await messagingFixture(t), student = await seedMessagingMember(fixture.pool), tutor = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const codec = createReceiptProofCodec("fictional-disposable-receipt-proof-secret");
  const repository = createMessagingRepository(fixture.pool, { receiptProofCodec: codec }), views = createMessagingViews(fixture.pool, { receiptProofCodec: codec }), receipts = createMessagingReceipts(fixture.pool, codec), privacy = createAccountPrivacyRepository(fixture.pool);
  const created = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional receipt body fixture", initialMessage: "Fictional message 1", clientMessageId: randomUUID() });
  const id = created.conversation.id;
  for (let sequence = 2; sequence <= count; sequence++) await repository.sendMessage(studentActor, { conversationId: id, body: `Fictional message ${sequence}`, clientMessageId: randomUUID() });
  return { ...fixture, student, tutor, studentActor, tutorActor, id, codec, repository, views, receipts, privacy,
    proof: async (afterSequence = "0", limit = 100) => { const page = await views.listMessages(tutorActor, id, { afterSequence, limit, includeReceipts: true }); assert(page.receiptProof); return page.receiptProof; },
    projection: async () => { const result = await receipts.projection(studentActor, { conversationIds: [id], window: { conversationId: id, fromSequence: "1", toSequence: "300" } }); assert(isMessagingReceiptsResponse(result)); return result.items[0]; },
  };
}
const invalidInput = (error: unknown) => error instanceof MessagingError && error.code === "INVALID_INPUT";
const interval = (fromSequence: string, toSequence = fromSequence) => ({ fromSequence, toSequence });

test("receipt migration defaults, shared privacy CAS and independent consent generations preserve existing presence", async (t) => {
  const fixture = await messagingFixture(t), student = await seedMessagingMember(fixture.pool);
  const actor = await messagingActorFor(student), privacy = createAccountPrivacyRepository(fixture.pool);
  assert.deepEqual(await privacy.get(actor), { eligible: true, shareOnlinePresence: false, version: "0" });
  assert.deepEqual(await privacy.getV2(actor), { eligible: true, shareOnlinePresence: false, sendReadReceipts: false, version: "0" });
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM account_presence_preference")).rows[0].count, 0);
  assert.deepEqual(await privacy.updateV2(actor, { sendReadReceipts: true, version: "0" }), { eligible: true, shareOnlinePresence: false, sendReadReceipts: true, version: "1" });
  assert.deepEqual(await privacy.update(actor, { shareOnlinePresence: true, version: "1" }), { eligible: true, shareOnlinePresence: true, version: "2" });
  assert.deepEqual(await privacy.getV2(actor), { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, version: "2" });
  assert.equal((await fixture.pool.query('SELECT "readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0].generation, "1");
  await privacy.updateV2(actor, { sendReadReceipts: false, version: "2" });
  assert.deepEqual(await privacy.getV2(actor), { eligible: true, shareOnlinePresence: true, sendReadReceipts: false, version: "3" });
  await assert.rejects(privacy.update(actor, { shareOnlinePresence: false, version: "2" }), (error: unknown) => error instanceof AccountPrivacyError && error.status === 409);
  const concurrent = await Promise.allSettled([privacy.updateV2(actor, { sendReadReceipts: true, version: "3" }), privacy.update(actor, { shareOnlinePresence: false, version: "3" })]);
  assert.equal(concurrent.filter((value) => value.status === "fulfilled").length, 1);
  assert(concurrent.some((value) => value.status === "rejected" && value.reason instanceof AccountPrivacyError && value.reason.status === 409));
  const minor = await seedMessagingMember(fixture.pool, { ageCategory: "under_18" });
  await assert.rejects(privacy.updateV2(await messagingActorFor(minor), { sendReadReceipts: true, version: "0" }), (error: unknown) => error instanceof AccountPrivacyError && error.status === 403);
  assert.deepEqual(await privacy.getV2(await messagingActorFor(minor)), { eligible: false, shareOnlinePresence: false, sendReadReceipts: false, version: "0" });
});

test("receipt policy generations survive reply-only revoke/restore without changing private reads, ordering or archives", async (t) => {
  const fixture = await messagingFixture(t), student = await seedMessagingMember(fixture.pool), tutor = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student), repository = createMessagingRepository(fixture.pool);
  const conversation = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Fictional receipt policy fixture", initialMessage: "An immutable fictional message.", clientMessageId: randomUUID() })).conversation.id;
  const state = async () => (await fixture.pool.query('SELECT "receiptPolicyGeneration"::text AS generation,"receiptRevision"::text AS revision,"updatedAt"::text,"lastMessageAt"::text FROM conversation WHERE id=$1', [conversation])).rows[0];
  const initial = await state();
  await repository.advanceReadPosition(actor, { conversationId: conversation, sequence: "1" });
  await repository.archiveConversation(actor, { conversationId: conversation, archived: true });
  assert.deepEqual(await state(), initial);
  await repository.blockUser(actor, tutor.userId); const blocked = await state(); assert(BigInt(blocked.generation) > BigInt(initial.generation));
  await repository.blockUser(actor, tutor.userId); assert.deepEqual(await state(), blocked);
  await repository.unblockUser(actor, tutor.userId); const restored = await state(); assert(BigInt(restored.generation) > BigInt(blocked.generation));
  await fixture.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [conversation]); const closed = await state(); assert(BigInt(closed.generation) > BigInt(restored.generation));
  await fixture.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [conversation]); const reopened = await state(); assert(BigInt(reopened.generation) > BigInt(closed.generation));
  assert.equal(reopened.updatedAt, initial.updatedAt); assert.equal(reopened.lastMessageAt, initial.lastMessageAt);
  const participant = (await fixture.pool.query('SELECT "lastReadSequence"::text AS sequence,"archivedAt" IS NOT NULL AS archived,"readAccessGeneration"::text AS generation FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [conversation, student.identityId])).rows[0];
  assert.deepEqual(participant, { sequence: "1", archived: true, generation: "0" });
});

test("full body retrieval is read-only; delivery proves only exact loaded coverage and idempotently commits one compact row", async (t) => {
  const f = await receiptFixture(t, 6);
  const before = (await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.student.userId])).rows[0];
  const legacy = await f.views.listMessages(f.tutorActor, f.id, { limit: 2 });
  assert.equal(Object.hasOwn(legacy, "receiptProof"), false); assert.equal(Object.hasOwn(legacy.items[0], "clientMessageId"), false);
  const page = await f.views.listMessages(f.tutorActor, f.id, { limit: 2, includeReceipts: true }); assert(page.receiptProof);
  assert.deepEqual(page.items.map((message) => message.sequence), ["5", "6"]);
  assert(page.items.every((message) => !Object.hasOwn(message, "clientMessageId")));
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM conversation_receipt")).rows[0].count, 0);
  assert.deepEqual((await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.student.userId])).rows[0], before);
  assert.equal((await f.projection()).latestOutgoing?.status, "sent");
  const saved = await f.receipts.acknowledge(f.tutorActor, f.id, [page.receiptProof]);
  const projected = await f.projection(); assert.deepEqual(projected.delivered, [interval("5", "6")]); assert.deepEqual(projected.read, []); assert.equal(projected.latestOutgoing?.status, "delivered");
  const persisted = async () => JSON.stringify((await f.pool.query('SELECT * FROM conversation_receipt WHERE "conversationId"=$1', [f.id])).rows);
  const state = await persisted(), head = (await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.student.userId])).rows[0];
  assert.deepEqual(await f.receipts.acknowledge(f.tutorActor, f.id, [page.receiptProof, page.receiptProof]), saved);
  assert.equal(await persisted(), state); assert.deepEqual((await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.student.userId])).rows[0], head);
  const earlier = await f.views.listMessages(f.tutorActor, f.id, { limit: 2, beforeSequence: "3", includeReceipts: true }); assert(earlier.receiptProof);
  await f.receipts.acknowledge(f.tutorActor, f.id, [earlier.receiptProof]);
  assert.deepEqual((await f.projection()).delivered, [interval("1", "2"), interval("5", "6")]);
  const own = await f.views.listMessages(f.studentActor, f.id, { limit: 2, includeReceipts: true }); assert(own.items.every((message) => typeof message.clientMessageId === "string"));
  const summary = await f.views.getConversation(f.studentActor, f.id, true); assert.equal(summary.preview?.messageId, own.items.at(-1)?.id); assert.equal(summary.preview?.sequence, "6");
  assert.equal(Object.hasOwn((await f.views.getConversation(f.studentActor, f.id)).preview!, "messageId"), false);
});

test("forged, future, cross-session, cross-user and expired-session body proofs cannot create delivery evidence", async (t) => {
  const f = await receiptFixture(t), proof = await f.proof();
  await assert.rejects(f.receipts.acknowledge(f.tutorActor, f.id, [{ ...proof, fromSequence: "1", toSequence: "4" }]), invalidInput);
  const parts = proof.proof.split("."); parts[2] = `${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
  await assert.rejects(f.receipts.acknowledge(f.tutorActor, f.id, [{ ...proof, proof: parts.join(".") }]), invalidInput);
  await assert.rejects(f.receipts.acknowledge(f.studentActor, f.id, [proof]), invalidInput);
  const sessionId = randomUUID(); await f.pool.query('INSERT INTO session(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',clock_timestamp())', [sessionId, f.tutor.userId, randomUUID()]);
  await assert.rejects(f.receipts.acknowledge(await messagingActorFor({ ...f.tutor, sessionId }), f.id, [proof]), invalidInput);
  const unknown = await seedMessagingMember(f.pool); await assert.rejects(f.receipts.acknowledge(await messagingActorFor(unknown), f.id, [proof]), (error: unknown) => error instanceof MessagingError && error.code === "NOT_AUTHORIZED");
  await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [f.tutor.sessionId]);
  await assert.rejects(f.receipts.acknowledge(f.tutorActor, f.id, [proof]), (error: unknown) => error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED");
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM conversation_receipt")).rows[0].count, 0);
});

test("disabled private history never becomes public retrospectively when read sharing is enabled", async (t) => {
  const f = await receiptFixture(t, 20), disabledProof = await f.proof();
  const peerHead = async () => (await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.student.userId])).rows[0];
  const before = await peerHead();
  assert.equal(await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "20", proofs: [disabledProof] }), "20");
  assert.deepEqual(await peerHead(), before); assert.deepEqual((await f.projection()).read, []); assert.deepEqual((await f.projection()).delivered, []);
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
  for (const sequence of [21, 22]) await f.repository.sendMessage(f.studentActor, { conversationId: f.id, body: `Fictional message ${sequence}`, clientMessageId: randomUUID() });
  const enabledProof = await f.proof("20");
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "22", proofs: [enabledProof] });
  assert.deepEqual((await f.projection()).read, [interval("21", "22")]); assert.deepEqual((await f.projection()).delivered, [interval("21", "22")]);
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: false, version: "1" }); assert.deepEqual((await f.projection()).read, []);
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "2" }); assert.deepEqual((await f.projection()).read, []);
  const current = await f.proof(); await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "22", proofs: [current] });
  assert.deepEqual((await f.projection()).read, [], "A no-op private cursor cannot re-disclose earlier history.");
});

test("OFF-request and old-ON request witnesses remain private across another device enabling or toggling consent", async (t) => {
  const f = await receiptFixture(t, 4), disabled = await f.proof();
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "2", proofs: [{ ...disabled, toSequence: "2" }] });
  assert.deepEqual((await f.projection()).read, []); assert.deepEqual((await f.projection()).delivered, []);
  const oldEnabled = await f.proof("2");
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: false, version: "1" });
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "2" });
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "4", proofs: [oldEnabled] });
  assert.deepEqual((await f.projection()).read, []); assert.deepEqual((await f.projection()).delivered, []);
  const participant = (await f.pool.query('SELECT "lastReadSequence"::text AS sequence FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.tutor.identityId])).rows[0]; assert.equal(participant.sequence, "4");
});

test("read proof coverage clips private advancement and implies delivery without filling unseen gaps", async (t) => {
  const f = await receiptFixture(t, 8); await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
  const proof = await f.proof("5");
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "7", proofs: [proof] });
  assert.deepEqual((await f.projection()).read, [interval("6", "7")]); assert.deepEqual((await f.projection()).delivered, [interval("6", "7")]);
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "8" });
  assert.deepEqual((await f.projection()).read, [interval("6", "7")]);
  assert.deepEqual(await f.repository.getUnreadCounts(f.tutorActor), { unreadMessages: "0", unreadConversations: "0" });
});

test("block, closure, membership and eligibility loss retire old receipts and proof scopes while preserving historical private reads", async (t) => {
  const f = await receiptFixture(t), proof = await f.proof(); await f.receipts.acknowledge(f.tutorActor, f.id, [proof]);
  const originalGeneration = (await f.projection()).policyGeneration;
  await f.repository.blockUser(f.studentActor, f.tutor.userId); assert.equal((await f.projection()).available, false);
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "1", proofs: [proof] });
  await f.repository.unblockUser(f.studentActor, f.tutor.userId); assert.deepEqual((await f.projection()).delivered, []);
  assert(BigInt((await f.projection()).policyGeneration) > BigInt(originalGeneration));
  await assert.rejects(f.receipts.acknowledge(f.tutorActor, f.id, [proof]), invalidInput);
  await f.receipts.acknowledge(f.tutorActor, f.id, [await f.proof()]);
  await f.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [f.id]); assert.equal((await f.projection()).available, false);
  await f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [f.id]); assert.deepEqual((await f.projection()).delivered, []);
  await f.pool.query("UPDATE messaging_profile SET \"messagingStatus\"='restricted' WHERE \"userId\"=$1", [f.tutor.userId]); assert.equal((await f.projection()).available, false);
  await f.pool.query("UPDATE messaging_profile SET \"messagingStatus\"='enabled' WHERE \"userId\"=$1", [f.tutor.userId]); assert.deepEqual((await f.projection()).delivered, []);
});

test("receipt projection batches authorized and unavailable IDs without disclosing metadata or cross-conversation coverage", async (t) => {
  const f = await receiptFixture(t), unknown = randomUUID(), outsider = await seedMessagingMember(f.pool), ownProof = await f.proof();
  await f.receipts.acknowledge(f.tutorActor, f.id, [ownProof]);
  const response = await f.receipts.projection(f.studentActor, { conversationIds: [unknown, f.id] });
  assert.deepEqual(response.items[0], { conversationId: unknown, available: false, revision: "0", policyGeneration: "0", disclosureGeneration: "0", delivered: [], read: [], latestOutgoing: null });
  assert.deepEqual(response.items[1].delivered, []); assert.equal(response.items[1].latestOutgoing?.status, "delivered");
  assert.deepEqual(await f.receipts.projection(await messagingActorFor(outsider), { conversationIds: [f.id] }), { items: [{ ...response.items[0], conversationId: f.id }] });
  await assert.rejects(f.receipts.projection(f.studentActor, { conversationIds: [f.id, f.id] }), invalidInput);
  await assert.rejects(f.receipts.projection(f.studentActor, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "1", toSequence: "301" } }), invalidInput);
});

test("under-18 and supervised bodies never issue public receipt proofs or create receipt activity", async (t) => {
  const f = await receiptFixture(t), minor = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
  await linkGuardian(f.pool, guardian, minor);
  const created = await f.repository.createConversation(await messagingActorFor(minor), { tutorUserId: f.tutor.userId, guardianUserId: guardian.userId, subject: "Fictional supervised receipt fixture", initialMessage: "No public receipt for this message", clientMessageId: randomUUID() });
  const page = await f.views.listMessages(f.tutorActor, created.conversation.id, { limit: 10, includeReceipts: true });
  assert.equal(Object.hasOwn(page, "receiptProof"), false);
  assert.equal((await f.receipts.projection(f.tutorActor, { conversationIds: [created.conversation.id] })).items[0].available, false);
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: created.conversation.id, sequence: "1" });
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM conversation_receipt WHERE "conversationId"=$1', [created.conversation.id])).rows[0].count, 0);
});

test("receipt HTTP guards preserve private no-store responses, exact bounded inputs, origin, actor and independent rates", async (t) => {
  const f = await receiptFixture(t), origin = "http://localhost:3000";
  let allowed = true;
  const api = createMessagingApi({ getService: async () => ({ actor: f.tutorActor, repository: f.repository, views: { ...f.views, rateLimit: async () => ({ allowed, retryAfter: 11 }) }, receipts: f.receipts }), trustedOrigins: () => [origin] });
  const request = (method: string, body?: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/messaging/receipts`, { method, headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const assertResponse = async (response: Response, status: number) => { assert.equal(response.status, status); assert.equal(response.headers.get("cache-control"), "no-store"); const value = await response.json(); assert.doesNotMatch(JSON.stringify(value), /identityId|readReceiptGeneration|lastReadSequence|sessionId|email|body|subject/); return value; };
  const proof = await f.proof();
  await assertResponse(await api.delivery(request("PATCH", { proofs: [proof] }, { origin: "https://untrusted.example" }), f.id), 403);
  await assertResponse(await api.delivery(request("PATCH", { proofs: [proof] }, { "content-type": "text/plain" }), f.id), 415);
  await assertResponse(await api.delivery(request("PATCH", { proofs: [proof] }, { "X-Messaging-Expected-User": f.student.userId, "X-Messaging-Expected-Session": f.student.sessionId }), f.id), 401);
  for (const body of [{ proofs: [] }, { proofs: Array(9).fill(proof) }, { proofs: [proof], userId: f.student.userId }, { sequence: "3" }]) await assertResponse(await api.delivery(request("PATCH", body), f.id), 400);
  for (const body of [{ conversationIds: Array.from({ length: 51 }, () => randomUUID()) }, { conversationIds: [f.id, f.id] }, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "1", toSequence: "301" } }, { conversationIds: [f.id], lastReadSequence: "1" }]) await assertResponse(await api.receipts(request("POST", body)), 400);
  allowed = false; const limited = await api.delivery(request("PATCH", { proofs: [proof] }), f.id); assert.equal(limited.headers.get("retry-after"), "11"); await assertResponse(limited, 429);
  allowed = true; await assertResponse(await api.delivery(request("PATCH", { proofs: [proof] }), f.id), 200);
  await assertResponse(await api.receipts(request("POST", { conversationIds: [f.id] })), 200);
  const history = await api.messages(new Request(`${origin}/api/messaging/conversations/${f.id}/messages`, { headers: { "X-Messaging-Receipts": "1" } }), f.id); const page = await history.json(); assert.equal(history.status, 200); assert.equal(typeof page.receiptProof.proof, "string");
  assert.equal((await api.messages(new Request(`${origin}/api/messaging/conversations/${f.id}/messages`, { headers: { "X-Messaging-Receipts": "2" } }), f.id)).status, 400);
});

test("privacy v2 negotiation preserves strict v1 payloads and independent preferences through real HTTP CAS", async (t) => {
  const f = await receiptFixture(t), origin = "http://localhost:3000";
  const api = createAccountPrivacyApi({ getService: async () => ({ actor: f.tutorActor, repository: f.privacy }), trustedOrigins: () => [origin] });
  const request = (method: string, body?: unknown, version?: string) => new Request(`${origin}/api/account/privacy`, { method, headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...(version ? { "X-Account-Privacy-Version": version } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.deepEqual(await (await api.get(request("GET"))).json(), { eligible: true, shareOnlinePresence: false, version: "0" });
  assert.deepEqual(await (await api.get(request("GET", undefined, "2"))).json(), { eligible: true, shareOnlinePresence: false, sendReadReceipts: false, version: "0" });
  assert.equal((await api.patch(request("PATCH", { sendReadReceipts: true, version: "0" }))).status, 400);
  const read = await api.patch(request("PATCH", { sendReadReceipts: true, version: "0" }, "2")); assert.equal(read.status, 200); assert.deepEqual(await read.json(), { eligible: true, shareOnlinePresence: false, sendReadReceipts: true, version: "1" });
  assert.equal((await api.patch(request("PATCH", { shareOnlinePresence: true, version: "0" }))).status, 409);
  assert.deepEqual(await (await api.patch(request("PATCH", { shareOnlinePresence: true, version: "1" }))).json(), { eligible: true, shareOnlinePresence: true, version: "2" });
  assert.deepEqual(await (await api.get(request("GET", undefined, "2"))).json(), { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, version: "2" });
  assert.equal((await api.patch(request("PATCH", { version: "2" }, "2"))).status, 400); assert.equal((await api.get(request("GET", undefined, "3"))).status, 400);
});

test("failed delivery and public-read transactions roll back receipt rows, private cursors, revisions and journal entries together", async (t) => {
  const f = await receiptFixture(t); await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" }); const proof = await f.proof();
  const snapshot = async () => JSON.stringify(await Promise.all(["conversation_receipt", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change"].map(async (table) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS rows FROM ${table} row`)).rows[0].rows)));
  const before = await snapshot();
  const failing = { async connect() { const client = await f.pool.connect(); return new Proxy(client, { get(target, key) { if (key === "query") return (text: unknown, ...args: unknown[]) => { if (typeof text === "string" && text.includes("SELECT messaging_append_receipt_sync_change")) return Promise.reject(new Error("Controlled receipt journal failure")); return Reflect.apply(target.query, target, [text, ...args]); }; const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value; } }) as PoolClient; } };
  await assert.rejects(createMessagingReceipts(failing, f.codec).acknowledge(f.tutorActor, f.id, [proof]), (error: unknown) => error instanceof MessagingError && error.code === "UNAVAILABLE"); assert.equal(await snapshot(), before);
  await assert.rejects(createMessagingRepository(failing, { receiptProofCodec: f.codec }).advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "3", proofs: [proof] }), (error: unknown) => error instanceof MessagingError && error.code === "UNAVAILABLE"); assert.equal(await snapshot(), before);
});

test("concurrent device acknowledgements merge exact ranges and a consent writer cannot race past an acknowledged private read", async (t) => {
  const f = await receiptFixture(t, 6), sessionId = randomUUID();
  await f.pool.query('INSERT INTO session(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',clock_timestamp())', [sessionId, f.tutor.userId, randomUUID()]);
  const other = await messagingActorFor({ ...f.tutor, sessionId }), first = await f.proof("0", 2), secondPage = await f.views.listMessages(other, f.id, { afterSequence: "4", limit: 2, includeReceipts: true }); assert(secondPage.receiptProof);
  await Promise.all([f.receipts.acknowledge(f.tutorActor, f.id, [first]), f.receipts.acknowledge(other, f.id, [secondPage.receiptProof])]);
  assert.deepEqual((await f.projection()).delivered, [interval("1", "2"), interval("5", "6")]);
  const offProof = await f.proof();
  await Promise.all([f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "6", proofs: [offProof] }), f.privacy.updateV2(other, { sendReadReceipts: true, version: "0" })]);
  assert.deepEqual((await f.projection()).read, []); assert.deepEqual(await f.repository.getUnreadCounts(f.tutorActor), { unreadMessages: "0", unreadConversations: "0" });
});

test("bounded receipt fragmentation retains confirmed gaps and valid private advancement without inventing new evidence", async (t) => {
  const f = await receiptFixture(t, 1);
  const client = await f.pool.connect();
  try { await client.query("BEGIN"); await client.query('UPDATE conversation SET "nextMessageSequence"=515 WHERE id=$1', [f.id]); await client.query('INSERT INTO message("conversationId","senderIdentityId",sequence,body,"clientMessageId") VALUES($1,$2,514,\'Fictional separated body\',$3)', [f.id, f.student.identityId, randomUUID()]); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  const fragments = `{${Array.from({ length: 256 }, (_, index) => `[${index * 2 + 1},${index * 2 + 2})`).join(",")}}`;
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
  await f.pool.query('INSERT INTO conversation_receipt("conversationId","identityId","policyGeneration","deliveredRanges","readReceiptGeneration","readRanges") SELECT id,$2,"receiptPolicyGeneration",$3::int8multirange,1,$3::int8multirange FROM conversation WHERE id=$1', [f.id, f.tutor.identityId, fragments]);
  const proof = await f.proof("513");
  const before = (await f.pool.query('SELECT "deliveredRanges"::text AS delivered,"readRanges"::text AS read FROM conversation_receipt WHERE "conversationId"=$1', [f.id])).rows[0];
  await f.receipts.acknowledge(f.tutorActor, f.id, [proof]);
  await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "514", proofs: [proof] });
  assert.deepEqual((await f.pool.query('SELECT "deliveredRanges"::text AS delivered,"readRanges"::text AS read FROM conversation_receipt WHERE "conversationId"=$1', [f.id])).rows[0], before);
  assert.equal((await f.pool.query('SELECT "lastReadSequence"::text AS sequence FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.tutor.identityId])).rows[0].sequence, "514");
  assert.equal((await f.pool.query('SELECT messaging_receipt_range_count("deliveredRanges") AS count FROM conversation_receipt WHERE "conversationId"=$1', [f.id])).rows[0].count, 256);
});

test("migration014 upgrades populated013 without changing business state, presence preferences, private cursors or recovery positions", async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false }), directory = resolve(__dirname, "../../db/migrations");
  for (const name of (await readdir(directory)).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name) && name >= "006" && name < "014").sort()) await f.pool.query(await readFile(resolve(directory, name), "utf8"));
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await messagingActorFor(student), repository = createMessagingRepository(f.pool);
  const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Fictional additive upgrade", initialMessage: "Preserve private and recovery state", clientMessageId: randomUUID() })).conversation.id;
  await repository.advanceReadPosition(await messagingActorFor(tutor), { conversationId: id, sequence: "1" }); await repository.archiveConversation(actor, { conversationId: id, archived: true });
  await createAccountPrivacyRepository(f.pool).update(actor, { shareOnlinePresence: true, version: "0" });
  const snapshot = async () => JSON.stringify(await Promise.all(["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "guardian_student", "user_block", "messaging_sync_state", "messaging_sync_change", "account_presence_preference"].map(async (table) => (await f.pool.query(`SELECT jsonb_agg(value ORDER BY value::text) AS rows FROM (SELECT to_jsonb(row)-'receiptPolicyGeneration'-'receiptRevision'-'sendReadReceipts'-'readReceiptGeneration' AS value FROM "${table}" row) previous`)).rows[0].rows)));
  const before = await snapshot(); await f.pool.query(await readFile(resolve(directory, "014_messaging_receipts.sql"), "utf8")); assert.equal(await snapshot(), before);
  assert.deepEqual(await createAccountPrivacyRepository(f.pool).getV2(actor), { eligible: true, shareOnlinePresence: true, sendReadReceipts: false, version: "1" });
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM conversation_receipt")).rows[0].count, 0);
  assert.equal((await f.pool.query('SELECT "receiptPolicyGeneration"::text AS policy,"receiptRevision"::text AS revision FROM conversation WHERE id=$1', [id])).rows[0].policy, "0");
});

test("restricted web role executes receipt transactions with explicit invoker helpers and minimum recovery metadata grants", async (t) => {
  const f = await receiptFixture(t), role = `receipt_writer_${randomUUID().replaceAll("-", "")}`;
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  let restricted: Pool | undefined;
  await withBrowserCleanup(async () => {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
    const tables = (await f.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname=$1", [f.schema])).rows;
    for (const { tablename } of tables) if (!["messaging_sync_state", "messaging_sync_change"].includes(tablename)) {
      assert.match(tablename, /^[a-zA-Z_]+$/); await f.pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON "${tablename}" TO "${role}"`);
    }
    await f.pool.query(`GRANT SELECT,INSERT,UPDATE ON messaging_sync_state TO "${role}"`);
    await f.pool.query(`GRANT SELECT,INSERT,DELETE ON messaging_sync_change TO "${role}"`);
    await f.pool.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" FROM PUBLIC`);
    await f.pool.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${role}"`);
    const scoped = new URL(f.connectionString); scoped.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
    restricted = new Pool({ connectionString: scoped.toString(), max: 3, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
    assert.equal((await restricted.query("SELECT current_user AS role")).rows[0].role, role);
    const reader = createMessagingViews(restricted, { receiptProofCodec: f.codec }), writer = createMessagingReceipts(restricted, f.codec), repository = createMessagingRepository(restricted, { receiptProofCodec: f.codec });
    const created = await repository.createConversation(f.studentActor, { tutorUserId: f.tutor.userId, subject: "Fictional restricted writer", initialMessage: "Allowed normal transaction", clientMessageId: randomUUID() });
    await repository.sendMessage(f.studentActor, { conversationId: created.conversation.id, body: "Another fictional body", clientMessageId: randomUUID() });
    await createAccountPrivacyRepository(restricted).updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
    const page = await reader.listMessages(f.tutorActor, f.id, { limit: 50, includeReceipts: true }); assert(page.receiptProof);
    await writer.acknowledge(f.tutorActor, f.id, [page.receiptProof]);
    await repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence: "3", proofs: [page.receiptProof] });
    assert.deepEqual((await writer.projection(f.studentActor, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "1", toSequence: "3" } })).items[0].read, [interval("1", "3")]);
    for (const sql of ["UPDATE messaging_sync_change SET kind='workspace' WHERE false", "DELETE FROM messaging_sync_state WHERE false"]) await assert.rejects(restricted.query(sql), { code: "42501" });
    // PUBLIC EXECUTE can be revoked: both wrappers need the new typed append.
    await f.pool.query(`REVOKE EXECUTE ON FUNCTION messaging_append_sync_change_kind(text,text[],uuid,text) FROM "${role}"`);
    await assert.rejects(restricted.query("SELECT messaging_append_sync_change(current_schema(),$1::text[],$2::uuid)", [[f.student.userId], f.id]), { code: "42501" });
    await f.pool.query(`GRANT EXECUTE ON FUNCTION messaging_append_sync_change_kind(text,text[],uuid,text) TO "${role}"`);
    await restricted.query("SELECT messaging_append_receipt_sync_change(current_schema(),$1::text[],$2::uuid)", [[f.student.userId], f.id]);
  }, [{ name: "receipt restricted pool", run: () => restricted?.end() }, { name: "receipt role grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) }, { name: "receipt writer role", run: () => f.pool.query(`DROP ROLE "${role}"`) }]);
});

test("own-only claims never publish receipts and mixed coverage exposes only the requesting sender's outgoing positions", async (t) => {
  const f = await receiptFixture(t, 1); await f.privacy.updateV2(f.studentActor, { sendReadReceipts: true, version: "0" });
  const ownPage = await f.views.listMessages(f.studentActor, f.id, { limit: 100, includeReceipts: true }); assert(ownPage.receiptProof);
  const baseline = (await f.pool.query('SELECT "receiptRevision"::text AS revision FROM conversation WHERE id=$1', [f.id])).rows[0];
  const peerHead = (await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.tutor.userId])).rows[0];
  const listener = await f.pool.connect(); const marker = randomUUID(); let barrier = false, receiptNotifications = 0;
  const observe = (notification: { channel: string; payload?: string }) => {
    if (notification.channel === "receipt_author_barrier" && notification.payload === marker) barrier = true;
    if (notification.channel === "tutorseekers_realtime" && notification.payload) { const payload: unknown = JSON.parse(notification.payload); if (payload && typeof payload === "object" && "type" in payload && payload.type === "message.receipts_changed") receiptNotifications++; }
  };
  listener.on("notification", observe);
  await withBrowserCleanup(async () => {
    await listener.query("LISTEN tutorseekers_realtime; LISTEN receipt_author_barrier");
    await f.receipts.acknowledge(f.studentActor, f.id, [ownPage.receiptProof!]);
    await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: "1", proofs: [ownPage.receiptProof!] });
    await f.pool.query("SELECT pg_notify('receipt_author_barrier',$1)", [marker]); await waitForMessagingCondition(() => barrier, "The own-only receipt notification barrier did not complete.");
    assert.equal(receiptNotifications, 0); assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM conversation_receipt")).rows[0].count, 0);
    assert.deepEqual((await f.pool.query('SELECT "receiptRevision"::text AS revision FROM conversation WHERE id=$1', [f.id])).rows[0], baseline);
    assert.deepEqual((await f.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [f.tutor.userId])).rows[0], peerHead);
    await f.repository.sendMessage(f.tutorActor, { conversationId: f.id, body: "Incoming fictional body two", clientMessageId: randomUUID() });
    await f.repository.sendMessage(f.studentActor, { conversationId: f.id, body: "Own fictional body three", clientMessageId: randomUUID() });
    await f.repository.sendMessage(f.tutorActor, { conversationId: f.id, body: "Incoming fictional body four", clientMessageId: randomUUID() });
    const mixed = await f.views.listMessages(f.studentActor, f.id, { limit: 100, includeReceipts: true }); assert(mixed.receiptProof);
    await f.receipts.acknowledge(f.studentActor, f.id, [mixed.receiptProof]);
    await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: "4", proofs: [{ ...mixed.receiptProof, fromSequence: "2", toSequence: "2" }, { ...mixed.receiptProof, fromSequence: "4", toSequence: "4" }] });
    const projected = (await f.receipts.projection(f.tutorActor, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "1", toSequence: "4" } })).items[0];
    assert.deepEqual(projected.delivered, [interval("2"), interval("4")]); assert.deepEqual(projected.read, [interval("2"), interval("4")]);
    assert.equal(projected.latestOutgoing?.status, "read");
    const internal = (await f.pool.query('SELECT "deliveredRanges"::text AS delivered,"readRanges"::text AS read FROM conversation_receipt WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.student.identityId])).rows[0];
    assert.equal(internal.delivered, "{[1,5)}"); assert.equal(internal.read, "{[2,5)}");
    for (let sequence = 5; sequence <= 9; sequence++) await f.repository.sendMessage(sequence%2 ? f.tutorActor : f.studentActor, { conversationId: f.id, body: "A fictional own-gap boundary body", clientMessageId: randomUUID() });
    const separated = await f.views.listMessages(f.studentActor, f.id, { afterSequence: "4", limit: 100, includeReceipts: true }); assert(separated.receiptProof);
    await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: "9", proofs: ["5", "9"].map((sequence) => ({ ...separated.receiptProof!, fromSequence: sequence, toSequence: sequence })) });
    const gap = (await f.receipts.projection(f.tutorActor, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "5", toSequence: "9" } })).items[0];
    assert.deepEqual(gap.read, [interval("5"), interval("9")]); assert.deepEqual(gap.delivered, [interval("5"), interval("9")], "Neutral own positions cannot bridge an unwitnessed incoming peer body.");
  }, [{ name: "own-only receipt listener subscriptions", run: () => listener.query("UNLISTEN *") }, { name: "own-only receipt listener callback", run: () => listener.off("notification", observe) }, { name: "own-only receipt listener release", run: () => listener.release() }]);
});

test("one thousand alternating-author bodies compact only neutral own gaps and preserve every actual outgoing delivery/read", { timeout: 60_000 }, async (t) => {
  const f = await receiptFixture(t, 1), client = await f.pool.connect();
  try {
    await client.query("BEGIN"); await client.query("CREATE TEMP TABLE receipt_alternating_seed(conversation uuid,student uuid,tutor uuid) ON COMMIT DROP");
    await client.query("INSERT INTO receipt_alternating_seed VALUES($1,$2,$3)", [f.id, f.student.identityId, f.tutor.identityId]);
    await client.query(`DO $alternating$ DECLARE target uuid; student uuid; tutor uuid; BEGIN
      SELECT seed.conversation,seed.student,seed.tutor INTO target,student,tutor FROM pg_temp.receipt_alternating_seed seed;
      FOR position IN 2..1000 LOOP
        UPDATE conversation SET "nextMessageSequence"=position+1 WHERE id=target;
        INSERT INTO message("conversationId","senderIdentityId",sequence,body) VALUES(target,CASE WHEN position%2=0 AND position<1000 THEN tutor ELSE student END,position,'Fictional alternating receipt body');
      END LOOP;
    END $alternating$`); await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  await f.privacy.updateV2(f.tutorActor, { sendReadReceipts: true, version: "0" });
  let after = "0", incoming = 0;
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const page = await f.views.listMessages(f.tutorActor, f.id, { limit: 100, afterSequence: after, includeReceipts: true }); assert(page.receiptProof); assert.equal(page.items.length, 100);
    await f.receipts.acknowledge(f.tutorActor, f.id, [page.receiptProof]);
    const received = page.items.filter((message) => !message.sender.isCurrentUser); incoming += received.length;
    for (let offset = 0; offset < received.length; offset += 8) {
      const group = received.slice(offset, offset + 8), final = offset + 8 >= received.length;
      const sequence = final ? page.items.at(-1)!.sequence : group.at(-1)!.sequence;
      await f.repository.advanceReadPosition(f.tutorActor, { conversationId: f.id, sequence, proofs: group.map((message) => ({ ...page.receiptProof!, fromSequence: message.sequence, toSequence: message.sequence })) });
    }
    after = page.items.at(-1)!.sequence;
  }
  assert.equal(incoming, 501); assert.equal(after, "1000");
  const physical = (await f.pool.query('SELECT messaging_receipt_range_count("deliveredRanges") AS delivered,messaging_receipt_range_count("readRanges") AS read,"readRanges" @> 1000::bigint AS latest FROM conversation_receipt WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.tutor.identityId])).rows[0];
  assert.deepEqual(physical, { delivered: 1, read: 1, latest: true });
  const output = (await f.receipts.projection(f.studentActor, { conversationIds: [f.id], window: { conversationId: f.id, fromSequence: "701", toSequence: "1000" } })).items[0];
  assert.equal(output.latestOutgoing?.status, "read");
  for (let sequence = 701; sequence <= 1000; sequence++) {
    const expected = sequence%2 === 1 || sequence === 1000;
    assert.equal(output.delivered.some((range) => BigInt(range.fromSequence) <= BigInt(sequence) && BigInt(range.toSequence) >= BigInt(sequence)), expected);
    assert.equal(output.read.some((range) => BigInt(range.fromSequence) <= BigInt(sequence) && BigInt(range.toSequence) >= BigInt(sequence)), expected);
  }
});
