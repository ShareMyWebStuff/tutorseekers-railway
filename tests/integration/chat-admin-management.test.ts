import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository.js";
import { adminRoomSorts } from "../../src/lib/chat-rooms/admin-types.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const failure = (code: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && error.code === code;

test("administrator room management uses current authority, safe projections and transactional domain operations", { timeout: 180_000 }, async t => {
  const fixture = await chatFixture(t);
  const admin = createChatRoomAdminRepository(fixture.pool);
  const core = createChatRoomRepository(fixture.pool);
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const administrator2 = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(administrator);
  const actor2 = await chatActorFor(administrator2);
  const student = await seedChatMember(fixture.pool);
  const studentActor = await chatActorFor(student);
  const tutor = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const tutorActor = await chatActorFor(tutor);
  const create = (name: string, status: "draft" | "active" = "draft") => admin.createPlatformRoom(actor, { requestId: randomUUID(), name, status, visibility: "private" });

  await t.test("creation assigns immutable platform ownership and creator, preserves private draft exclusion", async () => {
    const result = await create("Administrative private draft");
    const room = result.room;
    assert.equal(result.idempotent, false);
    assert.equal(room.status, "draft");
    const persisted = (await fixture.pool.query('SELECT "ownershipType","ownerIdentityId","createdByIdentityId" FROM chat_room WHERE id=$1', [room.id])).rows[0];
    assert.deepEqual(persisted, { ownershipType: "platform", ownerIdentityId: null, createdByIdentityId: administrator.identityId });
    assert.equal((await core.discoverRooms(studentActor)).items.some(item => item.id === room.id), false);
    await assert.rejects(core.joinRoom(studentActor, { roomId: room.id }), failure("UNAVAILABLE"));
    const published = await admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status: "active" });
    assert.equal(published.visibility, "private");
    assert.equal((await core.discoverRooms(studentActor)).items.some(item => item.id === room.id), false);
    const audits = await admin.listAudit(actor, { roomId: room.id });
    assert.deepEqual(audits.items.map(item => item.description), ["Room published", "Room created as draft"]);
  });

  await t.test("current nonadministrator roles cannot read any protected projection or mutate rooms", async () => {
    const room = (await create("Concealed administrative room")).room;
    for (const role of ["student", "parent_guardian", "tutor"] as const) {
      const member = await seedChatMember(fixture.pool, { role, tutorVerificationStatus: "verified" });
      const deniedActor = await chatActorFor(member);
      for (const operation of [
        () => admin.assertAdministrator(deniedActor), () => admin.getAdminRoomStatistics(deniedActor),
        () => admin.listRoomsForAdministration(deniedActor), () => admin.getRoomForManagement(deniedActor, { roomId: room.id }),
        () => admin.getRoomMembershipSummary(deniedActor, { roomId: room.id }), () => admin.listAudit(deniedActor, { roomId: room.id }),
        () => admin.createPlatformRoom(deniedActor, { name: "Forbidden platform room", requestId: randomUUID() }),
        () => admin.updateRoom(deniedActor, { roomId: room.id, expectedVersion: room.version, name: "Forbidden edit" }),
        () => admin.changeRoomStatus(deniedActor, { roomId: room.id, expectedVersion: room.version, status: "active" }),
        () => admin.rateLimit(deniedActor, { action: "admin-read" }),
      ]) {
        await assert.rejects(operation, failure("NOT_AUTHORIZED"));
      }
    }
    assert.equal((await core.getRoomForManagement(actor, { roomId: room.id })).name, room.name);
  });

  await t.test("duplicate and concurrent creation retries persist one room and one creation audit", async () => {
    const request = { requestId: randomUUID(), name: "One durable creation", description: "A synthetic room", visibility: "private" as const };
    const [first, second] = await Promise.all([admin.createPlatformRoom(actor, request), admin.createPlatformRoom(actor, request)]);
    assert.equal(first.room.id, second.room.id);
    assert.deepEqual([first.idempotent, second.idempotent].sort(), [false, true]);
    const retry = await admin.createPlatformRoom(actor, { ...request, name: " One durable creation " });
    assert.equal(retry.room.id, first.room.id);
    await assert.rejects(() => admin.createPlatformRoom(actor, { ...request, description: "Different payload" }), failure("IDEMPOTENCY_CONFLICT"));
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [first.room.id])).rows[0].count, 1);
    const anotherActor = await admin.createPlatformRoom(actor2, request);
    assert.notEqual(anotherActor.room.id, first.room.id, "Request UUID scope is the authenticated creator");
  });

  await t.test("expired new requests create nothing while identical authorized retries survive elapsed expiry", async () => {
    const expiredRequestId = randomUUID();
    await assert.rejects(admin.createPlatformRoom(actor, { requestId: expiredRequestId, name: "Expired new request must not persist", expiresAt: "2000-01-01T00:00:00Z" }), failure("INVALID_INPUT"));
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room WHERE name=\'Expired new request must not persist\'')).rows[0].count, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_admin_create_request WHERE "requestId"=$1', [expiredRequestId])).rows[0].count, 0);
    const request = { requestId: randomUUID(), name: "Expired durable retry", expiresAt: new Date(Date.now() + 3_000).toISOString() };
    const first = await admin.createPlatformRoom(actor, request);
    const auditBefore = (await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [first.room.id])).rows;
    // Wait for the authoritative temporal condition, never a guessed delay or
    // a retry of a failed assertion. The original payload really expires.
    await waitForChatCondition(async () => (await fixture.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=$1::timestamptz AS expired', [request.expiresAt])).rows[0].expired, "Original creation expiry should elapse", 8_000);
    const replay = await admin.createPlatformRoom(actor, request);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.room.id, first.room.id);
    assert.equal((await admin.getRoomForManagement(actor, { roomId: first.room.id })).availability, "expired");
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [first.room.id])).rows, auditBefore);
    assert.equal(auditBefore.length, 1);
  });

  await t.test("editing rejects mass assignment, uses versions and does not audit no-op saves", async () => {
    const room = (await create("Versioned settings")).room;
    for (const property of ["ownerIdentityId", "ownershipType", "createdByIdentityId", "createdAt", "nextMessageSequence", "status"]) {
      await assert.rejects(async () => admin.updateRoom(actor, { roomId: room.id, expectedVersion: room.version, [property]: tutor.identityId }), failure("INVALID_INPUT"));
    }
    const changed = await admin.updateRoom(actor, { roomId: room.id, expectedVersion: room.version, name: "Updated settings", description: "Configuration persists", maxMembers: 25 });
    assert.equal(changed.version, "1");
    assert.equal(changed.maxMembers, 25);
    await assert.rejects(admin.updateRoom(actor2, { roomId: room.id, expectedVersion: room.version, name: "Stale settings" }), failure("CONFLICT"));
    const noOp = await admin.updateRoom(actor, { roomId: room.id, expectedVersion: changed.version, name: changed.name });
    assert.equal(noOp.version, changed.version);
    const audits = await admin.listAudit(actor, { roomId: room.id });
    assert.equal(audits.items.filter(item => item.eventType === "room_updated").length, 1);
    assert.equal((await admin.getRoomForManagement(actor, { roomId: room.id })).name, "Updated settings");
  });

  await t.test("lifecycle lock/unlock/archive/restore uses the existing state machine and stale transitions conflict", async () => {
    let room = (await create("Canonical lifecycle", "active")).room;
    for (const status of ["locked", "active", "archived", "active", "suspended", "locked", "active"] as const) {
      room = await admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status });
      assert.equal(room.status, status);
      assert.equal(room.archivedAt !== null, status === "archived");
    }
    const concurrent = await Promise.allSettled([
      admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status: "locked" }),
      admin.changeRoomStatus(actor2, { roomId: room.id, expectedVersion: room.version, status: "suspended" }),
    ]);
    assert.equal(concurrent.filter(item => item.status === "fulfilled").length, 1);
    assert.equal(concurrent.filter(item => item.status === "rejected" && failure("CONFLICT")(item.reason)).length, 1);
  });

  await t.test("tutor oversight exposes metadata without bodies, read cursors, identity lists or automatic membership", async () => {
    const room = await core.createTutorRoom(tutorActor, { name: "Private tutor oversight", visibility: "private", status: "active" });
    const ownerMembership = ownChatMembership(await core.getMembership(tutorActor, { roomId: room.id }));
    const body = "Private synthetic history must not enter administration projections.";
    await core.persistMessage(tutorActor, { roomId: room.id, expectedGeneration: ownerMembership.membershipGeneration, body });
    const detail = await admin.getRoomForManagement(actor, { roomId: room.id });
    const history = await admin.listAudit(actor, { roomId: room.id });
    const listed = await admin.listRoomsForAdministration(actor, { search: "Private tutor oversight" });
    for (const value of [detail, history, listed]) {
      const json = JSON.stringify(value);
      assert.equal(json.includes(body), false);
      for (const privateField of ["lastReadSequence", "historyStartSequence", "nextMessageSequence", "ownerIdentityId", "createdByIdentityId", "email", "actorIdentityId", "targetIdentityId"]) {
        assert.equal(json.includes('"' + privateField + '"'), false, privateField);
      }
    }
    assert.equal(detail.activeMembers, 1);
    assert.equal(detail.membershipSummary.activeMembers, 1);
    assert.equal(detail.ownerEligible, true);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, administrator.identityId])).rows[0].count, 0);
    await assert.rejects(core.listMessages(actor, { roomId: room.id, expectedGeneration: "0" }), failure("UNAVAILABLE"));
    assert.equal((await core.discoverRooms(studentActor)).items.some(item => item.id === room.id), false);
  });

  await t.test("restoring a suspended tutor room preserves independent restrictions and original message history", async () => {
    const room = await core.createTutorRoom(tutorActor, { name: "Restriction preservation", visibility: "public", status: "active" });
    const membership = await core.joinRoom(studentActor, { roomId: room.id });
    await core.persistMessage(studentActor, { roomId: room.id, expectedGeneration: membership.membershipGeneration, body: "Immutable synthetic restriction history" });
    await core.changeMembership(actor, { roomId: room.id, userId: student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: "banned" });
    const restrictedBefore = (await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1', [room.id])).rows;
    const messagesBefore = (await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1', [room.id])).rows;
    const suspended = await admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status: "suspended" });
    await assert.rejects(core.changeRoomStatus(tutorActor, { roomId: room.id, expectedVersion: suspended.version, status: "active" }), failure("UNAVAILABLE"));
    await admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: suspended.version, status: "active" });
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1', [room.id])).rows, restrictedBefore);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1', [room.id])).rows, messagesBefore);
    assert.equal((await admin.getRoomMembershipSummary(actor, { roomId: room.id })).restrictedMembers, 1);
    await assert.rejects(core.joinRoom(studentActor, { roomId: room.id, expectedGeneration: "1" }), failure("UNAVAILABLE"));
  });

  await t.test("ineligible and deleted tutor owners remain safely visible but cannot be restored active or locked", async () => {
    const unavailableTutor = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const ownerActor = await chatActorFor(unavailableTutor);
    const room = await core.createTutorRoom(ownerActor, { name: "Owner unavailable oversight", status: "active" });
    const suspended = await admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: room.version, status: "suspended" });
    await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [unavailableTutor.userId]);
    const unavailable = await admin.getRoomForManagement(actor, { roomId: room.id });
    assert.equal(unavailable.availability, "owner_unavailable");
    assert.equal(unavailable.ownerEligible, false);
    assert.equal((await admin.listRoomsForAdministration(actor, { availability: "owner_unavailable" })).items.some(item => item.id === room.id), true);
    for (const status of ["active", "locked"] as const) {
      await assert.rejects(admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: suspended.version, status }), failure("UNAVAILABLE"));
    }
    await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [unavailableTutor.userId]);
    const deleted = await admin.getRoomForManagement(actor, { roomId: room.id });
    assert.equal(deleted.ownerDisplayName, "Former tutor");
    assert.equal(deleted.ownerEligible, false);
  });

  await t.test("expired and unsupported rooms cannot be activated or restored read-only", async () => {
    const room = (await create("Expiry restoration guard")).room;
    await fixture.pool.query('UPDATE chat_room SET "expiresAt"="createdAt"+interval \'1 microsecond\' WHERE id=$1', [room.id]);
    const current = await core.getRoomForManagement(actor, { roomId: room.id });
    assert.equal((await admin.getRoomForManagement(actor, { roomId: room.id })).availability, "expired");
    await assert.rejects(admin.changeRoomStatus(actor, { roomId: room.id, expectedVersion: current.version, status: "active" }), failure("UNAVAILABLE"));
    const supervised = await core.createPlatformRoom(actor, { name: "Unsupported supervised draft", audience: "supervised" });
    await assert.rejects(admin.changeRoomStatus(actor, { roomId: supervised.id, expectedVersion: supervised.version, status: "active" }), failure("UNAVAILABLE"));
    await assert.rejects(async () => admin.createPlatformRoom(actor, { requestId: randomUUID(), name: "Unsupported admin creation", audience: "supervised" }), failure("INVALID_INPUT"));
  });

  await t.test("capacity reductions serialize with joins and never exclude existing active members", async () => {
    const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const ownerActor = await chatActorFor(owner);
    const room = await core.createTutorRoom(ownerActor, { name: "Capacity serialization", status: "active", visibility: "public", maxMembers: 3 });
    await core.joinRoom(studentActor, { roomId: room.id });
    const auditBefore = (await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [room.id])).rows;
    await assert.rejects(admin.updateRoom(actor, { roomId: room.id, expectedVersion: room.version, maxMembers: 1 }), failure("CAPACITY_EXCEEDED"));
    assert.equal((await admin.getRoomForManagement(actor, { roomId: room.id })).maxMembers, 3);
    assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [room.id])).rows, auditBefore);
    const extra = await seedChatMember(fixture.pool);
    const extraActor = await chatActorFor(extra);
    const outcomes = await Promise.allSettled([
      admin.updateRoom(actor, { roomId: room.id, expectedVersion: room.version, maxMembers: 2 }),
      core.joinRoom(extraActor, { roomId: room.id }),
    ]);
    assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
    const summary = await admin.getRoomMembershipSummary(actor, { roomId: room.id });
    assert(summary.activeMembers <= summary.maxMembers);
    assert.equal(summary.activeMembers, summary.maxMembers);
  });

  await t.test("auditing failures roll back both configuration mutation and durable creation request", async () => {
    const room = (await create("Audit rollback target")).room;
    await fixture.pool.query(`CREATE FUNCTION chat_admin_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic administrative audit failure'; END; $$`);
    await fixture.pool.query('CREATE TRIGGER chat_admin_test_audit_failure BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION chat_admin_test_audit_failure()');
    const requestId = randomUUID();
    try {
      await assert.rejects(admin.updateRoom(actor, { roomId: room.id, expectedVersion: room.version, name: "Must roll back" }), failure("UNAVAILABLE"));
      await assert.rejects(admin.createPlatformRoom(actor, { requestId, name: "Creation must roll back" }), failure("UNAVAILABLE"));
    } finally {
      await fixture.pool.query('DROP TRIGGER chat_admin_test_audit_failure ON chat_room_audit_event');
      await fixture.pool.query('DROP FUNCTION chat_admin_test_audit_failure()');
    }
    assert.equal((await admin.getRoomForManagement(actor, { roomId: room.id })).name, room.name);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_admin_create_request WHERE "requestId"=$1', [requestId])).rows[0].count, 0);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room WHERE name=\'Creation must roll back\'')).rows[0].count, 0);
  });

  await t.test("all sort modes paginate identical names deterministically and filters/search remain bounded", async () => {
    const ids = new Set<string>();
    for (let index = 0; index < 7; index++) {
      ids.add((await create("Identical pagination names", index % 2 ? "active" : "draft")).room.id);
    }
    for (const sort of adminRoomSorts) {
      const result: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await admin.listRoomsForAdministration(actor, { search: "Identical pagination names", sort, limit: 2, ...(cursor ? { cursor } : {}) });
        assert(page.items.length <= 2);
        result.push(...page.items.map(item => item.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.equal(new Set(result).size, 7);
      assert.deepEqual(new Set(result), ids);
      if (sort.startsWith("name_")) {
        const expected = [...ids].sort();
        assert.deepEqual(result, sort === "name_desc" ? expected.reverse() : expected);
      }
    }
    const filtered = await admin.listRoomsForAdministration(actor, { search: "Identical pagination names", ownership: "platform", status: "active", visibility: "private", audience: "adults" });
    assert.equal(filtered.items.length, 3);
    assert.equal((await admin.listRoomsForAdministration(actor, { search: "%_literal_not_wildcards" })).items.length, 0);
    assert((await admin.listRoomsForAdministration(actor)).items.length <= 25);
  });

  await t.test("summary statistics match SQL overall stored statuses and active membership counts", async () => {
    const statistics = await admin.getAdminRoomStatistics(actor);
    const expected = (await fixture.pool.query(`SELECT count(*)::int AS "totalRooms",count(*) FILTER(WHERE status='active')::int AS "activeRooms",count(*) FILTER(WHERE "ownershipType"='platform')::int AS "platformRooms",count(*) FILTER(WHERE "ownershipType"='tutor')::int AS "tutorRooms",count(*) FILTER(WHERE status='suspended')::int AS "suspendedRooms",count(*) FILTER(WHERE status='draft')::int AS "draftRooms" FROM chat_room`)).rows[0];
    assert.deepEqual(statistics, expected);
    const detail = await admin.listRoomsForAdministration(actor, { ownership: "tutor" });
    for (const room of detail.items) {
      const expectedCount = (await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count;
      assert.equal(room.activeMembers, expectedCount);
    }
  });

  await t.test("audit pagination remains stable for tied timestamps and handles deleted actors safely", async () => {
    const account = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
    const accountActor = await chatActorFor(account);
    const room = (await admin.createPlatformRoom(accountActor, { requestId: randomUUID(), name: "Deleted actor audit" })).room;
    let current = room;
    // An isolated fixture-only trigger produces exact timestamp ties while
    // retaining the production append-only audit guard and immutable rows.
    await fixture.pool.query(`CREATE FUNCTION chat_admin_test_audit_tie() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN SELECT "createdAt" INTO NEW."createdAt" FROM chat_room WHERE id=NEW."roomId"; RETURN NEW; END; $$`);
    await fixture.pool.query('CREATE TRIGGER zzz_chat_admin_test_audit_tie BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION chat_admin_test_audit_tie()');
    try {
      for (let index = 0; index < 5; index++) {
        current = await admin.updateRoom(accountActor, { roomId: room.id, expectedVersion: current.version, description: String(index) });
      }
    } finally {
      await fixture.pool.query('DROP TRIGGER zzz_chat_admin_test_audit_tie ON chat_room_audit_event');
      await fixture.pool.query('DROP FUNCTION chat_admin_test_audit_tie()');
    }
    await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [account.userId]);
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await admin.listAudit(actor, { roomId: room.id, limit: 2, ...(cursor ? { cursor } : {}) });
      assert(page.items.every(item => item.actorDisplayName === "Former member"));
      ids.push(...page.items.map(item => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(ids.length, 6);
    assert.equal(new Set(ids).size, 6);
  });

  await t.test("role removal queued before an operation and suspended administrators fail closed, including idempotent replay", async () => {
    const account = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
    const accountActor = await chatActorFor(account);
    const request = { requestId: randomUUID(), name: "Revoked replay target" };
    await admin.createPlatformRoom(accountActor, request);
    const blocker = await fixture.pool.connect();
    await blocker.query("BEGIN");
    const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [account.userId]);
    const pending = admin.getAdminRoomStatistics(accountActor);
    const handled = pending.then(() => null, error => error);
    try {
      await waitForChatCondition(async () => (await fixture.pool.query<{ blocked: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked, "Administrator query should wait for the account authority lock");
      await blocker.query("COMMIT");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert(failure("NOT_AUTHORIZED")(await handled));
    await assert.rejects(admin.createPlatformRoom(accountActor, request), failure("NOT_AUTHORIZED"));
    await fixture.pool.query('UPDATE "user" SET role=\'admin\',banned=true,"banExpires"=NULL WHERE id=$1', [account.userId]);
    await assert.rejects(admin.getAdminRoomStatistics(accountActor), failure("NOT_AUTHORIZED"));
    await assert.rejects(admin.createPlatformRoom(accountActor, request), failure("NOT_AUTHORIZED"));
  });

  await t.test("administrator rate budgets are durable, independent and report the actual remaining window", async () => {
    const one = await admin.rateLimit(actor2, { action: "admin-write", limit: 1 });
    const two = await admin.rateLimit(actor2, { action: "admin-write", limit: 1 });
    assert.equal(one.allowed, true);
    assert.equal(two.allowed, false);
    assert(two.retryAfter >= 1 && two.retryAfter <= 60);
    assert.equal((await admin.rateLimit(actor2, { action: "admin-read", limit: 1 })).allowed, true);
    await fixture.pool.query('UPDATE chat_room_admin_rate_limit SET "windowExpiresAt"=clock_timestamp()-interval \'1 second\' WHERE "userId"=$1', [administrator2.userId]);
    assert.equal((await admin.rateLimit(actor2, { action: "admin-write", limit: 1 })).allowed, true);
    assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM messaging_api_rate_limit WHERE "userId"=$1', [administrator2.userId])).rows[0].count, 0);
  });
});

test("administrator persistence migration upgrades populated chat foundations without changing existing rooms or audits", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t, { through016: true });
  await fixture.applyMigration("017_chat_room_foundations.sql");
  await fixture.applyMigration("018_chat_room_permission_corrections.sql");
  const member = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(member);
  const core = createChatRoomRepository(fixture.pool);
  const room = await core.createPlatformRoom(actor, { name: "Populated upgrade preservation", status: "active", visibility: "private" });
  const rooms = (await fixture.pool.query('SELECT * FROM chat_room ORDER BY id')).rows;
  const audits = (await fixture.pool.query('SELECT * FROM chat_room_audit_event ORDER BY id')).rows;
  await fixture.applyMigration("019_chat_room_administrator_requests.sql");
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room ORDER BY id')).rows, rooms);
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_audit_event ORDER BY id')).rows, audits);
  const admin = createChatRoomAdminRepository(fixture.pool);
  assert.equal((await admin.getRoomForManagement(actor, { roomId: room.id })).name, room.name);
  assert.equal((await admin.createPlatformRoom(actor, { requestId: randomUUID(), name: "Post-upgrade creation" })).room.ownershipType, "platform");
});
