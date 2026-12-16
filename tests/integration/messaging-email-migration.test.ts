import assert from "node:assert/strict";
import { createECDH, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createEmailPreferenceRepository } from "../../src/lib/email-notifications/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { DEFAULT_PUSH_POLICY } from "../../shared/server/push-config.js";
import { DEFAULT_EMAIL_POLICY } from "../../shared/server/email-config.js";
import { createEmailOutboxStore } from "../../shared/server/email-outbox.js";
import { withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { messagingFixture, messagingActorFor, seedMessagingMember } from "../messaging-test-helpers.js";

const migrations = resolve(__dirname, "../../db/migrations");
const migration = "016_unread_message_email_notifications.sql";
const emailTables = ["email_notification_recipient", "email_notification_batch", "email_notification_intent", "email_notification_suppression", "email_notification_webhook_event"];
const businessTables = ["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "guardian_student", "user_block", "messaging_sync_state", "messaging_sync_change", "conversation_receipt", "account_presence_preference", "push_subscription", "push_notification_job", "push_endpoint_rate_limit"];

async function through015(pool: Pool) {
  for (const name of (await readdir(migrations)).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name) && name >= "006" && name < "016").sort()) await pool.query(await readFile(resolve(migrations, name), "utf8"));
}
async function apply016(pool: Pool) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await client.query(await readFile(resolve(migrations, migration), "utf8")); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
async function snapshot(pool: Pool) {
  // Only aggregate hashes leave this helper, including on an assertion failure;
  // fixture sessions, private message bodies and ciphertext never enter logs.
  return Promise.all(businessTables.map(async (table) => {
    const rows = (await pool.query<{ value: unknown }>(`SELECT to_jsonb(record)-'emailNotificationsEnabled'-'emailNotificationGeneration' AS value FROM "${table}" record ORDER BY (to_jsonb(record)-'emailNotificationsEnabled'-'emailNotificationGeneration')::text`)).rows;
    return { table, rows: rows.length, sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
  }));
}

test("migration016 installs default-off independent email state with no raw address or private-content queue columns", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false }); await through015(f.pool); await apply016(f.pool);
  for (const table of emailTables) assert.equal((await f.pool.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
  const member = await seedMessagingMember(f.pool), actor = await messagingActorFor(member), preferences = createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 });
  assert.deepEqual(await preferences.get(actor), { configured: true, eligible: true, emailVerified: true, emailNotificationsEnabled: false, version: "0", delayMinutes: 15 });
  const columns = (await f.pool.query<{ table_name: string; column_name: string }>("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=ANY($2::text[])", [f.schema, emailTables])).rows;
  for (const forbidden of ["email", "emailAddress", "recipientEmail", "body", "subject", "senderName", "token", "apiKey"]) assert(!columns.some((column) => column.column_name === forbidden));
  assert(columns.some((column) => column.table_name === "email_notification_batch" && column.column_name === "providerMessageId"));
  assert(columns.some((column) => column.table_name === "email_notification_batch" && column.column_name === "requestFingerprint"));
  const actions = (await f.pool.query<{ definition: string }>("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='messaging_api_rate_limit'::regclass AND conname='messaging_api_rate_limit_action_check'")).rows[0].definition;
  for (const action of ["browse", "read", "delivery", "receipts", "push-status", "push-preferences", "email-status", "email-preferences"]) assert(actions.includes(action));
});

test("populated015 to016 preserves authentication, push jobs, receipts, private reads and recovery without historical email backfill", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false }); await through015(f.pool);
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const privacy = createAccountPrivacyRepository(f.pool); await privacy.updateV2(studentActor, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  const curve = createECDH("prime256v1"); curve.generateKeys();
  const push = createPushRepository(f.pool, { configured: true, vapidPublicKey: curve.getPublicKey().toString("base64url"), codec: createPushCredentialCodec(randomBytes(32).toString("base64url")) });
  const enabled = await push.preference(studentActor, { browserNotificationsEnabled: true, version: "1" });
  await push.register(studentActor, { deviceId: randomUUID(), expectedGeneration: null, version: enabled.version, subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } });
  const repository = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy: DEFAULT_PUSH_POLICY } });
  const id = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional preserved upgrade", initialMessage: "Private initial historical message.", clientMessageId: randomUUID() })).conversation.id;
  const incoming = await repository.sendMessage(tutorActor, { conversationId: id, body: "A historical unread message must not be backfilled.", clientMessageId: randomUUID() });
  await repository.advanceReadPosition(tutorActor, { conversationId: id, sequence: "1" });
  await f.pool.query('INSERT INTO conversation_receipt("conversationId","identityId","policyGeneration","readReceiptGeneration","deliveredRanges","readRanges") SELECT id,$2,"receiptPolicyGeneration",1,\'{[2,3)}\'::int8multirange,\'{}\'::int8multirange FROM conversation WHERE id=$1', [id, student.identityId]);
  const before = await snapshot(f.pool), beforeV1 = await privacy.get(studentActor), beforeV2 = await privacy.getV2(studentActor), pushBefore = await push.get(studentActor);
  assert.equal((await f.pool.query("SELECT 1 FROM push_notification_job")).rowCount, 1); assert.equal(incoming.message.sequence, "2");
  await apply016(f.pool);
  assert.deepEqual(await snapshot(f.pool), before); assert.deepEqual(await privacy.get(studentActor), beforeV1); assert.deepEqual(await privacy.getV2(studentActor), beforeV2); assert.deepEqual(await push.get(studentActor), pushBefore);
  assert.deepEqual((await f.pool.query('SELECT "emailNotificationsEnabled","emailNotificationGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0], { emailNotificationsEnabled: false, generation: "0" });
  for (const table of emailTables) assert.equal((await f.pool.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
});

test("email consent shares CAS but its generation and withdrawal remain independent from push and public read sharing", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t), member = await seedMessagingMember(f.pool), actor = await messagingActorFor(member), privacy = createAccountPrivacyRepository(f.pool);
  await privacy.updateV2(actor, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  const curve = createECDH("prime256v1"); curve.generateKeys();
  const push = createPushRepository(f.pool, { configured: true, vapidPublicKey: curve.getPublicKey().toString("base64url"), codec: createPushCredentialCodec(randomBytes(32).toString("base64url")) });
  const pushEnabled = await push.preference(actor, { browserNotificationsEnabled: true, version: "1" });
  const registered = await push.register(actor, { deviceId: randomUUID(), expectedGeneration: null, version: pushEnabled.version, subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } }); assert(registered.currentDevice);
  const email = createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 });
  await email.update(actor, { emailNotificationsEnabled: true, version: "2" });
  let row = (await f.pool.query('SELECT version::text,"emailNotificationGeneration"::text AS email_generation,"readReceiptGeneration"::text AS read_generation,"browserNotificationsEnabled","shareOnlinePresence","sendReadReceipts" FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0];
  assert.deepEqual(row, { version: "3", email_generation: "1", read_generation: "1", browserNotificationsEnabled: true, shareOnlinePresence: true, sendReadReceipts: true });
  assert.deepEqual(Object.keys(await privacy.get(actor)).sort(), ["eligible", "shareOnlinePresence", "version"]); assert.deepEqual(Object.keys(await privacy.getV2(actor)).sort(), ["eligible", "sendReadReceipts", "shareOnlinePresence", "version"]);
  await privacy.updateV2(actor, { sendReadReceipts: false, version: "3" });
  await email.update(actor, { emailNotificationsEnabled: false, version: "4" });
  row = (await f.pool.query('SELECT version::text,"emailNotificationGeneration"::text AS email_generation,"readReceiptGeneration"::text AS read_generation,"browserNotificationsEnabled","shareOnlinePresence","sendReadReceipts" FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0];
  assert.deepEqual(row, { version: "5", email_generation: "2", read_generation: "2", browserNotificationsEnabled: true, shareOnlinePresence: true, sendReadReceipts: false });
  assert.equal((await f.pool.query('SELECT generation FROM push_subscription WHERE id=$1', [registered.currentDevice.registrationId])).rows[0].generation, registered.currentDevice.generation);
  const version = (await email.get(actor)).version; await email.update(actor, { emailNotificationsEnabled: false, version }); assert.equal((await email.get(actor)).version, version);
});

test("the email processor operates with actual narrow metadata and channel grants while private messaging and auth data stay denied", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t), student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  await createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 }).update(studentActor, { emailNotificationsEnabled: true, version: "0" });
  const repository = createMessagingRepository(f.pool, { emailNotifications: { enabled: true, policy: DEFAULT_EMAIL_POLICY } });
  const id = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Private narrow-email-role fixture", initialMessage: "A private source stays unreadable to the processor.", clientMessageId: randomUUID() })).conversation.id;
  const sent = await repository.sendMessage(tutorActor, { conversationId: id, body: "This private incoming body must not be granted to the email role.", clientMessageId: randomUUID() });
  const role = `email_processor_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^email_processor_[a-f0-9]{32}$/);
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`); let restricted: Pool | undefined;
  await withBrowserCleanup(async () => {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
    await f.pool.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" FROM PUBLIC`);
    for (const [table, columns] of [
      ['"user"', 'id,email,"emailVerified",role,banned,"banExpires"'],
      ["conversation", 'id,status,"conversationType","createdByIdentityId"'],
      ["conversation_participant", '"conversationId","identityId","participantType",status,"leftAt","lastReadSequence"'],
      ["messaging_identity", 'id,"userId"'], ["messaging_profile", '"userId","ageCategory","tutorVerificationStatus","messagingStatus"'],
      ["guardian_student", '"guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt"'],
      ["user_block", '"blockerIdentityId","blockedIdentityId"'],
      ["message", 'id,"conversationId",sequence,"senderIdentityId","createdAt"'],
      ["account_presence_preference", '"userId","emailNotificationsEnabled","emailNotificationGeneration"'],
    ]) await f.pool.query(`GRANT SELECT (${columns}) ON ${table} TO "${role}"`);
    for (const [table, privileges] of [
      ["email_notification_recipient", "SELECT,UPDATE"], ["email_notification_intent", "SELECT,UPDATE,DELETE"],
      ["email_notification_batch", "SELECT,INSERT,UPDATE,DELETE"], ["email_notification_suppression", "SELECT,INSERT,UPDATE"],
      ["email_notification_webhook_event", "SELECT,INSERT,DELETE"],
    ]) await f.pool.query(`GRANT ${privileges} ON ${table} TO "${role}"`);
    // PostgreSQL requires an UPDATE privilege to take cleanup's FOR UPDATE
    // SKIP LOCKED row locks. Only the retention timestamp is granted; event
    // identity and kind remain immutable to this processor principal.
    await f.pool.query(`GRANT UPDATE ("createdAt") ON email_notification_webhook_event TO "${role}"`);
    const connection = new URL(f.connectionString); connection.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
    restricted = new Pool({ connectionString: connection.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
    const store = createEmailOutboxStore(restricted, { controlledClock: true }), now = Date.now() + DEFAULT_EMAIL_POLICY.delayMs + 1_000;
    assert.equal((await restricted.query<{ role: string }>("SELECT current_user AS role")).rows[0].role, role);
    const [claimed] = await store.claim(now); assert(claimed); assert.equal(claimed.recipientUserId, student.userId);
    const authority = await store.authorize(claimed, now); assert.equal(authority.kind, "ready");
    const prepared = await store.prepare(claimed, { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) }, now); assert(prepared);
    assert.equal(await store.finish(prepared, { status: "sent", providerMessageId: `local_${randomUUID()}` }, now), true);
    assert.equal((await store.statistics(now)).pending, 0);
    assert.deepEqual((await f.pool.query<{ status: string; messageId: string }>('SELECT status,"messageId" FROM email_notification_intent')).rows, [{ status: "covered", messageId: sent.message.id }]);
    for (const sql of [
      "SELECT body FROM message LIMIT 1", "SELECT subject FROM conversation LIMIT 1", 'SELECT name FROM "user" LIMIT 1', "SELECT token FROM session LIMIT 1",
      'SELECT "shareOnlinePresence" FROM account_presence_preference LIMIT 1', 'SELECT "sendReadReceipts" FROM account_presence_preference LIMIT 1', 'SELECT "browserNotificationsEnabled" FROM account_presence_preference LIMIT 1',
      "SELECT * FROM push_subscription LIMIT 1", 'UPDATE conversation_participant SET "lastReadSequence"=0 WHERE false', 'UPDATE "user" SET email=\'forbidden@example.test\' WHERE false',
      'UPDATE account_presence_preference SET "emailNotificationsEnabled"=false WHERE false', 'SELECT messaging_cancel_email_notifications(current_schema(),\'other\',\'preference\')',
      'INSERT INTO email_notification_intent(id) VALUES(gen_random_uuid())', 'INSERT INTO email_notification_recipient("userId") VALUES(\'forbidden\')',
      'DELETE FROM email_notification_suppression WHERE false', 'UPDATE email_notification_webhook_event SET kind=\'bounced\' WHERE false',
    ]) await assert.rejects(restricted.query(sql), { code: "42501" });
    const before = await snapshot(f.pool); await store.maintain(now + 91 * 86_400_000); assert.deepEqual(await snapshot(f.pool), before);
  }, [
    { name: "restricted email pool", run: () => restricted?.end() },
    { name: "restricted email grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) },
    { name: "restricted email role", run: () => f.pool.query(`DROP ROLE "${role}"`) },
  ]);
});
