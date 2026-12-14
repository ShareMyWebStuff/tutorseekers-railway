import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createMessagingApi } from "../../src/lib/messaging/api.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader, type MessagingConversation, type MessagingConversationsResponse, type MessagingCreateResponse, type MessagingMessage, type MessagingPage, type MessagingRecipientsResponse, type MessagingSendResponse } from "../../shared/messaging.js";
import { localMessagingAccounts, seedLocalMessagingFixture, type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { messagingFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const privateKeys = /"(?:identityId|senderIdentityId|createdByIdentityId|email|password|token|ageCategory|tutorVerificationStatus|messagingStatus|banReason|banExpires|guardianIdentityId|studentIdentityId)"\s*:/;

test("real authenticated messaging HTTP handlers preserve permissions, privacy, pagination and transactional operations", { timeout: 120_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const password = randomBytes(24).toString("base64url");
  const fixture = await seedLocalMessagingFixture({ pool, password });
  const auth = betterAuth(createAuthOptions({ database: pool, baseURL: origin, secret: randomBytes(32).toString("hex") }));
  const resolver = createMessagingActorResolver((headers) => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const repository = createMessagingRepository(pool);
  const views = createMessagingViews(pool);
  const getService = async (headers: Headers) => ({ actor: await resolver(headers), repository, views });
  const api = createMessagingApi({ getService, trustedOrigins: () => [origin] });
  const cookies = {} as Record<LocalMessagingAccountKey, string>;
  const sessions = {} as Record<LocalMessagingAccountKey, string>;
  for (const account of localMessagingAccounts) {
    const response = await auth.api.signInEmail({ headers: new Headers({ origin }), body: { email: account.email, password }, asResponse: true });
    assert.equal(response.status, 200);
    cookies[account.key] = response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
    const session = await auth.api.getSession({ headers: new Headers({ cookie: cookies[account.key] }), query: { disableCookieCache: true } });
    assert(session);
    sessions[account.key] = session.session.id;
  }
  function request(key: LocalMessagingAccountKey | null, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    return new Request(`${origin}/api/messaging/${path}`, { method, headers: { ...(key === null ? {} : { cookie: cookies[key] }), ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function json<Result>(response: Response, expected = 200): Promise<Result> {
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const value: unknown = await response.json();
    assert.doesNotMatch(JSON.stringify(value), privateKeys);
    return value as Result;
  }
  let conversationId = "";
  const body = "Could we review π × r² and explain why 3 < 5?\nPlease preserve this line break.";
  const clientMessageId = randomUUID();

  await t.test("authentication, strict origin, content type, body size and actor consistency hints fail safely", async () => {
    await json(await api.conversations(request(null, "conversations")), 401);
    const valid = { tutorUserId: fixture.members.tutor.userId, subject: "Private API enquiry", initialMessage: body, clientMessageId };
    await json(await api.createConversation(request("student", "conversations", "POST", valid, { origin: "https://untrusted.example" })), 403);
    await json(await api.createConversation(request("student", "conversations", "POST", valid, { "sec-fetch-site": "cross-site" })), 403);
    await json(await api.createConversation(request("student", "conversations", "POST", valid, { "content-type": "text/plain" })), 415);
    await json(await api.createConversation(request("student", "conversations", "POST", { ...valid, initialMessage: "x".repeat(70_000) })), 413);
    await json(await api.createConversation(request("student", "conversations", "POST", { ...valid, senderUserId: fixture.members.tutor.userId })), 400);
    await json(await api.conversations(request("student", "conversations", "GET", undefined, { [messagingExpectedUserHeader]: fixture.members.tutor.userId, [messagingExpectedSessionHeader]: sessions.tutor })), 401);
    await json(await api.conversations(request("student", "conversations", "GET", undefined, { [messagingExpectedUserHeader]: fixture.members.student.userId })), 401);
    await json(await api.conversations(request("student", "conversations?q=private")), 400);
    await json(await api.conversations(request("student", "conversations?folder=all&folder=archived")), 400);
  });

  await t.test("recipient search exposes approved public tutor fields and only authorized supervision choices", async () => {
    const recipients = await json<MessagingRecipientsResponse>(await api.recipients(request("student", "recipients", "GET", undefined, { "X-Messaging-Search": encodeURIComponent("Rowan") })));
    assert.deepEqual(recipients.items, [{ userId: fixture.members.tutor.userId, name: "Rowan Ellis", role: "tutor" }]);
    assert.equal(recipients.capabilities.canStart, true);
    const unverified = await json<MessagingRecipientsResponse>(await api.recipients(request("student", "recipients", "GET", undefined, { "X-Messaging-Search": "Quinn" })));
    assert.equal(unverified.items.length, 0);
    const wildcard = await json<MessagingRecipientsResponse>(await api.recipients(request("student", "recipients", "GET", undefined, { "X-Messaging-Search": encodeURIComponent("%_") })));
    assert.equal(wildcard.items.length, 0);
    const tutor = await json<MessagingRecipientsResponse>(await api.recipients(request("tutor", "recipients", "GET", undefined, { "X-Messaging-Search": "Alex" })));
    assert.equal(tutor.capabilities.mode, "reply-only");
    assert.equal(tutor.items.length, 0);
    const minor = await json<MessagingRecipientsResponse>(await api.recipients(request("minor", "recipients")));
    assert.deepEqual(minor.capabilities.guardians, [{ userId: fixture.members.guardian.userId, name: "Jamie Morgan" }]);
    const guardian = await json<MessagingRecipientsResponse>(await api.recipients(request("guardian", "recipients")));
    assert.deepEqual(guardian.capabilities.linkedStudents, [{ userId: fixture.members.minor.userId, name: "Taylor Morgan" }]);
    const unavailable = await json<MessagingRecipientsResponse>(await api.recipients(request("restricted", "recipients")));
    assert.equal(unavailable.capabilities.canStart, false);
    assert.equal(unavailable.items.length, 0);
  });

  await t.test("creation and retries persist one logical conversation, with browser-safe authoritative DTOs", async () => {
    const input = { tutorUserId: fixture.members.tutor.userId, subject: "Private API enquiry", initialMessage: body, clientMessageId };
    const first = await json<MessagingCreateResponse>(await api.createConversation(request("student", "conversations", "POST", input)), 201);
    conversationId = first.conversation.id;
    assert.equal(first.idempotent, false);
    assert.equal(first.message.body, body);
    assert.equal(first.message.sender.isCurrentUser, true);
    assert.equal(first.message.sequence, "1");
    assert.equal(first.conversation.canReply, true);
    const retry = await json<MessagingCreateResponse>(await api.createConversation(request("student", "conversations", "POST", input)));
    assert.equal(retry.idempotent, true);
    assert.equal(retry.conversation.id, conversationId);
    assert.equal(retry.message.id, first.message.id);
    await json(await api.createConversation(request("student", "conversations", "POST", { ...input, initialMessage: "Conflicting request content" })), 409);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [conversationId])).rows[0].count, 1);
  });

  await t.test("listing searches all permitted metadata before pagination and keeps archive/unread filters server-side", async () => {
    const first = await json<MessagingConversationsResponse>(await api.conversations(request("student", "conversations?limit=1")));
    assert.equal(first.items.length, 1);
    assert(first.nextCursor);
    const next = await json<MessagingConversationsResponse>(await api.conversations(request("student", `conversations?limit=1&cursor=${first.nextCursor}`)));
    assert.notEqual(next.items[0]?.id, first.items[0].id);
    const search = await json<MessagingConversationsResponse>(await api.conversations(request("student", "conversations?limit=1", "GET", undefined, { "X-Messaging-Search": encodeURIComponent("GCSE Mathematics tuition") })));
    assert.equal(search.items[0].id, fixture.conversations.maths);
    const name = await json<MessagingConversationsResponse>(await api.conversations(request("student", "conversations", "GET", undefined, { "X-Messaging-Search": "Priya" })));
    assert(name.items.every((item) => item.participants.some((person) => person.name === "Priya Shah")));
    const archived = await json<MessagingConversationsResponse>(await api.conversations(request("student", "conversations?folder=archived")));
    assert.deepEqual(archived.items.map((item) => item.id), [fixture.conversations.archived]);
    const unread = await json<MessagingConversationsResponse>(await api.conversations(request("student", "conversations?folder=unread")));
    assert(unread.items.every((item) => BigInt(item.unreadCount) > BigInt(0) && !item.archived));
    const unrelated = await json<MessagingConversationsResponse>(await api.conversations(request("unrelated", "conversations")));
    assert.equal(unrelated.items.length, 0);
  });

  await t.test("replies, chronological history, cursor pages and personal read state use authoritative records", async () => {
    const input = { body: "We can review that method together.\nPlease bring your practice notes.", clientMessageId: randomUUID() };
    const saved = await json<MessagingSendResponse>(await api.sendMessage(request("tutor", `${conversationId}/messages`, "POST", input), conversationId), 201);
    assert.equal(saved.message.sequence, "2");
    const duplicate = await json<MessagingSendResponse>(await api.sendMessage(request("tutor", `${conversationId}/messages`, "POST", input), conversationId));
    assert.equal(duplicate.message.id, saved.message.id);
    assert.equal(duplicate.idempotent, true);
    const history = await json<MessagingPage<MessagingMessage>>(await api.messages(request("student", `${conversationId}/messages?limit=50`), conversationId));
    assert.deepEqual(history.items.map((item) => item.sequence), ["1", "2"]);
    const old = await json<MessagingPage<MessagingMessage>>(await api.messages(request("student", `${fixture.conversations.history}/messages?limit=50`), fixture.conversations.history));
    assert.equal(old.items.length, 50);
    assert(old.nextCursor);
    assert.equal(old.items[0].sequence, "17");
    const earlier = await json<MessagingPage<MessagingMessage>>(await api.messages(request("student", `${fixture.conversations.history}/messages?beforeSequence=${old.nextCursor}&limit=50`), fixture.conversations.history));
    assert.equal(earlier.items.length, 16);
    const unreadBeginning = await json<MessagingPage<MessagingMessage>>(await api.messages(request("student", `${fixture.conversations.history}/messages?afterSequence=0&limit=50`), fixture.conversations.history));
    assert.equal(unreadBeginning.items[0].sequence, "1");
    const read = await json<{ lastReadSequence: string; unreadCount: string }>(await api.read(request("student", `${conversationId}/read`, "PATCH", { sequence: "2" }), conversationId));
    assert.deepEqual(read, { lastReadSequence: "2", unreadCount: "0" });
    await json(await api.read(request("student", `${conversationId}/read`, "PATCH", { sequence: "1" }), conversationId));
    const own = await json<{ conversation: MessagingConversation }>(await api.conversation(request("student", conversationId), conversationId));
    assert.equal(own.conversation.lastReadSequence, "2");
    await json(await api.read(request("student", `${conversationId}/read`, "PATCH", { sequence: "3" }), conversationId), 400);
    await json(await api.read(request("student", `${conversationId}/read`, "PATCH", { sequence: "2", userId: fixture.members.tutor.userId }), conversationId), 400);
  });

  await t.test("archiving and restoring are personal and preserve messages and read positions", async () => {
    await json(await api.archive(request("student", `${conversationId}/archive`, "PATCH", { archived: true }), conversationId));
    const own = await json<{ conversation: MessagingConversation }>(await api.conversation(request("student", conversationId), conversationId));
    const other = await json<{ conversation: MessagingConversation }>(await api.conversation(request("tutor", conversationId), conversationId));
    assert.equal(own.conversation.archived, true);
    assert.equal(other.conversation.archived, false);
    assert.equal(own.conversation.lastReadSequence, "2");
    await json(await api.archive(request("student", `${conversationId}/archive`, "PATCH", { archived: false }), conversationId));
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [conversationId])).rows[0].count, 2);
  });

  await t.test("nonparticipants, arbitrary recipients, revoked supervision and suspended accounts reveal no private information", async () => {
    await json(await api.conversation(request("unrelated", conversationId), conversationId), 404);
    await json(await api.messages(request("unrelated", `${conversationId}/messages`), conversationId), 404);
    await json(await api.createConversation(request("student", "conversations", "POST", { tutorUserId: fixture.members.unverified.userId, subject: "Not permitted", initialMessage: "An enquiry", clientMessageId: randomUUID() })), 404);
    await json(await api.createConversation(request("minor", "conversations", "POST", { tutorUserId: fixture.members.tutor.userId, subject: "Required supervision", initialMessage: "An enquiry", clientMessageId: randomUUID() })), 404);
    await pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp()`);
    await json(await api.conversation(request("minor", fixture.conversations.supervised), fixture.conversations.supervised), 404);
    await json(await api.messages(request("guardian", `${fixture.conversations.supervised}/messages`), fixture.conversations.supervised), 404);
    const listed = await json<MessagingConversationsResponse>(await api.conversations(request("minor", "conversations")));
    assert.equal(listed.items.length, 0);
    await pool.query(`UPDATE messaging_profile SET "messagingStatus"='suspended' WHERE "userId"=$1`, [fixture.members.tutor.userId]);
    await json(await api.sendMessage(request("student", `${conversationId}/messages`, "POST", { body: "Cannot continue", clientMessageId: randomUUID() }), conversationId), 404);
    await pool.query(`UPDATE messaging_profile SET "messagingStatus"='enabled' WHERE "userId"=$1`, [fixture.members.tutor.userId]);
  });

  await t.test("atomic per-member limits return Retry-After and do not weaken authentication", async () => {
    await pool.query('DELETE FROM messaging_api_rate_limit WHERE "userId"=$1 AND action=$2', [fixture.members.unrelated.userId, "recipients"]);
    const limited = createMessagingApi({ getService, trustedOrigins: () => [origin], limits: { recipients: 1 } });
    const results = await Promise.all([0, 1].map(() => limited.recipients(request("unrelated", "recipients", "GET", undefined, { "X-Messaging-Search": "Rowan" }))));
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 429]);
    const rejected = results.find((response) => response.status === 429)!;
    assert(Number(rejected.headers.get("retry-after")) >= 1);
    await json(rejected, 429);
    await json(await limited.recipients(request(null, "recipients")), 401);
  });
});
