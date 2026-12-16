import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createPushOutboxStore } from "../../shared/server/push-outbox.js";
import { DEFAULT_PUSH_POLICY } from "../../shared/server/push-config.js";
import { withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { messagingFixture, messagingActorFor, seedMessagingMember } from "../messaging-test-helpers.js";

const directory = resolve(__dirname, "../../db/migrations"), migration = "015_browser_push_notifications.sql";
const policy = { ...DEFAULT_PUSH_POLICY, initialDelayMs: 0, consolidationMs: 0, minimumIntervalMs: 0 };
const businessTables = ["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "guardian_student", "user_block", "messaging_sync_state", "messaging_sync_change", "conversation_receipt", "account_presence_preference"];
async function notificationFixture(t: Parameters<typeof messagingFixture>[0]) {
  const f = await messagingFixture(t), recipient = await seedMessagingMember(f.pool), sender = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const recipientActor = await messagingActorFor(recipient), senderActor = await messagingActorFor(sender), curve = createECDH("prime256v1"); curve.generateKeys();
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), subscriptions = createPushRepository(f.pool, { configured: true, vapidPublicKey: curve.getPublicKey().toString("base64url"), codec });
  await subscriptions.preference(recipientActor, { browserNotificationsEnabled: true, version: "0" });
  await subscriptions.register(recipientActor, { deviceId: randomUUID(), expectedGeneration: null, version: "1", subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } });
  const repository = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy: DEFAULT_PUSH_POLICY } });
  const id = (await repository.createConversation(recipientActor, { tutorUserId: sender.userId, subject: "Fictional expiry fixture", initialMessage: "No retrospective push", clientMessageId: randomUUID() })).conversation.id;
  const send = () => repository.sendMessage(senderActor, { conversationId: id, body: "Fictional new incoming message", clientMessageId: randomUUID() });
  await send(); return { ...f, recipient, store: createPushOutboxStore(f.pool), send };
}
async function apply014(pool: Pool) { for (const name of (await readdir(directory)).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name) && name >= "006" && name < "015").sort()) await pool.query(await readFile(resolve(directory, name), "utf8")); }
async function snapshot(pool: Pool) { return JSON.stringify(await Promise.all(businessTables.map(async (table) => (await pool.query(`SELECT jsonb_agg(value ORDER BY value::text) AS rows FROM (SELECT to_jsonb(row)-'browserNotificationsEnabled' AS value FROM "${table}" row) previous`)).rows[0].rows))); }
async function apply015(pool: Pool) { const client = await pool.connect(); try { await client.query("BEGIN"); await client.query(await readFile(resolve(directory, migration), "utf8")); await client.query("COMMIT"); } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); } }

test("migration015 installs cleanly with no default recipients, jobs or plaintext credential columns", async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false }); await apply014(f.pool); await apply015(f.pool);
  for (const table of ["push_subscription", "push_notification_job", "push_endpoint_rate_limit", "account_presence_preference"]) assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0);
  const member = await seedMessagingMember(f.pool), actor = await messagingActorFor(member), privacy = createAccountPrivacyRepository(f.pool);
  await privacy.updateV2(actor, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  const saved = (await f.pool.query('SELECT "browserNotificationsEnabled",version::text,"readReceiptGeneration"::text FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0]; assert.deepEqual(saved, { browserNotificationsEnabled: false, version: "1", readReceiptGeneration: "1" });
  const names = (await f.pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='push_subscription'", [f.schema])).rows.map((row) => row.column_name);
  assert(names.includes("credentialsCiphertext")); assert(names.includes("endpointFingerprint")); for (const raw of ["endpoint", "auth", "p256dh", "body", "subject", "email", "token"]) assert(!names.includes(raw));
  const definition = (await f.pool.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='messaging_api_rate_limit'::regclass AND conname='messaging_api_rate_limit_action_check'")).rows[0].definition;
  for (const action of ["browse", "delivery", "receipts", "push-status", "push-preferences", "push-register", "push-remove"]) assert(definition.includes(action));
});

test("populated014 to015 preserves preferences, receipt coverage, private cursors, drafts' generations and recovery history without backfill", async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false }); await apply014(f.pool);
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), repository = createMessagingRepository(f.pool);
  const id = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional populated upgrade", initialMessage: "Preserve existing history", clientMessageId: randomUUID() })).conversation.id;
  await repository.sendMessage(tutorActor, { conversationId: id, body: "Fictional old unread reply", clientMessageId: randomUUID() });
  await repository.advanceReadPosition(tutorActor, { conversationId: id, sequence: "1" }); await repository.archiveConversation(studentActor, { conversationId: id, archived: true });
  const privacy = createAccountPrivacyRepository(f.pool); await privacy.updateV2(studentActor, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  await f.pool.query('INSERT INTO conversation_receipt("conversationId","identityId","policyGeneration","readReceiptGeneration","deliveredRanges","readRanges") SELECT id,$2,"receiptPolicyGeneration",1,\'{[2,3)}\'::int8multirange,\'{[2,3)}\'::int8multirange FROM conversation WHERE id=$1', [id, student.identityId]);
  const before = await snapshot(f.pool), receiptBefore = (await f.pool.query('SELECT "deliveredRanges"::text,"readRanges"::text FROM conversation_receipt')).rows;
  await apply015(f.pool); assert.equal(await snapshot(f.pool), before); assert.deepEqual((await f.pool.query('SELECT "deliveredRanges"::text,"readRanges"::text FROM conversation_receipt')).rows, receiptBefore);
  assert.deepEqual(await privacy.get(studentActor), { eligible: true, shareOnlinePresence: true, version: "1" }); assert.deepEqual(await privacy.getV2(studentActor), { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, version: "1" });
  assert.equal((await f.pool.query('SELECT "browserNotificationsEnabled" FROM account_presence_preference')).rows[0].browserNotificationsEnabled, false);
  for (const table of ["push_subscription", "push_notification_job", "push_endpoint_rate_limit"]) assert.equal((await f.pool.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
  const row = (await f.pool.query('SELECT "readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0];
  await privacy.updateV2(studentActor, { shareOnlinePresence: false, version: "1" }); assert.equal((await f.pool.query('SELECT "readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0].generation, row.generation);
});

test("a restricted processor executes real claims, current policy, finishes and bounded cleanup without private messaging privileges", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t), role = `push_processor_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^push_processor_[a-f0-9]{32}$/);
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const curve = createECDH("prime256v1"); curve.generateKeys(); const codec = createPushCredentialCodec(randomBytes(32).toString("base64url"));
  const subscriptions = createPushRepository(f.pool, { configured: true, vapidPublicKey: curve.getPublicKey().toString("base64url"), codec });
  await subscriptions.preference(studentActor, { browserNotificationsEnabled: true, version: "0" });
  const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, deviceId = randomUUID();
  const registered = await subscriptions.register(studentActor, { deviceId, expectedGeneration: null, version: "1", subscription: { endpoint, expirationTime: null, keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } } }); assert(registered.currentDevice);
  const repository = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy } });
  const id = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional restricted processor", initialMessage: "Private content stays unreadable", clientMessageId: randomUUID() })).conversation.id;
  const send = () => repository.sendMessage(tutorActor, { conversationId: id, body: "Another fictional private body", clientMessageId: randomUUID() }); await send();
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`); let restricted: Pool | undefined;
  await withBrowserCleanup(async () => {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`); await f.pool.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" FROM PUBLIC`);
    for (const [table, columns] of [
      ['"user"', 'id,role,banned,"banExpires"'], ['session', 'id,"userId","expiresAt"'], ['conversation', 'id,status,"conversationType","createdByIdentityId"'],
      ['conversation_participant', '"conversationId","identityId","participantType",status,"leftAt","lastReadSequence"'], ['messaging_identity', 'id,"userId"'],
      ['messaging_profile', '"userId","ageCategory","tutorVerificationStatus","messagingStatus"'], ['guardian_student', '"guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt"'],
      ['user_block', '"blockerIdentityId","blockedIdentityId"'], ['account_presence_preference', '"userId","browserNotificationsEnabled"'], ['message', '"conversationId",sequence,"senderIdentityId","createdAt"'],
      ['push_subscription', 'id,"userId","sessionId","credentialsCiphertext",generation,"revokedAt","expiresAt","lastSuccessfulDeliveryAt","failureCount"'],
      ['push_endpoint_rate_limit', '"endpointFingerprint","windowExpiresAt"'],
    ]) await f.pool.query(`GRANT SELECT (${columns}) ON ${table} TO "${role}"`);
    await f.pool.query(`GRANT SELECT,UPDATE,DELETE ON push_notification_job TO "${role}"`);
    await f.pool.query(`GRANT UPDATE ("lastSuccessfulDeliveryAt","failureCount","revokedAt",generation),DELETE ON push_subscription TO "${role}"`);
    // PostgreSQL requires an UPDATE privilege for cleanup's FOR UPDATE SKIP LOCKED.
    await f.pool.query(`GRANT UPDATE ("windowExpiresAt"),DELETE ON push_endpoint_rate_limit TO "${role}"`);
    const connection = new URL(f.connectionString); connection.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
    restricted = new Pool({ connectionString: connection.toString(), max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 }); const pool = restricted, store = createPushOutboxStore(pool);
    assert.equal((await pool.query("SELECT current_user AS role")).rows[0].role, role);
    const claims = await store.claim(Date.now(), policy); assert.equal(claims.length, 1); assert.equal(claims[0].recipientUserId, student.userId);
    const authorized = await store.authorize(claims[0], Date.now(), policy); assert(authorized); assert.equal(codec.decrypt(authorized.credentialsCiphertext).endpoint, endpoint); assert.equal(authorized.plural, false);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [student.sessionId]); assert.equal(await store.authorize(claims[0], Date.now(), policy), null);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [student.sessionId]);
    await f.pool.query('UPDATE push_subscription SET "revokedAt"=clock_timestamp() WHERE id=$1', [registered.currentDevice!.registrationId]); assert.equal(await store.authorize(claims[0], Date.now(), policy), null);
    await f.pool.query('UPDATE push_subscription SET "revokedAt"=NULL WHERE id=$1', [registered.currentDevice!.registrationId]); assert(await store.authorize(claims[0], Date.now(), policy));
    assert.equal(await store.finish(claims[0], { status: "completed" }, Date.now(), policy), true); assert.equal((await store.statistics(Date.now())).pending, 0);
    for (const sql of ["SELECT body FROM message LIMIT 1", "SELECT subject FROM conversation LIMIT 1", 'SELECT email FROM "user" LIMIT 1', 'SELECT token FROM session LIMIT 1', 'SELECT "shareOnlinePresence" FROM account_presence_preference LIMIT 1', 'SELECT "sendReadReceipts" FROM account_presence_preference LIMIT 1', 'UPDATE message SET body=\'forbidden\' WHERE false', 'UPDATE conversation_participant SET "lastReadSequence"=0 WHERE false', 'UPDATE account_presence_preference SET "browserNotificationsEnabled"=true WHERE false', 'INSERT INTO push_subscription("deviceId") VALUES(gen_random_uuid())', 'INSERT INTO push_notification_job("firstSequence") VALUES(1)', 'UPDATE push_endpoint_rate_limit SET "requestCount"=0 WHERE false', 'SELECT messaging_cancel_push_jobs(current_schema(),ARRAY[]::uuid[])']) await assert.rejects(pool.query(sql), { code: "42501" });
    await send(); const expired = await store.claim(Date.now(), policy); assert.equal(expired.length, 1); await f.pool.query('UPDATE push_notification_job SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [expired[0].id]);
    const before = await snapshot(f.pool); await store.maintain(Date.now(), policy); assert.equal((await f.pool.query("SELECT status FROM push_notification_job")).rows[0].status, "expired"); assert.equal(await snapshot(f.pool), before);
    await subscriptions.endpointRate(studentActor, endpoint); await f.pool.query('UPDATE push_endpoint_rate_limit SET "windowExpiresAt"=clock_timestamp()-interval \'1 second\'');
    await f.pool.query('UPDATE push_notification_job SET "processedAt"=clock_timestamp()-interval \'8 days\''); await f.pool.query('UPDATE push_subscription SET "revokedAt"=clock_timestamp()-interval \'8 days\' WHERE id=$1', [registered.currentDevice!.registrationId]);
    const preserved = await snapshot(f.pool); await store.maintain(Date.now(), policy); assert.equal((await f.pool.query("SELECT 1 FROM push_notification_job")).rowCount, 0); assert.equal((await f.pool.query("SELECT 1 FROM push_subscription")).rowCount, 0); assert.equal((await f.pool.query("SELECT 1 FROM push_endpoint_rate_limit")).rowCount, 0); assert.equal(await snapshot(f.pool), preserved);
  }, [{ name: "push processor restricted pool", run: () => restricted?.end() }, { name: "push processor grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) }, { name: "push processor role", run: () => f.pool.query(`DROP ROLE "${role}"`) }]);
});

test("a fresh committed message restarts an expired pending mailbox rather than inheriting its old deadline", async (t) => {
  const f = await notificationFixture(t), before = (await f.pool.query('SELECT id,"notificationId" FROM push_notification_job')).rows[0];
  await f.pool.query('UPDATE push_notification_job SET "expiresAt"=clock_timestamp()-interval \'1 second\',"attemptCount"=4');
  const sent = await f.send(), after = (await f.pool.query('SELECT *,"firstSequence"::text AS first,"lastSequence"::text AS last FROM push_notification_job')).rows[0];
  assert.equal(after.id, before.id); assert.notEqual(after.notificationId, before.notificationId); assert.equal(after.first, sent.message.sequence); assert.equal(after.last, sent.message.sequence); assert.equal(after.status, "pending"); assert.equal(after.attemptCount, 0); assert.equal(after.leaseToken, null); assert.equal(after.leaseUntil, null);
  assert(after.expiresAt.getTime() > Date.now() + DEFAULT_PUSH_POLICY.maxAgeMs - 1_000); assert(after.availableAt.getTime() >= after.createdAt.getTime() + DEFAULT_PUSH_POLICY.initialDelayMs - 10);
  await f.store.maintain(Date.now()); assert.equal((await f.pool.query("SELECT status FROM push_notification_job")).rows[0].status, "pending");
});

test("a fresh committed message retires an expired leased batch and fences the old worker completion", async (t) => {
  const f = await notificationFixture(t); await f.pool.query('UPDATE push_notification_job SET "availableAt"=clock_timestamp()-interval \'1 second\'');
  const [claim] = await f.store.claim(Date.now()); assert(claim);
  await f.pool.query('UPDATE push_notification_job SET "expiresAt"=clock_timestamp()-interval \'1 second\',"attemptCount"=4');
  const sent = await f.send(), after = (await f.pool.query('SELECT *,"firstSequence"::text AS first FROM push_notification_job')).rows[0];
  assert.equal(after.id, claim.id); assert.notEqual(after.notificationId, claim.notificationId); assert.equal(after.first, sent.message.sequence); assert.equal(after.status, "pending"); assert.equal(after.attemptCount, 0); assert.equal(after.leaseToken, null); assert.equal(after.leaseUntil, null); assert.equal(after.claimedThrough, null); assert.equal(after.nextBatchCreatedAt, null);
  assert(after.expiresAt.getTime() > Date.now() + DEFAULT_PUSH_POLICY.maxAgeMs - 1_000); assert.equal(await f.store.finish(claim, { status: "completed" }, Date.now()), false);
});

test("default consolidation has a fixed thirty-second cap and preserves the sixty-second accepted interval", async (t) => {
  const f = await notificationFixture(t);
  await f.pool.query('UPDATE push_notification_job SET "createdAt"=clock_timestamp()-interval \'31 seconds\',"availableAt"=clock_timestamp()-interval \'1 second\'');
  for (let index = 0; index < 5; index++) await f.send();
  const bounded = (await f.pool.query('SELECT "availableAt"<="createdAt"+interval \'30 seconds\' AS capped,"availableAt"<=clock_timestamp() AS due FROM push_notification_job')).rows[0]; assert.deepEqual(bounded, { capped: true, due: true });
  const [claim] = await f.store.claim(Date.now()); assert(claim); assert.equal(await f.store.finish(claim, { status: "completed" }, Date.now()), true);
  await f.send(); const throttled = (await f.pool.query('SELECT "availableAt">="lastAcceptedAt"+interval \'60 seconds\' AS throttled,status FROM push_notification_job')).rows[0]; assert.deepEqual(throttled, { throttled: true, status: "pending" });
});

test("current database expiry rejects authorisation even when its supplied application timestamp predates session expiry", async (t) => {
  const f = await notificationFixture(t); await f.pool.query('UPDATE push_notification_job SET "availableAt"=clock_timestamp()-interval \'1 second\'');
  const capturedAt = Date.now() - 60_000, [claim] = await f.store.claim(Date.now()); assert(claim);
  await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [f.recipient.sessionId]);
  assert.equal(await f.store.authorize(claim, capturedAt) === null, true);
});

test("current database lease expiry rejects a stale worker finish despite an earlier supplied application timestamp", async (t) => {
  const f = await notificationFixture(t); await f.pool.query('UPDATE push_notification_job SET "availableAt"=clock_timestamp()-interval \'1 second\'');
  const capturedAt = Date.now() - 60_000, [claim] = await f.store.claim(Date.now()); assert(claim);
  await f.pool.query('UPDATE push_notification_job SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [claim.id]);
  assert.equal(await f.store.finish(claim, { status: "completed" }, capturedAt), false); assert.equal((await f.pool.query("SELECT status FROM push_notification_job")).rows[0].status, "leased");
});
