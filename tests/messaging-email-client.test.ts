import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmailPreferenceClient } from "../src/lib/email-notifications/client.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";

const status = { configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 15 };
const identity = { userId: "email-client-user", sessionId: "email-client-session" };

test("email client uses only the same-origin preference endpoint, exact mutation body and current ownership hints", async () => {
  const calls: RequestInit[] = [];
  const fetcher: typeof fetch = async (input, options) => { assert.equal(input, "/api/notifications/email/preferences"); calls.push(options!); return Response.json(status); };
  const api = createEmailPreferenceClient(identity, fetcher);
  await api.get(new AbortController().signal); await api.update({ emailNotificationsEnabled: true, version: "0" }, new AbortController().signal);
  for (const request of calls) { const headers = new Headers(request.headers); assert.equal(headers.get(messagingExpectedUserHeader), identity.userId); assert.equal(headers.get(messagingExpectedSessionHeader), identity.sessionId); assert.equal(request.credentials, "same-origin"); assert.equal(request.cache, "no-store"); }
  assert.equal(calls[0].method, "GET"); assert.equal(calls[0].body, undefined); assert.equal(calls[1].method, "PATCH"); assert.deepEqual(JSON.parse(String(calls[1].body)), { emailNotificationsEnabled: true, version: "0" });
});

test("email client rejects malformed or identity-bearing responses without exposing private payloads", async () => {
  for (const value of [{ ...status, email: "private@example.test" }, { ...status, version: "01" }, { ...status, delayMinutes: 0 }, null]) {
    const api = createEmailPreferenceClient(identity, async () => Response.json(value));
    await assert.rejects(api.get(new AbortController().signal), (error: unknown) => error instanceof MessagingClientError && error.status === 503 && !error.message.includes("private@example.test"));
  }
});

test("email client never automatically replays rejected updates and retains provider-independent Retry-After", async () => {
  for (const status of [401, 403, 409, 429, 503]) {
    let calls = 0; const api = createEmailPreferenceClient(identity, async () => { calls++; return Response.json({ sensitive: "ignored" }, { status, headers: { "Retry-After": "23" } }); });
    await assert.rejects(api.update({ emailNotificationsEnabled: true, version: "0" }, new AbortController().signal), (error: unknown) => error instanceof MessagingClientError && error.status === status && (status !== 429 || error.retryAfterMs === 23_000));
    assert.equal(calls, 1);
  }
});

test("email cancellation rejects an old account request even when its transport ignores AbortSignal", async () => {
  let finish!: (response: Response) => void; const pending = new Promise<Response>((resolve) => { finish = resolve; });
  const api = createEmailPreferenceClient(identity, async () => pending), abort = new AbortController();
  const requested = api.get(abort.signal); abort.abort(); await assert.rejects(requested, (error: unknown) => error instanceof DOMException && error.name === "AbortError");
  finish(Response.json(status)); await new Promise<void>((resolve) => setImmediate(resolve));
});
