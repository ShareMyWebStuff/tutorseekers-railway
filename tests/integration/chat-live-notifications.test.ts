import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, Pool } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createRoomNotificationStore } from "../../realtime/src/notifications/room-store.js";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

test("committed room notifications and SELECT-only realtime authority preserve canonical permissions", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), guardian = await seedChatMember(f.pool, { role: "parent_guardian" });
  const outsider = await seedChatMember(f.pool), child = await seedChatMember(f.pool, { ageCategory: "under_18" });
  const ownerActor = await chatActorFor(tutor), studentActor = await chatActorFor(student), guardianActor = await chatActorFor(guardian);
  const room = await repository.createTutorRoom(ownerActor, { name: "Isolated live notification policy proof", status: "active", visibility: "public" });
  await repository.joinRoom(studentActor, { roomId: room.id }); await repository.joinRoom(guardianActor, { roomId: room.id });
  const identity = (await import("../../src/lib/messaging/actor.js")).getMessagingActorIdentity;
  const credentials = identity(studentActor), ownerCredentials = identity(ownerActor), guardianCredentials = identity(guardianActor);
  const store = createRoomNotificationStore(f.pool);
  const lookup = () => store.lookup(room.id, credentials.userId, credentials.sessionId);
  const listen = new Client({ connectionString: f.connectionString, application_name: "chat009_owned_transaction_listener" });
  await listen.connect(); t.after(() => listen.end());
  const events: Record<string, unknown>[] = [];
  listen.on("notification", event => {
    if (event.channel !== "tutorseekers_realtime" || !event.payload) return;
    const value = JSON.parse(event.payload) as Record<string, unknown>;
    if (typeof value.type === "string" && value.type.startsWith("chat.room.")) events.push(value);
  });
  await listen.query("LISTEN tutorseekers_realtime");
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 70)); await listen.query("SELECT 1"); };

  await t.test("only a current eligible member receives a canonical content-free policy projection", async () => {
    const state = await lookup(); assert(state); assert.equal(state.canSend, true); assert.equal(state.visibleSequence, "0");
    assert(state.relatedUserIds.includes(tutor.userId)); assert.equal(state.role, "student");
    for (const member of [outsider, child]) { const actor = identity(await chatActorFor(member)); assert.equal(await store.lookup(room.id, actor.userId, actor.sessionId), null); }
    assert.equal(await store.lookup(room.id, credentials.userId, randomUUID()), null);
    assert.equal(await store.lookup("invalid", credentials.userId, credentials.sessionId), null);
    for (const key of ["body", "name", "email", "lastReadSequence", "lastReadAt"]) assert(!(key in state));
  });
  await t.test("a commit emits exactly one minimal logical message hint and an idempotent retry emits none", async () => {
    events.length = 0; const key = randomUUID();
    const saved = await repository.persistMessage(ownerActor, { roomId: room.id, expectedGeneration: "0", body: "Synthetic committed group explanation.", clientMessageId: key });
    await waitForChatCondition(() => events.some(event => event.type === "chat.room.message_created"), "Committed room notification was not delivered.");
    const hint = events.find(event => event.type === "chat.room.message_created")!;
    assert.deepEqual(Object.keys(hint).sort(), ["eventId", "messageId", "occurredAt", "roomId", "type", "version"]);
    assert.equal(hint.messageId, saved.message.id); assert.equal(hint.roomId, room.id);
    await repository.persistMessage(ownerActor, { roomId: room.id, expectedGeneration: "0", body: saved.message.body, clientMessageId: key });
    await settle(); assert.equal(events.filter(event => event.type === "chat.room.message_created").length, 1);
  });
  await t.test("uncommitted and rolled-back inserts emit no message hint", async () => {
    events.length = 0; const client = await f.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room.id, tutor.identityId, "This rolled-back body must never be announced."]);
      await settle(); assert.equal(events.length, 0); await client.query("ROLLBACK"); await settle(); assert.equal(events.length, 0);
    } finally { client.release(); }
    assert.equal((await lookup())!.visibleSequence, "1");
  });
  await t.test("peer-only blocking changes group authority and conceals blocked activity without disabling unrelated members", async () => {
    const before = (await lookup())!; events.length = 0;
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, guardian.identityId]);
    await waitForChatCondition(() => events.filter(event => event.type === "chat.room.account_changed").length === 2, "Both room-only blocked accounts must be invalidated.");
    assert.deepEqual(new Set(events.map(event => event.userId)), new Set([student.userId, guardian.userId]));
    const blocked = (await lookup())!; assert.notEqual(blocked.visibilityKey, before.visibilityKey);
    const hidden = await repository.persistMessage(guardianActor, { roomId: room.id, expectedGeneration: "0", body: "Only unblocked readers may retrieve this.", clientMessageId: randomUUID() });
    const hiddenState = await store.lookup(room.id, credentials.userId, credentials.sessionId, hidden.message.id);
    assert(hiddenState); assert.equal(hiddenState.messageVisible, false); assert.equal(hiddenState.visibleSequence, before.visibleSequence);
    assert.equal((await store.lookup(room.id, ownerCredentials.userId, ownerCredentials.sessionId))!.visibleSequence, "2");
    assert(await store.lookup(room.id, guardianCredentials.userId, guardianCredentials.sessionId));
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [student.identityId, guardian.identityId]);
    assert.equal((await lookup())!.visibleSequence, "2");
  });
  await t.test("locking and moderator demotion preserve reading while current canonical policy disables posting", async () => {
    const messages = createRoomMessageRepository(f.pool, { secret: "chat009-disposable-continuous-admission-secret" });
    const initial = await messages.open(studentActor, { roomId: room.id });
    const key = randomUUID(), body = "An original logical send within one continuous admission.";
    const original = await messages.send(studentActor, { roomId: room.id, context: initial.context, body, clientMessageId: key });
    await f.pool.query('UPDATE chat_room SET status=\'locked\' WHERE id=$1', [room.id]);
    const locked = await lookup(); assert(locked); assert.equal(locked.canSend, false);
    await f.pool.query('UPDATE chat_room SET status=\'active\',"postingMode"=\'moderators_only\' WHERE id=$1', [room.id]);
    await f.pool.query('UPDATE chat_room_member SET "membershipRole"=\'moderator\' WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId]);
    const moderator = (await lookup())!; assert.equal(moderator.canSend, true);
    const promotedPage = await messages.read(studentActor, { roomId: room.id, context: initial.context, after: initial.page.newerCursor! });
    assert(promotedPage.room.canSend); assert(promotedPage.items.some(message => message.id === original.message.id));
    await f.pool.query('UPDATE chat_room_member SET "membershipRole"=\'member\' WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId]);
    const demoted = (await lookup())!; assert.equal(demoted.canSend, false); assert.equal(demoted.fence, moderator.fence);
    const demotedPage = await messages.read(studentActor, { roomId: room.id, context: initial.context });
    assert.equal(demotedPage.room.canSend, false); assert(demotedPage.items.some(message => message.id === original.message.id));
    assert.equal(demotedPage.visibilityKey, initial.page.visibilityKey);
    await assert.rejects(messages.send(studentActor, { roomId: room.id, context: initial.context, body: "Current posting is denied.", clientMessageId: randomUUID() }), error => !!error && typeof error === "object" && "reason" in error && error.reason === "POSTING_RESTRICTED");
    await f.pool.query('UPDATE chat_room SET "postingMode"=\'all_members\' WHERE id=$1', [room.id]);
    const replay = await messages.send(studentActor, { roomId: room.id, context: initial.context, body, clientMessageId: key });
    assert.equal(replay.idempotent, true); assert.equal(replay.message.id, original.message.id);
  });
  await t.test("an empty-room leave and rejoin invalidates the original context even with the same history boundary", async () => {
    const empty = await repository.createTutorRoom(ownerActor, { name: "No sequence change across a new admission", status: "active", visibility: "public" });
    await repository.joinRoom(studentActor, { roomId: empty.id });
    const messages = createRoomMessageRepository(f.pool, { secret: "chat009-disposable-continuous-admission-secret" });
    const initial = await messages.open(studentActor, { roomId: empty.id });
    const oldState = await store.lookup(empty.id, credentials.userId, credentials.sessionId); assert(oldState);
    await repository.leaveRoom(studentActor, { roomId: empty.id, expectedGeneration: "0", expectedVersion: "0" });
    await repository.joinRoom(studentActor, { roomId: empty.id, expectedGeneration: "1" });
    const current = await store.lookup(empty.id, credentials.userId, credentials.sessionId); assert(current); assert.notEqual(current.fence, oldState.fence);
    assert.equal(current.visibleSequence, "0");
    await assert.rejects(messages.read(studentActor, { roomId: empty.id, context: initial.context }), error => !!error && typeof error === "object" && "code" in error && error.code === "CONFLICT");
  });
  await t.test("member removal, suspension, owner eligibility, owner block and session revocation fail closed", async () => {
    const memberState = async () => (await f.pool.query<{ generation: string; version: string }>('SELECT "membershipGeneration"::text AS generation,version::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0];
    const initial = await memberState();
    await repository.changeMembership(ownerActor, { roomId: room.id, userId: student.userId, expectedGeneration: initial.generation, expectedVersion: initial.version, membershipStatus: "removed" });
    assert.equal(await lookup(), null);
    // Restore via the canonical audited lifecycle rather than bypassing layers.
    const removed = await memberState();
    await repository.changeMembership(ownerActor, { roomId: room.id, userId: student.userId, expectedGeneration: removed.generation, expectedVersion: removed.version, membershipStatus: "active" });
    assert(await lookup());
    await f.pool.query('UPDATE chat_room SET status=\'suspended\' WHERE id=$1', [room.id]); assert.equal(await lookup(), null);
    await f.pool.query('UPDATE chat_room SET status=\'active\' WHERE id=$1', [room.id]);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [tutor.userId]); assert.equal(await lookup(), null);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [tutor.userId]);
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, tutor.identityId]); assert.equal(await lookup(), null);
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [student.identityId, tutor.identityId]);
    await f.pool.query('DELETE FROM session WHERE id=$1', [credentials.sessionId]); assert.equal(await lookup(), null);
  });
  await t.test("restricted realtime credentials can authorize without reading bodies, room presentation or private cursor state", async () => {
    const role = `chat_live_reader_${randomUUID().replaceAll("-", "")}`;
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    let restricted: Pool | undefined;
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
        GRANT SELECT(id,role,banned,"banExpires") ON "user" TO "${role}";
        GRANT SELECT(id,"userId","expiresAt") ON session TO "${role}";
        GRANT SELECT(id,"userId") ON messaging_identity TO "${role}";
        GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile TO "${role}";
        GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
        GRANT SELECT(id,"ownershipType","ownerIdentityId","createdByIdentityId",visibility,audience,status,"postingMode","maxMembers","nextMessageSequence",version,"expiresAt") ON chat_room TO "${role}";
        GRANT SELECT("roomId","identityId","membershipRole","membershipStatus","leftAt","joinedAt","membershipGeneration","restrictionRevision","historyStartSequence") ON chat_room_member TO "${role}";
        GRANT SELECT(id,"roomId","senderIdentityId","messageSequence") ON chat_room_message TO "${role}";
        GRANT SELECT("roomId","identityId","expiresAt","revokedAt") ON chat_room_posting_mute TO "${role}";
        GRANT SELECT("messageId",removed) ON chat_room_message_moderation TO "${role}"`);
      const url = new URL(f.connectionString); url.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
      restricted = new Pool({ connectionString: url.toString(), max: 2, statement_timeout: 5000 });
      assert(await createRoomNotificationStore(restricted).lookup(room.id, guardianCredentials.userId, guardianCredentials.sessionId));
      for (const sql of ['SELECT body FROM chat_room_message','SELECT name FROM chat_room','SELECT "lastReadSequence" FROM chat_room_member','SELECT email FROM "user"','SELECT token FROM session','DELETE FROM chat_room_member',
        'SELECT authority FROM chat_room_posting_mute','SELECT "reasonCode" FROM chat_room_posting_mute','SELECT "imposedByIdentityId" FROM chat_room_posting_mute','SELECT "protectedNotes" FROM chat_room_member_moderation_operation']) {
        await assert.rejects(restricted.query(sql), error => !!error && typeof error === "object" && "code" in error && error.code === "42501");
      }
    } finally { await restricted?.end(); await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
  });
});
