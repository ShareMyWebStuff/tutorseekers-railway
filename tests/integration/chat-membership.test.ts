import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomMemberActionCodec } from "../../src/lib/chat-rooms/member-action-token.js";
import { createRoomMembershipRepository } from "../../src/lib/chat-rooms/membership-repository.js";
import { createRoomDirectoryRepository } from "../../src/lib/chat-rooms/directory-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError, type CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const secret = "disposable-chat-membership-integration-secret-32";
const failure = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);
const config = (name: string, extra: Partial<CreateRoomInput> = {}): CreateRoomInput => ({ name, status: "active", visibility: "public", ...extra });

test("member actions preserve canonical membership, history, privacy and exact original action fences", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), membership = createRoomMembershipRepository(f.pool, { secret });
  const directory = createRoomDirectoryRepository(f.pool, { cursorSecret: secret }), codec = createRoomMemberActionCodec(secret);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), stranger = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(student), other = await chatActorFor(stranger);
  const tokenFor = async (actor: typeof s, roomId: string, action: "join" | "leave") => {
    const actions = await membership.getRoomActions(actor, { roomIds: [roomId] });
    const token = action === "join" ? actions[roomId]?.joinToken : actions[roomId]?.leaveToken;
    assert(token, `The currently authorised ${action} action must be offered.`); return token;
  };

  await t.test("joining creates one ordinary membership and one audit, including repeated/lost successful responses", async () => {
    const room = await core.createTutorRoom(o, config("Join idempotency room"));
    const token = await tokenFor(s, room.id, "join");
    const first = await membership.join(s, { roomId: room.id, token }), duplicate = await membership.join(s, { roomId: room.id, token });
    assert.deepEqual(first, { membership: "joined", idempotent: false, activeMembers: 2 });
    assert.deepEqual(duplicate, { membership: "joined", idempotent: true, activeMembers: 2 });
    const current = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    assert.equal(current.membershipRole, "member"); assert.equal(current.membershipStatus, "active");
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0].count, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'member_added\' AND "targetIdentityId"=$2', [room.id, student.identityId])).rows[0].count, 1);
    assert((await directory.listRooms(s, { tab: "my-rooms" })).items.some(item => item.id === room.id));
    assert(!(await directory.listRooms(s, { tab: "tutors", membership: "not_joined" })).items.some(item => item.id === room.id));
    const actions = (await membership.getRoomActions(s, { roomIds: [room.id] }))[room.id];
    assert.equal(actions.joinToken, null); assert(actions.leaveToken);
    assert.deepEqual(Object.keys(actions).sort(), ["joinToken", "leaveToken", "moderator", "owner", "requiresInvitation"].sort());
  });

  await t.test("private, approval, draft, locked, archived, suspended, expired and full rooms cannot be joined directly", async () => {
    for (const state of ["private", "approval_required", "draft", "locked", "archived", "suspended", "expired", "full"] as const) {
      const room = await core.createTutorRoom(o, config(`Denied direct join ${state}`, {
        ...(state === "private" || state === "approval_required" ? { visibility: state } : {}),
        ...(state === "draft" ? { status: "draft" } : {}), ...(state === "full" ? { maxMembers: 1 } : {}),
      }));
      if (["locked", "archived", "suspended"].includes(state)) await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status: state as "locked" | "archived" | "suspended" });
      if (state === "expired") {
        await f.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [room.id]);
        await waitForChatCondition(async () => (await f.pool.query('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [room.id])).rows[0].expired, "Synthetic expiry is current.");
      }
      const actions = await membership.getRoomActions(s, { roomIds: [room.id] }); assert(!actions[room.id]?.joinToken);
      // An authentic-looking fixture token cannot bypass fresh domain policy.
      const token = codec.encode(s, room.id, "join", null);
      await assert.rejects(membership.join(s, { roomId: room.id, token }), failure(state === "full" ? "CAPACITY_EXCEEDED" : "UNAVAILABLE"));
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0].count, 0);
    }
  });

  await t.test("under18, unknown-age, unverified, restricted and administrator accounts receive no admission authority", async () => {
    const room = await core.createPlatformRoom(a, config("Eligibility boundary"));
    for (const profile of [{ ageCategory: "under_18" }, { ageCategory: "unknown" }, { role: "tutor", tutorVerificationStatus: "unverified" }, { messagingStatus: "restricted" }, { noProfile: true }, { role: "admin" }] as const) {
      const member = await seedChatMember(f.pool, profile), actor = await chatActorFor(member);
      assert.deepEqual(await membership.getRoomActions(actor, { roomIds: [room.id] }), {});
      await assert.rejects(membership.join(actor, { roomId: room.id, token: codec.encode(actor, room.id, "join", null) }), failure("UNAVAILABLE"));
    }
  });

  await t.test("an old rendered join revalidates room suspension, owner verification and owner blocks", async () => {
    for (const revocation of ["suspension", "verification", "block"] as const) {
      const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await chatActorFor(tutor);
      const room = await core.createTutorRoom(actor, config(`Live ${revocation}`)), token = await tokenFor(s, room.id, "join");
      if (revocation === "suspension") await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status: "suspended" });
      else if (revocation === "verification") await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [tutor.userId]);
      else await createMessagingRepository(f.pool).blockUser(s, tutor.userId);
      await assert.rejects(membership.join(s, { roomId: room.id, token }), failure("UNAVAILABLE"));
      assert.deepEqual(await membership.getRoomActions(s, { roomIds: [room.id] }), {});
      assert((await membership.getRoomActions(other, { roomIds: [room.id] }))[room.id]?.joinToken || revocation !== "block", "A block edge must not affect unrelated members.");
    }
  });

  await t.test("voluntary leaving is self-only, idempotent and preserves private membership history", async () => {
    const room = await core.createTutorRoom(o, config("Private voluntary departure", { visibility: "private" }));
    await core.addMember(o, { roomId: room.id, userId: student.userId });
    const token = await tokenFor(s, room.id, "leave"), before = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    await assert.rejects(async () => membership.leave(other, { roomId: room.id, token }), failure("CONFLICT"));
    const left = await membership.leave(s, { roomId: room.id, token }), again = await membership.leave(s, { roomId: room.id, token });
    assert.deepEqual(left, { membership: "left", idempotent: false }); assert.deepEqual(again, { membership: "left", idempotent: true });
    const current = (await f.pool.query('SELECT "membershipStatus","membershipGeneration"::text,"historyStartSequence"::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0];
    assert.equal(current.membershipStatus, "left"); assert.equal(current.historyStartSequence, before.historyStartSequence);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'voluntary_departure\' AND "targetIdentityId"=$2', [room.id, student.identityId])).rows[0].count, 1);
    await assert.rejects(directory.getRoomDetails(s, { roomId: room.id }), failure("UNAVAILABLE"));
    assert(!(await directory.listRooms(s, { tab: "my-rooms" })).items.some(item => item.id === room.id));
    await assert.rejects(membership.getDepartureAction(s, { roomId: room.id }), failure("UNAVAILABLE"));
  });

  await t.test("owner compulsory membership and each involuntary restriction remain protected", async () => {
    const room = await core.createTutorRoom(o, config("Owner leave protection"));
    const actions = (await membership.getRoomActions(o, { roomIds: [room.id] }))[room.id]; assert.equal(actions.owner, true); assert.equal(actions.leaveToken, null);
    await assert.rejects(membership.getDepartureAction(o, { roomId: room.id }), failure("UNAVAILABLE"));
    await assert.rejects(membership.leave(o, { roomId: room.id, token: codec.encode(o, room.id, "leave", { status: "active", generation: "0", version: "0" }) }), failure("UNAVAILABLE"));
    for (const membershipStatus of ["removed", "restricted", "banned"] as const) {
      const room = await core.createTutorRoom(o, config(`Restriction ${membershipStatus}`));
      await membership.join(s, { roomId: room.id, token: await tokenFor(s, room.id, "join") });
      const oldLeave = await tokenFor(s, room.id, "leave"), member = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
      await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus });
      await assert.rejects(membership.leave(s, { roomId: room.id, token: oldLeave }), failure("CONFLICT"));
      await assert.rejects(membership.getDepartureAction(s, { roomId: room.id }), failure("UNAVAILABLE"));
      await assert.rejects(membership.join(s, { roomId: room.id, token: codec.encode(s, room.id, "join", null) }), failure("CONFLICT"));
      assert.equal((await f.pool.query('SELECT "membershipStatus" FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0].membershipStatus, membershipStatus);
    }
  });

  await t.test("rejoining resets moderator authority and history, and stale leave cannot remove the new membership", async () => {
    const room = await core.createTutorRoom(o, config("Generation and history fence"));
    await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Before membership" });
    await membership.join(s, { roomId: room.id, token: await tokenFor(s, room.id, "join") });
    const original = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    const ownMessage = await core.persistMessage(s, { roomId: room.id, expectedGeneration: original.membershipGeneration, body: "Historical authorship survives" });
    await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: original.membershipGeneration, expectedVersion: original.version, membershipRole: "moderator" });
    const oldLeave = await tokenFor(s, room.id, "leave");
    assert.equal((await membership.getDepartureAction(s, { roomId: room.id })).moderator, true);
    await membership.leave(s, { roomId: room.id, token: oldLeave });
    await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Sent while absent" });
    const rejoin = await tokenFor(s, room.id, "join");
    await membership.join(s, { roomId: room.id, token: rejoin });
    const current = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    assert.equal(current.membershipRole, "member"); assert.equal(current.historyStartSequence, "4"); assert.equal(current.lastReadSequence, "3"); assert.equal(current.lastReadAt, null);
    await assert.rejects(membership.leave(s, { roomId: room.id, token: oldLeave }), failure("CONFLICT"));
    const auditBeforeReplay = (await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [room.id])).rows[0].count;
    assert.equal((await membership.join(s, { roomId: room.id, token: rejoin })).idempotent, true);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [room.id])).rows[0].count, auditBeforeReplay);
    const sentAfter = await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "After new membership" });
    const history = await core.listMessages(s, { roomId: room.id, expectedGeneration: current.membershipGeneration });
    assert.deepEqual(history.items.map(message => message.id), [sentAfter.message.id]);
    const stored = await f.pool.query('SELECT "senderIdentityId",body FROM chat_room_message WHERE id=$1', [ownMessage.message.id]);
    assert.deepEqual(stored.rows, [{ senderIdentityId: student.identityId, body: "Historical authorship survives" }]);
  });

  await t.test("minimal departure works after content access loss without leaking room metadata", async () => {
    for (const loss of ["suspension", "owner verification", "block", "age", "messaging"] as const) {
      const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await chatActorFor(tutor), person = await seedChatMember(f.pool), memberActor = await chatActorFor(person);
      const room = await core.createTutorRoom(actor, config(`Protected content ${loss}`, { visibility: "private" }));
      await core.addMember(actor, { roomId: room.id, userId: person.userId });
      if (loss === "suspension") await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status: "suspended" });
      else if (loss === "owner verification") await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [tutor.userId]);
      else if (loss === "block") await createMessagingRepository(f.pool).blockUser(memberActor, tutor.userId);
      else if (loss === "age") await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [person.userId]);
      else await f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [person.userId]);
      await assert.rejects(directory.getRoomDetails(memberActor, { roomId: room.id }), failure("UNAVAILABLE"));
      assert.deepEqual(await membership.getRoomActions(memberActor, { roomIds: [room.id] }), {});
      const departure = await membership.getDepartureAction(memberActor, { roomId: room.id });
      assert.deepEqual(Object.keys(departure).sort(), ["leaveToken", "moderator"]);
      const encoded = JSON.stringify(departure); for (const hidden of [room.name, person.identityId, tutor.identityId, "visibility", "membershipGeneration", "historyStartSequence", "lastReadSequence"]) assert(!encoded.includes(hidden));
      assert.deepEqual(await membership.leave(memberActor, { roomId: room.id, token: departure.leaveToken }), { membership: "left", idempotent: false });
    }
  });

  await t.test("account/session switching and revocation cannot apply an original action", async () => {
    const room = await core.createPlatformRoom(a, config("Account-bound actions")), person = await seedChatMember(f.pool), actor = await chatActorFor(person);
    const token = await tokenFor(actor, room.id, "join");
    await assert.rejects(async () => membership.join(other, { roomId: room.id, token }), failure("CONFLICT"));
    const sessionId = randomUUID(); await f.pool.query('INSERT INTO session (id,token,"expiresAt","updatedAt","userId") VALUES ($1,$2,clock_timestamp()+interval \'1 hour\',clock_timestamp(),$3)', [sessionId, randomUUID(), person.userId]);
    await assert.rejects(async () => membership.join(await chatActorFor({ userId: person.userId, sessionId }), { roomId: room.id, token }), failure("CONFLICT"));
    await f.pool.query('DELETE FROM session WHERE id=$1', [person.sessionId]);
    await assert.rejects(membership.join(actor, { roomId: room.id, token }), failure("AUTHENTICATION_REQUIRED"));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1', [room.id])).rows[0].count, 0);
  });

  await t.test("room membership grants no unsolicited private messaging rights or notifications", async () => {
    const room = await core.createTutorRoom(o, config("Private messaging remains independent"));
    const before = (await f.pool.query('SELECT (SELECT count(*) FROM push_notification_job) AS push,(SELECT count(*) FROM email_notification_intent) AS email,(SELECT count(*) FROM messaging_sync_change) AS sync')).rows;
    await membership.join(s, { roomId: room.id, token: await tokenFor(s, room.id, "join") });
    await assert.rejects(createMessagingRepository(f.pool).createConversation(o, { tutorUserId: student.userId, subject: "Unsolicited private contact", initialMessage: "Room membership is separate." }));
    await membership.leave(s, { roomId: room.id, token: await tokenFor(s, room.id, "leave") });
    assert.deepEqual((await f.pool.query('SELECT (SELECT count(*) FROM push_notification_job) AS push,(SELECT count(*) FROM email_notification_intent) AS email,(SELECT count(*) FROM messaging_sync_change) AS sync')).rows, before);
  });
});

test("member admission races use the canonical room lock and roll back failed audits", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), membership = createRoomMembershipRepository(f.pool, { secret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const first = await seedChatMember(f.pool), second = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(first), other = await chatActorFor(second);
  const joinToken = async (actor: typeof s, roomId: string) => { const token = (await membership.getRoomActions(actor, { roomIds: [roomId] }))[roomId]?.joinToken; assert(token); return token; };
  const leaveToken = async (actor: typeof s, roomId: string) => (await membership.getDepartureAction(actor, { roomId })).leaveToken;
  const state = async (roomId: string) => (await f.pool.query<{ status: string; maxMembers: number; count: number }>('SELECT r.status,r."maxMembers",(SELECT count(*)::int FROM chat_room_member m WHERE m."roomId"=r.id AND m."membershipStatus"=\'active\') AS count FROM chat_room r WHERE r.id=$1', [roomId])).rows[0];

  await t.test("two final-slot joins admit exactly one and preserve capacity", async () => {
    const room = await core.createTutorRoom(o, config("Final available slot", { maxMembers: 2 }));
    const one = await joinToken(s, room.id), two = await joinToken(other, room.id);
    const results = await Promise.allSettled([membership.join(s, { roomId: room.id, token: one }), membership.join(other, { roomId: room.id, token: two })]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const denied = results.find(result => result.status === "rejected"); assert(denied && denied.status === "rejected" && denied.reason instanceof ChatRoomError); assert.equal(denied.reason.code, "CAPACITY_EXCEEDED");
    assert.equal((await state(room.id)).count, 2);
  });
  await t.test("duplicate joins in separate tabs commit one membership and one logical audit", async () => {
    const room = await core.createTutorRoom(o, config("Two-tab duplicate join")), token = await joinToken(s, room.id);
    const results = await Promise.all([membership.join(s, { roomId: room.id, token }), membership.join(s, { roomId: room.id, token })]);
    assert.deepEqual(results.map(result => result.idempotent).sort(), [false, true]);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND "eventType"=\'member_added\'', [room.id, first.identityId])).rows[0].count, 1);
    assert.equal((await state(room.id)).count, 2);
  });
  await t.test("a departure racing admission preserves serial capacity outcomes", async () => {
    const room = await core.createTutorRoom(o, config("Concurrent join and leave", { maxMembers: 2 }));
    const secondToken = await joinToken(other, room.id);
    await membership.join(s, { roomId: room.id, token: await joinToken(s, room.id) });
    const token = await leaveToken(s, room.id);
    const results = await Promise.allSettled([membership.leave(s, { roomId: room.id, token }), membership.join(other, { roomId: room.id, token: secondToken })]);
    assert.equal(results[0].status, "fulfilled");
    const current = await state(room.id); assert(current.count >= 1 && current.count <= current.maxMembers);
    if (results[1].status === "rejected") assert(failure("CAPACITY_EXCEEDED")(results[1].reason));
  });
  for (const status of ["locked", "suspended"] as const) await t.test(`joining racing room ${status} stays transactionally ordered`, async () => {
    const room = await core.createTutorRoom(o, config(`Join race ${status}`)), token = await joinToken(s, room.id);
    const results = await Promise.allSettled([membership.join(s, { roomId: room.id, token }), core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status })]);
    assert.equal(results[1].status, "fulfilled"); assert.equal((await state(room.id)).status, status);
    if (results[0].status === "rejected") assert(failure("UNAVAILABLE")(results[0].reason));
    assert((await state(room.id)).count <= room.maxMembers);
  });
  await t.test("joining racing capacity reduction never exceeds the final configured maximum", async () => {
    const room = await core.createTutorRoom(o, config("Capacity reduction race", { maxMembers: 3 })), token = await joinToken(s, room.id);
    const results = await Promise.allSettled([membership.join(s, { roomId: room.id, token }), core.updateRoom(a, { roomId: room.id, expectedVersion: room.version, maxMembers: 1 })]);
    assert(results.some(result => result.status === "fulfilled"));
    const current = await state(room.id); assert(current.count <= current.maxMembers);
  });
  await t.test("a restriction racing rejoining cannot be bypassed with an old LEFT fence", async () => {
    const room = await core.createTutorRoom(o, config("Rejoin restriction race"));
    await membership.join(s, { roomId: room.id, token: await joinToken(s, room.id) });
    await membership.leave(s, { roomId: room.id, token: await leaveToken(s, room.id) });
    const token = await joinToken(s, room.id), prior = (await f.pool.query('SELECT "membershipGeneration"::text,version::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, first.identityId])).rows[0];
    const results = await Promise.allSettled([membership.join(s, { roomId: room.id, token }), core.changeMembership(o, { roomId: room.id, userId: first.userId, expectedGeneration: prior.membershipGeneration, expectedVersion: prior.version, membershipStatus: "restricted" })]);
    assert(results.some(result => result.status === "fulfilled"));
    if (results[1].status === "fulfilled") {
      assert.equal(results[0].status, "rejected"); assert.equal((await f.pool.query('SELECT "membershipStatus" FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, first.identityId])).rows[0].membershipStatus, "restricted");
    }
  });
  await t.test("failed join and departure audit insertion roll back membership changes", async () => {
    const room = await core.createTutorRoom(o, config("Audit rollback room")), token = await joinToken(s, room.id);
    await f.pool.query(`CREATE FUNCTION fail_membership_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."eventType" IN ('member_added','voluntary_departure') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Disposable audit fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fault_membership_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION fail_membership_audit()`);
    await assert.rejects(membership.join(s, { roomId: room.id, token }), failure("CONFLICT")); assert.equal((await state(room.id)).count, 1);
    await f.pool.query('DROP TRIGGER fault_membership_audit ON chat_room_audit_event');
    await membership.join(s, { roomId: room.id, token }); const leave = await leaveToken(s, room.id);
    await f.pool.query('CREATE TRIGGER fault_membership_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION fail_membership_audit()');
    await assert.rejects(membership.leave(s, { roomId: room.id, token: leave }), failure("CONFLICT")); assert.equal((await state(room.id)).count, 2);
    await f.pool.query('DROP TRIGGER fault_membership_audit ON chat_room_audit_event; DROP FUNCTION fail_membership_audit()');
    assert.equal((await membership.leave(s, { roomId: room.id, token: leave })).membership, "left");
  });
});

test("member write budget is durable, independent and available for canonical departure after content loss", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), person = await seedChatMember(f.pool, { messagingStatus: "restricted", ageCategory: "unknown" }), actor = await chatActorFor(person);
  const first = createRoomMembershipRepository(f.pool, { secret, writeLimit: 2 }), second = createRoomMembershipRepository(f.pool, { secret, writeLimit: 2 });
  assert.equal((await first.rateLimit(actor)).allowed, true); assert.equal((await second.rateLimit(actor)).allowed, true);
  const denied = await first.rateLimit(actor); assert.equal(denied.allowed, false); assert(denied.retryAfter >= 1 && denied.retryAfter <= 60);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member_rate_limit WHERE "userId"=$1', [person.userId])).rows[0].count, 1);
  assert.deepEqual((await f.pool.query('SELECT (SELECT count(*) FROM chat_room_tutor_rate_limit) AS tutor,(SELECT count(*) FROM chat_room_admin_rate_limit) AS admin,(SELECT count(*) FROM messaging_api_rate_limit) AS private')).rows[0], { tutor: "0", admin: "0", private: "0" });
  await f.pool.query('UPDATE chat_room_member_rate_limit SET "windowExpiresAt"=clock_timestamp()-interval \'1 millisecond\' WHERE "userId"=$1', [person.userId]);
  assert.equal((await second.rateLimit(actor)).allowed, true);
  await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [person.userId]);
  await assert.rejects(first.rateLimit(actor), failure("NOT_AUTHORIZED"));
  await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [person.userId]); await f.pool.query('DELETE FROM session WHERE id=$1', [person.sessionId]);
  await assert.rejects(first.rateLimit(actor), failure("AUTHENTICATION_REQUIRED"));
  assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM information_schema.role_table_grants WHERE table_schema=current_schema() AND table_name='chat_room_member_rate_limit' AND grantee='PUBLIC'`)).rows[0].count, 0);
});

test("additive member-budget upgrade preserves populated021 chat/history and existing privileges", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  for (const name of ["017_chat_room_foundations.sql", "018_chat_room_permission_corrections.sql", "019_chat_room_administrator_requests.sql", "020_chat_room_tutor_requests.sql", "021_chat_room_lifecycle_and_audit_corrections.sql"]) await f.applyMigration(name);
  const core = createChatRoomRepository(f.pool), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), s = await chatActorFor(student), room = await core.createTutorRoom(o, config("Preserved021 membership and audit"));
  await core.joinRoom(s, { roomId: room.id });
  // Keep this fixture at021: the current writer needs033, while this ordinary
  // INSERT retains021's generation, sequence-allocation and immutable guard.
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room.id, owner.identityId, "Preserved existing group authorship"]);
  const tables = (await f.pool.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename')).rows.map(row => row.name);
  const snapshot = async () => Promise.all(tables.map(async name => {
    assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
    return { name, rows: (await f.pool.query(`SELECT to_jsonb(record) AS row FROM "${name}" record ORDER BY to_jsonb(record)::text`)).rows };
  }));
  const privileges = async () => (await f.pool.query(`SELECT c.relname,c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [tables])).rows;
  const before = await snapshot(), aclBefore = await privileges();
  await f.applyMigration("022_chat_room_member_rate_limit.sql");
  assert.deepEqual(await snapshot(), before); assert.deepEqual(await privileges(), aclBefore);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member_rate_limit')).rows[0].count, 0);
  assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
    LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) acl WHERE n.nspname=current_schema() AND c.relname='chat_room_member_rate_limit' AND acl.grantee=0`)).rows[0].count, 0);
  const own = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
  assert.equal(own.historyStartSequence, "1"); assert.equal(own.lastReadSequence, "0");
});
