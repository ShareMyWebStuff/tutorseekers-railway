import assert from "node:assert/strict";
import { test } from "node:test";
import { safeguardingAssignments, safeguardingStatuses } from "../shared/chat-room-moderation";
import { moderationAssigneeLabel, moderationQueryString, safeguardingCaseAge } from "../shared/chat-safeguarding";
import { validateModerationQueue } from "../src/lib/chat-rooms/moderation-validation";

test("safeguarding normalizes complete filter scope and preserves ordinary queue defaults", () => {
  assert.deepEqual(validateModerationQueue({}), {});
  assert.deepEqual(validateModerationQueue({ view: "safeguarding" }), { view: "safeguarding", status: "outstanding", assignment: "all", sort: "priority" });
  for (const status of safeguardingStatuses) for (const assignment of safeguardingAssignments) {
    const query = validateModerationQueue({ view: "safeguarding", status, assignment }); assert.equal(query.status, status); assert.equal(query.assignment, assignment);
  }
  for (const query of [{ view: "all" }, { view: ["safeguarding", "safeguarding"] }, { assignment: "mine" }, { sort: "priority" }, { status: "outstanding" }, { view: "safeguarding", assignment: "anybody" }, { view: "safeguarding", status: "closed" }, { view: "safeguarding", sort: "alphabetical" }, { view: "safeguarding", priority: "critical" }, { view: "safeguarding", roomId: "not-a-uuid" }, { view: "safeguarding", redirect: "https://example.test" }]) assert.throws(() => validateModerationQueue(query));
});
test("return context and pagination URLs contain only applied supported filters", () => {
  const query = { view: "safeguarding" as const, status: "under_review" as const, assignment: "mine" as const, cursor: "opaque-cursor", sort: "priority" as const, redirect: "https://example.test", evidence: "private" };
  const page = new URLSearchParams(moderationQueryString(query)), back = new URLSearchParams(moderationQueryString(query, false));
  assert.equal(page.get("cursor"), "opaque-cursor"); assert.equal(back.get("cursor"), null); assert.equal(back.get("assignment"), "mine"); assert.equal(back.get("view"), "safeguarding");
  assert(!back.has("redirect")); assert(!back.has("evidence"));
});
test("retired assignee references stay visibly assigned rather than contradicting unassigned counts", () => {
  assert.equal(moderationAssigneeLabel(null, null), "Unassigned");
  assert.equal(moderationAssigneeLabel("identity", null), "Former investigator");
  assert.equal(moderationAssigneeLabel("identity", "Fictional investigator"), "Fictional investigator");
});
for (const [createdAt, expected] of [[null, "No outstanding cases"], ["2026-12-20T15:59:45Z", "Less than a minute"], ["2026-12-20T15:59:00Z", "1 minute"], ["2026-12-20T14:35:00Z", "1 hour, 25 minutes"], ["2026-12-19T12:00:00Z", "1 day, 4 hours"], ["2026-12-21T00:00:00Z", "Less than a minute"]] as const) test(`case age: ${expected} (${createdAt})`, () => {
  assert.equal(safeguardingCaseAge(createdAt, "2026-12-20T16:00:00Z"), expected);
});
