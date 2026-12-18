import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomInvitationApi, type RoomInvitationApiService } from "../src/lib/chat-rooms/invitation-api.js";
import { roomWorkflowActions, type RoomWorkflowAction } from "../src/lib/chat-rooms/invitation-types.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";

const origin = "http://localhost:3299", roomId = randomUUID(), token = "v1.original-session-workflow-state-token";
const room = { id: roomId, name: "Fictional private classroom", hostName: "Fictional tutor", description: "A safe description",
  subject: "Maths", educationLevel: "GCSE", visibility: "private", email: "hidden@example.test", ownerIdentityId: "protected-owner" };
const requestRow = { id: randomUUID(), roomId, status: "pending", requestedAt: "2026-12-17T12:00:00.000Z", decidedAt: null,
  room, applicantName: "Fictional applicant", accountType: "student", cancelToken: token, approveToken: token, declineToken: token,
  applicantIdentityId: "protected-applicant", email: "hidden@example.test", membershipGeneration: "99" };
const invitationRow = { id: randomUUID(), roomId, status: "pending", createdAt: "2026-12-17T12:00:00.000Z", expiresAt: "2026-12-24T12:00:00.000Z",
  room, recipientName: "Fictional recipient", accountType: "student", acceptToken: token, declineToken: token, revokeToken: token,
  recipientIdentityId: "protected-recipient", email: "hidden@example.test", lastReadSequence: "900" };
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fixture-user" }, session: { id: "fixture-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [];
  let boundaryError: unknown, operationError: unknown, idempotent = false;
  let rate = { allowed: true, retryAfter: 0 };
  const read = async (name: string, current: TrustedMessagingActor, input: unknown, row: unknown) => {
    assert.equal(current, actor); calls.push({ name, input }); if (operationError) throw operationError;
    return { items: [row], nextCursor: "opaque-next-page", pendingCount: 1, internalUserId: "protected-user" };
  };
  const repository = {
    async rateLimit(current: TrustedMessagingActor, input: unknown) { assert.equal(current, actor); calls.push({ name: "rate", input }); return rate; },
    listMyInvitations: (current: TrustedMessagingActor, input: unknown) => read("own-invitations", current, input, invitationRow),
    listMyRequests: (current: TrustedMessagingActor, input: unknown) => read("own-requests", current, input, requestRow),
    listRoomInvitations: (current: TrustedMessagingActor, input: unknown) => read("room-invitations", current, input, invitationRow),
    listRoomRequests: (current: TrustedMessagingActor, input: unknown) => read("room-requests", current, input, requestRow),
    searchRecipients: (current: TrustedMessagingActor, input: unknown) => read("recipients", current, input,
      { displayName: "Fictional recipient", accountType: "student", inviteToken: token, userId: "protected-user", email: "hidden@example.test" }),
    async mutate(current: TrustedMessagingActor, input: { roomId: string; action: RoomWorkflowAction; token: string }) {
      assert.equal(current, actor); calls.push({ name: "mutate", input }); if (operationError) throw operationError;
      const status = input.action === "approve-request" ? "approved" : input.action === "accept-invitation" ? "accepted" : "pending";
      return { status, idempotent, ...(status === "approved" || status === "accepted" ? { membership: "joined" } : {}), targetIdentityId: "protected-target" };
    },
  } as unknown as RoomInvitationApiService["repository"];
  const api = createRoomInvitationApi({ trustedOrigins: () => [origin], async getService() {
    calls.push({ name: "authenticate" }); if (boundaryError) throw boundaryError; return { actor, repository };
  } });
  const post = (body: unknown = { token }, headers: Record<string, string> = {}, suffix = "") => new Request(`${origin}/api/chat-rooms/${roomId}/admissions/request${suffix}`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const get = (query = "") => new Request(`${origin}/api/chat-rooms/invitations${query}`);
  return { api, calls, post, get, failure(value: unknown) { operationError = value; }, boundaryFailure(value: unknown) { boundaryError = value; },
    limit(value: typeof rate) { rate = value; }, repeated() { idempotent = true; } };
}
function privateResponse(response: Response) {
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Vary"), "Cookie");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
}
function noPrivateFields(value: unknown) {
  const text = JSON.stringify(value);
  for (const hidden of ["hidden@example", "protected-", "fixture-user", "fixture-session", "IdentityId", "membershipGeneration", "lastReadSequence", "internalUserId", "SELECT"]) assert(!text.includes(hidden), hidden);
}

test("all workflow mutations use only the live actor, original opaque token and allowlisted action", async () => {
  const f = await fixture();
  for (const action of roomWorkflowActions) {
    const response = await f.api.mutate(f.post(), roomId, action);
    assert.equal(response.status, 200); privateResponse(response);
    const result = await response.json(); assert.equal(result.ok, true); assert.equal(result.result.idempotent, false); noPrivateFields(result);
    assert.deepEqual(f.calls.at(-1), { name: "mutate", input: { roomId, action, token } });
    assert.deepEqual(f.calls.at(-2), { name: "rate", input: { action: action === "invite" ? "workflow-invite" : "workflow-write" } });
    assert.equal(result.result.membership, ["approve-request", "accept-invitation"].includes(action) ? "joined" : undefined);
  }
  f.repeated(); assert.equal((await (await f.api.mutate(f.post(), roomId, "accept-invitation")).json()).result.idempotent, true);
});

test("workflow transport rejects wrong methods and foreign origins before authentication", async () => {
  const f = await fixture();
  const wrong = await f.api.mutate(f.get(), roomId, "request"); assert.equal(wrong.status, 405); assert.equal(wrong.headers.get("Allow"), "POST"); privateResponse(wrong);
  for (const headers of [{ Origin: "https://foreign.example.test" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" }] as Record<string, string>[]) {
    assert([403, 415].includes((await f.api.mutate(f.post({ token }, headers), roomId, "invite")).status));
  }
  const missingOrigin = f.post(); missingOrigin.headers.delete("Origin");
  assert.equal((await f.api.mutate(missingOrigin, roomId, "request")).status, 403);
  const foreignGet = f.get(); foreignGet.headers.set("Origin", "https://foreign.example.test");
  assert.equal((await f.api.own(foreignGet)).status, 403);
  assert.deepEqual(f.calls, []);
});

test("arbitrary identities, statuses, versions, redirect URLs and malformed tokens cannot reach mutations", async () => {
  const f = await fixture();
  for (const extra of ["userId", "recipientIdentityId", "applicantIdentityId", "managerIdentityId", "membershipRole", "membershipStatus", "expectedGeneration", "version", "returnTo", "approved"]) {
    assert.equal((await f.api.mutate(f.post({ token, [extra]: "untrusted" }), roomId, "invite")).status, 400);
  }
  for (const body of [null, [], {}, { token: 4 }, { token: "" }, { token: "x".repeat(4097) }, { token: "é".repeat(50) }]) {
    assert.equal((await f.api.mutate(f.post(body), roomId, "request")).status, 400);
  }
  assert.equal((await f.api.mutate(f.post({ token }, {}, "?recipient=other"), roomId, "invite")).status, 400);
  assert.equal(f.calls.filter(call => call.name === "mutate").length, 0);
});

test("malformed room and unknown action identifiers share concealed responses", async () => {
  const f = await fixture();
  const malformed = await f.api.mutate(f.post(), "bad-room", "request");
  const unknown = await f.api.mutate(f.post(), roomId, "force-add");
  assert.equal(malformed.status, 404); assert.equal(unknown.status, 404);
  assert.deepEqual(await malformed.json(), await unknown.json());
  assert.equal(f.calls.filter(call => call.name === "mutate").length, 0);
});

test("JSON decoding and declared or streamed body limits protect workflow operations", async () => {
  const f = await fixture();
  for (const body of ["{", new Uint8Array([0xff])]) {
    const request = new Request(origin, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body });
    assert.equal((await f.api.mutate(request, roomId, "request")).status, 400);
  }
  assert.equal((await f.api.mutate(f.post({ token }, { "Content-Length": "65537" }), roomId, "invite")).status, 413);
  assert.equal((await f.api.mutate(f.post({ token: "x".repeat(70000) }), roomId, "invite")).status, 413);
  assert.equal(f.calls.filter(call => call.name === "mutate").length, 0);
});

test("own and manager lists forward bounded pagination and explicitly project private DTOs", async () => {
  const f = await fixture();
  for (const selected of ["invitations", "requests"] as const) {
    const own = await f.api.own(f.get(`?section=${selected}&limit=10&cursor=opaque-cursor`));
    assert.equal(own.status, 200); privateResponse(own); noPrivateFields(await own.json());
    assert.deepEqual(f.calls.at(-1), { name: `own-${selected}`, input: { limit: 10, cursor: "opaque-cursor" } });
    const managed = await f.api.room(f.get(`?section=${selected}&limit=20`), roomId);
    assert.equal(managed.status, 200); privateResponse(managed); noPrivateFields(await managed.json());
    assert.deepEqual(f.calls.at(-1), { name: `room-${selected}`, input: { roomId, limit: 20 } });
  }
  assert.equal((await f.api.own(f.get())).status, 200); assert.equal(f.calls.at(-1)!.name, "own-invitations");
  assert.equal((await f.api.room(f.get(), roomId)).status, 200); assert.equal(f.calls.at(-1)!.name, "room-requests");
});

test("workflow read queries cannot add arbitrary identity filters or unbounded pagination", async () => {
  const f = await fixture();
  for (const query of ["?section=all", "?limit=0", "?limit=21", "?limit=1&limit=2", "?cursor=", "?cursor=%0A", "?cursor=" + "x".repeat(4097), "?userId=other", "?section=requests&section=invitations"]) {
    assert.equal((await f.api.own(f.get(query))).status, 400);
    assert.equal((await f.api.room(f.get(query), roomId)).status, 400);
  }
  assert.equal(f.calls.filter(call => call.name.startsWith("own-") || call.name.startsWith("room-")).length, 0);
});

test("recipient lookup requires a bounded name search and returns only display name, account type and invite token", async () => {
  const f = await fixture();
  const response = await f.api.recipients(f.get("?search=Fictional&limit=5&cursor=opaque-page"), roomId);
  assert.equal(response.status, 200); privateResponse(response);
  assert.deepEqual(await response.json(), { ok: true, page: { items: [{ displayName: "Fictional recipient", accountType: "student", inviteToken: token }], nextCursor: "opaque-next-page" } });
  assert.deepEqual(f.calls.at(-1), { name: "recipients", input: { roomId, search: "Fictional", limit: 5, cursor: "opaque-page" } });
  const count = f.calls.filter(call => call.name === "recipients").length;
  for (const query of ["", "?search=a", "?search=", "?search=" + "x".repeat(101), "?search=ab%01", "?search=ab&limit=11", "?search=ab&email=other", "?search=ab&search=cd"]) assert.equal((await f.api.recipients(f.get(query), roomId)).status, 400);
  assert.equal(f.calls.filter(call => call.name === "recipients").length, count);
});

test("recipient HTTP lookup uses canonical Unicode and whitespace criteria without treating punctuation as patterns", async () => {
  const f = await fixture();
  const raw = " \tE\u0301lodie\u00a0  O'Brien 100%_\n ";
  assert.equal((await f.api.recipients(f.get("?" + new URLSearchParams({ search: raw })), roomId)).status, 200);
  assert.deepEqual(f.calls.at(-1), { name: "recipients", input: { roomId, search: "\u00c9lodie O'Brien 100%_" } });
  assert.equal((await f.api.recipients(f.get("?" + new URLSearchParams({ search: "e\u0301".repeat(100) })), roomId)).status, 200);
  assert.equal((f.calls.at(-1)!.input as { search: string }).search, "\u00e9".repeat(100));
});

test("workflow read, write and invitation budgets return Retry-After without operations", async () => {
  const f = await fixture(); f.limit({ allowed: false, retryAfter: 2.1 });
  for (const response of [await f.api.own(f.get()), await f.api.room(f.get(), roomId), await f.api.recipients(f.get("?search=ab"), roomId),
    await f.api.mutate(f.post(), roomId, "invite"), await f.api.mutate(f.post(), roomId, "approve-request")]) {
    assert.equal(response.status, 429); privateResponse(response); assert.equal(response.headers.get("Retry-After"), "3");
  }
  assert(f.calls.every(call => ["authenticate", "rate"].includes(call.name)));
  f.limit({ allowed: false, retryAfter: Number.NaN }); assert.equal((await f.api.own(f.get())).status, 503);
});

for (const [name, error, status, code] of [
  ["signed out", new MessagingError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["revoked session", new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["restricted account", new ChatRoomError("NOT_AUTHORIZED", "ACCOUNT_RESTRICTED"), 403, "FORBIDDEN"],
  ["unknown age", new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403, "FORBIDDEN"],
  ["unverified tutor", new ChatRoomError("NOT_AUTHORIZED", "TUTOR_NOT_VERIFIED"), 403, "FORBIDDEN"],
  ["other tutor", new ChatRoomError("NOT_AUTHORIZED", "MANAGEMENT_REQUIRED"), 404, "NOT_AVAILABLE"],
  ["private room", new ChatRoomError("NOT_AUTHORIZED", "INVITATION_REQUIRED"), 404, "NOT_AVAILABLE"],
  ["restricted member", new ChatRoomError("NOT_AUTHORIZED", "MEMBERSHIP_RESTRICTED"), 404, "NOT_AVAILABLE"],
  ["missing room", new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"],
  ["stale workflow", new ChatRoomError("CONFLICT"), 409, "CONFLICT"],
  ["full room", new ChatRoomError("CAPACITY_EXCEEDED"), 409, "CAPACITY_EXCEEDED"],
  ["database failure", new Error("SELECT protected-email FROM credentials"), 503, "UNAVAILABLE"],
] as const) {
  test(`workflow HTTP safely classifies ${name}`, async () => {
    const f = await fixture(); if (name === "signed out") f.boundaryFailure(error); else f.failure(error);
    const response = await f.api.mutate(f.post(), roomId, "accept-invitation");
    assert.equal(response.status, status); privateResponse(response);
    const value = await response.json(); assert.equal(value.ok, false); assert.equal(value.error.code, code); noPrivateFields(value);
  });
}
