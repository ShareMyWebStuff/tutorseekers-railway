import assert from "node:assert/strict";
import { test } from "node:test";
import { createModerationController, type ModerationClientClock } from "../src/lib/chat-rooms/client/moderation-controller";
import { createModerationApi, isModerationDetail, isModerationQueue, StaleModerationCursorClientError, type ModerationApi } from "../src/lib/chat-rooms/client/moderation-api";
import { MessagingClientError } from "../src/lib/messaging/client/errors";
import type { RoomModerationCaseDetail, RoomModerationEvidence, RoomModerationQueue } from "../shared/chat-room-moderation";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging";

const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
const now = "2026-12-19T12:00:00.000Z";
const detail = (revision = "1"): RoomModerationCaseDetail => ({
  case: { id: id(1), roomId: id(2), roomName: "Study room", messageId: id(3), category: "harassment", priority: "normal", status: "open", protected: false, reportCount: "1", assigneeIdentityId: null, assigneeName: null, revision, createdAt: now, updatedAt: now, resolvedAt: null },
  removed: false, moderationRevision: "0", actions: [], capabilities: { inspect: true, reporterDetails: true, actions: ["remove", "escalate", "assign"] },
});
const evidence = (revision = "1"): RoomModerationEvidence => ({ caseId: id(1), revision, message: { id: id(3), body: "Immutable target evidence", authorLabel: "Member", createdAt: now, removed: false }, actions: [], nextCursor: null });
const queue = (): RoomModerationQueue => ({ items: [detail().case], nextCursor: null, total: "1", outstanding: "1" });
const safeQueue = (count = "1"): RoomModerationQueue => ({ ...queue(), safeguarding: { outstanding: count, unassigned: count, urgent: "0", underReview: "0", oldestCreatedAt: now, asOf: now } });
const deferred = <T>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
function fakeClock() {
  let now = 0, key = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: ModerationClientClock = { now: () => now, setTimeout(callback, delay) { const next = ++key; timers.set(next, { at: now + delay, callback }); return next; }, clearTimeout(value) { timers.delete(value as number); } };
  return { clock, timers, advance(ms = 100) { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.callback(); } } };
}
function fixture(caseId: string | null = id(1)) {
  const time = fakeClock();
  const calls = { queue: 0, detail: 0, inspect: 0, reporters: 0, action: 0 };
  const api: { -readonly [K in keyof ModerationApi]: ModerationApi[K] } = {
    report: async () => ({ id: id(7), createdAt: now, idempotent: false }),
    queue: async () => { calls.queue++; return queue(); }, detail: async () => { calls.detail++; return detail(); },
    inspect: async () => { calls.inspect++; return evidence(); }, reporters: async () => { calls.reporters++; return { caseId: id(1), revision: "1", reports: [], nextCursor: null }; },
    candidates: async () => [], action: async () => { calls.action++; return { detail: detail("2"), withdrawn: false }; },
  };
  const controller = createModerationController({ api, caseId: caseId ?? undefined, clock: time.clock });
  return { api, calls, controller, ...time, async start() { controller.start(); time.advance(); await flush(); } };
}

test("safe metadata never triggers automatic evidence or reporter inspection", async () => {
  const f = fixture(); await f.start();
  assert.equal(f.controller.getSnapshot().access, "ready"); assert.equal(f.calls.detail, 1);
  assert.equal(f.calls.inspect, 0); assert.equal(f.calls.reporters, 0);
  assert.equal(f.controller.getSnapshot().evidence, null);
  await f.controller.inspect("Investigating reported target"); assert.equal(f.controller.getSnapshot().evidence?.message.body, "Immutable target evidence");
  await f.controller.reporters("Platform safeguarding review"); assert(f.controller.getSnapshot().reporters);
  f.controller.stop(); assert.deepEqual(f.controller.diagnostics(), { timer: 0, pending: 0, metadata: 0, operation: 0, listeners: 0, active: false, suspended: true });
});

test("ordinary queue hints before every continuation make progress with one bounded follow-up", async () => {
  const f = fixture(null), held = deferred<RoomModerationQueue>(); let firstSignal: AbortSignal | undefined;
  f.api.queue = async (_query, signal) => { f.calls.queue++; firstSignal = signal; return f.calls.queue === 1 ? held.promise : queue(); };
  await f.start(); assert.equal(f.calls.queue, 1);
  for (let n = 0; n < 3000; n++) { f.controller.invalidate(false); f.advance(3); }
  assert.equal(firstSignal?.aborted, false); assert.equal(f.calls.queue, 1);
  assert.equal(f.controller.diagnostics().pending, 1);
  held.resolve(queue()); await flush(); assert.equal(f.controller.getSnapshot().access, "ready");
  for (let n = 0; n < 20; n++) { f.controller.invalidate(false); f.advance(100); await flush(); }
  assert.equal(f.calls.queue, 21); assert.equal(f.controller.getSnapshot().queue?.outstanding, "1");
  assert(f.timers.size <= 1); f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("ordinary case churn preserves explicitly authorised immutable evidence", async () => {
  const f = fixture(); await f.start(); await f.controller.inspect("Target review");
  const held = deferred<RoomModerationCaseDetail>(); f.api.detail = async () => held.promise;
  f.controller.invalidate(false); f.advance(); await flush();
  for (let n = 0; n < 100; n++) f.controller.invalidate(false);
  assert.equal(f.controller.getSnapshot().evidence?.message.body, "Immutable target evidence");
  held.resolve(detail("2")); await flush();
  assert.equal(f.controller.getSnapshot().detail?.case.revision, "2");
  assert.equal(f.controller.getSnapshot().evidence?.message.body, "Immutable target evidence"); f.controller.stop();
});

for (const cause of ["security reset", "disconnect", "logout", "shutdown"] as const) test(`${cause} immediately clears all protected state and fences ignored-abort responses`, async () => {
  const f = fixture(); await f.start(); await f.controller.inspect("Target review"); await f.controller.reporters("Platform review");
  const held = deferred<RoomModerationCaseDetail>(); let signal: AbortSignal | undefined;
  f.api.detail = async (_id, value) => { signal = value; return held.promise; };
  f.controller.invalidate(false); f.advance(); await flush();
  if (cause === "security reset") f.controller.invalidate(true);
  else if (cause === "disconnect") f.controller.suspend();
  else if (cause === "logout") f.controller.deny(); else f.controller.stop();
  const state = f.controller.getSnapshot();
  assert.equal(state.detail, null); assert.equal(state.queue, null); assert.equal(state.evidence, null); assert.equal(state.reporters, null); assert.deepEqual(state.candidates, []);
  assert.equal(signal?.aborted, true); held.resolve(detail()); await flush(); assert.equal(f.controller.getSnapshot().detail, null);
  f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("a late explicit evidence response cannot repopulate state after authority loss", async () => {
  const f = fixture(); await f.start(); const held = deferred<RoomModerationEvidence>(); f.api.inspect = async () => held.promise;
  const pending = f.controller.inspect("Target review"); f.controller.invalidate(true); held.resolve(evidence()); await pending;
  assert.equal(f.controller.getSnapshot().evidence, null); f.controller.stop();
});

test("evidence target association and separate reporter capability are enforced", async () => {
  const f = fixture(); f.api.detail = async () => ({ ...detail(), capabilities: { inspect: true, reporterDetails: false, actions: [] } }); await f.start();
  f.api.inspect = async () => ({ ...evidence(), message: { ...evidence().message, id: id(99) } });
  await f.controller.inspect("Target review"); assert.equal(f.controller.getSnapshot().evidence, null);
  await f.controller.reporters("Not authorised"); assert.equal(f.calls.reporters, 0); f.controller.stop();
});

test("rate recovery honours Retry-After without automatically resubmitting a decision", async () => {
  const f = fixture(); await f.start(); f.api.action = async () => { f.calls.action++; throw new MessagingClientError(429, 5000); };
  const decision = { action: "remove" as const, revision: "1", clientActionId: id(8), reason: "Review finding" };
  assert.equal(await f.controller.action(decision), false);
  for (let n = 0; n < 10; n++) assert.equal(await f.controller.action(decision), false);
  assert.equal(f.calls.action, 1); f.advance(5000); await flush(); assert.equal(f.calls.action, 1);
  f.api.action = async () => { f.calls.action++; return { detail: detail("2"), withdrawn: false }; };
  assert.equal(await f.controller.action(decision), true); assert.equal(f.calls.action, 2); f.controller.stop();
});

test("conflicting decisions clear sensitive inspection and require fresh metadata before retry", async () => {
  const f = fixture(); await f.start(); await f.controller.inspect("Target review");
  f.api.action = async () => { throw new MessagingClientError(409); };
  assert.equal(await f.controller.action({ action: "remove", revision: "1", clientActionId: id(8), reason: "Decision" }), false);
  assert.equal(f.controller.getSnapshot().evidence, null); assert.equal(f.controller.diagnostics().pending, 1);
  f.api.detail = async () => detail("2"); f.advance(); await flush(); assert.equal(f.controller.getSnapshot().detail?.case.revision, "2"); f.controller.stop();
});

test("successful escalation clears the withdrawn case without treating the commit as failure", async () => {
  const f = fixture(); await f.start(); await f.controller.inspect("Target review");
  f.api.action = async () => ({ detail: null, withdrawn: true });
  assert.equal(await f.controller.action({ action: "escalate", revision: "1", clientActionId: id(8), reason: "Platform investigation required" }), true);
  assert.equal(f.controller.getSnapshot().detail, null); assert.equal(f.controller.getSnapshot().evidence, null); assert.equal(f.controller.getSnapshot().access, "denied"); f.controller.stop();
});

test("audited older activity pages retain a bounded deduplicated window and stop on revision conflict", async () => {
  const f = fixture(); await f.start(); let page = 0;
  f.api.inspect = async (_caseId, input) => {
    assert.equal(input.reason, "Investigating the reported target");
    const actions = Array.from({ length: 30 }, (_, index) => ({ id: id(page * 29 + index + 100), kind: "note", actorName: "Investigator", authority: "platform_admin" as const, reason: "Protected review note", createdAt: now }));
    page++; return { ...evidence(), actions, nextCursor: `opaque-page-${page}` };
  };
  await f.controller.inspect("Investigating the reported target");
  for (let index = 0; index < 10; index++) { await f.controller.inspect("Investigating the reported target", f.controller.getSnapshot().evidence!.nextCursor!); const actions = f.controller.getSnapshot().evidence!.actions; assert(actions.length <= 90); assert.equal(new Set(actions.map(action => action.id)).size, actions.length); }
  assert.equal(page, 11); f.api.inspect = async () => { throw new MessagingClientError(409); };
  await f.controller.inspect("Investigating the reported target", "old-cursor"); assert.equal(f.controller.getSnapshot().evidence, null); f.controller.stop();
});

test("client contracts reject sensitive metadata, malformed counters, duplicates and missing evidence actions", async () => {
  assert(isModerationDetail(detail())); assert(isModerationQueue(queue()));
  assert(!isModerationDetail({ ...detail(), actions: [{ id: id(9), kind: "note", actorName: "Owner", authority: "room_owner", reason: "Must require explicit inspection", createdAt: now }] }));
  assert(!isModerationQueue({ ...queue(), items: [detail().case, detail().case] }));
  assert(!isModerationQueue({ ...queue(), total: "9223372036854775808" }));
  assert(!isModerationDetail({ ...detail(), reporterIdentityId: id(10) }));
  const api = createModerationApi({ userId: "owner", sessionId: "session" }, async () => Response.json({ ok: true, evidence: { caseId: id(1), revision: "1", message: evidence().message } }));
  await assert.rejects(api.inspect(id(1), { revision: "1", reason: "Review" }, new AbortController().signal), (error: unknown) => error instanceof MessagingClientError && error.status === 503);
});

test("protected fetches pair expected identity, no-store and original room context with a generic acknowledgement", async () => {
  const requests: RequestInit[] = [];
  const api = createModerationApi({ userId: "owner", sessionId: "session" }, async (_url, init) => { requests.push(init!); return Response.json({ ok: true, report: { id: id(7), createdAt: now, idempotent: true } }); });
  const result = await api.report(id(2), id(3), "original-room-context", { category: "other", information: "Plain <script>information</script>", clientReportId: id(8) }, new AbortController().signal);
  assert.equal(result.idempotent, true); assert.deepEqual(Object.keys(result).sort(), ["createdAt", "id", "idempotent"]);
  const request = requests[0]; assert.equal(request.cache, "no-store"); assert.equal(request.credentials, "same-origin");
  const headers = new Headers(request.headers); assert.equal(headers.get(messagingExpectedUserHeader), "owner"); assert.equal(headers.get(messagingExpectedSessionHeader), "session"); assert.equal(headers.get("X-Chat-Context"), "original-room-context");
  const body = JSON.parse(String(request.body)); assert.deepEqual(Object.keys(body).sort(), ["category", "clientReportId", "information"]);
});

test("aborting a transport which ignores cancellation still rejects and cannot surface a late body", async () => {
  const held = deferred<Response>(), abort = new AbortController();
  const api = createModerationApi({ userId: "owner", sessionId: "session" }, () => held.promise);
  const result = api.detail(id(1), abort.signal); abort.abort();
  await assert.rejects(result, (error: unknown) => error instanceof Error && error.name === "AbortError");
  held.resolve(Response.json({ ok: true, detail: detail() })); await flush();
});


test("safeguarding filter ownership fences late rows and summary counts even with ignored cancellation", async () => {
  const f = fixture(null), held = deferred<RoomModerationQueue>(); let first = true;
  f.api.queue = async () => { if (first) { first = false; return held.promise; } return safeQueue("12"); };
  f.controller.query({ view: "safeguarding", priority: "high" }); await f.start();
  f.controller.query({ view: "safeguarding", priority: "urgent" }); f.advance(); await flush();
  assert.equal(f.controller.getSnapshot().queue?.safeguarding?.outstanding, "12");
  held.resolve(safeQueue("999")); await flush(); assert.equal(f.controller.getSnapshot().queue?.safeguarding?.outstanding, "12");
  assert.equal(f.controller.getQuery().priority, "urgent");
  f.controller.deny(); assert.equal(f.controller.getSnapshot().queue, null); f.controller.stop(); assert.equal(f.timers.size, 0);
});
test("stale safeguarding cursors recover once to the first applied page without replaying mutations", async () => {
  const f = fixture(null); let calls = 0;
  f.api.queue = async query => { calls++; if (query.cursor) throw new StaleModerationCursorClientError(); return safeQueue(); };
  f.controller.query({ view: "safeguarding", cursor: "stale" }); await f.start(); f.advance(); await flush();
  assert.equal(calls, 2); assert.equal(f.controller.getQuery().cursor, undefined); assert.equal(f.controller.getSnapshot().access, "ready");
  assert.equal(f.calls.action, 0); f.controller.suspend(); assert.equal(f.controller.getSnapshot().queue, null); f.controller.stop();
});
test("safeguarding client projections reject malformed or hidden summary metadata", () => {
  assert(isModerationQueue(safeQueue()));
  for (const patch of [{ outstanding: "-1" }, { asOf: "invalid" }, { information: "private" }, { oldestCreatedAt: 42 }]) assert.equal(isModerationQueue({ ...safeQueue(), safeguarding: { ...safeQueue().safeguarding, ...patch } }), false);
});

test("ordinary HTTP 400 failures do not imply a stale cursor or automatically retry", async () => {
  const f = fixture(null); let calls = 0;
  f.api.queue = async () => { calls++; throw new MessagingClientError(400); };
  f.controller.query({ view: "safeguarding", cursor: "invalid" }); await f.start(); f.advance(); await flush();
  assert.equal(calls, 1); assert.equal(f.controller.getQuery().cursor, "invalid");
  assert.equal(f.controller.getSnapshot().access, "temporary"); assert.equal(f.calls.action, 0); f.controller.stop();
});

test("queue client recognises only the explicit safe first-page recovery signal", async () => {
  for (const retryFirstPage of [true, false, "true", undefined]) {
    const api = createModerationApi({ userId: "admin", sessionId: "session" }, async () => Response.json({ ok: false, error: { code: "INVALID_INPUT", retryFirstPage } }, { status: 400 }));
    await assert.rejects(api.queue({ cursor: "value" }, new AbortController().signal), error => error instanceof MessagingClientError && (error instanceof StaleModerationCursorClientError) === (retryFirstPage === true));
  }
});

for (const interaction of ["refresh", "query"] as const) test(`CHAT-R31 completed recovery notice clears on ${interaction}`, async () => {
  const f = fixture(null), held = deferred<RoomModerationQueue>();
  f.api.queue = async query => { if (query.cursor) throw new StaleModerationCursorClientError(); return held.promise; };
  f.controller.query({ view: "safeguarding", cursor: "stale" }); await f.start();
  assert.match(f.controller.getSnapshot().notice, /Returning to the first/);
  f.advance(); await flush(); held.resolve(safeQueue()); await flush();
  assert.equal(f.controller.getSnapshot().notice, "The investigation list has changed. You have been returned to the first matching page.");
  if (interaction === "refresh") f.controller.refresh(); else f.controller.query({ view: "safeguarding", priority: "urgent" });
  assert.equal(f.controller.getSnapshot().notice, ""); f.advance(); await flush();
  f.controller.invalidate(); f.advance(); await flush(); assert.equal(f.controller.getSnapshot().notice, ""); f.controller.stop();
});

test("CHAT-R31 preserves unrelated moderation success notices and clears notices on owner concealment", async () => {
  const f = fixture(); await f.start(); await f.controller.inspect("Fictional authorised inspection");
  assert.equal(f.controller.getSnapshot().notice, "Protected inspection recorded.");
  f.controller.refresh(); f.advance(); await flush(); assert.equal(f.controller.getSnapshot().notice, "Protected inspection recorded.");
  f.controller.deny(); assert.equal(f.controller.getSnapshot().notice, ""); f.controller.stop();
});

test("reminder reconciliation conceals obsolete empty rows and coalesces running work into one follow-up", async () => {
  const f = fixture(null), old = deferred<RoomModerationQueue>(); let calls = 0;
  const query = { view: "safeguarding", reminder: "attention", assignment: "mine", priority: "high", category: "grooming", sort: "oldest", roomId: id(2) } as const;
  f.api.queue = async () => { calls++; return calls === 1 ? old.promise : safeQueue(); };
  f.controller.query(query); await f.start(); f.controller.reconcileReminders(); f.controller.invalidate(); f.controller.reconcileReminders();
  assert.equal(f.controller.getSnapshot().access, "checking"); assert.equal(f.controller.getSnapshot().queue, null); assert.equal(calls, 1);
  old.resolve({ ...safeQueue(), items: [], total: "0" }); await flush();
  assert.equal(f.controller.getSnapshot().queue, null, "A pre-deadline empty read must not be presented as current");
  f.advance(); await flush(); assert.equal(calls, 2); assert.equal(f.controller.getSnapshot().queue?.items.length, 1);
  assert.deepEqual(f.controller.getQuery(), query); assert.equal(f.calls.action, 0); f.controller.stop(); assert.equal(f.timers.size, 0);
});

test("reminder reconciliation respects queue cooldown and retains scoped filters through typed stale-cursor recovery", async () => {
  const f = fixture(null); let calls = 0;
  const query = { view: "safeguarding", reminder: "high_unassigned", roomId: id(2), assignment: "unassigned", priority: "high", category: "grooming", status: "under_review", sort: "priority", cursor: "verified-stale" } as const;
  f.api.queue = async input => { calls++; if (calls === 1) throw new MessagingClientError(429, 5000); if (input.cursor) throw new StaleModerationCursorClientError(); return safeQueue(); };
  f.controller.query(query); await f.start(); f.controller.reconcileReminders();
  f.advance(4999); await flush(); assert.equal(calls, 1); f.advance(1); await flush(); assert.equal(calls, 2);
  f.advance(); await flush(); assert.equal(calls, 3); assert.deepEqual(f.controller.getQuery(), { ...query, cursor: undefined });
  assert.equal(f.controller.getSnapshot().access, "ready"); assert.equal(f.calls.action, 0); f.controller.stop();
});

test("reminder reconciliation cannot act on an unfiltered, replaced or concealed queue", async () => {
  const f = fixture(null); await f.start(); const initial = f.calls.queue;
  f.controller.reconcileReminders(); f.advance(); await flush(); assert.equal(f.calls.queue, initial);
  const held = deferred<RoomModerationQueue>(); f.api.queue = async () => held.promise;
  f.controller.query({ view: "safeguarding", reminder: "attention" }); f.advance(); await flush(); f.controller.reconcileReminders();
  f.api.queue = async () => safeQueue("2"); f.controller.query({ view: "safeguarding", priority: "urgent" }); f.advance(); await flush();
  held.resolve(safeQueue("999")); await flush(); assert.equal(f.controller.getSnapshot().queue?.safeguarding?.outstanding, "2");
  const timers = f.timers.size; f.controller.reconcileReminders(); assert.equal(f.timers.size, timers);
  f.controller.deny(); f.controller.reconcileReminders(); f.advance(); await flush(); assert.equal(f.controller.getSnapshot().queue, null); f.controller.stop();
});
