import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createRoomModerationRepository, ModerationRateLimitError } from "../../src/lib/chat-rooms/moderation-repository.js";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import type { RoomModerationActionInput, RoomReportCategory } from "../../shared/chat-room-moderation.js";
import { chatActorFor, chatFixture, ownChatMembership, rejectedChatTransaction, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const secret = "moderation-disposable-repository-test-secret";
const denied = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);

test("audited message reporting, isolated safeguarding cases and historical moderation authority", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), history = createRoomMessageRepository(f.pool, { secret });
  const repository = createRoomModerationRepository(f.pool, { enabled: true, secret, ordinaryTenMinuteLimit: 1_000, ordinaryHourlyLimit: 1_000 });
  const privateMessages = createMessagingRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), author = await seedChatMember(f.pool), reporter = await seedChatMember(f.pool, { role: "parent_guardian" });
  const moderator = await seedChatMember(f.pool), peer = await seedChatMember(f.pool), other = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), secondAdmin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const o = await chatActorFor(owner), a = await chatActorFor(author), r = await chatActorFor(reporter), m = await chatActorFor(moderator), p = await chatActorFor(peer), x = await chatActorFor(other), administrator = await chatActorFor(admin), second = await chatActorFor(secondAdmin);
  let ordinal = 0;
  const make = async () => {
    const room = await core.createTutorRoom(o, { name: `Fictional moderation room ${++ordinal}`, status: "active", visibility: "public" });
    for (const actor of [a, r, m, p, x]) await core.joinRoom(actor, { roomId: room.id });
    for (const member of [moderator, peer]) await core.changeMembership(o, { roomId: room.id, userId: member.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
    return room;
  };
  const post = async (roomId: string, actor = a) => {
    const member = ownChatMembership(await core.getMembership(actor, { roomId }));
    return (await core.persistMessage(actor, { roomId, expectedGeneration: member.membershipGeneration, body: "Protected immutable fictional message evidence", clientMessageId: randomUUID() })).message;
  };
  const submit = async (roomId: string, messageId: string, category: RoomReportCategory = "harassment", actor = r, clientReportId = randomUUID(), information = "Fictional private reporter explanation") => {
    const shell = await history.openShell(actor, { roomId });
    return repository.report(actor, { roomId, messageId, context: shell.context, report: { category, information, clientReportId } });
  };
  const caseId = async (messageId: string) => (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [messageId])).rows[0].id;
  const action = async (id: string, name: RoomModerationActionInput["action"], actor = o, extras: Partial<RoomModerationActionInput> = {}) => {
    const current = await repository.getCase(actor, { caseId: id });
    return repository.act(actor, { caseId: id, input: { action: name, revision: current.case.revision, clientActionId: randomUUID(), ...extras } });
  };

  await t.test("eligible reporting creates one permanent case, private acknowledgement and immutable reporter record", async () => {
    const room = await make(), message = await post(room.id), receipt = await submit(room.id, message.id);
    assert.deepEqual(Object.keys(receipt).sort(), ["createdAt", "id", "idempotent"]); assert(!receipt.idempotent);
    const id = await caseId(message.id), detail = await repository.getCase(o, { caseId: id });
    assert.equal(detail.case.reportCount, "1"); assert.equal(detail.case.status, "open"); assert(!detail.case.protected);
    assert(!JSON.stringify(detail).includes("Fictional private reporter explanation")); assert(!JSON.stringify(detail).includes(reporter.identityId));
    assert(detail.actions.every(row => row.reason === null && (row.kind !== "report_submitted" || row.actorName === null && row.authority === "room_member")));
  });
  await t.test("same logical report and active duplicate do not spend another intake allowance", async () => {
    const room = await make(), message = await post(room.id), key = randomUUID();
    const first = await submit(room.id, message.id, "harassment", r, key);
    const before = (await f.pool.query('SELECT lane,period,"requestCount" FROM chat_room_moderation_rate_limit WHERE "userId"=$1 ORDER BY lane,period', [reporter.userId])).rows;
    const retry = await submit(room.id, message.id, "harassment", r, key), duplicate = await submit(room.id, message.id);
    assert.equal(retry.id, first.id); assert(retry.idempotent); assert.equal(duplicate.id, first.id); assert(duplicate.idempotent);
    assert.deepEqual((await f.pool.query('SELECT lane,period,"requestCount" FROM chat_room_moderation_rate_limit WHERE "userId"=$1 ORDER BY lane,period', [reporter.userId])).rows, before);
    await assert.rejects(submit(room.id, message.id, "spam", r, key), denied("CONFLICT"));
  });
  await t.test("independent reporters share a case without exposing their identities or explanations", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); await submit(room.id, message.id, "scams", x);
    const id = await caseId(message.id), detail = await repository.getCase(o, { caseId: id }); assert.equal(detail.case.reportCount, "2");
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].count, 1);
    assert(!JSON.stringify(detail).includes(reporter.identityId)); assert(!JSON.stringify(detail).includes(other.identityId));
  });
  await t.test("category filters match every immutable associated report without changing an ordinary primary category", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); await submit(room.id, message.id, "scams", x);
    const id = await caseId(message.id); assert.equal((await repository.getCase(o, { caseId: id })).case.category, "harassment");
    for (const category of ["harassment", "scams"] as const) {
      const filtered = await repository.queue(o, { roomId: room.id, category }); assert.equal(filtered.total, "1"); assert.deepEqual(filtered.items.map(item => item.id), [id]);
      assert(!JSON.stringify(filtered).includes("Fictional private reporter explanation")); assert(!JSON.stringify(filtered).includes(reporter.identityId)); assert(!JSON.stringify(filtered).includes(other.identityId));
    }
    assert.equal((await repository.queue(o, { roomId: room.id, category: "hate_speech" })).total, "0");
    await action(id, "resolve_no_action", o, { reason: "A fictional resolved case retains all submitted category records." });
    assert.equal((await repository.queue(o, { roomId: room.id, category: "scams" })).total, "1", "Retiring active reports cannot remove their immutable category from investigation filters.");
  });
  for (const manuallyEscalated of [false, true]) await t.test(`first protected report promotes the primary category after ${manuallyEscalated ? "manual escalation" : "ordinary intake"} and remains isolated`, async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    if (manuallyEscalated) await action(id, "escalate", o, { reason: "A fictional ordinary case first requires protected platform review." });
    await submit(room.id, message.id, "child_safeguarding", x);
    const promoted = await repository.getCase(administrator, { caseId: id }); assert.equal(promoted.case.category, "child_safeguarding"); assert(promoted.case.protected); assert.equal(promoted.case.priority, "high"); assert.equal(promoted.case.status, "escalated");
    await submit(room.id, message.id, "grooming", m);
    assert.equal((await repository.getCase(administrator, { caseId: id })).case.category, "child_safeguarding", "The first protected category remains the stable primary triage category.");
    for (const category of ["harassment", "child_safeguarding", "grooming"] as const) {
      const visible = await repository.queue(administrator, { roomId: room.id, category }); assert.equal(visible.total, "1"); assert.deepEqual(visible.items.map(item => item.id), [id]);
      for (const actor of [o, m, p]) { const hidden = await repository.queue(actor, { roomId: room.id, category }); assert.equal(hidden.total, "0"); assert.equal(hidden.outstanding, "0"); assert.deepEqual(hidden.items, []); }
    }
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].count, 1);
  });
  await t.test("ordinary members, the original author and any case reporter cannot investigate or assign themselves", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    for (const actor of [a, r, x]) await assert.rejects(repository.getCase(actor, { caseId: id }), denied());
    await assert.rejects(repository.queue(a), denied("NOT_AUTHORIZED"));
    await submit(room.id, message.id, "spam", m);
    await assert.rejects(repository.getCase(m, { caseId: id }), denied());
    assert(!(await repository.candidates(o, { caseId: id })).some(candidate => [author.identityId, reporter.identityId, moderator.identityId].includes(candidate.identityId)));
  });
  await t.test("explicit inspection audits before disclosing only the exact original target", async () => {
    const room = await make(), message = await post(room.id); await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    const detail = await repository.getCase(administrator, { caseId: id });
    const evidence = await repository.inspect(administrator, { caseId: id, revision: detail.case.revision, reason: "Investigate this specific fictional report" });
    assert.equal(evidence.message.id, message.id); assert.equal(evidence.message.body, message.body); assert.equal(evidence.actions[0].kind, "evidence_inspected");
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'evidence_inspected\'', [id])).rows[0].count, 1);
    await assert.rejects(history.open(administrator, { roomId: room.id }), denied());
  });
  await t.test("an original-author promotion waits for a currently authorised inspection to commit", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id), current = await repository.getCase(o, { caseId: id });
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM conversation_participant WHERE "identityId"=$1', [author.identityId])).rows[0].count, 0, "This author shares only group rooms, so no private-conversation lock can hide the race.");
    let release!: () => void, inspectingPid: number | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const heldPool = { connect: async () => {
      const client = await f.pool.connect(); return new Proxy(client, { get(target, property) {
        if (property === "query") return async (text: string, values?: unknown[]) => {
          const result = await target.query(text, values);
          if (text.includes('WHERE c.id=$2 AND') && values?.[1] === id && inspectingPid === undefined) {
            inspectingPid = (await target.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
            await gate;
          }
          return result;
        };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      } });
    } } as Pick<Pool, "connect">;
    const held = createRoomModerationRepository(heldPool, { enabled: true, secret }), writer = await f.pool.connect();
    let inspecting: ReturnType<typeof held.inspect> | undefined, promoting: Promise<void> | undefined, transactionOpen = false, promotionCommitted = false, promotionBlocked = false, promotionError: unknown;
    try {
      const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await writer.query('BEGIN'); transactionOpen = true;
      inspecting = held.inspect(o, { caseId: id, revision: current.case.revision, reason: "An explicit fictional inspection is held after its current authority check." });
      await waitForChatCondition(() => inspectingPid !== undefined, "Inspection did not reach its held current-authority boundary.");
      promoting = (async () => { await writer.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [author.userId]); await writer.query('COMMIT'); transactionOpen = false; promotionCommitted = true; })().catch(error => { promotionError = error; });
      await waitForChatCondition(async () => {
        promotionBlocked = (await f.pool.query<{ blocked: boolean }>('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [writerPid, inspectingPid])).rows[0].blocked;
        return promotionBlocked || promotionCommitted || promotionError !== undefined;
      }, "The promotion neither completed nor reached a real PostgreSQL authority lock.");
      assert.equal(promotionError, undefined); assert(promotionBlocked, "The original author's role changed without waiting for the inspection's authority lock."); assert(!promotionCommitted);
      release(); const evidence = await inspecting; assert.equal(evidence.message.body, message.body);
      await promoting; assert.equal(promotionError, undefined); assert(promotionCommitted);
      const auditCount = (await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1', [id])).rows[0].count;
      await assert.rejects(repository.inspect(o, { caseId: id, revision: current.case.revision, reason: "A later lower-authority inspection must see the committed administrator author." }), denied());
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1', [id])).rows[0].count, auditCount);
    } finally {
      const committedBeforeRelease = promotionCommitted && !promotionBlocked; release();
      const outcomes = await Promise.allSettled([inspecting, promoting]);
      t.diagnostic(JSON.stringify({ promotionBlocked, promotionCommittedBeforeInspectionRelease: committedBeforeRelease, evidenceReturnedAfterUnblockedPromotion: committedBeforeRelease && outcomes[0].status === "fulfilled" && !!outcomes[0].value }));
      if (transactionOpen) await writer.query('ROLLBACK'); writer.release();
      await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [author.userId]);
    }
  });
  await t.test("audit write failure prevents protected evidence and reporter-details disclosure", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id), detail = await repository.getCase(administrator, { caseId: id });
    await f.pool.query(`CREATE FUNCTION fixture_deny_inspection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind IN ('evidence_inspected','reporter_details_accessed') THEN RAISE EXCEPTION 'Fixture refuses audit'; END IF; RETURN NEW; END $$`);
    await f.pool.query('CREATE TRIGGER fixture_deny_inspection BEFORE INSERT ON chat_room_moderation_action FOR EACH ROW EXECUTE FUNCTION fixture_deny_inspection()');
    try {
      await assert.rejects(repository.inspect(administrator, { caseId: id, revision: detail.case.revision, reason: "Audit must succeed first" }), denied("UNAVAILABLE"));
      await assert.rejects(repository.reporterDetails(administrator, { caseId: id, revision: detail.case.revision, reason: "Audit must succeed first" }), denied("UNAVAILABLE"));
    } finally { await f.pool.query('DROP TRIGGER fixture_deny_inspection ON chat_room_moderation_action'); await f.pool.query('DROP FUNCTION fixture_deny_inspection()'); }
  });
  for (const category of ["sexual_inappropriate", "child_safeguarding", "grooming"] as const) await t.test(`${category} goes directly to the isolated protected administrator queue`, async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id, category); const id = await caseId(message.id);
    for (const actor of [o, m, p]) { await assert.rejects(repository.getCase(actor, { caseId: id }), denied()); const queue = await repository.queue(actor, { roomId: room.id }); assert.equal(queue.total, "0"); assert.equal(queue.outstanding, "0"); }
    const current = await repository.getCase(administrator, { caseId: id }); assert(current.case.protected); assert.equal(current.case.priority, "high"); assert.equal(current.case.status, "escalated");
  });
  await t.test("reporter identity and identifying explanations require separate reasoned administrator inspection", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id), detail = await repository.getCase(o, { caseId: id });
    await assert.rejects(repository.reporterDetails(o, { caseId: id, revision: detail.case.revision, reason: "Not an authorised reporter-access role" }), denied());
    const result = await repository.reporterDetails(administrator, { caseId: id, revision: detail.case.revision, reason: "Protected reporter support investigation" });
    assert.equal(result.reports[0].reporterIdentityId, reporter.identityId); assert.equal(result.reports[0].information, "Fictional private reporter explanation");
    assert.equal((await f.pool.query('SELECT kind FROM chat_room_moderation_action WHERE "caseId"=$1 ORDER BY "createdAt" DESC LIMIT 1', [id])).rows[0].kind, "reporter_details_accessed");
  });
  await t.test("room moderators cannot investigate peer moderators or tutor owners, owners may investigate a moderator", async () => {
    const room = await make();
    for (const actor of [o, p]) {
      const message = await post(room.id, actor); await submit(room.id, message.id); const id = await caseId(message.id);
      await assert.rejects(repository.getCase(m, { caseId: id }), denied());
      if (actor === o) await assert.rejects(repository.getCase(o, { caseId: id }), denied());
      else assert((await repository.getCase(o, { caseId: id })).capabilities.inspect);
    }
  });
  await t.test("assignment, review, protected notes and resolution are revisioned and append-only", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    await action(id, "assign", o, { assigneeIdentityId: moderator.identityId });
    await action(id, "start_review", m);
    const noted = await action(id, "note", m, { text: "Protected fictional investigator note" }); assert(noted.detail);
    assert(noted.detail.actions.every(item => item.reason === null));
    const evidence = await repository.inspect(o, { caseId: id, revision: noted.detail.case.revision, reason: "Review protected notes" });
    assert(evidence.actions.some(item => item.reason === "Protected fictional investigator note"));
    const resolved = await action(id, "resolve_no_action", o, { reason: "No further action is necessary in this fictional case" }); assert.equal(resolved.detail?.case.status, "resolved_no_action");
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_moderation_action SET "protectedText"=\'rewritten\' WHERE "caseId"=$1', [id]));
  });
  await t.test("escalation atomically withdraws lower authority without disclosing protected action results", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    const result = await action(id, "escalate", m, { reason: "A protected platform review is required" }); assert.deepEqual(result, { detail: null, withdrawn: true });
    await assert.rejects(repository.getCase(o, { caseId: id }), denied()); await assert.rejects(repository.getCase(m, { caseId: id }), denied());
    const current = await repository.getCase(administrator, { caseId: id }); assert(current.case.protected); assert.equal(current.case.status, "escalated");
  });
  await t.test("removal and restoration retain immutable originals, monotone change sequence and protected audits", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    const removed = await action(id, "remove", m, { reason: "Fictional policy removal" }); assert(removed.detail?.removed); assert.equal(removed.detail.moderationRevision, "1");
    const first = (await f.pool.query<{ changeSequence: string }>('SELECT "changeSequence"::text FROM chat_room_message_moderation WHERE "messageId"=$1', [message.id])).rows[0];
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_message SET body=\'changed\' WHERE id=$1', [message.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_message WHERE id=$1', [message.id]));
    const restored = await action(id, "restore", o, { reason: "Restore after independent review" }); assert(restored.detail && !restored.detail.removed); assert.equal(restored.detail.moderationRevision, "2");
    const state = (await f.pool.query<{ changeSequence: string }>('SELECT "changeSequence"::text FROM chat_room_message_moderation WHERE "messageId"=$1', [message.id])).rows[0]; assert(BigInt(state.changeSequence) > BigInt(first.changeSequence));
    assert.equal((await f.pool.query('SELECT body FROM chat_room_message WHERE id=$1', [message.id])).rows[0].body, message.body);
  });
  await t.test("administrator restoration and no-action decisions retain their floor through reopen and account retirement", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    await action(id, "remove", administrator, { reason: "Platform removal decision" });
    await assert.rejects(action(id, "restore", o, { reason: "A lower actor cannot undo platform removal" }), denied("CONFLICT"));
    await action(id, "restore", administrator, { reason: "Platform restoration decision" });
    await assert.rejects(action(id, "reopen", o, { reason: "A lower actor cannot bypass platform restoration" }), denied("CONFLICT"));
    await action(id, "reopen", second, { reason: "Platform reopening for independent assessment" });
    await assert.rejects(action(id, "remove", o, { reason: "A lower actor cannot re-remove platform restored content" }), denied("CONFLICT"));
    const recorded = (await f.pool.query('SELECT "decisionAuthority","removalAuthority" FROM chat_room_message_moderation WHERE "messageId"=$1', [message.id])).rows[0];
    assert.equal(recorded.decisionAuthority, "platform_admin"); assert.equal(recorded.removalAuthority, "platform_admin");
    const retiredAdmin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), retiredActor = await chatActorFor(retiredAdmin);
    await action(id, "resolve_no_action", retiredActor, { reason: "Retained historical platform no-action decision" });
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [retiredAdmin.userId]);
    await assert.rejects(action(id, "reopen", o, { reason: "Retirement cannot lower decision authority" }), denied("CONFLICT"));
    assert.equal((await f.pool.query('SELECT "decisionAuthority" FROM chat_room_moderation_case WHERE id=$1', [id])).rows[0].decisionAuthority, "platform_admin");
  });
  await t.test("a historical administrator author is protected after role loss or identity retirement", async () => {
    const room = await make(), message = await post(room.id, x);
    await f.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [other.userId]);
    await submit(room.id, message.id); const id = await caseId(message.id);
    try {
      await assert.rejects(repository.getCase(o, { caseId: id }), denied()); await assert.rejects(repository.getCase(m, { caseId: id }), denied());
      await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [other.userId]);
      await assert.rejects(repository.getCase(o, { caseId: id }), denied()); assert((await repository.getCase(administrator, { caseId: id })).capabilities.inspect);
    } finally { await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [other.userId]); }
  });
  await t.test("new independent reports reopen one permanent case while original submissions remain immutable", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    await action(id, "resolve_no_action", o, { reason: "Initial independent review completed" });
    const receipt = await submit(room.id, message.id, "spam", x); assert(!receipt.idempotent);
    const reopened = await repository.getCase(o, { caseId: id }); assert.equal(reopened.case.status, "open"); assert.equal(reopened.case.reportCount, "2");
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].count, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'reopened\'', [id])).rows[0].count, 1);
  });
  await t.test("ordinary budget exhaustion cannot consume or silently discard the separate safeguarding intake", async () => {
    const fresh = await seedChatMember(f.pool), actor = await chatActorFor(fresh), room = await make(); await core.joinRoom(actor, { roomId: room.id });
    const bounded = createRoomModerationRepository(f.pool, { enabled: true, secret, ordinaryTenMinuteLimit: 1, ordinaryHourlyLimit: 1, safeguardingTenMinuteLimit: 1, safeguardingHourlyLimit: 1 });
    const shell = await history.openShell(actor, { roomId: room.id });
    const ordinary = await post(room.id), blocked = await post(room.id), safeguarding = await post(room.id);
    const send = (messageId: string, category: RoomReportCategory, key = randomUUID()) => bounded.report(actor, { roomId: room.id, messageId, context: shell.context, report: { category, information: "Fictional bounded report", clientReportId: key } });
    await send(ordinary.id, "harassment");
    await assert.rejects(send(blocked.id, "spam"), error => error instanceof ModerationRateLimitError && error.retryAfter > 0);
    assert(!(await send(safeguarding.id, "child_safeguarding")).idempotent);
    const rows = (await f.pool.query('SELECT lane,period,"requestCount" FROM chat_room_moderation_rate_limit WHERE "userId"=$1 ORDER BY lane,period', [fresh.userId])).rows;
    assert.equal(rows.length, 4); assert(rows.every(row => row.requestCount === 1));
  });
  await t.test("an urgent protected upgrade of an ordinary active report retains both records and withdraws lower authority", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    const upgraded = await submit(room.id, message.id, "child_safeguarding"); assert(!upgraded.idempotent);
    await assert.rejects(repository.getCase(o, { caseId: id }), denied());
    const detail = await repository.getCase(administrator, { caseId: id }); assert(detail.case.protected); assert.equal(detail.case.reportCount, "2");
    assert.deepEqual((await f.pool.query('SELECT active FROM chat_room_message_report WHERE "caseId"=$1 ORDER BY "createdAt"', [id])).rows, [{ active: false }, { active: true }]);
  });
  await t.test("own messages, wrong rooms, blocked authors and old admission history are not reportable", async () => {
    const room = await make(), another = await make(), own = await post(room.id, r), message = await post(room.id);
    await assert.rejects(submit(room.id, own.id), denied()); await assert.rejects(submit(another.id, message.id), denied());
    for (const reverse of [false, true]) {
      await privateMessages.blockUser(reverse ? a : r, reverse ? reporter.userId : author.userId);
      try { await assert.rejects(submit(room.id, message.id), denied()); }
      finally { await privateMessages.unblockUser(reverse ? a : r, reverse ? reporter.userId : author.userId); }
    }
    const before = ownChatMembership(await core.getMembership(r, { roomId: room.id }));
    await core.leaveRoom(r, { roomId: room.id, expectedGeneration: before.membershipGeneration, expectedVersion: before.version });
    const left = ownChatMembership(await core.getMembership(r, { roomId: room.id }));
    await core.joinRoom(r, { roomId: room.id, expectedGeneration: left.membershipGeneration });
    await assert.rejects(submit(room.id, message.id), denied());
  });
  await t.test("report admission contexts cannot survive role change, leave/rejoin or account switching", async () => {
    const room = await make(), message = await post(room.id), shell = await history.openShell(r, { roomId: room.id });
    await core.changeMembership(o, { roomId: room.id, userId: reporter.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
    const input = { roomId: room.id, messageId: message.id, context: shell.context, report: { category: "spam" as const, information: "Fictional input", clientReportId: randomUUID() } };
    await assert.rejects(repository.report(r, input), denied("CONFLICT")); await assert.rejects(repository.report(x, input), denied("CONFLICT"));
  });
  await t.test("a revoked investigator session cannot inspect previously loaded evidence or mutate a case", async () => {
    const disposable = await seedChatMember(f.pool, { role: "admin", noProfile: true }), actor = await chatActorFor(disposable), room = await make(), message = await post(room.id);
    await submit(room.id, message.id); const id = await caseId(message.id), current = await repository.getCase(actor, { caseId: id });
    await f.pool.query('DELETE FROM session WHERE id=$1', [disposable.sessionId]);
    await assert.rejects(repository.inspect(actor, { caseId: id, revision: current.case.revision, reason: "Stale investigator session" }), denied("AUTHENTICATION_REQUIRED"));
    await assert.rejects(repository.act(actor, { caseId: id, input: { action: "remove", revision: current.case.revision, clientActionId: randomUUID(), reason: "Stale investigator action" } }), denied("AUTHENTICATION_REQUIRED"));
  });
  await t.test("concurrent decisions commit one revisioned action and identical retries never duplicate the action", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id), current = await repository.getCase(o, { caseId: id });
    const request = { action: "remove" as const, revision: current.case.revision, clientActionId: randomUUID(), reason: "A concurrent controlled removal" };
    const outcomes = await Promise.allSettled([repository.act(o, { caseId: id, input: request }), repository.act(m, { caseId: id, input: { ...request, clientActionId: randomUUID() } })]);
    assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'message_removed\'', [id])).rows[0].count, 1);
    if (outcomes[0].status === "fulfilled") { const retry = await repository.act(o, { caseId: id, input: request }); assert(retry.detail?.removed); }
  });
  await t.test("duplicate consolidation requires a different accessible same-room target and cannot create chains or cycles", async () => {
    const room = await make(), first = await post(room.id), secondMessage = await post(room.id), third = await post(room.id);
    for (const message of [first, secondMessage, third]) await submit(room.id, message.id);
    const firstId = await caseId(first.id), secondId = await caseId(secondMessage.id), thirdId = await caseId(third.id);
    await action(firstId, "close_duplicate", o, { duplicateOfCaseId: secondId, reason: "The same fictional issue is being reviewed together" });
    await assert.rejects(action(thirdId, "close_duplicate", o, { duplicateOfCaseId: firstId, reason: "A duplicate cannot be another consolidation target" }), denied());
    await assert.rejects(action(secondId, "close_duplicate", o, { duplicateOfCaseId: thirdId, reason: "A referenced target cannot itself become a duplicate" }), denied("CONFLICT"));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message_report WHERE "caseId"=$1', [firstId])).rows[0].count, 1);
  });
  await t.test("a removed duplicate case must be explicitly reopened before restoration", async () => {
    const room = await make(), original = await post(room.id), otherMessage = await post(room.id);
    await submit(room.id, original.id); await submit(room.id, otherMessage.id);
    const id = await caseId(original.id), targetId = await caseId(otherMessage.id), targetBefore = await repository.getCase(o, { caseId: targetId });
    await action(id, "remove", o, { reason: "A fictional removed case later consolidated as a duplicate." });
    await action(id, "reopen", o, { reason: "A fictional independent review considers duplicate consolidation." });
    await action(id, "close_duplicate", o, { duplicateOfCaseId: targetId, reason: "The duplicate remains removed while the related case is reviewed." });
    const current = await repository.getCase(o, { caseId: id }); assert(current.removed); assert.equal(current.case.status, "closed_duplicate");
    assert(!current.capabilities.actions.includes("restore")); assert(current.capabilities.actions.includes("reopen"));
    const snapshot = async () => Promise.all([
      f.pool.query('SELECT removed,revision,"changeSequence","removalActionId","lastActionId" FROM chat_room_message_moderation WHERE "messageId"=$1', [original.id]).then(result => result.rows),
      f.pool.query('SELECT status,revision,"duplicateOfCaseId" FROM chat_room_moderation_case WHERE id=$1', [id]).then(result => result.rows),
      f.pool.query('SELECT id,kind FROM chat_room_moderation_action WHERE "caseId"=$1 ORDER BY id', [id]).then(result => result.rows),
    ]);
    const before = await snapshot();
    await assert.rejects(repository.act(o, { caseId: id, input: { action: "restore", revision: current.case.revision, clientActionId: randomUUID(), reason: "A closed duplicate requires explicit reopening first." } }), denied("CONFLICT"));
    assert.deepEqual(await snapshot(), before, "Rejected restoration cannot alter visibility, case state or immutable audit history.");
    await action(id, "reopen", o, { reason: "Explicitly reopen the removed duplicate before restoration." });
    const restored = await action(id, "restore", o, { reason: "An authorised independent review now restores the original message." });
    assert(restored.detail && !restored.detail.removed); assert.equal(restored.detail.case.status, "resolved_no_action"); assert.equal(restored.detail.moderationRevision, "2");
    assert.equal((await repository.getCase(o, { caseId: targetId })).case.revision, targetBefore.case.revision);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message_report WHERE "caseId"=$1', [id])).rows[0].count, 1);
  });
  await t.test("report evidence and higher decision authority cannot be rewritten by direct SQL", async () => {
    const room = await make(), message = await post(room.id); const receipt = await submit(room.id, message.id); const id = await caseId(message.id);
    await action(id, "resolve_no_action", administrator, { reason: "Final protected platform finding" });
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_message_report SET information=\'Changed\' WHERE id=$1', [receipt.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_message_report WHERE id=$1', [receipt.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_moderation_case WHERE id=$1', [id]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_moderation_case SET "decisionAuthority"=\'room_moderator\' WHERE id=$1', [id]));
  });
  await t.test("the rollout gate fails closed while normal visibility state remains independently persisted", async () => {
    const disabled = createRoomModerationRepository(f.pool, { enabled: false, secret });
    await assert.rejects(disabled.queue(administrator), denied("UNAVAILABLE"));
    await assert.rejects(disabled.rateLimit(administrator), denied("UNAVAILABLE"));
  });
  await t.test("keyset queue pages are bounded, ordered, filter-bound and cannot retain a protected anchor", async () => {
    const room = await make();
    for (let index = 0; index < 28; index++) await submit(room.id, (await post(room.id)).id);
    const first = await repository.queue(o, { roomId: room.id, sort: "newest" }); assert.equal(first.items.length, 25); assert.equal(first.total, "28"); assert(first.nextCursor);
    const next = await repository.queue(o, { roomId: room.id, sort: "newest", cursor: first.nextCursor }); assert.equal(next.items.length, 3); assert.equal(next.nextCursor, null);
    const ids = [...first.items, ...next.items].map(item => item.id); assert.equal(new Set(ids).size, 28);
    for (let index = 1; index < first.items.length; index++) assert(first.items[index - 1].createdAt >= first.items[index].createdAt);
    await assert.rejects(repository.queue(o, { roomId: room.id, sort: "oldest", cursor: first.nextCursor }), denied("INVALID_INPUT"));
    const anchor = first.items.at(-1)!; await action(anchor.id, "escalate", administrator, { reason: "Protect the previously public queue target" });
    await assert.rejects(repository.queue(o, { roomId: room.id, sort: "newest", cursor: first.nextCursor }), denied("INVALID_INPUT"));
    assert(!(await repository.queue(o, { roomId: room.id })).items.some(item => item.id === anchor.id));
  });
  await t.test("larger room-scoped queues preserve authorised counts, secondary categories, assignees and stale anchors", async () => {
    const room = await make(), neighbour = await make();
    const seed = async (roomId: string, count: number) => {
      await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") SELECT $1,$2,0,'Private immutable queue regression evidence.',gen_random_uuid() FROM generate_series(1,$3::int) series(sequence) ORDER BY series.sequence`, [roomId, author.identityId, count]);
      await f.pool.query(`INSERT INTO chat_room_moderation_case("messageId","roomId",category) SELECT id,"roomId",'harassment' FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence"`, [roomId]);
      await f.pool.query(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") SELECT id,"messageId",$2,'harassment','Private queue regression report information.',gen_random_uuid(),repeat('a',64) FROM chat_room_moderation_case WHERE "roomId"=$1`, [roomId, reporter.identityId]);
      await f.pool.query('UPDATE chat_room_moderation_case SET "reportCount"=1 WHERE "roomId"=$1', [roomId]);
      await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"resultingStatus","reasonCode") SELECT c.id,c."roomId",c."messageId",report.id,$2,'room_member','report_submitted','open','report' FROM chat_room_moderation_case c JOIN chat_room_message_report report ON report."caseId"=c.id WHERE c."roomId"=$1`, [roomId, reporter.identityId]);
      return (await f.pool.query<{ id: string }>('SELECT c.id FROM chat_room_moderation_case c JOIN chat_room_message message ON message.id=c."messageId" WHERE c."roomId"=$1 ORDER BY message."messageSequence"', [roomId])).rows.map(row => row.id);
    };
    const ids = await seed(room.id, 80); await seed(neighbour.id, 40);
    await f.pool.query(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") SELECT id,"messageId",$2,'scams','Private secondary queue report information.',gen_random_uuid(),repeat('b',64) FROM chat_room_moderation_case WHERE id=ANY($1::uuid[])`, [ids.slice(0, 40), other.identityId]);
    await f.pool.query('UPDATE chat_room_moderation_case SET "reportCount"=2 WHERE id=ANY($1::uuid[])', [ids.slice(0, 40)]);
    await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"resultingStatus","reasonCode") SELECT c.id,c."roomId",c."messageId",report.id,$2,'room_member','report_submitted','open','report' FROM chat_room_moderation_case c JOIN chat_room_message_report report ON report."caseId"=c.id AND report."reporterIdentityId"=$2 WHERE c.id=ANY($1::uuid[])`, [ids.slice(0, 40), other.identityId]);
    for (const id of ids.slice(0, 5)) await action(id, "escalate", administrator, { reason: "Protect this fictional queue regression case." });
    for (const id of ids.slice(-3)) await action(id, "resolve_no_action", o, { reason: "A fictional resolved queue regression case." });
    await action(ids[5], "assign", o, { assigneeIdentityId: moderator.identityId });
    const all = await repository.queue(o, { roomId: room.id }); assert.equal(all.total, "75"); assert.equal(all.outstanding, "72"); assert.equal(all.items.length, 25); assert(all.items.every(item => item.roomId === room.id));
    const first = await repository.queue(o, { roomId: room.id, category: "scams", sort: "oldest" }); assert.equal(first.total, "35"); assert.equal(first.outstanding, "72"); assert.equal(first.items.length, 25); assert(first.nextCursor);
    assert.equal(first.items[0].id, ids[5]); assert.equal(first.items[0].assigneeIdentityId, moderator.identityId); assert.equal(first.items[0].category, "harassment");
    const assigneeName = (await f.pool.query<{ name: string }>('SELECT left(name,1000) AS name FROM "user" WHERE id=$1', [moderator.userId])).rows[0].name; assert.equal(first.items[0].assigneeName, assigneeName);
    const next = await repository.queue(o, { roomId: room.id, category: "scams", sort: "oldest", cursor: first.nextCursor }); assert.equal(next.total, "35"); assert.equal(next.items.length, 10); assert.equal(next.nextCursor, null);
    assert.deepEqual([...first.items, ...next.items].map(item => item.id), ids.slice(5, 40));
    const resolved = await repository.queue(o, { roomId: room.id, status: "resolved_no_action" }); assert.equal(resolved.total, "3"); assert.equal(resolved.outstanding, "72");
    assert.equal((await repository.queue(administrator, { roomId: room.id, category: "scams" })).total, "40");
    for (const value of [all, first, next, resolved]) { const text = JSON.stringify(value); assert(!text.includes("Private immutable")); assert(!text.includes("Private queue")); assert(!text.includes("Private secondary")); }
    await assert.rejects(repository.queue(o, { roomId: neighbour.id, category: "scams", sort: "oldest", cursor: first.nextCursor }), denied("INVALID_INPUT"));
    await action(first.items.at(-1)!.id, "note", o, { text: "A private revision change invalidates the exact selected anchor." });
    await assert.rejects(repository.queue(o, { roomId: room.id, category: "scams", sort: "oldest", cursor: first.nextCursor }), denied("INVALID_INPUT"));
  });
  await t.test("room suspension and moderator demotion withdraw case inspection while administrator inspection stays target-scoped", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    const before = await repository.getCase(m, { caseId: id });
    const member = ownChatMembership(await core.getMembership(m, { roomId: room.id }));
    await core.changeMembership(o, { roomId: room.id, userId: moderator.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipRole: "member" });
    await assert.rejects(repository.inspect(m, { caseId: id, revision: before.case.revision, reason: "A demoted session cannot retain evidence" }), denied());
    await assert.rejects(action(id, "assign", o, { assigneeIdentityId: moderator.identityId }), denied());
    await core.changeRoomStatus(administrator, { roomId: room.id, expectedVersion: room.version, status: "suspended" });
    await assert.rejects(repository.getCase(o, { caseId: id }), denied());
    const current = await repository.getCase(administrator, { caseId: id });
    assert.equal((await repository.inspect(administrator, { caseId: id, revision: current.case.revision, reason: "Explicit suspended-room case review" })).message.id, message.id);
  });
  await t.test("protected classification, immutable author ceiling and audited visibility cannot be reset through SQL", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id, "child_safeguarding"); const id = await caseId(message.id);
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_moderation_case SET protected=false WHERE id=$1', [id]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_moderation_case SET "authorAuthority"=\'platform_admin\' WHERE id=$1', [id]));
    await action(id, "remove", administrator, { reason: "Protect fictional safeguarding evidence" });
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_message_moderation SET removed=false WHERE "messageId"=$1', [message.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_message_moderation WHERE "messageId"=$1', [message.id]));
  });
  await t.test("protected investigation activity is paginated with a separate inspection audit for every page", async () => {
    const room = await make(), message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id);
    for (let index = 0; index < 35; index++) await action(id, "note", o, { text: `Protected historical note ${index}` });
    const current = await repository.getCase(o, { caseId: id }); assert.equal(current.actions.length, 30); assert(current.actions.every(item => item.reason === null));
    const first = await repository.inspect(o, { caseId: id, revision: current.case.revision, reason: "Read the current protected activity page" });
    assert.equal(first.actions.length, 30); assert(first.nextCursor); assert(!first.actions.some(item => item.reason === "Protected historical note 0"));
    const second = await repository.inspect(o, { caseId: id, revision: current.case.revision, reason: "Read older protected activity", cursor: first.nextCursor });
    assert(second.actions.some(item => item.reason === "Protected historical note 0")); assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.actions, ...second.actions].map(item => item.id)).size, first.actions.length + second.actions.length);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'evidence_inspected\'', [id])).rows[0].count, 2);
    await action(id, "note", o, { text: "A later case revision invalidates older inspection cursors" });
    await assert.rejects(repository.inspect(o, { caseId: id, revision: current.case.revision, reason: "Stale older activity", cursor: first.nextCursor }), denied("CONFLICT"));
  });
  await t.test("independent tutor ownership never grants another room's queue, evidence or moderation actions", async () => {
    const foreignOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), foreignModerator = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
    const foreign = await chatActorFor(foreignOwner), fm = await chatActorFor(foreignModerator), stranger = await chatActorFor(outsider);
    const room = await core.createTutorRoom(foreign, { name: "A separate fictional tutor authority domain", status: "active", visibility: "public" });
    for (const actor of [a, r, fm]) await core.joinRoom(actor, { roomId: room.id });
    await core.changeMembership(foreign, { roomId: room.id, userId: foreignModerator.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
    const message = await post(room.id); await submit(room.id, message.id); const id = await caseId(message.id), current = await repository.getCase(foreign, { caseId: id });
    assert.equal((await repository.getCase(fm, { caseId: id })).case.id, id);
    const before = (await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1', [id])).rows[0].count;
    for (const actor of [o, m]) {
      await assert.rejects(repository.queue(actor, { roomId: room.id }), denied());
      assert(!(await repository.queue(actor)).items.some(item => item.id === id));
      await assert.rejects(repository.getCase(actor, { caseId: id }), denied());
      await assert.rejects(repository.inspect(actor, { caseId: id, revision: current.case.revision, reason: "A foreign investigator must not inspect this original." }), denied());
      await assert.rejects(repository.act(actor, { caseId: id, input: { action: "remove", revision: current.case.revision, clientActionId: randomUUID(), reason: "A foreign removal must not be authorised." } }), denied());
    }
    const captured = (await history.openShell(r, { roomId: room.id })).context;
    await assert.rejects(repository.report(stranger, { roomId: room.id, messageId: message.id, context: captured, report: { category: "spam", information: "A non-member cannot use another reader's captured context.", clientReportId: randomUUID() } }), denied());
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1', [id])).rows[0].count, before);
  });
  await t.test("a narrow web principal can report, audit, remove and restore while unrelated secrets and history rewrites stay denied", async () => {
    const room = await make(), message = await post(room.id), shell = await history.openShell(r, { roomId: room.id });
    const role = `chat_test_moderation_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^chat_test_moderation_[a-f0-9]{32}$/);
    let restricted: Pool | undefined;
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
        GRANT SELECT(id,name,role,banned,"banExpires"),UPDATE(id) ON "user" TO "${role}";
        GRANT SELECT(id,"userId","expiresAt"),UPDATE(id) ON session TO "${role}";
        GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus"),UPDATE("userId") ON messaging_profile TO "${role}";
        GRANT SELECT(id,"userId"),INSERT("userId"),UPDATE(id) ON messaging_identity TO "${role}";
        GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
        GRANT SELECT,UPDATE(id) ON chat_room TO "${role}";
        GRANT SELECT ON chat_room_member,chat_room_message TO "${role}";
        GRANT SELECT ("messageId",revision,body,"mentionSpans","acceptedAt") ON chat_room_message_revision TO "${role}";
        GRANT SELECT,INSERT,UPDATE ON chat_room_moderation_case,chat_room_message_report,chat_room_message_moderation,chat_room_moderation_rate_limit,chat_room_message_rate_limit TO "${role}";
        GRANT SELECT("roomId","messageId",active,revision),UPDATE(active,revision) ON chat_room_message_bookmark TO "${role}";
        GRANT SELECT("roomId","messageId",active,revision),UPDATE(active,revision,"routeId") ON chat_room_message_reaction TO "${role}";
        GRANT SELECT("roomId","messageId",active,revision),UPDATE(active,revision) ON chat_room_message_pin TO "${role}";
        GRANT INSERT("roomId","actorIdentityId","eventType","pinMessageId") ON chat_room_audit_event TO "${role}";
        GRANT SELECT,INSERT ON chat_room_moderation_action TO "${role}";
        GRANT USAGE ON SEQUENCE chat_room_moderation_change_sequence TO "${role}";
        GRANT EXECUTE ON FUNCTION messaging_trim(text) TO "${role}"`);
      const connection = new URL(f.connectionString); connection.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
      restricted = new Pool({ connectionString: connection.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 10_000 });
      const scoped = createRoomModerationRepository(restricted, { enabled: true, secret, ordinaryTenMinuteLimit: 1_000, ordinaryHourlyLimit: 1_000 });
      await scoped.report(r, { roomId: room.id, messageId: message.id, context: shell.context, report: { category: "spam", information: "Fictional least-privilege report", clientReportId: randomUUID() } });
      const id = await caseId(message.id), detail = await scoped.getCase(o, { caseId: id });
      const evidence = await scoped.inspect(o, { caseId: id, revision: detail.case.revision, reason: "An explicitly audited inspection" }); assert.equal(evidence.message.body, message.body);
      const removed = await scoped.act(o, { caseId: id, input: { action: "remove", revision: detail.case.revision, clientActionId: randomUUID(), reason: "A narrow writer removal" } }); assert(removed.detail?.removed);
      const restored = await scoped.act(o, { caseId: id, input: { action: "restore", revision: removed.detail.case.revision, clientActionId: randomUUID(), reason: "A narrow writer restoration" } }); assert(restored.detail && !restored.detail.removed);
      const deniedSql = (error: unknown) => error !== null && typeof error === "object" && "code" in error && error.code === "42501";
      for (const sql of ['SELECT "clientEditId" FROM chat_room_message_revision','DELETE FROM chat_room_message_revision','SELECT email FROM "user"', 'SELECT token FROM session', 'SELECT password FROM account', 'SELECT body FROM message', 'UPDATE chat_room_message SET body=\'Rewrite\'', 'DELETE FROM chat_room_message', 'UPDATE chat_room_moderation_action SET "protectedText"=\'Rewrite\'', 'DELETE FROM chat_room_moderation_action']) await assert.rejects(restricted.query(sql), deniedSql);
      await f.pool.query(`REVOKE INSERT ON chat_room_moderation_action FROM "${role}"`);
      const current = await scoped.getCase(administrator, { caseId: id });
      await assert.rejects(scoped.inspect(administrator, { caseId: id, revision: current.case.revision, reason: "A principal without audit insert must not disclose evidence" }), denied("UNAVAILABLE"));
    } finally { await restricted?.end(); await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
    assert.equal((await f.pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount, 0);
  });
});
