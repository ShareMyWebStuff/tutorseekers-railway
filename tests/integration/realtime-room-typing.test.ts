import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createRoomNotificationStore, type RoomOccupancyCandidate } from "../../realtime/src/notifications/room-store";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, type ChatMemberFixture } from "../chat-test-helpers";

test("room typing bulk authority applies current canonical posting, independent explicit consent and minimal SELECT grants", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), rooms = createChatRoomRepository(f.pool), store = createRoomNotificationStore(f.pool), privacy = createAccountPrivacyRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool), guardian = await seedChatMember(f.pool, { role: "parent_guardian" }), admin = await seedChatMember(f.pool, { role: "admin" });
  const actor = await chatActorFor(owner), studentActor = await chatActorFor(student), guardianActor = await chatActorFor(guardian);
  const room = await rooms.createTutorRoom(actor, { name: "Isolated typing authority", status: "active", visibility: "public" });
  await rooms.joinRoom(studentActor, { roomId: room.id }); await rooms.joinRoom(guardianActor, { roomId: room.id });
  const candidate = async (member: ChatMemberFixture): Promise<RoomOccupancyCandidate> => {
    const state = await store.lookup(room.id, member.userId, member.sessionId); assert(state);
    return { userId: member.userId, sessionId: member.sessionId, role: state.role, fence: state.fence };
  };
  const candidates = await Promise.all([owner, student, guardian].map(candidate));
  const lookup = (values = candidates) => store.lookupOccupancy(room.id, values);
  const changeConsent = async (member: ChatMemberFixture, settings: { shareRoomPresence?: boolean; shareRoomTyping?: boolean }) => {
    const own = await chatActorFor(member), state = await privacy.getV4(own); await privacy.updateV4(own, { ...settings, version: state.version });
  };

  await t.test("bounded room projection keeps each session, membership and block decision at its input ordinal", async () => {
    const second = { userId: student.userId, sessionId: randomUUID() };
    await f.pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId")
      VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`, [second.sessionId,randomUUID(),second.userId]);
    const batch = [student, {...student, sessionId:guardian.sessionId}, guardian, admin, second, owner];
    const read = async () => (await store.lookupMany(room.id,batch)).map(s=>s?.relatedUserIds[0]??null);
    await assert.rejects(store.lookupMany(room.id,Array(17).fill(student)));
    assert.deepEqual(await read(),[student.userId,null,guardian.userId,null,student.userId,owner.userId]);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp() WHERE id=$1',[second.sessionId]);
    assert.deepEqual(await read(),[student.userId,null,guardian.userId,null,null,owner.userId]);
    for (const pair of [[student.identityId,owner.identityId],[owner.identityId,student.identityId]]) {
      await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)',pair);
      assert.deepEqual(await read(),[null,null,guardian.userId,null,null,owner.userId]);
      await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2',pair);
    }
    await f.pool.query('DELETE FROM session WHERE id=$1',[second.sessionId]);
  });

  await t.test("session projection preserves ownership, current membership and both directions of an owner block", async () => {
    const current = () => store.lookup(room.id, student.userId, student.sessionId);
    assert.deepEqual((await current())?.relatedUserIds, [student.userId, owner.userId]);
    assert.deepEqual((await store.lookup(room.id, owner.userId, owner.sessionId))?.relatedUserIds, [owner.userId]);
    assert.equal(await store.lookup(room.id, student.userId, guardian.sessionId), null);
    assert.equal(await store.lookup(room.id, admin.userId, admin.sessionId), null);
    for (const pair of [[student.identityId, owner.identityId], [owner.identityId, student.identityId]]) {
      await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', pair);
      assert.equal(await current(), null);
      await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', pair);
      assert.equal((await current())?.fence, candidates[1].fence);
    }
  });
  await t.test("missing preferences and historical presence consent never imply typing opt-in", async () => {
    let state = await lookup(); assert(state); assert(state.members.every(m => !m.shareRoomTyping && !m.shareRoomPresence && m.displayName === null));
    assert(state.grants.every(g => g.canSend === true));
    await changeConsent(owner, { shareRoomPresence: true });
    state = await lookup(); assert(state); const projected = state.members.find(m => m.userId === owner.userId)!;
    assert(projected.shareRoomPresence); assert.equal(projected.shareRoomTyping, false);
  });
  await t.test("typing consent persists independently but never authorises a name without room-presence consent", async () => {
    await changeConsent(student, { shareRoomTyping: true });
    let state = await lookup(); assert(state); let projected = state.members.find(m => m.userId === student.userId)!;
    assert(projected.shareRoomTyping); assert.equal(projected.shareRoomPresence, false); assert.equal(projected.displayName, null);
    await changeConsent(student, { shareRoomPresence: true }); await changeConsent(owner, { shareRoomTyping: true }); await changeConsent(guardian, { shareRoomPresence: true, shareRoomTyping: true });
    state = await lookup(); assert(state); projected = state.members.find(m => m.userId === student.userId)!;
    assert(projected.shareRoomPresence && projected.shareRoomTyping && projected.displayName);
    const own = await privacy.getV4(studentActor); assert.equal(own.shareOnlinePresence, false); assert.equal(own.sendReadReceipts, false);
    await changeConsent(student, { shareRoomTyping: false }); assert.equal((await lookup())!.members.find(m => m.userId === student.userId)!.shareRoomPresence, true);
    await changeConsent(student, { shareRoomTyping: true });
  });
  await t.test("owner-only posting grants reading to ordinary members but typing send authority only to owner", async () => {
    await f.pool.query('UPDATE chat_room SET "postingMode"=\'owner_only\' WHERE id=$1', [room.id]);
    const state = await lookup(); assert(state); assert.equal(state.grants.length, 3);
    assert.equal(state.grants.find(g => g.userId === owner.userId)!.canSend, true);
    assert.equal(state.grants.find(g => g.userId === student.userId)!.canSend, false);
    assert.equal(state.grants.find(g => g.userId === guardian.userId)!.canSend, false);
  });
  await t.test("current moderator-only policy reuses the canonical send decision without role-based consent bypass", async () => {
    await f.pool.query('UPDATE chat_room SET "postingMode"=\'moderators_only\' WHERE id=$1', [room.id]);
    const member = ownChatMembership(await rooms.getMembership(studentActor, { roomId: room.id }));
    await rooms.changeMembership(actor, { roomId: room.id, userId: student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipRole: "moderator" });
    const fresh = await Promise.all([owner, student, guardian].map(candidate)), state = await lookup(fresh); assert(state);
    assert.equal(state.grants.find(g => g.userId === student.userId)!.canSend, true);
    assert.equal(state.grants.find(g => g.userId === guardian.userId)!.canSend, false);
    await changeConsent(student, { shareRoomTyping: false }); assert.equal((await lookup(fresh))!.members.find(m => m.userId === student.userId)!.shareRoomTyping, false);
    await changeConsent(student, { shareRoomTyping: true }); await f.pool.query('UPDATE chat_room SET "postingMode"=\'all_members\' WHERE id=$1', [room.id]);
    candidates.splice(0, candidates.length, ...fresh);
  });
  await t.test("locked rooms retain reading but no sender including owner can publish typing", async () => {
    await f.pool.query('UPDATE chat_room SET status=\'locked\' WHERE id=$1', [room.id]); const state = await lookup(); assert(state); assert.equal(state.grants.length, 3); assert(state.grants.every(g => g.canSend === false));
    await f.pool.query('UPDATE chat_room SET status=\'active\' WHERE id=$1', [room.id]);
  });
  await t.test("archived, suspended, draft and expired rooms have no live typing projection", async () => {
    for (const status of ["archived", "suspended", "draft"] as const) { await f.pool.query('UPDATE chat_room SET status=$2 WHERE id=$1', [room.id, status]); assert.equal(await lookup(), null); }
    await f.pool.query('UPDATE chat_room SET status=\'active\',"expiresAt"="createdAt"+interval \'1 microsecond\' WHERE id=$1', [room.id]); assert.equal(await lookup(), null);
    await f.pool.query('UPDATE chat_room SET "expiresAt"=NULL WHERE id=$1', [room.id]);
  });
  await t.test("owner eligibility and adult messaging status remain mandatory", async () => {
    for (const [field, denied, restored] of [["ageCategory", "under_18", "adult"], ["messagingStatus", "restricted", "enabled"]] as const) {
      await f.pool.query(`UPDATE messaging_profile SET "${field}"=$2 WHERE "userId"=$1`, [student.userId, denied]); assert(!(await lookup())!.grants.some(g => g.userId === student.userId));
      await f.pool.query(`UPDATE messaging_profile SET "${field}"=$2 WHERE "userId"=$1`, [student.userId, restored]);
    }
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [owner.userId]); assert.deepEqual((await lookup())!.grants, []);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [owner.userId]);
  });
  await t.test("administrator identity, forged roles, expired sessions and obsolete admissions do not acquire grants", async () => {
    const invalid: RoomOccupancyCandidate[] = [
      { userId: admin.userId, sessionId: admin.sessionId, role: "admin", fence: "invented" }, { ...candidates[1], role: "admin" }, { ...candidates[1], sessionId: randomUUID() }, { ...candidates[1], fence: "obsolete" },
    ];
    assert.deepEqual((await lookup(invalid))!.grants, []);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [guardian.sessionId]); assert(!(await lookup())!.grants.some(g => g.userId === guardian.userId));
    assert.equal(await store.lookup(room.id, guardian.userId, guardian.sessionId), null);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [guardian.sessionId]);
  });
  await t.test("bilateral blocks remain available only to the internal filtered projection", async () => {
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, guardian.identityId]);
    const state = await lookup(); assert(state); assert.equal(state.grants.length, 3); assert(state.blockedPairs.some(pair => pair.includes(student.userId) && pair.includes(guardian.userId)));
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [student.identityId, guardian.identityId]);
  });
  await t.test("bulk authorisation performs no activity write to messages, membership, preferences or recovery state", async () => {
    const fingerprint = async () => (await f.pool.query(`SELECT
      (SELECT md5(COALESCE(string_agg(row_to_json(v)::text,',' ORDER BY v."roomId",v."identityId"),'')) FROM chat_room_member v) AS members,
      (SELECT md5(COALESCE(string_agg(row_to_json(v)::text,',' ORDER BY v.id),'')) FROM chat_room_message v) AS messages,
      (SELECT md5(COALESCE(string_agg(row_to_json(v)::text,',' ORDER BY v."userId"),'')) FROM account_presence_preference v) AS preferences,
      (SELECT md5(COALESCE(string_agg(row_to_json(v)::text,',' ORDER BY v."userId",v.version),'')) FROM messaging_sync_change v) AS recovery`)).rows[0];
    const before = await fingerprint(); for (let i = 0; i < 5; i++) await lookup(); assert.deepEqual(await fingerprint(), before);
  });
  await t.test("a restricted role requires only the additional typing-consent SELECT and cannot read drafts or mutate consent", async () => {
    const role = `room_typing_reader_${randomUUID().replaceAll("-", "")}`; await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    let restricted: Pool | undefined;
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
        GRANT SELECT(id,name,role,banned,"banExpires") ON "user" TO "${role}";
        GRANT SELECT(id,"userId","expiresAt") ON session TO "${role}";
        GRANT SELECT(id,"userId") ON messaging_identity TO "${role}";
        GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile TO "${role}";
        GRANT SELECT("userId","shareRoomPresence") ON account_presence_preference TO "${role}";
        GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
        GRANT SELECT("roomId","identityId","expiresAt","revokedAt") ON chat_room_posting_mute TO "${role}";
        GRANT SELECT(id,"ownershipType","ownerIdentityId","createdByIdentityId",visibility,audience,status,"postingMode","maxMembers","nextMessageSequence",version,"expiresAt") ON chat_room TO "${role}";
        GRANT SELECT("roomId","identityId","membershipRole","membershipStatus","leftAt","joinedAt","membershipGeneration","restrictionRevision","historyStartSequence") ON chat_room_member TO "${role}"`);
      const url = new URL(f.connectionString); url.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`); restricted = new Pool({ connectionString: url.toString(), max: 1, statement_timeout: 5_000 });
      const restrictedStore = createRoomNotificationStore(restricted);
      await assert.rejects(restrictedStore.lookupOccupancy(room.id, candidates), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501");
      await f.pool.query(`GRANT SELECT("shareRoomTyping") ON account_presence_preference TO "${role}"`);
      const state = await restrictedStore.lookupOccupancy(room.id, candidates); assert(state); assert.equal(state.grants.length, 3); assert(state.members.every(m => m.shareRoomTyping));
      for (const query of ['SELECT email FROM "user"', 'SELECT body FROM chat_room_message', 'SELECT "lastReadSequence" FROM chat_room_member', 'UPDATE account_presence_preference SET "shareRoomTyping"=true']) await assert.rejects(restricted.query(query));
      for (const query of ['SELECT "reasonCode" FROM chat_room_posting_mute', 'SELECT "imposedByIdentityId" FROM chat_room_posting_mute', 'SELECT "protectedNotes" FROM chat_room_member_moderation_operation'])
        await assert.rejects(restricted.query(query), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501");
    } finally { await restricted?.end(); await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`); }
  });
});
