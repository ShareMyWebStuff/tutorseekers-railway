import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { createRoomModerationApi } from "../../src/lib/chat-rooms/moderation-api";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import type { RoomModerationActionInput, RoomModerationQueueInput, RoomReportCategory } from "../../shared/chat-room-moderation";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember } from "../chat-test-helpers";
import { ChatRoomError, type ChatRoom } from "../../src/lib/chat-rooms/types";
import { StaleModerationCursorError } from "../../src/lib/chat-rooms/moderation-pagination";
import { isSafeguardingAlertSummary } from "../../shared/chat-safeguarding-alerts";
import { readSafeguardingReminderConfig, safeguardingDeadlineSql, safeguardingLongDeadlineSql } from "../../src/lib/chat-rooms/safeguarding-reminders";

const secret = "safeguarding-disposable-fixture-secret";
test("safeguarding uses canonical protection, authorisation, snapshot totals and scoped priority cursors", { timeout: 180000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), history = createRoomMessageRepository(f.pool, { secret });
  const repository = createRoomModerationRepository(f.pool, { secret, enabled: true, ordinaryTenMinuteLimit: 1000, ordinaryHourlyLimit: 1000, safeguardingTenMinuteLimit: 1000, safeguardingHourlyLimit: 1000 });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), author = await seedChatMember(f.pool), reporter = await seedChatMember(f.pool, { role: "parent_guardian" });
  const administrator = await seedChatMember(f.pool, { role: "admin", noProfile: true }), peerAdmin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const o = await chatActorFor(owner), a = await chatActorFor(author), r = await chatActorFor(reporter), admin = await chatActorFor(administrator), second = await chatActorFor(peerAdmin);
  const rooms: ChatRoom[] = [];
  for (const name of ["Fictional safeguarding room", "Other fictional safeguarding room"]) {
    const room = await core.createTutorRoom(o, { name, status: "active", visibility: "public" }); rooms.push(room);
    for (const actor of [a, r]) await core.joinRoom(actor, { roomId: room.id });
  }
  const safe = (query: RoomModerationQueueInput = {}) => repository.queue(admin, { view: "safeguarding", ...query });
  const add = async (roomId: string, category: RoomReportCategory) => {
    const member = ownChatMembership(await core.getMembership(a, { roomId }));
    const message = (await core.persistMessage(a, { roomId, expectedGeneration: member.membershipGeneration, body: "FICTIONAL_PRIVATE_BODY", clientMessageId: randomUUID() })).message;
    const shell = await history.openShell(r, { roomId });
    await repository.report(r, { roomId, messageId: message.id, context: shell.context, report: { category, information: "FICTIONAL_REPORT_INFORMATION", clientReportId: randomUUID() } });
    return (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].id;
  };
  // Only the disposable fixture supplies a deterministic creation clock. Normal
  // case guards still run; remove this extra test trigger before any assertions/actions.
  await f.pool.query(`CREATE FUNCTION fixture_case_clock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."createdAt":='2026-12-01T12:00:00Z'; RETURN NEW; END $$;
    CREATE TRIGGER zzz_fixture_clock BEFORE INSERT ON chat_room_moderation_case FOR EACH ROW EXECUTE FUNCTION fixture_case_clock()`);
  const ids: string[] = [];
  try { for (let index = 0; index < 35; index++) {
    const id = await add(rooms[0].id, index % 3 === 0 ? "grooming" : "child_safeguarding"); ids.push(id);
    if (index % 3 === 0) await f.pool.query("UPDATE chat_room_moderation_case SET priority='urgent' WHERE id=$1", [id]);
  } } finally { await f.pool.query("DROP TRIGGER zzz_fixture_clock ON chat_room_moderation_case; DROP FUNCTION fixture_case_clock()"); }
  const ordinary = await add(rooms[0].id, "harassment"), upgraded = await add(rooms[0].id, "spam"), elsewhere = await add(rooms[1].id, "sexual_inappropriate");
  const act = async (id: string, action: RoomModerationActionInput["action"], extras: Partial<RoomModerationActionInput> = {}) => {
    const current = await repository.getCase(admin, { caseId: id });
    return repository.act(admin, { caseId: id, input: { action, revision: current.case.revision, clientActionId: randomUUID(), ...(["escalate", "remove", "restore", "resolve_no_action", "close_duplicate", "reopen"].includes(action) ? { reason: "Fictional authorised review" } : {}), ...extras } });
  };
  const noEvidence = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /FICTIONAL_PRIVATE_BODY|FICTIONAL_REPORT_INFORMATION|protectedText|requestFingerprint|reporterIdentityId/);

  await t.test("totals cover later pages, filters do not redefine cards, room scope and priority tuple are stable", async () => {
    for (const id of ids.slice(0, 5)) await act(id, "start_review");
    for (const id of ids.slice(0, 8)) await act(id, "assign", { assigneeIdentityId: administrator.identityId });
    const page = await safe({ roomId: rooms[0].id }); assert.equal(page.items.length, 25); assert.equal(page.total, "35"); assert(page.nextCursor);
    assert.equal(page.safeguarding?.outstanding, "35"); assert.equal(page.safeguarding?.unassigned, "27"); assert.equal(page.safeguarding?.urgent, "12"); assert.equal(page.safeguarding?.underReview, "5");
    assert.equal(page.safeguarding?.oldestCreatedAt, "2026-12-01T12:00:00.000000Z");
    const next = await safe({ roomId: rooms[0].id, cursor: page.nextCursor }); assert.equal(next.items.length, 10);
    const all = [...page.items, ...next.items]; assert.equal(new Set(all.map(item => item.id)).size, 35);
    const rank = { urgent: 0, high: 1, normal: 2 };
    assert.deepEqual(all.map(item => item.id), [...all].sort((left, right) => rank[left.priority] - rank[right.priority] || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)).map(item => item.id));
    const filtered = await safe({ roomId: rooms[0].id, assignment: "mine", priority: "urgent" });
    assert.equal(filtered.total, "3"); assert.deepEqual({ ...filtered.safeguarding, asOf: page.safeguarding!.asOf }, page.safeguarding, "Summary scope remains independent of list selectors");
    assert.equal((await safe({ roomId: rooms[1].id })).total, "1"); assert.equal((await safe()).safeguarding?.outstanding, "36"); noEvidence(page); noEvidence(next);
    for (const [query, count] of [[{ assignment: "unassigned" }, "27"], [{ assignment: "assigned" }, "8"], [{ assignment: "mine" }, "8"], [{ priority: "normal" }, "0"], [{ status: "under_review" }, "5"], [{ category: "grooming" }, "12"]] as const) assert.equal((await safe({ roomId: rooms[0].id, ...query })).total, count);
  });
  await t.test("view, filters, sort, room, actor and anchor revision bind every cursor", async () => {
    const first = await safe({ roomId: rooms[0].id }); assert(first.nextCursor);
    const invalidScope = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT" && !(error instanceof StaleModerationCursorError);
    for (const query of [{ view: undefined }, { assignment: "unassigned" }, { sort: "oldest" }, { priority: "high" }, { roomId: rooms[1].id }]) await assert.rejects(repository.queue(admin, { view: "safeguarding", roomId: rooms[0].id, cursor: first.nextCursor, ...query } as RoomModerationQueueInput), invalidScope);
    await assert.rejects(repository.queue(second, { view: "safeguarding", roomId: rooms[0].id, cursor: first.nextCursor }), invalidScope);
    const extraSession = randomUUID();
    await f.pool.query('INSERT INTO session(id,"expiresAt",token,"updatedAt","userId") VALUES($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [extraSession, randomUUID(), administrator.userId]);
    const sameAccount = await chatActorFor({ userId: administrator.userId, sessionId: extraSession });
    await assert.rejects(repository.queue(sameAccount, { view: "safeguarding", roomId: rooms[0].id, cursor: first.nextCursor }), invalidScope);
    const general = await repository.queue(admin, { roomId: rooms[0].id }); assert(general.nextCursor);
    await assert.rejects(safe({ roomId: rooms[0].id, cursor: general.nextCursor }), ChatRoomError);
    await act(first.items.at(-1)!.id, "note", { text: "Fictional protected investigation note" });
    await assert.rejects(safe({ roomId: rooms[0].id, cursor: first.nextCursor }), StaleModerationCursorError);
    const recovered = await safe({ roomId: rooms[0].id }); assert.equal(recovered.items.length, 25); assert.equal(recovered.total, first.total); noEvidence(recovered);
  });
  await t.test("minimal alert summary counts all authorised cases, distinct reminders and server deadlines without evidence", async () => {
    const enabled = { enabled: true, urgentMinutes: 15, highMinutes: 60, outstandingMinutes: 1440 } as const;
    const reminders = createRoomModerationRepository(f.pool, { secret, enabled: true, reminderConfig: () => enabled });
    const disabled = await repository.safeguardingSummary(admin); assert(isSafeguardingAlertSummary(disabled));
    assert.equal(disabled.reminderStatus, "disabled"); assert.equal(disabled.attention, "0"); assert.equal(disabled.outstanding, "36");
    const all = await reminders.safeguardingSummary(admin), scoped = await reminders.safeguardingSummary(admin, rooms[0].id);
    assert(isSafeguardingAlertSummary(all)); noEvidence(all); assert.equal(Object.keys(all).length, 11);
    assert.equal(all.outstanding, "36"); assert.equal(scoped.outstanding, "35"); assert.equal(all.attention, "35"); assert.equal(all.longRunning, "35");
    assert.equal(scoped.urgentUnassigned, "9"); assert.equal(scoped.highUnassigned, "18"); assert.equal(scoped.attention, "35"); assert.equal(scoped.nextReminderAt, null); assert(all.nextReminderAt);
    for (const [filter, count] of [["attention", "35"], ["urgent_unassigned", "9"], ["high_unassigned", "18"], ["long_running", "35"]] as const) {
      const queue = await reminders.queue(admin, { view: "safeguarding", roomId: rooms[0].id, reminder: filter }); assert.equal(queue.total, count); assert(queue.items.length <= 25);
      if (queue.nextCursor) await assert.rejects(reminders.queue(admin, { view: "safeguarding", roomId: rooms[0].id, reminder: "urgent_unassigned", cursor: queue.nextCursor }), error => error instanceof ChatRoomError && !(error instanceof StaleModerationCursorError));
    }
    await act(ids[0], "note", { text: "A note cannot reset case-age reminder eligibility" });
    const after = await reminders.safeguardingSummary(admin); assert.equal(after.attention, all.attention); assert.notEqual(after.change, all.change);
    const invalid = createRoomModerationRepository(f.pool, { secret, enabled: true, reminderConfig: () => readSafeguardingReminderConfig({ SAFEGUARDING_REMINDERS_ENABLED: "true" }) });
    const degraded = await invalid.safeguardingSummary(admin); assert.equal(degraded.reminderStatus, "unavailable"); assert.equal(degraded.outstanding, "36"); assert.equal(degraded.attention, "0");
    for (const actor of [o, a, r]) {
      await assert.rejects(reminders.safeguardingSummary(actor), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED");
      const api = createRoomModerationApi({ trustedOrigins: () => ["https://web.example.test"], getService: async () => ({ actor, repository: reminders }) });
      const response = await api.safeguardingSummary(new Request("https://web.example.test/api/chat-rooms/moderation/safeguarding")); assert.equal(response.status, 403); const body = JSON.stringify(await response.json()); assert(!body.includes("outstanding")); assert(!body.includes("change"));
    }
  });
  await t.test("native reminder arithmetic is inclusive at thresholds, timezone independent and excludes assigned deadlines", async () => {
    for (const priority of ["urgent", "high"] as const) for (const offsetMs of [-1, 0, 1]) for (const assigned of [false, true]) {
      const moment = new Date(Date.parse("2026-12-01T12:00:00Z") + (priority === "urgent" ? 15 : 60) * 60000 + offsetMs).toISOString();
      const result = (await f.pool.query(`WITH permitted AS (SELECT $8::text AS priority,$1::uuid AS "assignedIdentityId",$2::timestamptz AS "createdAt")
        SELECT (${safeguardingDeadlineSql})<=$7::timestamptz AS due,(${safeguardingLongDeadlineSql})<=$7::timestamptz AS long FROM permitted`, [assigned ? administrator.identityId : null, "2026-12-01T13:00:00+01:00", true, 15, 60, 1440, moment, priority])).rows[0];
      assert.equal(result.due, assigned ? null : offsetMs >= 0); assert.equal(result.long, false);
    }
  });
  await t.test("only verified stale anchors permit recovery, including changed filter eligibility and lost visibility", async () => {
    const query = { view: "safeguarding", roomId: rooms[0].id, status: "outstanding", assignment: "all", sort: "priority" } as const;
    const page = await repository.queue(admin, query); assert(page.nextCursor);
    for (const token of ["malformed", page.nextCursor.slice(0, -4) + "ABCD"]) {
      await assert.rejects(repository.queue(admin, { ...query, cursor: token }), error => error instanceof ChatRoomError && !(error instanceof StaleModerationCursorError));
    }
    const anchor = page.items.at(-1)!;
    await act(anchor.id, "resolve_no_action");
    await assert.rejects(repository.queue(admin, { ...query, cursor: page.nextCursor }), StaleModerationCursorError);
    assert(!(await repository.queue(admin, query)).items.some(item => item.id === anchor.id));
    await act(anchor.id, "reopen");
    const visibilityAdmin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), visibilityActor = await chatActorFor(visibilityAdmin);
    const fresh = await repository.queue(visibilityActor, query); assert(fresh.nextCursor);
    const hidden = fresh.items.at(-1)!;
    await f.pool.query('INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") VALUES($1,$2,$3,\'child_safeguarding\',\'Fictional pagination conflict\',$4,$5)', [hidden.id, hidden.messageId, visibilityAdmin.identityId, randomUUID(), "b".repeat(64)]);
    await assert.rejects(repository.queue(visibilityActor, { ...query, cursor: fresh.nextCursor }), StaleModerationCursorError);
    const first = await repository.queue(visibilityActor, query); assert(!first.items.some(item => item.id === hidden.id)); assert.equal(first.total, "34");
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [visibilityAdmin.userId]);
    try { await assert.rejects(repository.queue(visibilityActor, query), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED"); }
    finally { await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [visibilityAdmin.userId]); }
  });
  await t.test("protected cases remain through review, resolve, duplicate closure and reopen; later protection is authoritative", async () => {
    const target = ids[9]; await act(target, "start_review"); assert((await safe({ roomId: rooms[0].id, status: "under_review" })).items.some(item => item.id === target));
    await act(target, "resolve_no_action"); assert.equal((await safe({ roomId: rooms[0].id })).total, "34"); assert((await safe({ status: "resolved" })).items.some(item => item.id === target));
    await act(target, "reopen"); assert.equal((await safe({ roomId: rooms[0].id })).total, "35");
    await act(target, "close_duplicate", { duplicateOfCaseId: ids[10] }); assert.equal((await safe({ roomId: rooms[0].id })).total, "34"); assert((await safe({ status: "closed_duplicate" })).items.some(item => item.id === target));
    await act(target, "reopen"); await act(ordinary, "escalate");
    const escalated = await repository.getCase(admin, { caseId: ordinary }); assert.equal(escalated.case.category, "harassment"); assert(escalated.case.protected);
    const message = (await repository.getCase(admin, { caseId: upgraded })).case.messageId, shell = await history.openShell(r, { roomId: rooms[0].id });
    await repository.report(r, { roomId: rooms[0].id, messageId: message, context: shell.context, report: { category: "child_safeguarding", information: "Fictional later safeguarding report", clientReportId: randomUUID() } });
    assert.equal((await safe({ roomId: rooms[0].id })).total, "37");
    assert.equal((await safe({ roomId: rooms[0].id, status: "all" })).total, "37");
  });
  await t.test("canonical conflicts apply before summary counts and evidence inspection remains explicit", async () => {
    const before = Number((await safe()).safeguarding!.outstanding);
    const target = (await repository.getCase(admin, { caseId: elsewhere })).case;
    await f.pool.query('INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") VALUES($1,$2,$3,\'sexual_inappropriate\',\'Fictional conflict report\',$4,$5)', [target.id, target.messageId, administrator.identityId, randomUUID(), "a".repeat(64)]);
    assert.equal(Number((await safe()).safeguarding!.outstanding), before - 1);
    assert.equal(Number((await repository.safeguardingSummary(admin)).outstanding), before - 1);
    await assert.rejects(repository.getCase(admin, { caseId: elsewhere }), ChatRoomError);
    const inspections = async () => (await f.pool.query("SELECT count(*)::int AS n FROM chat_room_moderation_action WHERE kind IN ('evidence_inspected','reporter_details_accessed')")).rows[0].n;
    assert.equal(await inspections(), 0); await safe(); assert.equal(await inspections(), 0);
    const current = await repository.getCase(admin, { caseId: ids[1] }); await repository.inspect(admin, { caseId: ids[1], revision: current.case.revision, reason: "Fictional explicit evidence review" }); assert.equal(await inspections(), 1);
    await f.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [author.userId]);
    try {
      const own = await repository.queue(a, { view: "safeguarding" }); assert.equal(own.total, "0"); assert.equal(own.items.length, 0);
      assert.deepEqual({ ...own.safeguarding, asOf: "snapshot" }, { outstanding: "0", unassigned: "0", urgent: "0", underReview: "0", oldestCreatedAt: null, asOf: "snapshot" });
      assert.equal((await repository.safeguardingSummary(a)).outstanding, "0");
    } finally { await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [author.userId]); }
  });
  await t.test("non-administrators, banned/demoted administrators and expired/revoked sessions receive no protected results", async () => {
    await core.changeMembership(o, { roomId: rooms[0].id, userId: author.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
    for (const actor of [o, a, r]) {
      await assert.rejects(repository.queue(actor, { view: "safeguarding" }), ChatRoomError);
      const api = createRoomModerationApi({ trustedOrigins: () => ["https://web.example.test"], getService: async () => ({ actor, repository }) });
      const response = await api.queue(new Request("https://web.example.test/api/chat-rooms/moderation/cases?view=safeguarding")); assert.equal(response.status, 403); assert(!JSON.stringify(await response.json()).includes("safeguarding"));
    }
    for (const change of ["ban", "demote"] as const) {
      await f.pool.query(change === "ban" ? 'UPDATE "user" SET banned=true WHERE id=$1' : 'UPDATE "user" SET role=\'student\' WHERE id=$1', [administrator.userId]);
      try { await assert.rejects(safe(), ChatRoomError); await assert.rejects(repository.safeguardingSummary(admin), ChatRoomError); } finally { await f.pool.query('UPDATE "user" SET banned=false,role=\'admin\' WHERE id=$1', [administrator.userId]); }
    }
    for (const expired of [false, true]) {
      const person = await seedChatMember(f.pool, { role: "admin", noProfile: true }), actor = await chatActorFor(person);
      await f.pool.query(expired ? 'UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1' : 'DELETE FROM session WHERE id=$1', [person.sessionId]);
      await assert.rejects(repository.queue(actor, { view: "safeguarding" }), ChatRoomError);
      await assert.rejects(repository.safeguardingSummary(actor), ChatRoomError);
    }
  });
  await t.test("representative native plan hydrates one bounded page after authorised aggregation", async () => {
    let captured: { text: string; values: unknown[] } | null = null, statements = 0;
    const measuredPool = new Proxy(f.pool, { get(target, key) {
      if (key !== "connect") return Reflect.get(target, key);
      return async () => {
        const client = await target.connect(), query = client.query, release = client.release;
        client.query = new Proxy(query, { apply(method, receiver, args: unknown[]) {
          if (typeof args[0] === "string" && args[0].startsWith("WITH permitted AS MATERIALIZED") && Array.isArray(args[1])) { captured = { text: args[0], values: args[1] }; statements++; }
          return Reflect.apply(method, receiver, args);
        } });
        client.release = (...args: Parameters<typeof release>) => { client.query = query; client.release = release; release(...args); };
        return client;
      };
    } });
    await createRoomModerationRepository(measuredPool, { secret, enabled: true }).queue(admin, { view: "safeguarding", roomId: rooms[0].id });
    assert.equal(statements, 1); assert(captured);
    const query: { text: string; values: unknown[] } = captured;
    type Node = { "Node Type": string; "Actual Rows": number; "Index Name"?: string; Plans?: Node[] };
    const plan = (await f.pool.query<{ "QUERY PLAN": [{ Plan: Node; "Execution Time": number }] }>(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query.text}`, query.values)).rows[0]["QUERY PLAN"][0];
    const flatten = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(flatten)]; const nodes = flatten(plan.Plan);
    assert(nodes.some(node => node["Node Type"] === "Limit" && node["Actual Rows"] <= 26));
    console.log("Safeguarding fictional fixture plan:", JSON.stringify({ executionMs: plan["Execution Time"], pageLimit: 26, aggregationStatements: statements, indexes: [...new Set(nodes.flatMap(node => node["Index Name"] ? [node["Index Name"]] : []))] }));
    await createRoomModerationRepository(measuredPool, { secret, enabled: true, reminderConfig: () => ({ enabled: true, urgentMinutes: 15, highMinutes: 60, outstandingMinutes: 1440 }) }).safeguardingSummary(admin);
    assert.equal(statements, 2); assert(captured);
    const summaryQuery: { text: string; values: unknown[] } = captured;
    const summaryPlan = (await f.pool.query<{ "QUERY PLAN": [{ Plan: Node; "Execution Time": number }] }>(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${summaryQuery.text}`, summaryQuery.values)).rows[0]["QUERY PLAN"][0];
    assert.equal(summaryPlan.Plan["Actual Rows"], 1);
    console.log("Safeguarding native alert summary plan:", JSON.stringify({ executionMs: summaryPlan["Execution Time"], outputRows: 1, aggregateStatements: 1, indexes: [...new Set(flatten(summaryPlan.Plan).flatMap(node => node["Index Name"] ? [node["Index Name"]] : []))] }));
  });
});
