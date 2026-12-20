import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedMemberAction, ManagedMemberActionCapability, ManagedMemberActionResult, ManagedMemberActionReview, ManagedMemberDetail, ManagedMemberPage, ManagedMemberQuery } from "../shared/chat-room-member-management";
import { createMemberManagementController, type MemberManagementClock } from "../src/lib/chat-rooms/client/member-management-controller";
import { MemberManagementClientError, type MemberManagementApi } from "../src/lib/chat-rooms/client/member-management-api";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import { postingMuteDurations, type ManagedPostingMuteCapability, type ManagedPostingMuteResult, type ManagedPostingMuteReview, type PostingMuteStatus } from "../shared/chat-room-posting-mutes";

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

test("R26 a recovery read started before successful removal cannot restore stale active members", async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush(); h.api.review = async () => review; await h.controller.detail(ref);
  h.controller.beginAction(capability); h.controller.updateAction({ reasonCode: "other", notes: "Valid moderation reason", confirmed: true });
  const form = h.controller.getSnapshot().confirmation; assert(form); const ids: string[] = [];
  h.api.act = async (_ref, input) => { ids.push(input.clientActionId); throw new MessagingClientError(429, 5000); };
  assert.equal(await h.controller.confirmAction(), false); assert.deepEqual(h.controller.getSnapshot().confirmation, form);
  const oldRead = deferred<ManagedMemberPage>(), currentRead = deferred<ManagedMemberPage>(); let reads = 0, oldSignal: AbortSignal | undefined;
  h.api.list = async (query, signal) => { h.queries.push({ ...query }); if (++reads === 1) { oldSignal = signal; return oldRead.promise; } return currentRead.promise; };
  await h.advance(5000); assert.equal(reads, 1);
  const removed: ManagedMemberDetail = { ...detail, membershipStatus: "removed", effectiveRestrictionStatus: "removed" };
  const result: ManagedMemberActionResult = { detail: removed, review: { ...review, detail: removed, actions: [] }, idempotent: false, outcome: "removed", remainingRestrictions: true };
  h.api.act = async (_ref, input) => { ids.push(input.clientActionId); return result; };
  const published: ReturnType<typeof h.controller.getSnapshot>[] = []; let succeeded = false;
  const unsubscribe = h.controller.subscribe(() => { const state = h.controller.getSnapshot(); if (state.detail?.membershipStatus === "removed" && state.notice.startsWith("Member removed.")) succeeded = true; if (succeeded) published.push(state); }); t.after(unsubscribe);
  const pending = h.controller.confirmAction(); await flush();
  assert.equal(succeeded, true, "Process the successful mutation before releasing the pre-mutation response.");
  oldRead.resolve(page); await flush();
  const current: ManagedMemberPage = { ...page, items: [], summary: { ...page.summary, total: 0, active: 0 }, nextCursor: null };
  currentRead.resolve(current); assert.equal(await pending, true); await h.advance(60_000);
  assert.equal(h.controller.getSnapshot().page?.items.length, 0); assert.equal(h.controller.getSnapshot().page?.summary.total, 0);
  assert.equal(reads, 2); assert.equal(oldSignal?.aborted, true); assert.deepEqual(ids, [form.clientActionId, form.clientActionId]);
  assert(published.length > 0);
  for (const state of published) { assert(!state.page || state.page.items.length === 0, "No intermediate success snapshot may republish the pre-mutation active rows."); assert(!state.page || state.page.summary.total === 0); assert.equal(state.confirmation, null); assert.equal(state.page?.nextCursor ?? null, null); }
  assert.equal(h.controller.getSnapshot().detail?.membershipStatus, "removed"); assert.match(h.controller.getSnapshot().notice, /^Member removed\./);
  assert.equal(h.controller.getSnapshot().loading, false); assert.equal(h.tasks.size, 0);
});

const emptyPage: ManagedMemberPage = { ...page, items: [], summary: { ...page.summary, total: 0, active: 0 }, nextCursor: null };
const memberOutcomes: Record<ManagedMemberAction, ManagedMemberActionResult["outcome"]> = { remove: "removed", restrict: "restricted", ban: "banned", clear: "cleared", reinstate: "reinstated" };
async function memberRace(action: ManagedMemberAction = "remove") {
  const h = harness(false); await flush();
  const status = action === "clear" || action === "reinstate" ? "removed" : "active";
  const previous: ManagedMemberDetail = { ...detail, membershipStatus: status, effectiveRestrictionStatus: status === "removed" ? "removed" : null };
  const oldPage: ManagedMemberPage = { ...page, items: [previous], summary: { ...emptyPage.summary, total: 1, [status]: 1 } };
  h.api.list = async () => oldPage; h.controller.query({ roomId, status }); await flush();
  const actionCapability: ManagedMemberActionCapability = { ...capability, action, restoresMembership: action === "reinstate", remainingRestrictions: action === "clear" };
  h.api.review = async () => ({ ...review, detail: previous, actions: [actionCapability] }); await h.controller.detail(ref);
  h.controller.beginAction(actionCapability); h.controller.updateAction({ reasonCode: "other", notes: "Valid operation reason", confirmed: true });
  const ids: string[] = []; h.api.act = async (_ref, input) => { ids.push(input.clientActionId); throw new MessagingClientError(429, 5000); };
  await h.controller.confirmAction();
  const oldRead = deferred<ManagedMemberPage>(), currentRead = deferred<ManagedMemberPage>(), reads: { query: ManagedMemberQuery; signal: AbortSignal }[] = [];
  h.api.list = async (query, signal) => { reads.push({ query: { ...query }, signal }); return reads.length === 1 ? oldRead.promise : currentRead.promise; };
  await h.advance(5000); assert.equal(reads.length, 1);
  const nextStatus = action === "reinstate" ? "active" : action === "restrict" ? "restricted" : action === "ban" ? "banned" : "removed";
  const changed: ManagedMemberDetail = { ...previous, membershipStatus: nextStatus, effectiveRestrictionStatus: nextStatus === "active" ? null : nextStatus };
  const result: ManagedMemberActionResult = { detail: changed, review: { ...review, detail: changed, actions: [] }, idempotent: false,
    outcome: memberOutcomes[action], remainingRestrictions: action !== "reinstate" };
  const currentPage: ManagedMemberPage = nextStatus === status ? { ...oldPage, items: [changed], nextCursor: null } : emptyPage;
  h.api.act = async (_ref, input) => { ids.push(input.clientActionId); return result; };
  return { ...h, oldPage, currentPage, changed, result, ids, reads, oldRead, currentRead };
}

for (const action of ["restrict", "ban", "clear", "reinstate"] as const) test(`R26 ${action} retires recovery ownership before publishing its successful result`, async t => {
  const h = await memberRace(action); t.after(() => h.controller.stop());
  const snapshots: ReturnType<typeof h.controller.getSnapshot>[] = []; let succeeded = false;
  const unsubscribe = h.controller.subscribe(() => { const state = h.controller.getSnapshot(); if (state.detail === h.changed) succeeded = true; if (succeeded) snapshots.push(state); }); t.after(unsubscribe);
  const pending = h.controller.confirmAction(); await flush(); assert(succeeded); assert.equal(h.reads.length, 2); assert.equal(h.reads[0].signal.aborted, true);
  h.oldRead.resolve(h.oldPage); await flush(); assert.equal(h.controller.getSnapshot().loading, true, "An obsolete finally must not finish the current read.");
  h.currentRead.resolve(h.currentPage); assert.equal(await pending, true); await h.advance(60_000);
  for (const state of snapshots) { assert(state.page === null || state.page === h.currentPage); assert.equal(state.detail, h.changed); assert.equal(state.confirmation, null); assert.equal(state.review?.actions.length, 0); }
  assert.equal(h.controller.getSnapshot().page, h.currentPage); assert.equal(h.reads.length, 2); assert.equal(h.ids.length, 2); assert.equal(h.ids[0], h.ids[1]); assert.equal(h.tasks.size, 0);
  if (action === "clear") assert.match(h.controller.getSnapshot().notice, /Another active restriction/);
});

for (const outcome of ["late-success", "400", "401", "403", "404", "409", "429", "503", "network", "abort"] as const) test(`R26 obsolete recovery ${outcome} cannot replace or clear a completed post-mutation read`, async t => {
  const h = await memberRace(); t.after(() => h.controller.stop()); const pending = h.controller.confirmAction(); await flush();
  assert.equal(h.controller.getSnapshot().detail, h.changed); h.currentRead.resolve(h.currentPage); assert.equal(await pending, true); const current = h.controller.getSnapshot();
  if (outcome === "late-success") h.oldRead.resolve(h.oldPage);
  else h.oldRead.reject(outcome === "network" ? new TypeError("Controlled network failure") : outcome === "abort" ? new DOMException("Aborted", "AbortError") : new MessagingClientError(Number(outcome), 300_000));
  await flush(); await h.advance(60_000); assert.deepEqual(h.controller.getSnapshot(), current); assert.equal(h.reads.length, 2); assert.equal(h.tasks.size, 0); assert.equal(h.ids.length, 2);
});

for (const variant of ["temporary", "indefinite", "extend", "revoke"] as const) test(`R26 ${variant} posting success cannot be overwritten by pre-mutation mute information`, async t => {
  const h = harness(false); t.after(() => h.controller.stop()); await flush();
  const oldMute: PostingMuteStatus = { muted: variant === "extend" || variant === "revoke", expiresAt: variant === "extend" ? "2026-12-20T12:05:00Z" : null, serverNow: "2026-12-20T12:00:00Z" };
  const currentMute: PostingMuteStatus = { ...oldMute, muted: variant !== "revoke", expiresAt: variant === "temporary" || variant === "extend" ? "2026-12-20T12:15:00Z" : null };
  const action = variant === "revoke" ? "revoke" : variant === "extend" ? "extend" : "mute";
  const postingCapability: ManagedPostingMuteCapability = { action, token: "posting-operation", ...(action === "extend" ? { expiresAt: oldMute.expiresAt } : {}) };
  const previous: ManagedMemberDetail = { ...detail, postingMute: oldMute }, changed: ManagedMemberDetail = { ...detail, postingMute: currentMute };
  const oldPage: ManagedMemberPage = { ...page, room: { ...page.room, postingMutesEnabled: true }, items: [previous] }, currentPage: ManagedMemberPage = { ...oldPage, items: [changed], nextCursor: null };
  const postingReview: ManagedPostingMuteReview = { detail: previous, actions: [postingCapability], postingMute: oldMute, layers: [], higherAuthorityMute: false, reasonCodes: ["other"], durations: postingMuteDurations };
  h.api.list = async () => oldPage; h.controller.refresh(); await flush(); h.api.postingReview = async () => postingReview; await h.controller.detail(ref);
  h.controller.beginPostingAction(postingCapability); h.controller.updatePostingAction({ reasonCode: "other", notes: "Posting operation reason", confirmed: true, duration: variant === "indefinite" ? "indefinite" : "15_minutes" });
  const form = h.controller.getSnapshot().postingConfirmation; assert(form); const ids: string[] = [];
  h.api.postingAct = async (_ref, input) => { ids.push(input.clientActionId); throw new MessagingClientError(429, 5000); }; await h.controller.confirmPostingAction();
  const oldRead = deferred<ManagedMemberPage>(), currentRead = deferred<ManagedMemberPage>(); let reads = 0, oldSignal: AbortSignal | undefined;
  h.api.list = async (_query, signal) => { if (++reads === 1) { oldSignal = signal; return oldRead.promise; } return currentRead.promise; }; await h.advance(5000); assert.equal(reads, 1); assert.equal(ids.length, 1);
  const result: ManagedPostingMuteResult = { detail: changed, review: { ...postingReview, detail: changed, postingMute: currentMute, actions: [] }, idempotent: false, outcome: variant === "extend" ? "extended" : variant === "revoke" ? "revoked" : "muted" };
  h.api.postingAct = async (_ref, input) => { ids.push(input.clientActionId); return result; };
  const snapshots: ReturnType<typeof h.controller.getSnapshot>[] = []; let succeeded = false;
  const unsubscribe = h.controller.subscribe(() => { const state = h.controller.getSnapshot(); if (state.detail === changed) succeeded = true; if (succeeded) snapshots.push(state); }); t.after(unsubscribe);
  const pending = h.controller.confirmPostingAction(); await flush(); assert(succeeded); oldRead.resolve(oldPage); await flush(); currentRead.resolve(currentPage); assert.equal(await pending, true); await h.advance(60_000);
  for (const state of snapshots) { assert(state.page === null || state.page === currentPage); assert.deepEqual(state.detail?.postingMute, currentMute); assert.equal(state.postingConfirmation, null); assert.equal(state.postingReview?.actions.length, 0); }
  assert.equal(oldSignal?.aborted, true); assert.equal(h.controller.getSnapshot().page, currentPage); assert.equal(reads, 2); assert.deepEqual(ids, [form.clientActionId, form.clientActionId]); assert.equal(h.tasks.size, 0);
});

test("R26 an obsolete success cannot erase a post-mutation429 or bypass the remaining retry budget", async t => {
  const h = await memberRace(); t.after(() => h.controller.stop()); let newReads = 0;
  h.api.list = async query => { newReads++; h.queries.push({ ...query }); throw new MessagingClientError(429, 5000); };
  assert.equal(await h.controller.confirmAction(), true); const limited = h.controller.getSnapshot(); assert.equal(newReads, 1); assert.equal(limited.access, "temporary"); assert.equal(limited.recovery, "manual"); assert.equal(limited.page, null); assert.equal(limited.detail, h.changed);
  h.oldRead.resolve(h.oldPage); await flush(); assert.deepEqual(h.controller.getSnapshot(), limited);
  for (let n = 0; n < 10; n++) h.controller.refresh(); await h.advance(4999); assert.equal(newReads, 1); assert.equal(h.tasks.size, 0);
  h.api.list = async () => { newReads++; return h.currentPage; }; await h.advance(1); h.controller.refresh(); await flush();
  assert.equal(newReads, 2); assert.equal(h.controller.getSnapshot().page, h.currentPage); assert.equal(h.ids.length, 2); assert.equal(h.tasks.size, 0);
});

test("R26 success while the second automatic attempt runs stays bounded and offers manual authoritative recovery", async t => {
  const h = await memberRace(); t.after(() => h.controller.stop()); h.oldRead.reject(new MessagingClientError(429, 1000)); await flush(); await h.advance(1000);
  assert.equal(h.reads.length, 2); assert.equal(await h.controller.confirmAction(), true); assert.equal(h.reads.length, 2); assert.equal(h.reads[1].signal.aborted, true);
  assert.equal(h.controller.getSnapshot().page, null); assert.equal(h.controller.getSnapshot().loading, false); assert.equal(h.controller.getSnapshot().recovery, "manual");
  h.currentRead.resolve(h.oldPage); await h.advance(60_000); assert.equal(h.controller.getSnapshot().page, null); assert.equal(h.reads.length, 2); assert.equal(h.tasks.size, 0);
  h.api.list = async () => h.currentPage; h.controller.refresh(); await flush(); assert.equal(h.controller.getSnapshot().page, h.currentPage); assert.equal(h.ids.length, 2);
});

for (const boundary of ["stop", "deny", "suspend", "query", "invalidate"] as const) test(`R26 ${boundary} fences both old and post-mutation reads without losing applicable recovery`, async t => {
  const h = await memberRace(); t.after(() => h.controller.stop()); const pending = h.controller.confirmAction(); await flush(); assert.equal(h.reads.length, 2);
  const latest: ManagedMemberPage = { ...emptyPage, room: { ...emptyPage.room, name: "Latest authorised room" } }; h.api.list = async query => { h.queries.push({ ...query }); return latest; };
  if (boundary === "query") h.controller.query({ roomId, status: "banned", search: "Latest" }); else h.controller[boundary]();
  h.oldRead.resolve(h.oldPage); h.currentRead.resolve(h.oldPage); await pending; await flush();
  assert.equal(h.controller.getSnapshot().page, null); assert.equal(h.controller.getSnapshot().detail, null); assert.equal(h.controller.getSnapshot().confirmation, null);
  if (boundary === "suspend") { h.controller.resume(); await flush(); }
  if (boundary === "query" || boundary === "invalidate" || boundary === "suspend") {
    assert.equal(h.controller.getSnapshot().recovery, "manual", "Lifecycle events must preserve the exhausted automatic budget.");
    h.controller.refresh(); await flush(); assert.equal(h.controller.getSnapshot().page, latest);
    if (boundary === "query") assert.deepEqual(h.queries.at(-1), { roomId, status: "banned", search: "Latest" });
  }
  await h.advance(60_000); assert.equal(h.tasks.size, 0); assert.equal(h.ids.length, 2);
});

for (const conflict of ["membership", "capacity", "posting"] as const) test(`R26 ${conflict} conflict retires old recovery before obtaining fresh authority`, async t => {
  const h = await memberRace(); t.after(() => h.controller.stop());
  if (conflict === "posting") {
    // Keep the held list request, but obtain a legitimate explicit posting form first.
    const postingCapability = { action: "revoke" as const, token: "conflicting-posting-operation" };
    const postingReview: ManagedPostingMuteReview = { detail, postingMute: { muted: true, expiresAt: null, serverNow: "2026-12-20T12:00:00Z" }, actions: [postingCapability], layers: [], higherAuthorityMute: false, reasonCodes: ["other"], durations: postingMuteDurations };
    h.currentRead.resolve({ ...page, room: { ...page.room, postingMutesEnabled: true } }); h.oldRead.resolve({ ...page, room: { ...page.room, postingMutesEnabled: true } }); await flush();
    h.api.postingReview = async () => postingReview; await h.controller.detail(ref); h.controller.beginPostingAction(postingCapability); h.controller.updatePostingAction({ reasonCode: "other", notes: "Review changed layer", confirmed: true });
    h.api.postingAct = async () => { throw new MessagingClientError(429, 1000); }; await h.controller.confirmPostingAction();
    const obsolete = deferred<ManagedMemberPage>(), current = deferred<ManagedMemberPage>(); let reads = 0;
    h.api.list = async () => ++reads === 1 ? obsolete.promise : current.promise; await h.advance(1000);
    h.api.postingAct = async () => { throw new MessagingClientError(409); }; const pending = h.controller.confirmPostingAction(); await flush(); assert.equal(reads, 2);
    obsolete.resolve(page); await flush(); assert.equal(h.controller.getSnapshot().page, null); assert.equal(h.controller.getSnapshot().postingReview, null); current.resolve(emptyPage); assert.equal(await pending, false); assert.equal(h.controller.getSnapshot().page, emptyPage); assert.match(h.controller.getSnapshot().notice, /action was not repeated/);
  } else {
    h.api.act = async () => { throw conflict === "capacity" ? new MemberManagementClientError(409, "CAPACITY_EXCEEDED") : new MessagingClientError(409); };
    const pending = h.controller.confirmAction(); await flush(); assert.equal(h.reads.length, 2); assert.equal(h.controller.getSnapshot().review, null); assert.equal(h.controller.getSnapshot().confirmation, null);
    h.oldRead.resolve(h.oldPage); await flush(); assert.equal(h.controller.getSnapshot().page, null); h.currentRead.resolve(h.currentPage); assert.equal(await pending, false); assert.equal(h.controller.getSnapshot().page, h.currentPage);
    assert.match(h.controller.getSnapshot().notice, conflict === "capacity" ? /no available membership capacity/ : /action was not repeated/);
  }
  await h.advance(60_000); assert.equal(h.tasks.size, 0);
});
