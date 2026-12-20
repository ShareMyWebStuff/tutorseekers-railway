import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedMemberActionInput, ManagedMemberActionResult, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage } from "../shared/chat-room-member-management";
import { createMemberManagementApi, isManagedMemberActionResult, isManagedMemberActionReview, MemberManagementClientError, type MemberManagementApi } from "../src/lib/chat-rooms/client/member-management-api";
import { createMemberManagementController } from "../src/lib/chat-rooms/client/member-management-controller";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
const roomId = "11111111-1111-4111-8111-111111111111", ref = `v1.${"a".repeat(100)}`, nextRef = `v1.${"b".repeat(100)}`;
const member = { memberRef: ref, displayName: "Approved member", roomRole: "member" as const, membershipStatus: "active" as const, joinedAt: "2026-12-19T12:00:00.000Z" };
const detail: ManagedMemberDetail = { ...member, leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [] };
const page: ManagedMemberPage = { room: { id: roomId, name: "Managed room", status: "active", maxMembers: 100, authority: "room_owner" }, summary: { total: 1, active: 1, left: 0, removed: 0, restricted: 0, banned: 0 }, items: [member], nextCursor: null };
const capability = { action: "remove" as const, token: `v1.${"c".repeat(100)}`, restoresMembership: false, remainingRestrictions: true };
const review: ManagedMemberActionReview = { detail, actions: [capability], reasonCodes: ["harassment", "other"] };
const updated: ManagedMemberDetail = { ...detail, memberRef: nextRef, membershipStatus: "removed", effectiveRestrictionStatus: "removed" };
const result: ManagedMemberActionResult = { detail: updated, review: { ...review, detail: updated, actions: [] }, idempotent: false, outcome: "removed", remainingRestrictions: true };
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
async function fixture() {
  const inputs: ManagedMemberActionInput[] = [];
  const api: { -readonly [K in keyof MemberManagementApi]: MemberManagementApi[K] } = { list: async () => page, detail: async () => detail, review: async () => review, act: async (_ref, input) => { inputs.push(input); return result; } };
  const controller = createMemberManagementController({ api, query: { roomId, status: "active", search: "Approved" } });
  controller.start(); controller.resume(); await flush(); await controller.detail(ref);
  controller.beginAction(capability); controller.updateAction({ reasonCode: "harassment", confirmed: true, notes: "Protected explanation" });
  return { controller, api, inputs };
}
test("action discovery and results reject protected extras, excess capabilities and unexpected reason codes", () => {
  assert(isManagedMemberActionReview(review)); assert(isManagedMemberActionResult(result));
  for (const value of [{ ...review, protectedNotes: "private" }, { ...review, reasonCodes: ["forged"] }, { ...review, actions: [{ ...capability, identityId: "private" }] }, { ...review, actions: Array.from({ length: 8 }, () => capability) }]) assert(!isManagedMemberActionReview(value));
  assert(!isManagedMemberActionResult({ ...result, previousGeneration: "private" }));
});
test("mutations use one same-origin POST with only the opaque action and validated reason payload", async () => {
  let requested: { url: string; init?: RequestInit } | undefined;
  const api = createMemberManagementApi({ roomId, scope: "scope" }, async (url, init) => { requested = { url: String(url), init }; return Response.json({ ok: true, result }); });
  const input: ManagedMemberActionInput = { token: capability.token, clientActionId: crypto.randomUUID(), reasonCode: "other", notes: "Reason", confirmed: true };
  await api.act(ref, input, new AbortController().signal);
  assert.equal(requested?.url, `/api/chat-rooms/${roomId}/members/manage/${ref}/actions`); assert.equal(requested?.init?.method, "POST");
  assert.equal(requested?.init?.credentials, "same-origin"); assert.equal(requested?.init?.cache, "no-store");
  assert.equal(new Headers(requested?.init?.headers).get("X-Chat-Member-Management-Scope"), "scope"); assert.deepEqual(JSON.parse(String(requested?.init?.body)), input);
});
test("pending actions cannot be duplicated, replaced or cancelled as if the server had rejected them", async () => {
  const f = await fixture(), held = deferred<ManagedMemberActionResult>(); let calls = 0;
  f.api.act = async () => { calls++; return held.promise; };
  const pending = f.controller.confirmAction(); await flush(); assert.equal(f.controller.getSnapshot().actionPending, true);
  f.controller.cancelAction(); f.controller.closeDetail(); f.controller.beginAction(capability); await f.controller.confirmAction();
  assert.equal(calls, 1); assert(f.controller.getSnapshot().confirmation);
  held.resolve(result); assert.equal(await pending, true); assert.equal(f.controller.getSnapshot().actionPending, false);
  assert.equal(f.controller.getSnapshot().detail?.membershipStatus, "removed"); assert.match(f.controller.getSnapshot().notice, /no longer matches your current filters/); f.controller.stop();
});
test("recoverable unknown outcomes retain the exact request ID and protected form for an explicit safe retry", async () => {
  const f = await fixture(); const ids: string[] = [];
  f.api.act = async (_ref, input) => { ids.push(input.clientActionId); if (ids.length === 1) throw new MessagingClientError(503); return result; };
  assert.equal(await f.controller.confirmAction(), false); assert.equal(f.controller.getSnapshot().confirmation?.notes, "Protected explanation");
  assert.equal(await f.controller.confirmAction(), true); assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]); f.controller.stop();
});
test("Other and explicit confirmation are required before a destructive request is sent", async () => {
  const f = await fixture(); f.controller.updateAction({ reasonCode: "other", notes: " ", confirmed: true }); await f.controller.confirmAction(); assert.equal(f.inputs.length, 0);
  f.controller.updateAction({ notes: "Reason", confirmed: false }); await f.controller.confirmAction(); assert.equal(f.inputs.length, 0);
  f.controller.updateAction({ notes: "x".repeat(2001), confirmed: true }); await f.controller.confirmAction(); assert.equal(f.inputs.length, 0);
  assert(f.controller.getSnapshot().actionError); f.controller.stop();
});
test("a conflict clears the old confirmation and refreshes current information without repeating a mutation", async () => {
  const f = await fixture(); let writes = 0, reads = 0;
  f.api.act = async () => { writes++; throw new MessagingClientError(409); }; f.api.list = async () => { reads++; return page; };
  assert.equal(await f.controller.confirmAction(), false); assert.equal(writes, 1); assert.equal(reads, 1);
  assert.equal(f.controller.getSnapshot().confirmation, null); assert.match(f.controller.getSnapshot().notice, /action was not repeated/); f.controller.stop();
});
test("capacity conflict feedback does not claim that a restriction was cleared", async () => {
  const f = await fixture(); f.api.act = async () => { throw new MemberManagementClientError(409, "CAPACITY_EXCEEDED"); };
  await f.controller.confirmAction(); assert.match(f.controller.getSnapshot().notice, /restriction was not cleared/); assert.equal(f.controller.getSnapshot().confirmation, null); f.controller.stop();
});
for (const boundary of ["suspend", "deny", "invalidate"] as const) test(`${boundary} aborts pending moderation and rejects held successful evidence`, async () => {
  const f = await fixture(), held = deferred<ManagedMemberActionResult>(); let signal: AbortSignal | undefined;
  f.api.act = async (_ref, _input, ownSignal) => { signal = ownSignal; return held.promise; };
  const pending = f.controller.confirmAction(); await flush(); f.controller[boundary](); assert.equal(signal?.aborted, true);
  assert.equal(f.controller.getSnapshot().confirmation, null); assert.equal(f.controller.getSnapshot().detail, null);
  held.resolve(result); assert.equal(await pending, false); assert.equal(f.controller.getSnapshot().confirmation, null); assert.equal(f.controller.getSnapshot().detail, null); f.controller.stop();
});
test("successful actions reset only an invalidated pagination anchor and preserve applied filters", async () => {
  const f = await fixture(); f.controller.query({ roomId, status: "active", search: "Approved", cursor: "old-anchor" }); await flush(); await f.controller.detail(ref); f.controller.beginAction(capability); f.controller.updateAction({ reasonCode: "harassment", confirmed: true });
  const queries: unknown[] = []; f.api.list = async query => { queries.push(query); if (query.cursor) throw new MessagingClientError(400); return { ...page, items: [] }; };
  assert.equal(await f.controller.confirmAction(), true); assert.equal(queries.length, 2);
  assert.deepEqual(f.controller.currentQuery(), { roomId, status: "active", search: "Approved", cursor: undefined }); assert.match(f.controller.getSnapshot().notice, /first matching page/); f.controller.stop();
});
test("a new single restriction is not described as a second layer; a partial clear accurately explains remaining access loss", async () => {
  const imposed = await fixture(); await imposed.controller.confirmAction(); assert(!imposed.controller.getSnapshot().notice.includes("Another active restriction")); imposed.controller.stop();
  const cleared = await fixture(); cleared.api.act = async () => ({ ...result, outcome: "cleared" }); await cleared.controller.confirmAction();
  assert.match(cleared.controller.getSnapshot().notice, /Another active restriction continues/); cleared.controller.stop();
});
