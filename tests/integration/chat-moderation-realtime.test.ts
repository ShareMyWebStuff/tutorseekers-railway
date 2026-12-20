import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher";
import { createRoomModerationStore } from "../../realtime/src/notifications/room-moderation-store";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { chatActorFor, chatFixture, seedChatMember } from "../chat-test-helpers";

test("metadata-only investigator routing withdraws escalated ordinary cases without revealing new protected cases", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), store = createRoomModerationStore(f.pool);
  const secret = "moderation-realtime-isolated-regression-secret", history = createRoomMessageRepository(f.pool, { secret });
  const moderation = createRoomModerationRepository(f.pool, { secret, enabled: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const author = await seedChatMember(f.pool), reporter = await seedChatMember(f.pool), eligible = await seedChatMember(f.pool), blocked = await seedChatMember(f.pool), late = await seedChatMember(f.pool), unrelated = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const o = await chatActorFor(owner), a = await chatActorFor(author), r = await chatActorFor(reporter), e = await chatActorFor(eligible), b = await chatActorFor(blocked), l = await chatActorFor(late);
  const room = await core.createTutorRoom(o, { name: "Fictional private moderation routing", status: "active", visibility: "public" });
  for (const actor of [a, r, e, b]) await core.joinRoom(actor, { roomId: room.id });
  for (const member of [reporter, eligible, blocked]) await core.changeMembership(o, { roomId: room.id, userId: member.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
  const original = (await core.persistMessage(a, { roomId: room.id, expectedGeneration: "0", body: "A fictional original body that must never enter realtime moderation routing." })).message;
  await core.joinRoom(l, { roomId: room.id });
  await core.changeMembership(o, { roomId: room.id, userId: late.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
  await f.pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2)', [blocked.identityId, author.identityId]);
  const context = (await history.openShell(r, { roomId: room.id })).context;
  await moderation.report(r, { roomId: room.id, messageId: original.id, context, report: { category: "harassment", information: "A private reporter explanation that must not travel.", clientReportId: randomUUID() } });
  const first = (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [original.id])).rows[0].id;
  const members = [owner, author, reporter, eligible, blocked, late, unrelated, admin], users = members.map(member => member.userId), sessions = members.map(member => member.sessionId);
  const audience = async (caseId: string, withdrawal = false) => (await store.targets({ messages: [], cases: [caseId], withdrawals: withdrawal ? [caseId] : [], rooms: [], users: [] }, users, sessions)).investigators;
  const ids = (rows: Awaited<ReturnType<typeof audience>>) => rows.map(row => row.userId).sort();

  await t.test("ordinary metadata reaches only the exact current eligible investigators and sessions", async () => {
    const result = await audience(first);
    assert.deepEqual(ids(result), [owner.userId, eligible.userId, admin.userId].sort());
    assert(result.every(row => !row.reset && row.roomIds.length === 1 && row.roomIds[0] === room.id && row.caseIds.length === 1 && row.caseIds[0] === first));
    assert(result.every(row => row.authorUserIds.includes(author.userId) && row.authorMemberships.includes(JSON.stringify([author.userId, room.id]))));
    for (const row of result) assert.deepEqual(row.sessionIds, [members.find(member => member.userId === row.userId)!.sessionId]);
    const encoded = JSON.stringify(result); assert(!encoded.includes(original.body)); assert(!encoded.includes("private reporter explanation")); assert(!encoded.includes(reporter.identityId));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "caseId"=$1 AND kind=\'evidence_inspected\'', [first])).rows[0].count, 0);
  });
  await t.test("a new directly protected case gives lower investigators no activity hint", async () => {
    const message = (await core.persistMessage(a, { roomId: room.id, expectedGeneration: "0", body: "Another protected fictional original." })).message;
    await moderation.report(r, { roomId: room.id, messageId: message.id, context, report: { category: "grooming", information: "A fictional protected safety report.", clientReportId: randomUUID() } });
    const id = (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].id;
    assert.deepEqual(ids(await audience(id)), [admin.userId]);
  });
  await t.test("escalation resets metadata-only prior eligible audiences and preserves every other policy gate", async () => {
    // Neither eligible lower investigator has inspected the original or notes.
    const current = await moderation.getCase(o, { caseId: first });
    await moderation.act(o, { caseId: first, input: { action: "escalate", revision: current.case.revision, clientActionId: randomUUID(), reason: "Refer this fictional ordinary case to the protected team." } });
    const result = await audience(first, true);
    assert.deepEqual(ids(result), [owner.userId, eligible.userId, admin.userId].sort()); assert(result.every(row => row.reset));
    assert.deepEqual(ids(await audience(first)), [admin.userId], "Continued protected work must not produce lower-visibility hints.");
  });
  await t.test("revoked, missing and unrelated exact sessions never enter the queue audience", async () => {
    await f.pool.query('DELETE FROM "session" WHERE id=$1', [eligible.sessionId]);
    const result = await audience(first, true); assert(!result.some(row => row.userId === eligible.userId));
    assert.deepEqual((await store.targets({ messages: [], cases: [first], withdrawals: [first], rooms: [], users: [] }, users, [unrelated.sessionId])).investigators, []);
  });
  await t.test("a new report commits one private investigator withdrawal; duplicates and rollback do not repeat it", async () => {
    const message = (await core.persistMessage(a, { roomId: room.id, expectedGeneration: "0", body: "A fictional case previously inspected by its future reporter." })).message;
    await moderation.report(r, { roomId: room.id, messageId: message.id, context, report: { category: "harassment", information: "An initial fictional report.", clientReportId: randomUUID() } });
    const id = (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].id;
    const detail = await moderation.getCase(o, { caseId: id });
    await moderation.inspect(o, { caseId: id, revision: detail.case.revision, reason: "A current explicit fictional investigation." });
    const ownerContext = (await history.openShell(o, { roomId: room.id })).context;
    const listener = await f.pool.connect(), events: DatabaseRealtimeEvent[] = [];
    let received!: () => void;
    const committed = new Promise<void>(resolve => { received = resolve; });
    const onNotification = (notification: { channel: string; payload?: string }) => {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (parsed.ok && parsed.event.type === "chat.moderation.investigator_withdrawn") { events.push(parsed.event); if (parsed.event.userId === owner.userId) received(); }
    };
    listener.on("notification", onNotification);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await listener.query("LISTEN tutorseekers_realtime");
      const report = { category: "scams" as const, information: "An independent fictional report creates a conflict.", clientReportId: randomUUID() };
      const receipt = await moderation.report(o, { roomId: room.id, messageId: message.id, context: ownerContext, report }); assert(!receipt.idempotent);
      await Promise.race([committed, new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("The committed targeted withdrawal was not delivered.")), 5_000); })]);
      if (deadline) clearTimeout(deadline); deadline = undefined;
      assert.equal(events.length, 1);
      assert.deepEqual(Object.keys(events[0]).sort(), ["eventId", "occurredAt", "type", "userId", "version"]); assert.equal((events[0] as { userId: string }).userId, owner.userId);
      await assert.rejects(moderation.getCase(o, { caseId: id }));
      const ownReset = await store.targets({ messages: [], cases: [], withdrawals: [], rooms: [], users: [], withdrawnUsers: [owner.userId] }, users, sessions);
      assert.deepEqual(ids(ownReset.investigators), [owner.userId]); assert(ownReset.investigators[0].reset); assert.deepEqual(ownReset.investigators[0].sessionIds, [owner.sessionId]);
      assert.deepEqual(ownReset.investigators[0].roomIds, []); assert.deepEqual(ownReset.investigators[0].caseIds, []);
      assert((await moderation.report(o, { roomId: room.id, messageId: message.id, context: ownerContext, report })).idempotent);
      await listener.query("SELECT 1"); assert.equal(events.length, 1, "An idempotent retry must not broadcast further activity.");
      const transaction = await f.pool.connect();
      try { await transaction.query("BEGIN"); await publishRealtimeEvent(transaction, { type: "chat.moderation.investigator_withdrawn", userId: owner.userId }); await transaction.query("ROLLBACK"); }
      finally { transaction.release(); }
      await listener.query("SELECT 1"); assert.equal(events.length, 1, "A rolled-back report transaction must not disclose an event.");
    } finally { if (deadline) clearTimeout(deadline); listener.off("notification", onNotification); await listener.query("UNLISTEN tutorseekers_realtime"); listener.release(); }
  });
  await t.test("promotion of an existing ordinary case author withdraws current lower investigator metadata without exposing protected cases", async () => {
    const message = (await core.persistMessage(a, { roomId: room.id, expectedGeneration: "0", body: "A fictional ordinary case whose author's current hierarchy later increases." })).message;
    await moderation.report(r, { roomId: room.id, messageId: message.id, context, report: { category: "spam", information: "An ordinary fictional author-authority regression.", clientReportId: randomUUID() } });
    const id = (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "messageId"=$1', [message.id])).rows[0].id;
    assert.deepEqual(ids(await audience(id)), [owner.userId, late.userId, admin.userId].sort());
    assert.deepEqual((await store.targets({ messages: [], cases: [], withdrawals: [], rooms: [], users: [author.userId] }, users, sessions)).investigators, [], "An ordinary author's unrelated account signal must not disclose activity to investigators.");
    const detail = await moderation.getCase(o, { caseId: id });
    await moderation.inspect(o, { caseId: id, revision: detail.case.revision, reason: "A legitimate existing lower-authority inspection." });
    await f.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [author.userId]);
    const affected = await store.targets({ messages: [], cases: [], withdrawals: [], rooms: [], users: [author.userId] }, users, sessions);
    assert.deepEqual(ids(affected.investigators), [owner.userId, late.userId].sort()); assert(affected.investigators.every(row => row.reset));
    assert(affected.investigators.every(row => row.roomIds.length === 0 && row.caseIds.length === 0 && row.authorUserIds.length === 0), "Account-driven withdrawals do not retain unbounded authored-case dependency lists.");
    assert.deepEqual(ids(await audience(id)), [admin.userId]); await assert.rejects(moderation.getCase(o, { caseId: id }));
    await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [author.userId]);
    await core.changeMembership(o, { roomId: room.id, userId: author.userId, expectedGeneration: "0", expectedVersion: "0", membershipRole: "moderator" });
    const peerChanged = await store.targets({ messages: [], cases: [], withdrawals: [], rooms: [], users: [author.userId] }, users, sessions);
    assert.deepEqual(ids(peerChanged.investigators), [late.userId]); assert(peerChanged.investigators[0].reset);
    assert.deepEqual(ids(await audience(id)), [owner.userId, admin.userId].sort());
  });
  await t.test("ordinary hints and unrelated membership churn prune historical cases before connected-viewer work", async () => {
    const source = await seedChatMember(f.pool), sourceActor = await chatActorFor(source), cohort = [];
    for (let index = 0; index < 50; index++) cohort.push(await seedChatMember(f.pool));
    const targetRoom = await core.createTutorRoom(o, { name: "Fictional bounded audience plan regression", status: "active", visibility: "public", maxMembers: 100 });
    await core.joinRoom(sourceActor, { roomId: targetRoom.id }); await core.joinRoom(r, { roomId: targetRoom.id });
    await f.pool.query(`INSERT INTO chat_room_member("roomId","identityId","membershipRole") SELECT $1,identity,'moderator' FROM unnest($2::uuid[]) member(identity)`, [targetRoom.id, cohort.map(member => member.identityId)]);
    await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") SELECT $1,$2,0,'A fictional immutable plan regression body.',gen_random_uuid() FROM generate_series(1,200) series(sequence) ORDER BY series.sequence`, [targetRoom.id, source.identityId]);
    await f.pool.query(`INSERT INTO chat_room_moderation_case("messageId","roomId",category) SELECT id,"roomId",'harassment' FROM chat_room_message WHERE "roomId"=$1`, [targetRoom.id]);
    await f.pool.query(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") SELECT id,"messageId",$2,'harassment','A fictional plan regression report.',gen_random_uuid(),repeat('a',64) FROM chat_room_moderation_case WHERE "roomId"=$1`, [targetRoom.id, reporter.identityId]);
    await f.pool.query('UPDATE chat_room_moderation_case SET "reportCount"=1 WHERE "roomId"=$1', [targetRoom.id]);
    await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"resultingStatus","reasonCode") SELECT c.id,c."roomId",c."messageId",report.id,$2,'room_member','report_submitted','open','report' FROM chat_room_moderation_case c JOIN chat_room_message_report report ON report."caseId"=c.id WHERE c."roomId"=$1`, [targetRoom.id, reporter.identityId]);
    await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","actorIdentityId",authority,kind,"previousStatus","resultingStatus","reasonCode","protectedText") SELECT id,"roomId","messageId",$2,'room_moderator','evidence_inspected','open','open','inspection','A valid fictional current investigator inspection.' FROM chat_room_moderation_case WHERE "roomId"=$1`, [targetRoom.id, cohort[0].identityId]);
    for (const table of ["user", "session", "chat_room_member", "chat_room_message", "chat_room_moderation_case", "chat_room_message_report", "chat_room_moderation_action"]) await f.pool.query(`ANALYZE "${table}"`);
    const caseId = (await f.pool.query<{ id: string }>('SELECT id FROM chat_room_moderation_case WHERE "roomId"=$1 ORDER BY id LIMIT 1', [targetRoom.id])).rows[0].id;
    let captured: { text: string; values: unknown[] } | undefined;
    const observed = { connect: async () => {
      const client = await f.pool.connect(); return new Proxy(client, { get(target, property) {
        if (property === "query") return (text: string, values: unknown[]) => { captured = { text, values }; return target.query(text, values); };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      } });
    } } as Pick<Pool, "connect">;
    const current = createRoomModerationStore(observed), cohortUsers = cohort.map(member => member.userId), cohortSessions = cohort.map(member => member.sessionId);
    const tupleWork = (node: Record<string, unknown>): number => {
      const rows = (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Join Filter"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)) * Number(node["Actual Loops"] ?? 0);
      return rows + (Array.isArray(node.Plans) ? node.Plans.reduce((sum: number, child: Record<string, unknown>) => sum + tupleWork(child), 0) : 0);
    };
    for (const lane of ["ordinary", "unrelated", "inspector"] as const) {
      const result = await current.targets({ messages: [], cases: lane === "ordinary" ? [caseId] : [], withdrawals: [], rooms: [], users: lane === "unrelated" ? [late.userId] : lane === "inspector" ? [cohort[0].userId] : [] }, cohortUsers, cohortSessions);
      assert.deepEqual(new Set(result.investigators.map(row => row.userId)), new Set(lane === "ordinary" ? cohortUsers : lane === "inspector" ? [cohort[0].userId] : []));
      assert(captured); const plan = (await f.pool.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${captured.text}`, captured.values)).rows[0]["QUERY PLAN"][0].Plan;
      // Count visited and rejected tuples across every operator, rather than
      // depending on one planner shape or a machine-specific wall-clock cap.
      const fullHistoryProduct = cohort.length * 200;
      const work = tupleWork(plan); assert(work < fullHistoryProduct, `${lane} targeting examined ${work} tuples, exceeding the ${fullHistoryProduct}-tuple history/viewer product.`);
    }
  });
  await t.test("a short-lived device never shortens another valid device's moderation publication lease", async () => {
    const longSession = randomUUID();
    await f.pool.query('UPDATE "session" SET "expiresAt"=clock_timestamp()+interval \'8 seconds\' WHERE id=$1', [owner.sessionId]);
    await f.pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval '4 hours',clock_timestamp())`, [longSession, owner.userId, randomUUID()]);
    const account = await chatActorFor(admin), current = await moderation.getCase(account, { caseId: first });
    await moderation.act(account, { caseId: first, input: { action: "remove", revision: current.case.revision, clientActionId: randomUUID(), reason: "A fictional two-device publication lease regression." } });
    const scoped = await store.targets({ messages: [original.id], cases: [], withdrawals: [], rooms: [], users: [], withdrawnUsers: [owner.userId] }, [owner.userId], [owner.sessionId, longSession]);
    assert.equal(scoped.messages.length, 1); assert.equal(scoped.investigators.length, 1);
    for (const target of [scoped.messages[0], scoped.investigators[0]]) { assert.deepEqual(new Set(target.sessionIds), new Set([owner.sessionId, longSession])); assert(target.expiresAt > Date.now() + 15_000, "The longer live session must retain the finite publication lease."); }
  });
});
