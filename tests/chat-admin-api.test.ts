import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomAdminApi, type ChatRoomAdminApiService } from "../src/lib/chat-rooms/admin-api.js";
import { chatAdministratorScope, matchesChatAdministratorScope } from "../src/lib/chat-rooms/admin-scope.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import type { AdminRoomDetail } from "../src/lib/chat-rooms/admin-types.js";

const origin = "http://127.0.0.1:3199";
const path = "/api/admin/chat-rooms";
const secret = "fictional-unit-test-secret-with-at-least-32-characters";
const room: AdminRoomDetail = {
  id: randomUUID(), ownershipType: "platform", name: "Safe metadata fixture", description: null, subject: null, educationLevel: null,
  visibility: "private", audience: "adults", status: "active", postingMode: "moderators_only", maxMembers: 500, rules: null,
  version: "7", createdAt: "2026-12-17T12:00:00Z", updatedAt: "2026-12-17T12:00:00Z", expiresAt: null, archivedAt: null,
  ownerDisplayName: null, ownerEligible: true, availability: "available", activeMembers: 4, creatorDisplayName: "Fictional Administrator",
  membershipSummary: { activeMembers: 4, moderators: 0, restrictedMembers: 1, maxMembers: 500 }, availableTransitions: ["locked", "archived", "suspended"],
};

async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fictional-admin" }, session: { id: "fictional-session" } }))(new Headers());
  const scope = chatAdministratorScope(actor, secret);
  const calls: string[] = [];
  const inputs: unknown[] = [];
  let authorityError: unknown, boundaryError: unknown, operationError: unknown;
  let rate = { allowed: true, retryAfter: 0 };
  let creationResult = { room, idempotent: false };
  const called = (name: string, input?: unknown) => { calls.push(name); inputs.push(input); if (operationError) throw operationError; };
  const repository = {
    async assertAdministrator() { calls.push("assertAdministrator"); if (authorityError) throw authorityError; },
    async rateLimit() { calls.push("rateLimit"); return rate; },
    async getAdminRoomStatistics() { called("statistics"); return { totalRooms: 1, activeRooms: 1, platformRooms: 1, tutorRooms: 0, suspendedRooms: 0, draftRooms: 0 }; },
    async listRoomsForAdministration(_actor: TrustedMessagingActor, query: unknown) { called("list", query); return { items: [room], nextCursor: null }; },
    async getRoomForManagement(_actor: TrustedMessagingActor, input: unknown) { called("detail", input); return room; },
    async listAudit(_actor: TrustedMessagingActor, input: unknown) { called("audit", input); return { items: [], nextCursor: null }; },
    async createPlatformRoom(_actor: TrustedMessagingActor, input: unknown) { called("create", input); return creationResult; },
    async updateRoom(_actor: TrustedMessagingActor, input: unknown) { called("update", input); return room; },
    async changeRoomStatus(_actor: TrustedMessagingActor, input: unknown) { called("status", input); return room; },
  } as unknown as ChatRoomAdminApiService["repository"];
  const api = createChatRoomAdminApi({
    trustedOrigins: () => [origin],
    async getService() { calls.push("getService"); if (boundaryError) throw boundaryError; return { actor, repository, scope }; },
  });
  const request = (method = "GET", body?: unknown, headers: Record<string, string> = {}) => new Request(`${origin}${path}`, {
    method, headers: { Origin: origin, ...(method === "GET" ? {} : { "Content-Type": "application/json", "X-Chat-Administration-Scope": scope }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { api, actor, scope, calls, inputs, request,
    authorityFailure(error: unknown) { authorityError = error; }, boundaryFailure(error: unknown) { boundaryError = error; },
    operationFailure(error: unknown) { operationError = error; }, rateLimit(value: typeof rate) { rate = value; },
    creationResult(value: typeof creationResult) { creationResult = value; },
  };
}

test("admin scope binds opaque server actor user and session without exposing either", async () => {
  const actor = async (userId: string, sessionId: string) => createMessagingActorResolver(async () => ({ user: { id: userId }, session: { id: sessionId } }))(new Headers());
  const first = chatAdministratorScope(await actor("first-admin", "first-session"), secret);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert(!first.includes("first-admin") && !first.includes("first-session"));
  assert.equal(first, chatAdministratorScope(await actor("first-admin", "first-session"), secret));
  assert.notEqual(first, chatAdministratorScope(await actor("first-admin", "second-session"), secret));
  assert.notEqual(first, chatAdministratorScope(await actor("second-admin", "first-session"), secret));
  assert.notEqual(first, chatAdministratorScope(await actor("first-admin", "first-session"), `${secret}changed`));
  assert.throws(() => chatAdministratorScope({ role: "admin", userId: "first-admin", sessionId: "first-session" } as unknown as TrustedMessagingActor, secret), error => error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED");
  assert.throws(() => chatAdministratorScope({} as TrustedMessagingActor, "short"));
  for (const supplied of [null, undefined, "", first.slice(1), `${first}=`, "é".repeat(43), {}, "x".repeat(43)]) assert.equal(matchesChatAdministratorScope(first, supplied), false);
  assert.equal(matchesChatAdministratorScope(first, first), true);
});

test("admin GET returns bounded service projections and private no-store headers after authority", async () => {
  const f = await fixture(); const response = await f.api.list(f.request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Vary"), "Cookie");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(f.calls.slice(0, 3), ["getService", "assertAdministrator", "rateLimit"]);
  assert.deepEqual(new Set(f.calls.slice(3)), new Set(["statistics", "list"]));
  const value = await response.json() as { page: { items: AdminRoomDetail[] }; statistics: { totalRooms: number } };
  assert.equal(value.statistics.totalRooms, 1); assert.equal(value.page.items[0].name, room.name);
});

for (const [label, failBoundary, error, expectedStatus] of [
  ["anonymous", true, new MessagingError("AUTHENTICATION_REQUIRED"), 401],
  ["revoked session", true, new ChatRoomError("AUTHENTICATION_REQUIRED"), 401],
  ["student", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
  ["tutor", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
  ["guardian", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
  ["suspended administrator", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
  ["administrator role removed", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
] as const) {
  test(`admin HTTP independently denies ${label} before protected repository data`, async () => {
    const f = await fixture(); if (failBoundary) f.boundaryFailure(error); else f.authorityFailure(error);
    for (const execute of [() => f.api.list(f.request()), () => f.api.detail(f.request(), room.id), () => f.api.audit(f.request(), room.id), () => f.api.create(f.request("POST", { requestId: randomUUID(), name: "Denied", status: "draft" }))]) {
      const response = await execute(); assert.equal(response.status, expectedStatus);
      const text = await response.text(); assert(!text.includes(room.id) && !text.includes(room.name));
    }
    assert(f.calls.every(name => name === "getService" || name === "assertAdministrator"));
  });
}

for (const [label, header, status] of [
  ["foreign origin", { Origin: "https://foreign.example.test" }, 403],
  ["cross-site fetch", { "Sec-Fetch-Site": "cross-site" }, 403],
  ["form body", { "Content-Type": "application/x-www-form-urlencoded" }, 415],
  ["wrong charset", { "Content-Type": "application/json; charset=iso-8859-1" }, 415],
  ["missing scope", { "X-Chat-Administration-Scope": "" }, 401],
  ["forged scope", { "X-Chat-Administration-Scope": "a".repeat(43) }, 401],
] as const) {
  test(`administrator mutation rejects ${label}`, async () => {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid draft", status: "draft" }, header));
    assert.equal(response.status, status); assert(!f.calls.includes("create"));
  });
}

test("missing mutation Origin and unsupported method are denied before authority/data", async () => {
  const f = await fixture(); const mutation = f.request("POST", {}); mutation.headers.delete("Origin");
  assert.equal((await f.api.create(mutation)).status, 403);
  const wrong = await f.api.create(f.request("GET")); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("Allow"), "POST");
  assert.equal(f.calls.length, 0);
});

test("authority endpoint returns current session scope and rejects account-switched scope", async () => {
  const f = await fixture(); const response = await f.api.authority(f.request());
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { authorized: true, scope: f.scope });
  const switched = await createMessagingActorResolver(async () => ({ user: { id: "other-admin" }, session: { id: "other-session" } }))(new Headers());
  const response2 = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid draft", status: "draft" }, { "X-Chat-Administration-Scope": chatAdministratorScope(switched, secret) }));
  assert.equal(response2.status, 401); assert(!f.calls.includes("create"));
});

test("administrator create validates unknown ownership/authority fields and returns field errors safely", async () => {
  for (const extra of [{ ownerIdentityId: randomUUID() }, { ownershipType: "tutor" }, { role: "admin" }, { createdByIdentityId: randomUUID() }, { __proto__: null, authority: "platform_admin" }]) {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid draft", status: "draft", ...extra }));
    assert.equal(response.status, 400); assert(!f.calls.includes("create"));
  }
  const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "", description: "Valid retained client description", maxMembers: 0, expiresAt: "2000-01-01T00:00:00Z" }));
  assert.equal(response.status, 400);
  const value = await response.json() as { error: { fieldErrors: Record<string, string> } };
  for (const field of ["name", "maxMembers", "expiresAt"]) assert(value.error.fieldErrors[field]);
  assert(!JSON.stringify(value).includes("Valid retained client description"));
});

test("create returns 201 once and preserves explicit draft intent", async () => {
  const f = await fixture(); const payload = { requestId: randomUUID(), name: "Valid platform draft", status: "draft" };
  const response = await f.api.create(f.request("POST", payload)); assert.equal(response.status, 201);
  assert.deepEqual(f.inputs.at(-1), payload);
});

for (const [label, payload] of Object.entries({
  "supervised group": { audience: "supervised", status: "active" }, "platform owner-only posting": { postingMode: "owner_only" },
  "invalid capacity": { maxMembers: 10_001 },
})) {
  test(`create rejects ${label} before persistence`, async () => {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid name", status: "draft", ...payload }));
    assert.equal(response.status, 400); assert(!f.calls.includes("create"));
  });
}

test("new expired creation is rejected by the authoritative repository with accessible expiry error", async () => {
  const f = await fixture(); f.operationFailure(new ChatRoomError("INVALID_INPUT"));
  const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Expired new room", status: "draft", expiresAt: "2000-01-01T00:00:00Z" }));
  assert.equal(response.status, 400);
  assert.equal(f.calls.filter(name => name === "create").length, 1, "The repository owns current-time validation for a genuinely new request.");
  const value = await response.json() as { error: { code: string; fieldErrors: Record<string, string> } };
  assert.equal(value.error.code, "INVALID_INPUT"); assert(value.error.fieldErrors.expiresAt); assert(!("room" in value));
});

test("durable creation replay can return its original result after the stored expiry has passed", async () => {
  const f = await fixture(); const expiresAt = "2000-01-01T00:00:00Z";
  f.creationResult({ room: { ...room, expiresAt }, idempotent: true });
  const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: room.name, status: "active", expiresAt }));
  assert.equal(response.status, 200);
  const result = await response.json() as { room: { expiresAt: string }; idempotent: boolean };
  assert.equal(result.idempotent, true); assert.equal(result.room.expiresAt, expiresAt);
});

test("administrator update rejects stale expected version without retry or write", async () => {
  const f = await fixture(); const response = await f.api.update(f.request("PATCH", { expectedVersion: "6", patch: { description: "Unsaved stale input" } }), room.id);
  assert.equal(response.status, 409);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, "CONFLICT"); assert.match(body.error.message, /updated by another administrator/);
  assert.equal(f.calls.filter(name => name === "detail").length, 1); assert(!f.calls.includes("update"));
});

for (const [label, patch] of Object.entries({ "privacy broadening": { visibility: "public" }, "audience change": { audience: "verified_tutors" }, "less restrictive posting": { postingMode: "all_members" }, "capacity reduction": { maxMembers: 400 }, "near-term expiry": { expiresAt: new Date(Date.now() + 3_600_000).toISOString() } })) {
  test(`administrator ${label} requires server-enforced significant confirmation`, async () => {
    const f = await fixture(); const data = { expectedVersion: room.version, patch };
    const denied = await f.api.update(f.request("PATCH", data), room.id); assert.equal(denied.status, 400);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, "CONFIRMATION_REQUIRED"); assert(!f.calls.includes("update"));
    const allowed = await f.api.update(f.request("PATCH", { ...data, confirmedSignificant: true }), room.id); assert.equal(allowed.status, 200);
    assert.equal(f.calls.filter(name => name === "update").length, 1);
  });
}

test("lifecycle confirmation cannot be omitted, false, or coerced and unexpected fields fail", async () => {
  for (const confirmed of [undefined, false, "true", 1, null]) {
    const f = await fixture(); const response = await f.api.status(f.request("POST", { expectedVersion: room.version, status: "locked", ...(confirmed === undefined ? {} : { confirmed }) }), room.id);
    assert.equal(response.status, 400); assert(!f.calls.includes("status"));
  }
  const f = await fixture(); const response = await f.api.status(f.request("POST", { expectedVersion: room.version, status: "locked", confirmed: true, ownerIdentityId: randomUUID() }), room.id);
  assert.equal(response.status, 400); assert(!f.calls.includes("status"));
});

test("rate-limited administrator requests retain Retry-After without touching protected data", async () => {
  const f = await fixture(); f.rateLimit({ allowed: false, retryAfter: 17 });
  const response = await f.api.list(f.request()); assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "17");
  assert.deepEqual(f.calls, ["getService", "assertAdministrator", "rateLimit"]);
});

for (const [code, expected] of [["CONFLICT", 409], ["CAPACITY_EXCEEDED", 409], ["IDEMPOTENCY_CONFLICT", 409], ["NOT_AUTHORIZED", 403], ["AUTHENTICATION_REQUIRED", 401], ["INVALID_INPUT", 400]] as const) {
  test(`safe administrator domain error mapping: ${code}`, async () => {
    const f = await fixture(); f.operationFailure(new ChatRoomError(code));
    const response = await f.api.detail(f.request(), room.id); assert.equal(response.status, expected);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  });
}

test("database failure returns safe unavailable error without SQL, stack or secrets", async () => {
  const f = await fixture(); f.operationFailure(new Error("SELECT secret FROM private_account; password=fake-secret at admin.ts:42"));
  const response = await f.api.detail(f.request(), room.id); assert.equal(response.status, 503);
  const text = await response.text(); assert(!/SELECT|private_account|fake-secret|admin\.ts|stack/.test(text));
});

test("malformed query, duplicate filters, oversized page and invalid identifiers fail safely", async () => {
  for (const query of ["?status=deleted", "?sort=name;DROP%20TABLE", "?limit=26", "?search=one&search=two", "?ownerIdentityId=private"]) {
    const f = await fixture(); const response = await f.api.list(new Request(`${origin}${path}${query}`));
    assert.equal(response.status, 400); assert(!f.calls.includes("list"));
  }
  const f = await fixture(); assert.equal((await f.api.detail(f.request(), "not-a-room-id")).status, 400); assert(!f.calls.includes("detail"));
});

test("declared oversized and malformed request lengths fail before persistence", async () => {
  for (const [length, status] of [["65537", 413], ["-1", 400], ["1.5", 400], ["unknown", 400]] as const) {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { name: "Valid" }, { "Content-Length": length }));
    assert.equal(response.status, status); assert(!f.calls.includes("create"));
  }
});

test("streamed body size is bounded independently of declared Content-Length", async () => {
  const f = await fixture(); let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(65_537)); }, cancel() { cancelled = true; } });
  const response = await f.api.create(new Request(`${origin}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Administration-Scope": f.scope }, body, duplex: "half" } as RequestInit));
  assert.equal(response.status, 413); assert(cancelled); assert(!f.calls.includes("create"));
});

test("invalid UTF-8 and malformed JSON reject without content echo", async () => {
  for (const bytes of [new Uint8Array([0xff, 0xfe]), new TextEncoder().encode('{"name":"incomplete')]) {
    const f = await fixture();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    const response = await f.api.create(new Request(`${origin}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Administration-Scope": f.scope }, body, duplex: "half" } as RequestInit));
    assert.equal(response.status, 400); assert(!f.calls.includes("create"));
  }
});

test("aborted request cancels a stalled body and cannot mutate", async () => {
  const f = await fixture(); let cancelled = false; const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const pending = f.api.create(new Request(`${origin}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Administration-Scope": f.scope }, signal: controller.signal, body, duplex: "half" } as RequestInit));
  controller.abort(); const response = await pending;
  assert.equal(response.status, 400); assert(cancelled); assert(!f.calls.includes("create"));
});

test("body-read deadline cancels a stalled upload without a write", { timeout: 7_000 }, async () => {
  const f = await fixture(); let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const response = await f.api.create(new Request(`${origin}${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Administration-Scope": f.scope }, body, duplex: "half" } as RequestInit));
  assert.equal(response.status, 400); assert(cancelled); assert(!f.calls.includes("create"));
});
