import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomTutorApi, type ChatRoomTutorApiService } from "../src/lib/chat-rooms/tutor-api.js";
import { chatTutorScope, matchesChatTutorScope } from "../src/lib/chat-rooms/tutor-scope.js";
import { chatAdministratorScope } from "../src/lib/chat-rooms/admin-scope.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import type { TutorRoomDetail, TutorRoomManagement } from "../src/lib/chat-rooms/tutor-types.js";

const origin = "http://127.0.0.1:3299";
const endpoint = "/api/tutor/chat-rooms";
const secret = "fictional-tutor-transport-unit-secret-with-at-least-32-characters";
const room: TutorRoomDetail = {
  kind: "manageable", id: randomUUID(), ownershipType: "tutor", name: "Owned teaching-room metadata", description: null,
  subject: null, educationLevel: null, visibility: "private", audience: "adults", status: "active", postingMode: "moderators_only",
  maxMembers: 30, rules: null, version: "7", createdAt: "2026-12-17T12:00:00.123456Z", updatedAt: "2026-12-17T12:00:00.123456Z", expiresAt: null, archivedAt: null,
  availability: "available", activeMembers: 4, membershipSummary: { activeMembers: 4, maxMembers: 30, remainingPlaces: 26, moderators: 1 }, availableTransitions: ["locked", "archived"],
};
const actor = (userId = "fictional-tutor", sessionId = "fictional-tutor-session") => createMessagingActorResolver(async () => ({ user: { id: userId }, session: { id: sessionId } }))(new Headers());

async function fixture() {
  let currentActor = await actor();
  let currentScope = chatTutorScope(currentActor, secret);
  let detail: TutorRoomManagement = room;
  let creation: { room: TutorRoomManagement; idempotent: boolean } = { room, idempotent: false };
  let authorityError: unknown, boundaryError: unknown, operationError: unknown;
  let rate = { allowed: true, retryAfter: 0 };
  const calls: string[] = [], inputs: { operation: string; value: unknown }[] = [];
  const called = (operation: string, value?: unknown) => { calls.push(operation); inputs.push({ operation, value }); if (operationError) throw operationError; };
  const repository = {
    async assertEligibleTutor() { calls.push("assertEligibleTutor"); if (authorityError) throw authorityError; },
    async rateLimit(_actor: TrustedMessagingActor, input: unknown) { calls.push("rateLimit"); inputs.push({ operation: "rateLimit", value: input }); return rate; },
    async getTutorRoomStatistics() { called("statistics"); return { totalRooms: 1, activeRooms: 1, draftRooms: 0, archivedRooms: 0, suspendedRooms: 0, activeMemberships: 4 }; },
    async listOwnedTutorRooms(_actor: TrustedMessagingActor, input: unknown) { called("list", input); return { items: [detail], nextCursor: null }; },
    async getTutorRoomForManagement(_actor: TrustedMessagingActor, input: unknown) { called("detail", input); return detail; },
    async createOwnedTutorRoom(_actor: TrustedMessagingActor, input: unknown) { called("create", input); return creation; },
    async updateOwnedTutorRoom(_actor: TrustedMessagingActor, input: unknown) { called("update", input); return room; },
    async changeOwnedTutorRoomStatus(_actor: TrustedMessagingActor, input: unknown) { called("status", input); return room; },
  } as unknown as ChatRoomTutorApiService["repository"];
  const api = createChatRoomTutorApi({ trustedOrigins: () => [origin], async getService() { calls.push("getService"); if (boundaryError) throw boundaryError; return { actor: currentActor, scope: currentScope, repository }; } });
  const request = (method = "GET", body?: unknown, headers: Record<string, string> = {}, query = "") => new Request(origin + endpoint + query, {
    method, headers: { Origin: origin, ...(method === "GET" ? {} : { "Content-Type": "application/json", "X-Chat-Tutor-Scope": currentScope }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { api, calls, inputs, request, scope: () => currentScope,
    authorityFailure(value: unknown) { authorityError = value; }, boundaryFailure(value: unknown) { boundaryError = value; },
    operationFailure(value: unknown) { operationError = value; }, limit(value: typeof rate) { rate = value; },
    detail(value: TutorRoomManagement) { detail = value; }, creation(value: typeof creation) { creation = value; },
    async switchAccount() { currentActor = await actor("other-tutor", "other-session"); currentScope = chatTutorScope(currentActor, secret); },
  };
}

test("tutor scope is an opaque current-session fence isolated from administrator scope", async () => {
  const known = await actor(); const tutorScope = chatTutorScope(known, secret);
  assert.match(tutorScope, /^[A-Za-z0-9_-]{43}$/); assert.equal(tutorScope, chatTutorScope(await actor(), secret));
  assert.notEqual(tutorScope, chatTutorScope(await actor("fictional-tutor", "new-session"), secret));
  assert.notEqual(tutorScope, chatTutorScope(await actor("other-tutor"), secret));
  assert.notEqual(tutorScope, chatAdministratorScope(known, secret)); assert(!matchesChatTutorScope(tutorScope, chatAdministratorScope(known, secret)));
  assert(!tutorScope.includes("fictional-tutor"));
  for (const value of [null, "", tutorScope.slice(1), `${tutorScope}=`, {}, "é".repeat(43)]) assert(!matchesChatTutorScope(tutorScope, value));
  assert.throws(() => chatTutorScope({ role: "tutor", verified: true, userId: "fictional-tutor" } as unknown as TrustedMessagingActor, secret), error => error instanceof MessagingError && error.code === "AUTHENTICATION_REQUIRED");
});

test("owner list performs independent current eligibility before bounded private no-store data", async () => {
  const f = await fixture(); const response = await f.api.list(f.request()); assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(f.calls.slice(0, 3), ["getService", "assertEligibleTutor", "rateLimit"]);
  assert.deepEqual(f.inputs.find(input => input.operation === "rateLimit")?.value, { action: "tutor-read" });
  assert.deepEqual(f.inputs.find(input => input.operation === "list")?.value, { sort: "updated_desc", limit: 20 });
});

for (const [label, atBoundary, error, status] of [
  ["anonymous", true, new MessagingError("AUTHENTICATION_REQUIRED"), 401], ["expired session", true, new ChatRoomError("AUTHENTICATION_REQUIRED"), 401],
  ["unverified tutor", false, new ChatRoomError("NOT_AUTHORIZED", "TUTOR_NOT_VERIFIED"), 403],
  ["under-18 tutor", false, new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403], ["unknown-age tutor", false, new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403],
  ["restricted messaging", false, new ChatRoomError("NOT_AUTHORIZED", "MESSAGING_NOT_ENABLED"), 403], ["suspended account", false, new ChatRoomError("NOT_AUTHORIZED", "ACCOUNT_RESTRICTED"), 403],
  ["student", false, new ChatRoomError("NOT_AUTHORIZED"), 403], ["guardian", false, new ChatRoomError("NOT_AUTHORIZED"), 403], ["administrator", false, new ChatRoomError("NOT_AUTHORIZED"), 403],
] as const) {
  test(`tutor API rejects ${label} before any room/request result`, async () => {
    const f = await fixture(); if (atBoundary) f.boundaryFailure(error); else f.authorityFailure(error);
    for (const execute of [() => f.api.list(f.request()), () => f.api.detail(f.request(), room.id), () => f.api.create(f.request("POST", { requestId: randomUUID(), name: "Denied tutor room", status: "draft" }))]) {
      const response = await execute(); assert.equal(response.status, status); const text = await response.text(); assert(!text.includes(room.id) && !text.includes(room.name));
    }
    assert(f.calls.every(value => value === "getService" || value === "assertEligibleTutor"));
  });
}

for (const [label, headers, expected] of [
  ["foreign origin", { Origin: "https://untrusted.example.test" }, 403], ["cross-site fetch", { "Sec-Fetch-Site": "cross-site" }, 403],
  ["form content type", { "Content-Type": "application/x-www-form-urlencoded" }, 415], ["non-UTF8 JSON", { "Content-Type": "application/json; charset=iso-8859-1" }, 415],
  ["missing scope", { "X-Chat-Tutor-Scope": "" }, 401], ["forged scope", { "X-Chat-Tutor-Scope": "x".repeat(43) }, 401],
] as const) {
  test(`tutor HTTP rejects ${label}`, async () => {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid tutor name", status: "draft" }, headers));
    assert.equal(response.status, expected); assert(!f.calls.includes("create"));
  });
}

test("missing origin and wrong method stop before authentication or protected queries", async () => {
  const f = await fixture(); const request = f.request("POST", {}); request.headers.delete("Origin"); assert.equal((await f.api.create(request)).status, 403);
  const response = await f.api.create(f.request()); assert.equal(response.status, 405); assert.equal(response.headers.get("Allow"), "POST"); assert.equal(f.calls.length, 0);
});

test("old-account scope cannot create for the new eligible tutor", async () => {
  const f = await fixture(); const oldScope = f.scope(); await f.switchAccount();
  const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Old retained creation", status: "draft" }, { "X-Chat-Tutor-Scope": oldScope })); assert.equal(response.status, 401); assert(!f.calls.includes("create"));
});

test("authority checks a known room's safe kind without exposing configuration or version", async () => {
  const f = await fixture(); const response = await f.api.authority(f.request("GET", undefined, {}, `?roomId=${room.id}`));
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { authorized: true, scope: f.scope(), roomKind: "manageable" });
  f.detail({ kind: "suspended", id: room.id, name: room.name, status: "suspended", availability: "suspended" });
  const suspended = await f.api.authority(f.request("GET", undefined, {}, `?roomId=${room.id}`)); assert.deepEqual(await suspended.json(), { authorized: true, scope: f.scope(), roomKind: "suspended" });
});

for (const label of ["foreign tutor", "platform room", "nonexistent room"]) {
  test(`tutor ${label} shares a concealed 404 response`, async () => {
    const f = await fixture(); f.operationFailure(new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"));
    const response = await f.api.detail(f.request(), room.id); assert.equal(response.status, 404);
    const body = await response.json(); assert.deepEqual(body, { error: { code: "NOT_AVAILABLE", message: "This room is unavailable." } });
  });
}

test("suspended known-owner detail stays minimal and cannot be edited even with the latest version", async () => {
  const f = await fixture(); const suspended = { kind: "suspended", id: room.id, name: room.name, status: "suspended", availability: "suspended" } as const; f.detail(suspended);
  const response = await f.api.detail(f.request(), room.id); assert.deepEqual(await response.json(), { room: suspended });
  const edit = await f.api.update(f.request("PATCH", { expectedVersion: room.version, patch: { visibility: "public" }, confirmedSignificant: true }), room.id);
  assert.equal(edit.status, 403); assert(!f.calls.includes("update"));
});

for (const extra of [{ ownerIdentityId: randomUUID() }, { ownershipType: "platform" }, { createdByIdentityId: randomUUID() }, { role: "admin" }, { verified: true }, { membershipRole: "moderator" }, { audit: { incident: "private" } }]) {
  test(`tutor creation rejects forged ${Object.keys(extra)[0]}`, async () => {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid tutor room", status: "draft", ...extra })); assert.equal(response.status, 400); assert(!f.calls.includes("create"));
  });
}

test("tutor create normalizes private/draft/capacity and supports owner-only posting", async () => {
  const f = await fixture(); const requestId = randomUUID();
  const response = await f.api.create(f.request("POST", { requestId, name: "Owner announcements", postingMode: "owner_only" })); assert.equal(response.status, 201);
  const input = f.inputs.find(value => value.operation === "create")?.value as Record<string, unknown>;
  assert.equal(input.requestId, requestId); assert.equal(input.status, "draft"); assert.equal(input.visibility, "private"); assert.equal(input.maxMembers, 30); assert.equal(input.postingMode, "owner_only");
  assert.deepEqual(f.inputs.find(value => value.operation === "rateLimit")?.value, { action: "tutor-write" });
});

for (const [label, configuration] of Object.entries({ "platform-sized capacity": { maxMembers: 101 }, "unsupported supervised audience": { audience: "supervised" }, "suspended creation": { status: "suspended" }, "locked creation": { status: "locked" }, "non-UUID request": { requestId: "other-tutor-request" } })) {
  test(`tutor create rejects ${label} before repository creation`, async () => {
    const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "Valid tutor room", status: "draft", ...configuration })); assert.equal(response.status, 400); assert(!f.calls.includes("create"));
  });
}

test("validation returns safe accessible field errors without echoing entered data", async () => {
  const f = await fixture(); const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: "", description: "Safe retained local input", maxMembers: 0 })); assert.equal(response.status, 400);
  const body = await response.json() as { error: { fieldErrors: Record<string, string> } }; assert(body.error.fieldErrors.name && body.error.fieldErrors.maxMembers); assert(!JSON.stringify(body).includes("Safe retained local input"));
});

test("a new expired request is denied at the authoritative create while an expired retry remains replayable", async () => {
  const f = await fixture(); const data = { requestId: randomUUID(), name: room.name, status: "draft", expiresAt: "2000-01-01T00:00:00Z" };
  f.operationFailure(new ChatRoomError("INVALID_INPUT"));
  const failed = await f.api.create(f.request("POST", data)); assert.equal(failed.status, 400); const error = await failed.json() as { error: { fieldErrors: Record<string, string> } }; assert(error.error.fieldErrors.expiresAt);
  f.operationFailure(undefined); f.creation({ room: { ...room, expiresAt: data.expiresAt }, idempotent: true });
  const replay = await f.api.create(f.request("POST", data)); assert.equal(replay.status, 200); assert.equal((await replay.json() as { idempotent: boolean }).idempotent, true);
});

test("creation replay cannot return retained results after current eligibility is revoked", async () => {
  const f = await fixture(); f.creation({ room, idempotent: true }); f.authorityFailure(new ChatRoomError("NOT_AUTHORIZED", "TUTOR_NOT_VERIFIED"));
  const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: room.name, status: "draft" })); assert.equal(response.status, 403); assert(!f.calls.includes("create")); assert(!(await response.text()).includes(room.name));
});

test("a currently suspended creation replay returns only the owner's safe summary", async () => {
  const f = await fixture(); const suspended = { kind: "suspended", id: room.id, name: room.name, status: "suspended", availability: "suspended" } as const; f.creation({ room: suspended, idempotent: true });
  const response = await f.api.create(f.request("POST", { requestId: randomUUID(), name: room.name, status: "draft" })); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { room: suspended, idempotent: true });
});

test("stale tutor version returns understandable conflict without retry or update", async () => {
  const f = await fixture(); const response = await f.api.update(f.request("PATCH", { expectedVersion: "6", patch: { description: "Unsaved tutor input" } }), room.id); assert.equal(response.status, 409);
  assert.match((await response.json() as { error: { message: string } }).error.message, /room has changed since you opened it/i); assert.equal(f.calls.filter(value => value === "detail").length, 1); assert(!f.calls.includes("update"));
});

for (const [label, patch] of Object.entries({ privacy: { visibility: "public" }, audience: { audience: "adult_students" }, posting: { postingMode: "all_members" }, capacity: { maxMembers: 20 }, imminentExpiry: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() } })) {
  test(`tutor ${label} consequence requires explicit server confirmation`, async () => {
    const f = await fixture(); const input = { expectedVersion: room.version, patch };
    const denied = await f.api.update(f.request("PATCH", input), room.id); assert.equal(denied.status, 400); assert.equal((await denied.json() as { error: { code: string } }).error.code, "CONFIRMATION_REQUIRED"); assert(!f.calls.includes("update"));
    const accepted = await f.api.update(f.request("PATCH", { ...input, confirmedSignificant: true }), room.id); assert.equal(accepted.status, 200);
  });
}

test("lifecycle rejects unconfirmed or arbitrary suspension before ownership mutation", async () => {
  for (const confirmed of [undefined, false, 1, "true"]) {
    const f = await fixture(); const response = await f.api.status(f.request("POST", { expectedVersion: room.version, status: "locked", ...(confirmed === undefined ? {} : { confirmed }) }), room.id); assert.equal(response.status, 400); assert(!f.calls.includes("status"));
  }
  const f = await fixture(); f.operationFailure(new ChatRoomError("NOT_AUTHORIZED", "INVALID_TRANSITION")); const response = await f.api.status(f.request("POST", { expectedVersion: room.version, status: "suspended", confirmed: true }), room.id); assert.equal(response.status, 403);
});

test("tutor rates remain separate and expose only the actual retry deadline", async () => {
  const f = await fixture(); f.limit({ allowed: false, retryAfter: 23 }); const response = await f.api.list(f.request()); assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "23");
  assert.deepEqual(f.calls, ["getService", "assertEligibleTutor", "rateLimit"]); assert.deepEqual(f.inputs[0].value, { action: "tutor-read" });
});

test("strict tutor queries reject foreign-owner selectors duplicate keys and invalid bounds", async () => {
  for (const query of ["?ownerIdentityId=foreign", "?ownershipType=platform", "?status=deleted", "?limit=21", "?search=one&search=two", "?visibility=&visibility=private", "?sort=name;DROP"]) {
    const f = await fixture(); const response = await f.api.list(f.request("GET", undefined, {}, query)); assert.equal(response.status, 400); assert(!f.calls.includes("list"));
  }
  const f = await fixture(); assert.equal((await f.api.detail(f.request(), "not-a-uuid")).status, 400); assert(!f.calls.includes("detail"));
});

test("tutor errors never return private SQL stack or credentials", async () => {
  const f = await fixture(); f.operationFailure(new Error("SELECT incident FROM private_audit; password=fake-secret at tutor.ts:42")); const response = await f.api.detail(f.request(), room.id); assert.equal(response.status, 503); assert(!/SELECT|private_audit|fake-secret|tutor\.ts|stack/.test(await response.text()));
});

test("tutor endpoint enforces declared and streamed 64KiB limits plus invalid UTF-8", async () => {
  const f = await fixture(); const oversized = await f.api.create(f.request("POST", {}, { "Content-Length": "65537" })); assert.equal(oversized.status, 413);
  for (const [bytes, expected] of [[new Uint8Array(65_537), 413], [new Uint8Array([255, 254]), 400]] as const) {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    const response = await f.api.create(new Request(origin + endpoint, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Tutor-Scope": f.scope() }, body, duplex: "half" } as RequestInit)); assert.equal(response.status, expected);
  }
  assert(!f.calls.includes("create"));
});

test("aborted tutor upload is cancelled without a create", async () => {
  const f = await fixture(); let cancelled = false; const controller = new AbortController(); const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const pending = f.api.create(new Request(origin + endpoint, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Tutor-Scope": f.scope() }, body, duplex: "half", signal: controller.signal } as RequestInit)); controller.abort();
  assert.equal((await pending).status, 400); assert(cancelled); assert(!f.calls.includes("create"));
});

test("tutor upload deadline bounds a stalled body without mutation", { timeout: 7_000 }, async () => {
  const f = await fixture(); let cancelled = false; const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const response = await f.api.create(new Request(origin + endpoint, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Tutor-Scope": f.scope() }, body, duplex: "half" } as RequestInit)); assert.equal(response.status, 400); assert(cancelled); assert(!f.calls.includes("create"));
});
