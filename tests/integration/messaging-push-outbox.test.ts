import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { generateVAPIDKeys } from "web-push";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { createPushOutboxStore } from "../../shared/server/push-outbox.js";
import { createPushProcessor } from "../../shared/server/push-processor.js";
import { createWebPushTransport } from "../../shared/server/push-transport.js";
import { DEFAULT_PUSH_POLICY } from "../../shared/server/push-config.js";
import { createControlledPushProvider } from "../push-test-provider.js";
import { messagingFixture, seedMessagingMember, messagingActorFor, linkGuardian } from "../messaging-test-helpers.js";

const signing = { ...generateVAPIDKeys(), subject: "mailto:push-outbox@example.test" };
const policy = { ...DEFAULT_PUSH_POLICY, initialDelayMs: 0, consolidationMs: 0, minimumIntervalMs: 0 };
async function fixture(t: Parameters<typeof messagingFixture>[0], devices = 1) {
  const f = await messagingFixture(t), student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), provider = createControlledPushProvider(signing.publicKey, signing.subject);
  t?.after(() => provider.close());
  const subscriptions = createPushRepository(f.pool, { configured: true, vapidPublicKey: signing.publicKey, codec });
  await subscriptions.preference(studentActor, { browserNotificationsEnabled: true, version: "0" });
  for (let device = 0; device < devices; device++) await subscriptions.register(studentActor, { deviceId: randomUUID(), expectedGeneration: null, version: "1", subscription: provider.createReceiver() });
  const repository = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy } });
  const created = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional durable push", initialMessage: "Fictional initial", clientMessageId: randomUUID() });
  const store = createPushOutboxStore(f.pool), transport = createWebPushTransport(signing, { sender: provider.send });
  const worker = createPushProcessor({ store, transport, codec, policy }); t?.after(() => worker.stop());
  const send = (clientMessageId = randomUUID()) => repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "Fictional private reply", clientMessageId });
  return { ...f, student, tutor, studentActor, tutorActor, codec, provider, subscriptions, repository, id: created.conversation.id, store, transport, worker, send };
}
test("push message commit, rollback, own-message exclusion and idempotent retries share the authoritative transaction", async (t) => {
  const f = await fixture(t); assert.equal((await f.pool.query("SELECT 1 FROM push_notification_job")).rowCount, 0);
  const uuid = randomUUID(), message = await f.send(uuid); await f.send(uuid);
  const jobs = await f.pool.query('SELECT "recipientUserId","lastSequence"::text,status FROM push_notification_job');
  assert.equal(jobs.rowCount, 1); assert.equal(jobs.rows[0].recipientUserId, f.student.userId); assert.equal(jobs.rows[0].lastSequence, message.message.sequence);
  assert.equal((await f.pool.query('SELECT 1 FROM push_notification_job WHERE "recipientUserId"=$1', [f.tutor.userId])).rowCount, 0);
  await f.pool.query(`CREATE FUNCTION reject_push_reply() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.body='Rollback fictional reply' THEN RAISE EXCEPTION 'controlled rollback'; END IF; RETURN NEW; END; $$; CREATE TRIGGER reject_push_reply AFTER INSERT ON message FOR EACH ROW EXECUTE FUNCTION reject_push_reply()`);
  await assert.rejects(f.repository.sendMessage(f.tutorActor, { conversationId: f.id, body: "Rollback fictional reply", clientMessageId: randomUUID() }));
  assert.equal((await f.pool.query('SELECT "lastSequence"::text FROM push_notification_job')).rows[0].lastSequence, message.message.sequence);
});
test("a committed unread reply reaches the encrypted provider without establishing application delivery or read", async (t) => {
  const f = await fixture(t); await f.send(); const before = await f.pool.query('SELECT "lastReadSequence"::text FROM conversation_participant ORDER BY "identityId"');
  await f.store.maintain(Date.now(), policy);
  const result = await f.worker.runOnce(); assert.equal(result.accepted, 1); assert.equal(f.provider.diagnostics().accepted, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM conversation_receipt")).rowCount, 0);
  assert.deepEqual((await f.pool.query('SELECT "lastReadSequence"::text FROM conversation_participant ORDER BY "identityId"')).rows, before.rows);
  assert.equal((await f.pool.query("SELECT status FROM push_notification_job")).rows[0].status, "completed");
});
test("a genuinely committed private read suppresses pending work independently of public receipt consent", async (t) => {
  const f = await fixture(t), sent = await f.send(); await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: sent.message.sequence });
  const result = await f.worker.runOnce(); assert.equal(result.suppressed, 1); assert.equal(f.provider.diagnostics().requests, 0);
});
test("rapid messages consolidate, new batches rotate the opaque deduplication ID and active leases retain later arrivals", async (t) => {
  const f = await fixture(t); for (let i = 0; i < 5; i++) await f.send();
  assert.equal((await f.pool.query("SELECT 1 FROM push_notification_job")).rowCount, 1);
  const first = await f.worker.runOnce(); assert.equal(first.accepted, 1); assert.equal(f.provider.deliveries()[0].payload.plural, true);
  const firstNotification = f.provider.deliveries()[0].payload.notificationId;
  await f.send(); const hold = f.provider.holdNext(), pending = f.worker.runOnce();
  const deadline = Date.now() + 2000; while (f.provider.diagnostics().active === 0) { assert(Date.now() < deadline); await new Promise<void>((resolve) => setImmediate(resolve)); }
  await f.send(); hold.release(); await pending;
  // The current cycle may claim the new batch in its next bounded wave.
  await f.worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 3);
  assert.equal(new Set(f.provider.deliveries().map((delivery) => delivery.payload.notificationId)).size, 3); assert.notEqual(f.provider.deliveries()[1].payload.notificationId, firstNotification);
});
test("concurrent workers claim disjoint jobs and an expired lease rejects the stale worker's completion", async (t) => {
  const f = await fixture(t, 2); await f.send(); const now = Date.now();
  const [one, two] = await Promise.all([f.store.claim(now, { ...policy, batchSize: 1 }), f.store.claim(now, { ...policy, batchSize: 1 })]);
  assert.equal(one.length, 1); assert.equal(two.length, 1); assert.notEqual(one[0].id, two[0].id);
  await f.pool.query('UPDATE push_notification_job SET "leaseUntil"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [one[0].id]);
  const recovered = await f.store.claim(Date.now(), { ...policy, batchSize: 1 }); assert.equal(recovered[0].id, one[0].id); assert.notEqual(recovered[0].leaseToken, one[0].leaseToken);
  assert.equal(await f.store.finish(one[0], { status: "completed" }, Date.now(), policy), false);
  assert.equal(await f.store.finish(recovered[0], { status: "completed" }, Date.now(), policy), true);
});
test("block, closure and participant revocation each suppress pending notifications while historical read policy survives", async (t) => {
  for (const change of ["block", "close", "remove"] as const) {
    await t.test(change, async (child) => {
      const f = await fixture(child); await f.send();
      if (change === "block") { await f.repository.blockUser(f.studentActor, f.tutor.userId); assert.equal((await f.repository.getConversation(f.studentActor, f.id)).id, f.id); }
      else if (change === "close") await f.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [f.id]);
      else await f.pool.query("UPDATE conversation_participant SET status='removed',\"leftAt\"=clock_timestamp() WHERE \"conversationId\"=$1 AND \"identityId\"=$2", [f.id, f.student.identityId]);
      assert.equal((await f.worker.runOnce()).suppressed, 1); assert.equal(f.provider.diagnostics().requests, 0);
    });
  }
});
test("expired work, transient retries and permanent endpoint failures remain bounded and device-scoped", async (t) => {
  const f = await fixture(t, 2); await f.send(); f.provider.queue({ statusCode: 410 }, { statusCode: 429, retryAfter: "12" });
  const first = await f.worker.runOnce(); assert.equal(first.invalidSubscriptions, 1); assert.equal(first.retried, 1);
  assert.equal((await f.pool.query('SELECT 1 FROM push_subscription WHERE "revokedAt" IS NULL')).rowCount, 1);
  await f.pool.query('UPDATE push_notification_job SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE status=\'pending\'');
  await f.store.maintain(Date.now(), policy); assert.equal((await f.pool.query("SELECT status FROM push_notification_job WHERE status='expired'")).rowCount, 1);
  assert.equal(f.provider.diagnostics().requests, 2);
});
test("a supervised guardian receives only currently authorised generic work and revocation suppresses the queue", async (t) => {
  const f = await messagingFixture(t), minor = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" }), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const relationship = await linkGuardian(f.pool, guardian, minor), codec = createPushCredentialCodec(randomBytes(32).toString("base64url")), provider = createControlledPushProvider(signing.publicKey, signing.subject); t.after(() => provider.close());
  const subscriptions = createPushRepository(f.pool, { configured: true, vapidPublicKey: signing.publicKey, codec }), guardianActor = await messagingActorFor(guardian);
  await subscriptions.preference(guardianActor, { browserNotificationsEnabled: true, version: "0" }); await subscriptions.register(guardianActor, { deviceId: randomUUID(), expectedGeneration: null, version: "1", subscription: provider.createReceiver() });
  const repository = createMessagingRepository(f.pool, { pushNotifications: { enabled: true, policy } });
  const created = await repository.createConversation(await messagingActorFor(minor), { tutorUserId: tutor.userId, guardianUserId: guardian.userId, subject: "Fictional supervised push", initialMessage: "Fictional supervised message", clientMessageId: randomUUID() });
  assert.equal((await f.pool.query('SELECT "recipientUserId" FROM push_notification_job')).rows[0].recipientUserId, guardian.userId);
  await f.pool.query("UPDATE guardian_student SET status='revoked',\"revokedAt\"=clock_timestamp() WHERE id=$1", [relationship]);
  const worker = createPushProcessor({ store: createPushOutboxStore(f.pool), codec, transport: createWebPushTransport(signing, { sender: provider.send }), policy }); t.after(() => worker.stop());
  assert.equal((await worker.runOnce()).suppressed, 1); assert.equal(provider.diagnostics().requests, 0); assert(created.message.id);
});
