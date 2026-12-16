import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createEmailPreferenceRepository } from "../../src/lib/email-notifications/repository.js";
import { createPushRepository } from "../../src/lib/push/repository.js";
import { createPushCredentialCodec } from "../../shared/server/push-subscription-security.js";
import { DEFAULT_EMAIL_POLICY } from "../../shared/server/email-config.js";
import { createEmailOutboxStore } from "../../shared/server/email-outbox.js";
import { createEmailProcessor } from "../../shared/server/email-processor.js";
import { createControlledEmailProvider } from "../email-notification-test-provider.js";
import { createControlledPushProvider } from "../push-test-provider.js";
import { createPushOutboxStore } from "../../shared/server/push-outbox.js";
import { createPushProcessor } from "../../shared/server/push-processor.js";
import { createWebPushTransport } from "../../shared/server/push-transport.js";
import { DEFAULT_PUSH_POLICY } from "../../shared/server/push-config.js";
import { createEmailRuntime } from "../../realtime/src/email/runtime.js";
import type { Logger } from "../../realtime/src/logger.js";
import { generateVAPIDKeys } from "web-push";
import { messagingFixture, messagingActorFor, seedMessagingMember, linkGuardian, waitForMessagingCondition } from "../messaging-test-helpers.js";

type EmailStore = ReturnType<typeof createEmailOutboxStore>;
type EmailWorker = ReturnType<typeof createEmailProcessor>;
type EmailPolicy = typeof DEFAULT_EMAIL_POLICY;

async function emailFixture(t: TestContext, options: { optIn?: boolean; enabled?: boolean; policy?: EmailPolicy } = {}) {
  const f = await messagingFixture(t), student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const preferences = createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 });
  if (options.optIn !== false) await preferences.update(studentActor, { emailNotificationsEnabled: true, version: "0" });
  const policy = options.policy ?? DEFAULT_EMAIL_POLICY;
  let offset = 0;
  const now = () => Date.now() + offset;
  const repository = createMessagingRepository(f.pool, { emailNotifications: { enabled: options.enabled !== false, policy, now } });
  const created = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional private email conversation", initialMessage: "A fictional private initial enquiry.", clientMessageId: randomUUID() });
  const provider = createControlledEmailProvider(), store = createEmailOutboxStore(f.pool, { controlledClock: true }), workers: EmailWorker[] = [];
  const logs: { event: string; fields: Readonly<Record<string, unknown>> | undefined }[] = [];
  const logger = { info(event: string, fields?: Readonly<Record<string, unknown>>) { logs.push({ event, fields }); }, warn(event: string, fields?: Readonly<Record<string, unknown>>) { logs.push({ event, fields }); } };
  const advance = (amount: number) => { assert(Number.isFinite(amount) && amount >= 0); offset += amount; };
  const at = (value: Date | number) => { const target = typeof value === "number" ? value : value.getTime(); advance(Math.max(0, target - now()) + 2); };
  const due = async () => {
    const value = (await f.pool.query<{ due: Date | null }>(`SELECT COALESCE(
      (SELECT min(CASE WHEN status='leased' THEN "leaseUntil" ELSE "availableAt" END) FROM email_notification_batch WHERE status IN('pending','leased')),
      (SELECT min("dueAt") FROM email_notification_intent WHERE status='pending')) AS due`)).rows[0].due;
    if (value) at(value);
  };
  // Reusing the same address key across restart is part of the production
  // deployment contract, including provider-accepted crash recovery.
  const addressHashKey = randomBytes(32).toString("base64url");
  const stableWorker = (custom: EmailStore = store, customPolicy: EmailPolicy = policy) => {
    const value = createEmailProcessor({ store: custom, provider: provider.provider, policy: customPolicy, from: "TutorSeekers <notifications@example.test>", baseUrl: "http://localhost:3000", addressHashKey, now, random: () => 0, logger });
    workers.push(value); return value;
  };
  t.after(async () => { provider.close(); await Promise.allSettled(workers.map((value) => value.stop())); });
  const send = (body = "A fictional private incoming reply.", clientMessageId = randomUUID(), id = created.conversation.id) => repository.sendMessage(tutorActor, { conversationId: id, body, clientMessageId });
  return { ...f, student, tutor, studentActor, tutorActor, preferences, repository, provider, store, worker: stableWorker, policy, now, advance, at, due, send, logs, id: created.conversation.id };
}

async function counts(f: Awaited<ReturnType<typeof emailFixture>>) {
  return (await f.pool.query<{ status: string; amount: number }>('SELECT status,count(*)::int AS amount FROM email_notification_intent GROUP BY status ORDER BY status')).rows;
}

test("email intent, source UUID idempotency and recipient coordination commit with the message and roll back together", async (t) => {
  const f = await emailFixture(t);
  assert.equal((await f.pool.query("SELECT 1 FROM email_notification_intent")).rowCount, 0);
  const clientMessageId = randomUUID(), sent = await f.send(undefined, clientMessageId); await f.send(undefined, clientMessageId);
  const rows = (await f.pool.query<{ recipientUserId: string; messageId: string; conversationId: string; sequence: string; dueAt: Date; sourceCreatedAt: Date }>('SELECT intent."recipientUserId",intent."messageId",intent."conversationId",intent.sequence::text,intent."dueAt",source."createdAt" AS "sourceCreatedAt" FROM email_notification_intent intent JOIN message source ON source.id=intent."messageId"')).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].recipientUserId, f.student.userId); assert.equal(rows[0].messageId, sent.message.id); assert.equal(rows[0].conversationId, f.id); assert.equal(rows[0].sequence, sent.message.sequence);
  assert(rows[0].dueAt.getTime() - rows[0].sourceCreatedAt.getTime() >= f.policy.delayMs);
  const before = (await f.pool.query<{ messages: number; sequence: string }>('SELECT count(*)::int AS messages,max(sequence)::text AS sequence FROM message WHERE "conversationId"=$1', [f.id])).rows[0];
  await f.pool.query(`CREATE FUNCTION reject_email_intent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled email transaction rollback'; END; $$; CREATE TRIGGER reject_email_intent AFTER INSERT ON email_notification_intent FOR EACH ROW EXECUTE FUNCTION reject_email_intent()`);
  await assert.rejects(f.send("This fictional message must roll back after intent insertion."));
  assert.deepEqual((await f.pool.query('SELECT count(*)::int AS messages,max(sequence)::text AS sequence FROM message WHERE "conversationId"=$1', [f.id])).rows[0], before);
  assert.equal((await f.pool.query("SELECT 1 FROM email_notification_intent")).rowCount, 1);
  assert.equal((await f.pool.query('SELECT 1 FROM email_notification_intent WHERE "recipientUserId"=$1', [f.tutor.userId])).rowCount, 0);
});

test("opt-in and feature enablement never backfill historical unread messages or depend on browser sessions and push consent", async (t) => {
  const f = await emailFixture(t, { optIn: false, enabled: false });
  await f.send("Fictional historical reply before both feature and account enablement.");
  await f.preferences.update(f.studentActor, { emailNotificationsEnabled: true, version: "0" });
  assert.equal((await f.pool.query("SELECT 1 FROM email_notification_intent")).rowCount, 0);
  const enabled = createMessagingRepository(f.pool, { emailNotifications: { enabled: true, policy: f.policy } });
  await enabled.sendMessage(f.tutorActor, { conversationId: f.id, body: "Only this new fictional reply can schedule an email.", clientMessageId: randomUUID() });
  await f.pool.query('DELETE FROM session WHERE "userId"=$1', [f.student.userId]);
  await f.due(); await f.worker().runOnce();
  assert.equal(f.provider.diagnostics().accepted, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM push_subscription")).rowCount, 0);
  assert.deepEqual((await f.pool.query('SELECT "browserNotificationsEnabled","shareOnlinePresence","sendReadReceipts" FROM account_presence_preference WHERE "userId"=$1', [f.student.userId])).rows[0], { browserNotificationsEnabled: false, shareOnlinePresence: false, sendReadReceipts: false });
});

test("a genuine private read from another session cancels email without publishing Read receipts", async (t) => {
  const f = await emailFixture(t), sent = await f.send(), sessionId = randomUUID();
  await f.pool.query('INSERT INTO session(id,"userId",token,"expiresAt","updatedAt") VALUES($1,$2,$3,clock_timestamp()+interval\'1 hour\',clock_timestamp())', [sessionId, f.student.userId, randomUUID()]);
  await f.repository.advanceReadPosition(await messagingActorFor({ userId: f.student.userId, sessionId }), { conversationId: f.id, sequence: sent.message.sequence });
  await f.due(); await f.worker().runOnce();
  assert.equal(f.provider.diagnostics().requests, 0);
  assert.equal((await f.pool.query('SELECT "lastReadSequence"::text AS sequence FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.student.identityId])).rows[0].sequence, sent.message.sequence);
  assert.equal((await f.pool.query("SELECT 1 FROM conversation_receipt")).rowCount, 0);
  assert((await counts(f)).every((row) => !["pending", "processing", "covered"].includes(row.status)));
});

test("production store time ignores a future application clock for both unread delay and provider-idempotency expiry", async (t) => {
  const f = await emailFixture(t); await f.send();
  const productionClock = createEmailOutboxStore(f.pool), future = Date.now() + 30 * 86_400_000;
  assert.equal((await productionClock.claim(future, f.policy)).length, 0, "A future application clock sent a source before its database unread delay.");
  await f.pool.query('UPDATE email_notification_intent SET "dueAt"=clock_timestamp()-interval\'1 second\'');
  await f.pool.query('UPDATE email_notification_recipient SET "nextAvailableAt"=clock_timestamp()-interval\'1 second\'');
  const [claim] = await productionClock.claim(future, f.policy); assert(claim);
  const before = (await f.pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
  const prepared = await productionClock.prepare(claim, { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) }, future, f.policy); assert(prepared);
  const after = (await f.pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
  const batch = (await f.pool.query<{ firstAttemptAt: Date; expiresAt: Date }>('SELECT "firstAttemptAt","expiresAt" FROM email_notification_batch WHERE id=$1', [prepared.id])).rows[0];
  assert(batch.firstAttemptAt.getTime() >= before.getTime() && batch.firstAttemptAt.getTime() <= after.getTime());
  assert.equal(batch.expiresAt.getTime() - batch.firstAttemptAt.getTime(), f.policy.maxAgeMs);
  assert(batch.expiresAt.getTime() < after.getTime() + 86_400_000);
});

test("current account and conversation policy suppresses queued email independently of preserved historical read access", async (t) => {
  const scenarios: readonly [string, (f: Awaited<ReturnType<typeof emailFixture>>) => Promise<unknown>][] = [
    ["email verification withdrawn", (f) => f.pool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [f.student.userId])],
    ["recipient suspended", (f) => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'suspended\' WHERE "userId"=$1', [f.student.userId])],
    ["recipient banned", (f) => f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [f.student.userId])],
    ["sender verification withdrawn", (f) => f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [f.tutor.userId])],
    ["recipient removed", (f) => f.pool.query('UPDATE conversation_participant SET status=\'removed\',"leftAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2', [f.id, f.student.identityId])],
    ["direct block while history remains readable", (f) => f.pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2)', [f.student.identityId, f.tutor.identityId])],
    ["conversation closed", (f) => f.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [f.id])],
  ];
  for (const [name, change] of scenarios) await t.test(name, async (s) => {
    const f = await emailFixture(s); await f.send(); await change(f); await f.due(); await f.worker().runOnce();
    assert.equal(f.provider.diagnostics().requests, 0); assert((await counts(f)).every((row) => row.status !== "covered"));
  });
});

test("deleted accounts and missing source rows cannot produce email while normal immutable history stays protected", async (t) => {
  await t.test("recipient account deletion cascades its pending channel state", async (s) => {
    const f = await emailFixture(s); await f.send(); await f.pool.query('DELETE FROM "user" WHERE id=$1', [f.student.userId]); await f.due(); await f.worker().runOnce();
    assert.equal(f.provider.diagnostics().requests, 0); assert.equal((await f.pool.query('SELECT 1 FROM email_notification_intent WHERE "recipientUserId"=$1', [f.student.userId])).rowCount, 0);
    assert((await f.pool.query('SELECT 1 FROM message WHERE "conversationId"=$1', [f.id])).rowCount! > 0);
  });
  await t.test("a defensive missing-message path cancels intent without adding a deletion product feature", async (s) => {
    const f = await emailFixture(s), sent = await f.send();
    await assert.rejects(f.pool.query('DELETE FROM message WHERE id=$1', [sent.message.id]), { code: "23514" });
    // Only this owned disposable schema bypasses the immutable-history guard.
    // It verifies the outbox's source-FK safety if a future authorised retention
    // operation removes a source; production messaging still forbids deletion.
    await f.pool.query("ALTER TABLE message DISABLE TRIGGER messaging_message_guard");
    await f.pool.query('DELETE FROM message WHERE id=$1', [sent.message.id]);
    await f.pool.query("ALTER TABLE message ENABLE TRIGGER messaging_message_guard");
    await f.due(); await f.worker().runOnce(); assert.equal(f.provider.diagnostics().requests, 0); assert.equal((await f.pool.query("SELECT 1 FROM email_notification_intent")).rowCount, 0);
  });
});

test("only an actual authorised adult guardian is scheduled and revocation suppresses it without forwarding to a child", async (t) => {
  const f = await messagingFixture(t), child = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
  const relationship = await linkGuardian(f.pool, guardian, child), guardianActor = await messagingActorFor(guardian);
  await createEmailPreferenceRepository(f.pool, { configured: true, delayMinutes: 15 }).update(guardianActor, { emailNotificationsEnabled: true, version: "0" });
  const repository = createMessagingRepository(f.pool, { emailNotifications: { enabled: true, policy: DEFAULT_EMAIL_POLICY } });
  await repository.createConversation(await messagingActorFor(child), { tutorUserId: tutor.userId, guardianUserId: guardian.userId, subject: "Fictional supervised email scope", initialMessage: "Fictional private supervised message.", clientMessageId: randomUUID() });
  const scheduled = (await f.pool.query<{ recipientUserId: string }>('SELECT "recipientUserId" FROM email_notification_intent')).rows;
  assert.deepEqual(scheduled, [{ recipientUserId: guardian.userId }]);
  await f.pool.query("UPDATE guardian_student SET status='revoked',\"revokedAt\"=clock_timestamp() WHERE id=$1", [relationship]);
  const provider = createControlledEmailProvider(), worker = createEmailProcessor({ store: createEmailOutboxStore(f.pool, { controlledClock: true }), provider: provider.provider, policy: DEFAULT_EMAIL_POLICY, from: "notifications@example.test", baseUrl: "http://localhost:3000", addressHashKey: randomBytes(32).toString("base64url"), now: () => Date.now() + DEFAULT_EMAIL_POLICY.delayMs + 1_000 });
  t.after(async () => { provider.close(); await worker.stop(); });
  await worker.runOnce(); assert.equal(provider.diagnostics().requests, 0);
});

test("three conversations and rapid replies consolidate at the first eligible deadline and never repeat already covered messages", async (t) => {
  const f = await emailFixture(t); const ids = [f.id];
  for (let index = 0; index < 2; index++) ids.push((await f.repository.createConversation(f.studentActor, { tutorUserId: f.tutor.userId, subject: `Fictional additional email scope ${index}`, initialMessage: "Private initial enquiry.", clientMessageId: randomUUID() })).conversation.id);
  await f.send();
  const firstDue = (await f.pool.query<{ due: Date }>('SELECT min("dueAt") AS due FROM email_notification_intent')).rows[0].due;
  for (const id of ids) for (let index = 0; index < 3; index++) await f.send(`Private extra reply ${index}.`, randomUUID(), id);
  assert.equal((await f.pool.query<{ due: Date }>('SELECT min("dueAt") AS due FROM email_notification_intent')).rows[0].due.getTime(), firstDue.getTime());
  f.at(firstDue); const worker = f.worker(); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  assert.deepEqual(await counts(f), [{ status: "covered", amount: 10 }]);
  f.advance(3 * 86_400_000); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  const request = f.provider.requests()[0];
  for (const secret of ["Fictional private email conversation", "Private extra reply", "Disposable messaging member", f.student.userId, f.tutor.userId, f.id]) assert(!request.html.includes(secret) && !request.text.includes(secret) && !request.subject.includes(secret));
  const logged = JSON.stringify(f.logs); for (const secret of [request.to, request.from, "Fictional private email conversation", "Private extra reply", "Disposable messaging member"]) assert(!logged.includes(secret), "Structured email processing logs retained private notification data.");
  assert.equal((await f.pool.query("SELECT 1 FROM conversation_receipt")).rowCount, 0);
});

test("reading the oldest intent does not make a newly unread message eligible before its own delay", async (t) => {
  const f = await emailFixture(t), first = await f.send();
  await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: first.message.sequence });
  await f.send("This later fictional message still needs its own full unread delay.");
  const rows = (await f.pool.query<{ messageId: string; dueAt: Date }>('SELECT "messageId","dueAt" FROM email_notification_intent ORDER BY sequence')).rows;
  assert.equal(rows.length, 2);
  // Move only the already-read message into the past. The new source retains
  // the real scheduled boundary; no 15-minute browser/Node sleep is required.
  await f.pool.query('UPDATE email_notification_intent SET "dueAt"=clock_timestamp()-interval\'1 second\' WHERE "messageId"=$1', [first.message.id]);
  await f.pool.query('UPDATE email_notification_recipient SET "nextAvailableAt"=clock_timestamp()-interval\'1 second\' WHERE "userId"=$1', [f.student.userId]);
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.provider.diagnostics().requests, 0);
  f.at(rows[1].dueAt); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
});

test("hourly and rolling twenty-four-hour limits defer new source work until the exact next permitted boundary", async (t) => {
  const f = await emailFixture(t), worker = f.worker();
  for (let index = 0; index < 3; index++) {
    await f.send(`Fictional new frequency batch ${index}.`); await f.due();
    if (index) {
      await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, index, "A new source bypassed the recipient's successful-email interval.");
      const deferred = (await f.pool.query<{ availableAt: Date }>("SELECT \"availableAt\" FROM email_notification_batch WHERE status='pending'")).rows[0];
      assert(deferred && deferred.availableAt.getTime() > f.now()); f.at(deferred.availableAt);
    }
    await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, index + 1);
  }
  await f.send("Fictional new fourth batch remains pending under the daily limit."); f.advance(f.policy.minIntervalMs + 2);
  await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 3);
  const pending = (await f.pool.query<{ availableAt: Date }>("SELECT \"availableAt\" FROM email_notification_batch WHERE status='pending' ORDER BY \"createdAt\" DESC LIMIT 1")).rows[0];
  assert(pending && pending.availableAt.getTime() > f.now());
  f.at(pending.availableAt); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 4);
  const recent = (await f.pool.query<{ amount: number }>("SELECT count(*)::int AS amount FROM email_notification_batch WHERE status='sent' AND \"sentAt\">$1::timestamptz-interval'24 hours'", [new Date(f.now())])).rows[0].amount;
  assert.equal(recent, 3);
});

test("an arrival during provider delivery remains unnotified until a later allowed batch with a fresh idempotency key", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const held = f.provider.holdNext(), worker = f.worker(), running = worker.runOnce(); await waitForMessagingCondition(held.entered, "The controlled email request did not reach its delivery hold.");
  const later = await f.send("A new private incoming message committed during delivery."); held.release(); await running;
  assert.equal(f.provider.diagnostics().accepted, 1);
  const newIntent = (await f.pool.query<{ status: string; batchId: string | null }>('SELECT status,"batchId" FROM email_notification_intent WHERE "messageId"=$1', [later.message.id])).rows[0];
  assert.notEqual(newIntent.status, "covered");
  f.advance(f.policy.minIntervalMs + 2); await f.due(); await worker.runOnce();
  assert.equal(f.provider.diagnostics().accepted, 2); assert.notEqual(f.provider.requests()[0].idempotencyKey, f.provider.requests()[1].idempotencyKey);
  assert((await counts(f)).every((row) => row.status === "covered"));
});

test("concurrent worker processes claim one recipient once and a failing recipient cannot block another", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const held = f.provider.holdNext(), first = f.worker(), second = f.worker(), running = first.runOnce(); await waitForMessagingCondition(held.entered, "The first recipient lease did not enter the controlled provider.");
  await second.runOnce(); assert.equal(f.provider.diagnostics().requests, 1);
  held.release(); await running; assert.equal(f.provider.diagnostics().accepted, 1);
  const other = await seedMessagingMember(f.pool), otherActor = await messagingActorFor(other);
  await f.preferences.update(otherActor, { emailNotificationsEnabled: true, version: "0" });
  const id = (await f.repository.createConversation(otherActor, { tutorUserId: f.tutor.userId, subject: "Fictional independent recipient", initialMessage: "A private initial message.", clientMessageId: randomUUID() })).conversation.id;
  await f.send("One recipient's provider failure cannot stop its sibling.", randomUUID(), id); await f.send();
  f.advance(f.policy.minIntervalMs + 2); await f.due(); f.provider.respond({ kind: "failed", category: "permanent" });
  await first.runOnce(); assert.equal(f.provider.diagnostics().accepted, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS amount FROM email_notification_batch WHERE status='failed'")).rows[0].amount, 1);
});

test("an expired recipient lease recovers the same batch and stale completion cannot finish a newer lease", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const first = await f.store.claim(f.now(), f.policy); assert.equal(first.length, 1);
  f.advance(f.policy.leaseMs + 2); const recovered = await f.store.claim(f.now(), f.policy); assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, first[0].id); assert.notEqual(recovered[0].leaseToken, first[0].leaseToken);
  assert.equal(await f.store.finish(first[0], { status: "cancelled", category: "cancelled" }, f.now(), f.policy), false);
  f.advance(f.policy.leaseMs + 2); await f.worker().runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
});

test("the latest uncertain physical attempt conservatively reserves the recipient interval through its request deadline", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const fingerprints = { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) };
  const [claim] = await f.store.claim(f.now(), f.policy); assert(claim);
  const first = await f.store.prepare(claim, fingerprints, f.now(), f.policy); assert(first);
  const original = (await f.pool.query<{ firstAttemptAt: Date; expiresAt: Date; deliveryReservedAt: Date }>('SELECT "firstAttemptAt","expiresAt","deliveryReservedAt" FROM email_notification_batch WHERE id=$1', [first.id])).rows[0];
  await f.store.finish(first, { status: "pending", category: "temporary", retryAt: f.now() + 2 * 3_600_000, definiteRejection: false }, f.now(), f.policy);
  f.advance(2 * 3_600_000 + 2); const [retry] = await f.store.claim(f.now(), f.policy); assert(retry);
  const retryStartedAt = f.now(), second = await f.store.prepare(retry, fingerprints, retryStartedAt, f.policy); assert(second); assert.equal(second.id, first.id);
  const reserved = (await f.pool.query<{ firstAttemptAt: Date; expiresAt: Date; deliveryReservedAt: Date }>('SELECT "firstAttemptAt","expiresAt","deliveryReservedAt" FROM email_notification_batch WHERE id=$1', [second.id])).rows[0];
  assert.equal(reserved.firstAttemptAt.getTime(), original.firstAttemptAt.getTime()); assert.equal(reserved.expiresAt.getTime(), original.expiresAt.getTime());
  assert(reserved.deliveryReservedAt.getTime() >= retryStartedAt + f.policy.requestTimeoutMs);
  await f.store.finish(second, { status: "failed", category: "temporary" }, f.now(), f.policy);
  await f.send("A new source cannot bypass a recent uncertain acceptance."); f.advance(f.policy.delayMs + 2);
  await f.worker().runOnce(); assert.equal(f.provider.diagnostics().requests, 0);
  const deferred = (await f.pool.query<{ availableAt: Date }>("SELECT \"availableAt\" FROM email_notification_batch WHERE status='pending'")).rows[0];
  assert(deferred && deferred.availableAt.getTime() >= reserved.deliveryReservedAt.getTime() + f.policy.minIntervalMs);
});

test("a definite later rejection restores the older uncertain reservation instead of releasing or extending it", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due(); const fingerprints = { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) };
  const [claim] = await f.store.claim(f.now(), f.policy); assert(claim);
  const first = await f.store.prepare(claim, fingerprints, f.now(), f.policy); assert(first);
  const original = (await f.pool.query<{ deliveryReservedAt: Date }>('SELECT "deliveryReservedAt" FROM email_notification_batch WHERE id=$1', [first.id])).rows[0].deliveryReservedAt;
  await f.store.finish(first, { status: "pending", category: "temporary", retryAt: f.now() + 2 * 3_600_000, definiteRejection: false }, f.now(), f.policy);
  f.advance(2 * 3_600_000 + 2); const [retry] = await f.store.claim(f.now(), f.policy); assert(retry);
  const second = await f.store.prepare(retry, fingerprints, f.now(), f.policy); assert(second);
  await f.store.finish(second, { status: "pending", category: "rate_limit", retryAt: f.now() + 60_000, definiteRejection: true }, f.now(), f.policy);
  const after = (await f.pool.query<{ acceptanceUncertain: boolean; deliveryReservedAt: Date }>('SELECT "acceptanceUncertain","deliveryReservedAt" FROM email_notification_batch WHERE id=$1', [second.id])).rows[0];
  assert.equal(after.acceptanceUncertain, true); assert.equal(after.deliveryReservedAt.getTime(), original.getTime());
});

test("a wakeup from another incoming intent cannot terminate an active lease on its final allowed attempt", async (t) => {
  const policy = { ...DEFAULT_EMAIL_POLICY, maxAttempts: 1 }, f = await emailFixture(t, { policy }); await f.send(); await f.due();
  const [claim] = await f.store.claim(f.now(), policy); assert(claim);
  const prepared = await f.store.prepare(claim, { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) }, f.now(), policy); assert(prepared); assert.equal(prepared.attemptCount, 1);
  // Model an older committed source waking this recipient while its current
  // final attempt is still genuinely leased; the source does not own the lease.
  await f.pool.query('UPDATE email_notification_recipient SET "nextAvailableAt"=clock_timestamp()-interval\'1 second\' WHERE "userId"=$1', [f.student.userId]);
  assert.equal((await f.store.claim(f.now() + 1, policy)).length, 0);
  const active = (await f.pool.query<{ status: string; leaseToken: string }>('SELECT status,"leaseToken"::text FROM email_notification_batch WHERE id=$1', [prepared.id])).rows[0];
  assert.equal(active.status, "leased"); assert.equal(active.leaseToken, prepared.leaseToken);
  assert.equal(await f.store.finish(prepared, { status: "sent", providerMessageId: `local_${randomUUID()}` }, f.now(), policy), true);
});

test("a positive receipt from an earlier prepared attempt audits acceptance without stealing a newer lease", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const fingerprints = { addressFingerprint: "a".repeat(64), requestFingerprint: "b".repeat(64) };
  const [oldClaim] = await f.store.claim(f.now(), f.policy); assert(oldClaim);
  const first = await f.store.prepare(oldClaim, fingerprints, f.now(), f.policy); assert(first);
  f.advance(f.policy.leaseMs + 2);
  const [nextClaim] = await f.store.claim(f.now(), f.policy); assert(nextClaim);
  const second = await f.store.prepare(nextClaim, fingerprints, f.now(), f.policy); assert(second); assert.equal(second.id, first.id); assert.equal(second.attemptCount, 2);
  assert.equal(await f.store.finish(first, { status: "cancelled", category: "cancelled", definiteRejection: true }, f.now(), f.policy), false);
  let owned = (await f.pool.query<{ status: string; leaseToken: string; acceptanceUncertain: boolean }>('SELECT status,"leaseToken"::text,"acceptanceUncertain" FROM email_notification_batch WHERE id=$1', [first.id])).rows[0];
  assert.deepEqual(owned, { status: "leased", leaseToken: second.leaseToken, acceptanceUncertain: true });
  const providerMessageId = `local_${randomUUID()}`;
  await f.store.finish(first, { status: "sent", providerMessageId }, f.now(), f.policy);
  owned = (await f.pool.query<{ status: string; leaseToken: string; acceptanceUncertain: boolean }>('SELECT status,"leaseToken"::text,"acceptanceUncertain" FROM email_notification_batch WHERE id=$1', [first.id])).rows[0];
  assert.equal(owned.status, "leased"); assert.equal(owned.leaseToken, second.leaseToken);
  const receipt = (await f.pool.query<{ providerMessageId: string; sentAt: Date }>('SELECT "providerMessageId","sentAt" FROM email_notification_batch WHERE id=$1', [first.id])).rows[0];
  assert.equal(receipt.providerMessageId, providerMessageId); assert(receipt.sentAt instanceof Date);
  assert.equal((await f.pool.query<{ currentBatchId: string }>('SELECT "currentBatchId" FROM email_notification_recipient WHERE "userId"=$1', [f.student.userId])).rows[0].currentBatchId, second.id);
  assert.equal((await f.pool.query<{ status: string }>('SELECT status FROM email_notification_intent WHERE "batchId"=$1', [second.id])).rows[0].status, "processing");
  assert.equal((await f.store.recordWebhook({ eventId: `evt_${randomUUID()}`, providerMessageId, kind: "complained" })).matched, true);
  const authority = await f.store.authorize(second, f.now(), f.policy); assert.equal(authority.kind, "suppressed"); assert(authority.kind === "suppressed" && authority.reason === "suppression");
});

test("acceptance followed by a database failure retries an identical provider key and reconciles an earlier verified bounce", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due(); let outage = true;
  const unreliable: EmailStore = { ...f.store, async finish(...args: Parameters<EmailStore["finish"]>) { if (outage) throw new Error("Controlled post-acceptance database outage."); return f.store.finish(...args); } };
  await f.worker(unreliable).runOnce(); outage = false; assert.equal(f.provider.diagnostics().accepted, 1);
  const event = { eventId: `evt_${randomUUID()}`, providerMessageId: f.provider.deliveries()[0].providerMessageId, kind: "bounced" as const };
  assert.deepEqual(await f.store.recordWebhook(event), { duplicate: false, matched: false });
  assert.equal((await f.store.recordWebhook(event)).duplicate, true);
  f.advance(f.policy.leaseMs + 2); await f.worker().runOnce();
  assert.equal(f.provider.diagnostics().accepted, 1); assert(f.provider.diagnostics().idempotentReplays >= 1);
  assert(f.provider.requests().every((request) => request.idempotencyKey === f.provider.requests()[0].idempotencyKey));
  assert.equal((await f.pool.query("SELECT count(*)::int AS amount FROM email_notification_suppression")).rows[0].amount, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS amount FROM email_notification_batch WHERE status='sent'")).rows[0].amount, 1);
});

test("temporary rate limits retry after the provider boundary but permanent failures remain terminal", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  f.provider.respond({ kind: "retry", category: "rate_limit", retryAfter: "600" });
  const worker = f.worker(); const started = f.now(); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 0);
  const batch = (await f.pool.query<{ availableAt: Date; attemptCount: number }>("SELECT \"availableAt\",\"attemptCount\" FROM email_notification_batch WHERE status='pending'")).rows[0];
  assert(batch.availableAt.getTime() >= started + 600_000); assert.equal(batch.attemptCount, 1);
  await worker.runOnce(); assert.equal(f.provider.diagnostics().requests, 1);
  f.at(batch.availableAt); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  await f.send(); f.advance(f.policy.minIntervalMs + 2); await f.due(); f.provider.respond({ kind: "failed", category: "recipient" });
  await worker.runOnce(); const before = f.provider.diagnostics().requests; f.advance(2 * 86_400_000); await worker.runOnce(); assert.equal(f.provider.diagnostics().requests, before);
});

test("a provider timeout retries and reaches a finite physical-attempt limit without waiting for notification delays", { timeout: 30_000 }, async (t) => {
  const policy = { ...DEFAULT_EMAIL_POLICY, requestTimeoutMs: 500, leaseMs: 2_000, maxAttempts: 2 };
  const f = await emailFixture(t, { policy }); await f.send(); await f.due();
  const held = f.provider.holdNext(), worker = f.worker(), first = worker.runOnce();
  await waitForMessagingCondition(held.entered, "The controlled timeout did not enter its actual provider hold.");
  await first;
  const pending = (await f.pool.query<{ status: string; attemptCount: number; acceptanceUncertain: boolean }>('SELECT status,"attemptCount","acceptanceUncertain" FROM email_notification_batch')).rows[0];
  assert.equal(pending.status, "pending"); assert.equal(pending.attemptCount, 1); assert.equal(pending.acceptanceUncertain, true);
  f.provider.respond({ kind: "retry", category: "temporary" }); await f.due(); await worker.runOnce();
  assert.equal(f.provider.diagnostics().requests, 2);
  assert.equal((await f.pool.query<{ status: string; attemptCount: number }>('SELECT status,"attemptCount" FROM email_notification_batch')).rows[0].status, "failed");
  f.advance(2 * 86_400_000); await worker.runOnce(); assert.equal(f.provider.diagnostics().requests, 2);
});

test("an uncertain request is never replayed beyond its original provider-idempotency lifetime", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due(); f.provider.respond({ kind: "retry", category: "temporary" });
  const worker = f.worker(); await worker.runOnce(); assert.equal(f.provider.diagnostics().requests, 1);
  const batch = (await f.pool.query<{ firstAttemptAt: Date; expiresAt: Date; acceptanceUncertain: boolean }>('SELECT "firstAttemptAt","expiresAt","acceptanceUncertain" FROM email_notification_batch')).rows[0];
  assert.equal(batch.expiresAt.getTime() - batch.firstAttemptAt.getTime(), f.policy.maxAgeMs); assert(f.policy.maxAgeMs < 86_400_000); assert(batch.acceptanceUncertain);
  f.at(batch.expiresAt.getTime() + 1); await worker.runOnce();
  assert.equal(f.provider.diagnostics().requests, 1);
  assert.deepEqual((await f.pool.query<{ status: string; failureCategory: string; acceptanceUncertain: boolean }>('SELECT status,"failureCategory","acceptanceUncertain" FROM email_notification_batch')).rows[0], { status: "failed", failureCategory: "expired", acceptanceUncertain: true });
});

test("a local capture is recorded separately from successful provider delivery and does not consume a sent-email quota", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due(); f.provider.respond({ kind: "captured" }); await f.worker().runOnce();
  assert.deepEqual((await f.pool.query<{ status: string; sentAt: Date | null; providerMessageId: string | null; acceptanceUncertain: boolean }>('SELECT status,"sentAt","providerMessageId","acceptanceUncertain" FROM email_notification_batch')).rows[0], { status: "captured", sentAt: null, providerMessageId: null, acceptanceUncertain: false });
  assert.deepEqual(await counts(f), [{ status: "captured", amount: 1 }]); assert.equal(f.provider.diagnostics().accepted, 0);
  assert.equal((await f.pool.query("SELECT 1 FROM email_notification_batch WHERE status='sent' OR \"acceptanceUncertain\"")).rowCount, 0);
});

test("the actual email runtime starts its isolated pool, captures due work safely and closes its timer and connections", { timeout: 30_000 }, async (t) => {
  const policy = { ...DEFAULT_EMAIL_POLICY, delayMs: 0, minIntervalMs: 0, batchSize: 1 }, f = await emailFixture(t, { policy }); await f.send();
  const applicationName = `rt013_email_runtime_${randomUUID().replaceAll("-", "")}`, connection = new URL(f.connectionString); connection.searchParams.set("application_name", applicationName);
  const observations: { event: string; fields?: Readonly<Record<string, string | number | boolean | undefined>> }[] = [];
  const record: Logger["info"] = (event, fields) => { observations.push({ event, fields }); };
  const runtime = createEmailRuntime({ enabled: true, provider: "log", apiKey: "", from: "TutorSeekers <capture@example.test>", baseUrl: "http://localhost:3000", addressHashKey: randomBytes(32).toString("base64url"), databaseUrl: connection.toString(), policy }, { debug: record, info: record, warn: record, error: record });
  try {
    runtime.start();
    await waitForMessagingCondition(async () => (await f.pool.query("SELECT count(*)::int AS amount FROM email_notification_batch WHERE status='captured'")).rows[0].amount === 1, "The actual runtime's startup sweep did not capture due isolated work.");
    const connections = (await f.pool.query<{ amount: number }>("SELECT count(*)::int AS amount FROM pg_stat_activity WHERE application_name=$1", [applicationName])).rows[0].amount;
    assert(connections >= 1 && connections <= 2); assert.equal(runtime.diagnostics.captured, 1); assert.equal(runtime.diagnostics.accepted, 0);
    assert(observations.some((entry) => entry.event === "email_notification_captured" && entry.fields?.delivered === false));
    assert.equal((await f.pool.query("SELECT 1 FROM email_notification_batch WHERE status='sent' OR \"acceptanceUncertain\"")).rowCount, 0);
    const firstClose = runtime.close(); assert.equal(runtime.close(), firstClose); await firstClose;
    assert(runtime.diagnostics.stopped && !runtime.diagnostics.running && !runtime.diagnostics.scheduled);
    assert.equal((await f.pool.query<{ amount: number }>("SELECT count(*)::int AS amount FROM pg_stat_activity WHERE application_name=$1", [applicationName])).rows[0].amount, 0);
  } finally { await runtime.close(); }
});

test("email opt-out cancels outstanding generations and opt-in cannot revive their sources", async (t) => {
  const f = await emailFixture(t); await f.send();
  const current = await f.preferences.get(f.studentActor); await f.preferences.update(f.studentActor, { emailNotificationsEnabled: false, version: current.version });
  await f.preferences.update(f.studentActor, { emailNotificationsEnabled: true, version: (await f.preferences.get(f.studentActor)).version });
  await f.due(); await f.worker().runOnce(); assert.equal(f.provider.diagnostics().requests, 0);
  assert((await counts(f)).every((row) => row.status === "cancelled"));
  await f.send("A genuinely new message after explicit renewed consent."); await f.due(); await f.worker().runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
});

test("a verified hard bounce suppresses only its recorded address while an authoritative verified email change is independent", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due(); const worker = f.worker(); await worker.runOnce();
  const batch = (await f.pool.query<{ providerMessageId: string }>("SELECT \"providerMessageId\" FROM email_notification_batch WHERE status='sent'")).rows[0];
  assert.equal((await f.store.recordWebhook({ eventId: `evt_${randomUUID()}`, providerMessageId: batch.providerMessageId, kind: "complained" })).matched, true);
  await f.send("This old address must remain suppressed."); f.advance(f.policy.minIntervalMs + 2); await f.due(); await worker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  const newEmail = `${randomUUID()}@example.test`;
  await f.pool.query('UPDATE "user" SET email=$2,"emailVerified"=true WHERE id=$1', [f.student.userId, newEmail]);
  await f.send("Only a new source can notify the newly verified authoritative address."); f.advance(f.policy.minIntervalMs + 2); await f.due(); await worker.runOnce();
  assert.equal(f.provider.diagnostics().accepted, 2); assert(f.provider.requests().at(-1)?.to === newEmail, "The provider did not use the replacement authoritative address.");
  assert.equal((await f.preferences.get(f.studentActor)).emailNotificationsEnabled, true);
});

test("provider setup cannot override a read committed immediately before the physical email request", async (t) => {
  const f = await emailFixture(t), sent = await f.send(); await f.due();
  const held = f.provider.holdNext({ beforeAuthorization: true }), running = f.worker().runOnce(); await waitForMessagingCondition(held.entered, "The provider setup did not reach its final-authority hold.");
  await f.repository.advanceReadPosition(f.studentActor, { conversationId: f.id, sequence: sent.message.sequence });
  held.release(); await running; assert.equal(f.provider.diagnostics().requests, 0); assert.equal(f.provider.diagnostics().accepted, 0);
});

test("an authoritative email change during provider setup fences the old destination and requires a new source", async (t) => {
  const f = await emailFixture(t); await f.send(); await f.due();
  const held = f.provider.holdNext({ beforeAuthorization: true }), worker = f.worker(), running = worker.runOnce();
  await waitForMessagingCondition(held.entered, "The old address did not reach its final-authority setup boundary.");
  const newEmail = `${randomUUID()}@example.test`;
  await f.pool.query('UPDATE "user" SET email=$2,"emailVerified"=true WHERE id=$1', [f.student.userId, newEmail]);
  held.release(); await running; assert.equal(f.provider.diagnostics().requests, 0);
  assert((await counts(f)).every((row) => row.status === "cancelled"));
  const cancelled = (await f.pool.query<{ acceptanceUncertain: boolean; deliveryReservedAt: Date | null }>("SELECT \"acceptanceUncertain\",\"deliveryReservedAt\" FROM email_notification_batch WHERE status='cancelled'")).rows[0];
  assert.equal(cancelled.acceptanceUncertain, false); assert.equal(cancelled.deliveryReservedAt, null);
  await f.send("A new source after authoritative address replacement."); await f.due(); await worker.runOnce();
  assert.equal(f.provider.diagnostics().accepted, 1); assert(f.provider.requests()[0].to === newEmail, "The old target survived authoritative address replacement.");
});

test("a provider acceptance after opt-out records its receipt without reviving cancelled intent or clearing a newer batch", async (t) => {
  const f = await emailFixture(t), oldSource = await f.send(); await f.due();
  const held = f.provider.holdNext(), oldWorker = f.worker(), inflight = oldWorker.runOnce();
  await waitForMessagingCondition(held.entered, "The old physical request did not reach the acceptance hold.");
  const oldBatch = (await f.pool.query<{ id: string }>("SELECT id FROM email_notification_batch WHERE status='leased'")).rows[0]; assert(oldBatch);
  await f.preferences.update(f.studentActor, { emailNotificationsEnabled: false, version: (await f.preferences.get(f.studentActor)).version });
  await f.preferences.update(f.studentActor, { emailNotificationsEnabled: true, version: (await f.preferences.get(f.studentActor)).version });
  const newSource = await f.send("A new source under renewed consent while the older provider request is in flight.");
  await f.due(); const nextWorker = f.worker(); await nextWorker.runOnce();
  const newer = (await f.pool.query<{ id: string; availableAt: Date }>("SELECT id,\"availableAt\" FROM email_notification_batch WHERE status='pending'")).rows[0]; assert(newer && newer.id !== oldBatch.id);
  held.release(); await inflight; assert.equal(f.provider.diagnostics().accepted, 1);
  const receipt = (await f.pool.query<{ providerMessageId: string | null; sentAt: Date | null }>('SELECT "providerMessageId","sentAt" FROM email_notification_batch WHERE id=$1', [oldBatch.id])).rows[0];
  assert(receipt.providerMessageId === f.provider.deliveries()[0].providerMessageId && receipt.sentAt instanceof Date, "A known late provider acceptance lost its opaque correlation receipt.");
  assert.equal((await f.pool.query<{ currentBatchId: string }>('SELECT "currentBatchId" FROM email_notification_recipient WHERE "userId"=$1', [f.student.userId])).rows[0].currentBatchId, newer.id);
  assert.equal((await f.pool.query<{ status: string }>('SELECT status FROM email_notification_intent WHERE "messageId"=$1', [oldSource.message.id])).rows[0].status, "cancelled");
  assert.equal((await f.pool.query<{ status: string }>('SELECT status FROM email_notification_intent WHERE "messageId"=$1', [newSource.message.id])).rows[0].status, "processing");
  f.at(newer.availableAt); await nextWorker.runOnce();
  assert.equal(f.provider.diagnostics().accepted, 1, "A known late acceptance was omitted from the recipient's successful-email interval.");
  const deferred = (await f.pool.query<{ availableAt: Date }>('SELECT "availableAt" FROM email_notification_batch WHERE id=$1', [newer.id])).rows[0];
  assert(deferred.availableAt.getTime() >= receipt.sentAt.getTime() + f.policy.minIntervalMs);
  assert.equal((await f.store.recordWebhook({ eventId: `evt_${randomUUID()}`, providerMessageId: receipt.providerMessageId!, kind: "bounced" })).matched, true);
  f.at(deferred.availableAt); await nextWorker.runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  assert.equal((await f.preferences.get(f.studentActor)).emailNotificationsEnabled, true);
  assert.equal((await f.pool.query("SELECT count(*)::int AS amount FROM email_notification_suppression")).rows[0].amount, 1);
});

test("successful independent browser push never covers or suppresses an unread email source", async (t) => {
  const f = await emailFixture(t), signing = { ...generateVAPIDKeys(), subject: "mailto:fictional@example.test" }, pushProvider = createControlledPushProvider(signing.publicKey, signing.subject), codec = createPushCredentialCodec(randomBytes(32).toString("base64url"));
  t.after(() => pushProvider.close());
  const push = createPushRepository(f.pool, { configured: true, vapidPublicKey: signing.publicKey, codec }), status = await f.preferences.get(f.studentActor);
  const enabled = await push.preference(f.studentActor, { browserNotificationsEnabled: true, version: status.version });
  await push.register(f.studentActor, { deviceId: randomUUID(), expectedGeneration: null, version: enabled.version, subscription: pushProvider.createReceiver() });
  const pushPolicy = { ...DEFAULT_PUSH_POLICY, initialDelayMs: 0, consolidationMs: 0, minimumIntervalMs: 0 };
  const both = createMessagingRepository(f.pool, { emailNotifications: { enabled: true, policy: f.policy }, pushNotifications: { enabled: true, policy: pushPolicy } });
  await both.sendMessage(f.tutorActor, { conversationId: f.id, body: "A fictional message eligible independently for two channels.", clientMessageId: randomUUID() });
  const pushWorker = createPushProcessor({ store: createPushOutboxStore(f.pool), codec, transport: createWebPushTransport(signing, { sender: pushProvider.send }), policy: pushPolicy });
  t.after(() => pushWorker.stop()); await pushWorker.runOnce(); assert.equal(pushProvider.diagnostics().accepted, 1);
  await f.due(); await f.worker().runOnce(); assert.equal(f.provider.diagnostics().accepted, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM conversation_receipt")).rowCount, 0);
});
