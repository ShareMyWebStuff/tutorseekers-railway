import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingApi, type MessagingApiService } from "../src/lib/messaging/api.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createMessagingViews } from "../src/lib/messaging/views.js";
import { MessagingError } from "../src/lib/messaging/types.js";

const origin = "http://localhost:3000";
const conversationId = randomUUID();
const validCreate = { tutorUserId: "tutor", subject: "Maths enquiry", initialMessage: "Can we discuss GCSE tutoring?", clientMessageId: randomUUID() };
const request = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/messaging/${path}`, {
  method, headers: { ...(method === "GET" ? {} : { Origin: origin, "Content-Type": "application/json" }), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function fixture() {
  let databaseCalls = 0;
  let serviceCalls = 0;
  const pool = { async connect(): Promise<never> { databaseCalls++; throw new Error("private database credentials"); } };
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "member" }, session: { id: "session" } }))(new Headers());
  const service: MessagingApiService = { actor, repository: createMessagingRepository(pool), views: {
    ...createMessagingViews(pool), rateLimit: async () => ({ allowed: true, retryAfter: 60 }),
  } };
  const api = createMessagingApi({ getService: async () => { serviceCalls++; return service; }, trustedOrigins: () => [origin] });
  return { api, service, counts: () => ({ databaseCalls, serviceCalls }) };
}

async function assertError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body: unknown = await response.json();
  assert(body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object" && "code" in body.error);
  assert.equal(body.error.code, code);
  assert.doesNotMatch(JSON.stringify(body), /private database|credentials|secret-person|untrusted\.example/);
}

test("every messaging operation requires server-established authentication and returns no-store errors", async () => {
  const api = createMessagingApi({ getService: async () => { throw new MessagingError("AUTHENTICATION_REQUIRED"); }, trustedOrigins: () => [origin] });
  const operations = [
    () => api.recipients(request("recipients")),
    () => api.conversations(request("conversations")),
    () => api.createConversation(request("conversations", "POST", validCreate)),
    () => api.conversation(request(`conversations/${conversationId}`), conversationId),
    () => api.summary(request(`conversations/${conversationId}/summary`), conversationId),
    () => api.messages(request(`conversations/${conversationId}/messages`), conversationId),
    () => api.sendMessage(request(`conversations/${conversationId}/messages`, "POST", { body: "Reply", clientMessageId: randomUUID() }), conversationId),
    () => api.read(request(`conversations/${conversationId}/read`, "PATCH", { sequence: "1" }), conversationId),
    () => api.archive(request(`conversations/${conversationId}/archive`, "PATCH", { archived: true }), conversationId),
    () => api.unread(request("unread-count")),
    () => api.draftAccess(request("draft-access", "POST", { conversationIds: [conversationId] })),
    () => api.sync(request("sync")),
  ];
  for (const operation of operations) await assertError(await operation(), 401, "AUTHENTICATION_REQUIRED");
});

test("mutation origin and JSON content type are checked before authenticated data access", async () => {
  const { api, counts } = await fixture();
  for (const originValue of ["", "null", "https://untrusted.example", `${origin}/`]) {
    await assertError(await api.createConversation(request("conversations", "POST", validCreate, { Origin: originValue })), 403, "FORBIDDEN");
  }
  await assertError(await api.createConversation(request("conversations", "POST", validCreate, { "Sec-Fetch-Site": "cross-site" })), 403, "FORBIDDEN");
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/json; charset=utf-16"]) {
    await assertError(await api.createConversation(request("conversations", "POST", validCreate, { "Content-Type": type })), 415, "INVALID_INPUT");
  }
  assert.deepEqual(counts(), { databaseCalls: 0, serviceCalls: 0 });
});

test("runtime body validation rejects forged authority and does not reach persistence", async () => {
  const { api, counts } = await fixture();
  for (const body of [[], null, { ...validCreate, senderUserId: "secret-person" }, { ...validCreate, role: "admin" }, { ...validCreate, initialMessage: 123 }, { ...validCreate, clientMessageId: undefined }]) {
    await assertError(await api.createConversation(request("conversations", "POST", body)), 400, "INVALID_INPUT");
  }
  assert.equal(counts().databaseCalls, 0);
});

test("a bounded streamed body rejects oversized input without trusting content-length", async () => {
  const { api, counts } = await fixture();
  await assertError(await api.createConversation(request("conversations", "POST", { ...validCreate, initialMessage: "x".repeat(70_000) })), 413, "PAYLOAD_TOO_LARGE");
  const declared = request("conversations", "POST", validCreate, { "Content-Length": "999999999999999999999" });
  await assertError(await api.createConversation(declared), 413, "PAYLOAD_TOO_LARGE");
  assert.equal(counts().databaseCalls, 0);
});

test("pending body reads cancel promptly when the request is aborted", { timeout: 2_000 }, async () => {
  const { api, counts } = await fixture();
  const abort = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const options: RequestInit & { duplex: "half" } = { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: stream, signal: abort.signal, duplex: "half" };
  const response = api.createConversation(new Request(`${origin}/api/messaging/conversations`, options));
  await new Promise<void>((resolve) => setImmediate(resolve));
  abort.abort();
  await assertError(await response, 400, "INVALID_INPUT");
  assert(cancelled);
  assert.equal(counts().databaseCalls, 0);
});

test("consistency headers cannot authenticate a member or silently change a pending request's account", async () => {
  const { api, counts } = await fixture();
  const cases: Record<string, string>[] = [
    { "X-Messaging-Expected-User": "other", "X-Messaging-Expected-Session": "session" },
    { "X-Messaging-Expected-User": "member", "X-Messaging-Expected-Session": "other" },
    { "X-Messaging-Expected-User": "member" },
  ];
  for (const headers of cases) await assertError(await api.conversations(request("conversations", "GET", undefined, headers)), 401, "AUTHENTICATION_REQUIRED");
  assert.equal(counts().databaseCalls, 0);
});

test("private search terms stay in bounded encoded headers rather than request URLs", async () => {
  const { api, counts } = await fixture();
  await assertError(await api.conversations(request("conversations?q=secret-person")), 400, "INVALID_INPUT");
  await assertError(await api.conversations(request("conversations", "GET", undefined, { "X-Messaging-Search": "%E0%A4" })), 400, "INVALID_INPUT");
  await assertError(await api.conversations(request("conversations", "GET", undefined, { "X-Messaging-Search": encodeURIComponent("π".repeat(101)) })), 400, "INVALID_INPUT");
  await assertError(await api.conversations(request("conversations?folder=all&folder=archived")), 400, "INVALID_INPUT");
  assert.equal(counts().serviceCalls, 0);
});

test("member rate limits return Retry-After before repository queries and hide private failure details", async () => {
  const { service, counts } = await fixture();
  const limited = createMessagingApi({ getService: async () => ({ ...service, views: { ...service.views, rateLimit: async () => ({ allowed: false, retryAfter: 37 }) } }), trustedOrigins: () => [origin] });
  const response = await limited.sendMessage(request(`conversations/${conversationId}/messages`, "POST", { body: "Reply", clientMessageId: randomUUID() }), conversationId);
  assert.equal(response.headers.get("Retry-After"), "37");
  await assertError(response, 429, "RATE_LIMITED");
  assert.equal(counts().databaseCalls, 0);
  const unavailable = createMessagingApi({ getService: async () => { throw new Error("private database credentials"); }, trustedOrigins: () => [origin] });
  await assertError(await unavailable.conversations(request("conversations")), 503, "UNAVAILABLE");
});
