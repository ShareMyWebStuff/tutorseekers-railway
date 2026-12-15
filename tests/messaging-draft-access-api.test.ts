import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { conversationAccessSql } from "../shared/server/messaging-access-sql.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";

test("migration011 embeds the exact central read policy instead of a second permission matrix", async () => {
  const source = await readFile(resolve(__dirname, "../db/migrations/011_messaging_read_access_generations.sql"), "utf8");
  const embedded = /\$read_policy\$([\s\S]*?)\$read_policy\$/.exec(source);
  assert(embedded);
  const expected = conversationAccessSql({ userAlias: "recipient" }).replace(/\b(FROM|JOIN) (conversation_participant|messaging_identity|messaging_profile|guardian_student|user_block|"user")(?=\s)/g, "$1 %1$I.$2");
  assert.equal(embedded[1].trim(), expected.trim(), "A changed read policy requires a reviewed additive generation-trigger migration.");
  assert.doesNotMatch(source, /SECURITY\s+DEFINER|DISABLE\s+TRIGGER|\bTRUNCATE\b/i);
});

test("the private draft access client posts only normalized deduplicated identifiers with session ownership", async (t) => {
  const oldFetch = globalThis.fetch; t.after(() => { globalThis.fetch = oldFetch; });
  const id = randomUUID(); let requests = 0;
  globalThis.fetch = async (input, init) => {
    requests++; assert.equal(input, "/api/messaging/draft-access"); assert.equal(init?.method, "POST");
    assert.equal(init?.cache, "no-store"); assert.equal(init?.credentials, "same-origin");
    assert.deepEqual(JSON.parse(String(init?.body)), { conversationIds: [id] });
    const headers = new Headers(init?.headers); assert.equal(headers.get("X-Messaging-Expected-User"), "member"); assert.equal(headers.get("X-Messaging-Expected-Session"), "session");
    return Response.json({ items: [{ conversationId: id, canRead: true, readAccessGeneration: "9223372036854775807" }] });
  };
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  assert.equal((await api.draftAccess([id.toUpperCase(), id])).items[0].readAccessGeneration, "9223372036854775807");
  await assert.rejects(api.draftAccess(Array.from({ length: 21 }, () => id)), (error: unknown) => error instanceof MessagingClientError && error.status === 400);
  assert.equal(requests, 1);
});

test("malformed permission coverage, flags, tokens and private extras are safe retryable errors", async (t) => {
  const oldFetch = globalThis.fetch; t.after(() => { globalThis.fetch = oldFetch; });
  const id = randomUUID(), other = randomUUID();
  const valid = { conversationId: id, canRead: true, readAccessGeneration: "2" };
  const cases: unknown[] = [
    { items: [] }, { items: [valid, valid] }, { items: [{ ...valid, conversationId: other }] },
    { items: [{ ...valid, canRead: "true" }] }, { items: [{ ...valid, readAccessGeneration: null }] },
    { items: [{ ...valid, readAccessGeneration: "01" }] }, { items: [{ ...valid, readAccessGeneration: "9223372036854775808" }] },
    { items: [{ ...valid, canRead: false }] }, { items: [{ ...valid, subject: "private" }] }, { items: [valid], userId: "member" },
  ];
  const api = createMessagingClient({ userId: "member", sessionId: "session" });
  for (const value of cases) { globalThis.fetch = async () => Response.json(value); await assert.rejects(api.draftAccess([id]), (error: unknown) => error instanceof MessagingClientError && error.status === 503); }
  globalThis.fetch = async () => Response.json({ items: [{ conversationId: id, canRead: false, readAccessGeneration: null }] });
  assert.equal((await api.draftAccess([id])).items[0].canRead, false);
});

test("draft access rate deadlines prevent repeat HTTP while other browsing remains independent", async (t) => {
  const oldFetch = globalThis.fetch; t.after(() => { globalThis.fetch = oldFetch; });
  let requests = 0;
  globalThis.fetch = async (url) => { requests++; return String(url).endsWith("draft-access") ? new Response(null, { status: 429, headers: { "Retry-After": "60" } }) : Response.json({ unreadMessages: "0", unreadConversations: "0" }); };
  const api = createMessagingClient({ userId: "member", sessionId: "session" }), id = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(api.draftAccess([id]), (error: unknown) => error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs > 59_000);
  assert.equal(requests, 1); await api.getUnreadCounts(); assert.equal(requests, 2);
});
