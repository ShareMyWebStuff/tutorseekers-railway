import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomUnreadApi, type RoomUnreadApiService } from "../src/lib/chat-rooms/unread-api.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";

const origin = "http://localhost:3299", id = randomUUID(), messageId = randomUUID();
const context = "v1.account-session-admission-context", token = "v1.authoritative-private-snapshot";
const hidden = { senderIdentityId: "private-identity", lastReadSequence: "9007199254740993", userId: "private-user" };
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fixture-user" }, session: { id: "fixture-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [];
  let failure: unknown, allowed = true;
  const record = (name: string, current: TrustedMessagingActor, input: unknown) => { assert.equal(current, actor); calls.push({ name, input }); if (failure) throw failure; };
  const unread = { roomId: id, count: "9007199254740993", firstUnreadMessageId: messageId, firstUnreadCursor: token, readToken: token, ...hidden };
  const repository = {
    async rateLimit(current: TrustedMessagingActor, input: unknown) { record("rate", current, input); return { allowed, retryAfter: 7 }; },
    async summary(current: TrustedMessagingActor, input: unknown) { record("summary", current, input); return { total: "9007199254740993", unreadRooms: "1", rooms: [{ roomId: id, count: "9007199254740993", ...hidden }], ...hidden }; },
    async list(current: TrustedMessagingActor, input: unknown) { record("list", current, input); return { items: [{ roomId: id, name: "A readable archived room", status: "archived", count: "7", ...hidden }], nextCursor: null }; },
    async get(current: TrustedMessagingActor, input: unknown) { record("get", current, input); return unread; },
    async advance(current: TrustedMessagingActor, input: unknown) { record("advance", current, input); return unread; },
  } as RoomUnreadApiService["repository"];
  const api = createRoomUnreadApi({ trustedOrigins: () => [origin], async getService() { calls.push({ name: "authenticate" }); return { actor, repository }; } });
  const get = (query = "", headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/unread${query}`, { headers: { "X-Chat-Context": context, ...headers } });
  const post = (body: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/${id}/unread`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Context": context, ...headers }, body: JSON.stringify(body) });
  return { api, calls, get, post, fail(error: unknown) { failure = error; }, limit() { allowed = false; } };
}
function privateProjection(value: unknown) {
  const text = JSON.stringify(value);
  for (const field of ["private-identity", "private-user", "lastReadSequence", "senderIdentityId", "fixture-user", "fixture-session"]) assert(!text.includes(field));
}
test("unread HTTP projects exact decimal totals and bounded room counts privately", async () => {
  const f = await fixture(), response = await f.api.summary(f.get(`?rooms=${id}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie");
  const body = await response.json(); privateProjection(body);
  assert.equal(body.summary.total, "9007199254740993"); assert.equal(body.summary.rooms[0].count, "9007199254740993");
  assert.deepEqual(f.calls.at(-1), { name: "summary", input: { roomIds: [id] } });
  await f.api.summary(f.get()); assert.deepEqual(f.calls.at(-1), { name: "summary", input: { roomIds: [] } });
});
test("unread room reads and read writes use authenticated context and safe explicit projections", async () => {
  const f = await fixture();
  const first = await f.api.get(f.get(), id); assert.equal(first.status, 200); privateProjection(await first.json());
  assert.deepEqual(f.calls.at(-1), { name: "get", input: { roomId: id, context } });
  for (const input of [{ ids: [messageId] }, { markAll: token }]) {
    const response = await f.api.advance(f.post(input), id); assert.equal(response.status, 200); privateProjection(await response.json());
    assert.deepEqual(f.calls.at(-1), { name: "advance", input: { roomId: id, context, ...input } });
    assert.deepEqual(f.calls.at(-2), { name: "rate", input: { action: "unread-read" } });
  }
});
test("an old browser owner cannot receive a different cookie account's summary or mutate its unread state", async () => {
  for (const headers of [
    { [messagingExpectedUserHeader]: "other-user", [messagingExpectedSessionHeader]: "fixture-session" },
    { [messagingExpectedUserHeader]: "fixture-user", [messagingExpectedSessionHeader]: "old-session" },
    { [messagingExpectedUserHeader]: "fixture-user" },
  ] as Record<string, string>[]) {
    const f = await fixture();
    assert.equal((await f.api.summary(f.get("", headers))).status, 401);
    assert.equal((await f.api.advance(f.post({ ids: [messageId] }, headers), id)).status, 401);
    assert(!f.calls.some(call => call.name === "summary" || call.name === "advance" || call.name === "rate"));
  }
  const f = await fixture();
  assert.equal((await f.api.summary(f.get("", { [messagingExpectedUserHeader]: "fixture-user", [messagingExpectedSessionHeader]: "fixture-session" }))).status, 200);
});
test("unread room navigation projects only the caller's safe room metadata and rejects arbitrary selectors", async () => {
  const f = await fixture(), response = await f.api.list(f.get());
  assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const body = await response.json(); privateProjection(body);
  assert.deepEqual(body.page, { items: [{ roomId: id, name: "A readable archived room", status: "archived", count: "7" }], nextCursor: null });
  assert.deepEqual(f.calls.at(-1), { name: "list", input: {} });
  for (const query of ["?userId=other", "?cursor=bad", "?cursor=&cursor=bad", "?roomId=" + id]) assert.equal((await f.api.list(f.get(query))).status, 400);
});
test("unread mutations reject CSRF, unsafe methods and inappropriate content before authentication", async () => {
  const f = await fixture();
  assert.equal((await f.api.advance(f.get(), id)).status, 405);
  assert.equal((await f.api.advance(f.post({ ids: [messageId] }, { Origin: "https://elsewhere.example.test" }), id)).status, 403);
  assert.equal((await f.api.advance(f.post({ ids: [messageId] }, { "Content-Type": "text/plain" }), id)).status, 415);
  const noOrigin = f.post({ ids: [messageId] }); noOrigin.headers.delete("Origin"); assert.equal((await f.api.advance(noOrigin, id)).status, 403);
  assert.equal((await f.api.summary(f.get("", { "Sec-Fetch-Site": "cross-site" }))).status, 403);
  assert.deepEqual(f.calls, []);
});
test("unread HTTP bounds room batches, visible claims and arbitrary state fields", async () => {
  const f = await fixture();
  for (const query of ["?rooms=invalid", "?rooms=&rooms=", `?rooms=${id},${id}`, "?userId=other", "?rooms=" + Array.from({ length: 101 }, () => randomUUID()).join(",")]) assert.equal((await f.api.summary(f.get(query))).status, 400);
  for (const body of [{}, { ids: [] }, { ids: [messageId, messageId] }, { ids: Array.from({ length: 101 }, () => randomUUID()) }, { ids: ["invalid"] }, { ids: [messageId], markAll: token }, { sequence: "999" }, { ids: [messageId], userId: "other" }, { markAll: "bad" }]) assert.equal((await f.api.advance(f.post(body), id)).status, 400);
  assert(!f.calls.some(call => call.name === "advance" || call.name === "summary"));
  assert.equal((await f.api.advance(f.post({ ids: [messageId] }, { "X-Chat-Context": "" }), id)).status, 409);
  assert.equal((await f.api.get(f.get(), "invalid")).status, 404);
  assert.equal((await f.api.advance(f.post({ ids: [messageId] }, { "Content-Length": "65537" }), id)).status, 413);
});
test("unread HTTP preserves temporary failures, conceals internal errors and exposes current-authority failures accurately", async () => {
  for (const [error, status, code] of [
    [new Error("SECRET internal SQL details"), 503, "UNAVAILABLE"],
    [new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
    [new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403, "FORBIDDEN"],
    [new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"],
    [new ChatRoomError("CONFLICT"), 409, "CONFLICT"],
  ] as const) {
    const f = await fixture(); f.fail(error); const response = await f.api.summary(f.get());
    assert.equal(response.status, status); const result = await response.json(); assert.equal(result.error.code, code); assert(!JSON.stringify(result).includes("SECRET")); assert(!Object.hasOwn(result, "summary"));
  }
  const f = await fixture(); f.limit(); const limited = await f.api.summary(f.get()); assert.equal(limited.status, 429); assert.equal(limited.headers.get("Retry-After"), "7");
});
