import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createTutorRoomRepository } from "../../src/lib/chat-rooms/tutor-repository.js";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository.js";
import { tutorRoomSorts } from "../../src/lib/chat-rooms/tutor-types.js";
import { decodeTutorRoomCursor } from "../../src/lib/chat-rooms/tutor-validation.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, rejectedChatTransaction, seedChatMember } from "../chat-test-helpers.js";

test("a restricted tutor statement principal can manage owned rooms without account secrets, room bodies or administrator records", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await chatActorFor(owner);
  const role = `chat_test_tutor_${randomUUID().replaceAll("-", "")}`;
  assert.match(role, /^chat_test_tutor_[a-f0-9]{32}$/);
  let restricted: Pool | undefined;
  await fixture.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  try {
    await fixture.pool.query(`GRANT USAGE ON SCHEMA "${fixture.schema}" TO "${role}";
      GRANT SELECT(id,role,banned,"banExpires"),UPDATE(id) ON "user" TO "${role}";
      GRANT SELECT(id,"userId","expiresAt"),UPDATE(id) ON session TO "${role}";
      GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus"),UPDATE("userId") ON messaging_profile TO "${role}";
      GRANT SELECT(id,"userId"),INSERT("userId"),UPDATE(id) ON messaging_identity TO "${role}";
      GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
      GRANT SELECT,INSERT ON chat_room,chat_room_member TO "${role}";
      GRANT SELECT ON chat_room_restriction TO "${role}";
      GRANT INSERT ON chat_room_audit_event TO "${role}";
      GRANT UPDATE(name,description,subject,"educationLevel",visibility,audience,status,"postingMode","maxMembers",rules,"expiresAt") ON chat_room TO "${role}";
      GRANT SELECT,INSERT ON chat_room_tutor_create_request,chat_room_tutor_rate_limit TO "${role}";
      GRANT UPDATE("windowExpiresAt","requestCount") ON chat_room_tutor_rate_limit TO "${role}";
      GRANT EXECUTE ON FUNCTION messaging_trim(text),chat_room_plain_text(text),chat_room_audit_metadata_valid(jsonb),chat_room_guard_room(),chat_room_guard_member(),chat_room_check_owner_membership(),chat_room_guard_audit(),chat_room_publish_live_change(text,uuid,uuid,text),chat_room_live_configuration_changed(),chat_room_live_membership_changed() TO "${role}"`);
    const scoped = new URL(fixture.connectionString);
    scoped.searchParams.set("options", `-c search_path=${fixture.schema} -c role=${role}`);
    restricted = new Pool({ connectionString: scoped.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 10_000 });
    const repository = createTutorRoomRepository(restricted);
    const request = { requestId: randomUUID(), name: "Narrow tutor writer", postingMode: "owner_only" as const };
    const created = await repository.createOwnedTutorRoom(actor, request);
    assert.equal(created.room.kind, "manageable");
    assert.equal((await repository.createOwnedTutorRoom(actor, request)).room.id, created.room.id);
    const published = await repository.changeOwnedTutorRoomStatus(actor, { roomId: created.room.id, expectedVersion: "0", status: "active" });
    const edited = await repository.updateOwnedTutorRoom(actor, { roomId: created.room.id, expectedVersion: published.version, description: "Permitted metadata correction" });
    assert.equal(edited.description, "Permitted metadata correction");
    assert.equal((await repository.getTutorRoomForManagement(actor, { roomId: created.room.id })).kind, "manageable");
    assert.equal((await repository.getTutorRoomMembershipSummary(actor, { roomId: created.room.id })).activeMembers, 1);
    assert.equal((await repository.listOwnedTutorRooms(actor)).items.length, 1);
    assert.equal((await repository.getTutorRoomStatistics(actor)).activeMemberships, 1);
    assert.equal((await repository.getTutorDashboardEligibility(actor)).kind, "eligible");
    assert.equal((await repository.rateLimit(actor, { action: "tutor-write" })).allowed, true);
    const denied = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501";
    for (const query of [
      'SELECT email FROM "user"', 'SELECT token FROM session', 'SELECT password FROM account',
      'SELECT body FROM message', 'SELECT body FROM chat_room_message',
      'SELECT metadata FROM chat_room_audit_event', 'SELECT payload FROM chat_room_admin_create_request',
      'SELECT "requestCount" FROM chat_room_admin_rate_limit',
    ]) {
      await assert.rejects(restricted.query(query), denied);
    }
    await assert.rejects(restricted.query('UPDATE chat_room SET "ownerIdentityId"=NULL WHERE id=$1', [created.room.id]), denied);
    await assert.rejects(restricted.query('DELETE FROM chat_room WHERE id=$1', [created.room.id]), denied);
    await assert.rejects(restricted.query('DELETE FROM chat_room_tutor_create_request WHERE "roomId"=$1', [created.room.id]), denied);
  } finally {
    await restricted?.end();
    await fixture.pool.query(`DROP OWNED BY "${role}"`);
    await fixture.pool.query(`DROP ROLE "${role}"`);
  }
  assert.equal((await fixture.pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount, 0);
});

test("020 request and rate constraints preserve scope, durable room references and strict action separation", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await chatActorFor(owner);
  const requestId = randomUUID();
  const repository = createTutorRoomRepository(fixture.pool);
  const created = await repository.createOwnedTutorRoom(actor, { requestId, name: "Constraint request target" });
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_tutor_create_request ("actorIdentityId","requestId",payload,"roomId") VALUES ($1,$2,\'{}\',$3)', [owner.identityId, requestId, created.room.id]));
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_tutor_create_request ("actorIdentityId","requestId",payload,"roomId") VALUES ($1,$2,\'[]\',$3)', [owner.identityId, randomUUID(), created.room.id]));
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_tutor_create_request ("actorIdentityId","requestId",payload,"roomId") VALUES ($1,$2,\'{}\',$3)', [owner.identityId, randomUUID(), randomUUID()]));
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_tutor_rate_limit ("userId",action,"windowExpiresAt","requestCount") VALUES ($1,\'admin-write\',clock_timestamp()+interval \'1 minute\',1)', [owner.userId]));
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_tutor_rate_limit ("userId",action,"windowExpiresAt","requestCount") VALUES ($1,\'tutor-write\',clock_timestamp()+interval \'1 minute\',0)', [owner.userId]));
  const publicPrivileges = (await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count
    FROM pg_class relation JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace,
    LATERAL aclexplode(COALESCE(relation.relacl,acldefault('r',relation.relowner))) privilege
    WHERE namespace.nspname=$1 AND relation.relname IN ('chat_room_tutor_create_request','chat_room_tutor_rate_limit') AND privilege.grantee=0`, [fixture.schema])).rows[0].count;
  assert.equal(publicPrivileges, 0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_tutor_create_request')).rows[0].count, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_tutor_rate_limit')).rows[0].count, 0);
});

test("020 installation rolls back all new DDL when its second table cannot be created", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t, { through016: true });
  await fixture.applyMigration("017_chat_room_foundations.sql");
  await fixture.applyMigration("018_chat_room_permission_corrections.sql");
  await fixture.applyMigration("019_chat_room_administrator_requests.sql");
  // A deliberate fixture-only naming conflict forces failure after the first
  // CREATE TABLE; the existing migration transaction must undo that first DDL.
  await fixture.pool.query('CREATE TABLE chat_room_tutor_rate_limit (sentinel integer PRIMARY KEY)');
  await fixture.pool.query('INSERT INTO chat_room_tutor_rate_limit VALUES (42)');
  await assert.rejects(fixture.applyMigration("020_chat_room_tutor_requests.sql"), error => !!error && typeof error === "object" && "code" in error && error.code === "42P07");
  assert.equal((await fixture.pool.query("SELECT to_regclass('chat_room_tutor_create_request') AS value")).rows[0].value, null);
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_tutor_rate_limit')).rows, [{ sentinel: 42 }]);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room')).rows[0].count, 0);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_admin_create_request')).rows[0].count, 0);
});

test("owner keysets order exact timestamp/name ties and reject positions changed by administrator edits or suspension", { timeout: 120_000 }, async t => {
  const fixture = await chatFixture(t);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(owner);
  const adminActor = await chatActorFor(administrator);
  const repository = createTutorRoomRepository(fixture.pool);
  const admin = createChatRoomAdminRepository(fixture.pool);
  const invalidCursor = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";
  const ids: string[] = [];
  // A fixture-only AFTER-alphabetical BEFORE trigger produces genuine ties
  // without rewriting existing room history or disabling production guards.
  await fixture.pool.query(`CREATE FUNCTION tutor_test_room_timestamp_tie() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."createdAt":='2000-01-01T00:00:00Z'::timestamptz; NEW."updatedAt":=NEW."createdAt"; RETURN NEW; END; $$`);
  await fixture.pool.query('CREATE TRIGGER zzz_tutor_test_room_timestamp_tie BEFORE INSERT ON chat_room FOR EACH ROW EXECUTE FUNCTION tutor_test_room_timestamp_tie()');
  try {
    for (let index = 0; index < 7; index++) {
      const created = await repository.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Exact tied tutor keysets" });
      ids.push(created.room.id);
    }
  } finally {
    await fixture.pool.query('DROP TRIGGER zzz_tutor_test_room_timestamp_tie ON chat_room');
    await fixture.pool.query('DROP FUNCTION tutor_test_room_timestamp_tie()');
  }
  assert.deepEqual((await fixture.pool.query('SELECT count(DISTINCT "createdAt")::int AS created,count(DISTINCT "updatedAt")::int AS updated FROM chat_room WHERE id=ANY($1::uuid[])', [ids])).rows, [{ created: 1, updated: 1 }]);
  for (const sort of tutorRoomSorts) {
    const actual: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", sort, limit: 2, ...(cursor ? { cursor } : {}) });
      actual.push(...page.items.map(room => room.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const expected = [...ids].sort();
    assert.deepEqual(actual, sort === "created_asc" || sort === "name_asc" ? expected : expected.reverse());
  }
  const page = await repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", limit: 2 });
  assert(page.nextCursor);
  const anchor = decodeTutorRoomCursor(page.nextCursor);
  await admin.updateRoom(adminActor, { roomId: anchor.id, expectedVersion: "0", description: "Administrator moved the sorting anchor" });
  await assert.rejects(repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", limit: 2, cursor: page.nextCursor }), invalidCursor);
  const refreshed = await repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", limit: 2 });
  assert(refreshed.nextCursor);
  const nextAnchor = decodeTutorRoomCursor(refreshed.nextCursor);
  await admin.changeRoomStatus(adminActor, { roomId: nextAnchor.id, expectedVersion: "0", status: "suspended" });
  await assert.rejects(repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", limit: 2, cursor: refreshed.nextCursor }), invalidCursor);
  const named = await repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", sort: "name_asc", limit: 2 });
  assert(named.nextCursor);
  const namedAnchor = decodeTutorRoomCursor(named.nextCursor);
  const current = await admin.getRoomForManagement(adminActor, { roomId: namedAnchor.id });
  await admin.updateRoom(adminActor, { roomId: namedAnchor.id, expectedVersion: current.version, name: "Exact tied tutor keysets renamed" });
  await assert.rejects(repository.listOwnedTutorRooms(actor, { search: "Exact tied tutor keysets", sort: "name_asc", limit: 2, cursor: named.nextCursor }), invalidCursor);
});

test("suspended cursor positions use a constant safe key despite hidden administrative configuration updates", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(owner);
  const adminActor = await chatActorFor(administrator);
  const repository = createTutorRoomRepository(fixture.pool);
  const admin = createChatRoomAdminRepository(fixture.pool);
  for (let index = 0; index < 2; index++) {
    const created = await repository.createOwnedTutorRoom(actor, { requestId: randomUUID(), name: "Safe suspended cursor " + index });
    await admin.changeRoomStatus(adminActor, { roomId: created.room.id, expectedVersion: "0", status: "suspended" });
  }
  const first = await repository.listOwnedTutorRooms(actor, { status: "suspended", limit: 1 });
  assert(first.nextCursor);
  assert.equal(first.items[0].kind, "suspended");
  const anchor = decodeTutorRoomCursor(first.nextCursor);
  await admin.updateRoom(adminActor, { roomId: anchor.id, expectedVersion: "1", description: "Administrative content remains hidden" });
  const second = await repository.listOwnedTutorRooms(actor, { status: "suspended", limit: 1, cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.notEqual(second.items[0].id, first.items[0].id);
  assert.equal(second.items[0].kind, "suspended");
  assert.equal(JSON.stringify(second).includes("Administrative content remains hidden"), false);
  assert.equal(second.nextCursor, null);
});
