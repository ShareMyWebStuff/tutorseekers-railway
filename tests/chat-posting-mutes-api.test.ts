import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { postingMuteDurations } from "../shared/chat-room-posting-mutes";
import { createMemberManagementApi, memberManagementScopeHeader, type MemberManagementApiService } from "../src/lib/chat-rooms/member-management-api";
import { createMessagingActorResolver } from "../src/lib/messaging/actor";
import { MessagingError } from "../src/lib/messaging/types";
import { ChatRoomError } from "../src/lib/chat-rooms/types";

const origin = "http://localhost:64751", roomId = randomUUID(), memberRef = `v1.${"r".repeat(100)}`, token = `v1.${"t".repeat(100)}`, scope = "s".repeat(43);
const input = { token, clientActionId: randomUUID(), reasonCode: "administrative_correction" as const, confirmed: true as const, duration: "15_minutes" as const };
async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "fictional-posting-manager" }, session: { id: "fictional-posting-session" } }))(new Headers());
  const calls: { operation: string; value?: unknown }[] = [];
  const hidden = { identityId: "SECRETidentity", imposedByIdentityId: "SECRETactor", protectedNotes: "SECRETnotes", reasonCode: "SECRETreason", version: "SECRETversion" };
  const postingMute = { muted: true, expiresAt: "2026-12-20T12:15:00.000001Z", serverNow: "2026-12-20T12:00:00.000001Z", ...hidden };
  const detail = { memberRef, displayName: "Fictional posting target", roomRole: "member" as const, membershipStatus: "active" as const,
    joinedAt: "2026-12-20T10:00:00.000001Z", leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [], postingMute, ...hidden };
  const review = { detail, postingMute, layers: [{ authority: "room_owner" as const, imposedAt: "2026-12-20T12:00:00.000001Z", expiresAt: postingMute.expiresAt, ...hidden }],
    higherAuthorityMute: true, actions: [{ action: "extend" as const, token, authority: "room_owner" as const, expiresAt: postingMute.expiresAt, ...hidden }],
    reasonCodes: ["administrative_correction" as const, "other" as const], durations: postingMuteDurations, ...hidden };
  let failure: unknown, authFailure: unknown, allowed = true;
  const repository: MemberManagementApiService["repository"] = {
    async listManagedMembers() { throw Error("Unexpected list"); }, async getManagedMember() { return detail; },
    async reviewManagedPostingMute(requestActor, value) { assert.equal(requestActor, actor); calls.push({ operation: "review", value }); if (failure) throw failure; return review; },
    async actManagedPostingMute(requestActor, value) { assert.equal(requestActor, actor); calls.push({ operation: "act", value }); if (failure) throw failure; return { review, detail, idempotent: false, outcome: "extended" }; },
  };
  const api = createMemberManagementApi({ trustedOrigins: () => [origin], async getService() {
    calls.push({ operation: "authenticate" }); if (authFailure) throw authFailure;
    return { actor, scope, repository, async rateLimit(write) { calls.push({ operation: "rate", value: write }); return { allowed, retryAfter: 4 }; } };
  } });
  const request = (body: unknown = input, headers: Record<string, string> = {}, method = "POST", search = "") => new Request(`${origin}/api/chat-rooms/${roomId}/members/manage/${memberRef}/posting-mutes${search}`,
    { method, headers: { Origin: origin, "Content-Type": "application/json", [memberManagementScopeHeader]: scope, ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  return { api, calls, request, fail(value: unknown) { failure = value; }, authFail(value: unknown) { authFailure = value; }, limit() { allowed = false; } };
}
const noSecrets = (body: unknown) => assert(!JSON.stringify(body).includes("SECRET"));

test("posting review and mutation project only safe status, permitted layers and capabilities", async () => {
  const f = await fixture();
  for (const response of [await f.api.postingReview(f.request(undefined, {}, "GET"), roomId, memberRef), await f.api.postingAct(f.request(), roomId, memberRef)]) {
    assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); noSecrets(await response.json());
  }
  assert.deepEqual(f.calls.filter(c => c.operation === "rate").map(c => c.value), [false, true]);
  assert.deepEqual(f.calls.at(-1)?.value, { roomId, memberRef, input });
});
test("posting mutations reject foreign origins, non-JSON requests and stale authenticated scopes", async () => {
  for (const headers of [{ Origin: "https://foreign.example" }, { "Sec-Fetch-Site": "cross-site" }, { Origin: "" }, { "Content-Type": "text/plain" }] as Record<string, string>[]) {
    const f = await fixture(); assert([403, 415].includes((await f.api.postingAct(f.request(input, headers), roomId, memberRef)).status)); assert.equal(f.calls.length, 0);
  }
  const f = await fixture(); assert.equal((await f.api.postingAct(f.request(input, { [memberManagementScopeHeader]: "" }), roomId, memberRef)).status, 401); assert(!f.calls.some(c => c.operation === "act"));
  const revoked = await fixture(); revoked.authFail(new MessagingError("AUTHENTICATION_REQUIRED")); assert.equal((await revoked.api.postingAct(revoked.request(), roomId, memberRef)).status, 401);
});
test("every approved duration passes while arbitrary durations, timestamps and authority fields fail before mutation", async () => {
  for (const duration of postingMuteDurations) { const f = await fixture(); assert.equal((await f.api.postingAct(f.request({ ...input, duration }), roomId, memberRef)).status, 200); }
  for (const changed of [{ duration: 300 }, { duration: "3_minutes" }, { expiresAt: "2099-01-01" }, { authority: "platform_admin" }, { identityId: randomUUID() }, { action: "revoke" }, { membershipGeneration: "1" }]) {
    const f = await fixture(); assert.equal((await f.api.postingAct(f.request({ ...input, ...changed }), roomId, memberRef)).status, 400); assert(!f.calls.some(c => c.operation === "act"));
  }
});
test("posting reasons retain strict Other, explicit confirmation and Unicode bounds", async () => {
  for (const changed of [{ confirmed: false }, { reasonCode: "invented" }, { reasonCode: "other" }, { reasonCode: "other", notes: " " }, { notes: "😀".repeat(2001) }, { notes: "bad\u0000" }, { notes: "bad\ud800" }]) {
    const f = await fixture(); assert.equal((await f.api.postingAct(f.request({ ...input, ...changed }), roomId, memberRef)).status, 400); assert(!f.calls.some(c => c.operation === "act"));
  }
  const f = await fixture(); assert.equal((await f.api.postingAct(f.request({ ...input, reasonCode: "other", notes: "  Fictional 😀 clarification.  " }), roomId, memberRef)).status, 200);
  assert.equal((f.calls.at(-1)?.value as { input: { notes: string } }).input.notes, "Fictional 😀 clarification.");
});
test("posting paths and methods reject raw identities and mutation query parameters", async () => {
  const f = await fixture(); assert.equal((await f.api.postingAct(f.request(undefined, {}, "GET"), roomId, memberRef)).status, 405);
  assert.equal((await f.api.postingReview(f.request(), roomId, memberRef)).status, 405); assert.equal(f.calls.length, 0);
  assert.equal((await f.api.postingAct(f.request(), roomId, randomUUID())).status, 404);
  assert.equal((await f.api.postingAct(f.request(input, {}, "POST", "?authority=platform_admin"), roomId, memberRef)).status, 400); assert(!f.calls.some(c => c.operation === "act"));
});
test("stale layers return safe conflicts once and audit failures disclose no protected diagnostics", async () => {
  for (const code of ["CONFLICT", "IDEMPOTENCY_CONFLICT"] as const) {
    const f = await fixture(); f.fail(new ChatRoomError(code)); assert.equal((await f.api.postingAct(f.request(), roomId, memberRef)).status, 409); assert.equal(f.calls.filter(c => c.operation === "act").length, 1);
  }
  const f = await fixture(); f.fail(Error("SECRET protected audit failure")); const response = await f.api.postingAct(f.request(), roomId, memberRef); assert.equal(response.status, 503); const body = await response.json(); noSecrets(body); assert.equal(body.result, undefined);
});
test("posting write rate and payload limits prevent operations with private responses", async () => {
  const f = await fixture(); f.limit(); const limited = await f.api.postingAct(f.request(), roomId, memberRef); assert.equal(limited.status, 429); assert.equal(limited.headers.get("Retry-After"), "4"); assert(!f.calls.some(c => c.operation === "act"));
  const large = await fixture(); assert.equal((await large.api.postingAct(large.request(input, { "Content-Length": "65537" }), roomId, memberRef)).status, 413); assert(!large.calls.some(c => c.operation === "act"));
});
