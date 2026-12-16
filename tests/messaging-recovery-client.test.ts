import assert from "node:assert/strict";
import { test } from "node:test";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { messagingSyncCursorHeader } from "../shared/messaging-sync.js";

const response = { version: 1, nextCursor: "opaque.current", hasMore: false, requiresFullSync: false, changes: [] };

test("sync uses a private cursor header, current ownership, no-store and bounded numeric pagination", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: unknown, options: RequestInit) => {
    calls++; assert.equal(url, "/api/messaging/sync?limit=100"); const headers = new Headers(options.headers); assert.equal(headers.get(messagingSyncCursorHeader), "opaque.previous"); assert.equal(headers.get("X-Messaging-Expected-User"), "member"); assert.equal(headers.get("X-Messaging-Expected-Session"), "session"); assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin"); return Response.json(response);
  });
  const api = createMessagingClient({ userId: "member", sessionId: "session" }); await api.sync({ cursor: "opaque.previous" });
  for (const options of [{ limit: 201 }, { limit: 0 }, { limit: 1.5 }, { cursor: "private\nheader" }]) await assert.rejects(api.sync(options), (error: unknown) => error instanceof MessagingClientError && error.status === 400);
  assert.equal(calls, 1);
});

test("malformed recovery pages are rejected before their cursor or changes reach state", async (t) => {
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  for (const value of [{ ...response, version: 3 }, { ...response, extra: true }, { ...response, nextCursor: "" }, { ...response, requiresFullSync: true, hasMore: true }, { ...response, changes: [{ type: "conversation.changed", conversationId: "wrong" }] }, { ...response, changes: Array.from({ length: 201 }, () => ({ type: "conversation.changed", conversationId: null })) }]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(value)); await assert.rejects(api.sync(), (error: unknown) => error instanceof MessagingClientError && error.status === 503);
  }
});

test("sync Retry-After neither consumes nor blocks the existing browse action", async (t) => {
  let syncs = 0; let lists = 0;
  t.mock.method(globalThis, "fetch", async (url: unknown) => { if (String(url).includes("/sync?")) { syncs++; return Response.json({}, { status: 429, headers: { "Retry-After": "60" } }); } lists++; return Response.json({ items: [], nextCursor: null, capabilities: { canStart: false, mode: "unavailable", linkedStudents: [], guardians: [], message: null } }); });
  const api = createMessagingClient({ userId: "member", sessionId: "session" }); await assert.rejects(api.sync(), (error: unknown) => error instanceof MessagingClientError && error.status === 429); await assert.rejects(api.sync(), (error: unknown) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs > 59_000); await api.conversations({ folder: "all", search: "" }); assert.equal(syncs, 1); assert.equal(lists, 1);
});
