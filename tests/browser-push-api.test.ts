import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createBrowserPushApi, type BrowserPushApiService } from "../src/lib/push/api.js";
import { BrowserPushError } from "../src/lib/push/repository.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";
import { pushDeviceHeader, pushGenerationHeader } from "../shared/browser-push.js";

const origin = "http://localhost:3000";
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "private-user" }, session: { id: "private-session" } }))(new Headers());
  const status = { configured: false, eligible: true, browserNotificationsEnabled: false, version: "0", deviceCount: 0, currentDevice: null, registrationGeneration: null, vapidPublicKey: null, ownerToken: null };
  const calls = { auth: 0, reads: 0, writes: 0, endpointRates: 0, actions: [] as string[] }; let error: Error | undefined, allowed = true, endpointAllowed = true;
  const repository: BrowserPushApiService["repository"] = {
    async get() { calls.reads++; if (error) throw error; return status; },
    async preference() { calls.writes++; if (error) throw error; return status; },
    async register() { calls.writes++; if (error) throw error; return status; },
    async remove() { calls.writes++; if (error) throw error; return { revoked: true, generation: null }; },
    async disableAll() { calls.writes++; if (error) throw error; return status; },
    async rateLimit(_actor, action) { calls.actions.push(action); return { allowed, retryAfter: 19 }; },
    async endpointRate() { calls.endpointRates++; return { allowed: endpointAllowed, retryAfter: 23 }; },
  };
  const api = createBrowserPushApi({ async getService() { calls.auth++; if (error instanceof MessagingError) throw error; return { actor, repository }; }, trustedOrigins: () => [origin] });
  const request = (method = "GET", input: unknown = {}, headers: Record<string, string> = {}, query = "") => new Request(`${origin}/api/notifications/push/status${query}`, { method, headers: { ...(method === "GET" ? {} : { origin, "content-type": "application/json" }), ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(input) }) });
  return { api, calls, request, fail(value: Error | undefined) { error = value; }, rateLimit() { allowed = false; }, endpointRateLimit() { endpointAllowed = false; } };
}
function registration() { const curve = createECDH("prime256v1"); curve.generateKeys(); return { deviceId: randomUUID(), expectedGeneration: null, version: "0", subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } }; }

test("push handlers expose only authenticated own state with private cache headers and separate action limits", async () => {
  const f = await fixture(); const responses = [await f.api.status(f.request()), await f.api.preferences(f.request("PATCH", { browserNotificationsEnabled: true, version: "0" })), await f.api.register(f.request("POST", registration())), await f.api.remove(f.request("DELETE", { deviceId: randomUUID(), generation: randomUUID() })), await f.api.disableAll(f.request("DELETE", { version: "0" }))];
  for (const response of responses) { assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store"); assert.equal(response.headers.get("vary"), "Cookie"); assert.equal(response.headers.get("x-content-type-options"), "nosniff"); }
  assert.deepEqual(f.calls.actions, ["push-status", "push-preferences", "push-register", "push-remove", "push-preferences"]); assert.equal(f.calls.endpointRates, 1);
});

test("push CSRF, origins, content types, query privacy and methods fail before authority work", async () => {
  const f = await fixture();
  assert.equal((await f.api.status(f.request("GET", {}, {}, "?endpoint=private"))).status, 400);
  assert.equal((await f.api.status(f.request("GET", {}, { origin: "https://attacker.test" }))).status, 403);
  assert.equal((await f.api.status(f.request("GET", {}, { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await f.api.preferences(f.request("PATCH", {}, { origin: "null" }))).status, 403);
  assert.equal((await f.api.preferences(new Request(origin, { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" }))).status, 403);
  assert.equal((await f.api.preferences(f.request("PATCH", {}, { "content-type": "text/plain" }))).status, 415);
  const wrong = await f.api.status(f.request("POST")); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("allow"), "GET"); assert.equal(f.calls.auth, 0);
});

test("account and device ownership hints reject stale account requests before private data or quotas", async () => {
  const f = await fixture();
  const identityHints: Record<string, string>[] = [{ [messagingExpectedUserHeader]: "other", [messagingExpectedSessionHeader]: "other" }, { [messagingExpectedUserHeader]: "private-user" }];
  const deviceHints: Record<string, string>[] = [{ [pushDeviceHeader]: "invalid" }, { [pushGenerationHeader]: randomUUID() }];
  for (const headers of identityHints) assert.equal((await f.api.status(f.request("GET", {}, headers))).status, 401);
  for (const headers of deviceHints) assert.equal((await f.api.status(f.request("GET", {}, headers))).status, 400);
  assert.equal(f.calls.reads + f.calls.writes + f.calls.actions.length, 0);
});

test("strict push bodies reject identity, eligibility, endpoint bypasses and malformed crypto before endpoint SQL", async () => {
  const f = await fixture();
  for (const input of [{ browserNotificationsEnabled: true }, { browserNotificationsEnabled: true, version: "01" }, { browserNotificationsEnabled: true, version: "0", eligible: true }, { browserNotificationsEnabled: true, version: "0", userId: "other" }, null, []]) assert.equal((await f.api.preferences(f.request("PATCH", input))).status, 400);
  const good = registration();
  for (const input of [{ ...good, subscription: { ...good.subscription, endpoint: "https://127.0.0.1/private" } }, { ...good, subscription: { ...good.subscription, keys: { ...good.subscription.keys, p256dh: Buffer.alloc(65, 4).toString("base64url") } } }, { ...good, ownerToken: "untrusted" }]) assert.equal((await f.api.register(f.request("POST", input))).status, 400);
  assert.equal(f.calls.endpointRates + f.calls.writes, 0);
});

test("push payload limit is enforced for declared and streaming sizes and rejects malformed UTF-8", async () => {
  const f = await fixture(); assert.equal((await f.api.preferences(f.request("PATCH", {}, { "content-length": "8193" }))).status, 413);
  for (const [bytes, expected] of [[new Uint8Array(8193), 413], [new Uint8Array([0xc3, 0x28]), 400]] as const) {
    let cancelled = false; const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); if (expected === 400) controller.close(); }, cancel() { cancelled = true; } });
    const request = new Request(origin, Object.assign({ method: "PATCH", headers: { origin, "content-type": "application/json" }, body: stream }, { duplex: "half" }));
    assert.equal((await f.api.preferences(request)).status, expected); if (expected === 413) assert(cancelled);
  }
  assert.equal(f.calls.writes, 0);
});

test("push API errors and account or endpoint throttles never expose subscription or database details", async () => {
  const f = await fixture();
  for (const [error, status] of [[new BrowserPushError(409, "PREFERENCE_CONFLICT"), 409], [new BrowserPushError(403, "FORBIDDEN"), 403], [new Error("Private SQL endpoint/key/credentials"), 503], [new MessagingError("AUTHENTICATION_REQUIRED"), 401]] as const) { f.fail(error); const response = await f.api.status(f.request()); assert.equal(response.status, status); assert(!(await response.text()).includes("SQL")); }
  f.fail(undefined); f.endpointRateLimit(); const endpoint = await f.api.register(f.request("POST", registration())); assert.equal(endpoint.status, 429); assert.equal(endpoint.headers.get("retry-after"), "23"); assert.equal(f.calls.writes, 0);
  f.rateLimit(); const account = await f.api.status(f.request()); assert.equal(account.status, 429); assert.equal(account.headers.get("retry-after"), "19");
});

test("aborting a held request body cancels its reader without applying a subscription or preference", async () => {
  const f = await fixture(), controller = new AbortController(); let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const request = new Request(origin, Object.assign({ method: "PATCH", headers: { origin, "content-type": "application/json" }, body: stream, signal: controller.signal }, { duplex: "half" }));
  const pending = f.api.preferences(request); controller.abort(); assert.equal((await pending).status, 400); assert(cancelled); assert.equal(f.calls.writes, 0);
});
