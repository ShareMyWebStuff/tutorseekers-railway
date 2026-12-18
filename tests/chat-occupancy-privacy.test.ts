import assert from "node:assert/strict";
import { test } from "node:test";
import { isAccountPrivacy, isAccountPrivacyV2, isAccountPrivacyV3, isAccountPrivacyUpdateV2, isAccountPrivacyUpdateV3, type AccountPrivacyV3 } from "../shared/account-privacy";
import { createAccountPrivacyApi } from "../src/lib/account-privacy/api";
import { createPrivacyClient } from "../src/lib/presence/client/privacy-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";
import { MessagingClientError } from "../src/lib/messaging/client/errors";

const state: AccountPrivacyV3 = { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: false, version: "2" };
test("room presence consent uses a strict independent default-off negotiated DTO", () => {
  assert(isAccountPrivacyV3(state)); assert.equal(isAccountPrivacy(state), false); assert.equal(isAccountPrivacyV2(state), false);
  assert(isAccountPrivacyUpdateV3({ shareRoomPresence: true, version: "2" }));
  assert(!isAccountPrivacyUpdateV2({ shareRoomPresence: true, version: "2" }));
  for (const value of [{ ...state, shareRoomPresence: "yes" }, { ...state, userId: "other" }, { ...state, eligible: false }, Object.create(state)]) assert(!isAccountPrivacyV3(value));
  for (const value of [{ version: "2" }, { shareRoomPresence: true, version: "02" }, { shareRoomPresence: true, userId: "other", version: "2" }, { shareRoomPresence: 1, version: "2" }, { shareRoomPresence: true, version: "2", [Symbol("hidden")]: true }]) assert(!isAccountPrivacyUpdateV3(value));
});

test("privacy v3 API routes only validated own consent through the established authority and rate bucket", async () => {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "own-user" }, session: { id: "own-session" } }))(new Headers());
  const writes: unknown[] = [], rates: string[] = [];
  const api = createAccountPrivacyApi({ trustedOrigins: () => ["http://localhost:3000"], async getService() { return { actor, repository: {
    async get() { return { eligible: true, shareOnlinePresence: true, version: "2" }; }, async update() { throw new Error("Legacy mutation must not be used."); },
    async getV3() { return state; }, async updateV3(_actor, input) { writes.push(input); return { ...state, ...input, version: "3" }; },
    async rateLimit(_actor, action) { rates.push(action); return { allowed: true, retryAfter: 1 }; },
  } }; } });
  const request = (body?: unknown, version = "3") => new Request("http://localhost:3000/api/account/privacy", { method: body ? "PATCH" : "GET", headers: { "X-Account-Privacy-Version": version, ...(body ? { Origin: "http://localhost:3000", "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const read = await api.get(request()); assert.deepEqual(await read.json(), state); assert.equal(read.headers.get("cache-control"), "no-store");
  const saved = await api.patch(request({ shareRoomPresence: true, version: "2" })); assert.equal(saved.status, 200); assert.deepEqual(writes, [{ shareRoomPresence: true, version: "2" }]);
  assert.deepEqual(await saved.json(), { ...state, shareRoomPresence: true, version: "3" }); assert.deepEqual(rates, ["privacy-read", "privacy-write"]);
  assert.equal((await api.patch(request({ shareRoomPresence: true, version: "2" }, "2"))).status, 400);
  assert.equal((await api.patch(request({ shareRoomPresence: true, version: "2", userId: "other" }))).status, 400); assert.equal(writes.length, 1);
});

test("room consent client uses current identity hints and v3 without broadening the v2 contract", async t => {
  const seen: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => { seen.push(init); return Response.json({ ...state, shareRoomPresence: true, version: "3" }); });
  const api = createPrivacyClient({ userId: "own-user", sessionId: "own-session" });
  const value = await api.saveV3({ shareRoomPresence: true, version: "2" }); assert(isAccountPrivacyV3(value)); assert(value.shareOnlinePresence && value.sendReadReceipts && value.shareRoomPresence);
  assert.equal(new Headers(seen[0].headers).get("X-Account-Privacy-Version"), "3"); assert.deepEqual(JSON.parse(String(seen[0].body)), { shareRoomPresence: true, version: "2" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ eligible: true, shareOnlinePresence: true, version: "3" }));
  await assert.rejects(api.saveV3({ shareRoomPresence: true, version: "3" }), error => error instanceof MessagingClientError && error.status === 503);
});
