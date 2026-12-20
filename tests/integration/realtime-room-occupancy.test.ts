import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createRoomNotificationStore, type RoomOccupancyCandidate } from "../../realtime/src/notifications/room-store";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { roomPresenceDisplayName } from "../../shared/room-occupancy";
import { chatActorFor, chatFixture, seedChatMember, type ChatMemberFixture } from "../chat-test-helpers";

test("batched occupancy policy uses current canonical authority, explicit consent and SELECT-only minimal projections", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), store = createRoomNotificationStore(f.pool), privacy = createAccountPrivacyRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool), guardian = await seedChatMember(f.pool, { role: "parent_guardian" });
  const outsider = await seedChatMember(f.pool), admin = await seedChatMember(f.pool, { role: "admin" });
  const ownerActor = await chatActorFor(owner), studentActor = await chatActorFor(student), guardianActor = await chatActorFor(guardian);
  const room = await core.createTutorRoom(ownerActor, { name: "Isolated consenting live room", status: "active", visibility: "public" });
  await core.joinRoom(studentActor, { roomId: room.id }); await core.joinRoom(guardianActor, { roomId: room.id });
  const candidate = async (member: ChatMemberFixture, roomId = room.id): Promise<RoomOccupancyCandidate> => {
    const state = await store.lookup(roomId, member.userId, member.sessionId); assert(state);
    return { userId: member.userId, sessionId: member.sessionId, role: state.role, fence: state.fence };
  };
  const initial = await Promise.all([owner, student, guardian].map(member => candidate(member)));
  const lookup = (values = initial, roomId = room.id) => store.lookupOccupancy(roomId, values);
  const share = async (member: ChatMemberFixture, enabled: boolean) => { const actor = await chatActorFor(member), state = await privacy.getV3(actor); await privacy.updateV3(actor, { shareRoomPresence: enabled, version: state.version }); };

  await t.test("absent and disabled preferences grant viewing without publishing names or changing private presence", async () => {
    const snapshot = await lookup(); assert(snapshot); assert.equal(snapshot.members.length, 3); assert.equal(snapshot.grants.length, 3);
    assert(snapshot.members.every(value => !value.shareRoomPresence && value.displayName === null));
    await share(student, true); await share(owner, true);
    const enabled = await lookup(); assert(enabled);
    assert.equal(enabled.members.filter(value => value.shareRoomPresence).length, 2);
    assert.equal(enabled.members.find(value => value.userId === owner.userId)?.roomRole, "owner");
    const preference = await privacy.getV3(studentActor); assert.equal(preference.shareOnlinePresence, false); assert.equal(preference.shareRoomPresence, true);
    await share(student, false); assert.equal((await lookup())!.members.find(value => value.userId === student.userId)?.displayName, null);
    await share(student, true);
  });
  await t.test("the approved display label exactly matches the bounded Unicode and whitespace consent preview", async () => {
    const name = "  e\u0301\t\t Member  ".repeat(90);
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [student.userId, name]);
    assert.equal((await lookup())!.members.find(value => value.userId === student.userId)?.displayName, roomPresenceDisplayName(name));
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [student.userId, "private-contact@example.invalid"]);
    assert.equal((await lookup())!.members.find(value => value.userId === student.userId)?.displayName, "Room member");
  });
  await t.test("non-members, administrators, invalid sessions, forged roles and obsolete admissions receive no grant", async () => {
    const untrusted: RoomOccupancyCandidate[] = [
      { userId: outsider.userId, sessionId: outsider.sessionId, role: "student", fence: "invented" },
      { userId: admin.userId, sessionId: admin.sessionId, role: "admin", fence: "invented" },
      { ...initial[1], sessionId: randomUUID() }, { ...initial[1], role: "admin" }, { ...initial[1], fence: "obsolete admission" },
    ];
    const denied = await lookup(untrusted); assert(denied); assert.deepEqual(denied.grants, []); assert.deepEqual(denied.members, []);
    assert.equal(await store.lookupOccupancy("bad-room", initial), null);
  });
  await t.test("current adult, messaging, tutor verification, ban and owner eligibility checks reuse canonical reading policy", async () => {
    for (const [column, denied, restored] of [["ageCategory", "under_18", "adult"], ["ageCategory", "unknown", "adult"], ["messagingStatus", "restricted", "enabled"]] as const) {
      await f.pool.query(`UPDATE messaging_profile SET "${column}"=$2 WHERE "userId"=$1`, [student.userId, denied]);
      assert(!(await lookup())!.grants.some(value => value.userId === student.userId));
      await f.pool.query(`UPDATE messaging_profile SET "${column}"=$2 WHERE "userId"=$1`, [student.userId, restored]);
    }
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [student.userId]);
    assert(!(await lookup())!.grants.some(value => value.userId === student.userId));
    await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [student.userId]);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [owner.userId]);
    assert.equal((await lookup())!.grants.length, 0);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [owner.userId]);
    assert.equal((await lookup())!.grants.length, 3);
  });
  await t.test("peer blocks are bilateral in the shared snapshot while an owner block removes participation authority", async () => {
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, guardian.identityId]);
    const blocked = await lookup(); assert(blocked); assert.equal(blocked.grants.length, 3);
    assert(blocked.blockedPairs.some(pair => pair.includes(student.userId) && pair.includes(guardian.userId)));
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [student.identityId, guardian.identityId]);
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [owner.identityId, student.identityId]);
    assert(!(await lookup())!.grants.some(value => value.userId === student.userId));
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [owner.identityId, student.identityId]);
  });
  await t.test("locked rooms retain occupancy but archived, suspended, draft and expired rooms do not", async () => {
    await f.pool.query('UPDATE chat_room SET status=\'locked\' WHERE id=$1', [room.id]); assert.equal((await lookup())!.grants.length, 3);
    await f.pool.query('UPDATE chat_room SET status=\'archived\' WHERE id=$1', [room.id]); assert.equal(await lookup(), null);
    assert(await store.lookup(room.id, student.userId, student.sessionId), "Historical read authority remains independent of live occupancy.");
    for (const status of ["active", "suspended", "draft"] as const) { await f.pool.query('UPDATE chat_room SET status=$2 WHERE id=$1', [room.id, status]); if (status !== "active") assert.equal(await lookup(), null); }
    await f.pool.query('UPDATE chat_room SET status=\'active\',"expiresAt"="createdAt"+interval \'1 microsecond\' WHERE id=$1', [room.id]); assert.equal(await lookup(), null);
    await f.pool.query('UPDATE chat_room SET "expiresAt"=NULL WHERE id=$1', [room.id]);
  });
  await t.test("leaving and rejoining cannot reuse an older admission even when no message advanced", async () => {
    const isolated = await core.createTutorRoom(ownerActor, { name: "Occupancy admission proof", status: "active", visibility: "public" });
    await core.joinRoom(studentActor, { roomId: isolated.id }); const old = await candidate(student, isolated.id);
    const left = await core.leaveRoom(studentActor, { roomId: isolated.id, expectedGeneration: "0", expectedVersion: "0" });
    await core.joinRoom(studentActor, { roomId: isolated.id, expectedGeneration: left.membershipGeneration });
    assert.deepEqual((await lookup([old], isolated.id))!.grants, []);
    assert.equal((await lookup([await candidate(student, isolated.id)], isolated.id))!.grants.length, 1);
  });
  await t.test("occupancy snapshots do not write memberships, messages, history, audit, read positions or privacy preferences", async () => {
    const saved = async () => (await f.pool.query(`SELECT (SELECT count(*)::text FROM chat_room_member) AS members,(SELECT count(*)::text FROM chat_room_message) AS messages,
      (SELECT count(*)::text FROM chat_room_audit_event) AS audit,(SELECT string_agg(version::text||':'||"lastReadSequence"::text,',' ORDER BY "roomId","identityId") FROM chat_room_member) AS cursors,
      (SELECT string_agg(version::text,',' ORDER BY "userId") FROM account_presence_preference) AS preferences`)).rows[0];
    const before = await saved(); for (let index = 0; index < 5; index++) await lookup(); assert.deepEqual(await saved(), before);
  });
  await t.test("narrow SELECT credentials can serve occupancy without any message-history or private-account columns", async () => {
    const role = `room_occupancy_reader_${randomUUID().replaceAll("-", "")}`; await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    let restricted: Pool | undefined;
    try {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
        GRANT SELECT(id,name,role,banned,"banExpires") ON "user" TO "${role}";
        GRANT SELECT(id,"userId","expiresAt") ON session TO "${role}";
        GRANT SELECT(id,"userId") ON messaging_identity TO "${role}";
        GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile TO "${role}";
        GRANT SELECT("userId","shareRoomPresence","shareRoomTyping") ON account_presence_preference TO "${role}";
        GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
        GRANT SELECT("roomId","identityId","expiresAt","revokedAt") ON chat_room_posting_mute TO "${role}";
        GRANT SELECT(id,"ownershipType","ownerIdentityId","createdByIdentityId",visibility,audience,status,"postingMode","maxMembers","nextMessageSequence",version,"expiresAt") ON chat_room TO "${role}";
        GRANT SELECT("roomId","identityId","membershipRole","membershipStatus","leftAt","joinedAt","membershipGeneration","restrictionRevision","historyStartSequence") ON chat_room_member TO "${role}"`);
      const url = new URL(f.connectionString); url.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
      restricted = new Pool({ connectionString: url.toString(), max: 1, statement_timeout: 5_000 });
      assert.equal((await createRoomNotificationStore(restricted).lookupOccupancy(room.id, initial))!.grants.length, 3);
      for (const query of ['SELECT email FROM "user"', 'SELECT body FROM chat_room_message', 'SELECT "lastReadSequence" FROM chat_room_member', 'UPDATE account_presence_preference SET "shareRoomPresence"=true']) await assert.rejects(restricted.query(query));
      for (const query of ['SELECT "reasonCode" FROM chat_room_posting_mute', 'SELECT "imposedByIdentityId" FROM chat_room_posting_mute', 'SELECT "protectedNotes" FROM chat_room_member_moderation_operation'])
        await assert.rejects(restricted.query(query), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501");
    } finally { await restricted?.end(); await f.pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`); }
  });
});
