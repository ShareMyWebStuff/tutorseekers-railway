import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingActorResolver, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { createRoomMembershipApi, type RoomMembershipApiService } from "../src/lib/chat-rooms/membership-api.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";

const origin = "http://localhost:3299", roomId = randomUUID(), token = "m1.original-session-action-state-token";
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fixture-member" }, session: { id: "fixture-session" } }))(new Headers());
  const calls: string[] = [], inputs: { actor: TrustedMessagingActor; input: unknown }[] = [];
  let boundaryError: unknown, operationError: unknown;
  let rate = { allowed: true, retryAfter: 0 }, idempotent = false;
  const result = async (action: "join" | "leave", currentActor: TrustedMessagingActor, input: unknown) => {
    calls.push(action); inputs.push({ actor: currentActor, input });
    if (operationError) throw operationError;
    return { membership: action === "join" ? "joined" : "left", idempotent, activeMembers: 7,
      ownerIdentityId: "protected-owner", membershipGeneration: "42", lastReadSequence: "99", email: "hidden@example.test" };
  };
  const repository = {
    async rateLimit(currentActor: TrustedMessagingActor) { assert.equal(currentActor, actor); calls.push("rate"); return rate; },
    join: (currentActor: TrustedMessagingActor, input: unknown) => result("join", currentActor, input),
    leave: (currentActor: TrustedMessagingActor, input: unknown) => result("leave", currentActor, input),
  } as unknown as RoomMembershipApiService["repository"];
  const api = createRoomMembershipApi({ trustedOrigins: () => [origin], async getService() {
    calls.push("authenticate"); if (boundaryError) throw boundaryError; return { actor, repository };
  } });
  const request = (body: unknown = { token }, headers: Record<string, string> = {}, suffix = "") => new Request(`${origin}/api/chat-rooms/${roomId}/join${suffix}`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { api, actor, calls, inputs, request,
    boundaryFailure(value: unknown) { boundaryError = value; }, failure(value: unknown) { operationError = value; },
    limit(value: typeof rate) { rate = value; }, repeated() { idempotent = true; },
  };
}
function privateResponse(response: Response) {
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("Vary"), "Cookie");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
}

test("member HTTP mutations forward only the original token and server-resolved actor, returning a safe projection", async () => {
  const f = await fixture();
  for (const action of ["join", "leave"] as const) {
    const response = await f.api[action](f.request(), roomId);
    assert.equal(response.status, 200); privateResponse(response);
    assert.deepEqual(await response.json(), { ok: true, result: { membership: action === "join" ? "joined" : "left", idempotent: false, activeMembers: 7 } });
    assert.deepEqual(f.inputs.at(-1), { actor: f.actor, input: { roomId, token } });
  }
  assert.deepEqual(f.calls, ["authenticate", "rate", "join", "authenticate", "rate", "leave"]);
  f.repeated();
  assert.equal((await (await f.api.join(f.request(), roomId)).json()).result.idempotent, true);
  assert.equal((f.inputs.at(-1)!.input as { token: string }).token, token);
});

test("GET and foreign-origin membership actions stop before authentication or mutation", async () => {
  const f = await fixture();
  const get = await f.api.join(new Request(origin + "/api/chat-rooms/" + roomId + "/join"), roomId);
  assert.equal(get.status, 405); assert.equal(get.headers.get("Allow"), "POST"); privateResponse(get);
  const rejectedHeaders: readonly Record<string, string>[] = [{ Origin: "https://untrusted.example.test" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "application/x-www-form-urlencoded" }];
  for (const headers of rejectedHeaders) {
    const response = await f.api.leave(f.request({ token }, headers), roomId);
    assert([403, 415].includes(response.status)); privateResponse(response);
  }
  const missing = f.request(); missing.headers.delete("Origin");
  assert.equal((await f.api.join(missing, roomId)).status, 403);
  assert.deepEqual(f.calls, []);
});

test("member mutation bodies reject arbitrary identities, roles, state and malformed tokens", async () => {
  const f = await fixture();
  for (const body of [{ token, userId: "another-user" }, { token, identityId: randomUUID() }, { token, ownerId: randomUUID() },
    { token, membershipRole: "moderator" }, { token, membershipStatus: "active" }, { token, expectedGeneration: "42" },
    { token, expectedVersion: "9" }, {}, null, [], { token: 12 }, { token: "" }, { token: "é".repeat(32) }, { token: "x".repeat(4097) }]) {
    const response = await f.api.join(f.request(body), roomId);
    assert.equal(response.status, 400); privateResponse(response);
    assert.equal((await response.json()).error.code, "INVALID_INPUT");
  }
  for (const query of ["?userId=other", "?token=first&token=second", "?role=owner"]) assert.equal((await f.api.leave(f.request({ token }, {}, query), roomId)).status, 400);
  assert.equal(f.inputs.length, 0);
});

test("malformed JSON, UTF-8 and oversized declared/streamed bodies cannot reach membership operations", async () => {
  const f = await fixture();
  for (const body of ["{", new Uint8Array([0xff])]) {
    const request = new Request(origin + "/api/chat-rooms", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body });
    assert.equal((await f.api.join(request, roomId)).status, 400);
  }
  assert.equal((await f.api.join(f.request({ token }, { "Content-Length": "65537" }), roomId)).status, 413);
  assert.equal((await f.api.join(f.request({ token: "x".repeat(70_000) }), roomId)).status, 413);
  assert.equal(f.inputs.length, 0);
});

test("membership rate budgets return Retry-After without calling join or leave", async () => {
  const f = await fixture(); f.limit({ allowed: false, retryAfter: 3.2 });
  for (const action of ["join", "leave"] as const) {
    const response = await f.api[action](f.request(), roomId);
    assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "4"); privateResponse(response);
    assert.equal((await response.json()).error.code, "RATE_LIMITED");
  }
  assert.equal(f.inputs.length, 0);
});

for (const [name, error, expectedStatus, expectedCode] of [
  ["signed-out", new MessagingError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["revoked session", new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"],
  ["ineligible age", new ChatRoomError("NOT_AUTHORIZED", "AGE_NOT_CONFIRMED"), 403, "FORBIDDEN"],
  ["unverified tutor", new ChatRoomError("NOT_AUTHORIZED", "TUTOR_NOT_VERIFIED"), 403, "FORBIDDEN"],
  ["compulsory owner", new ChatRoomError("NOT_AUTHORIZED", "OWNER_MEMBERSHIP_REQUIRED"), 403, "FORBIDDEN"],
  ["private room", new ChatRoomError("NOT_AUTHORIZED", "INVITATION_REQUIRED"), 404, "NOT_AVAILABLE"],
  ["approval room", new ChatRoomError("NOT_AUTHORIZED", "MEMBERSHIP_APPROVAL_REQUIRED"), 404, "NOT_AVAILABLE"],
  ["unsupported audience", new ChatRoomError("NOT_AUTHORIZED", "PARTICIPATION_NOT_SUPPORTED"), 404, "NOT_AVAILABLE"],
  ["restricted membership", new ChatRoomError("NOT_AUTHORIZED", "MEMBERSHIP_RESTRICTED"), 404, "NOT_AVAILABLE"],
  ["missing room", new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"],
  ["stale membership", new ChatRoomError("CONFLICT"), 409, "CONFLICT"],
  ["full capacity", new ChatRoomError("CAPACITY_EXCEEDED"), 409, "CAPACITY_EXCEEDED"],
  ["database failure", new Error("SELECT private metadata from protected table"), 503, "UNAVAILABLE"],
] as const) {
  test(`membership HTTP safely classifies ${name}`, async () => {
    const f = await fixture();
    if (name === "signed-out") f.boundaryFailure(error); else f.failure(error);
    const response = await f.api.join(f.request(), roomId);
    assert.equal(response.status, expectedStatus); privateResponse(response);
    const body = await response.json(); assert.equal(body.ok, false); assert.equal(body.error.code, expectedCode);
    const text = JSON.stringify(body);
    for (const hidden of ["SELECT", "protected table", "fixture-member", "protected-owner", "membershipGeneration", "lastReadSequence"]) assert(!text.includes(hidden));
  });
}

test("invalid and missing room identifiers share the same concealed member response", async () => {
  const f = await fixture();
  const malformed = await f.api.join(f.request(), "not-a-uuid");
  f.failure(new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"));
  const missing = await f.api.join(f.request(), randomUUID());
  assert.equal(malformed.status, 404); assert.equal(missing.status, 404);
  assert.deepEqual(await malformed.json(), await missing.json());
});
