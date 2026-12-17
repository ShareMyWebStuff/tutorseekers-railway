import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createTutorRoomRepository } from "../../src/lib/chat-rooms/tutor-repository.js";
import { tutorRoomSorts } from "../../src/lib/chat-rooms/tutor-types.js";
import { decodeTutorRoomCursor } from "../../src/lib/chat-rooms/tutor-validation.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const failure = (code: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && error.code === code;
const concealed = (error: unknown) => error instanceof ChatRoomError && error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE";

test("verified tutor management preserves ownership, current eligibility, suspension and transactional room invariants", { timeout: 180_000 }, async t => {
  const fixture = await chatFixture(t);
  const tutor = createTutorRoomRepository(fixture.pool);
  const core = createChatRoomRepository(fixture.pool);
  const admin = createChatRoomAdminRepository(fixture.pool);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const peer = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(fixture.pool);
  const actor = await chatActorFor(owner);
  const peerActor = await chatActorFor(peer);
  const adminActor = await chatActorFor(administrator);
  const studentActor = await chatActorFor(student);
  const create = async (name: string, status: "draft" | "active" = "draft") => {
    const result = await tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name, status });
    assert.equal(result.room.kind, "manageable");
    return result.room;
  };

  await t.test("creation atomically assigns current tutor ownership, creator and exactly one compulsory owner membership", async () => {
    const room = await create("Private teaching draft");
    assert.equal(room.kind, "manageable");
    if (room.kind !== "manageable") throw new Error("Expected manageable room");
    assert.equal(room.status, "draft"); assert.equal(room.visibility, "private"); assert.equal(room.maxMembers, 30);
    assert.deepEqual(room.membershipSummary, { activeMembers: 1, moderators: 0, maxMembers: 30, remainingPlaces: 29 });
    assert.deepEqual((await fixture.pool.query('SELECT "ownershipType","ownerIdentityId","createdByIdentityId" FROM chat_room WHERE id=$1', [room.id])).rows[0], { ownershipType: "tutor", ownerIdentityId: owner.identityId, createdByIdentityId: owner.identityId });
    assert.deepEqual((await fixture.pool.query('SELECT "identityId","membershipRole","membershipStatus" FROM chat_room_member WHERE "roomId"=$1', [room.id])).rows, [{ identityId: owner.identityId, membershipRole: "member", membershipStatus: "active" }]);
    const events = (await fixture.pool.query('SELECT "eventType","actorIdentityId" FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY "eventType"', [room.id])).rows;
    assert.deepEqual(events, [{ eventType: "member_added", actorIdentityId: owner.identityId }, { eventType: "room_created", actorIdentityId: owner.identityId }]);
    await assert.rejects(core.joinRoom(studentActor, { roomId: room.id }), failure("UNAVAILABLE"));
    const published = await tutor.changeOwnedTutorRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status: "active" });
    assert.equal(published.visibility, "private");
    assert.equal((await core.discoverRooms(studentActor)).items.some(item => item.id === room.id), false);
    await assert.rejects(core.leaveRoom(actor, { roomId: room.id, expectedGeneration: "0", expectedVersion: "0" }), failure("UNAVAILABLE"));
  });

  await t.test("all protected tutor methods reject ineligible tutors and other account roles", async () => {
    const room = await create("Protected eligibility target");
    for (const options of [
      { role: "tutor" as const, tutorVerificationStatus: "unverified" as const },
      { role: "tutor" as const, tutorVerificationStatus: "verified" as const, ageCategory: "under_18" as const },
      { role: "tutor" as const, tutorVerificationStatus: "verified" as const, ageCategory: "unknown" as const },
      { role: "tutor" as const, tutorVerificationStatus: "verified" as const, messagingStatus: "restricted" as const },
      { role: "tutor" as const, noProfile: true },
      { role: "tutor" as const, tutorVerificationStatus: "verified" as const, banned: true },
      { role: "student" as const }, { role: "parent_guardian" as const }, { role: "admin" as const, noProfile: true },
    ]) {
      const member = await seedChatMember(fixture.pool, options);
      const deniedActor = await chatActorFor(member);
      for (const operation of [
        () => tutor.assertEligibleTutor(deniedActor), () => tutor.getTutorRoomStatistics(deniedActor),
        () => tutor.listOwnedTutorRooms(deniedActor), () => tutor.getTutorRoomForManagement(deniedActor, { roomId: room.id }),
        () => tutor.getTutorRoomMembershipSummary(deniedActor, { roomId: room.id }),
        () => tutor.createOwnedTutorRoom(deniedActor, { requestId: randomUUID(), name: "Forbidden creation" }),
        () => tutor.updateOwnedTutorRoom(deniedActor, { roomId: room.id, expectedVersion: "0", name: "Forbidden edit" }),
        () => tutor.changeOwnedTutorRoomStatus(deniedActor, { roomId: room.id, expectedVersion: "0", status: "active" }),
        () => tutor.rateLimit(deniedActor, { action: "tutor-write" }),
      ]) await assert.rejects(operation, failure("NOT_AUTHORIZED"));
      const dashboard = await tutor.getTutorDashboardEligibility(deniedActor);
      if (options.role !== "tutor" || "banned" in options) assert.equal(dashboard.kind, "hidden");
      else assert.equal(dashboard.kind, "ineligible");
    }
    const dashboard = await tutor.getTutorDashboardEligibility(actor);
    assert.equal(dashboard.kind, "eligible");
  });

  await t.test("cross-tutor, platform and missing room identifiers have the same concealed response", async () => {
    const foreign = await core.createTutorRoom(peerActor, { name: "Peer private metadata sentinel", status: "active", visibility: "private" });
    const platform = await core.createPlatformRoom(adminActor, { name: "Platform metadata sentinel" });
    for (const roomId of [foreign.id, platform.id, randomUUID()]) {
      for (const operation of [
        () => tutor.getTutorRoomForManagement(actor, { roomId }), () => tutor.getTutorRoomMembershipSummary(actor, { roomId }),
        () => tutor.updateOwnedTutorRoom(actor, { roomId, expectedVersion: "0", name: "No cross-owner edit" }),
        () => tutor.changeOwnedTutorRoomStatus(actor, { roomId, expectedVersion: "0", status: "archived" }),
      ]) await assert.rejects(operation, concealed);
    }
    assert.equal((await tutor.listOwnedTutorRooms(actor, { search: "Peer private metadata sentinel" })).items.length, 0);
    const owned = await core.createTutorRoom(actor, { name: "Other tutor membership is not ownership", status: "active", visibility: "public" });
    await core.joinRoom(peerActor, { roomId: owned.id });
    assert.equal((await tutor.listOwnedTutorRooms(peerActor, { search: owned.name })).items.length, 0);
    await assert.rejects(admin.getAdminRoomStatistics(actor), failure("NOT_AUTHORIZED"));
  });

  await t.test("creation rejects forged ownership, unsupported audience, invalid capacity and supports every tutor posting mode", async () => {
    for (const property of ["ownershipType", "ownerIdentityId", "createdByIdentityId", "role", "administrator", "metadata"]) {
      await assert.rejects(async () => tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Forged tutor creation", [property]: peer.identityId }), failure("INVALID_INPUT"));
    }
    for (const input of [{ audience: "supervised" as const }, { maxMembers: 101 }, { maxMembers: 0 }, { expiresAt: "2000-01-01T00:00:00Z" }]) {
      await assert.rejects(async () => tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Invalid teaching configuration", ...input }), failure("INVALID_INPUT"));
    }
    for (const postingMode of ["all_members", "moderators_only", "owner_only"] as const) {
      const room = await tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Supported tutor posting " + postingMode, postingMode, maxMembers: 100 });
      assert.equal(room.room.kind, "manageable");
      if (room.room.kind === "manageable") assert.equal(room.room.postingMode, postingMode);
    }
  });

  await t.test("parallel idempotency is actor-scoped, creates one owner slot and remains independent from administrator requests", async () => {
    const request = { requestId: randomUUID(), name: "Durable tutor request", postingMode: "owner_only" as const };
    const [first, duplicate] = await Promise.all([tutor.createOwnedTutorRoom(actor, request), tutor.createOwnedTutorRoom(actor, request)]);
    assert.equal(first.room.id, duplicate.room.id);
    assert.deepEqual([first.idempotent, duplicate.idempotent].sort(), [false, true]);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1', [first.room.id])).rows[0].count, 1);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [first.room.id])).rows[0].count, 1);
    await assert.rejects(tutor.createOwnedTutorRoom(actor, { ...request, name: "Changed durable request" }), failure("IDEMPOTENCY_CONFLICT"));
    const peerResult = await tutor.createOwnedTutorRoom(peerActor, request);
    const adminResult = await admin.createPlatformRoom(adminActor, { ...request, postingMode: "all_members" });
    assert.notEqual(peerResult.room.id, first.room.id); assert.notEqual(adminResult.room.id, first.room.id);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_tutor_create_request WHERE "requestId"=$1', [request.requestId])).rows[0].count, 2);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_admin_create_request WHERE "requestId"=$1', [request.requestId])).rows[0].count, 1);
  });

  await t.test("new expired requests create nothing while identical retries survive their original elapsed expiry", async () => {
    const expiredRequestId = randomUUID();
    await assert.rejects(tutor.createOwnedTutorRoom(actor, { requestId: expiredRequestId, name: "Expired new tutor request", expiresAt: "2000-01-01T00:00:00Z" }), failure("INVALID_INPUT"));
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_tutor_create_request WHERE "requestId"=$1', [expiredRequestId])).rows[0].count, 0);
    const request = { requestId: randomUUID(), name: "Tutor expiry replay", expiresAt: new Date(Date.now() + 3_000).toISOString() };
    const first = await tutor.createOwnedTutorRoom(actor, request);
    const before = (await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [first.room.id])).rows;
    await waitForChatCondition(async () => (await fixture.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=$1::timestamptz AS expired', [request.expiresAt])).rows[0].expired, "Original tutor request expiry must elapse", 8_000);
    const replay = await tutor.createOwnedTutorRoom(actor, request);
    assert.equal(replay.idempotent, true); assert.equal(replay.room.id, first.room.id); assert.equal(replay.room.availability, "expired");
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [first.room.id])).rows, before);
    assert.equal(before.length, 2);
  });

  await t.test("suspension has a five-field owner-safe summary and rejects all detail/configuration/lifecycle bypasses", async () => {
    const request = { requestId: randomUUID(), name: "Suspended owner-safe name", description: "Hidden suspended description", subject: "Hidden suspended subject", educationLevel: "Hidden suspended level", visibility: "private" as const, status: "active" as const, maxMembers: 87 };
    const initial = await tutor.createOwnedTutorRoom(actor, request);
    const suspended = await admin.changeRoomStatus(adminActor, { roomId: initial.room.id, expectedVersion: "0", status: "suspended" });
    const expected = { kind: "suspended", id: suspended.id, name: request.name, status: "suspended", availability: "suspended" };
    assert.deepEqual(await tutor.getTutorRoomForManagement(actor, { roomId: suspended.id }), expected);
    assert.deepEqual((await tutor.listOwnedTutorRooms(actor, { search: request.name })).items, [expected]);
    for (const search of [request.description, request.subject, request.educationLevel]) assert.equal((await tutor.listOwnedTutorRooms(actor, { search })).items.length, 0);
    assert.equal((await tutor.listOwnedTutorRooms(actor, { search: request.name, visibility: "private" })).items.length, 0);
    const replay = await tutor.createOwnedTutorRoom(actor, request);
    assert.deepEqual(replay.room, expected); assert.equal(replay.idempotent, true);
    await assert.rejects(tutor.getTutorRoomMembershipSummary(actor, { roomId: suspended.id }), concealed);
    for (const patch of [{ name: "Bypass" }, { visibility: "public" }, { audience: "adults" }, { maxMembers: 20 }, { expiresAt: null }]) {
      await assert.rejects(tutor.updateOwnedTutorRoom(actor, { roomId: suspended.id, expectedVersion: suspended.version, ...patch }), concealed);
    }
    for (const status of ["draft", "active", "locked", "archived", "suspended"] as const) {
      await assert.rejects(tutor.changeOwnedTutorRoomStatus(actor, { roomId: suspended.id, expectedVersion: suspended.version, status }), concealed);
    }
    await assert.rejects(tutor.getTutorRoomForManagement(peerActor, { roomId: suspended.id }), concealed);
  });

  await t.test("capacity reduction and membership joins serialize without excluding existing active members", async () => {
    const result = await tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Tutor capacity concurrency", status: "active", visibility: "public", maxMembers: 3 });
    const room = result.room;
    await core.joinRoom(studentActor, { roomId: room.id });
    const before = (await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [room.id])).rows;
    await assert.rejects(tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: "0", maxMembers: 1 }), failure("CAPACITY_EXCEEDED"));
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [room.id])).rows, before);
    const outcomes = await Promise.allSettled([
      tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: "0", maxMembers: 2 }),
      core.joinRoom(peerActor, { roomId: room.id }),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
    const summary = await tutor.getTutorRoomMembershipSummary(actor, { roomId: room.id });
    assert.equal(summary.activeMembers, summary.maxMembers); assert.equal(summary.remainingPlaces, 0);
  });

  await t.test("administrator edits and concurrent tutor edits cannot silently overwrite newer configuration", async () => {
    const room = await create("Tutor optimistic concurrency");
    const changed = await admin.updateRoom(adminActor, { roomId: room.id, expectedVersion: "0", description: "Administrator configuration survives" });
    await assert.rejects(tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: "0", description: "Stale tutor overwrite" }), failure("CONFLICT"));
    const outcomes = await Promise.allSettled([
      tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: changed.version, name: "Tutor winner one" }),
      tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: changed.version, name: "Tutor winner two" }),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter(outcome => outcome.status === "rejected" && failure("CONFLICT")(outcome.reason)).length, 1);
    const current = await tutor.getTutorRoomForManagement(actor, { roomId: room.id });
    assert.equal(current.kind, "manageable");
    if (current.kind === "manageable") assert.equal(current.description, "Administrator configuration survives");
    await admin.changeRoomStatus(adminActor, { roomId: room.id, expectedVersion: "2", status: "suspended" });
    await assert.rejects(tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: "2", name: "Open form after suspension" }), concealed);
  });

  await t.test("lifecycle, archived history and administrator member restrictions share the canonical domain", async () => {
    let room = await tutor.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Tutor lifecycle preservation", status: "active", visibility: "public", postingMode: "owner_only" });
    const membership = await core.joinRoom(studentActor, { roomId: room.room.id });
    const ownerMembership = ownChatMembership(await core.getMembership(actor, { roomId: room.room.id }));
    await core.persistMessage(actor, { roomId: room.room.id, expectedGeneration: ownerMembership.membershipGeneration, body: "Preserved synthetic tutor announcement" });
    await core.changeMembership(adminActor, { roomId: room.room.id, userId: student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: "banned" });
    const messages = (await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [room.room.id])).rows;
    const restrictions = (await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY authority', [room.room.id])).rows;
    for (const status of ["locked", "active", "archived", "active"] as const) {
      if (room.room.kind !== "manageable") throw new Error("Expected manageable room");
      room = { room: await tutor.changeOwnedTutorRoomStatus(actor, { roomId: room.room.id, expectedVersion: room.room.version, status }), idempotent: false };
    }
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [room.room.id])).rows, messages);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY authority', [room.room.id])).rows, restrictions);
    await assert.rejects(tutor.changeOwnedTutorRoomStatus(actor, { roomId: room.room.id, expectedVersion: "4", status: "suspended" }), failure("UNAVAILABLE"));
    await assert.rejects(core.joinRoom(studentActor, { roomId: room.room.id, expectedGeneration: "1" }), failure("UNAVAILABLE"));
  });

  await t.test("expired and unsupported rooms cannot be reactivated, but authorized expiry configuration can be corrected", async () => {
    const room = await create("Expired owner correction");
    await fixture.pool.query('UPDATE chat_room SET "expiresAt"="createdAt"+interval \'1 microsecond\' WHERE id=$1', [room.id]);
    const expired = await tutor.getTutorRoomForManagement(actor, { roomId: room.id });
    if (expired.kind !== "manageable") throw new Error("Expected manageable expired room");
    assert.equal(expired.availability, "expired");
    await assert.rejects(tutor.changeOwnedTutorRoomStatus(actor, { roomId: room.id, expectedVersion: expired.version, status: "active" }), failure("UNAVAILABLE"));
    const corrected = await tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: expired.version, expiresAt: null });
    assert.equal((await tutor.changeOwnedTutorRoomStatus(actor, { roomId: room.id, expectedVersion: corrected.version, status: "active" })).status, "active");
    const supervised = await core.createTutorRoom(actor, { name: "Reserved supervised owner draft", audience: "supervised" });
    await assert.rejects(tutor.changeOwnedTutorRoomStatus(actor, { roomId: supervised.id, expectedVersion: "0", status: "active" }), failure("UNAVAILABLE"));
    await assert.rejects(tutor.updateOwnedTutorRoom(actor, { roomId: room.id, expectedVersion: "3", audience: "supervised" }), failure("INVALID_INPUT"));
  });

  await t.test("membership insertion and audit failures roll back room, membership and durable creation together", async () => {
    for (const table of ["chat_room_member", "chat_room_audit_event"]) {
      const requestId = randomUUID();
      await fixture.pool.query(`CREATE FUNCTION tutor_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic tutor transaction failure'; END; $$`);
      await fixture.pool.query(`CREATE TRIGGER zz_tutor_test_failure BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION tutor_test_failure()`);
      try {
        await assert.rejects(tutor.createOwnedTutorRoom(actor, { requestId, name: "Atomic failure " + table }), failure("UNAVAILABLE"));
      } finally {
        await fixture.pool.query(`DROP TRIGGER zz_tutor_test_failure ON ${table}`);
        await fixture.pool.query('DROP FUNCTION tutor_test_failure()');
      }
      assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room WHERE name=$1', ["Atomic failure " + table])).rows[0].count, 0);
      assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_tutor_create_request WHERE "requestId"=$1', [requestId])).rows[0].count, 0);
    }
  });

  await t.test("verification revocation queued before a mutation rejects protected updates and creation replay", async () => {
    const revokedOwner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const revokedActor = await chatActorFor(revokedOwner);
    const request = { requestId: randomUUID(), name: "Current verification replay" };
    const room = await tutor.createOwnedTutorRoom(revokedActor, request);
    const gate = await fixture.pool.connect();
    await gate.query("BEGIN");
    const pid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await gate.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [revokedOwner.userId]);
    const pending = tutor.updateOwnedTutorRoom(revokedActor, { roomId: room.room.id, expectedVersion: "0", name: "Must not persist" });
    const handled = pending.then(() => null, error => error);
    try {
      await waitForChatCondition(async () => (await fixture.pool.query<{ blocked: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked, "Tutor mutation should wait for current verification state");
      await gate.query("COMMIT");
    } finally {
      await gate.query("ROLLBACK"); gate.release();
    }
    assert(failure("NOT_AUTHORIZED")(await handled));
    await assert.rejects(tutor.createOwnedTutorRoom(revokedActor, request), failure("NOT_AUTHORIZED"));
    await assert.rejects(tutor.getTutorRoomForManagement(revokedActor, { roomId: room.room.id }), failure("NOT_AUTHORIZED"));
    assert.equal((await fixture.pool.query('SELECT name FROM chat_room WHERE id=$1', [room.room.id])).rows[0].name, request.name);
    assert.deepEqual(await tutor.getTutorDashboardEligibility(revokedActor), { kind: "ineligible", reason: "TUTOR_NOT_VERIFIED" });
  });

  await t.test("owned statistics and pagination remain isolated, stable and safe for suspended anchors", async () => {
    const ids = new Set<string>();
    for (let index = 0; index < 7; index++) ids.add((await create("Identical tutor pagination names", index % 2 ? "active" : "draft")).id);
    for (const sort of tutorRoomSorts) {
      const result: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await tutor.listOwnedTutorRooms(actor, { search: "Identical tutor pagination names", sort, limit: 2, ...(cursor ? { cursor } : {}) });
        assert(page.items.length <= 2); result.push(...page.items.map(item => item.id)); cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(new Set(result), ids); assert.equal(result.length, 7);
      if (sort.startsWith("name_")) { const expected = [...ids].sort(); assert.deepEqual(result, sort === "name_desc" ? expected.reverse() : expected); }
    }
    const first = await tutor.listOwnedTutorRooms(actor, { limit: 1 }); assert(first.nextCursor);
    const decoded = decodeTutorRoomCursor(first.nextCursor); assert.notEqual(decoded.scope, owner.identityId);
    await assert.rejects(tutor.listOwnedTutorRooms(peerActor, { limit: 1, cursor: first.nextCursor }), failure("INVALID_INPUT"));
    assert.equal((await tutor.listOwnedTutorRooms(actor, { search: "Identical tutor pagination names", status: "active" })).items.length, 3);
    assert((await tutor.listOwnedTutorRooms(actor)).items.length <= 20);
    const expected = (await fixture.pool.query(`SELECT count(*)::int AS "totalRooms",count(*) FILTER(WHERE status='active')::int AS "activeRooms",count(*) FILTER(WHERE status='draft')::int AS "draftRooms",count(*) FILTER(WHERE status='archived')::int AS "archivedRooms",count(*) FILTER(WHERE status='suspended')::int AS "suspendedRooms",(SELECT count(*)::int FROM chat_room_member m JOIN chat_room r ON r.id=m."roomId" WHERE r."ownershipType"='tutor' AND r."ownerIdentityId"=$1 AND r.status<>'suspended' AND m."membershipStatus"='active') AS "activeMemberships" FROM chat_room WHERE "ownershipType"='tutor' AND "ownerIdentityId"=$1`, [owner.identityId])).rows[0];
    assert.deepEqual(await tutor.getTutorRoomStatistics(actor), expected);
  });

  await t.test("management excludes message history, administrative audit metadata and private membership positions", async () => {
    const room = await create("Tutor management privacy", "active");
    const membership = ownChatMembership(await core.getMembership(actor, { roomId: room.id }));
    await core.persistMessage(actor, { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "Private synthetic announcement content sentinel" });
    const values = [await tutor.getTutorRoomForManagement(actor, { roomId: room.id }), await tutor.getTutorRoomMembershipSummary(actor, { roomId: room.id }), await tutor.listOwnedTutorRooms(actor, { search: room.name })];
    for (const value of values) {
      const json = JSON.stringify(value);
      assert.equal(json.includes("Private synthetic announcement content sentinel"), false);
      for (const field of ["ownerIdentityId", "createdByIdentityId", "actorIdentityId", "targetIdentityId", "metadata", "lastReadSequence", "historyStartSequence", "nextMessageSequence", "email"]) assert.equal(json.includes('"' + field + '"'), false, field);
    }
    const messaging = createMessagingRepository(fixture.pool);
    await assert.rejects(messaging.createConversation(actor, { tutorUserId: peer.userId, subject: "Room ownership grants no direct messaging permission", initialMessage: "Synthetic direct attempt", clientMessageId: randomUUID() }), error => error instanceof MessagingError);
  });

  await t.test("account deletion and session revocation preserve protected history without retained management access", async () => {
    const deleted = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const deletedActor = await chatActorFor(deleted);
    const request = { requestId: randomUUID(), name: "Deleted tutor history" };
    const room = await tutor.createOwnedTutorRoom(deletedActor, request);
    const before = (await fixture.pool.query('SELECT * FROM chat_room WHERE id=$1', [room.room.id])).rows;
    await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [deleted.userId]);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room WHERE id=$1', [room.room.id])).rows, before);
    assert.equal((await fixture.pool.query('SELECT "userId" FROM messaging_identity WHERE id=$1', [deleted.identityId])).rows[0].userId, null);
    await assert.rejects(tutor.createOwnedTutorRoom(deletedActor, request), failure("AUTHENTICATION_REQUIRED"));
    const revoked = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const revokedActor = await chatActorFor(revoked);
    await fixture.pool.query('DELETE FROM session WHERE "userId"=$1', [revoked.userId]);
    await assert.rejects(tutor.getTutorRoomStatistics(revokedActor), failure("AUTHENTICATION_REQUIRED"));
  });

  await t.test("tutor rate budgets are durable and independent of administrator and private messaging budgets", async () => {
    const budget = createTutorRoomRepository(fixture.pool, { writeLimit: 1, readLimit: 1 });
    assert.equal((await budget.rateLimit(peerActor, { action: "tutor-write" })).allowed, true);
    const denied = await budget.rateLimit(peerActor, { action: "tutor-write" });
    assert.equal(denied.allowed, false); assert(denied.retryAfter >= 1 && denied.retryAfter <= 60);
    assert.equal((await budget.rateLimit(peerActor, { action: "tutor-read" })).allowed, true);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_admin_rate_limit WHERE "userId"=$1', [peer.userId])).rows[0].count, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM messaging_api_rate_limit WHERE "userId"=$1', [peer.userId])).rows[0].count, 0);
    await fixture.pool.query('UPDATE chat_room_tutor_rate_limit SET "windowExpiresAt"=clock_timestamp()-interval \'1 second\' WHERE "userId"=$1', [peer.userId]);
    assert.equal((await budget.rateLimit(peerActor, { action: "tutor-write" })).allowed, true);
  });
});

test("020 upgrades populated chat databases without changing previous rooms, memberships, audits or administrator request records", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t, { through016: true });
  await fixture.applyMigration("017_chat_room_foundations.sql"); await fixture.applyMigration("018_chat_room_permission_corrections.sql"); await fixture.applyMigration("019_chat_room_administrator_requests.sql");
  const adminMember = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const adminActor = await chatActorFor(adminMember); const actor = await chatActorFor(owner);
  const admin = createChatRoomAdminRepository(fixture.pool);
  await admin.createPlatformRoom(adminActor, { requestId: randomUUID(), name: "Preserved administrator creation" });
  await createChatRoomRepository(fixture.pool).createTutorRoom(actor, { name: "Preserved tutor foundation" });
  const tables = ["chat_room", "chat_room_member", "chat_room_audit_event", "chat_room_admin_create_request", "chat_room_admin_rate_limit"];
  const snapshots = new Map<string, unknown[]>();
  for (const table of tables) snapshots.set(table, (await fixture.pool.query(`SELECT to_jsonb(item) AS value FROM ${table} item ORDER BY to_jsonb(item)::text`)).rows);
  await fixture.applyMigration("020_chat_room_tutor_requests.sql");
  for (const table of tables) assert.deepEqual((await fixture.pool.query(`SELECT to_jsonb(item) AS value FROM ${table} item ORDER BY to_jsonb(item)::text`)).rows, snapshots.get(table));
  const result = await createTutorRoomRepository(fixture.pool).createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Post-upgrade teaching room" });
  assert.equal(result.room.kind, "manageable");
  assert.equal((await admin.getAdminRoomStatistics(adminActor)).tutorRooms, 2);
});
