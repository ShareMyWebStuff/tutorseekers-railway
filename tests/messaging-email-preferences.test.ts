import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmailPreferenceApi, type EmailPreferenceApiService } from "../src/lib/email-notifications/api.js";
import { EmailPreferenceError } from "../src/lib/email-notifications/repository.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";
import { isEmailNotificationPreference, isEmailNotificationPreferenceUpdate, isEmailPreferenceVersion } from "../shared/email-notifications.js";

const origin = "http://localhost:3000";
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "email-fixture-user" }, session: { id: "email-fixture-session" } }))(new Headers());
  const value = { configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 15 };
  const calls = { authority: 0, reads: 0, writes: 0, actions: [] as string[] };
  let failure: Error | undefined, allowed = true;
  const repository: EmailPreferenceApiService["repository"] = {
    async get() { calls.reads++; if (failure) throw failure; return value; },
    async update(_actor, input) { calls.writes++; if (failure) throw failure; return { ...value, ...input }; },
    async rateLimit(_actor, action) { calls.actions.push(action); return { allowed, retryAfter: 17 }; },
  };
  const api = createEmailPreferenceApi({ async getService() { calls.authority++; if (failure instanceof MessagingError) throw failure; return { actor, repository }; }, trustedOrigins: () => [origin] });
  const request = (method = "GET", input: unknown = {}, headers: Record<string, string> = {}, query = "") => new Request(`${origin}/api/notifications/email/preferences${query}`, { method, headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(input) }) });
  return { api, value, calls, request, fail(value: Error | undefined) { failure = value; }, limit() { allowed = false; } };
}

test("email preference contracts use exact own fields and canonical shared CAS versions", () => {
  for (const value of ["0", "1", "9223372036854775807"]) assert(isEmailPreferenceVersion(value));
  for (const value of [0, "01", "-1", "9223372036854775808", "1.0", " 1", null]) assert(!isEmailPreferenceVersion(value));
  assert(isEmailNotificationPreferenceUpdate({ emailNotificationsEnabled: true, version: "0" }));
  for (const value of [{ emailNotificationsEnabled: true }, { emailNotificationsEnabled: 1, version: "0" }, { emailNotificationsEnabled: true, version: "0", userId: "someone-else" }, { emailNotificationsEnabled: true, version: "0", emailVerified: true }, []]) assert(!isEmailNotificationPreferenceUpdate(value));
  assert(isEmailNotificationPreference({ configured: false, eligible: false, emailVerified: false, emailNotificationsEnabled: true, version: "3", delayMinutes: 15 }), "A persisted opt-in must remain distinguishable from current eligibility so it can be disabled.");
  assert(!isEmailNotificationPreference({ configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 0 }));
});

test("email GET is read-only and authenticated own preferences have private headers and independent quotas", async () => {
  const f = await fixture();
  const read = await f.api.get(f.request());
  assert.equal(read.status, 200); assert.deepEqual(await read.json(), f.value); assert.equal(f.calls.writes, 0);
  const saved = await f.api.update(f.request("PATCH", { emailNotificationsEnabled: true, version: "0" }));
  assert.equal(saved.status, 200); assert.equal((await saved.json()).emailNotificationsEnabled, true);
  for (const response of [read, saved]) { assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.headers.get("vary"), "Cookie"); assert.equal(response.headers.get("x-content-type-options"), "nosniff"); }
  assert.deepEqual(f.calls.actions, ["email-status", "email-preferences"]); assert.equal(f.calls.writes, 1);
});

test("email preference CSRF, query, content-type and method checks run before authority work", async () => {
  const f = await fixture();
  assert.equal((await f.api.get(f.request("GET", {}, {}, "?userId=other"))).status, 400);
  assert.equal((await f.api.get(f.request("GET", {}, { origin: "https://untrusted.example" }))).status, 403);
  assert.equal((await f.api.get(f.request("GET", {}, { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await f.api.update(f.request("PATCH", {}, { origin: "null" }))).status, 403);
  assert.equal((await f.api.update(new Request(origin, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" }))).status, 403);
  assert.equal((await f.api.update(f.request("PATCH", {}, { "content-type": "text/plain" }))).status, 415);
  const wrong = await f.api.update(f.request()); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("allow"), "PATCH");
  assert.equal(f.calls.authority, 0); assert.equal(f.calls.writes, 0);
});

test("stale account and session ownership hints reject before reading or modifying another account", async () => {
  const f = await fixture();
  const hints: Record<string, string>[] = [{ [messagingExpectedUserHeader]: "other", [messagingExpectedSessionHeader]: "other" }, { [messagingExpectedUserHeader]: "email-fixture-user" }, { [messagingExpectedUserHeader]: "email-fixture-user", [messagingExpectedSessionHeader]: "old-session" }];
  for (const headers of hints) {
    assert.equal((await f.api.get(f.request("GET", {}, headers))).status, 401);
    assert.equal((await f.api.update(f.request("PATCH", { emailNotificationsEnabled: false, version: "0" }, headers))).status, 401);
  }
  assert.equal(f.calls.reads + f.calls.writes + f.calls.actions.length, 0);
});

test("email mutation rejects identity, verification, provider and unsupported preference fields", async () => {
  const f = await fixture();
  for (const input of [{ emailNotificationsEnabled: true, version: "0", userId: "other" }, { emailNotificationsEnabled: true, version: "0", emailVerified: true }, { emailNotificationsEnabled: true, version: "0", eligible: true }, { emailNotificationsEnabled: true, version: "0", provider: "log" }, { emailNotificationsEnabled: true, version: "0", browserNotificationsEnabled: true }, { emailNotificationsEnabled: true, version: "00" }, null]) assert.equal((await f.api.update(f.request("PATCH", input))).status, 400);
  assert.equal(f.calls.writes, 0);
});

test("email request bodies enforce declared and actual size bounds and strict UTF-8", async () => {
  const f = await fixture();
  assert.equal((await f.api.update(f.request("PATCH", {}, { "content-length": "1025" }))).status, 413);
  assert.equal((await f.api.update(f.request("PATCH", {}, { "content-length": "invalid" }))).status, 400);
  for (const [input, expected] of [[new Uint8Array(1025), 413], [new Uint8Array([0xc3, 0x28]), 400]] as const) {
    const request = new Request(origin, { method: "PATCH", headers: { origin, "content-type": "application/json" }, body: input });
    assert.equal((await f.api.update(request)).status, expected);
  }
  const aborted = new AbortController(); aborted.abort();
  assert.equal((await f.api.update(new Request(origin, { method: "PATCH", headers: { origin, "content-type": "application/json" }, body: "{}", signal: aborted.signal }))).status, 400);
  assert.equal(f.calls.writes, 0);
});

test("email preference conflicts, policy denials and rate limits retain safe categories without leaking internal errors", async () => {
  const f = await fixture();
  for (const [status, code] of [[409, "PREFERENCE_CONFLICT"], [403, "FORBIDDEN"], [503, "UNAVAILABLE"]] as const) {
    f.fail(new EmailPreferenceError(status, code)); const response = await f.api.update(f.request("PATCH", { emailNotificationsEnabled: true, version: "0" })); assert.equal(response.status, status); assert.equal((await response.json()).error.code, code);
  }
  f.fail(new Error("private-recipient@example.test secret-api-key confidential SQL"));
  const unavailable = await f.api.get(f.request()); assert.equal(unavailable.status, 503); assert.doesNotMatch(await unavailable.text(), /private-recipient|secret-api-key|confidential SQL/);
  f.fail(undefined); f.limit(); const limited = await f.api.get(f.request()); assert.equal(limited.status, 429); assert.equal(limited.headers.get("retry-after"), "17");
});

test("email authority failures remain unauthenticated and cannot mutate preferences", async () => {
  const f = await fixture(); f.fail(new MessagingError("AUTHENTICATION_REQUIRED"));
  assert.equal((await f.api.get(f.request())).status, 401); assert.equal((await f.api.update(f.request("PATCH", { emailNotificationsEnabled: true, version: "0" }))).status, 401); assert.equal(f.calls.writes, 0);
});
