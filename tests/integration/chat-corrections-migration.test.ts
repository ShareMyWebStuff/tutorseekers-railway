import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Pool } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, rejectedChatTransaction, seedChatMember } from "../chat-test-helpers.js";

const correction = "018_chat_room_permission_corrections.sql";

async function fingerprint(pool: Pool, tables: readonly string[]) {
  return Promise.all(tables.map(async table => {
    assert.match(table, /^[A-Za-z_][A-Za-z0-9_]*$/);
    const rows = await pool.query(`SELECT to_jsonb(record) AS value FROM "${table}" record ORDER BY to_jsonb(record)::text`);
    return { table, count: rows.rowCount, hash: createHash("sha256").update(JSON.stringify(rows.rows)).digest("hex") };
  }));
}

async function platformRoom(pool: Pool, creator: string, name: string, status = "active") {
  return (await pool.query<{ id: string }>(
    'INSERT INTO chat_room ("ownershipType","createdByIdentityId",name,status) VALUES (\'platform\',$1,$2,$3) RETURNING id',
    [creator, name, status],
  )).rows[0].id;
}

async function membership(pool: Pool, roomId: string, identityId: string) {
  return (await pool.query(
    'SELECT to_jsonb(member) AS value FROM chat_room_member member WHERE "roomId"=$1 AND "identityId"=$2',
    [roomId, identityId],
  )).rows[0].value;
}

async function impose(pool: Pool, roomId: string, identityId: string, actor: string,
  authority: "platform_admin" | "room_owner" | "room_moderator", status: "removed" | "restricted" | "banned") {
  return pool.query(
    'INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId") VALUES ($1,$2,$3,$4,$5)',
    [roomId, identityId, authority, status, actor],
  );
}

test("018 clean install has protected invoker-only restriction structures and rejects draft platform membership", { timeout: 45_000 }, async t => {
  const f = await chatFixture(t);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(f.pool);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_restriction')).rows[0].count, 0);
  const draft = await platformRoom(f.pool, admin.identityId, "Protected platform draft", "draft");
  await rejectedChatTransaction(f.pool, client => client.query(
    'INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [draft, student.identityId],
  ));
  const publicPrivileges = await f.pool.query<{ count: number }>(`SELECT count(*)::int AS count
    FROM pg_class relation JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace,
    LATERAL aclexplode(COALESCE(relation.relacl,acldefault('r',relation.relowner))) privilege
    WHERE namespace.nspname=$1 AND relation.relname='chat_room_restriction' AND privilege.grantee=0`, [f.schema]);
  assert.equal(publicPrivileges.rows[0].count, 0);
  const functions = await f.pool.query<{ definer: boolean; settings: string[]; publicExecute: boolean }>(`SELECT
    routine.prosecdef AS definer,routine.proconfig AS settings,
    EXISTS(SELECT 1 FROM aclexplode(COALESCE(routine.proacl,acldefault('f',routine.proowner))) privilege
      WHERE privilege.grantee=0 AND privilege.privilege_type='EXECUTE') AS "publicExecute"
    FROM pg_proc routine JOIN pg_namespace namespace ON namespace.oid=routine.pronamespace
    WHERE namespace.nspname=$1 AND routine.proname IN ('chat_room_guard_restriction','chat_room_sync_restriction')`, [f.schema]);
  assert.equal(functions.rows.length, 2);
  for (const item of functions.rows) {
    assert.equal(item.definer, false);
    assert.equal(item.publicExecute, false);
    assert(item.settings.includes("search_path=pg_catalog"));
  }
  await rejectedChatTransaction(f.pool, client => client.query(
    'INSERT INTO chat_room_audit_event ("roomId","eventType") VALUES ($1,\'membership_integrity_corrected\')', [draft],
  ));
  await rejectedChatTransaction(f.pool, client => client.query(
    'INSERT INTO chat_room_audit_event ("roomId","eventType",metadata) VALUES ($1,\'voluntary_departure\',$2)',
    [draft, JSON.stringify({ source: "draft_integrity" })],
  ));
});

test("populated017 upgrade conservatively preserves restrictions and repairs draft rows without history loss", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  await f.applyChatMigration();
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const students = await Promise.all(Array.from({ length: 6 }, () => seedChatMember(f.pool)));
  const privateRepository = createMessagingRepository(f.pool);
  const privateRoom = await privateRepository.createConversation(await chatActorFor(students[0]), {
    tutorUserId: tutor.userId, subject: "Preserved correction migration enquiry",
    initialMessage: "Synthetic private history survives the additive migration.", clientMessageId: randomUUID(),
  });
  await privateRepository.sendMessage(await chatActorFor(tutor), {
    conversationId: privateRoom.conversation.id, body: "Preserved synthetic unread reply.", clientMessageId: randomUUID(),
  });
  const room = await platformRoom(f.pool, admin.identityId, "Historical restrictions preserved");
  for (const student of students.slice(0, 4)) await f.pool.query(
    'INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,\'moderator\')', [room, student.identityId],
  );
  const statuses = ["removed", "restricted", "banned", "left"];
  for (const [index, status] of statuses.entries()) {
    await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [room, students[index].identityId, status]);
  }
  await f.pool.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType","targetIdentityId",metadata) VALUES ($1,$2,\'member_status_changed\',$3,$4)',
    [room, admin.identityId, students[2].identityId, JSON.stringify({ previousStatus: "active", status: "banned" })]);
  const oldMemberships = await Promise.all(students.slice(0, 4).map(student => membership(f.pool, room, student.identityId)));
  const invalid = await platformRoom(f.pool, admin.identityId, "Draft membership with retained messages");
  await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [invalid, students[4].identityId]);
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)',
    [invalid, students[4].identityId, "Preserved original draft-repair evidence."]);
  await f.pool.query('UPDATE chat_room_member SET "lastReadSequence"=1 WHERE "roomId"=$1 AND "identityId"=$2', [invalid, students[4].identityId]);
  await f.pool.query('UPDATE chat_room SET status=\'suspended\' WHERE id=$1', [invalid]);
  await f.pool.query('UPDATE chat_room SET status=\'draft\' WHERE id=$1', [invalid]);
  const directInvalid = await platformRoom(f.pool, admin.identityId, "017 NULL-owner insertion evidence", "draft");
  await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [directInvalid, students[5].identityId]);
  const invalidBefore = await membership(f.pool, invalid, students[4].identityId);
  const relations = (await f.pool.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [f.schema])).rows.map(row => row.name);
  const untouched = relations.filter(name => name !== "chat_room_member" && name !== "chat_room_audit_event");
  const before = await fingerprint(f.pool, untouched);
  const oldAudits = await fingerprint(f.pool, ["chat_room_audit_event"]);
  const oldAuditRows = (await f.pool.query('SELECT to_jsonb(event) AS value FROM chat_room_audit_event event ORDER BY id')).rows;
  await f.applyMigration(correction);
  assert.deepEqual(await fingerprint(f.pool, untouched), before);
  for (const [index, student] of students.slice(0, 4).entries()) {
    assert.deepEqual(await membership(f.pool, room, student.identityId), { ...oldMemberships[index], restrictionRevision: 0 });
  }
  const backfill = (await f.pool.query('SELECT authority,"restrictionStatus",source,"imposedByIdentityId" FROM chat_room_restriction WHERE "roomId"=$1 ORDER BY "restrictionStatus"', [room])).rows;
  assert.deepEqual(backfill, ["banned", "removed", "restricted"].map(restrictionStatus => ({
    authority: "platform_admin", restrictionStatus, source: "legacy_unknown", imposedByIdentityId: null,
  })));
  const repaired = await membership(f.pool, invalid, students[4].identityId);
  assert.equal(repaired.membershipStatus, "restricted");
  assert.equal(repaired.membershipGeneration, invalidBefore.membershipGeneration + 1);
  assert.equal(repaired.version, invalidBefore.version + 1);
  assert.equal(repaired.restrictionRevision, 1);
  for (const key of ["historyStartSequence", "lastReadSequence", "lastReadAt", "joinedAt", "createdAt"] as const) assert.equal(repaired[key], invalidBefore[key]);
  const repairAudits = (await f.pool.query('SELECT "actorIdentityId",metadata FROM chat_room_audit_event WHERE "eventType"=\'membership_integrity_corrected\' ORDER BY "roomId"')).rows;
  assert.equal(repairAudits.length, 2);
  for (const audit of repairAudits) {
    assert.equal(audit.actorIdentityId, null);
    assert.deepEqual(audit.metadata, { previousStatus: "active", status: "restricted", authority: "platform_admin", restrictionStatus: "restricted", source: "draft_integrity" });
  }
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event')).rows[0].count, oldAudits[0].count! + 2);
  assert.deepEqual((await f.pool.query('SELECT to_jsonb(event) AS value FROM chat_room_audit_event event WHERE "eventType"<>\'membership_integrity_corrected\' ORDER BY id')).rows, oldAuditRows);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [invalid])).rows[0].count, 1);
});

test("restriction layers fence stale state, preserve overlap and protected actor provenance", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const clearer = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(f.pool), author = await seedChatMember(f.pool);
  const room = await platformRoom(f.pool, admin.identityId, "Independent durable restriction layers");
  for (const member of [student, author]) await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,\'moderator\')', [room, member.identityId]);
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room, student.identityId, "Original author evidence remains protected."]);
  await impose(f.pool, room, student.identityId, admin.identityId, "platform_admin", "banned");
  await impose(f.pool, room, student.identityId, author.identityId, "room_moderator", "removed");
  const overlapped = await membership(f.pool, room, student.identityId);
  assert.equal(overlapped.membershipStatus, "banned");
  assert.equal(overlapped.restrictionRevision, 2);
  assert.equal(overlapped.membershipGeneration, 2);
  assert.equal(overlapped.version, 2);
  for (const status of ["active", "left", "removed", "restricted"]) await rejectedChatTransaction(f.pool, client => client.query(
    'UPDATE chat_room_member SET "membershipStatus"=$3 WHERE "roomId"=$1 AND "identityId"=$2', [room, student.identityId, status],
  ));
  await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_member SET "restrictionRevision"=99 WHERE "roomId"=$1 AND "identityId"=$2', [room, student.identityId]));
  await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_restriction SET authority=\'room_owner\' WHERE "roomId"=$1 AND "identityId"=$2 AND authority=\'platform_admin\'', [room, student.identityId]));
  await rejectedChatTransaction(f.pool, client => client.query('DELETE FROM chat_room_restriction WHERE "roomId"=$1', [room]));
  await f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [admin.userId]);
  await f.pool.query('DELETE FROM "user" WHERE id=$1', [admin.userId]);
  assert.equal((await f.pool.query('SELECT "imposedByIdentityId" FROM chat_room_restriction WHERE "roomId"=$1 AND authority=\'platform_admin\'', [room])).rows[0].imposedByIdentityId, admin.identityId);
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room, author.identityId, "A later message sets the fresh rejoin boundary."]);
  await f.pool.query('UPDATE chat_room_restriction SET active=false,"clearedByIdentityId"=$3 WHERE "roomId"=$1 AND "identityId"=$2 AND authority=\'platform_admin\'', [room, student.identityId, clearer.identityId]);
  assert.equal((await membership(f.pool, room, student.identityId)).membershipStatus, "removed");
  await f.pool.query('UPDATE chat_room_restriction SET active=false,"clearedByIdentityId"=$3 WHERE "roomId"=$1 AND "identityId"=$2 AND authority=\'room_moderator\'', [room, student.identityId, clearer.identityId]);
  const restored = await membership(f.pool, room, student.identityId);
  assert.equal(restored.membershipStatus, "active");
  assert.equal(restored.membershipRole, "member");
  assert.equal(restored.historyStartSequence, 3);
  assert.equal(restored.lastReadSequence, 2);
  assert.equal(restored.restrictionRevision, 4);
  assert.equal(restored.membershipGeneration, 4);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_restriction WHERE "roomId"=$1 AND NOT active AND "clearedAt" IS NOT NULL', [room])).rows[0].count, 2);
});

test("018 rollback restores the complete017 schema and failed audit rolls back a restriction", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  await f.applyChatMigration();
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(f.pool);
  const room = await platformRoom(f.pool, admin.identityId, "Transactional additive migration");
  await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [room, student.identityId]);
  const originalFunction = (await f.pool.query("SELECT pg_get_functiondef('chat_room_guard_member()'::regprocedure) AS value")).rows[0].value;
  const originalMember = await membership(f.pool, room, student.identityId);
  const client = await f.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(await readFile(resolve(__dirname, "../../db/migrations", correction), "utf8"));
    await assert.rejects(client.query("SELECT 1/0"));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  assert.equal((await f.pool.query("SELECT to_regclass('chat_room_restriction') AS value")).rows[0].value, null);
  assert.equal((await f.pool.query("SELECT pg_get_functiondef('chat_room_guard_member()'::regprocedure) AS value")).rows[0].value, originalFunction);
  assert.deepEqual(await membership(f.pool, room, student.identityId), originalMember);
  await f.applyMigration(correction);
  const before = await membership(f.pool, room, student.identityId);
  await rejectedChatTransaction(f.pool, async connection => {
    await connection.query('INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId") VALUES ($1,$2,\'platform_admin\',\'banned\',$3)', [room, student.identityId, admin.identityId]);
    await connection.query('INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata) VALUES ($1,$2,\'restriction_imposed\',$3)', [room, admin.identityId, JSON.stringify({ source: "untrusted arbitrary string" })]);
  });
  assert.deepEqual(await membership(f.pool, room, student.identityId), before);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_restriction')).rows[0].count, 0);
});

test("SQL cursor-only updates share the room lock while mixed membership and restriction mutations remain exclusive", { timeout: 30_000 }, async t => {
  const f = await chatFixture(t);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(f.pool), joining = await seedChatMember(f.pool);
  const room = await platformRoom(f.pool, admin.identityId, "Cursor lock classification proof");
  await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [room, student.identityId]);
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [room, student.identityId, "An existing bounded read target."]);
  const holder = await f.pool.connect(), writer = await f.pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query('SELECT id FROM chat_room WHERE id=$1 FOR SHARE', [room]);
    await writer.query("BEGIN");
    await writer.query("SET LOCAL lock_timeout='200ms'");
    const cursor = await writer.query('UPDATE chat_room_member SET "lastReadSequence"=1 WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "lastReadSequence"::text AS cursor,"membershipGeneration"::text AS generation,version::text,"restrictionRevision"::text AS revision', [room, student.identityId]);
    assert.deepEqual(cursor.rows, [{ cursor: "1", generation: "0", version: "0", revision: "0" }]);
    await writer.query("ROLLBACK");
    const mutations = [
      { sql: 'UPDATE chat_room_member SET "lastReadSequence"=1,"membershipRole"=\'moderator\' WHERE "roomId"=$1 AND "identityId"=$2', values: [room, student.identityId] },
      { sql: 'UPDATE chat_room_member SET "lastReadSequence"=1,"restrictionRevision"="restrictionRevision"+1 WHERE "roomId"=$1 AND "identityId"=$2', values: [room, student.identityId] },
      { sql: 'INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId") VALUES ($1,$2,\'platform_admin\',\'restricted\',$3)', values: [room, student.identityId, admin.identityId] },
      { sql: 'INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', values: [room, joining.identityId] },
    ];
    for (const mutation of mutations) {
      await writer.query("BEGIN");
      try {
        await writer.query("SET LOCAL lock_timeout='200ms'");
        await assert.rejects(writer.query(mutation.sql, mutation.values), error =>
          error !== null && typeof error === "object" && "code" in error && error.code === "55P03");
      } finally { await writer.query("ROLLBACK"); }
    }
  } finally {
    await writer.query("ROLLBACK"); writer.release();
    await holder.query("ROLLBACK"); holder.release();
  }
  await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_member SET "lastReadSequence"=2 WHERE "roomId"=$1 AND "identityId"=$2', [room, student.identityId]));
  assert.equal((await membership(f.pool, room, student.identityId)).lastReadSequence, 0);
});
