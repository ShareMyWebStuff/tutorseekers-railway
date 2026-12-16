import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { createPrivacyClient } from "../src/lib/presence/client/privacy-api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";

const identity = { userId: "fictional-member", sessionId: "fictional-session" };
const id = randomUUID();
const witness = { proof: `r1.ZmljdGlvbmFs.${"a".repeat(43)}`, fromSequence: "950", toSequence: "1000" };
const unavailable = (conversationId: string) => ({ conversationId, available: false, revision: "0", policyGeneration: "0", disclosureGeneration: "0", delivered: [], read: [], latestOutgoing: null });

test("delivery sends only bounded signed ranges with current identity hints and no cache", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    calls++; assert.equal(url, `/api/messaging/conversations/${id}/delivery`); assert.equal(options.method, "PATCH"); assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin");
    const headers = new Headers(options.headers); assert.equal(headers.get("X-Messaging-Expected-User"), identity.userId); assert.equal(headers.get("X-Messaging-Expected-Session"), identity.sessionId); assert.equal(headers.get("X-Messaging-Receipts"), "1");
    assert.deepEqual(JSON.parse(options.body as string), { proofs: [witness] }); return Response.json({ accepted: true, revision: "9007199254740993" });
  });
  const api = createMessagingClient(identity); assert.equal((await api.delivery(id, [witness])).revision, "9007199254740993"); assert.equal(calls, 1);
  await assert.rejects(api.delivery(id, Array(9).fill(witness)), (error) => error instanceof MessagingClientError && error.status === 400); assert.equal(calls, 1);
});

test("private sequence-only reads remain unchanged and observed witnesses are optional bounded additions", async (t) => {
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => { bodies.push(JSON.parse(options.body as string)); return Response.json({ lastReadSequence: "1000", unreadCount: "0" }); });
  const api = createMessagingClient(identity); await api.read(id, "1000"); await api.read(id, "1000", undefined, [witness]);
  assert.deepEqual(bodies, [{ sequence: "1000" }, { sequence: "1000", proofs: [witness] }]);
  await assert.rejects(api.read(id, "1000", undefined, Array(9).fill(witness)), (error) => error instanceof MessagingClientError && error.status === 400); assert.equal(bodies.length, 2);
});

test("receipt metadata uses one batchedPOST and rejects incomplete or internally inconsistent projections", async (t) => {
  let response = { items: [unavailable(id)] } as unknown;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => { assert.equal(url, "/api/messaging/receipts"); assert.equal(options.method, "POST"); assert.deepEqual(JSON.parse(options.body as string), { conversationIds: [id], window: { conversationId: id, fromSequence: "950", toSequence: "1000" } }); return Response.json(response); });
  const api = createMessagingClient(identity); const input = { conversationIds: [id], window: { conversationId: id, fromSequence: "950", toSequence: "1000" } };
  assert.equal((await api.receipts(input)).items[0].available, false);
  response = { items: [] }; await assert.rejects(api.receipts(input), (error) => error instanceof MessagingClientError && error.status === 503);
  response = { items: [{ ...unavailable(id), available: true, revision: "1", policyGeneration: "1", disclosureGeneration: "1", read: [{ fromSequence: "950", toSequence: "951" }] }] };
  await assert.rejects(api.receipts(input), (error) => error instanceof MessagingClientError && error.status === 503);
});

test("delivery429 blocks only its own action until the full Retry-After deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 }); let deliveries = 0, metadata = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => { if (url.endsWith("/delivery")) { deliveries++; return deliveries === 1 ? new Response(null, { status: 429, headers: { "Retry-After": "600" } }) : Response.json({ accepted: true, revision: "1" }); } metadata++; return Response.json({ items: [unavailable(id)] }); });
  const api = createMessagingClient(identity); await assert.rejects(api.delivery(id, [witness])); await assert.rejects(api.delivery(id, [witness])); assert.equal(deliveries, 1);
  await api.receipts({ conversationIds: [id] }); assert.equal(metadata, 1);
  t.mock.timers.tick(599_999); await assert.rejects(api.delivery(id, [witness])); assert.equal(deliveries, 1);
  t.mock.timers.tick(1); await api.delivery(id, [witness]); assert.equal(deliveries, 2);
});

test("a streamed delivery429 releases its transport before settling and allowing its retry", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  let finishCancellation: () => void = () => undefined;
  const cancellation = new Promise<void>((resolve) => { finishCancellation = resolve; });
  let cancellations = 0, resources = 0, maximumResources = 0, requests = 0;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("A generic rate limit response.")); },
    async cancel() { cancellations++; await cancellation; resources--; },
  }), { status: 429, headers: { "Retry-After": "2" } });
  t.after(async () => { finishCancellation(); await response.body?.cancel(); });
  t.mock.method(globalThis, "fetch", async () => {
    requests++; resources++; maximumResources = Math.max(maximumResources, resources);
    if (requests === 1) return response;
    resources--; return Response.json({ accepted: true, revision: "1" });
  });
  const api = createMessagingClient(identity);
  let settled = false;
  const result = api.delivery(id, [witness]).then(() => { settled = true; return undefined; }, (error: unknown) => { settled = true; return error; });
  for (let index = 0; index < 8; index++) await Promise.resolve();
  assert.equal(cancellations, 1, "the rejected response must release its unread body");
  assert.equal(settled, false, "a retry owner must not finish before transport cleanup");
  assert.equal(resources, 1);
  finishCancellation();
  const error = await result;
  assert(error instanceof MessagingClientError && error.status === 429 && error.retryAfterMs === 2_000);
  assert.equal(resources, 0);
  await assert.rejects(api.delivery(id, [witness]), (value) => value instanceof MessagingClientError && value.status === 429);
  assert.equal(requests, 1);
  now += 2_000;
  await api.delivery(id, [witness]);
  assert.equal(requests, 2); assert.equal(maximumResources, 1);
});

test("a nonresponsive rejected-body cleanup remains bounded by the complete request timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishCancellation: () => void = () => undefined;
  const cancellation = new Promise<void>((resolve) => { finishCancellation = resolve; });
  let cancellations = 0;
  let signal: AbortSignal | undefined;
  const response = new Response(new ReadableStream<Uint8Array>({ cancel() { cancellations++; return cancellation; } }), { status: 503 });
  t.after(async () => { finishCancellation(); await response.body?.cancel(); });
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => { signal = options.signal ?? undefined; return response; });
  const result = assert.rejects(createMessagingClient(identity).delivery(id, [witness]), (error) => error instanceof MessagingClientError && error.status === 503);
  for (let index = 0; index < 8; index++) await Promise.resolve();
  assert.equal(cancellations, 1);
  t.mock.timers.tick(12_000);
  await result; assert.equal(signal?.aborted, true);
});

test("privacyv2 changes one flag only and the legacy presence client preserves its exact contract", async (t) => {
  const seen: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const extended = new Headers(options.headers).get("X-Account-Privacy-Version") === "2"; const body = options.body && JSON.parse(options.body as string); seen.push({ extended, body });
    return Response.json({ eligible: true, shareOnlinePresence: true, version: "3", ...(extended ? { sendReadReceipts: true } : {}) });
  });
  const api = createPrivacyClient(identity); const legacy = await api.save(true, "2"); assert.deepEqual(legacy, { eligible: true, shareOnlinePresence: true, version: "3" });
  const current = await api.saveV2({ sendReadReceipts: true, version: "2" }); assert("sendReadReceipts" in current && current.sendReadReceipts);
  assert.deepEqual(seen, [{ extended: false, body: { shareOnlinePresence: true, version: "2" } }, { extended: true, body: { sendReadReceipts: true, version: "2" } }]);
});

test("sync negotiatesv2 through a private header without putting its cursor in the URL", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => { assert.equal(url, "/api/messaging/sync?limit=100"); const headers = new Headers(options.headers); assert.equal(headers.get("X-Messaging-Sync-Version"), "2"); assert.equal(headers.get("X-Messaging-Sync-Cursor"), "fictional-opaque-cursor"); return Response.json({ version: 2, nextCursor: "next", hasMore: false, requiresFullSync: false, changes: [{ type: "receipts.changed", conversationId: id }] }); });
  assert.equal((await createMessagingClient(identity).sync({ cursor: "fictional-opaque-cursor" })).changes[0].type, "receipts.changed");
});
