import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { AccountPrivacyError, createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers";

test("migration026 upgrades populated025 with independent default-off room consent and preserved private state", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  for (const name of (await readdir(resolve(__dirname, "../../db/migrations"))).filter(name => /^\d{3}_.*\.sql$/.test(name) && name >= "017" && name < "026").sort()) await f.applyMigration(name);
  const student = await seedChatMember(f.pool), tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), fresh = await seedChatMember(f.pool);
  const actor = await chatActorFor(student), privacy = createAccountPrivacyRepository(f.pool);
  await createMessagingRepository(f.pool).createConversation(actor, { tutorUserId: tutor.userId, subject: "Synthetic migration preservation", initialMessage: "Preserve this existing private message." });
  await privacy.updateV2(actor, { shareOnlinePresence: true, sendReadReceipts: true, version: "0" });
  const snapshot = async () => createHash("sha256").update(JSON.stringify(await Promise.all(["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "conversation_receipt"].map(async table => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(record) ORDER BY to_jsonb(record)::text) AS rows FROM "${table}" record`)).rows[0].rows)))).digest("hex");
  const before = await snapshot(), preference = (await f.pool.query('SELECT "userId","shareOnlinePresence","sendReadReceipts","readReceiptGeneration"::text,version::text FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0];
  await f.applyMigration("026_chat_room_presence_privacy.sql");
  assert.equal(await snapshot(), before, "The complete existing account and private-message state must survive migration026 unchanged.");
  assert.deepEqual((await f.pool.query('SELECT "userId","shareOnlinePresence","sendReadReceipts","readReceiptGeneration"::text,version::text FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0], preference);
  assert.deepEqual(await privacy.getV3(actor), { eligible: true, shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: false, version: "1" });
  assert.deepEqual(await privacy.getV3(await chatActorFor(fresh)), { eligible: true, shareOnlinePresence: false, sendReadReceipts: false, shareRoomPresence: false, version: "0" });
  const events: Record<string, unknown>[] = [], barriers = new Set<string>(), listener = new Client({ connectionString: f.connectionString }); await listener.connect(); t.after(() => listener.end());
  listener.on("notification", event => { if (!event.payload) return; const payload = JSON.parse(event.payload); if (typeof payload.barrier === "string") barriers.add(payload.barrier); if (payload.userId === student.userId) events.push(payload); }); await listener.query("LISTEN tutorseekers_realtime");
  const barrier = async () => { const marker = randomUUID(); await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [JSON.stringify({ barrier: marker })]); await waitForChatCondition(() => barriers.has(marker), "Preference notifications did not reach the test listener."); };
  const enabled = await privacy.updateV3(actor, { shareRoomPresence: true, version: "1" }); assert.equal(enabled.version, "2"); assert(enabled.shareOnlinePresence && enabled.sendReadReceipts && enabled.shareRoomPresence);
  await waitForChatCondition(() => events.some(event => event.type === "presence.preference_changed"), "Room consent did not reuse the existing invalidation.");
  assert(!events.some(event => event.type === "receipts.preference_changed"));
  assert.deepEqual(Object.keys(events[0]).sort(), ["eventId", "occurredAt", "type", "userId", "version"]);
  assert.equal((await f.pool.query('SELECT "readReceiptGeneration"::text AS generation FROM account_presence_preference WHERE "userId"=$1', [student.userId])).rows[0].generation, preference.readReceiptGeneration);
  await assert.rejects(privacy.updateV3(actor, { shareRoomPresence: false, version: "1" }), error => error instanceof AccountPrivacyError && error.status === 409);
  const changed = await Promise.allSettled([privacy.updateV3(actor, { shareRoomPresence: false, version: "2" }), privacy.updateV2(actor, { shareOnlinePresence: false, version: "2" })]); assert.equal(changed.filter(result => result.status === "fulfilled").length, 1);
  const current = await privacy.getV3(actor); await privacy.updateV3(actor, { shareRoomPresence: false, version: current.version });
  const privateState = await privacy.getV2(actor); assert.equal("shareRoomPresence" in privateState, false);
  assert.equal(await snapshot(), before, "Room consent changes must preserve complete account and private-message state.");
  await barrier(); const notificationsBefore = events.length;
  const notificationState = async () => (await f.pool.query<{ version: string; read: string; email: string; browser: boolean; emailEnabled: boolean; room: boolean; presence: boolean; receipts: boolean }>(`SELECT version::text,"readReceiptGeneration"::text AS read,"emailNotificationGeneration"::text AS email,
    "browserNotificationsEnabled" AS browser,"emailNotificationsEnabled" AS "emailEnabled","shareRoomPresence" AS room,"shareOnlinePresence" AS presence,"sendReadReceipts" AS receipts FROM account_presence_preference WHERE "userId"=$1`, [student.userId])).rows[0];
  const originalNotifications = await notificationState(); let expectedVersion = BigInt(originalNotifications.version);
  for (const field of ["browserNotificationsEnabled", "emailNotificationsEnabled"] as const) {
    for (const enabled of [true, false]) {
      const previous = await notificationState();
      await f.pool.query(`UPDATE account_presence_preference SET "${field}"=$2 WHERE "userId"=$1`, [student.userId, enabled]);
      const updated = await notificationState(); expectedVersion++;
      assert.equal(updated.version, String(expectedVersion), "Every legacy notification consent transition must advance the shared optimistic version.");
      assert.equal(updated.read, originalNotifications.read, "Browser and email consent must not advance read receipt consent.");
      assert.equal(updated.email, String(BigInt(previous.email) + (field === "emailNotificationsEnabled" ? BigInt(1) : BigInt(0))));
      assert.equal(updated.room, originalNotifications.room); assert.equal(updated.presence, originalNotifications.presence); assert.equal(updated.receipts, originalNotifications.receipts);
      await f.pool.query(`UPDATE account_presence_preference SET "${field}"=$2 WHERE "userId"=$1`, [student.userId, enabled]);
      assert.deepEqual(await notificationState(), updated, "No-op notification updates must preserve versions and both consent generations.");
    }
  }
  await barrier(); assert.equal(events.length, notificationsBefore, "Browser and email settings must not emit private/room presence or read receipt preference notifications.");
  const minor = await seedChatMember(f.pool, { ageCategory: "under_18" }); await assert.rejects(privacy.updateV3(await chatActorFor(minor), { shareRoomPresence: true, version: "0" }), error => error instanceof AccountPrivacyError && error.status === 403);
});

test("migration026 initializes every baseline consent version and keeps receipt/email generations independent", async t => {
  const f = await chatFixture(t);
  for (const field of ["shareOnlinePresence", "sendReadReceipts", "browserNotificationsEnabled", "emailNotificationsEnabled", "shareRoomPresence"] as const) {
    const member = await seedChatMember(f.pool);
    const state = (await f.pool.query<{ version: string; read: string; email: string }>(`INSERT INTO account_presence_preference ("userId","${field}") VALUES ($1,true)
      RETURNING version::text,"readReceiptGeneration"::text AS read,"emailNotificationGeneration"::text AS email`, [member.userId])).rows[0];
    assert.deepEqual(state, { version: "1", read: field === "sendReadReceipts" ? "1" : "0", email: field === "emailNotificationsEnabled" ? "1" : "0" }, `Initial ${field} consent must preserve baseline version/generation semantics.`);
    await f.pool.query('UPDATE account_presence_preference SET version=0,"readReceiptGeneration"=0,"emailNotificationGeneration"=0 WHERE "userId"=$1', [member.userId]);
    assert.deepEqual((await f.pool.query('SELECT version::text,"readReceiptGeneration"::text AS read,"emailNotificationGeneration"::text AS email FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0], state, "A metadata-only update cannot reset any preference marker.");
  }
});

test("clean room-consent installation preserves restrictive column grants and does not authorize preference writes", async t => {
  const f = await chatFixture(t), member = await seedChatMember(f.pool), privacy = createAccountPrivacyRepository(f.pool), actor = await chatActorFor(member);
  assert.equal((await privacy.getV3(actor)).shareRoomPresence, false);
  await privacy.updateV3(actor, { shareRoomPresence: true, version: "0" });
  const role = `room_privacy_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^room_privacy_[a-f0-9]{32}$/);
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`); await f.pool.query(`GRANT SELECT ("userId","shareRoomPresence",version) ON account_presence_preference TO "${role}"`);
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN"); await client.query(`SET LOCAL ROLE "${role}"`);
      assert.equal((await client.query('SELECT "shareRoomPresence" FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0].shareRoomPresence, true);
      await assert.rejects(client.query('UPDATE account_presence_preference SET "shareRoomPresence"=false WHERE "userId"=$1', [member.userId]), { code: "42501" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
});
