import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError, type CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, linkGuardian, ownChatMembership, rejectedChatTransaction, seedChatMember, type ChatMemberFixture } from "../chat-test-helpers.js";

const configuration = (name: string, extra: Partial<CreateRoomInput> = {}): CreateRoomInput => ({ name, status: "active", visibility: "public", audience: "adults", postingMode: "all_members", ...extra });
const chatFailure = (code?: string) => (error: unknown) => error instanceof ChatRoomError && (code === undefined || error.code === code);

test("chat ownership, participation and independent private-message permissions", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const otherTutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), parent = await seedChatMember(f.pool, { role: "parent_guardian" });
  const a = await chatActorFor(admin), o = await chatActorFor(owner), ot = await chatActorFor(otherTutor), s = await chatActorFor(student), p = await chatActorFor(parent);

  await t.test("platform management is independent of an administrator's ordinary participation profile", async () => {
    const room = await repository.createPlatformRoom(a, configuration("Platform foundation"));
    assert.equal(room.ownershipType, "platform"); assert.equal(room.ownerIdentityId, null); assert.equal(room.createdByIdentityId, admin.identityId);
    assert.equal((await repository.getRoomForManagement(a, { roomId: room.id })).id, room.id);
    await assert.rejects(repository.createPlatformRoom(o, configuration("Tutor cannot create platform")), chatFailure());
    await assert.rejects(repository.listMessages(a, { roomId: room.id, expectedGeneration: "0", limit: 10 }), chatFailure());
    await assert.rejects(repository.persistMessage(a, { roomId: room.id, expectedGeneration: "0", body: "Administration does not grant body access." }), chatFailure());
  });
  await t.test("eligible tutor ownership is authoritative and occupies exactly one active membership slot", async () => {
    const room = await repository.createTutorRoom(o, configuration("Tutor foundation", { maxMembers: 2 }));
    assert.equal(room.ownershipType, "tutor"); assert.equal(room.ownerIdentityId, owner.identityId); assert.equal(room.createdByIdentityId, owner.identityId);
    const member = ownChatMembership(await repository.getMembership(o, { roomId: room.id }));
    assert.equal(member.identityId, owner.identityId); assert.equal(member.membershipStatus, "active"); assert.equal(member.membershipGeneration, "0");
    await repository.joinRoom(s, { roomId: room.id });
    await assert.rejects(repository.joinRoom(p, { roomId: room.id }), chatFailure("CAPACITY_EXCEEDED"));
    await assert.rejects(repository.leaveRoom(o, { roomId: room.id, expectedGeneration: member.membershipGeneration, expectedVersion: member.version }), chatFailure());
    await assert.rejects(repository.getRoomForManagement(ot, { roomId: room.id }), chatFailure());
    assert.equal((await repository.getRoomForManagement(a, { roomId: room.id })).ownerIdentityId, owner.identityId);
  });
  for (const [label, profile] of [
    ["unverified tutor", { role: "tutor", tutorVerificationStatus: "unverified" }],
    ["under-18 tutor", { role: "tutor", ageCategory: "under_18", tutorVerificationStatus: "verified" }],
    ["unknown-age tutor", { role: "tutor", ageCategory: "unknown", tutorVerificationStatus: "verified" }],
    ["missing tutor profile", { role: "tutor", noProfile: true }],
    ["suspended account", { role: "tutor", tutorVerificationStatus: "verified", banned: true }],
    ["restricted messaging", { role: "tutor", tutorVerificationStatus: "verified", messagingStatus: "restricted" }],
  ] as const) await t.test(`${label} cannot create a tutor room`, async () => {
    const member = await seedChatMember(f.pool, profile);
    await assert.rejects(repository.createTutorRoom(await chatActorFor(member), configuration(`Denied ${label}`)), chatFailure());
  });
  await t.test("membership in a room never grants a tutor permission to initiate private contact", async () => {
    const room = await repository.createTutorRoom(o, configuration("Separate private permissions"));
    await repository.joinRoom(s, { roomId: room.id });
    const privateMessages = createMessagingRepository(f.pool);
    await assert.rejects(privateMessages.createConversation(o, { subject: "Unsolicited private contact", tutorUserId: student.userId, initialMessage: "Room membership is not private authority." }));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM conversation')).rows[0].count, 0);
  });
  await t.test("client ownership and server eligibility claims are rejected rather than adopted", async () => {
    const supplied = { ...configuration("Untrusted ownership"), ownerIdentityId: otherTutor.identityId, tutorVerificationStatus: "verified" } as unknown as CreateRoomInput;
    await assert.rejects(repository.createTutorRoom(o, supplied), chatFailure("INVALID_INPUT"));
  });
});

test("chat persistence integrity, audit atomicity and notification isolation", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), s = await chatActorFor(student);
  const notificationCounts = async () => (await f.pool.query(`SELECT
    (SELECT count(*)::int FROM push_notification_job) AS push,
    (SELECT count(*)::int FROM email_notification_intent) AS email,
    (SELECT count(*)::int FROM messaging_sync_change) AS private_sync`)).rows[0];
  await t.test("idempotent room sends persist one original body and reject a changed request", async () => {
    const room = await repository.createTutorRoom(o, configuration("Idempotent room persistence"));
    const membership = ownChatMembership(await repository.getMembership(o, { roomId: room.id }));
    const before = await notificationCounts(), key = randomUUID();
    const input = { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "A single persistent group message.", clientMessageId: key };
    const first = await repository.persistMessage(o, input), again = await repository.persistMessage(o, input);
    assert.equal(first.idempotent, false); assert.equal(again.idempotent, true); assert.equal(again.message.id, first.message.id);
    await assert.rejects(repository.persistMessage(o, { ...input, body: "A changed idempotent request." }), chatFailure("IDEMPOTENCY_CONFLICT"));
    const other = await repository.createTutorRoom(o, configuration("Other idempotency room"));
    await assert.rejects(repository.persistMessage(o, { ...input, roomId: other.id }), chatFailure("IDEMPOTENCY_CONFLICT"));
    const stored = await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [room.id]); assert.equal(stored.rows[0].count, 1);
    assert.deepEqual(await notificationCounts(), before, "Group persistence must not enqueue private messaging, push or email work.");
    assert.equal((await repository.getRoomForManagement(o, { roomId: room.id })).nextMessageSequence, "2");
  });
  await t.test("database constraints reject invalid ownership, roles, membership and sender integrity", async () => {
    const room = await repository.createTutorRoom(o, configuration("Raw structural constraints"));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name) VALUES ($1,$2,$3,$4)', ["platform", owner.identityId, owner.identityId, "Invalid platform owner"]));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room ("ownershipType","createdByIdentityId",name) VALUES ($1,$2,$3)', ["tutor", owner.identityId, "Missing tutor owner"]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room SET "ownerIdentityId"=$1 WHERE id=$2', [outsider.identityId, room.id]));
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room SET "maxMembers"=0 WHERE id=$1', [room.id]));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [room.id, owner.identityId]));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,$3)', [room.id, outsider.identityId, "owner"]));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_member ("roomId","identityId","membershipStatus") VALUES ($1,$2,$3)', [room.id, outsider.identityId, "pending"]));
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room.id, outsider.identityId, "A non-member cannot author this message."]));
  });
  await t.test("removed and restricted memberships cannot send and old messages preserve authorship", async () => {
    for (const status of ["removed", "restricted", "banned"] as const) {
      const room = await repository.createTutorRoom(o, configuration(`Membership ${status}`));
      const membership = await repository.joinRoom(s, { roomId: room.id });
      const sent = await repository.persistMessage(s, { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "An immutable original author." });
      const changed = await repository.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: status });
      await assert.rejects(repository.persistMessage(s, { roomId: room.id, expectedGeneration: changed.membershipGeneration, body: "A restricted membership cannot send." }), chatFailure());
      await assert.rejects(repository.persistMessage(s, { roomId: room.id, expectedGeneration: "999999", body: "A denied user must not probe the current generation." }), chatFailure("UNAVAILABLE"));
      assert(!(await repository.discoverRooms(s, { limit: 100 })).items.some(item => item.id === room.id));
      assert.equal((await f.pool.query('SELECT "senderIdentityId" FROM chat_room_message WHERE id=$1', [sent.message.id])).rows[0].senderIdentityId, student.identityId);
      await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,$3,$4)', [room.id, student.identityId, changed.membershipGeneration, "Direct SQL also checks membership state."]));
    }
  });
  await t.test("original messages, ownership and append-only audits cannot be silently rewritten", async () => {
    const room = await repository.createTutorRoom(o, configuration("Historical integrity"));
    const membership = ownChatMembership(await repository.getMembership(o, { roomId: room.id }));
    const message = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "Preserved evidence." });
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_message SET body=$1 WHERE id=$2', ["Rewritten original", message.message.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_message WHERE id=$1', [message.message.id]));
    const audit = (await f.pool.query('SELECT id FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY "createdAt",id LIMIT 1', [room.id])).rows[0]; assert(audit);
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_audit_event SET metadata=$1 WHERE id=$2', [JSON.stringify({ body: "not allowed" }), audit.id]));
    await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_audit_event WHERE id=$1', [audit.id]));
  });
  await t.test("audit failure rolls back the room mutation and stale versions cannot mutate config", async () => {
    const room = await repository.createTutorRoom(o, configuration("Atomic room changes"));
    const initialAudits = (await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [room.id])).rows[0].count;
    await f.pool.query(`CREATE FUNCTION chat_test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Controlled audit fixture failure.'; END $$;
      CREATE TRIGGER zz_chat_test_reject_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION chat_test_reject_audit()`);
    try { await assert.rejects(repository.updateRoom(o, { roomId: room.id, expectedVersion: room.version, name: "Must roll back this name" }), chatFailure()); }
    finally { await f.pool.query('DROP TRIGGER zz_chat_test_reject_audit ON chat_room_audit_event'); await f.pool.query('DROP FUNCTION chat_test_reject_audit()'); }
    const after = await repository.getRoomForManagement(o, { roomId: room.id }); assert.equal(after.name, room.name); assert.equal(after.version, room.version);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [room.id])).rows[0].count, initialAudits);
    const changed = await repository.updateRoom(o, { roomId: room.id, expectedVersion: room.version, name: "Committed new name" });
    assert(BigInt(changed.version) > BigInt(room.version));
    await assert.rejects(repository.updateRoom(o, { roomId: room.id, expectedVersion: room.version, name: "A stale overwrite" }), chatFailure("CONFLICT"));
  });
});

test("chat room lifecycle and immediate owner/account revocation", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }); const a = await chatActorFor(admin);
  const roomFor = async () => {
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), member = await seedChatMember(f.pool);
    const actor = await chatActorFor(owner), student = await chatActorFor(member);
    const room = await repository.createTutorRoom(actor, configuration("Current ownership authority"));
    const membership = await repository.joinRoom(student, { roomId: room.id });
    const own = ownChatMembership(await repository.getMembership(actor, { roomId: room.id }));
    const sent = await repository.persistMessage(actor, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "Retained room history." });
    return { owner, actor, member, student, membership, room, sent };
  };
  await t.test("locked rooms permit existing reads but deny joining and posting", async () => {
    const r = await roomFor(), outsider = await seedChatMember(f.pool);
    await repository.changeRoomStatus(r.actor, { roomId: r.room.id, expectedVersion: r.room.version, status: "locked" });
    assert.equal((await repository.listMessages(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, limit: 10 })).items.length, 1);
    await assert.rejects(repository.joinRoom(await chatActorFor(outsider), { roomId: r.room.id }), chatFailure());
    await assert.rejects(repository.persistMessage(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "Locked rooms cannot post." }), chatFailure());
    await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,$3,$4)', [r.room.id, r.member.identityId, r.membership.membershipGeneration, "Direct SQL must honor room lock."]));
  });
  await t.test("archived rooms retain only current authorised history and leave discovery", async () => {
    const r = await roomFor();
    const archived = await repository.changeRoomStatus(r.actor, { roomId: r.room.id, expectedVersion: r.room.version, status: "archived" });
    assert(archived.archivedAt); assert.equal((await repository.listMessages(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, limit: 10 })).items.length, 1);
    assert(!(await repository.discoverRooms(r.student, { limit: 100 })).items.some(room => room.id === r.room.id));
    await assert.rejects(repository.persistMessage(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "Archive denies new messages." }), chatFailure());
  });
  await t.test("platform suspension cannot be undone by the tutor owner", async () => {
    const r = await roomFor();
    const suspended = await repository.changeRoomStatus(a, { roomId: r.room.id, expectedVersion: r.room.version, status: "suspended" });
    await assert.rejects(repository.changeRoomStatus(r.actor, { roomId: r.room.id, expectedVersion: suspended.version, status: "active" }), chatFailure());
    await assert.rejects(repository.listMessages(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, limit: 10 }), chatFailure());
    assert.equal((await repository.getRoomForManagement(a, { roomId: r.room.id })).status, "suspended");
  });
  await t.test("authorised removal of a deleted ordinary member frees capacity without deleting authorship", async () => {
    const r = await roomFor(), incoming = await seedChatMember(f.pool), next = await chatActorFor(incoming);
    await repository.updateRoom(r.actor, { roomId: r.room.id, expectedVersion: r.room.version, maxMembers: 2 });
    const authored = await repository.persistMessage(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "A departed member's retained original contribution." });
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [r.member.userId]);
    await assert.rejects(repository.joinRoom(next, { roomId: r.room.id }), chatFailure("CAPACITY_EXCEEDED"));
    const removed = await repository.removeDeletedMember(r.actor, { roomId: r.room.id, identityId: r.member.identityId, expectedGeneration: r.membership.membershipGeneration, expectedVersion: r.membership.version });
    assert.equal(removed.membershipStatus, "removed");
    await repository.joinRoom(next, { roomId: r.room.id });
    assert.equal((await f.pool.query('SELECT "senderIdentityId" FROM chat_room_message WHERE id=$1', [authored.message.id])).rows[0].senderIdentityId, r.member.identityId);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [r.room.id])).rows[0].count, 2);
  });
  const changes: readonly [string, (member: ChatMemberFixture) => Promise<unknown>][] = [
    ["verification revoked", member => f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["unverified", member.userId])],
    ["owner suspended", member => f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [member.userId])],
    ["owner role changed", member => f.pool.query('UPDATE "user" SET role=$1 WHERE id=$2', ["student", member.userId])],
    ["owner age lost", member => f.pool.query('UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', ["unknown", member.userId])],
    ["owner messaging restricted", member => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["restricted", member.userId])],
    ["owner account deleted", member => f.pool.query('DELETE FROM "user" WHERE id=$1', [member.userId])],
  ];
  for (const [label, change] of changes) await t.test(`${label} immediately closes ordinary room access without losing history`, async () => {
    const r = await roomFor(); await change(r.owner);
    await assert.rejects(repository.listMessages(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, limit: 10 }), chatFailure());
    await assert.rejects(repository.persistMessage(r.student, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "Stale owner availability cannot send." }), chatFailure());
    assert.equal((await repository.getRoomForManagement(a, { roomId: r.room.id })).ownerIdentityId, r.owner.identityId);
    assert.equal((await f.pool.query('SELECT "senderIdentityId" FROM chat_room_message WHERE id=$1', [r.sent.message.id])).rows[0].senderIdentityId, r.owner.identityId);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room WHERE id=$1', [r.room.id])).rows[0].count, 1);
    if (label === "owner account deleted") await assert.rejects(repository.removeDeletedMember(a, { roomId: r.room.id, identityId: r.owner.identityId, expectedGeneration: "0", expectedVersion: "0" }), chatFailure("UNAVAILABLE"));
  });
  await t.test("deleting the creating administrator does not orphan or transfer a platform room", async () => {
    const creator = await seedChatMember(f.pool, { role: "admin", noProfile: true }), c = await chatActorFor(creator);
    const room = await repository.createPlatformRoom(c, configuration("Independent platform ownership"));
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [creator.userId]);
    const retained = await repository.getRoomForManagement(a, { roomId: room.id });
    assert.equal(retained.ownershipType, "platform"); assert.equal(retained.ownerIdentityId, null); assert.equal(retained.createdByIdentityId, creator.identityId);
    assert.equal((await f.pool.query('SELECT "userId" FROM messaging_identity WHERE id=$1', [creator.identityId])).rows[0].userId, null);
  });
});

test("chat discovery, admission, posting and private read boundaries", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const member = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool), moderator = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), m = await chatActorFor(member), x = await chatActorFor(outsider), mod = await chatActorFor(moderator);
  await t.test("public and approval rooms are discoverable while private rooms stay concealed", async () => {
    const publicRoom = await repository.createTutorRoom(o, configuration("Public discovery"));
    const approval = await repository.createTutorRoom(o, configuration("Approval discovery", { visibility: "approval_required" }));
    const privateRoom = await repository.createTutorRoom(o, configuration("Private discovery", { visibility: "private" }));
    const found = await repository.discoverRooms(m, { limit: 100 });
    assert(found.items.some(room => room.id === publicRoom.id)); assert(found.items.some(room => room.id === approval.id)); assert(!found.items.some(room => room.id === privateRoom.id));
    const hidden = async (roomId: string) => { try { await repository.getRoom(x, { roomId }); assert.fail("An outsider retrieved a private room."); } catch (error) { assert(error instanceof ChatRoomError); return { code: error.code, message: error.message }; } };
    assert.deepEqual(await hidden(privateRoom.id), await hidden(randomUUID()));
    await assert.rejects(repository.joinRoom(m, { roomId: approval.id }), chatFailure());
    await assert.rejects(repository.joinRoom(m, { roomId: privateRoom.id }), chatFailure());
    await repository.addMember(o, { roomId: approval.id, userId: member.userId });
    await repository.addMember(o, { roomId: privateRoom.id, userId: member.userId });
    assert.equal((await repository.getRoom(m, { roomId: privateRoom.id })).id, privateRoom.id);
  });
  await t.test("private-room membership mutation never reveals a target or generation through conflict errors", async () => {
    const room = await repository.createTutorRoom(o, configuration("Private conflict concealment", { visibility: "private" }));
    const membership = await repository.addMember(o, { roomId: room.id, userId: member.userId });
    const attempt = async (roomId: string, userId: string, generation: string, version: string) => {
      try { await repository.changeMembership(x, { roomId, userId, expectedGeneration: generation, expectedVersion: version, membershipStatus: "removed" }); assert.fail("An outsider mutated private membership."); }
      catch (error) { assert(error instanceof ChatRoomError); assert.equal(error.code, "UNAVAILABLE"); return { code: error.code, message: error.message }; }
    };
    const unavailable = await attempt(randomUUID(), member.userId, "999999", "999999");
    assert.deepEqual(await attempt(room.id, member.userId, membership.membershipGeneration, membership.version), unavailable);
    assert.deepEqual(await attempt(room.id, member.userId, "999999", "999999"), unavailable);
    assert.deepEqual(await attempt(room.id, randomUUID(), "999999", "999999"), unavailable);
    for (const identityId of [member.identityId, randomUUID()]) await assert.rejects(repository.removeDeletedMember(x, { roomId: room.id, identityId, expectedGeneration: "999999", expectedVersion: "999999" }), chatFailure("UNAVAILABLE"));
    assert.equal((await repository.getMembership(o, { roomId: room.id, userId: member.userId }))?.membershipStatus, "active");
  });
  await t.test("a current generation admits only messages at or after its membership boundary", async () => {
    const room = await repository.createTutorRoom(o, configuration("Membership history"));
    const own = ownChatMembership(await repository.getMembership(o, { roomId: room.id }));
    const old = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "Before first admission." });
    const first = await repository.joinRoom(m, { roomId: room.id });
    assert.equal(first.historyStartSequence, "2"); assert.equal(first.lastReadSequence, "1");
    const beforeLeave = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "During the first membership." });
    let history = await repository.listMessages(m, { roomId: room.id, expectedGeneration: first.membershipGeneration, limit: 100 });
    assert.deepEqual(history.items.map(message => message.id), [beforeLeave.message.id]); assert(!history.items.some(message => message.id === old.message.id));
    const left = await repository.leaveRoom(m, { roomId: room.id, expectedGeneration: first.membershipGeneration, expectedVersion: first.version });
    await assert.rejects(repository.listMessages(m, { roomId: room.id, expectedGeneration: first.membershipGeneration, limit: 100 }), chatFailure());
    await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "While membership is left." });
    const rejoined = await repository.joinRoom(m, { roomId: room.id, expectedGeneration: left.membershipGeneration });
    assert(BigInt(rejoined.membershipGeneration) > BigInt(left.membershipGeneration)); assert.equal(rejoined.historyStartSequence, "4"); assert.equal(rejoined.lastReadSequence, "3");
    const current = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "After a fresh membership." });
    history = await repository.listMessages(m, { roomId: room.id, expectedGeneration: rejoined.membershipGeneration, limit: 100 });
    assert.deepEqual(history.items.map(message => message.id), [current.message.id]);
    await assert.rejects(repository.persistMessage(m, { roomId: room.id, expectedGeneration: first.membershipGeneration, body: "An old generation must not send." }), chatFailure());
    const stored = await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [room.id]); assert.equal(stored.rows[0].count, 4);
  });
  await t.test("read cursors are monotonic, cannot pass a real room message, and stay private", async () => {
    const room = await repository.createTutorRoom(o, configuration("Private read state"));
    const membership = await repository.joinRoom(m, { roomId: room.id });
    await repository.joinRoom(x, { roomId: room.id });
    const own = ownChatMembership(await repository.getMembership(o, { roomId: room.id }));
    const first = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "Read one." });
    const second = await repository.persistMessage(o, { roomId: room.id, expectedGeneration: own.membershipGeneration, body: "Read two." });
    await repository.advanceRead(m, { roomId: room.id, expectedGeneration: membership.membershipGeneration, sequence: second.message.messageSequence });
    await repository.advanceRead(m, { roomId: room.id, expectedGeneration: membership.membershipGeneration, sequence: first.message.messageSequence });
    const state = ownChatMembership(await repository.getMembership(m, { roomId: room.id })); assert.equal(state.lastReadSequence, second.message.messageSequence);
    await assert.rejects(repository.advanceRead(m, { roomId: room.id, expectedGeneration: membership.membershipGeneration, sequence: "9999" }), chatFailure());
    await assert.rejects(repository.listMembers(x, { roomId: room.id, limit: 100 }), chatFailure());
    const visible = await repository.listMembers(o, { roomId: room.id, limit: 100 });
    for (const row of visible.items) for (const field of ["lastReadSequence", "lastReadAt"]) assert(!Object.hasOwn(row, field));
    const another = await repository.getMembership(o, { roomId: room.id, userId: member.userId });
    assert(another);
    for (const field of ["lastReadSequence", "lastReadAt"]) assert(!Object.hasOwn(another, field), "A manager must not receive another member's private read cursor.");
  });
  await t.test("moderator powers stay room-scoped and posting modes do not follow read access", async () => {
    const room = await repository.createTutorRoom(o, configuration("Moderator posting", { postingMode: "moderators_only" }));
    const ordinary = await repository.joinRoom(m, { roomId: room.id });
    const elevated = await repository.addMember(o, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
    await repository.listMessages(m, { roomId: room.id, expectedGeneration: ordinary.membershipGeneration, limit: 10 });
    await assert.rejects(repository.persistMessage(m, { roomId: room.id, expectedGeneration: ordinary.membershipGeneration, body: "Reading alone cannot post." }), chatFailure());
    await repository.persistMessage(mod, { roomId: room.id, expectedGeneration: elevated.membershipGeneration, body: "Room-scoped moderator message." });
    await assert.rejects(repository.changeRoomStatus(mod, { roomId: room.id, status: "suspended", expectedVersion: room.version }), chatFailure());
    const other = await repository.createTutorRoom(o, configuration("Different moderation scope"));
    await assert.rejects(repository.addMember(mod, { roomId: other.id, userId: outsider.userId }), chatFailure());
    const ownerOnly = await repository.createTutorRoom(o, configuration("Owner posting", { postingMode: "owner_only" }));
    const moderatorOnly = await repository.addMember(o, { roomId: ownerOnly.id, userId: moderator.userId, membershipRole: "moderator" });
    await assert.rejects(repository.persistMessage(mod, { roomId: ownerOnly.id, expectedGeneration: moderatorOnly.membershipGeneration, body: "A moderator is not the owner." }), chatFailure());
  });
  await t.test("guardian relationships never admit children or grant a parent room access", async () => {
    const guardian = await seedChatMember(f.pool, { role: "parent_guardian" }), child = await seedChatMember(f.pool, { ageCategory: "under_18" });
    await linkGuardian(f.pool, guardian, child);
    const g = await chatActorFor(guardian), c = await chatActorFor(child), room = await repository.createTutorRoom(o, configuration("Guardian is not membership"));
    await assert.rejects(repository.listMessages(g, { roomId: room.id, expectedGeneration: "0", limit: 10 }), chatFailure());
    await assert.rejects(repository.joinRoom(c, { roomId: room.id }), chatFailure());
    await assert.rejects(repository.addMember(o, { roomId: room.id, userId: child.userId }), chatFailure());
    const supervised = await repository.createTutorRoom(o, configuration("Supervised participation withheld", { audience: "supervised" }));
    await assert.rejects(repository.joinRoom(g, { roomId: supervised.id }), chatFailure());
    await assert.rejects(repository.joinRoom(c, { roomId: supervised.id }), chatFailure());
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "identityId"=$1', [child.identityId])).rows[0].count, 0);
  });
  await t.test("a current private block is rechecked for room interaction without changing private history rules", async () => {
    const room = await repository.createTutorRoom(o, configuration("Current group block boundary"));
    const membership = await repository.joinRoom(m, { roomId: room.id });
    await repository.joinRoom(x, { roomId: room.id });
    await f.pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [outsider.identityId, member.identityId]);
    await assert.rejects(repository.persistMessage(m, { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "An unresolved group block cannot be bypassed." }), chatFailure());
    await assert.rejects(repository.listMessages(m, { roomId: room.id, expectedGeneration: membership.membershipGeneration, limit: 10 }), chatFailure());
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [room.id])).rows[0].count, 0);
  });
});
