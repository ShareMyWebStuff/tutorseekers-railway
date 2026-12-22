import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { roomReportCategories, isProtectedRoomReportCategory } from "../shared/chat-room-moderation.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../shared/messaging.js";
import { createRoomModerationApi, type RoomModerationApiService } from "../src/lib/chat-rooms/moderation-api.js";
import { ModerationRateLimitError } from "../src/lib/chat-rooms/moderation-repository.js";
import { roomCaseActions } from "../src/lib/chat-rooms/moderation-policy.js";
import { validateModerationAction, validateModerationInspection, validateModerationQueue, validateRoomReport } from "../src/lib/chat-rooms/moderation-validation.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";
import { StaleModerationCursorError } from "../src/lib/chat-rooms/moderation-pagination.js";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";

const origin = "http://localhost:3299", roomId = randomUUID(), messageId = randomUUID(), caseId = randomUUID(), context = "v1.authoritative-report-context";
const date = "2026-12-19T12:00:00.123456Z";
const row = { id: caseId, roomId, roomName: "Fictional room", messageId, category: "harassment" as const, priority: "normal" as const,
  status: "open" as const, protected: false, reportCount: "2", assigneeIdentityId: null, assigneeName: null, revision: "1", createdAt: date, updatedAt: date, resolvedAt: null };
async function fixture(safeguarding = false) {
  const actor = await createMessagingActorResolver(async () => ({ user: { id: "moderation-viewer" }, session: { id: "moderation-session" } }))(new Headers());
  const calls: { name: string; input?: unknown }[] = [], hidden = { reporterIdentityId: "SECRETreporter", information: "SECRETreporterExplanation", body: "SECREToriginal" };
  let failure: unknown, allowed = true, withdraw = false;
  const record = (name: string, input?: unknown) => { calls.push({ name, input }); if (failure) throw failure; };
  const detail = { case: { ...row, ...hidden }, removed: false, moderationRevision: "0", capabilities: { inspect: true, reporterDetails: true, actions: ["remove" as const] },
    actions: [{ id: randomUUID(), kind: "report_submitted", actorName: "SECRETreporterName", authority: "room_owner" as const, reason: "SECRETnote", createdAt: date }], ...hidden };
  const repository = {
    async attachmentEvidence(){throw Error("Unexpected evidence download");},
    async safeguardingSummary() { record("safeguardingSummary"); return { outstanding: "1", urgent: "0", unassigned: "1", urgentUnassigned: "0", highUnassigned: "0", longRunning: "0", attention: "0", reminderStatus: "disabled", nextReminderAt: null, asOf: date, change: "a".repeat(32) }; },
    async rateLimit(_actor: unknown, write: unknown) { record("rate", write); return { allowed, retryAfter: 9 }; },
    async report(_actor: unknown, input: unknown) { record("report", input); return { id: randomUUID(), createdAt: date, idempotent: false, ...hidden }; },
    async queue(_actor: unknown, input: unknown) { record("queue", input); return { items: [{ ...row, ...hidden }], total: "1", outstanding: "1", nextCursor: null, ...(safeguarding ? { safeguarding: { outstanding: "15", unassigned: "7", urgent: "3", underReview: "5", oldestCreatedAt: date, asOf: date, ...hidden } } : {}), ...hidden }; },
    async getCase(_actor: unknown, input: unknown) { record("getCase", input); return detail; },
    async inspect(_actor: unknown, input: unknown) { record("inspect", input); return { caseId, revision: "1", message: { ...hidden, id: messageId, body: "Authorised original evidence", createdAt: date, authorLabel: "Permitted author", removed: false }, actions: detail.actions, nextCursor: null }; },
    async reporterDetails(_actor: unknown, input: unknown) { record("reporterDetails", input); return { caseId, revision: "1", reports: [{ id: randomUUID(), category: "harassment", information: "Permitted protected explanation", reporterIdentityId: "permitted-identity", reporterLabel: "Permitted reporter", createdAt: date }], nextCursor: null }; },
    async candidates(_actor: unknown, input: unknown) { record("candidates", input); return [{ identityId: randomUUID(), name: "Permitted investigator", authority: "room_owner", ...hidden }]; },
    async setEvidencePin(){return {maximum:null};},
    async act(_actor: unknown, input: unknown) { record("act", input); return { detail: withdraw ? null : detail, withdrawn: withdraw }; },
  } as RoomModerationApiService["repository"];
  const api = createRoomModerationApi({ trustedOrigins: () => [origin], async getService() { calls.push({ name: "authenticate" }); return { actor, repository }; } });
  const get = (query = "", headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/moderation/cases${query}`, { headers });
  const post = (body: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/chat-rooms/moderation/cases`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Context": context, ...headers }, body: JSON.stringify(body) });
  return { api, calls, get, post, fail(value: unknown) { failure = value; }, limit() { allowed = false; }, withdraw() { withdraw = true; } };
}
const noSensitive = (value: unknown) => assert(!JSON.stringify(value).includes("SECRET"));

test("stale anchors preserve public INVALID_INPUT while supplying a non-sensitive bounded recovery signal", async () => {
  for (const stale of [true, false]) {
    const f = await fixture(); f.fail(stale ? new StaleModerationCursorError() : new ChatRoomError("INVALID_INPUT"));
    const response = await f.api.queue(f.get()); assert.equal(response.status, 400);
    const value = await response.json(); assert.equal(value.error.code, "INVALID_INPUT");
    assert.equal(value.error.retryFirstPage, stale ? true : undefined); noSensitive(value);
    assert.deepEqual(Object.keys(value.error).sort(), stale ? ["code", "message", "retryFirstPage"] : ["code", "message"]);
  }
});

test("safeguarding summary uses private minimal responses, owner fences and the existing rate budget", async () => {
  const f = await fixture();
  const response = await f.api.safeguardingSummary(f.get()); assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control") ?? "", /no-store/); const result = await response.json();
  assert.equal(result.summary.outstanding, "1"); assert.equal(Object.keys(result.summary).length, 11); noSensitive(result);
  const owner = await f.api.safeguardingSummary(f.get("", { [messagingExpectedUserHeader]: "other", [messagingExpectedSessionHeader]: "other" })); assert.equal(owner.status, 401); assert(!("summary" in await owner.json()));
  const duplicate = await f.api.safeguardingSummary(f.get(`?roomId=${roomId}&roomId=${roomId}`)); assert.equal(duplicate.status, 400);
  f.limit(); const limited = await f.api.safeguardingSummary(f.get()); assert.equal(limited.status, 429); assert(limited.headers.get("Retry-After")); assert(!("summary" in await limited.json()));
});

test("report categories and meaningful plain-text validation preserve every explicit intake choice", () => {
  assert.equal(roomReportCategories.length, 12);
  for (const category of roomReportCategories) assert.equal(validateRoomReport({ category, information: "A meaningful report", clientReportId: messageId }).category, category);
  for (const category of roomReportCategories) assert.equal(isProtectedRoomReportCategory(category), ["sexual_inappropriate", "child_safeguarding", "grooming"].includes(category));
  for (const value of [{ category: "invalid", information: "x", clientReportId: messageId }, { category: "other", information: " ", clientReportId: messageId }, { category: "spam", information: "x".repeat(2001), clientReportId: messageId }, { category: "spam", information: "x", clientReportId: "bad" }, { category: "spam", information: "x", clientReportId: messageId, reporterIdentityId: "forged" }]) assert.throws(() => validateRoomReport(value), ChatRoomError);
  assert.equal(validateRoomReport({ category: "spam", information: "<b>plain text only</b>", clientReportId: messageId }).information, "<b>plain text only</b>");
});
test("case actions use action-specific allowlists, required reasons and exact concurrency identifiers", () => {
  const base = { revision: "1", clientActionId: messageId };
  for (const action of ["remove", "restore", "escalate", "reopen", "resolve_no_action"]) assert.throws(() => validateModerationAction({ ...base, action }), ChatRoomError);
  for (const value of [{ ...base, action: "start_review", reason: "Unexpected field" }, { ...base, action: "note", text: " " }, { ...base, action: "assign", assigneeIdentityId: "bad" }, { ...base, action: "close_duplicate", reason: "x" }, { ...base, action: "remove", reason: "x", authority: "platform_admin" }]) assert.throws(() => validateModerationAction(value), ChatRoomError);
  assert.equal(validateModerationAction({ ...base, action: "remove", reason: "Verified reason" }).reason, "Verified reason");
  assert.throws(() => validateModerationInspection({ revision: "1", reason: " ", body: "forged" }), ChatRoomError);
  assert.throws(() => validateModerationQueue({ userId: "other" }), ChatRoomError);
});
test("current capability matrix preserves historical decisions after restoration", () => {
  const state = { authority: "room_owner" as const, status: "open" as const, protected: false, removed: false, removalAuthority: "platform_admin" as const, protectedRemoval: false, decisionAuthority: "platform_admin" as const };
  for (const action of ["remove", "restore", "resolve_no_action", "close_duplicate", "reopen"]) assert(!roomCaseActions(state).includes(action as "remove"));
  assert(roomCaseActions({ ...state, authority: "platform_admin" }).includes("remove"));
});
test("public report acknowledgement never exposes case, reporter, category, counts or original evidence", async () => {
  const f = await fixture(), input = { category: "spam", information: "Fictional explanation", clientReportId: messageId };
  const response = await f.api.report(f.post(input), roomId, messageId); assert.equal(response.status, 200); const body = await response.json(); noSensitive(body);
  assert.deepEqual(Object.keys(body.report).sort(), ["createdAt", "id", "idempotent"]);
  assert.deepEqual(f.calls.at(-1), { name: "report", input: { roomId, messageId, context, report: input } });
  const forged = await f.api.report(f.post({ ...input, type: "chat.moderation.investigator_withdrawn", userId: "another-account" }), roomId, messageId);
  assert.equal(forged.status, 400, "Public callers cannot choose a targeted withdrawal recipient.");
});
test("queue and GET details are exact metadata projections with no protected notes or reporter-role inference", async () => {
  const f = await fixture();
  for (const response of [await f.api.queue(f.get()), await f.api.getCase(f.get(), caseId), await f.api.candidates(f.get(), caseId)]) {
    assert.equal(response.status, 200); assert.equal(response.headers.get("Cache-Control"), "private, no-store"); assert.equal(response.headers.get("Vary"), "Cookie"); noSensitive(await response.json());
  }
  const body = await (await f.api.getCase(f.get(`?roomId=${roomId}`), caseId)).json();
  assert.equal(body.detail.actions[0].reason, null); assert.equal(body.detail.actions[0].actorName, null); assert.equal(body.detail.actions[0].authority, "room_member");
});
test("protected evidence and reporter details are explicit separate reasoned POST operations", async () => {
  const f = await fixture(), input = { revision: "1", reason: "An explicit specific investigation" };
  assert.equal((await f.api.inspect(f.post(input), caseId)).status, 200);
  assert.deepEqual(f.calls.at(-1), { name: "inspect", input: { caseId, ...input } });
  assert.equal((await f.api.reporterDetails(f.post(input), caseId)).status, 200);
  assert.deepEqual(f.calls.at(-1), { name: "reporterDetails", input: { caseId, ...input } });
  assert.equal((await f.api.inspect(f.get(), caseId)).status, 405);
});
test("successful escalation can acknowledge withdrawal without serialising newly protected case data", async () => {
  const f = await fixture(); f.withdraw();
  const response = await f.api.act(f.post({ action: "escalate", revision: "1", clientActionId: messageId, reason: "Protected platform review" }), caseId);
  assert.deepEqual(await response.json(), { ok: true, detail: null, withdrawn: true });
});
test("stale account and session ownership headers cannot read or mutate another signed-in identity", async () => {
  for (const headers of [
    { [messagingExpectedUserHeader]: "another", [messagingExpectedSessionHeader]: "moderation-session" },
    { [messagingExpectedUserHeader]: "moderation-viewer", [messagingExpectedSessionHeader]: "retired" },
    { [messagingExpectedUserHeader]: "moderation-viewer" },
  ] as Record<string, string>[]) {
    const f = await fixture(); assert.equal((await f.api.queue(f.get("", headers))).status, 401);
    assert.equal((await f.api.inspect(f.post({ revision: "1", reason: "x" }, headers), caseId)).status, 401);
    assert(f.calls.every(call => call.name === "authenticate"));
  }
});
test("CSRF, unexpected selectors, malformed targets, oversized bodies and missing report contexts fail closed", async () => {
  const f = await fixture();
  assert.equal((await f.api.act(f.post({}, { Origin: "https://elsewhere.example.test" }), caseId)).status, 403);
  assert.equal((await f.api.inspect(f.post({}, { "Content-Type": "text/plain" }), caseId)).status, 415);
  assert.equal((await f.api.queue(f.get("?userId=another"))).status, 400);
  assert.equal((await f.api.getCase(f.get(), "bad")).status, 404);
  assert.equal((await f.api.report(f.post({}, { "Content-Length": "65537" }), roomId, messageId)).status, 413);
  const request = f.post({}); request.headers.delete("X-Chat-Context"); assert.equal((await f.api.report(request, roomId, messageId)).status, 409);
  assert(!f.calls.some(call => ["report", "act", "queue", "getCase", "inspect"].includes(call.name)));
});
test("errors preserve meaningful status, honest retry deadlines and no SQL or protected information", async () => {
  for (const [error, status, code] of [[new Error("SECRET database failure"), 503, "UNAVAILABLE"], [new ChatRoomError("AUTHENTICATION_REQUIRED"), 401, "AUTHENTICATION_REQUIRED"], [new ChatRoomError("NOT_AUTHORIZED"), 403, "FORBIDDEN"], [new ChatRoomError("UNAVAILABLE", "ROOM_UNAVAILABLE"), 404, "NOT_AVAILABLE"], [new ChatRoomError("CONFLICT"), 409, "CONFLICT"], [new ModerationRateLimitError(123), 429, "RATE_LIMITED"]] as const) {
    const f = await fixture(); f.fail(error); const response = await f.api.queue(f.get()); const body = await response.json(); assert.equal(response.status, status); assert.equal(body.error.code, code); noSensitive(body);
    if (status === 429) assert.equal(response.headers.get("Retry-After"), "123");
  }
});


test("safeguarding query fields are strict and summary projections exclude private extras", async () => {
  const f = await fixture(true), response = await f.api.queue(f.get("?view=safeguarding&assignment=mine&status=under_review&sort=priority"));
  assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.queue.safeguarding.outstanding, "15"); noSensitive(body);
  assert.deepEqual(Object.keys(body.queue.safeguarding).sort(), ["asOf", "oldestCreatedAt", "outstanding", "unassigned", "underReview", "urgent"].sort());
  for (const query of ["?view=safeguarding&view=safeguarding", "?view=unknown", "?view=safeguarding&assignment=other", "?sort=priority", "?assignment=mine", "?view=safeguarding&status=unknown"]) {
    const bad = await f.api.queue(f.get(query)); assert.equal(bad.status, 400); noSensitive(await bad.json());
  }
});
