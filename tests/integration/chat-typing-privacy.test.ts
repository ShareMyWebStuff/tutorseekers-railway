import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { AccountPrivacyError, createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers";

test("migration027 preserves populated026 consent and private state without silently enabling typing", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t, { through016: true });
  for (const name of (await readdir(resolve(__dirname, "../../db/migrations"))).filter(name => /^\d{3}_.*\.sql$/.test(name) && name >= "017" && name < "027").sort()) await f.applyMigration(name);
  const student = await seedChatMember(f.pool), tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), absent = await seedChatMember(f.pool);
  const actor = await chatActorFor(student), privacy = createAccountPrivacyRepository(f.pool);
  await createMessagingRepository(f.pool).createConversation(actor, { tutorUserId: tutor.userId, subject: "Synthetic typing migration preservation", initialMessage: "Keep this private message unchanged." });
  await privacy.updateV3(actor, { shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: true, version: "0" });
  await f.pool.query('UPDATE account_presence_preference SET "browserNotificationsEnabled"=true,"emailNotificationsEnabled"=true WHERE "userId"=$1', [student.userId]);
  const preference = (await f.pool.query('SELECT to_jsonb(p) AS value FROM account_presence_preference p WHERE "userId"=$1', [student.userId])).rows[0].value;
  const snapshot = async () => createHash("sha256").update(JSON.stringify(await Promise.all(["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "conversation_receipt"].map(async table => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(record) ORDER BY to_jsonb(record)::text) AS rows FROM "${table}" record`)).rows[0].rows)))).digest("hex");
  const before = await snapshot();
  await f.applyMigration("027_chat_room_typing_privacy.sql");
  assert.equal(await snapshot(), before);
  assert.deepEqual((await f.pool.query("SELECT to_jsonb(p)-'shareRoomTyping' AS value FROM account_presence_preference p WHERE \"userId\"=$1", [student.userId])).rows[0].value, preference, "Existing visibility, notification, receipt and optimistic markers must remain unchanged.");
  const upgraded = await privacy.getV4(actor); assert.equal(upgraded.shareRoomTyping, false); assert(upgraded.shareRoomPresence && upgraded.shareOnlinePresence && upgraded.sendReadReceipts);
  assert.deepEqual(await privacy.getV4(await chatActorFor(absent)), { eligible: true, shareOnlinePresence: false, sendReadReceipts: false, shareRoomPresence: false, shareRoomTyping: false, version: "0" });
  const fresh = await seedChatMember(f.pool); assert.equal((await privacy.getV4(await chatActorFor(fresh))).shareRoomTyping, false);
  assert.equal("shareRoomTyping" in await privacy.getV3(actor), false); assert.equal("shareRoomTyping" in await privacy.getV2(actor), false); assert.equal("shareRoomTyping" in await privacy.get(actor), false);
});

test("typing consent uses independent optimistic updates and only durable minimal privacy invalidation", async t => {
  const f = await chatFixture(t), member = await seedChatMember(f.pool), actor = await chatActorFor(member), privacy = createAccountPrivacyRepository(f.pool);
  await privacy.updateV4(actor, { shareOnlinePresence: true, sendReadReceipts: true, shareRoomPresence: true, version: "0" });
  await f.pool.query('UPDATE account_presence_preference SET "browserNotificationsEnabled"=true,"emailNotificationsEnabled"=true WHERE "userId"=$1', [member.userId]);
  const stored = async () => (await f.pool.query('SELECT to_jsonb(p) AS value FROM account_presence_preference p WHERE "userId"=$1', [member.userId])).rows[0].value;
  const before = await stored(), events: Record<string, unknown>[] = [], barriers = new Set<string>();
  const listener = new Client({ connectionString: f.connectionString }); await listener.connect(); t.after(() => listener.end());
  listener.on("notification", event => { if (!event.payload) return; const payload = JSON.parse(event.payload); if (typeof payload.barrier === "string") barriers.add(payload.barrier); if (payload.userId === member.userId) events.push(payload); });
  await listener.query("LISTEN tutorseekers_realtime");
  const barrier = async () => { const marker = randomUUID(); await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [JSON.stringify({ barrier: marker })]); await waitForChatCondition(() => barriers.has(marker), "Typing privacy invalidation did not reach the test listener."); };
  const current = await privacy.getV4(actor), enabled = await privacy.updateV4(actor, { shareRoomTyping: true, version: current.version });
  assert(enabled.shareRoomTyping && enabled.shareRoomPresence); assert.equal(enabled.version, String(BigInt(current.version) + BigInt(1)));
  assert.deepEqual(await stored(), { ...before, shareRoomTyping: true, version: Number(enabled.version) });
  await barrier(); assert.equal(events.length, 1); assert.equal(events[0].type, "presence.preference_changed");
  assert.deepEqual(Object.keys(events[0]).sort(), ["eventId", "occurredAt", "type", "userId", "version"], "No typing activity, room scope, draft, name or count belongs in a privacy invalidation.");
  const same = await privacy.updateV4(actor, { shareRoomTyping: true, version: enabled.version }); assert.deepEqual(same, enabled);
  await barrier(); assert.equal(events.length, 1, "A no-op consent save must not emit another invalidation.");
  await assert.rejects(privacy.updateV4(actor, { shareRoomTyping: false, version: current.version }), error => error instanceof AccountPrivacyError && error.status === 409);
  const off = await privacy.updateV4(actor, { shareRoomTyping: false, version: enabled.version }); assert(!off.shareRoomTyping); assert(off.shareRoomPresence && off.shareOnlinePresence && off.sendReadReceipts);
  const both = await privacy.updateV4(actor, { shareRoomTyping: true, version: off.version });
  const hidden = await privacy.updateV3(actor, { shareRoomPresence: false, version: both.version }); assert(!hidden.shareRoomPresence); assert((await privacy.getV4(actor)).shareRoomTyping, "Presence and typing are independent stored consents; publication requires both.");
  const latest = await privacy.getV4(actor);
  const racers = await Promise.allSettled([privacy.updateV4(actor, { shareRoomTyping: false, version: latest.version }), privacy.updateV2(actor, { shareOnlinePresence: false, version: latest.version })]);
  assert.equal(racers.filter(r => r.status === "fulfilled").length, 1); assert.equal(racers.filter(r => r.status === "rejected" && r.reason instanceof AccountPrivacyError && r.reason.status === 409).length, 1);
  const final = await stored(); assert.equal(final.readReceiptGeneration, before.readReceiptGeneration); assert.equal(final.emailNotificationGeneration, before.emailNotificationGeneration); assert.equal(final.browserNotificationsEnabled, before.browserNotificationsEnabled); assert.equal(final.emailNotificationsEnabled, before.emailNotificationsEnabled);
});

test("migration027 retains all preference guards and independent receipt/email generations", async t => {
  const f = await chatFixture(t);
  for (const field of ["shareOnlinePresence", "sendReadReceipts", "browserNotificationsEnabled", "emailNotificationsEnabled", "shareRoomPresence", "shareRoomTyping"] as const) {
    const member = await seedChatMember(f.pool);
    const state = (await f.pool.query<{ version: string; read: string; email: string }>(`INSERT INTO account_presence_preference ("userId","${field}") VALUES ($1,true)
      RETURNING version::text,"readReceiptGeneration"::text AS read,"emailNotificationGeneration"::text AS email`, [member.userId])).rows[0];
    assert.deepEqual(state, { version: "1", read: field === "sendReadReceipts" ? "1" : "0", email: field === "emailNotificationsEnabled" ? "1" : "0" });
    await f.pool.query('UPDATE account_presence_preference SET version=0,"readReceiptGeneration"=0,"emailNotificationGeneration"=0 WHERE "userId"=$1', [member.userId]);
    assert.deepEqual((await f.pool.query('SELECT version::text,"readReceiptGeneration"::text AS read,"emailNotificationGeneration"::text AS email FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0], state);
    const other = await seedChatMember(f.pool);
    await assert.rejects(f.pool.query('UPDATE account_presence_preference SET "userId"=$2 WHERE "userId"=$1', [member.userId, other.userId]), { code: "23514" });
    await assert.rejects(f.pool.query('DELETE FROM account_presence_preference WHERE "userId"=$1', [member.userId]), { code: "23514" });
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [member.userId]);
    assert.equal((await f.pool.query('SELECT 1 FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rowCount, 0);
  }
});

test("new typing consent preserves least-privilege read grants without authorizing writes", async t => {
  const f = await chatFixture(t), member = await seedChatMember(f.pool), privacy = createAccountPrivacyRepository(f.pool), actor = await chatActorFor(member);
  assert.equal((await privacy.getV4(actor)).shareRoomTyping, false);
  await privacy.updateV4(actor, { shareRoomTyping: true, version: "0" });
  const role = `typing_privacy_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^typing_privacy_[a-f0-9]{32}$/);
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`); await f.pool.query(`GRANT SELECT ("userId","shareRoomPresence","shareRoomTyping",version) ON account_presence_preference TO "${role}"`);
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN"); await client.query(`SET LOCAL ROLE "${role}"`);
      assert.equal((await client.query('SELECT "shareRoomTyping" FROM account_presence_preference WHERE "userId"=$1', [member.userId])).rows[0].shareRoomTyping, true);
      await assert.rejects(client.query('UPDATE account_presence_preference SET "shareRoomTyping"=false WHERE "userId"=$1', [member.userId]), { code: "42501" });
    } finally { await client.query("ROLLBACK"); client.release(); }
  } finally { await f.pool.query(`DROP OWNED BY "${role}"`); await f.pool.query(`DROP ROLE "${role}"`); }
});

test("ineligible or expired accounts cannot enable typing consent and privileges do not bypass eligibility", async t => {
  const f = await chatFixture(t), privacy = createAccountPrivacyRepository(f.pool);
  for (const options of [{ ageCategory: "under_18" as const }, { role: "tutor" as const, tutorVerificationStatus: "pending" as const }, { role: "admin" as const }]) {
    const member = await seedChatMember(f.pool, options), actor = await chatActorFor(member);
    assert.deepEqual(await privacy.getV4(actor), { eligible: false, shareOnlinePresence: false, sendReadReceipts: false, shareRoomPresence: false, shareRoomTyping: false, version: "0" });
    await assert.rejects(privacy.updateV4(actor, { shareRoomTyping: true, version: "0" }), error => error instanceof AccountPrivacyError && error.status === 403);
  }
  const member = await seedChatMember(f.pool), actor = await chatActorFor(member);
  await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [member.sessionId]);
  await assert.rejects(privacy.getV4(actor), error => error instanceof AccountPrivacyError && error.status === 401);
  await assert.rejects(privacy.updateV4(actor, { shareRoomTyping: true, version: "0" }), error => error instanceof AccountPrivacyError && error.status === 401);
});
