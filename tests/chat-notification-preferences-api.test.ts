import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isGroupNotificationPreferences, isRoomNotificationPreference } from "../shared/chat-room-notification-preferences.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";
import { createRoomNotificationPreferenceApi, type RoomNotificationPreferenceApiService } from "../src/lib/chat-rooms/notification-api.js";
import { validateGroupNotificationUpdate, validateRoomNotificationUpdate } from "../src/lib/chat-rooms/notification-repository.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";

const origin = "http://localhost:3299", roomId = randomUUID(), context = "v1.authoritative-notification-context";
const global = { enabled: true, sound: false, content: "generic" as const, revision: "0", serverNow: "2026-12-19T12:00:00.123456Z" };
const room = { roomId, mode: "inherit" as const, muteUntil: null, muted: false, revision: "0", context, serverNow: global.serverNow };
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "notification-owner" }, session: { id: "notification-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [];
  let failure: unknown, allowed = true;
  const record = (name: string, input?: unknown) => { calls.push({ name, input }); if (failure) throw failure; };
  const hidden = { userId: "secret-other-owner", identityId: "secret-identity", lastReadSequence: "12345" };
  const repository = {
    async rateLimit(_actor: unknown, input: unknown) { record("rate", input); return { allowed, retryAfter: 7 }; },
    async getGlobal() { record("getGlobal"); return { ...global, ...hidden }; },
    async updateGlobal(_actor: unknown, input: unknown) { record("updateGlobal", input); return { ...global, ...hidden }; },
    async getRooms(_actor: unknown, input: unknown) { record("getRooms", input); return [{ ...room, ...hidden }]; },
    async getRoom(_actor: unknown, input: unknown) { record("getRoom", input); return { ...room, ...hidden }; },
    async updateRoom(_actor: unknown, input: unknown) { record("updateRoom", input); return { ...room, ...hidden }; },
  } as RoomNotificationPreferenceApiService["repository"];
  const api = createRoomNotificationPreferenceApi({ trustedOrigins: () => [origin], async getService() { calls.push({ name: "authenticate" }); return { actor, repository }; } });
  const get = (query = "", headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/notifications/preferences${query}`, { headers });
  const patch = (body: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/notifications/preferences`, {
    method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Context": context, ...headers }, body: JSON.stringify(body),
  });
  return { api, calls, get, patch, fail(error: unknown) { failure = error; }, limit() { allowed = false; } };
}
function privateResponse(value: unknown) {
  const text = JSON.stringify(value);
  for (const hidden of ["secret-other-owner", "secret-identity", "lastReadSequence", "notification-owner", "notification-session"]) assert(!text.includes(hidden));
}

test("private preference response parsers enforce exact contracts and bounded revisions", () => {
  assert(isGroupNotificationPreferences(global)); assert(isRoomNotificationPreference(room));
  for (const value of [{ ...global, revision: "01" }, { ...global, revision: "9223372036854775808" }, { ...global, enabled: 1 }, { ...global, content: "html" }, { ...global, userId: "other" }, { ...global, serverNow: "bad" }]) assert(!isGroupNotificationPreferences(value));
  for (const value of [{ ...room, roomId: "other" }, { ...room, muted: true }, { ...room, muteUntil: global.serverNow }, { ...room, mode: "bad" }, { ...room, context: "short" }, { ...room, userId: "other" }]) assert(!isRoomNotificationPreference(value));
  assert(isRoomNotificationPreference({ ...room, mode: "muted", muted: true }));
});
test("global settings and room defaults project only the owner's settings with private cache headers", async () => {
  const f = await fixture();
  for (const response of [await f.api.getGlobal(f.get()), await f.api.getRoom(f.get(), roomId), await f.api.getRooms(f.get(`?rooms=${roomId}`))]) {
    assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie");
    privateResponse(await response.json());
  }
  assert.deepEqual(f.calls.at(-1), { name: "getRooms", input: [roomId] });
});
test("preference writes preserve strict ownership, concurrency and membership context", async () => {
  const f = await fixture(), input = { revision: "0", enabled: false, sound: true, content: "room_name" as const };
  assert.equal((await f.api.updateGlobal(f.patch(input))).status, 200);
  assert.deepEqual(f.calls.at(-1), { name: "updateGlobal", input });
  for (const preferences of [{ revision: "0", mode: "muted", muteFor: 3_600 }, { revision: "1", mode: "muted" }, { revision: "2", mode: "inherit" }, { revision: "3", mode: "enabled" }]) {
    const response = await f.api.updateRoom(f.patch(preferences), roomId); assert.equal(response.status, 200); privateResponse(await response.json());
    assert.deepEqual(f.calls.at(-1), { name: "updateRoom", input: { roomId, context, preferences } });
  }
});
test("preference ownership headers prevent stale account and session use before rate or data work", async () => {
  for (const headers of [
    { [messagingExpectedUserHeader]: "another", [messagingExpectedSessionHeader]: "notification-session" },
    { [messagingExpectedUserHeader]: "notification-owner", [messagingExpectedSessionHeader]: "revoked" },
    { [messagingExpectedUserHeader]: "notification-owner" },
  ] as Record<string, string>[]) {
    const f = await fixture(); assert.equal((await f.api.getGlobal(f.get("", headers))).status, 401);
    assert.equal((await f.api.updateRoom(f.patch({ revision: "0", mode: "inherit" }, headers), roomId)).status, 401);
    assert(f.calls.every(call => call.name === "authenticate"));
  }
});
test("strict global and room update validators reject arbitrary ownership, timestamps and durations", () => {
  for (const input of [null, [], {}, { revision: "0", enabled: true, sound: false, content: "generic", userId: "other" },
    { revision: "-1", enabled: true, sound: false, content: "generic" }, { revision: "0", enabled: "yes", sound: false, content: "generic" },
    { revision: "0", enabled: true, sound: false, content: "body" }]) assert.throws(() => validateGroupNotificationUpdate(input), ChatRoomError);
  for (const input of [{}, { revision: "0", mode: "muted", muteFor: 60 }, { revision: "0", mode: "enabled", muteFor: 3_600 },
    { revision: "0", mode: "muted", muteUntil: "2099-01-01" }, { revision: "0", mode: "muted", userId: "other" }, { revision: "0", mode: "bad" }, { revision: "0", mode: "muted", muteFor: null }]) assert.throws(() => validateRoomNotificationUpdate(input), ChatRoomError);
  for (const muteFor of [3_600, 28_800, 86_400, 604_800]) assert.deepEqual(validateRoomNotificationUpdate({ revision: "0", mode: "muted", muteFor }), { revision: "0", mode: "muted", muteFor });
});
test("preference HTTP rejects CSRF, unsafe methods and non-JSON writes before authentication", async () => {
  const f = await fixture();
  assert.equal((await f.api.updateGlobal(f.get())).status, 405);
  assert.equal((await f.api.updateGlobal(f.patch({}, { Origin: "https://elsewhere.example.test" }))).status, 403);
  assert.equal((await f.api.updateGlobal(f.patch({}, { "Content-Type": "text/plain" }))).status, 415);
  const absent = f.patch({}); absent.headers.delete("Origin"); assert.equal((await f.api.updateGlobal(absent)).status, 403);
  assert.equal((await f.api.getGlobal(f.get("", { "Sec-Fetch-Site": "cross-site" }))).status, 403);
  assert.deepEqual(f.calls, []);
});
test("preference HTTP bounds batches, fields, opaque contexts and request bytes", async () => {
  const f = await fixture();
  for (const query of ["?userId=other", "?rooms=invalid", `?rooms=${roomId},${roomId}`, "?rooms=&rooms=", "?rooms=" + Array.from({ length: 101 }, () => randomUUID()).join(",")]) assert.equal((await f.api.getRooms(f.get(query))).status, 400);
  assert.equal((await f.api.getGlobal(f.get("?userId=other"))).status, 400);
  assert.equal((await f.api.getRoom(f.get(), "invalid")).status, 404);
  const absent = f.patch({ revision: "0", mode: "inherit" }); absent.headers.delete("X-Chat-Context");
  assert.equal((await f.api.updateRoom(absent, roomId)).status, 409);
  assert.equal((await f.api.updateGlobal(f.patch(global, { "Content-Length": "65537" }))).status, 413);
  assert(!f.calls.some(call => ["getRooms", "getRoom", "updateRoom", "updateGlobal"].includes(call.name)));
});
test("preference failures are honest, structured and do not expose SQL or protected data", async () => {
  for (const [error, status, code] of [
    [new Error("SECRET database details"), 503, "UNAVAILABLE"],
    [new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
    [new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403, "FORBIDDEN"],
    [new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"],
    [new ChatRoomError("CONFLICT"), 409, "CONFLICT"],
  ] as const) {
    const f = await fixture(); f.fail(error); const response = await f.api.getGlobal(f.get());
    assert.equal(response.status, status); const body = await response.json(); assert.equal(body.error.code, code); assert(!JSON.stringify(body).includes("SECRET")); assert(!body.ok);
  }
  const f = await fixture(); f.limit(); const response = await f.api.getGlobal(f.get());
  assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "7"); assert(!f.calls.some(call => call.name === "getGlobal"));
});
