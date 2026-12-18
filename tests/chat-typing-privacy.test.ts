import assert from "node:assert/strict";
import { test } from "node:test";
import { accountPrivacyTypingVersion, isAccountPrivacyV3, isAccountPrivacyV4, isAccountPrivacyUpdateV3, isAccountPrivacyUpdateV4, type AccountPrivacyV4 } from "../shared/account-privacy";
import { createAccountPrivacyApi } from "../src/lib/account-privacy/api";
import { createPrivacyClient } from "../src/lib/presence/client/privacy-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";
import { MessagingClientError } from "../src/lib/messaging/client/errors";

const state: AccountPrivacyV4 = { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: true, shareRoomTyping: false, version: "4" };
const origin = "http://localhost:3000";
function request(body?: unknown, version = accountPrivacyTypingVersion, extra: Record<string, string> = {}) {
  return new Request(origin + "/api/account/privacy", { method: body ? "PATCH" : "GET", headers: { "X-Account-Privacy-Version": version, ...extra, ...(body ? { Origin: origin, "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
test("room typing has a strict independent versioned consent contract and rejects legacy implicit opt-in", () => {
  assert(isAccountPrivacyV4(state));
  assert.equal(isAccountPrivacyV3(state), false);
  assert(isAccountPrivacyUpdateV4({ shareRoomTyping: true, version: "4" }));
  assert(!isAccountPrivacyUpdateV3({ shareRoomTyping: true, version: "4" }));
  assert(isAccountPrivacyV4({ ...state, shareRoomPresence: false, shareRoomTyping: true }), "Saved typing opt-in is independent; publication separately requires room visibility.");
  const legacy = Object.fromEntries(Object.entries(state).filter(([field]) => field !== "shareRoomTyping"));
  assert(!isAccountPrivacyV4(legacy));
  for (const value of [{ ...state, shareRoomTyping: "true" }, { ...state, shareRoomTyping: undefined }, { ...state, eligible: false }, { ...state, userId: "other" }, Object.create(state), { ...state, [Symbol("hidden")]: true }]) assert(!isAccountPrivacyV4(value));
  for (const value of [{ version: "4" }, { version: "04", shareRoomTyping: true }, { version: "4", shareRoomTyping: 1 }, { version: "4", shareRoomTyping: true, userId: "other" }, Object.create({ version: "4", shareRoomTyping: true }), { version: "4", shareRoomTyping: true, [Symbol("hidden")]: true }]) assert(!isAccountPrivacyUpdateV4(value));
});

test("privacy v4 API authorizes only validated own typing consent with shared rate and version fencing", async () => {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "own-user" }, session: { id: "own-session" } }))(new Headers());
  const writes: unknown[] = [], rates: string[] = [];
  const api = createAccountPrivacyApi({ trustedOrigins: () => [origin], async getService() { return { actor, repository: {
    async get() { return { eligible: true, shareOnlinePresence: true, version: "4" }; }, async update() { throw new Error("No legacy write."); },
    async getV4() { return state; }, async updateV4(_actor, input) { writes.push(input); return { ...state, ...input, version: "5" }; },
    async rateLimit(_actor, action) { rates.push(action); return { allowed: true, retryAfter: 1 }; },
  } }; } });
  const read = await api.get(request()); assert.deepEqual(await read.json(), state); assert.equal(read.headers.get("cache-control"), "no-store");
  const saved = await api.patch(request({ shareRoomTyping: true, version: "4" })); assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ...state, shareRoomTyping: true, version: "5" });
  assert.deepEqual(writes, [{ shareRoomTyping: true, version: "4" }]); assert.deepEqual(rates, ["privacy-read", "privacy-write"]);
  assert.equal((await api.patch(request({ shareRoomTyping: true, version: "4" }, "3"))).status, 400);
  assert.equal((await api.patch(request({ shareRoomTyping: true, version: "4", userId: "other" }))).status, 400);
  assert.equal((await api.patch(request({ shareRoomTyping: true, version: "4" }, "4", { "X-Messaging-Expected-User": "another-user" }))).status, 401);
  assert.equal(writes.length, 1);
});

test("privacy v4 fails unavailable when its repository capability is absent", async () => {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "own-user" }, session: { id: "own-session" } }))(new Headers());
  const api = createAccountPrivacyApi({ trustedOrigins: () => [origin], async getService() { return { actor, repository: {
    async get() { return { eligible: true, shareOnlinePresence: true, version: "4" }; }, async update() { throw new Error("No legacy write."); },
    async rateLimit() { return { allowed: true, retryAfter: 1 }; },
  } }; } });
  assert.equal((await api.get(request())).status, 503);
  assert.equal((await api.patch(request({ shareRoomTyping: true, version: "4" }))).status, 503);
});

test("typing consent client negotiates v4 and requires an explicit v4 confirmation for its mutation", async t => {
  const seen: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => { seen.push(init); return Response.json({ ...state, shareRoomTyping: true, version: "5" }); });
  const api = createPrivacyClient({ userId: "own-user", sessionId: "own-session" });
  const value = await api.saveV4({ shareRoomTyping: true, version: "4" }); assert(isAccountPrivacyV4(value)); assert(value.shareRoomTyping && value.shareRoomPresence && value.shareOnlinePresence && value.sendReadReceipts);
  assert.equal(new Headers(seen[0].headers).get("X-Account-Privacy-Version"), "4");
  assert.deepEqual(JSON.parse(String(seen[0].body)), { shareRoomTyping: true, version: "4" });
  const legacy = Object.fromEntries(Object.entries(state).filter(([field]) => field !== "shareRoomTyping"));
  t.mock.method(globalThis, "fetch", async () => Response.json(legacy));
  const old = await api.getV4(); assert.equal("shareRoomTyping" in old && old.shareRoomTyping === true, false);
  await assert.rejects(api.saveV4({ shareRoomTyping: true, version: "4" }), error => error instanceof MessagingClientError && error.status === 503);
});

test("typing consent client retains legacy reads but never infers consent from room sharing", async t => {
  const api = createPrivacyClient({ userId: "own-user", sessionId: "own-session" });
  for (const legacy of [
    { eligible: true, shareOnlinePresence: true, version: "4" },
    { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, version: "4" },
    { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: true, version: "4" },
  ]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(legacy));
    const result = await api.getV4(); assert.equal("shareRoomTyping" in result && result.shareRoomTyping === true, false);
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...state, shareRoomTyping: null }));
  await assert.rejects(api.getV4(), error => error instanceof MessagingClientError && error.status === 503);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(api.getV4(), error => error instanceof MessagingClientError && error.status === 503);
});
