import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedMemberDetail, ManagedMemberPage } from "../shared/chat-room-member-management";
import { createMemberManagementApi, isManagedMemberDetail, isManagedMemberPage, type MemberManagementApi } from "../src/lib/chat-rooms/client/member-management-api";
import { createMemberManagementController } from "../src/lib/chat-rooms/client/member-management-controller";
import { MessagingClientError } from "../src/lib/messaging/client/errors";

const roomId = "11111111-1111-4111-8111-111111111111", ref = `v1.${"a".repeat(100)}`, timestamp = "2026-12-19T12:00:00.000Z";
const page: ManagedMemberPage = { room: { id: roomId, name: "Fictional room", status: "active", maxMembers: 1000, authority: "room_owner" }, summary: { total: 1, active: 1, left: 0, restricted: 0, removed: 0, banned: 0 }, items: [{ memberRef: ref, displayName: "Fictional member", roomRole: "member", membershipStatus: "active", joinedAt: timestamp }], nextCursor: null };
const detail: ManagedMemberDetail = { ...page.items[0], leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [] };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
function fixture() {
  const api: { -readonly [K in keyof MemberManagementApi]: MemberManagementApi[K] } = { list: async () => page, detail: async () => detail };
  let clock = 0;
  const controller = createMemberManagementController({ api, query: { roomId }, now: () => clock });
  controller.start(); controller.resume();
  return { api, controller, advance: (ms: number) => { clock += ms; } };
}

test("a newer submitted search wins even if a cancelled old transport returns later", async () => {
  const f = fixture(); await flush(); const old = deferred<ManagedMemberPage>(); let oldSignal: AbortSignal | undefined;
  f.api.list = async (_query, signal) => { oldSignal = signal; return old.promise; };
  f.controller.query({ roomId, search: "Earlier" }); await flush();
  f.api.list = async () => ({ ...page, items: [{ ...page.items[0], displayName: "Latest member" }] });
  f.controller.query({ roomId, search: "Latest" }); await flush();
  assert.equal(oldSignal?.aborted, true); assert.equal(f.controller.getSnapshot().page?.items[0].displayName, "Latest member");
  old.resolve(page); await flush(); assert.equal(f.controller.getSnapshot().page?.items[0].displayName, "Latest member"); f.controller.stop();
});

for (const boundary of ["session", "authority", "account"] as const) test(`${boundary} boundary clears rows/details and prevents a held response restoring them`, async () => {
  const f = fixture(); await flush(); const held = deferred<ManagedMemberDetail>(); let signal: AbortSignal | undefined;
  f.api.detail = async (_ref, ownSignal) => { signal = ownSignal; return held.promise; };
  const pending = f.controller.detail(ref); await flush();
  if (boundary === "authority") f.controller.deny(); else f.controller.suspend();
  assert.equal(signal?.aborted, true); assert.equal(f.controller.getSnapshot().page, null); assert.equal(f.controller.getSnapshot().detail, null); assert.equal(f.controller.getSnapshot().selectedRef, null);
  held.resolve(detail); await pending; assert.equal(f.controller.getSnapshot().detail, null);
  f.controller.refresh(); await flush(); assert.equal(f.controller.getSnapshot().page, null);
  f.controller.stop(); assert.deepEqual(f.controller.diagnostics(), { active: false, suspended: true, pageRequests: 0, detailRequests: 0, retainedMembers: 0, retainedDetails: 0, listeners: 0 });
});

test("security invalidation clears the old projection before a current authority denial", async () => {
  const f = fixture(); await flush(); await f.controller.detail(ref); assert(f.controller.getSnapshot().detail);
  const held = deferred<ManagedMemberPage>(); f.api.list = () => held.promise;
  f.controller.invalidate(); assert.equal(f.controller.getSnapshot().page, null); assert.equal(f.controller.getSnapshot().detail, null);
  f.api.list = async () => { throw new MessagingClientError(403); }; f.controller.refresh(); await flush(); assert.equal(f.controller.getSnapshot().access, "denied");
  held.resolve(page); await flush(); assert.equal(f.controller.getSnapshot().page, null); f.controller.stop();
});

test("closing details cancels explicit work and preserves the current filtered page", async () => {
  const f = fixture(); await flush(); const held = deferred<ManagedMemberDetail>(); f.api.detail = () => held.promise;
  const pending = f.controller.detail(ref); await flush(); f.controller.closeDetail(); held.resolve(detail); await pending;
  assert.equal(f.controller.getSnapshot().selectedRef, null); assert.equal(f.controller.getSnapshot().detail, null); assert.deepEqual(f.controller.getSnapshot().page, page); f.controller.stop();
});

test("unknown member references never initiate a detail lookup", async () => {
  const f = fixture(); await flush(); let calls = 0; f.api.detail = async () => { calls++; return detail; };
  await f.controller.detail("unlisted"); assert.equal(calls, 0); f.controller.stop();
});

test("temporary failure hides stale rows, preserves retryability and respects observed Retry-After", async () => {
  const f = fixture(); await flush(); let calls = 0;
  f.api.list = async () => { calls++; throw new MessagingClientError(429, 5000); };
  f.controller.refresh(); await flush(); assert.equal(f.controller.getSnapshot().access, "temporary"); assert.equal(f.controller.getSnapshot().page, null);
  f.controller.refresh(); await flush(); assert.equal(calls, 1);
  f.advance(5000); f.api.list = async () => { calls++; return page; }; f.controller.refresh(); await flush();
  assert.equal(calls, 2); assert.equal(f.controller.getSnapshot().access, "ready"); f.controller.stop();
});

test("strict response projections reject private fields, oversized and duplicate member lists", () => {
  assert(isManagedMemberPage(page)); assert(isManagedMemberDetail(detail));
  assert(!isManagedMemberPage({ ...page, privateReadCursor: "900" }));
  assert(!isManagedMemberPage({ ...page, items: [{ ...page.items[0], email: "private@example.test" }] }));
  assert(!isManagedMemberPage({ ...page, items: [page.items[0], page.items[0]] }));
  assert(!isManagedMemberPage({ ...page, items: Array.from({ length: 101 }, (_, n) => ({ ...page.items[0], memberRef: `${ref}${n}` })) }));
  for (const field of ["notificationPreferences", "identityId", "membershipGeneration", "lastReadSequence", "safeguarding", "reporterIdentity"]) assert(!isManagedMemberDetail({ ...detail, [field]: "protected" }));
});

test("read-only transport scopes credentials and preserves literal search parameters", async () => {
  const requests: { path: string; init?: RequestInit }[] = [];
  const api = createMemberManagementApi({ roomId, scope: "scope-value" }, async (input, init) => { requests.push({ path: String(input), init }); return Response.json({ ok: true, page }); });
  await api.list({ roomId, search: "A_%", role: "member", status: "active", sort: "newest", limit: 25 }, new AbortController().signal);
  assert.equal(requests.length, 1); const request = requests[0];
  assert.equal(request.init?.method, "GET"); assert.equal(request.init?.cache, "no-store"); assert.equal(request.init?.credentials, "same-origin");
  assert.equal(new Headers(request.init?.headers).get("X-Chat-Member-Management-Scope"), "scope-value");
  const url = new URL(request.path, "http://localhost"); assert.equal(url.searchParams.get("search"), "A_%"); assert.equal(url.searchParams.get("roomId"), null); assert.equal(url.searchParams.get("sort"), "newest");
});

test("transport cancellation rejects an otherwise held response and aborts the request", async () => {
  const held = deferred<Response>(); let transportSignal: AbortSignal | null | undefined;
  const api = createMemberManagementApi({ roomId, scope: "scope-value" }, async (_input, init) => { transportSignal = init?.signal; return held.promise; });
  const abort = new AbortController(), pending = api.list({ roomId }, abort.signal); abort.abort();
  await assert.rejects(pending, { name: "AbortError" }); assert.equal(transportSignal?.aborted, true); held.resolve(Response.json({ ok: true, page })); await flush();
});
