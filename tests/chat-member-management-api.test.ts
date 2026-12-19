import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMemberManagementApi, memberManagementScopeHeader, type MemberManagementApiService } from "../src/lib/chat-rooms/member-management-api.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";

const origin = "http://localhost:3415", roomId = randomUUID(), memberRef = "v1." + "A".repeat(100), scope = "a".repeat(43);
const date = "2026-12-19T12:00:00.123456Z";
const hidden = { identityId: "SECRETidentity", userId: "SECRETauth", email: "SECRETemail@example.test", telephone: "SECRETtelephone", dateOfBirth: "SECRETbirth", lastReadSequence: "SECRETread", notificationPreferences: "SECRETnotification", presencePreferences: "SECRETpresence", privateMessagingRelationships: "SECRETprivate", safeguardingInformation: "SECRETsafeguarding", reportDetails: "SECRETreport", membershipGeneration: "SECRETgeneration", restrictionRevision: "SECRETrevision" };
const member = { memberRef, displayName: "Fictional member", roomRole: "member" as const, membershipStatus: "active" as const, joinedAt: date, ...hidden };

async function fixture() {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "member-manager" }, session: { id: "member-manager-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [];
  let operationFailure: unknown, authenticationFailure: unknown, currentScope = scope, allowed = true, retryAfter = 3.2;
  const page = { room: { id: roomId, name: "Fictional managed room", status: "active" as const, maxMembers: 100, authority: "room_owner" as const, ...hidden },
    summary: { total: 1, active: 1, left: 0, restricted: 0, removed: 0, banned: 0, ...hidden }, items: [member], nextCursor: null, ...hidden };
  const detail = { ...member, leftAt: null, effectiveRestrictionStatus: "restricted" as const, higherAuthorityRestriction: true,
    restrictions: [{ authority: "room_owner" as const, restrictionStatus: "restricted" as const, imposedAt: date, imposedByIdentityId: "SECRETprovenance", clearedByIdentityId: "SECRETclear", source: "SECRETsource", note: "SECRETnote", ...hidden }], ...hidden };
  const repository: MemberManagementApiService["repository"] = {
    async listManagedMembers(requestActor, input) { assert.equal(requestActor, actor); calls.push({ name: "list", input }); if (operationFailure) throw operationFailure; return page; },
    async getManagedMember(requestActor, input) { assert.equal(requestActor, actor); calls.push({ name: "detail", input }); if (operationFailure) throw operationFailure; return detail; },
  };
  const api = createMemberManagementApi({ trustedOrigins: () => [origin], async getService() {
    calls.push({ name: "authenticate" }); if (authenticationFailure) throw authenticationFailure;
    return { actor, repository, scope: currentScope, async rateLimit() { calls.push({ name: "rate" }); return { allowed, retryAfter }; } };
  } });
  const request = (query = "", options: Readonly<{ method?: string; headers?: Record<string, string>; scope?: string | null }> = {}) => {
    const headers = new Headers({ [memberManagementScopeHeader]: options.scope === undefined ? scope : options.scope ?? "", ...options.headers });
    if (options.scope === null) headers.delete(memberManagementScopeHeader);
    return new Request(`${origin}/api/chat-rooms/${roomId}/members/manage${query}`, { method: options.method ?? "GET", headers });
  };
  return { api, calls, page, detail, request,
    failOperation(error: unknown) { operationFailure = error; }, failAuthentication(error: unknown) { authenticationFailure = error; },
    changeScope(value: string) { currentScope = value; }, limit(retry = 3.2) { allowed = false; retryAfter = retry; } };
}
const noSensitive = (value: unknown) => assert(!JSON.stringify(value).includes("SECRET"));
const repositoryCalls = (calls: readonly { name: string }[]) => calls.filter(call => call.name === "list" || call.name === "detail");

test("managed member list strips private identities, cursor state, preferences and safeguarding from every projection", async () => {
  const f = await fixture(), response = await f.api.list(f.request(), roomId), body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.ok, true); noSensitive(body);
  assert.deepEqual(Object.keys(body).sort(), ["ok", "page"]);
  assert.deepEqual(Object.keys(body.page).sort(), ["items", "nextCursor", "room", "summary"]);
  assert.deepEqual(Object.keys(body.page.room).sort(), ["authority", "id", "maxMembers", "name", "status"]);
  assert.deepEqual(Object.keys(body.page.summary).sort(), ["active", "banned", "left", "removed", "restricted", "total"]);
  assert.deepEqual(Object.keys(body.page.items[0]).sort(), ["displayName", "joinedAt", "memberRef", "membershipStatus", "roomRole"]);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
});

test("managed member details strip restriction provenance, hidden authority metadata and private membership fields", async () => {
  const f = await fixture(), response = await f.api.detail(f.request(), roomId, memberRef), body = await response.json();
  assert.equal(response.status, 200); noSensitive(body);
  assert.deepEqual(Object.keys(body.detail).sort(), ["displayName", "effectiveRestrictionStatus", "higherAuthorityRestriction", "joinedAt", "leftAt", "memberRef", "membershipStatus", "restrictions", "roomRole"]);
  assert.deepEqual(Object.keys(body.detail.restrictions[0]).sort(), ["authority", "imposedAt", "restrictionStatus"]);
  assert.equal(body.detail.memberRef, memberRef); assert.equal(body.detail.higherAuthorityRestriction, true);
  assert.deepEqual(f.calls.at(-1), { name: "detail", input: { roomId, memberRef } });
});

test("member management is GET only and rejects every mutation before authentication", async () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
    const f = await fixture();
    for (const response of [await f.api.list(f.request("", { method }), roomId), await f.api.detail(f.request("", { method }), roomId, memberRef)]) {
      assert.equal(response.status, 405); assert.equal(response.headers.get("Allow"), "GET"); noSensitive(await response.json());
    }
    assert.deepEqual(f.calls, []);
  }
});

test("cross-site member reads fail before authentication or rate/database operations", async () => {
  for (const headers of [{ Origin: "https://foreign.example.test" }, { "Sec-Fetch-Site": "cross-site" }] as Record<string, string>[]) {
    const f = await fixture();
    assert.equal((await f.api.list(f.request("", { headers }), roomId)).status, 403);
    assert.equal((await f.api.detail(f.request("", { headers }), roomId, memberRef)).status, 403);
    assert.deepEqual(f.calls, []);
  }
});

test("missing, forged and previous-account scopes cannot run a member operation", async () => {
  for (const supplied of [null, "invalid", "b".repeat(43)]) {
    const f = await fixture();
    assert.equal((await f.api.list(f.request("", { scope: supplied }), roomId)).status, 401);
    assert.equal((await f.api.detail(f.request("", { scope: supplied }), roomId, memberRef)).status, 401);
    assert(f.calls.every(call => call.name === "authenticate"));
  }
  const switched = await fixture(); switched.changeScope("b".repeat(43));
  assert.equal((await switched.api.list(switched.request(), roomId)).status, 401);
  assert.equal(repositoryCalls(switched.calls).length, 0);
});

test("unavailable authentication fails before rate and membership operations", async () => {
  const f = await fixture(); f.failAuthentication(new MessagingError("AUTHENTICATION_REQUIRED"));
  const response = await f.api.list(f.request(), roomId); assert.equal(response.status, 401); noSensitive(await response.json());
  assert.deepEqual(f.calls.map(call => call.name), ["authenticate"]);
});

test("strict member filters reject unknown selectors, caller roles and duplicate parameters", async () => {
  const queries = ["?userId=forged", "?identityId=forged", "?authority=platform_admin", "?owner=true", "?role=admin", "?status=muted", "?sort=joinedAt%20DESC", "?limit=0", "?limit=101", "?limit=25.5", "?limit=01", "?search=" + "a".repeat(101), "?search=%00", "?cursor=raw"];
  for (const key of ["search", "status", "role", "sort", "limit", "cursor"]) queries.push(`?${key}=value&${key}=`);
  for (const query of queries) {
    const f = await fixture(), response = await f.api.list(f.request(query), roomId);
    assert.equal(response.status, 400, query); noSensitive(await response.json()); assert.equal(repositoryCalls(f.calls).length, 0, query);
  }
});

test("member search forwards normalized Unicode and literal wildcard punctuation within the selected room", async () => {
  const f = await fixture(), params = new URLSearchParams({ search: " \tCafe\u0301  O'Brien %_\\ ", status: "left", role: "member", sort: "oldest", limit: "100" });
  const response = await f.api.list(f.request("?" + params), roomId); assert.equal(response.status, 200);
  assert.deepEqual(f.calls.at(-1), { name: "list", input: { roomId, search: "Café O'Brien %_\\", status: "left", role: "member", sort: "oldest", limit: 100 } });
});

test("inaccessible, nonexistent and withdrawn-authority members share generic errors", async () => {
  let expected: unknown;
  for (const reason of ["ROOM_UNAVAILABLE", "MODERATION_REQUIRED", "MEMBERSHIP_RESTRICTED", "BLOCK_CONFLICT"] as const) {
    const f = await fixture(); f.failOperation(new ChatRoomError("NOT_AUTHORIZED", reason));
    const response = await f.api.list(f.request(), roomId), body = await response.json();
    assert.equal(response.status, 404); assert.equal(body.error.code, "NOT_AVAILABLE"); noSensitive(body);
    if (expected) assert.deepEqual(body, expected); else expected = body;
  }
});

test("unknown PostgreSQL failures expose neither raw diagnostics nor target metadata", async () => {
  const f = await fixture(); f.failOperation(Object.assign(new Error("SECRET SELECT private_table SECRETcredential"), { code: "XX000", detail: "SECRETinternal" }));
  const response = await f.api.detail(f.request(), roomId, memberRef), body = await response.json();
  assert.equal(response.status, 503); assert.equal(body.error.code, "UNAVAILABLE"); noSensitive(body);
});

test("exhausted member read budgets return an honest rounded retry deadline without a repository read", async () => {
  const f = await fixture(); f.limit(); const response = await f.api.list(f.request(), roomId);
  assert.equal(response.status, 429); assert.equal(response.headers.get("Retry-After"), "4"); assert.equal(repositoryCalls(f.calls).length, 0);
  assert.deepEqual(f.calls.map(call => call.name), ["authenticate", "rate"]);
  for (const retry of [NaN, Infinity, -1]) {
    const unavailable = await fixture(); unavailable.limit(retry);
    assert.equal((await unavailable.api.list(unavailable.request(), roomId)).status, 503); assert.equal(repositoryCalls(unavailable.calls).length, 0);
  }
});

test("malformed room/member targets and extraneous detail queries fail without member reads", async () => {
  const f = await fixture();
  assert.equal((await f.api.list(f.request(), "not-a-room")).status, 404);
  for (const reference of ["short", randomUUID(), "v1.short", "v1." + "A".repeat(3001), "../" + memberRef]) assert.equal((await f.api.detail(f.request(), roomId, reference)).status, 404, reference.slice(0, 40));
  assert.equal((await f.api.detail(f.request("?include=private"), roomId, memberRef)).status, 400);
  assert.equal(repositoryCalls(f.calls).length, 0);
});

test("oversized repository projections fail safely rather than returning unbounded results", async () => {
  const f = await fixture(); f.page.items = Array.from({ length: 101 }, () => member);
  assert.equal((await f.api.list(f.request(), roomId)).status, 503);
  const detail = await fixture(); detail.detail.restrictions = Array.from({ length: 4 }, () => detail.detail.restrictions[0]);
  assert.equal((await detail.api.detail(detail.request(), roomId, memberRef)).status, 503);
});
