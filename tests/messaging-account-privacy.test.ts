import assert from "node:assert/strict";
import { test } from "node:test";
import { isAccountPrivacy, isAccountPrivacyUpdate, isAccountPrivacyVersion } from "../shared/account-privacy.js";
import { presencePublisherEligibilitySql } from "../shared/server/presence-eligibility.js";
import { createAccountPrivacyApi, type AccountPrivacyService } from "../src/lib/account-privacy/api.js";
import { AccountPrivacyError } from "../src/lib/account-privacy/repository.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";

const origin = "http://localhost:3000";
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "private-user" }, session: { id: "private-session" } }))(new Headers());
  const calls = { authenticated: 0, reads: 0, updates: 0, rates: [] as string[] };
  let failure: Error | undefined, allowed = true;
  const service: AccountPrivacyService = { actor, repository: {
    async get() { calls.reads++; if (failure) throw failure; return { eligible: true, shareOnlinePresence: false, version: "0" }; },
    async update(_actor, input) { calls.updates++; if (failure) throw failure; return { eligible: true, shareOnlinePresence: input.shareOnlinePresence, version: "1" }; },
    async rateLimit(_actor, action) { calls.rates.push(action); return { allowed, retryAfter: 17 }; },
  } };
  const api = createAccountPrivacyApi({ async getService() { calls.authenticated++; if (failure instanceof MessagingError) throw failure; return service; }, trustedOrigins: () => [origin] });
  const request = (method: string, value: unknown = { shareOnlinePresence: true, version: "0" }, extra: Record<string, string> = {}, query = "") => new Request(`${origin}/api/account/privacy${query}`, { method, headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...extra }, ...(method === "GET" ? {} : { body: JSON.stringify(value) }) });
  return { api, calls, request, fail(error: Error | undefined) { failure = error; }, rateLimit() { allowed = false; } };
}

test("account privacy DTOs accept only complete effective state, exact boolean updates and canonical int64 versions", () => {
  assert(isAccountPrivacy({ eligible: false, shareOnlinePresence: false, version: "0" }));
  assert(isAccountPrivacy({ eligible: true, shareOnlinePresence: true, version: "9223372036854775807" }));
  for (const version of [0, "01", "-1", "1.0", "9223372036854775808", "", null]) assert(!isAccountPrivacyVersion(version));
  for (const value of [{ eligible: false, shareOnlinePresence: true, version: "0" }, { eligible: true, shareOnlinePresence: false }, { eligible: true, shareOnlinePresence: false, version: "0", age: 18 }, null, []]) assert(!isAccountPrivacy(value));
  assert(isAccountPrivacyUpdate({ shareOnlinePresence: false, version: "0" }));
  for (const value of [{ shareOnlinePresence: "true", version: "0" }, { shareOnlinePresence: true, version: 0 }, { shareOnlinePresence: true, version: "0", userId: "other" }, { shareOnlinePresence: true, version: "0", eligible: true }]) assert(!isAccountPrivacyUpdate(value));
  assert.throws(() => presencePublisherEligibilitySql("malicious; alias", "profile"));
});

test("privacy handlers return only authoritative own state with private cache headers and independent read/write buckets", async () => {
  const f = await fixture();
  const read = await f.api.get(f.request("GET")); assert.equal(read.status, 200); assert.deepEqual(await read.json(), { eligible: true, shareOnlinePresence: false, version: "0" });
  const saved = await f.api.patch(f.request("PATCH")); assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { eligible: true, shareOnlinePresence: true, version: "1" });
  assert.deepEqual(f.calls.rates, ["privacy-read", "privacy-write"]);
  for (const response of [read, saved]) { assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.headers.get("vary"), "Cookie"); assert.equal(response.headers.get("x-content-type-options"), "nosniff"); }
});

test("privacy API rejects untrusted origins, cross-site requests, wrong content types, queries and methods before authority work", async () => {
  const f = await fixture();
  assert.equal((await f.api.patch(f.request("PATCH", undefined, { origin: "https://untrusted.example" }))).status, 403);
  assert.equal((await f.api.patch(new Request(`${origin}/api/account/privacy`, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" }))).status, 403);
  assert.equal((await f.api.get(f.request("GET", undefined, { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await f.api.get(f.request("GET", undefined, { origin: "null" }))).status, 403);
  assert.equal((await f.api.patch(f.request("PATCH", undefined, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await f.api.get(f.request("GET", undefined, {}, "?userId=another"))).status, 400);
  const wrong = await f.api.patch(f.request("POST")); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("allow"), "GET, PATCH");
  assert.equal(f.calls.authenticated, 0);
});

test("strict privacy bodies cannot select identity, age, eligibility or preference versions outside the canonical range", async () => {
  const f = await fixture();
  for (const input of [{ shareOnlinePresence: true }, { shareOnlinePresence: true, version: "0", userId: "another" }, { shareOnlinePresence: true, version: "0", ageCategory: "adult" }, { shareOnlinePresence: true, version: "0", eligible: true }, { shareOnlinePresence: true, version: "01" }, [], null]) assert.equal((await f.api.patch(f.request("PATCH", input))).status, 400);
  assert.equal(f.calls.updates, 0);
  const malformed = new Request(`${origin}/api/account/privacy`, { method: "PATCH", headers: { origin, "content-type": "application/json" }, body: "{not-json" });
  assert.equal((await f.api.patch(malformed)).status, 400);
  assert.equal((await f.api.patch(f.request("PATCH", { shareOnlinePresence: true, version: "0", padding: "x".repeat(1_024) }))).status, 413);
});

test("account-switch hints fence stale cookies before rates and private reads or writes", async () => {
  const f = await fixture();
  assert.equal((await f.api.get(f.request("GET", undefined, { [messagingExpectedUserHeader]: "other", [messagingExpectedSessionHeader]: "other" }))).status, 401);
  assert.equal((await f.api.patch(f.request("PATCH", undefined, { [messagingExpectedUserHeader]: "private-user" }))).status, 401);
  assert.equal(f.calls.reads + f.calls.updates + f.calls.rates.length, 0);
});

test("conflicts, eligibility rejection, rate limits and unavailable authority remain generic without leaking internal errors", async () => {
  const f = await fixture();
  for (const [error, status, code] of [[new AccountPrivacyError(409, "PREFERENCE_CONFLICT"), 409, "PREFERENCE_CONFLICT"], [new AccountPrivacyError(403, "FORBIDDEN"), 403, "FORBIDDEN"], [new Error("Private SQL credentials and profile records must not escape"), 503, "UNAVAILABLE"], [new MessagingError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"]] as const) {
    f.fail(error); const response = await f.api.patch(f.request("PATCH")); assert.equal(response.status, status); const text = await response.text(); assert(text.includes(code)); assert(!text.includes("credentials")); assert.equal(response.headers.get("cache-control"), "no-store");
  }
  f.fail(undefined); f.rateLimit(); const limited = await f.api.patch(f.request("PATCH")); assert.equal(limited.status, 429); assert.equal(limited.headers.get("retry-after"), "17");
});

test("streaming request bodies enforce the one-KiB boundary and reject invalid UTF-8 without mutation", async () => {
  const f = await fixture();
  for (const [bytes, status] of [[new Uint8Array(1_025), 413], [new Uint8Array([0xc3, 0x28]), 400]] as const) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); if (status === 400) controller.close(); }, cancel() { cancelled = true; } });
    const request = new Request(`${origin}/api/account/privacy`, Object.assign({ method: "PATCH", headers: { origin, "content-type": "application/json" }, body: stream }, { duplex: "half" }));
    assert.equal((await f.api.patch(request)).status, status); if (status === 413) assert(cancelled);
  }
  assert.equal(f.calls.updates, 0);
});
