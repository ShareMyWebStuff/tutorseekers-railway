import assert from "node:assert/strict";
import { createECDH, createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createEmailPreferenceRepository } from "../../src/lib/email-notifications/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { DEFAULT_EMAIL_POLICY } from "../../shared/server/email-config.js";
import { DEFAULT_PUSH_POLICY } from "../../shared/server/push-config.js";
import { chatActorFor, chatFixture, rejectedChatTransaction, seedChatMember } from "../chat-test-helpers.js";

// The populated016 regression deliberately stops at migration025.
const historicalTables = ["chat_room", "chat_room_member", "chat_room_message", "chat_room_audit_event", "chat_room_restriction", "chat_room_admin_create_request", "chat_room_admin_rate_limit", "chat_room_tutor_create_request", "chat_room_tutor_rate_limit", "chat_room_member_rate_limit", "chat_room_membership_request", "chat_room_invitation", "chat_room_workflow_rate_limit", "chat_room_message_rate_limit"];
const tables = [...historicalTables, "chat_room_attachment", "chat_room_message_revision", "chat_room_message_bookmark", "chat_room_message_reaction", "chat_room_message_pin", "chat_room_notification_preference", "chat_room_moderation_case", "chat_room_message_report", "chat_room_moderation_action", "chat_room_message_moderation", "chat_room_moderation_rate_limit", "chat_room_member_moderation_operation", "chat_room_posting_mute", "chat_room_content_acceptance", "chat_room_search_rate_limit"];
async function snapshots(pool: Pool, schema: string) {
  const relations = (await pool.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [schema])).rows;
  return Promise.all(relations.map(async ({ name }) => {
    assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
    const rows = (await pool.query(`SELECT to_jsonb(record) AS value FROM "${name}" record ORDER BY to_jsonb(record)::text`)).rows;
    return { table: name, rows: rows.length, sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
  }));
}

test("clean migration creates separate bounded chat structures without seed rooms or PII columns", { timeout: 30_000 }, async t => {
  const f = await chatFixture(t);
  const actual = (await f.pool.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 AND tablename LIKE 'chat_room%' ORDER BY tablename", [f.schema])).rows.map(row => row.name);
  assert.deepEqual(actual, [...tables].sort());
  for (const table of tables) assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM "${table}"`)).rows[0].count, 0);
  const columns = (await f.pool.query<{ table_name: string; column_name: string }>('SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=ANY($2::text[])', [f.schema, tables])).rows;
  for (const forbidden of ["email", "emailAddress", "password", "sessionToken", "token", "accountProfile"]) assert(!columns.some(row => row.column_name === forbidden));
  assert(columns.some(row => row.table_name === "chat_room_member" && row.column_name === "historyStartSequence"));
  assert(!columns.some(row => row.column_name === "ownerUserId"));
  const indexes = (await f.pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename=ANY($2::text[])", [f.schema, tables])).rows;
  for (const index of ["chat_attachment_recent_failure", "chat_attachment_expiry", "chat_attachment_queue", "chat_room_discovery_idx", "chat_room_owner_idx", "chat_room_member_identity_idx", "chat_room_member_active_idx", "chat_room_message_sender_client_idx", "chat_room_audit_history_idx", "chat_room_restriction_active_idx"]) assert(indexes.some(row => row.indexname === index));
});

test("populated016 upgrade preserves accounts, private history/unread, receipt/privacy and notification records", { timeout: 45_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  const student = await seedChatMember(f.pool), tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const s = await chatActorFor(student), o = await chatActorFor(tutor);
  const privacy = createAccountPrivacyRepository(f.pool);
  await privacy.updateV2(s, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  const curve = createECDH("prime256v1"); curve.generateKeys();
  const push = createPushRepository(f.pool, { configured: true, vapidPublicKey: curve.getPublicKey().toString("base64url"), codec: createPushCredentialCodec(randomBytes(32).toString("base64url")) });
  const preference = await push.preference(s, { browserNotificationsEnabled: true, version: "1" });
  await push.register(s, { deviceId: randomUUID(), expectedGeneration: null, version: preference.version, subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } });
  const email = createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 });
  await email.update(s, { emailNotificationsEnabled: true, version: "2" });
  const messages = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy: DEFAULT_PUSH_POLICY }, emailNotifications: { enabled: true, policy: DEFAULT_EMAIL_POLICY } });
  const room = await messages.createConversation(s, { tutorUserId: tutor.userId, subject: "Preserved private enquiry", initialMessage: "Only synthetic migration fixture content.", clientMessageId: randomUUID() });
  const reply = await messages.sendMessage(o, { conversationId: room.conversation.id, body: "A preserved unread synthetic reply.", clientMessageId: randomUUID() });
  await messages.advanceReadPosition(o, { conversationId: room.conversation.id, sequence: "1" });
  await f.pool.query('INSERT INTO conversation_receipt ("conversationId","identityId","policyGeneration","readReceiptGeneration","deliveredRanges","readRanges") SELECT id,$2,"receiptPolicyGeneration",1,\'{[2,3)}\'::int8multirange,\'{}\'::int8multirange FROM conversation WHERE id=$1', [room.conversation.id, student.identityId]);
  const unreadBefore = await messages.getUnreadCounts(s);
  const before = await snapshots(f.pool, f.schema);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM push_notification_job')).rows[0].count, 1);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM email_notification_intent')).rows[0].count, 1);
  const originalFunctions = (await f.pool.query<{ name: string; definition: string }>('SELECT p.oid::regprocedure::text AS name,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 ORDER BY name', [f.schema])).rows;
  await f.applyChatMigration();
  await f.applyMigration("018_chat_room_permission_corrections.sql");
  await f.applyMigration("019_chat_room_administrator_requests.sql");
  await f.applyMigration("020_chat_room_tutor_requests.sql");
  await f.applyMigration("021_chat_room_lifecycle_and_audit_corrections.sql");
  await f.applyMigration("022_chat_room_member_rate_limit.sql");
  await f.applyMigration("023_chat_room_invitations_and_requests.sql");
  await f.applyMigration("024_chat_room_message_rate_limit.sql");
  await f.applyMigration("025_chat_room_live_notifications.sql");
  const after = await snapshots(f.pool, f.schema);
  assert.deepEqual(after.filter(row => !historicalTables.includes(row.table)), before);
  assert.deepEqual(await messages.getUnreadCounts(s), unreadBefore);
  assert.equal(reply.message.sequence, "2");
  for (const item of originalFunctions) assert.equal((await f.pool.query<{ definition: string }>('SELECT pg_get_functiondef($1::regprocedure) AS definition', [item.name])).rows[0].definition, item.definition);
  for (const table of historicalTables) assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM "${table}"`)).rows[0].count, 0);
});

test("database chat integrity allocates ordering, preserves ownership and bounds generation/read state", { timeout: 45_000 }, async t => {
  const f = await chatFixture(t), tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool);
  const client = await f.pool.connect(); let roomId: string;
  try {
    await client.query("BEGIN");
    roomId = (await client.query<{ id: string }>('INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,status,visibility) VALUES (\'tutor\',$1,$1,$2,\'active\',\'public\') RETURNING id', [tutor.identityId, "Raw foundation room"])).rows[0].id;
    await client.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2)', [roomId, tutor.identityId]);
    await client.query("COMMIT");
  } finally { await client.query("ROLLBACK"); client.release(); }
  const members = await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") VALUES ($1,$2) RETURNING "membershipGeneration"::text AS generation,"historyStartSequence"::text AS boundary,"lastReadSequence"::text AS read', [roomId, student.identityId]);
  assert.deepEqual(members.rows, [{ generation: "0", boundary: "1", read: "0" }]);
  const inserted = await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") VALUES ($1,$2,0,$3,$4) RETURNING id,"messageSequence"::text AS sequence', [roomId, student.identityId, "Original bounded chat content.", randomUUID()]);
  assert.equal(inserted.rows[0].sequence, "1");
  await f.pool.query('UPDATE chat_room_member SET "lastReadSequence"=1 WHERE "roomId"=$1 AND "identityId"=$2', [roomId, student.identityId]);
  await rejectedChatTransaction(f.pool, c => c.query('UPDATE chat_room_member SET "lastReadSequence"=0 WHERE "roomId"=$1 AND "identityId"=$2', [roomId, student.identityId]));
  await rejectedChatTransaction(f.pool, c => c.query('UPDATE chat_room_member SET "lastReadSequence"=99 WHERE "roomId"=$1 AND "identityId"=$2', [roomId, student.identityId]));
  await rejectedChatTransaction(f.pool, c => c.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration","messageSequence",body) VALUES ($1,$2,0,7,$3)', [roomId, student.identityId, "A caller cannot allocate ordering."]));
  await rejectedChatTransaction(f.pool, c => c.query('DELETE FROM chat_room_message WHERE id=$1', [inserted.rows[0].id]));
  await rejectedChatTransaction(f.pool, c => c.query('UPDATE chat_room SET "ownerIdentityId"=$1 WHERE id=$2', [student.identityId, roomId]));
  await rejectedChatTransaction(f.pool, c => c.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, tutor.identityId]));
  await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [roomId, student.identityId]);
  const leftGeneration = (await f.pool.query('SELECT "membershipGeneration"::text AS generation FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [roomId, student.identityId])).rows[0].generation;
  await f.pool.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [roomId, tutor.identityId, "Only the fresh membership may see this later."]);
  const rejoined = await f.pool.query('UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "membershipGeneration"::text AS generation,"historyStartSequence"::text AS boundary,"lastReadSequence"::text AS read', [roomId, student.identityId]);
  assert(BigInt(rejoined.rows[0].generation) > BigInt(leftGeneration)); assert.equal(rejoined.rows[0].boundary, "3"); assert.equal(rejoined.rows[0].read, "2");
  await rejectedChatTransaction(f.pool, c => c.query('INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) VALUES ($1,$2,0,$3)', [roomId, student.identityId, "An old generation has no authority."]));
  await f.pool.query('DELETE FROM "user" WHERE id=$1', [tutor.userId]);
  assert.equal((await f.pool.query('SELECT "userId" FROM messaging_identity WHERE id=$1', [tutor.identityId])).rows[0].userId, null);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [roomId])).rows[0].count, 2);
});

test("chat tables/functions do not grant PUBLIC, realtime or notification readers automatic authority", { timeout: 30_000 }, async t => {
  const f = await chatFixture(t);
  const tablePublic = await f.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
    LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) acl WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND acl.grantee=0`, [f.schema, tables]);
  assert.equal(tablePublic.rows[0].count, 0);
  const functions = (await f.pool.query<{ name: string; definer: boolean; settings: string[]; publicExecute: boolean }>(`SELECT p.proname AS name,p.prosecdef AS definer,p.proconfig AS settings,
    EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS "publicExecute"
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname LIKE 'chat_room_%'`, [f.schema])).rows;
  assert.equal(functions.length, 36);
  for (const name of ["chat_room_guard_revision", "chat_room_guard_report_revision", "chat_room_guard_bookmark", "chat_room_retire_bookmarks", "chat_room_guard_reaction", "chat_room_retire_reactions", "chat_room_guard_active_pin", "chat_room_retire_pin", "chat_room_guard_mentions", "chat_room_guard_message_reply", "chat_room_moderation_guard_case", "chat_room_moderation_guard_report", "chat_room_moderation_guard_action", "chat_room_moderation_guard_state", "chat_room_moderation_publish_change", "chat_room_guard_member_moderation_operation", "chat_room_guard_posting_mute", "chat_room_guard_posting_message", "chat_room_live_posting_changed"]) assert(functions.some(item => item.name === name));
  for (const item of functions) { assert.equal(item.definer, false); assert.equal(item.publicExecute, false); assert(item.settings.includes("search_path=pg_catalog")); }
  for (const lane of ["realtime", "push", "email"] as const) {
    const role = `chat_test_${lane}_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^chat_test_[a-z]+_[a-f0-9]{32}$/);
    const c = await f.pool.connect();
    try {
      await c.query("BEGIN"); await c.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`); await c.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
      await c.query(`SET LOCAL ROLE "${role}"`);
      for (const table of tables) {
        await c.query("SAVEPOINT expected_denial");
        await assert.rejects(c.query(`SELECT 1 FROM "${table}" LIMIT 1`), error => !!error && typeof error === "object" && "code" in error && error.code === "42501");
        await c.query("ROLLBACK TO SAVEPOINT expected_denial");
      }
      await c.query("RESET ROLE");
    } finally { await c.query("ROLLBACK"); c.release(); }
    assert.equal((await f.pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount, 0);
  }
});

test("an explicitly restricted web writer can create/persist chat while account secrets and history rewrites stay denied", { timeout: 30_000 }, async t => {
  const f = await chatFixture(t), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const member = await seedChatMember(f.pool);
  const actor = await chatActorFor(owner), role = `chat_test_writer_${randomUUID().replaceAll("-", "")}`;
  assert.match(role, /^chat_test_writer_[a-f0-9]{32}$/);
  let restricted: Pool | undefined;
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}";
      GRANT SELECT(id,role,banned,"banExpires"),UPDATE(id) ON "user" TO "${role}";
      GRANT SELECT(id,"userId","expiresAt"),UPDATE(id) ON session TO "${role}";
      GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus"),UPDATE("userId") ON messaging_profile TO "${role}";
      GRANT SELECT(id,"userId"),INSERT("userId"),UPDATE(id) ON messaging_identity TO "${role}";
      GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${role}";
      GRANT SELECT ON chat_room_message_revision TO "${role}";
      GRANT SELECT,INSERT ON chat_room,chat_room_member,chat_room_message,chat_room_audit_event TO "${role}";
      GRANT SELECT ("messageId","roomId",removed,revision,"changeSequence") ON chat_room_message_moderation TO "${role}";
      GRANT SELECT ("roomId","identityId","expiresAt","revokedAt") ON chat_room_posting_mute TO "${role}";
      GRANT SELECT ("roomId","ownerIdentityId","admissionAt",active,revision),UPDATE(active,revision) ON chat_room_message_bookmark TO "${role}";
      GRANT SELECT ("roomId","reactorIdentityId","admissionAt",active,revision),UPDATE(active,revision) ON chat_room_message_reaction TO "${role}";
      GRANT SELECT,INSERT ON chat_room_restriction TO "${role}";
      GRANT UPDATE(name,description,subject,"educationLevel",visibility,audience,status,"postingMode","maxMembers",rules,"expiresAt","nextMessageSequence") ON chat_room TO "${role}";
      GRANT UPDATE("membershipStatus","membershipRole","lastReadSequence","restrictionRevision") ON chat_room_member TO "${role}";
      GRANT UPDATE("restrictionStatus","imposedByIdentityId",source,active,"clearedByIdentityId") ON chat_room_restriction TO "${role}";
      GRANT EXECUTE ON FUNCTION messaging_trim(text),chat_room_plain_text(text),chat_room_audit_metadata_valid(jsonb),chat_room_guard_room(),chat_room_guard_member(),chat_room_check_owner_membership(),chat_room_guard_message(),chat_room_guard_audit(),chat_room_guard_restriction(),chat_room_sync_restriction(),chat_room_publish_live_change(text,uuid,uuid,text),chat_room_live_message_changed(),chat_room_live_configuration_changed(),chat_room_live_membership_changed(),chat_room_live_account_changed() TO "${role}"`);
    const scoped = new URL(f.connectionString); scoped.searchParams.set("options", `-c search_path=${f.schema} -c role=${role}`);
    restricted = new Pool({ connectionString: scoped.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 10_000 });
    const repository = createChatRoomRepository(restricted);
    const room = await repository.createTutorRoom(actor, { name: "Narrow writer permission proof", status: "active", visibility: "public" });
    const created = await repository.persistMessage(actor, { roomId: room.id, expectedGeneration: "0", body: "One authorised synthetic room message.", clientMessageId: randomUUID() });
    assert.equal(created.message.messageSequence, "1");
    assert.equal((await repository.listMessages(actor, { roomId: room.id, expectedGeneration: "0", limit: 10 })).items[0].id, created.message.id);
    const admitted = await repository.addMember(actor, { roomId: room.id, userId: member.userId });
    const banned = await repository.changeMembership(actor, { roomId: room.id, userId: member.userId, expectedGeneration: admitted.membershipGeneration, expectedVersion: admitted.version, membershipStatus: "banned" });
    const layers = await repository.getMembershipRestrictions(actor, { roomId: room.id, userId: member.userId });
    assert.equal(layers.length, 1);
    assert.equal(layers[0].authority, "room_owner");
    const restored = await repository.clearMembershipRestriction(actor, { roomId: room.id, userId: member.userId, authority: "room_owner", expectedRestrictionVersion: layers[0].version, expectedGeneration: banned.membershipGeneration, expectedVersion: banned.version });
    assert.equal(restored.membershipStatus, "active");
    const denied = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501";
    for (const query of ['SELECT email FROM "user"', 'SELECT token FROM session', 'SELECT password FROM account', 'SELECT body FROM message',
      'SELECT "reasonCode" FROM chat_room_posting_mute', 'SELECT "imposedByIdentityId" FROM chat_room_posting_mute',
      'SELECT "protectedNotes" FROM chat_room_member_moderation_operation']) await assert.rejects(restricted.query(query), denied);
    await assert.rejects(restricted.query('UPDATE chat_room_message SET body=$1 WHERE id=$2', ["Forbidden rewrite", created.message.id]), denied);
    await assert.rejects(restricted.query('DELETE FROM chat_room_audit_event WHERE "roomId"=$1', [room.id]), denied);
    await assert.rejects(restricted.query('DELETE FROM chat_room_restriction WHERE "roomId"=$1', [room.id]), denied);
  } finally {
    await restricted?.end(); await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`);
  }
  assert.equal((await f.pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount, 0);
});
