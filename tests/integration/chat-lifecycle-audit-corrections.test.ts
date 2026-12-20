import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Pool } from "pg";
import { createChatRoomAdminApi } from "../../src/lib/chat-rooms/admin-api.js";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository.js";
import { chatAdministratorScope } from "../../src/lib/chat-rooms/admin-scope.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createTutorRoomRepository } from "../../src/lib/chat-rooms/tutor-repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, rejectedChatTransaction, seedChatMember } from "../chat-test-helpers.js";

const correctionMigration = "021_chat_room_lifecycle_and_audit_corrections.sql";
const failure = (error: unknown) => error instanceof ChatRoomError && error.code === "UNAVAILABLE";
const integrity = (error: unknown) => error !== null && typeof error === "object" && "code" in error && error.code === "23514";
const roomAudits = async (pool: Pool, roomId: string) => (await pool.query('SELECT * FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY "createdAt",id', [roomId])).rows;

async function through020(t: Parameters<typeof chatFixture>[0]) {
  const fixture = await chatFixture(t, { through016: true });
  for (const name of ["017_chat_room_foundations.sql", "018_chat_room_permission_corrections.sql", "019_chat_room_administrator_requests.sql", "020_chat_room_tutor_requests.sql"]) {
    await fixture.applyMigration(name);
  }
  return fixture;
}

test("suspended archival is rejected by policy-backed repositories, HTTP and SQL without restoring history", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const core = createChatRoomRepository(fixture.pool);
  const admin = createChatRoomAdminRepository(fixture.pool);
  const tutor = createTutorRoomRepository(fixture.pool);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(fixture.pool);
  const restricted = await seedChatMember(fixture.pool);
  const ownerActor = await chatActorFor(owner);
  const adminActor = await chatActorFor(administrator);
  const studentActor = await chatActorFor(student);
  const restrictedActor = await chatActorFor(restricted);
  const created = await core.createTutorRoom(ownerActor, { name: "Suspension cannot be archived away", status: "active", visibility: "public" });
  const membership = await core.joinRoom(studentActor, { roomId: created.id });
  const barred = await core.joinRoom(restrictedActor, { roomId: created.id });
  const message = await core.persistMessage(studentActor, { roomId: created.id, expectedGeneration: membership.membershipGeneration, body: "Historical teaching content remains protected during suspension." });
  await core.changeMembership(adminActor, { roomId: created.id, userId: restricted.userId, expectedGeneration: barred.membershipGeneration, expectedVersion: barred.version, membershipStatus: "banned" });
  const suspended = await admin.changeRoomStatus(adminActor, { roomId: created.id, expectedVersion: created.version, status: "suspended" });
  const membersBefore = (await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [created.id])).rows;
  const restrictionsBefore = (await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY "identityId",authority', [created.id])).rows;
  const auditsBefore = await roomAudits(fixture.pool, created.id);
  const messagesBefore = (await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence"', [created.id])).rows;
  const archive = { roomId: created.id, expectedVersion: suspended.version, status: "archived" as const };
  assert.deepEqual((await admin.getRoomForManagement(adminActor, { roomId: created.id })).availableTransitions, ["draft", "active", "locked"]);
  await assert.rejects(core.listMessages(studentActor, { roomId: created.id, expectedGeneration: membership.membershipGeneration }), failure);
  await assert.rejects(core.changeRoomStatus(adminActor, archive), failure);
  await assert.rejects(admin.changeRoomStatus(adminActor, archive), failure);
  await assert.rejects(tutor.changeOwnedTutorRoomStatus(ownerActor, { ...archive, status: "active" }), failure);
  await assert.rejects(tutor.updateOwnedTutorRoom(ownerActor, { roomId: created.id, expectedVersion: suspended.version, name: "Cannot modify suspension" }), failure);

  const origin = "http://127.0.0.1:3199";
  const scope = chatAdministratorScope(adminActor, "synthetic-correction-scope-secret-not-operational-32");
  const api = createChatRoomAdminApi({ trustedOrigins: () => [origin], getService: async () => ({ actor: adminActor, repository: admin, scope }) });
  const response = await api.status(new Request(`${origin}/api/admin/chat-rooms/${created.id}/status`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Chat-Administration-Scope": scope },
    body: JSON.stringify({ expectedVersion: suspended.version, status: "archived", confirmed: true }),
  }), created.id);
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "NOT_AVAILABLE");
  await rejectedChatTransaction(fixture.pool, client => client.query('UPDATE chat_room SET status=\'archived\' WHERE id=$1', [created.id]), integrity);
  assert.equal((await core.getRoomForManagement(adminActor, { roomId: created.id })).status, "suspended");
  await assert.rejects(core.listMessages(studentActor, { roomId: created.id, expectedGeneration: membership.membershipGeneration }), failure);
  assert.deepEqual(await roomAudits(fixture.pool, created.id), auditsBefore);
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence"', [created.id])).rows, messagesBefore);

  const restored = await admin.changeRoomStatus(adminActor, { roomId: created.id, expectedVersion: suspended.version, status: "locked" });
  assert.equal((await core.listMessages(studentActor, { roomId: created.id, expectedGeneration: membership.membershipGeneration })).items[0].id, message.message.id);
  const archived = await admin.changeRoomStatus(adminActor, { roomId: created.id, expectedVersion: restored.version, status: "archived" });
  assert.equal((await core.listMessages(studentActor, { roomId: created.id, expectedGeneration: membership.membershipGeneration })).items[0].id, message.message.id);
  await tutor.changeOwnedTutorRoomStatus(ownerActor, { roomId: created.id, expectedVersion: archived.version, status: "active" });
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [created.id])).rows, membersBefore);
  assert.deepEqual((await fixture.pool.query('SELECT * FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY "identityId",authority', [created.id])).rows, restrictionsBefore);
  await assert.rejects(core.listMessages(restrictedActor, { roomId: created.id, expectedGeneration: barred.membershipGeneration }), failure);
});

test("tutor and administrator creation record initial status once and preserve it after later publication", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const admin = createChatRoomAdminRepository(fixture.pool);
  const tutor = createTutorRoomRepository(fixture.pool);
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const adminActor = await chatActorFor(administrator);
  const ownerActor = await chatActorFor(owner);
  for (const ownership of ["platform", "tutor"] as const) {
    for (const status of ["draft", "active"] as const) {
      await t.test(`${ownership} ${status} uses the validated initial lifecycle status`, async () => {
        const request = { requestId: randomUUID(), name: `Initial ${ownership} ${status} audit`, status };
        const create = () => ownership === "platform" ? admin.createPlatformRoom(adminActor, request) : tutor.createOwnedTutorRoom(ownerActor, request);
        const first = await create();
        assert("version" in first.room);
        const replay = await create();
        assert.equal(replay.idempotent, true);
        assert.equal(replay.room.id, first.room.id);
        const before = await roomAudits(fixture.pool, first.room.id);
        const creation = before.filter(event => event.eventType === "room_created");
        assert.equal(creation.length, 1);
        assert.deepEqual(creation[0].metadata, { status });
        assert.equal(before.filter(event => event.eventType === "room_status_changed").length, 0, "Immediate publication is part of creation, not a second event.");
        const presentation = await admin.listAudit(adminActor, { roomId: first.room.id });
        assert.equal(presentation.items.find(event => event.eventType === "room_created")?.description, status === "draft" ? "Room created as draft" : "Room created and published");
        if (status === "draft") {
          await admin.changeRoomStatus(adminActor, { roomId: first.room.id, expectedVersion: first.room.version, status: "active" });
          const published = await admin.listAudit(adminActor, { roomId: first.room.id });
          assert.equal(published.items.find(event => event.eventType === "room_status_changed")?.description, "Room published");
          assert.deepEqual((await roomAudits(fixture.pool, first.room.id)).filter(event => event.eventType === "room_created"), creation);
        }
      });
    }
  }
  await fixture.pool.query(`CREATE FUNCTION correction_reject_creation_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW."eventType"='room_created' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Synthetic creation audit failure.'; END IF; RETURN NEW; END $$`);
  await fixture.pool.query('CREATE TRIGGER zz_correction_reject_creation_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION correction_reject_creation_audit()');
  try {
    const counts = (await fixture.pool.query('SELECT (SELECT count(*) FROM chat_room)::int AS rooms,(SELECT count(*) FROM chat_room_member)::int AS members,(SELECT count(*) FROM chat_room_audit_event)::int AS audits')).rows;
    for (const ownership of ["platform", "tutor"] as const) {
      const request = { requestId: randomUUID(), name: "Audit failure must roll back complete creation", status: "active" as const };
      // Canonical transactions conceal raw integrity failures as CONFLICT;
      // direct SQL validation below still verifies PostgreSQL 23514 itself.
      await assert.rejects(ownership === "platform" ? admin.createPlatformRoom(adminActor, request) : tutor.createOwnedTutorRoom(ownerActor, request), error => error instanceof ChatRoomError && error.code === "CONFLICT");
      const requests = ownership === "platform" ? "chat_room_admin_create_request" : "chat_room_tutor_create_request";
      assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM ${requests} WHERE "requestId"=$1`, [request.requestId])).rows[0].count, 0);
    }
    assert.deepEqual((await fixture.pool.query('SELECT (SELECT count(*) FROM chat_room)::int AS rooms,(SELECT count(*) FROM chat_room_member)::int AS members,(SELECT count(*) FROM chat_room_audit_event)::int AS audits')).rows, counts);
  } finally {
    await fixture.pool.query('DROP TRIGGER zz_correction_reject_creation_audit ON chat_room_audit_event');
    await fixture.pool.query('DROP FUNCTION correction_reject_creation_audit()');
  }
});

test("creation audit SQL validation rejects unsupported statuses and arbitrary metadata without weakening append-only history", { timeout: 30_000 }, async t => {
  const fixture = await chatFixture(t);
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(administrator);
  const room = await createChatRoomRepository(fixture.pool).createPlatformRoom(actor, { name: "Strict creation audit metadata" });
  for (const metadata of [{ status: "locked" }, { status: "archived" }, { status: "suspended" }, { status: "left" }, { status: null }, { status: 1 }, { status: "active", role: "moderator" }, { role: "moderator" }, { arbitrary: "untrusted" }]) {
    await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata) VALUES ($1,$2,\'room_created\',$3::jsonb)', [room.id, administrator.identityId, JSON.stringify(metadata)]), integrity);
  }
  await rejectedChatTransaction(fixture.pool, client => client.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata) VALUES ($1,$2,\'room_updated\',\'{"arbitrary":"untrusted"}\')', [room.id, administrator.identityId]), integrity);
  const before = await roomAudits(fixture.pool, room.id);
  await rejectedChatTransaction(fixture.pool, client => client.query('UPDATE chat_room_audit_event SET metadata=\'{"status":"active"}\' WHERE "roomId"=$1', [room.id]), integrity);
  await rejectedChatTransaction(fixture.pool, client => client.query('DELETE FROM chat_room_audit_event WHERE "roomId"=$1', [room.id]), integrity);
  assert.deepEqual(await roomAudits(fixture.pool, room.id), before);
});

test("migration021 upgrades populated020 without rewriting historical suspension, audit, membership or message records", { timeout: 45_000 }, async t => {
  const fixture = await through020(t);
  const administrator = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(fixture.pool);
  const room = (await fixture.pool.query<{ id: string }>('INSERT INTO chat_room ("ownershipType","createdByIdentityId",name,status,visibility) VALUES (\'platform\',$1,\'Historical archived suspension candidate\',\'active\',\'public\') RETURNING id', [administrator.identityId])).rows[0];
  await fixture.pool.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType") VALUES ($1,$2,\'room_created\')', [room.id, administrator.identityId]);
  const core = createChatRoomRepository(fixture.pool);
  const studentActor = await chatActorFor(student);
  const member = await core.joinRoom(studentActor, { roomId: room.id });
  // The current writer requires033's posting policy. Populate this historical
  // schema through020's unchanged message guard before comparing021's effects.
  await fixture.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,$3,$4)', [room.id, student.identityId, member.membershipGeneration, "Pre-correction immutable teaching history"]);
  for (const [from, status] of [["active", "suspended"], ["suspended", "archived"]] as const) {
    await fixture.pool.query('UPDATE chat_room SET status=$2 WHERE id=$1', [room.id, status]);
    await fixture.pool.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata) VALUES ($1,$2,\'room_status_changed\',$3::jsonb)', [room.id, administrator.identityId, JSON.stringify({ previousStatus: from, status })]);
  }
  const snapshot = async () => Promise.all(["chat_room", "chat_room_member", "chat_room_restriction", "chat_room_message", "chat_room_audit_event", "chat_room_admin_create_request", "chat_room_admin_rate_limit", "chat_room_tutor_create_request", "chat_room_tutor_rate_limit"].map(async table => ({ table, rows: (await fixture.pool.query(`SELECT to_jsonb(record) AS value FROM ${table} record ORDER BY to_jsonb(record)::text`)).rows })));
  const before = await snapshot();
  const functions = (await fixture.pool.query('SELECT p.proname,p.proowner,p.proacl,p.prosecdef,p.proconfig,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname LIKE \'chat_room_%\' ORDER BY p.proname', [fixture.schema])).rows;
  await fixture.applyMigration(correctionMigration);
  assert.deepEqual(await snapshot(), before);
  const afterFunctions = (await fixture.pool.query('SELECT p.proname,p.proowner,p.proacl,p.prosecdef,p.proconfig,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname LIKE \'chat_room_%\' ORDER BY p.proname', [fixture.schema])).rows;
  assert.equal(afterFunctions.length, functions.length);
  for (let index = 0; index < functions.length; index++) {
    const { definition: beforeDefinition, ...beforeAttributes } = functions[index];
    const { definition: afterDefinition, ...afterAttributes } = afterFunctions[index];
    assert.deepEqual(afterAttributes, beforeAttributes, "Function ownership, privileges and invoker/search-path settings remain unchanged.");
    if (!["chat_room_guard_room", "chat_room_guard_audit"].includes(beforeAttributes.proname)) assert.equal(afterDefinition, beforeDefinition);
  }
  const audit = await createChatRoomAdminRepository(fixture.pool).listAudit(await chatActorFor(administrator), { roomId: room.id });
  assert.equal(audit.items.find(event => event.eventType === "room_created")?.description, "Room created");
  const candidates = (await fixture.pool.query('SELECT r.id FROM chat_room r JOIN chat_room_audit_event a ON a."roomId"=r.id WHERE r.status=\'archived\' AND a."eventType"=\'room_status_changed\' AND a.metadata @> \'{"previousStatus":"suspended","status":"archived"}\'::jsonb')).rows;
  assert.deepEqual(candidates, [{ id: room.id }], "The read-only diagnostic identifies potential history; migration does not guess administrative intent.");
  // The assertions above isolate 021's historical schema and replacements.
  // Current readers deliberately require 031's visibility relation, even when
  // moderation writes are disabled. Upgrade before exercising that reader.
  for (const name of (await readdir(resolve(__dirname, "../../db/migrations"))).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name) && name > correctionMigration).sort()) await fixture.applyMigration(name);
  assert.equal((await core.listMessages(studentActor, { roomId: room.id, expectedGeneration: member.membershipGeneration })).items.length, 1, "Previously archived records are not automatically rewritten.");
});

test("migration021 function replacements roll back atomically on a later transaction failure", { timeout: 30_000 }, async t => {
  const fixture = await through020(t);
  const definitions = async () => (await fixture.pool.query('SELECT p.proname,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=ANY($2::text[]) ORDER BY p.proname', [fixture.schema, ["chat_room_guard_room", "chat_room_guard_audit"]])).rows;
  const before = await definitions();
  const migration = await readFile(resolve(__dirname, "../../db/migrations", correctionMigration), "utf8");
  const client = await fixture.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(migration);
    await assert.rejects(client.query("SELECT correction_controlled_missing_function()"), error => error !== null && typeof error === "object" && "code" in error && error.code === "42883");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  assert.deepEqual(await definitions(), before);
});
