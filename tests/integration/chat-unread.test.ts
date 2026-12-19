import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository.js";
import { advanceRoomReadInTransaction, createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createRoomNotificationStore } from "../../realtime/src/notifications/room-store.js";
import { blockedRoomIdentitiesSql, unblockedRoomIdentitySql } from "../../shared/server/room-read-access-sql.js";
import { unreadSummarySql } from "../../src/lib/chat-rooms/unread-sql.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { canReadRoomMessages } from "../../src/lib/chat-rooms/permissions.js";
import { withChatRoomTransaction } from "../../src/lib/chat-rooms/transactions.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createPerformanceQueryCapture } from "../../benchmarks/performance/sql-plans.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const secret = "chat-unread-disposable-integration-secret-32";
const denied = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);

test("durable group unread aggregation, visible-prefix advancement and secure membership recovery", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), history = createRoomMessageRepository(f.pool, { secret });
  const unread = createRoomUnreadRepository(f.pool, { secret }), privateMessages = createMessagingRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), viewer = await seedChatMember(f.pool), peer = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), stranger = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), v = await chatActorFor(viewer), p = await chatActorFor(peer), a = await chatActorFor(admin), x = await chatActorFor(stranger);
  let ordinal = 0;
  const make = async () => {
    const room = await core.createTutorRoom(o, { name: `Unread isolated room ${++ordinal}`, visibility: "public", status: "active" });
    const membership = await core.joinRoom(v, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id });
    const shell = await history.openShell(v, { roomId: room.id });
    return { room, membership, context: shell.context, roomId: room.id };
  };
  const post = (roomId: string, actor = o, body = "Fictional unread contribution") => core.persistMessage(actor, { roomId, expectedGeneration: "0", body });
  const get = (s: Awaited<ReturnType<typeof make>>) => unread.get(v, { roomId: s.roomId, context: s.context });
  const own = (roomId: string) => core.getMembership(v, { roomId }).then(ownChatMembership);

  await t.test("zero, own sends, incoming sends and explicit visible-prefix reads use persisted state", async () => {
    const s = await make(); assert.equal((await get(s)).count, "0");
    await post(s.roomId, v); assert.equal((await get(s)).count, "0");
    const first = await post(s.roomId), second = await post(s.roomId, p);
    const current = await get(s); assert.equal(current.count, "2"); assert.equal(current.firstUnreadMessageId, first.message.id);
    assert.equal((await own(s.roomId)).lastReadSequence, "0", "Neither history nor unread retrieval marks anything read.");
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [first.message.id] })).count, "1");
    assert.equal((await own(s.roomId)).lastReadSequence, first.message.messageSequence);
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [second.message.id] })).count, "0");
  });
  await t.test("global totals cover rooms outside the requested subset without another-account state", async () => {
    const s = await make(), another = await make(), before = await unread.summary(v);
    await post(s.roomId); await post(another.roomId); await post(another.roomId, p);
    const summary = await unread.summary(v, { roomIds: [s.roomId, randomUUID()] });
    assert.equal(BigInt(summary.total), BigInt(before.total) + BigInt(3));
    assert.deepEqual(summary.rooms, [{ roomId: s.roomId, count: "1" }]);
    assert.equal(BigInt(summary.unreadRooms), BigInt(before.unreadRooms) + BigInt(2));
    assert.deepEqual((await unread.summary(x, { roomIds: [s.roomId] })).rooms, []);
    assert.equal((await unread.summary(x)).total, "0");
    await assert.rejects(unread.get(x, { roomId: s.roomId, context: s.context }), denied());
    await assert.rejects(unread.summary(a), denied("NOT_AUTHORIZED"));
  });
  await t.test("a backlog larger than one history page starts at the first unread and cannot skip unseen peers", async () => {
    const s = await make(), saved = [];
    for (let index = 0; index < 125; index++) saved.push((await post(s.roomId)).message);
    const state = await get(s), firstPage = await history.read(v, { roomId: s.roomId, context: s.context, after: state.firstUnreadCursor! });
    assert.equal(firstPage.items[0].id, saved[0].id); assert.equal(firstPage.items.length, 50); assert(firstPage.hasMoreNewer);
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved[70].id] }), denied("CONFLICT"));
    assert.equal((await get(s)).count, "125");
    const five = saved.slice(0, 5).map(message => message.id);
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, ids: five })).count, "120");
    const restored = await createRoomUnreadRepository(f.pool, { secret }).get(v, { roomId: s.roomId, context: s.context });
    assert.equal(restored.count, "120"); assert.equal(restored.firstUnreadMessageId, saved[5].id);
    const remainder = await history.read(v, { roomId: s.roomId, context: s.context, after: restored.firstUnreadCursor! });
    assert.equal(remainder.items[0].id, saved[5].id);
  });
  await t.test("an outgoing message never implicitly bridges earlier unread incoming messages", async () => {
    const s = await make(), first = await post(s.roomId), ownPost = await post(s.roomId, v);
    assert.equal((await get(s)).count, "1"); assert.equal((await own(s.roomId)).lastReadSequence, "0");
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [ownPost.message.id] }), denied("INVALID_INPUT"));
    assert.equal((await get(s)).firstUnreadMessageId, first.message.id);
  });
  await t.test("mark all uses its authoritative snapshot and preserves concurrently newer messages and other rooms", async () => {
    const s = await make(), other = await make(); await post(s.roomId); await post(other.roomId);
    const snapshot = await get(s), newer = await post(s.roomId, p);
    const updated = await unread.advance(v, { roomId: s.roomId, context: s.context, markAll: snapshot.readToken! });
    assert.equal(updated.count, "1"); assert.equal(updated.firstUnreadMessageId, newer.message.id); assert.equal((await get(other)).count, "1");
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, markAll: snapshot.readToken! })).count, "1", "Repeated exact snapshot stays idempotent.");
  });
  await t.test("concurrent same-account reads on independent devices retain the highest committed valid cursor", async () => {
    const s = await make(), first = await post(s.roomId), second = await post(s.roomId), last = await post(s.roomId);
    const secondRepository = createRoomUnreadRepository(f.pool, { secret });
    await Promise.all([
      unread.advance(v, { roomId: s.roomId, context: s.context, ids: [first.message.id] }),
      secondRepository.advance(v, { roomId: s.roomId, context: s.context, ids: [first.message.id, second.message.id, last.message.id] }),
    ]);
    const stored = await own(s.roomId); assert.equal(stored.lastReadSequence, last.message.messageSequence);
    const beforeAt = stored.lastReadAt;
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [first.message.id] })).count, "0");
    const after = await own(s.roomId); assert.equal(after.lastReadSequence, stored.lastReadSequence); assert.equal(after.lastReadAt, beforeAt);
    assert.equal((await get(s)).count, "0");
  });
  for (const direction of ["viewer blocks peer", "peer blocks viewer"] as const) await t.test(direction + " shares canonical history filtering, including unblock cursor semantics", async () => {
    const s = await make(), hiddenFirst = await post(s.roomId, p), visible = await post(s.roomId), hiddenLater = await post(s.roomId, p);
    const blocker = direction === "viewer blocks peer" ? v : p, blocked = direction === "viewer blocks peer" ? peer.userId : viewer.userId;
    await privateMessages.blockUser(blocker, blocked);
    try {
      const state = await get(s); assert.equal(state.count, "1"); assert.equal(state.firstUnreadMessageId, visible.message.id);
      assert.deepEqual((await history.open(v, { roomId: s.roomId })).page.items.map(message => message.id), [visible.message.id]);
      await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [hiddenFirst.message.id] }), denied("INVALID_INPUT"));
      assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [visible.message.id] })).count, "0");
      await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [hiddenFirst.message.id] }), denied("INVALID_INPUT"));
    } finally { await privateMessages.unblockUser(blocker, blocked); }
    const restored = await get(s); assert.equal(restored.count, "1"); assert.equal(restored.firstUnreadMessageId, hiddenLater.message.id);
  });
  await t.test("a visibility change retires mark-all snapshots without disclosing hidden targets", async () => {
    const s = await make(); await post(s.roomId); await post(s.roomId, p); const snapshot = await get(s);
    await privateMessages.blockUser(v, peer.userId);
    try { await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, markAll: snapshot.readToken! }), denied("CONFLICT")); assert.equal((await own(s.roomId)).lastReadSequence, "0"); }
    finally { await privateMessages.unblockUser(v, peer.userId); }
  });
  await t.test("precomputed bilateral block sets preserve empty, duplicate-edge and NULL-candidate history semantics", async () => {
    const query = `WITH current_blocks AS MATERIALIZED (${blockedRoomIdentitiesSql("$1::uuid")})
      SELECT candidate AS "identityId",${unblockedRoomIdentitySql("candidate", "$1::uuid")} AS ordinary,
        ${unblockedRoomIdentitySql("candidate", "$1::uuid", "current_blocks")} AS materialized
      FROM unnest($2::uuid[]) AS candidate`;
    const candidates = [peer.identityId, owner.identityId, viewer.identityId, null];
    const empty = (await f.pool.query<{ identityId: string | null; ordinary: boolean; materialized: boolean }>(query, [viewer.identityId, candidates])).rows;
    assert(empty.every(row => row.ordinary && row.materialized));
    await privateMessages.blockUser(v, peer.userId); await privateMessages.blockUser(p, viewer.userId);
    try {
      const rows = (await f.pool.query<{ identityId: string | null; ordinary: boolean; materialized: boolean }>(query, [viewer.identityId, candidates])).rows;
      for (const row of rows) { const expected = row.identityId !== peer.identityId; assert.equal(row.ordinary, expected); assert.equal(row.materialized, expected); }
      const noViewer = (await f.pool.query<{ ordinary: boolean; materialized: boolean }>(query, [null, candidates])).rows;
      assert(noViewer.every(row => row.ordinary && row.materialized));
    } finally { await privateMessages.unblockUser(v, peer.userId); await privateMessages.unblockUser(p, viewer.userId); }
  });
  await t.test("actual unread query plans scan the canonical block table once while counting eligible messages exactly", async t => {
    const s = await make();
    for (let index = 0; index < 20; index++) { await post(s.roomId); await post(s.roomId, p); }
    await privateMessages.blockUser(v, peer.userId);
    try {
      await f.pool.query("ANALYZE user_block");
      assert.equal((await get(s)).count, "20");
      assert.equal((await history.read(v, { roomId: s.roomId, context: s.context })).items.length, 20);
      const actual = (await f.pool.query<{ rooms: readonly { roomId: string; count: string }[] }>(unreadSummarySql, [viewer.userId, [s.roomId]])).rows[0];
      assert.deepEqual(actual.rooms, [{ roomId: s.roomId, count: "20" }]);
      type PlanNode = { "Node Type": string; "Relation Name"?: string; "CTE Name"?: string; "Actual Loops": number; "Actual Rows": number; Plans?: readonly PlanNode[] };
      const result = (await f.pool.query<{ "QUERY PLAN": readonly { Plan: PlanNode; "Execution Time": number }[] }>(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${unreadSummarySql}`, [viewer.userId, [s.roomId]])).rows[0]["QUERY PLAN"][0];
      const nodes: PlanNode[] = [];
      const visit = (node: PlanNode) => { nodes.push(node); for (const child of node.Plans ?? []) visit(child); };
      visit(result.Plan);
      const blockScans = nodes.filter(node => node["Relation Name"] === "user_block");
      assert(blockScans.some(node => node["Actual Loops"] === 1), "The populated canonical block relation must actually be read.");
      assert(blockScans.every(node => node["Actual Loops"] <= 1), "The block table must not be scanned once for every unread message.");
      t.diagnostic(JSON.stringify({ kind: "unread-canonical-block-plan", statementSha256: createHash("sha256").update(unreadSummarySql).digest("hex"), executionMs: result["Execution Time"],
        eligibleRoomMessages: 20, blockedRoomMessages: 20,
        blockScans: blockScans.map(node => ({ node: node["Node Type"], loops: node["Actual Loops"], rows: node["Actual Rows"] })),
        retainedBlockScans: nodes.filter(node => node["CTE Name"] === "unread_blocked").map(node => ({ node: node["Node Type"], loops: node["Actual Loops"], rows: node["Actual Rows"] })) }));
    } finally { await privateMessages.unblockUser(v, peer.userId); }
  });
  await t.test("BIGINT positions and sequence gaps contribute exact message counts without leaking positions", async () => {
    const s = await make(); await post(s.roomId);
    await f.pool.query('UPDATE chat_room SET "nextMessageSequence"=9007199254740993 WHERE id=$1', [s.roomId]);
    const last = await post(s.roomId), state = await get(s); assert.equal(state.count, "2");
    assert(!JSON.stringify(state).includes("9007199254740993"));
    const advanced = await unread.advance(v, { roomId: s.roomId, context: s.context, markAll: state.readToken! }); assert.equal(advanced.count, "0");
    assert.equal((await own(s.roomId)).lastReadSequence, last.message.messageSequence); assert.equal(last.message.messageSequence, "9007199254740993");
    await assert.rejects(core.advanceRead(v, { roomId: s.roomId, expectedGeneration: s.membership.membershipGeneration, sequence: "9007199254740994" }), denied("INVALID_INPUT"));
  });
  await t.test("leaving removes counts and rejoining establishes a fresh boundary without historical backfill", async () => {
    const s = await make(); await post(s.roomId); const oldSnapshot = await get(s);
    const left = await core.leaveRoom(v, { roomId: s.roomId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: (await own(s.roomId)).version });
    assert.deepEqual((await unread.summary(v, { roomIds: [s.roomId] })).rooms, []);
    await post(s.roomId);
    const joined = await core.joinRoom(v, { roomId: s.roomId, expectedGeneration: left.membershipGeneration });
    await assert.rejects(get(s), denied("CONFLICT"));
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, markAll: oldSnapshot.readToken! }), denied("CONFLICT"));
    const current = await history.openShell(v, { roomId: s.roomId });
    assert.equal((await unread.get(v, { roomId: s.roomId, context: current.context })).count, "0");
    assert.equal(joined.historyStartSequence, "3"); assert.equal(joined.lastReadSequence, "2");
    const fresh = await post(s.roomId); const state = await unread.get(v, { roomId: s.roomId, context: current.context }); assert.equal(state.count, "1"); assert.equal(state.firstUnreadMessageId, fresh.message.id);
  });
  await t.test("role generation changes reject stale mutation contexts even within continuous admission", async () => {
    const s = await make(); await post(s.roomId); const snapshot = await get(s);
    await core.changeMembership(o, { roomId: s.roomId, userId: viewer.userId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version, membershipRole: "moderator" });
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, markAll: snapshot.readToken! }), denied("CONFLICT"));
    const current = await get(s);
    assert.equal(current.count, "1", "History-compatible metadata retrieval can retain a continuous admission.");
    assert.equal((await own(s.roomId)).lastReadSequence, "0");
    assert(current.readContext, "Current authority reissues the existing workspace context for exact-generation writes.");
    assert.equal((await unread.advance(v, { roomId: s.roomId, context: current.readContext, markAll: current.readToken! })).count, "0");
  });
  for (const status of ["locked", "archived", "suspended"] as const) await t.test(status + " follows canonical historical reading policy", async () => {
    const s = await make(); await post(s.roomId); await core.changeRoomStatus(a, { roomId: s.roomId, expectedVersion: s.room.version, status });
    const policy = await withChatRoomTransaction(f.pool, v, { roomId: s.roomId }, async tx => canReadRoomMessages(tx.context).allowed);
    const result = await unread.summary(v, { roomIds: [s.roomId] }); assert.equal(result.rooms.length === 1, policy);
    if (policy) { assert.equal((await get(s)).count, "1"); const state = await get(s); assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, markAll: state.readToken! })).count, "0"); }
    else await assert.rejects(get(s), denied());
  });
  for (const status of ["restricted", "removed", "banned"] as const) await t.test(status + " memberships cannot disclose or advance private unread state", async () => {
    const s = await make(); const saved = await post(s.roomId);
    await core.changeMembership(a, { roomId: s.roomId, userId: viewer.userId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version, membershipStatus: status });
    assert.deepEqual((await unread.summary(v, { roomIds: [s.roomId] })).rooms, []);
    await assert.rejects(get(s), denied()); await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved.message.id] }), denied());
  });
  await t.test("posting restrictions preserve historical unread permission without granting sending", async () => {
    const s = await make(); await post(s.roomId);
    const room = await core.getRoomForManagement(o, { roomId: s.roomId });
    await core.updateRoom(o, { roomId: s.roomId, expectedVersion: room.version, postingMode: "owner_only" });
    assert.equal((await get(s)).count, "1"); const state = await get(s); assert.equal((await unread.advance(v, { roomId: s.roomId, context: s.context, markAll: state.readToken! })).count, "0");
    await assert.rejects(post(s.roomId, v), denied());
  });
  await t.test("expiry and owner eligibility withdrawal remove summary entries and reject cursor operations", async () => {
    const s = await make(); const saved = await post(s.roomId);
    await f.pool.query(`UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval '1 millisecond' WHERE id=$1`, [s.roomId]);
    await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [s.roomId])).rows[0].expired, "Expiry must become current.");
    assert.deepEqual((await unread.summary(v, { roomIds: [s.roomId] })).rooms, []); await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved.message.id] }), denied());
    const another = await make(); await post(another.roomId);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["unverified", owner.userId]);
    try { assert.deepEqual((await unread.summary(v, { roomIds: [another.roomId] })).rooms, []); await assert.rejects(get(another), denied()); }
    finally { await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["verified", owner.userId]); }
  });
  for (const field of ["age", "unknown age", "messaging suspension", "account suspension", "expired session", "revoked session"] as const) await t.test(field + " fails closed for durable private unread state", async () => {
    const s = await make(); await post(s.roomId);
    const sessionSnapshot = (await f.pool.query<{ value: unknown }>('SELECT row_to_json(s) AS value FROM session s WHERE id=$1', [viewer.sessionId])).rows[0].value;
    if (field === "age" || field === "unknown age") await f.pool.query('UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', [field === "age" ? "under_18" : "unknown", viewer.userId]);
    else if (field === "messaging suspension") await f.pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["suspended", viewer.userId]);
    else if (field === "account suspension") await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [viewer.userId]);
    else if (field === "expired session") await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [viewer.sessionId]);
    else await f.pool.query('DELETE FROM session WHERE id=$1', [viewer.sessionId]);
    try { await assert.rejects(unread.summary(v), denied()); await assert.rejects(get(s), denied()); }
    finally {
      await f.pool.query('UPDATE messaging_profile SET "ageCategory"=$1,"messagingStatus"=$2 WHERE "userId"=$3', ["adult", "enabled", viewer.userId]);
      await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [viewer.userId]);
      await f.pool.query('INSERT INTO session SELECT * FROM json_populate_record(NULL::session,$1::json) ON CONFLICT (id) DO NOTHING', [JSON.stringify(sessionSnapshot)]);
      await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'1 day\' WHERE id=$1', [viewer.sessionId]);
    }
  });
  await t.test("mark-all capabilities cannot cross accounts, sessions, rooms or message cursor kinds", async () => {
    const s = await make(), another = await make(); const saved = await post(s.roomId), state = await get(s), peerShell = await history.openShell(p, { roomId: s.roomId });
    await assert.rejects(unread.advance(p, { roomId: s.roomId, context: peerShell.context, markAll: state.readToken! }), denied("CONFLICT"));
    await assert.rejects(unread.advance(v, { roomId: another.roomId, context: another.context, markAll: state.readToken! }), denied("CONFLICT"));
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, markAll: state.firstUnreadCursor! }), denied("CONFLICT"));
    const otherSessionId = randomUUID();
    await f.pool.query('INSERT INTO session (id,token,"expiresAt","updatedAt","userId") VALUES ($1,$2,clock_timestamp()+interval \'1 day\',clock_timestamp(),$3)', [otherSessionId, randomUUID(), viewer.userId]);
    const otherDevice = await chatActorFor({ userId: viewer.userId, sessionId: otherSessionId }), deviceShell = await history.openShell(otherDevice, { roomId: s.roomId });
    await assert.rejects(unread.advance(otherDevice, { roomId: s.roomId, context: deviceShell.context, markAll: state.readToken! }), denied("CONFLICT"));
    await assert.rejects(unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved.message.id, randomUUID()] }), denied("INVALID_INPUT"));
    assert.equal((await own(s.roomId)).lastReadSequence, "0");
  });
  await t.test("batched notification targeting retains a visible event before a blocked last event without hidden-only hints", async () => {
    const s = await make(), visible = await post(s.roomId), hidden = await post(s.roomId, p), ownPost = await post(s.roomId, v);
    const store = createRoomNotificationStore(f.pool);
    await privateMessages.blockUser(v, peer.userId);
    try {
      assert.deepEqual(await store.unreadRecipients({ messages: [visible.message.id, hidden.message.id], rooms: [], users: [] }, [viewer.userId]), [{ userId: viewer.userId, reset: false }]);
      assert.deepEqual(await store.unreadRecipients({ messages: [hidden.message.id], rooms: [], users: [] }, [viewer.userId]), []);
      assert.deepEqual(await store.unreadRecipients({ messages: [ownPost.message.id], rooms: [], users: [] }, [viewer.userId]), []);
      assert.deepEqual(await store.unreadRecipients({ messages: [visible.message.id], rooms: [], users: [] }, [stranger.userId, admin.userId]), []);
    } finally { await privateMessages.unblockUser(v, peer.userId); }
  });
  await t.test("security room hints include removed connected members only as generic reset targets", async () => {
    const s = await make(), saved = await post(s.roomId), store = createRoomNotificationStore(f.pool);
    await core.changeMembership(a, { roomId: s.roomId, userId: viewer.userId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version, membershipStatus: "removed" });
    const targets = await store.unreadRecipients({ messages: [saved.message.id], rooms: [s.roomId], users: [] }, [viewer.userId, stranger.userId]);
    assert.deepEqual(targets, [{ userId: viewer.userId, reset: true }]); assert(!JSON.stringify(targets).includes(s.roomId));
    assert.deepEqual(await store.unreadRecipients({ messages: [saved.message.id], rooms: [], users: [] }, [viewer.userId]), []);
    assert.deepEqual(await store.unreadRecipients({ messages: [], rooms: [], users: [viewer.userId] }, [viewer.userId, stranger.userId]), [{ userId: viewer.userId, reset: true }]);
  });
  await t.test("retiring a tutor owner resets former room viewers without turning ordinary onboarding into a broadcast", async () => {
    const retiredOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), retiredActor = await chatActorFor(retiredOwner);
    const room = await core.createTutorRoom(retiredActor, { name: "Retired owner private unread history", visibility: "public", status: "active" });
    await core.joinRoom(v, { roomId: room.id });
    await core.persistMessage(retiredActor, { roomId: room.id, expectedGeneration: "0", body: "An eligible unread lesson before owner retirement." });
    const scope = await history.openShell(v, { roomId: room.id }), store = createRoomNotificationStore(f.pool);
    assert.equal((await unread.get(v, { roomId: room.id, context: scope.context })).count, "1");
    assert.deepEqual(await store.unreadRecipients({ messages: [], rooms: [], users: [retiredOwner.userId] }, [viewer.userId, stranger.userId]), [{ userId: viewer.userId, reset: true }]);
    // Deleting a user is the supported account-retirement operation. The
    // protected identity guard permits the FK's NULL unlink only after that
    // deletion, and the immutable room keeps that tombstoned owner identity.
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [retiredOwner.userId]);
    const retained = (await f.pool.query<{ userId: string | null; ownerIdentityId: string; messages: number }>(`SELECT identity."userId",room."ownerIdentityId",
      (SELECT count(*)::int FROM chat_room_message WHERE "roomId"=room.id) AS messages
      FROM chat_room room JOIN messaging_identity identity ON identity.id=room."ownerIdentityId" WHERE room.id=$1`, [room.id])).rows[0];
    assert.equal(retained.userId, null); assert.equal(retained.ownerIdentityId, retiredOwner.identityId); assert.equal(retained.messages, 1);
    assert.deepEqual((await unread.summary(v, { roomIds: [room.id] })).rooms, []);
    await assert.rejects(unread.get(v, { roomId: room.id, context: scope.context }), denied());
    const targets = await store.unreadRecipients({ messages: [], rooms: [], users: [retiredOwner.userId] }, [viewer.userId, stranger.userId]);
    assert(targets.some(target => target.userId === viewer.userId && target.reset), "A disappeared owner account must not lose its former viewers' permission withdrawal.");
    for (const target of targets) { assert.equal(target.reset, true); assert.deepEqual(Object.keys(target).sort(), ["reset", "userId"]); }
    assert(!JSON.stringify(targets).includes(room.id)); assert(!JSON.stringify(targets).includes(retiredOwner.identityId));
    const onboarding = await seedChatMember(f.pool, { noProfile: true });
    await f.pool.query('DELETE FROM messaging_identity WHERE id=$1', [onboarding.identityId]);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM "user" WHERE id=$1', [onboarding.userId])).rows[0].count, 1);
    assert.deepEqual(await store.unreadRecipients({ messages: [], rooms: [], users: [onboarding.userId] }, [viewer.userId, stranger.userId]), [], "An existing onboarding account without an identity must not reset unrelated users.");
  });
  await t.test("old pre-admission message invalidations cannot reveal history after rejoining", async () => {
    const s = await make(), saved = await post(s.roomId), store = createRoomNotificationStore(f.pool);
    const left = await core.leaveRoom(v, { roomId: s.roomId, expectedGeneration: s.membership.membershipGeneration, expectedVersion: s.membership.version });
    await core.joinRoom(v, { roomId: s.roomId, expectedGeneration: left.membershipGeneration });
    assert.deepEqual(await store.unreadRecipients({ messages: [saved.message.id], rooms: [], users: [] }, [viewer.userId]), []);
  });
  await t.test("cursor notifications are commit-only, owner-only, content-free and absent for idempotent writes", async () => {
    const s = await make(), saved = await post(s.roomId), listener = await f.pool.connect();
    const received: Record<string, unknown>[] = [];
    const receive = (message: { payload?: string }) => { if (message.payload) { const value: unknown = JSON.parse(message.payload); if (value && typeof value === "object" && !Array.isArray(value)) received.push(value as Record<string, unknown>); } };
    listener.on("notification", receive); await listener.query("LISTEN tutorseekers_realtime");
    const fence = async () => {
      const marker = randomUUID(); await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [JSON.stringify({ marker })]);
      await waitForChatCondition(() => received.some(value => value.marker === marker), "The notification commit barrier did not arrive.");
    };
    const reads = () => received.filter(value => value.type === "chat.room.read_changed" && value.userId === viewer.userId);
    try {
      await assert.rejects(withChatRoomTransaction(f.pool, v, { roomId: s.roomId, readCursor: true }, async tx => {
        await advanceRoomReadInTransaction(tx, { roomId: s.roomId, generation: s.membership.membershipGeneration, sequence: saved.message.messageSequence });
        throw new Error("Intentionally abort the disposable cursor transaction.");
      }), denied("UNAVAILABLE"));
      await fence(); assert.equal(reads().length, 0); assert.equal((await own(s.roomId)).lastReadSequence, "0");
      await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved.message.id] }); await fence(); assert.equal(reads().length, 1);
      assert.deepEqual(Object.keys(reads()[0]).sort(), ["eventId", "occurredAt", "type", "userId", "version"]);
      await unread.advance(v, { roomId: s.roomId, context: s.context, ids: [saved.message.id] }); await fence(); assert.equal(reads().length, 1);
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", receive); listener.release(); }
  });
  await t.test("set-based query count stays independent of requested rooms and rate budgets remain separate", async () => {
    const one = await make(), two = await make(), three = await make(), capture = createPerformanceQueryCapture(f.pool), measured = createRoomUnreadRepository(capture.pool, { secret });
    await capture.run("one", () => measured.summary(v, { roomIds: [one.roomId] }));
    await capture.run("three", () => measured.summary(v, { roomIds: [one.roomId, two.roomId, three.roomId] }));
    const queries = capture.privateQueries();
    assert.equal(queries.filter(query => query.label === "one").length, queries.filter(query => query.label === "three").length);
    assert.equal(queries.filter(query => query.text === unreadSummarySql).length, 2);
    await unread.rateLimit(v, { action: "unread-summary" }); await unread.rateLimit(v, { action: "unread-read" });
    const actions = (await f.pool.query<{ action: string }>('SELECT action FROM chat_room_message_rate_limit WHERE "userId"=$1 ORDER BY action', [viewer.userId])).rows.map(row => row.action);
    assert.deepEqual(actions, ["unread-read", "unread-summary"]);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM messaging_api_rate_limit WHERE "userId"=$1', [viewer.userId])).rows[0].count, 0);
  });
  await t.test("set-based read eligibility matches canonical policy across ownership, audience, visibility and participant roles", async () => {
    const guardian = await seedChatMember(f.pool, { role: "parent_guardian" }), tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const g = await chatActorFor(guardian), tutorActor = await chatActorFor(tutor), actors = [v, g, tutorActor, o];
    const rooms: string[] = [];
    for (const ownership of ["platform", "tutor"] as const) for (const audience of ["adults", "verified_tutors", "adult_students", "adult_guardians", "supervised"] as const) for (const visibility of ["public", "approval_required", "private"] as const) {
      const room = ownership === "platform"
        ? await core.createPlatformRoom(a, { name: `Unread parity ${++ordinal}`, visibility: "public", status: "active" })
        : await core.createTutorRoom(o, { name: `Unread parity ${++ordinal}`, visibility: "public", status: "active" });
      for (const actor of actors) if (ownership === "platform" || actor !== o) await core.joinRoom(actor, { roomId: room.id });
      await core.updateRoom(a, { roomId: room.id, expectedVersion: room.version, audience, visibility });
      rooms.push(room.id);
    }
    for (const actor of actors) {
      const result = await unread.summary(actor, { roomIds: rooms }), actual = new Set(result.rooms.map(row => row.roomId));
      for (const roomId of rooms) {
        const expected = await withChatRoomTransaction(f.pool, actor, { roomId }, async tx => canReadRoomMessages(tx.context).allowed);
        assert.equal(actual.has(roomId), expected, "Set-based unread access must exactly match the canonical history policy.");
      }
    }
  });
});
