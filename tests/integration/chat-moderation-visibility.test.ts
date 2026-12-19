import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomGroupNotificationStore } from "../../realtime/src/notifications/room-group-store";
import { createRoomModerationStore } from "../../realtime/src/notifications/room-moderation-store";
import { createRoomNotificationStore } from "../../realtime/src/notifications/room-store";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { ChatRoomError } from "../../src/lib/chat-rooms/types";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository";
import { unreadRoomsPageSql, unreadSummarySql } from "../../src/lib/chat-rooms/unread-sql";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember } from "../chat-test-helpers";

const secret = "moderation-visibility-isolated-regression-secret";
const placeholder = "This message has been removed by a moderator.";
const denied = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);

test("moderation governs every ordinary retrieval, unread and notification path while originals stay immutable", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), history = createRoomMessageRepository(f.pool, { secret });
  const unread = createRoomUnreadRepository(f.pool, { secret }), moderation = createRoomModerationRepository(f.pool, { secret, enabled: true });
  const notification = createRoomGroupNotificationStore(f.pool), live = createRoomNotificationStore(f.pool), changes = createRoomModerationStore(f.pool);
  const administrator = await seedChatMember(f.pool, { role: "admin", noProfile: true }), viewer = await seedChatMember(f.pool), author = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
  const a = await chatActorFor(administrator), v = await chatActorFor(viewer), p = await chatActorFor(author), x = await chatActorFor(outsider);
  let ordinal = 0;
  const make = async () => {
    const room = await core.createPlatformRoom(a, { name: `Fictional moderation visibility ${++ordinal}`, visibility: "public", status: "active" });
    await core.joinRoom(v, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id });
    const context = (await history.openShell(v, { roomId: room.id })).context;
    return { roomId: room.id, context };
  };
  const report = async (roomId: string, context: string, messageId: string) => {
    await moderation.report(v, { roomId, messageId, context, report: { category: "harassment", information: "A fictional visibility regression report.", clientReportId: randomUUID() } });
    const c = (await moderation.queue(a, { roomId })).items.find(item => item.messageId === messageId); assert(c); return c.id;
  };
  const act = async (caseId: string, action: "remove" | "restore") => {
    const current = await moderation.getCase(a, { caseId });
    return moderation.act(a, { caseId, input: { action, revision: current.case.revision, clientActionId: randomUUID(), reason: "A documented fictional visibility regression decision." } });
  };

  await t.test("raw history, opaque older/newer pages, reconciliation, authority and author retry all mask the body", async () => {
    const s = await make(), saved = [];
    for (let n = 1; n <= 5; n++) saved.push((await core.persistMessage(p, { roomId: s.roomId, expectedGeneration: "0", body: `An immutable fictional explanation ${n}.`, clientMessageId: randomUUID() })).message);
    const target = saved[1], initial = await history.read(v, { ...s, limit: 2 }); assert.deepEqual(initial.items.map(item => item.id), saved.slice(3).map(item => item.id));
    const caseId = await report(s.roomId, s.context, target.id); await act(caseId, "remove");
    assert.equal((await f.pool.query('SELECT body FROM chat_room_message WHERE id=$1', [target.id])).rows[0].body, target.body);
    await assert.rejects(f.pool.query('UPDATE chat_room_message SET body=$2 WHERE id=$1', [target.id, "A forbidden immutable rewrite."]), error => typeof error === "object" && error !== null && "code" in error && String(error.code).startsWith("23"));
    await assert.rejects(f.pool.query('DELETE FROM chat_room_message WHERE id=$1', [target.id]), error => typeof error === "object" && error !== null && "code" in error && String(error.code).startsWith("23"));
    const raw = await core.listMessages(v, { roomId: s.roomId, expectedGeneration: "0", limit: 10 });
    const removed = raw.items.find(item => item.id === target.id); assert(removed); assert.equal(removed.body, placeholder); assert.equal(removed.removed, true); assert(!JSON.stringify(raw).includes(target.body));
    const older = await history.read(v, { ...s, before: initial.olderCursor!, limit: 2 }); assert(older.items.some(item => item.id === target.id && item.body === placeholder));
    const newer = await history.read(v, { ...s, after: older.rangeAfterCursor!, limit: 10 }); assert(!JSON.stringify(newer).includes(target.body));
    const reconciled = await history.reconcile(v, { ...s, ids: saved.map(item => item.id), after: initial.newerCursor!, visibilityKey: initial.visibilityKey });
    assert(!JSON.stringify(reconciled).includes(target.body)); assert(reconciled.updatedMessages?.some(item => item.id === target.id && item.removed && item.body === placeholder));
    const authority = await history.validateVisible(v, { ...s, ids: [target.id] }); assert(!JSON.stringify(authority).includes(target.body)); assert(authority.updatedMessages?.some(item => item.id === target.id && item.body === placeholder));
    const retry = await core.persistMessage(p, { roomId: s.roomId, expectedGeneration: "0", body: target.body, clientMessageId: target.clientMessageId! }); assert(retry.idempotent); assert.equal(retry.message.body, placeholder);
    const authorContext = (await history.openShell(p, { roomId: s.roomId })).context;
    const projectedRetry = await history.send(p, { roomId: s.roomId, context: authorContext, body: target.body, clientMessageId: target.clientMessageId! }); assert(projectedRetry.idempotent); assert.equal(projectedRetry.message.body, placeholder);
  });

  await t.test("removal adjusts every unread projection, stale mark-all conflicts and visible peers bridge the removed gap", async () => {
    const s = await make(), saved = [];
    for (let n = 1; n <= 5; n++) saved.push((await core.persistMessage(p, { roomId: s.roomId, expectedGeneration: "0", body: `A fictional eligible unread explanation ${n}.` })).message);
    const before = await unread.get(v, s); assert.equal(before.count, "5");
    const caseId = await report(s.roomId, s.context, saved[1].id); await act(caseId, "remove");
    assert.equal(ownChatMembership(await core.getMembership(v, { roomId: s.roomId })).lastReadSequence, "0");
    const after = await unread.get(v, s); assert.equal(after.count, "4"); assert.equal(after.firstUnreadMessageId, saved[0].id);
    assert.equal((await unread.summary(v, { roomIds: [s.roomId] })).rooms.find(item => item.roomId === s.roomId)?.count, "4");
    assert.equal((await unread.list(v)).items.find(item => item.roomId === s.roomId)?.count, "4");
    await assert.rejects(unread.advance(v, { ...s, markAll: before.readToken! }), denied("CONFLICT"));
    await assert.rejects(unread.advance(v, { ...s, ids: [saved[1].id] }), denied("INVALID_INPUT"));
    const remaining = saved.filter((_, index) => index !== 1).map(item => item.id), read = await unread.advance(v, { ...s, ids: remaining }); assert.equal(read.count, "0");
    const cursor = ownChatMembership(await core.getMembership(v, { roomId: s.roomId })).lastReadSequence; assert.equal(cursor, "5");
    await act(caseId, "restore"); assert.equal((await unread.get(v, s)).count, "0"); assert.equal(ownChatMembership(await core.getMembership(v, { roomId: s.roomId })).lastReadSequence, cursor);
  });

  await t.test("removed targets remain eligible for private withdrawal, and restoration never bypasses current blocking or becomes a new alert", async () => {
    const s = await make(), message = (await core.persistMessage(p, { roomId: s.roomId, expectedGeneration: "0", body: "A fictional newly created notification target." })).message;
    assert.equal((await notification.recipients([message.id], [viewer.userId], [viewer.sessionId])).length, 1);
    const caseId = await report(s.roomId, s.context, message.id); await act(caseId, "remove");
    assert.deepEqual(await notification.recipients([message.id], [viewer.userId], [viewer.sessionId]), []);
    // This is an authoritative-count invalidation, not a new-message alert.
    // Original visibility must still target a reader whose last unread was
    // removed, otherwise the badge could never reconcile down to zero.
    assert.deepEqual(await live.unreadRecipients({ messages: [message.id], rooms: [], users: [] }, [viewer.userId]), [{ userId: viewer.userId, reset: false }]);
    const target = await changes.targets({ messages: [message.id], cases: [], withdrawals: [], rooms: [], users: [] }, [viewer.userId], [viewer.sessionId]);
    assert.equal(target.messages.length, 1); assert.equal(target.messages[0].removed, true); assert(!JSON.stringify(target).includes(message.body));
    await f.pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2)', [viewer.identityId, author.identityId]);
    assert.equal((await history.read(v, s)).items.length, 0);
    assert.deepEqual(await live.unreadRecipients({ messages: [message.id], rooms: [], users: [] }, [viewer.userId]), []);
    assert.equal((await changes.targets({ messages: [message.id], cases: [], withdrawals: [], rooms: [], users: [] }, [viewer.userId], [viewer.sessionId])).messages.length, 0);
    await act(caseId, "restore");
    assert.deepEqual((await history.read(v, s)).items, []);
    assert.equal((await unread.get(v, s)).count, "0");
    assert.deepEqual(await notification.recipients([message.id], [viewer.userId], [viewer.sessionId]), []);
    assert.equal((await changes.targets({ messages: [message.id], cases: [], withdrawals: [], rooms: [], users: [] }, [viewer.userId], [viewer.sessionId])).messages.length, 0);
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [viewer.identityId, author.identityId]);
    assert.equal((await history.read(v, s)).items.find(item => item.id === message.id)?.body, message.body);
    assert.deepEqual(await notification.recipients([message.id], [viewer.userId], [viewer.sessionId]), []);
  });

  await t.test("new admission boundaries never gain placeholders and retired authors retain protected removal evidence", async () => {
    const s = await make(), retiring = await seedChatMember(f.pool), r = await chatActorFor(retiring); await core.joinRoom(r, { roomId: s.roomId });
    const message = (await core.persistMessage(r, { roomId: s.roomId, expectedGeneration: "0", body: "A fictional retained author evidence target." })).message;
    const caseId = await report(s.roomId, s.context, message.id); await act(caseId, "remove");
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [retiring.userId]);
    const page = await history.read(v, s); assert(page.items.some(item => item.id === message.id && item.removed && item.body === placeholder));
    const detail = await moderation.getCase(a, { caseId }), inspected = await moderation.inspect(a, { caseId, revision: detail.case.revision, reason: "A current audited investigation preserves retired author evidence." }); assert.equal(inspected.message.body, message.body);
    await core.joinRoom(x, { roomId: s.roomId }); const freshContext = (await history.openShell(x, { roomId: s.roomId })).context;
    assert.deepEqual((await history.read(x, { roomId: s.roomId, context: freshContext })).items, []);
    await act(caseId, "restore"); assert.deepEqual((await history.read(x, { roomId: s.roomId, context: freshContext })).items, []);
    assert.equal((await history.read(v, s)).items.find(item => item.id === message.id)?.body, message.body);
  });

  await t.test("large removed-message sets preserve exact unread counts without a message-by-removal scan", async () => {
    const s = await make(), messageCount = 5000, removedCount = 1000;
    for (let first = 1; first <= messageCount; first += 500) await f.pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId")
      SELECT $1,$2,0,'A fictional immutable unread scale regression.',gen_random_uuid() FROM generate_series($3::int,$4::int) AS series(sequence) ORDER BY series.sequence`, [s.roomId, author.identityId, first, first + 499]);
    await f.pool.query(`INSERT INTO chat_room_moderation_case("messageId","roomId",category,"reportCount") SELECT id,"roomId",'harassment',1 FROM chat_room_message WHERE "roomId"=$1 AND "messageSequence"%5=0 ORDER BY "messageSequence"`, [s.roomId]);
    await f.pool.query(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") SELECT id,"messageId",$2,'harassment','A fictional scale report.',gen_random_uuid(),repeat('b',64) FROM chat_room_moderation_case WHERE "roomId"=$1`, [s.roomId, viewer.identityId]);
    await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"resultingStatus","reasonCode") SELECT c.id,c."roomId",c."messageId",report.id,$2,'room_member','report_submitted','open','report' FROM chat_room_moderation_case c JOIN chat_room_message_report report ON report."caseId"=c.id WHERE c."roomId"=$1`, [s.roomId, viewer.identityId]);
    await f.pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","actorIdentityId",authority,kind,"previousStatus","resultingStatus","reasonCode","protectedText") SELECT id,"roomId","messageId",$2,'platform_admin','message_removed','open','resolved_removed','removal','A documented fictional scale decision.' FROM chat_room_moderation_case WHERE "roomId"=$1`, [s.roomId, administrator.identityId]);
    await f.pool.query(`INSERT INTO chat_room_message_moderation("messageId","roomId",removed,"removalAuthority","removalActionId","lastActionId") SELECT c."messageId",c."roomId",true,'platform_admin',action.id,action.id FROM chat_room_moderation_case c JOIN chat_room_moderation_action action ON action."caseId"=c.id AND action.kind='message_removed' WHERE c."roomId"=$1`, [s.roomId]);
    await f.pool.query(`UPDATE chat_room_moderation_case SET status='resolved_removed' WHERE "roomId"=$1`, [s.roomId]);
    await f.pool.query(`UPDATE chat_room_message_report SET active=false WHERE "caseId" IN(SELECT id FROM chat_room_moderation_case WHERE "roomId"=$1)`, [s.roomId]);
    // Newly committed removals must remain efficient before background
    // statistics maintenance, as well as after it.
    for (const table of ["chat_room_message", "chat_room_member"]) await f.pool.query(`ANALYZE ${table}`);
    assert.equal((await unread.summary(v, { roomIds: [s.roomId] })).rooms.find(room => room.roomId === s.roomId)?.count, String(messageCount - removedCount));
    assert.equal((await unread.list(v)).items.find(room => room.roomId === s.roomId)?.count, String(messageCount - removedCount));
    const tupleWork = (node: Record<string, unknown>): number => {
      const rows = (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Join Filter"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)) * Number(node["Actual Loops"] ?? 0);
      return rows + (Array.isArray(node.Plans) ? node.Plans.reduce((sum: number, child: Record<string, unknown>) => sum + tupleWork(child), 0) : 0);
    };
    for (const [label, sql, parameters] of [["summary", unreadSummarySql, [viewer.userId, [s.roomId]]], ["list", unreadRoomsPageSql, [viewer.userId, null]]] as const) {
      const plan = (await f.pool.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${sql}`, [...parameters])).rows[0]["QUERY PLAN"][0].Plan;
      const work = tupleWork(plan), budget = 40 * (messageCount + removedCount);
      assert(work < budget, `${label} examined ${work} tuples, exceeding the ${budget}-tuple linear-work allowance.`);
    }
    await f.pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2)', [author.identityId, viewer.identityId]);
    assert.equal((await unread.summary(v, { roomIds: [s.roomId] })).rooms.find(room => room.roomId === s.roomId)?.count, "0");
    assert(!(await unread.list(v)).items.some(room => room.roomId === s.roomId));
  });
});
