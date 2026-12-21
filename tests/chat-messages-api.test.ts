import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomMessageApi, type RoomMessageApiService } from "../src/lib/chat-rooms/message-api.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { ContentPolicyError } from "../src/lib/chat-rooms/content-policy";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";

const origin = "http://localhost:3299", roomId = randomUUID(), messageId = randomUUID(), clientMessageId = randomUUID();
const context = "v1.original-account-session-membership-context", cursor = "v1.original-direction-pagination-cursor";
const hidden = { senderIdentityId: "protected-identity", userId: "protected-user", membershipGeneration: "999", lastReadSequence: "42", email: "hidden@example.test" };
const room = { id: roomId, name: "Fictional classroom", description: "A safe description", subject: "Maths", educationLevel: "GCSE", rules: "Be kind",
  visibility: "private", audience: "adults", status: "active", postingMode: "all_members", expiresAt: null, activeMembers: 3, maxMembers: 30,
  canSend: true, readOnlyMessage: null, canLeave: true, canManage: false, ...hidden };
const message = { id: messageId, body: "A persisted multiline message\nwith Unicode ∑ 🙂", createdAt: "2026-12-17T12:00:00.000Z", displayName: "Fictional member", isOwnMessage: true, ...hidden, messageSequence: "102" };
async function fixture(postingMute?: Readonly<{ muted: boolean; expiresAt: string | null; serverNow: string; protectedNotes?: string; authority?: string }>) {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fixture-user" }, session: { id: "fixture-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [];
  let boundaryError: unknown, operationError: unknown, idempotent = false, extraAllowedId = false;
  let rate = { allowed: true, retryAfter: 0 };
  const scopedRoom = postingMute === undefined ? room : { ...room, canSend: !postingMute.muted, postingMute };
  const record = (name: string, current: TrustedMessagingActor, input: unknown) => { assert.equal(current, actor); calls.push({ name, input }); if (operationError) throw operationError; };
  const repository = {
    async rateLimit(current: TrustedMessagingActor, input: unknown) { assert.equal(current, actor); calls.push({ name: "rate", input }); return rate; },
    async read(current: TrustedMessagingActor, input: unknown) { record("read", current, input); return { direction: "initial", items: [message], olderCursor: cursor, newerCursor: cursor, rangeBeforeCursor: cursor, rangeAfterCursor: cursor, hasMoreNewer: false, visibilityKey: "safe-visibility-key", room: scopedRoom, ...hidden }; },
    async send(current: TrustedMessagingActor, input: unknown) { record("send", current, input); return { message, idempotent, newerCursor: "must-not-advance-the-frontier", ...hidden }; },
    async validateVisible(current: TrustedMessagingActor, input: { ids: string[] }) { record("authority", current, input); return { allowedIds: extraAllowedId ? [randomUUID()] : input.ids, visibilityKey: "safe-visibility-key", room: scopedRoom, ...hidden }; },
    async reconcile(current: TrustedMessagingActor, input: { ids: string[] }) { record("reconcile", current, input); return { allowedIds: extraAllowedId ? [randomUUID()] : input.ids, reset: false, page: { direction: "newer", items: [message], olderCursor: null, newerCursor: cursor, rangeBeforeCursor: cursor, rangeAfterCursor: cursor, hasMoreNewer: false, visibilityKey: "safe-visibility-key", room: scopedRoom, ...hidden }, ...hidden }; },
  } as unknown as RoomMessageApiService["repository"];
  const api = createRoomMessageApi({ trustedOrigins: () => [origin], async getService() { calls.push({ name: "authenticate" }); if (boundaryError) throw boundaryError; return { actor, repository }; } });
  const get = (query = "", headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/${roomId}/messages${query}`, { headers: { "X-Chat-Context": context, ...headers } });
  const post = (body: unknown = { body: message.body, clientMessageId }, headers: Record<string, string> = {}, suffix = "") => new Request(`${origin}/api/chat-rooms/${roomId}/messages${suffix}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Context": context, ...headers }, body: JSON.stringify(body) });
  return { actor, api, calls, get, post, fail(value: unknown) { operationError = value; }, boundaryFail(value: unknown) { boundaryError = value; }, limit(value: typeof rate) { rate = value; }, repeated() { idempotent = true; }, corruptAllowedIds() { extraAllowedId = true; } };
}
for (const reason of ["SPAM_BURST", "SPAM_DUPLICATE", "CONTENT_LINKS", "CONTENT_CONTACT", "CONTENT_PHRASE"] as const) test(`policy ${reason} has an exact safe private HTTP projection`, async () => {
  const f = await fixture(), cooldown = reason.startsWith("SPAM_");
  f.fail(new ContentPolicyError({ action: cooldown ? "COOLDOWN" : "REJECT", reason, retryAfter: cooldown ? 7 : 0 }));
  const response = await f.api.send(f.post(), roomId); assert.equal(response.status, cooldown ? 429 : 400); privateResponse(response);
  const value = await response.json(); assert.deepEqual(Object.keys(value.error).sort(), ["code", "message"]); assert.equal(value.error.code, reason);
  assert.equal(response.headers.get("Retry-After"), cooldown ? "7" : null); safeProjection(value);
});

function privateResponse(response: Response) {
  assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
}
function safeProjection(value: unknown) {
  const text = JSON.stringify(value);
  for (const field of ["protected-", "hidden@example", "fixture-user", "fixture-session", "membershipGeneration", "lastReadSequence", "messageSequence", "senderIdentityId"]) assert(!text.includes(field), field);
}

test("muted readers retain history with only effective posting availability and authenticated server timing", async () => {
  const status = { muted: true, expiresAt: "2026-12-20T12:15:00.000001Z", serverNow: "2026-12-20T12:00:00.000001Z", protectedNotes: "protected-reason", authority: "protected-moderator" };
  const f = await fixture(status);
  const read = await f.api.read(f.get(), roomId), authority = await f.api.authority(f.post({ ids: [messageId] }), roomId);
  for (const response of [read, authority]) {
    assert.equal(response.status, 200); privateResponse(response); const body = await response.json(); safeProjection(body);
    const current = body.page?.room ?? body.result.room;
    assert.equal(current.canSend, false); assert.deepEqual(current.postingMute, { muted: true, expiresAt: status.expiresAt, serverNow: status.serverNow });
  }
  assert.equal((await (await f.api.read(f.get(), roomId)).json()).page.items[0].body, message.body);
});

test("message HTTP uses current server actor and original context without exposing sender/account/counter records", async () => {
  const f = await fixture(), response = await f.api.read(f.get(), roomId); assert.equal(response.status, 200); privateResponse(response);
  const value = await response.json(); assert.equal(value.ok, true); assert.equal(value.page.items[0].isOwnMessage, true); assert.equal(value.page.items[0].body, message.body); safeProjection(value);
  assert.deepEqual(f.calls.at(-1), { name: "read", input: { roomId, context } });
  await f.api.read(f.get(`?before=${cursor}&limit=100`), roomId); assert.deepEqual(f.calls.at(-1), { name: "read", input: { roomId, context, before: cursor, limit: 100 } });
  await f.api.read(f.get(`?after=${cursor}`), roomId); assert.deepEqual(f.calls.at(-1), { name: "read", input: { roomId, context, after: cursor } });
});
test("combined reconciliation consumes one read allowance and projects both authority and history safely", async () => {
  const f = await fixture(), visibilityKey = "a".repeat(43), response = await f.api.reconcile(f.post({ ids: [messageId], after: cursor, limit: 100, visibilityKey }, {}, "/reconcile"), roomId);
  assert.equal(response.status, 200); privateResponse(response);
  const value = await response.json(); safeProjection(value);
  assert.deepEqual(Object.keys(value.result).sort(), ["allowedIds", "page", "reset"]);
  assert.deepEqual(value.result.allowedIds, [messageId]); assert.equal(value.result.page.items[0].id, messageId);
  assert.deepEqual(f.calls.map(call => call.name), ["authenticate", "rate", "reconcile"]);
  assert.deepEqual(f.calls.at(-1)?.input, { roomId, context, ids: [messageId], after: cursor, limit: 100, visibilityKey });
  f.corruptAllowedIds(); assert.equal((await f.api.reconcile(f.post({ ids: [messageId] }), roomId)).status, 503);
});
test("combined reconciliation rejects unbounded or untrusted authority and cursor fields", async () => {
  const f = await fixture();
  for (const body of [{ ids: Array.from({ length: 201 }, () => randomUUID()) }, { ids: [messageId, messageId] }, { ids: ["bad"] }, { ids: [], before: cursor, after: cursor }, { ids: [], after: "bad" }, { ids: [], limit: 101 }, { ids: [], limit: 0 }, { ids: [], limit: 1.5 }, { ids: [], visibilityKey: "invalid" }, { ids: [], actor: "untrusted" }]) assert.equal((await f.api.reconcile(f.post(body), roomId)).status, 400);
  assert(!f.calls.some(call => call.name === "reconcile"));
  assert.equal((await f.api.reconcile(f.post({ ids: [] }, { Origin: "https://foreign.example.test" }), roomId)).status, 403);
  assert.equal((await f.api.reconcile(f.post({ ids: [] }, { "Content-Length": "65537" }), roomId)).status, 413);
  f.limit({ allowed: false, retryAfter: 7 }); const limited = await f.api.reconcile(f.post({ ids: [] }), roomId);
  assert.equal(limited.status, 429); assert.equal(limited.headers.get("Retry-After"), "7");
});
test("send projection preserves saved identity/idempotency while never returning a retrieval checkpoint", async () => {
  const f = await fixture(), response = await f.api.send(f.post(), roomId); assert.equal(response.status, 200); privateResponse(response);
  const value = await response.json(); safeProjection(value); assert.deepEqual(Object.keys(value.result).sort(), ["idempotent", "message"]);
  assert.equal(value.result.message.id, messageId); assert.equal(value.result.idempotent, false);
  assert.deepEqual(f.calls.at(-1), { name: "send", input: { roomId, context, body: message.body, clientMessageId } });
  assert.deepEqual(f.calls.at(-2), { name: "rate", input: { action: "message-send" } });
  f.repeated(); assert.equal((await (await f.api.send(f.post(), roomId)).json()).result.idempotent, true);
});
test("bounded retained-message verification uses its own read lane and cannot return unrequested identifiers", async () => {
  const f = await fixture(), response = await f.api.authority(f.post({ ids: [messageId] }), roomId); assert.equal(response.status, 200); privateResponse(response);
  const value = await response.json(); safeProjection(value); assert.deepEqual(value.result.allowedIds, [messageId]);
  assert.deepEqual(f.calls.at(-1), { name: "authority", input: { roomId, context, ids: [messageId] } }); assert.deepEqual(f.calls.at(-2), { name: "rate", input: { action: "message-read" } });
  f.corruptAllowedIds(); assert.equal((await f.api.authority(f.post({ ids: [messageId] }), roomId)).status, 503);
});
test("message transport rejects foreign Origin, form content types and wrong methods before authentication", async () => {
  const f = await fixture();
  const wrong = await f.api.send(f.get(), roomId); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("Allow"), "POST"); privateResponse(wrong);
  for (const headers of [{ Origin: "https://foreign.example.test" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" }] as Record<string, string>[]) assert([403, 415].includes((await f.api.send(f.post(undefined, headers), roomId)).status));
  const noOrigin = f.post(); noOrigin.headers.delete("Origin"); assert.equal((await f.api.send(noOrigin, roomId)).status, 403);
  assert.equal((await f.api.read(f.get("", { Origin: "https://foreign.example.test" }), roomId)).status, 403);
  assert.deepEqual(f.calls, []);
});
test("context stays in its header and malformed or absent original context cannot reach the DAL", async () => {
  const f = await fixture();
  for (const request of [f.get("", { "X-Chat-Context": "" }), f.get("", { "X-Chat-Context": "x".repeat(4097) }), f.post(undefined, { "X-Chat-Context": "bad" })]) {
    const response = request.method === "GET" ? await f.api.read(request, roomId) : await f.api.send(request, roomId); assert.equal(response.status, 409); assert.equal((await response.json()).error.code, "CONFLICT");
  }
  assert.equal((await f.api.read(f.get(`?context=${context}`), roomId)).status, 400); assert(!f.calls.some(call => ["read", "send"].includes(call.name)));
});
test("history queries reject incompatible directions, unbounded limits, duplicated and arbitrary authority fields", async () => {
  const f = await fixture();
  for (const query of [`?before=${cursor}&after=${cursor}`, "?before=", "?after=short", "?limit=0", "?limit=101", "?limit=0001", "?limit=1&limit=2", "?expectedGeneration=999", "?senderIdentityId=other", "?lastReadSequence=42"]) assert.equal((await f.api.read(f.get(query), roomId)).status, 400);
  assert(!f.calls.some(call => call.name === "read"));
});
test("send bodies reject arbitrary sender/state claims and use canonical Unicode message validation", async () => {
  const f = await fixture();
  for (const extra of ["senderIdentityId", "userId", "membershipRole", "expectedGeneration", "messageSequence", "context", "readPosition"]) assert.equal((await f.api.send(f.post({ body: "Hello", clientMessageId, [extra]: "untrusted" }), roomId)).status, 400);
  for (const body of ["", "  \n\t", "x".repeat(10001), null, 9]) assert.equal((await f.api.send(f.post({ body, clientMessageId }), roomId)).status, 400);
  assert.equal((await f.api.send(f.post({ body: "Hello", clientMessageId: "bad-id" }), roomId)).status, 400);
  assert.equal((await f.api.send(f.post({ body: "🙂".repeat(10000), clientMessageId }), roomId)).status, 200);
  assert.equal((await f.api.send(f.post({ body: "3 < 5\n<script>plain text</script>", clientMessageId }), roomId)).status, 200);
});
test("retained-ID verification rejects oversized, duplicate, malformed and account-selecting payloads", async () => {
  const f = await fixture();
  for (const body of [{ ids: Array.from({ length: 201 }, () => randomUUID()) }, { ids: [messageId, messageId] }, { ids: ["bad-id"] }, { ids: [9] }, { ids: null }, { ids: [messageId], userId: "other" }]) assert.equal((await f.api.authority(f.post(body), roomId)).status, 400);
  assert(!f.calls.some(call => call.name === "authority"));
});
test("bounded JSON transport rejects malformed UTF-8 and declared/streamed oversized bodies", async () => {
  const f = await fixture();
  for (const body of ["{", new Uint8Array([0xff])]) {
    const request = new Request(origin, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Context": context }, body }); assert.equal((await f.api.send(request, roomId)).status, 400);
  }
  assert.equal((await f.api.send(f.post(undefined, { "Content-Length": "65537" }), roomId)).status, 413);
  assert.equal((await f.api.send(f.post({ body: "x".repeat(70000), clientMessageId }), roomId)).status, 413); assert(!f.calls.some(call => call.name === "send"));
});
test("independent send/read limits return the actual bounded Retry-After without reaching history or persistence", async () => {
  const f = await fixture(); f.limit({ allowed: false, retryAfter: 2.2 });
  for (const response of [await f.api.read(f.get(), roomId), await f.api.send(f.post(), roomId), await f.api.authority(f.post({ ids: [] }), roomId)]) { assert.equal(response.status, 429); privateResponse(response); assert.equal(response.headers.get("Retry-After"), "3"); }
  assert(f.calls.every(call => ["authenticate", "rate"].includes(call.name))); f.limit({ allowed: false, retryAfter: Number.NaN }); assert.equal((await f.api.read(f.get(), roomId)).status, 503);
});
for (const [name, error, status, code] of [
  ["signed out", new MessagingError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["revoked session", new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["restricted account", new ChatRoomError("NOT_AUTHORIZED", "ACCOUNT_RESTRICTED"), 403, "FORBIDDEN"],
  ["unverified tutor", new ChatRoomError("NOT_AUTHORIZED", "TUTOR_NOT_VERIFIED"), 403, "FORBIDDEN"],
  ["posting-only loss", new ChatRoomError("NOT_AUTHORIZED", "POSTING_RESTRICTED"), 403, "POSTING_FORBIDDEN"],
  ["non-member", new ChatRoomError("NOT_AUTHORIZED", "MEMBERSHIP_REQUIRED"), 404, "NOT_AVAILABLE"],
  ["suspended lifecycle", new ChatRoomError("NOT_AUTHORIZED", "ROOM_NOT_ACTIVE"), 404, "NOT_AVAILABLE"],
  ["missing room", new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"],
  ["old membership", new ChatRoomError("CONFLICT"), 409, "CONFLICT"],
  ["changed idempotent payload", new ChatRoomError("IDEMPOTENCY_CONFLICT"), 409, "IDEMPOTENCY_CONFLICT"],
  ["database failure", new Error("SELECT private credential FROM protected table"), 503, "UNAVAILABLE"],
] as const) test(`message HTTP safely distinguishes ${name}`, async () => {
  const f = await fixture(); if (name === "signed out") f.boundaryFail(error); else f.fail(error);
  const response = await f.api.send(f.post(), roomId); assert.equal(response.status, status); privateResponse(response);
  const value = await response.json(); assert.equal(value.ok, false); assert.equal(value.error.code, code); safeProjection(value); assert(!JSON.stringify(value).includes("SELECT"));
});
