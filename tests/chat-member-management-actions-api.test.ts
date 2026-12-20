import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMemberManagementApi, memberManagementScopeHeader, type MemberManagementApiService } from "../src/lib/chat-rooms/member-management-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";
import { MessagingError } from "../src/lib/messaging/types";
import { ChatRoomError } from "../src/lib/chat-rooms/types";

const origin = "http://localhost:64741", roomId = randomUUID(), scope = "a".repeat(43), memberRef = `v1.${"b".repeat(100)}`, token = `v1.${"c".repeat(100)}`;
const input = { token, clientActionId: randomUUID(), reasonCode: "administrative_correction" as const, confirmed: true as const };
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fictional-membership-manager" }, session: { id: "fictional-membership-session" } }))(new Headers());
  const calls: { operation: string; value?: unknown }[] = [];
  const hidden = { identityId: "SECRETidentity", actorIdentityId: "SECRETactor", protectedNotes: "SECRETnotes", reasonText: "SECRETevidence", clientActionId: "SECRETreceipt", lastReadSequence: "SECRETread" };
  const detail = { memberRef, displayName: "Fictional member", roomRole: "member" as const, membershipStatus: "active" as const, joinedAt: "2026-12-19T12:00:00.000001Z", leftAt: null,
    effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [], ...hidden };
  const review = { detail, actions: [{ action: "ban" as const, token, restoresMembership: false, remainingRestrictions: false, ...hidden }], reasonCodes: ["administrative_correction" as const, "other" as const], ...hidden };
  let failure: unknown, authenticationFailure: unknown, allowed = true;
  const repository: MemberManagementApiService["repository"] = {
    async listManagedMembers() { throw Error("Unexpected list call"); }, async getManagedMember() { return detail; },
    async reviewManagedMember(requestActor, value) { assert.equal(requestActor, actor); calls.push({ operation: "review", value }); if (failure) throw failure; return review; },
    async actManagedMember(requestActor, value) { assert.equal(requestActor, actor); calls.push({ operation: "act", value }); if (failure) throw failure; return { detail, review, idempotent: false, outcome: "banned", remainingRestrictions: false, ...hidden }; },
  };
  const api = createMemberManagementApi({ trustedOrigins: () => [origin], async getService() {
    calls.push({ operation: "authenticate" }); if (authenticationFailure) throw authenticationFailure;
    return { actor, scope, repository, async rateLimit(write) { calls.push({ operation: "rate", value: write }); return { allowed, retryAfter: 7 }; } };
  } });
  const request = (body: unknown = input, headers: Record<string, string> = {}, method = "POST") => new Request(`${origin}/api/chat-rooms/${roomId}/members/manage/${memberRef}/actions`, {
    method, headers: { Origin: origin, "Content-Type": "application/json", [memberManagementScopeHeader]: scope, ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { api, calls, request, review, fail(value: unknown) { failure = value; }, authFail(value: unknown) { authenticationFailure = value; }, limit() { allowed = false; } };
}
const noSecrets = (body: unknown) => assert(!JSON.stringify(body).includes("SECRET"));

test("action discovery and mutation responses strip protected reasons, identities, receipts and read state", async () => {
  const f = await fixture();
  for (const response of [await f.api.review(f.request(undefined, {}, "GET"), roomId, memberRef), await f.api.act(f.request(), roomId, memberRef)]) {
    assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); noSecrets(await response.json());
  }
  assert.deepEqual(f.calls.at(-1), { operation: "act", value: { roomId, memberRef, input } });
  assert.deepEqual(f.calls.filter(call => call.operation === "rate").map(call => call.value), [false, true]);
});
test("membership writes require current session ownership, same origin and JSON before any operation", async () => {
  for (const headers of [{ Origin: "https://foreign.example" }, { "Sec-Fetch-Site": "cross-site" }, { Origin: "" }, { "Content-Type": "text/plain" }] as Record<string, string>[]) {
    const f = await fixture(); assert([403, 415].includes((await f.api.act(f.request(input, headers), roomId, memberRef)).status)); assert.equal(f.calls.length, 0);
  }
  for (const value of ["", "b".repeat(43)]) {
    const f = await fixture(); assert.equal((await f.api.act(f.request(input, { [memberManagementScopeHeader]: value }), roomId, memberRef)).status, 401);
    assert.deepEqual(f.calls.map(call => call.operation), ["authenticate"]);
  }
  const f = await fixture(); f.authFail(new MessagingError("AUTHENTICATION_REQUIRED")); assert.equal((await f.api.act(f.request(), roomId, memberRef)).status, 401);
});
test("strict action bodies reject forged authority, targets, prior state, reasons and unconfirmed actions", async () => {
  const invalid = [
    { ...input, actorId: "forged" }, { ...input, actingRole: "admin" }, { ...input, ownership: true }, { ...input, memberRef }, { ...input, roomId },
    { ...input, action: "ban" }, { ...input, restrictionAuthority: "platform_admin" }, { ...input, previousStatus: "active" },
    { ...input, confirmed: false }, { ...input, confirmed: undefined }, { ...input, reasonCode: "unknown" },
    { ...input, reasonCode: "other" }, { ...input, reasonCode: "other", notes: " " }, { ...input, notes: "x".repeat(2001) },
    { ...input, notes: "bad\u0000text" }, { ...input, notes: "bad\ud800" }, { ...input, token: "raw-identity" }, { ...input, clientActionId: "not-uuid" },
  ];
  for (const body of invalid) {
    const f = await fixture(); assert.equal((await f.api.act(f.request(body), roomId, memberRef)).status, 400);
    assert(!f.calls.some(call => call.operation === "act"));
  }
});
test("explicit Other notes preserve plain text and code points without returning their content", async () => {
  const f = await fixture(), body = { ...input, reasonCode: "other", notes: "  <b>Fictional clarification</b> 😀  " };
  const response = await f.api.act(f.request(body), roomId, memberRef); assert.equal(response.status, 200); noSecrets(await response.json());
  assert.deepEqual(f.calls.at(-1), { operation: "act", value: { roomId, memberRef, input: { ...body, notes: body.notes.trim() } } });
});
test("action paths and methods cannot turn read-only details or query fields into a mutation", async () => {
  const f = await fixture();
  assert.equal((await f.api.detail(f.request(), roomId, memberRef)).status, 405);
  assert.equal((await f.api.review(f.request(), roomId, memberRef)).status, 405);
  assert.equal((await f.api.act(f.request(undefined, {}, "GET"), roomId, memberRef)).status, 405);
  assert.equal(f.calls.length, 0);
  const malformed = await fixture(); assert.equal((await malformed.api.act(malformed.request(), roomId, randomUUID())).status, 404); assert(!malformed.calls.some(call => call.operation === "act"));
});
test("stale action and capacity failures return explicit safe conflicts without automatic retries", async () => {
  for (const [code, expected] of [["CONFLICT", "CONFLICT"], ["IDEMPOTENCY_CONFLICT", "CONFLICT"], ["CAPACITY_EXCEEDED", "CAPACITY_EXCEEDED"]] as const) {
    const f = await fixture(); f.fail(new ChatRoomError(code)); const response = await f.api.act(f.request(), roomId, memberRef);
    assert.equal(response.status, 409); assert.equal((await response.json()).error.code, expected); assert.equal(f.calls.filter(call => call.operation === "act").length, 1);
  }
});
test("current permission loss and mandatory audit failures disclose no protected diagnostic or successful action", async () => {
  const denied = await fixture(); denied.fail(new ChatRoomError("NOT_AUTHORIZED", "MODERATION_REQUIRED")); assert.equal((await denied.api.act(denied.request(), roomId, memberRef)).status, 404);
  const failed = await fixture(); failed.fail(new Error("SECRET mandatory audit table/notes failure")); const response = await failed.api.act(failed.request(), roomId, memberRef);
  assert.equal(response.status, 503); const body = await response.json(); noSecrets(body); assert.equal(body.ok, false); assert.equal(body.result, undefined);
});
test("write allowance and declared payload bounds stop mutations with safe private errors", async () => {
  const limited = await fixture(); limited.limit(); const response = await limited.api.act(limited.request(), roomId, memberRef);
  assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "7"); assert(!limited.calls.some(call => call.operation === "act"));
  const oversized = await fixture(); assert.equal((await oversized.api.act(oversized.request(input, { "Content-Length": "65537" }), roomId, memberRef)).status, 413); assert(!oversized.calls.some(call => call.operation === "act"));
});
