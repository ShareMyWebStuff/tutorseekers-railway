import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery } from "../shared/chat-room-member-management";
import { createMemberManagementController, type MemberManagementClock } from "../src/lib/chat-rooms/client/member-management-controller";
import type { MemberManagementApi } from "../src/lib/chat-rooms/client/member-management-api";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import { postingMuteDurations } from "../shared/chat-room-posting-mutes";

const roomId = "11111111-1111-4111-8111-111111111111", ref = "member-reference";
const page: ManagedMemberPage = { room: { id: roomId, name: "Fictional room", status: "active", maxMembers: 100, authority: "room_owner" },
  summary: { total: 1, active: 1, left: 0, restricted: 0, removed: 0, banned: 0 },
  items: [{ memberRef: ref, displayName: "Fictional active member", roomRole: "member", membershipStatus: "active", joinedAt: "2026-12-20T12:00:00.000Z" }], nextCursor: "next-page" };
const detail: ManagedMemberDetail = { ...page.items[0], leftAt: null, effectiveRestrictionStatus: null, higherAuthorityRestriction: false, restrictions: [] };
const capability = { action: "remove" as const, token: "current-capability", restoresMembership: false, remainingRestrictions: false };
const review: ManagedMemberActionReview = { detail, actions: [capability], reasonCodes: ["other"] };
const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { resolve, reject, promise }; };
function harness(initial429 = true) {
  let time = 0, id = 0;
  const tasks = new Map<number, { callback(): void; due: number }>();
  const clock: MemberManagementClock = { now: () => time, setTimeout(callback, delay) { const token = ++id; tasks.set(token, { callback, due: time + delay }); return token; }, clearTimeout(token) { if (typeof token === "number") tasks.delete(token); } };
  const queries: ManagedMemberQuery[] = [], signals: AbortSignal[] = [];
  const api: { -readonly [K in keyof MemberManagementApi]: MemberManagementApi[K] } = { list: async (query, signal) => { queries.push({ ...query }); signals.push(signal); if (initial429 && queries.length === 1) throw new MessagingClientError(429, 5000); return page; }, detail: async () => detail };
  const controller = createMemberManagementController({ api, query: { roomId, status: "active" }, clock });
  const advance = async (ms: number) => { time += ms; for (let turns = 0; turns < 100; turns++) { const next = [...tasks].find(([, task]) => task.due <= time); if (!next) { await flush(); return; } tasks.delete(next[0]); next[1].callback(); await flush(); } assert.fail("Recovery created an uncontrolled timer loop."); };
  controller.start(); controller.resume();
  return { controller, api, queries, signals, tasks, advance, setTime: (next: number) => { time = next; } };
}

test("R25 initial429 automatically retries exactly once at the server deadline", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush();
  assert.equal(h.controller.getSnapshot().access, "temporary"); assert.equal(h.controller.getSnapshot().loading, false); assert.match(h.controller.getSnapshot().error, /rate limited/);
  assert.equal(h.tasks.size, 1); await h.advance(4999); assert.equal(h.queries.length, 1); await h.advance(1);
  assert.equal(h.queries.length, 2); assert.equal(h.controller.getSnapshot().access, "ready"); assert.equal(h.tasks.size, 0);
});
for (const elapsed of [1000, 6000]) test(`R25 suspend/resume at${elapsed}ms preserves the eligible recovery path`, async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush(); h.setTime(1000); h.controller.suspend(); assert.equal(h.tasks.size, 0); assert.equal(h.controller.getSnapshot().page, null);
  h.setTime(elapsed); h.controller.resume(); await flush();
  if (elapsed < 5000) { assert.equal(h.queries.length, 1); assert.equal(h.tasks.size, 1); assert.equal(h.controller.getSnapshot().access, "temporary"); await h.advance(5000 - elapsed); }
  assert.equal(h.queries.length, 2); assert.equal(h.controller.getSnapshot().access, "ready");
});
test("R25 repeated resume/refresh/invalidation coalesce without bypassing or postponing cooldown", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush();
  for (let n = 0; n < 30; n++) { h.controller.resume(); h.controller.refresh(); h.controller.invalidate(); }
  assert.equal(h.queries.length, 1); assert.equal(h.tasks.size, 1); await h.advance(5000); assert.equal(h.queries.length, 2); assert.equal(h.tasks.size, 0);
});
test("R25 detail429 then changed filters immediately clears incompatible members and capabilities", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.detail = async () => { throw new MessagingClientError(429, 5000); };
  await h.controller.detail(ref); h.controller.closeDetail(); h.controller.query({ roomId, status: "banned" });
  const state = h.controller.getSnapshot(); assert.equal(state.page, null); assert.equal(state.detail, null); assert.equal(state.selectedRef, null); assert.equal(state.review, null); assert.equal(state.confirmation, null); assert.equal(state.access, "temporary"); assert.equal(state.loading, false);
  assert.equal(h.queries.length, 1); await h.advance(5000); assert.equal(h.queries.length, 2); assert.equal(h.queries[1].status, "banned");
});
test("R25 multiple filter/search/sort/page intents recover only the latest query", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush();
  const latest: ManagedMemberQuery = { roomId, status: "banned", role: "member", search: "Latest", sort: "newest", cursor: "latest-cursor" };
  for (const query of [{ roomId, search: "Old" }, { roomId, cursor: "older-page" }, latest]) h.controller.query(query);
  assert.equal(h.tasks.size, 1); assert.equal(h.controller.getSnapshot().page, null); await h.advance(5000);
  assert.deepEqual(h.queries, [{ roomId, status: "active" }, latest]);
});
test("R25 persistent429 exhausts a bounded budget and explicit Refresh remains usable", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush(); h.api.list = async query => { h.queries.push({ ...query }); throw new MessagingClientError(429, 1000); };
  await h.advance(5000); await h.advance(1000); assert.equal(h.queries.length, 3); assert.equal(h.tasks.size, 0);
  assert.match(h.controller.getSnapshot().error, /Refresh members/); assert.doesNotMatch(h.controller.getSnapshot().error, /try again shortly/);
  for (let n = 0; n < 10; n++) { h.controller.suspend(); h.controller.resume(); h.controller.invalidate(); } await flush(); assert.equal(h.queries.length, 3);
  await h.advance(1000); h.api.list = async query => { h.queries.push({ ...query }); return page; }; h.controller.refresh(); await flush(); assert.equal(h.queries.length, 4); assert.equal(h.controller.getSnapshot().access, "ready");
});
for (const boundary of ["stop", "deny", "suspend"] as const) test(`R25 ${boundary} cancels retry and fences a callback already queued`, async () => {
  const h = harness(); await flush(); const callback = [...h.tasks.values()][0]?.callback; assert(callback); h.controller[boundary](); assert.equal(h.tasks.size, 0); h.setTime(6000); callback(); await flush(); assert.equal(h.queries.length, 1); assert.equal(h.controller.getSnapshot().page, null); h.controller.stop();
});
test("R25 denial stays denied across blur/focus recovery", async () => {
  const h = harness(); await flush(); h.controller.deny(); h.controller.suspend(); h.controller.resume(); await h.advance(10_000); assert.equal(h.controller.getSnapshot().access, "denied"); assert.equal(h.queries.length, 1); h.controller.stop();
});
test("R25 cancelled old retry cannot replace the new scheduled owner", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush(); const old = [...h.tasks.values()][0]?.callback; assert(old); h.controller.suspend(); h.controller.resume(); h.setTime(5000); old(); await flush(); assert.equal(h.queries.length, 1); assert.equal(h.tasks.size, 1); await h.advance(0); assert.equal(h.queries.length, 2);
});
test("R25 late aborted list responses cannot restore another filter or owner", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); const held = deferred<ManagedMemberPage>(); h.api.list = async (query, signal) => { h.queries.push({ ...query }); h.signals.push(signal); return held.promise; };
  h.controller.refresh(); await flush(); h.controller.query({ roomId, status: "banned" }); assert.equal(h.signals[1].aborted, true); h.controller.suspend(); held.resolve(page); await flush(); assert.equal(h.controller.getSnapshot().page, null); assert.equal(h.controller.getSnapshot().detail, null);
});
test("R25 later current detail429 extends cooldown without an older list success clearing it", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); const held = deferred<ManagedMemberPage>(); h.api.list = async query => { h.queries.push({ ...query }); return held.promise; };
  h.api.review = async () => review; await h.controller.detail(ref); h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", confirmed: true, notes: "Retained" });
  h.api.act = async () => { throw new MessagingClientError(429, 1000); }; await h.controller.confirmAction();
  await h.advance(1000); h.api.detail = async () => { throw new MessagingClientError(429, 5000); }; h.api.review = undefined; await h.controller.detail(ref);
  held.resolve(page); await flush(); const count = h.queries.length; await h.advance(4999); assert.equal(h.queries.length, count); h.api.list = async query => { h.queries.push({ ...query }); return page; }; await h.advance(1); assert.equal(h.queries.length, count + 1);
});
test("R25 mutation429 keeps the form and operation ID while only a read is retried", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.review = async () => review; await h.controller.detail(ref); h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", notes: "Keep my reason", confirmed: true });
  const form = h.controller.getSnapshot().confirmation; let writes = 0; h.api.act = async () => { writes++; throw new MessagingClientError(429, 5000); }; await h.controller.confirmAction();
  assert.deepEqual(h.controller.getSnapshot().confirmation, form); await h.advance(5000); assert.equal(writes, 1); assert.equal(h.queries.length, 2); assert.deepEqual(h.controller.getSnapshot().confirmation, form); assert.equal(h.tasks.size, 0);
  h.controller.query({ roomId, status: "banned" }); assert.equal(h.controller.getSnapshot().confirmation, null);
});
for (const delay of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 999_999]) test(`R25 Retry-After${String(delay)} uses a finite defensive bound`, async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.list = async () => { throw new MessagingClientError(429, delay); }; h.controller.refresh(); await flush();
  assert.equal(h.tasks.size, 1); const due = [...h.tasks.values()][0].due; assert(Number.isFinite(due)); assert(due >= 1000 && due <= 300_000);
});

for (const status of [429, 503]) test(`R25 automatic read${status} retains a recoverable mutation form through the next successful read`, async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.review = async () => review; await h.controller.detail(ref);
  h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", notes: "Retain through read failure", confirmed: true });
  const form = h.controller.getSnapshot().confirmation; h.api.act = async () => { throw new MessagingClientError(429, 1000); }; await h.controller.confirmAction();
  h.api.list = async () => { throw new MessagingClientError(status, 1000); }; await h.advance(1000);
  assert.deepEqual(h.controller.getSnapshot().confirmation, form); assert.deepEqual(h.controller.getSnapshot().detail, detail);
  h.api.list = async () => page;
  if (status === 429) await h.advance(1000); else { h.controller.refresh(); await flush(); }
  assert.equal(h.controller.getSnapshot().access, "ready"); assert.deepEqual(h.controller.getSnapshot().confirmation, form); assert.deepEqual(h.controller.getSnapshot().detail, detail);
});

test("R25 a retry due during an explicit mutation waits without aborting it or losing read recovery", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.review = async () => review; await h.controller.detail(ref);
  h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", notes: "Explicit retry", confirmed: true });
  h.api.act = async () => { throw new MessagingClientError(429, 1000); }; await h.controller.confirmAction();
  const held = deferred<never>(); let signal: AbortSignal | undefined, writes = 0;
  h.api.act = async (_ref, _input, ownSignal) => { writes++; signal = ownSignal; return held.promise; };
  h.setTime(1000); const pending = h.controller.confirmAction(); await h.advance(0);
  assert.equal(writes, 1); assert.equal(h.queries.length, 1); assert.equal(signal?.aborted, false); assert.equal(h.tasks.size, 0); assert.equal(h.controller.getSnapshot().recovery, "waiting");
  // Resolve the pending write as a recoverable unknown outcome, never an automatic write.
  h.controller.cancelAction(); assert.equal(h.controller.getSnapshot().actionPending, true);
  held.reject(new MessagingClientError(503)); await pending; await h.advance(0);
  assert.equal(signal?.aborted, false); assert.equal(h.tasks.size, 0); assert.equal(h.queries.length, 2); assert.equal(writes, 1); assert.equal(h.controller.getSnapshot().access, "ready");
});

test("R25 exhausted cursor fallback remains manual and never leaves a false loading state", async t => {
  const h = harness(); t.after(() => h.controller.stop()); await flush(); h.controller.query({ roomId, status: "banned", cursor: "old-anchor" });
  let reads = 0; h.api.list = async query => { h.queries.push({ ...query }); if (++reads === 1) throw new MessagingClientError(429, 1000); throw new MessagingClientError(400); };
  await h.advance(5000); await h.advance(1000);
  assert.equal(h.queries.length, 3); assert.equal(h.controller.currentQuery().cursor, undefined); assert.equal(h.controller.getSnapshot().loading, false); assert.equal(h.controller.getSnapshot().recovery, "manual"); assert.equal(h.tasks.size, 0);
  h.api.list = async () => page; h.controller.refresh(); await flush(); assert.equal(h.controller.getSnapshot().access, "ready");
});

for (const action of ["mute", "extend", "revoke"] as const) test(`R25 posting${action}429 preserves its operation without an automatic write`, async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush();
  const postingCapability = { action, token: "posting-capability" };
  h.api.list = async query => { h.queries.push({ ...query }); return { ...page, room: { ...page.room, postingMutesEnabled: true } }; };
  h.api.postingReview = async () => ({ detail, actions: [postingCapability], postingMute: { muted: action !== "mute", expiresAt: null, serverNow: "2026-12-20T12:00:00Z" }, layers: [], higherAuthorityMute: false, reasonCodes: ["other"], durations: postingMuteDurations });
  h.controller.refresh(); await flush(); await h.controller.detail(ref); h.controller.beginPostingAction(postingCapability); h.controller.updatePostingAction({ reasonCode: "other", notes: "Posting reason", confirmed: true });
  const form = h.controller.getSnapshot().postingConfirmation; assert(form); let writes = 0; h.api.postingAct = async () => { writes++; throw new MessagingClientError(429, 1000); };
  await h.controller.confirmPostingAction(); await h.advance(1000); assert.equal(writes, 1); assert.equal(h.controller.getSnapshot().access, "ready"); assert.deepEqual(h.controller.getSnapshot().postingConfirmation, form); assert.equal(h.tasks.size, 0);
});

for (const transition of ["authority", "posting-feature", "opaque-reference"] as const) test(`R25 recovered ${transition} transition clears only incompatible retained reviews`, async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush();
  const enabledPage: ManagedMemberPage = { ...page, room: { ...page.room, postingMutesEnabled: true } };
  h.api.list = async () => enabledPage; h.controller.refresh(); await flush(); h.api.review = async () => review; await h.controller.detail(ref);
  h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", notes: "Current authority only", confirmed: true });
  const form = h.controller.getSnapshot().confirmation; h.api.act = async () => { throw new MessagingClientError(429, 1000); }; await h.controller.confirmAction();
  h.api.list = async () => ({ ...enabledPage, room: { ...enabledPage.room, ...(transition === "authority" ? { authority: "room_moderator" as const } : {}), ...(transition === "posting-feature" ? { postingMutesEnabled: false } : {}) }, items: [{ ...page.items[0], memberRef: "rotated-opaque-reference" }] });
  await h.advance(1000); const state = h.controller.getSnapshot(); assert.equal(state.access, "ready");
  if (transition === "opaque-reference") { assert.deepEqual(state.confirmation, form); assert.deepEqual(state.detail, detail); }
  else { assert.equal(state.detail, null); assert.equal(state.selectedRef, null); assert.equal(state.review, null); assert.equal(state.postingReview, null); assert.equal(state.confirmation, null); assert.equal(state.postingConfirmation, null); }
  assert.equal(h.tasks.size, 0);
});
