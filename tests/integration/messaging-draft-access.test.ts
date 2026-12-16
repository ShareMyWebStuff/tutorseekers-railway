import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Pool } from "pg";
import type { MessagingDraftAccessResponse } from "../../shared/messaging.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createMessagingApi } from "../../src/lib/messaging/api.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const request = (value: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/messaging/draft-access`, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(value) });

test("generation ownership keys cannot be rewritten to bypass revocation tracking", async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool), target = await seedMessagingMember(pool, { noProfile: true }), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  await assert.rejects(pool.query('UPDATE messaging_profile SET "userId"=$1 WHERE "userId"=$2', [target.userId, student.userId]), { code: "23514" });
  assert.equal((await pool.query('SELECT "userId" FROM messaging_profile WHERE "userId"=$1', [student.userId])).rowCount, 1);
  const repository = createMessagingRepository(pool), actor = await messagingActorFor(student);
  await repository.blockUser(actor, tutor.userId);
  await assert.rejects(pool.query('UPDATE user_block SET "blockedIdentityId"=$1 WHERE "blockerIdentityId"=$2 AND "blockedIdentityId"=$3', [target.identityId, student.identityId, tutor.identityId]), { code: "23514" });
  await assert.rejects(pool.query('UPDATE user_block SET "blockerIdentityId"=$1 WHERE "blockerIdentityId"=$2 AND "blockedIdentityId"=$3', [target.identityId, student.identityId, tutor.identityId]), { code: "23514" });
  await pool.query('UPDATE messaging_profile SET "userId"="userId" WHERE "userId"=$1', [student.userId]);
  await pool.query('UPDATE user_block SET "blockerIdentityId"="blockerIdentityId","blockedIdentityId"="blockedIdentityId" WHERE "blockerIdentityId"=$1', [student.identityId]);
  await repository.unblockUser(actor, tutor.userId);
  assert.equal((await pool.query('SELECT 1 FROM user_block WHERE "blockerIdentityId"=$1', [student.identityId])).rowCount, 0);
});

test("bounded draft checks and durable read generations preserve authoritative safeguarding", { timeout: 120_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), otherTutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(pool);
  const actor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), outsiderActor = await messagingActorFor(outsider);
  const repository = createMessagingRepository(pool), views = createMessagingViews(pool);
  const a = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Fictional retained draft A", initialMessage: "A fictional persisted enquiry" })).conversation.id;
  const b = (await repository.createConversation(actor, { tutorUserId: otherTutor.userId, subject: "Fictional retained draft B", initialMessage: "An unrelated authorized enquiry" })).conversation.id;
  const foreign = (await repository.createConversation(outsiderActor, { tutorUserId: tutor.userId, subject: "Private unrelated fixture", initialMessage: "Never included in a permission response" })).conversation.id;
  const api = createMessagingApi({ getService: async () => ({ actor, repository, views }), trustedOrigins: () => [origin] });
  const check = async (...conversationIds: string[]) => {
    const response = await api.draftAccess(request({ conversationIds }));
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const value: MessagingDraftAccessResponse = await response.json();
    assert.deepEqual(Object.keys(value), ["items"]);
    for (const item of value.items) { assert.deepEqual(Object.keys(item).sort(), ["canRead", "conversationId", "readAccessGeneration"]); assert.equal(typeof item.canRead, "boolean"); }
    return value.items;
  };
  const generation = async (id: string) => { const item = (await views.draftAccess(actor, [id])).items[0]; assert(item.canRead && item.readAccessGeneration !== null); return item.readAccessGeneration; };
  const restricted = (id: string) => ({ conversationId: id, canRead: false, readAccessGeneration: null });

  await t.test("detail and summary supply an authoritative baseline while batch responses disclose no private records", async () => {
    const detail = await views.getConversation(actor, a), summary = await views.getConversationSummary(actor, a, "");
    assert.match(detail.readAccessGeneration, /^(0|[1-9][0-9]*)$/); assert.equal(summary.conversation.readAccessGeneration, detail.readAccessGeneration);
    const missing = randomUUID(), items = await check(a.toUpperCase(), a, b, foreign, missing);
    assert.deepEqual(items, [{ conversationId: a, canRead: true, readAccessGeneration: detail.readAccessGeneration }, { conversationId: b, canRead: true, readAccessGeneration: await generation(b) }, restricted(foreign), restricted(missing)]);
    assert.doesNotMatch(JSON.stringify(items), /subject|body|participant|identityId|email|Fictional|Private/);
  });

  await t.test("rapid committed revoke and restore retains the intervening loss and affects only its conversation", async () => {
    const beforeA = await generation(a), beforeB = await generation(b);
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query("UPDATE conversation SET status='restricted' WHERE id=$1", [a]); await client.query("UPDATE conversation SET status='active' WHERE id=$1", [a]); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    assert(BigInt(await generation(a)) > BigInt(beforeA)); assert.equal(await generation(b), beforeB);
    // No browser/listener was connected: the same persisted marker detects an
    // entirely missed notification period rather than relying on NOTIFY replay.
    const later = createMessagingViews(pool); assert.equal((await later.getConversation(actor, a)).readAccessGeneration, await generation(a));
  });

  await t.test("a denied batch reveals the same shape as unrelated and nonexistent identifiers", async () => {
    const missing = randomUUID();
    await pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [a]);
    assert.deepEqual(await check(a, foreign, missing), [restricted(a), restricted(foreign), restricted(missing)]);
    await assert.rejects(views.getConversation(actor, a));
    await pool.query("UPDATE conversation SET status='active' WHERE id=$1", [a]);
  });

  await t.test("reply-only direct blocks, closure, archives, read updates and messages leave generations unchanged", async () => {
    const before = await generation(a);
    await repository.blockUser(tutorActor, student.userId);
    assert.equal((await views.getConversation(actor, a)).canReply, false); assert.equal(await generation(a), before);
    await repository.unblockUser(tutorActor, student.userId); assert.equal(await generation(a), before);
    for (const status of ["closed", "active"]) { await pool.query("UPDATE conversation SET status=$1 WHERE id=$2", [status, a]); assert.equal(await generation(a), before); }
    await repository.archiveConversation(actor, { conversationId: a, archived: true }); assert.equal(await generation(a), before);
    await repository.archiveConversation(actor, { conversationId: a, archived: false });
    await repository.advanceReadPosition(actor, { conversationId: a, sequence: "1" });
    await repository.sendMessage(actor, { conversationId: a, body: "A genuine authorized reply" }); assert.equal(await generation(a), before);
    await pool.query('UPDATE messaging_profile SET "ageCategory"="ageCategory" WHERE "userId"=$1', [student.userId]);
    await pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Harmless fictional public name", student.userId]);
    await pool.query('UPDATE "user" SET role=\'parent_guardian\' WHERE id=$1', [student.userId]); assert.equal(await generation(a), before);
    await pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [student.userId]); assert.equal(await generation(a), before);
  });

  await t.test("profile and account restrictions advance only affected current read permissions", async () => {
    const beforeA = await generation(a), beforeB = await generation(b);
    await pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'suspended\' WHERE "userId"=$1', [tutor.userId]);
    assert.deepEqual((await views.draftAccess(actor, [a, b])).items, [restricted(a), { conversationId: b, canRead: true, readAccessGeneration: beforeB }]);
    await pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [tutor.userId]);
    assert(BigInt(await generation(a)) > BigInt(beforeA)); assert.equal(await generation(b), beforeB);
    const beforeBan = await generation(b);
    await pool.query('UPDATE "user" SET banned=true WHERE id=$1', [otherTutor.userId]);
    assert.equal((await views.draftAccess(actor, [b])).items[0].canRead, false);
    await pool.query('UPDATE "user" SET banned=false WHERE id=$1', [otherTutor.userId]); assert(BigInt(await generation(b)) > BigInt(beforeBan));
  });

  await t.test("removed participants are denied and their durable memberships remain retained", async () => {
    const extra = (await repository.createConversation(actor, { tutorUserId: otherTutor.userId, subject: "Removed participant fixture", initialMessage: "Immutable historical fixture" })).conversation.id;
    const before = await generation(extra);
    await pool.query('UPDATE conversation_participant SET status=\'removed\',"leftAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2', [extra, student.identityId]);
    assert.deepEqual(await check(extra), [restricted(extra)]);
    const stored = await pool.query<{ value: string }>('SELECT "readAccessGeneration"::text AS value FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [extra, student.identityId]);
    assert.equal(stored.rowCount, 1); assert(BigInt(stored.rows[0].value) > BigInt(before));
    await assert.rejects(pool.query('DELETE FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [extra, student.identityId]), { code: "23514" });
  });

  await t.test("guardian revocation and supervised blocks remain durable after authorization returns", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const relationship = await linkGuardian(pool, guardian, child), childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian);
    const id = (await repository.createConversation(childActor, { tutorUserId: otherTutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Supervised draft fixture", initialMessage: "Fictional supervised enquiry" })).conversation.id;
    const before = (await views.getConversation(childActor, id)).readAccessGeneration;
    await pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relationship]);
    for (const member of [childActor, guardianActor]) assert.deepEqual((await views.draftAccess(member, [id])).items, [restricted(id)]);
    await linkGuardian(pool, guardian, child);
    for (const member of [childActor, guardianActor]) assert(BigInt((await views.getConversation(member, id)).readAccessGeneration) > BigInt(before));
    const allowed = (await views.getConversation(childActor, id)).readAccessGeneration;
    await repository.blockUser(childActor, otherTutor.userId);
    assert.deepEqual((await views.draftAccess(guardianActor, [id])).items, [restricted(id)]);
    await repository.unblockUser(childActor, otherTutor.userId);
    assert(BigInt((await views.getConversation(childActor, id)).readAccessGeneration) > BigInt(allowed));
    const restored = (await views.getConversation(childActor, id)).readAccessGeneration;
    await pool.query('UPDATE guardian_student SET status=status WHERE "guardianIdentityId"=$1 AND "studentIdentityId"=$2 AND status=\'verified\'', [guardian.identityId, child.identityId]);
    assert.equal((await views.getConversation(childActor, id)).readAccessGeneration, restored, "A still-valid relationship no-op cannot discard an authorized draft.");
  });

  await t.test("account deletion advances surviving counterpart markers without deleting historical rows", async () => {
    const disposableTutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const id = (await repository.createConversation(actor, { tutorUserId: disposableTutor.userId, subject: "Deleted counterpart fixture", initialMessage: "Preserved fictional history" })).conversation.id;
    const before = await generation(id);
    await pool.query('DELETE FROM "user" WHERE id=$1', [disposableTutor.userId]);
    assert.deepEqual(await check(id), [restricted(id)]);
    const stored = await pool.query<{ value: string }>('SELECT "readAccessGeneration"::text AS value FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [id, student.identityId]);
    assert(BigInt(stored.rows[0].value) > BigInt(before));
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [id])).rows[0].count, 1);
  });

  await t.test("rolled-back restrictions cannot change a valid generation", async () => {
    const before = await generation(a), client = await pool.connect();
    try { await client.query("BEGIN"); await client.query("UPDATE conversation SET status='restricted' WHERE id=$1", [a]); await client.query("UPDATE conversation SET status='active' WHERE id=$1", [a]); await client.query("ROLLBACK"); }
    finally { client.release(); }
    assert.equal(await generation(a), before);
  });

  await t.test("generation tokens retain bigint precision beyond JavaScript's safe integer range", async () => {
    await pool.query('UPDATE conversation_participant SET "readAccessGeneration"=9007199254740993 WHERE "conversationId"=$1', [a]);
    assert.equal(await generation(a), "9007199254740993");
    await pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [a]);
    await pool.query("UPDATE conversation SET status='active' WHERE id=$1", [a]);
    assert.equal(await generation(a), "9007199254740994");
    assert.equal((await views.getConversation(actor, a)).readAccessGeneration, "9007199254740994");
  });

  await t.test("the batch endpoint enforces authentication, origin, exact bodies, owner hints, limits and an isolated rate action", async () => {
    const anonymous = createMessagingApi({ getService: async () => { throw new MessagingError("AUTHENTICATION_REQUIRED"); }, trustedOrigins: () => [origin] });
    assert.equal((await anonymous.draftAccess(request({ conversationIds: [a] }))).status, 401);
    for (const value of [null, [], {}, { conversationIds: "invalid" }, { conversationIds: ["invalid"] }, { conversationIds: [a], userId: outsider.userId }, { conversationIds: Array.from({ length: 21 }, () => a) }]) assert.equal((await api.draftAccess(request(value))).status, 400);
    assert.equal((await api.draftAccess(request({ conversationIds: [a] }, { origin: "https://untrusted.example" }))).status, 403);
    assert.equal((await api.draftAccess(request({ conversationIds: [a] }, { "content-type": "text/plain" }))).status, 415);
    assert.equal((await api.draftAccess(request({ conversationIds: [a] }, { [messagingExpectedUserHeader]: outsider.userId, [messagingExpectedSessionHeader]: outsider.sessionId }))).status, 401);
    const ids: string[] = Array.from({ length: 20 }, randomUUID); ids[0] = a;
    assert.equal((await check(...ids)).length, 20);
    const limited = createMessagingApi({ getService: async () => ({ actor, repository, views }), trustedOrigins: () => [origin], limits: { "draft-access": 1 } });
    const response = await limited.draftAccess(request({ conversationIds: [a] })); assert.equal(response.status, 429); assert(Number(response.headers.get("retry-after")) > 0);
    assert.equal((await api.conversation(new Request(`${origin}/api/messaging/conversations/${a}`), a)).status, 200);
  });

  await t.test("twenty identifiers use one parameterized content-free permission projection", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const measured: Pick<Pool, "connect"> = { async connect() { const client = await pool.connect(); return new Proxy(client, { get(target, key) {
      if (key === "query") return new Proxy(target.query, { apply(query, _receiver, argumentsList) { const [sql, values] = argumentsList; if (typeof sql === "string" && sql.includes("WITH requested AS") && Array.isArray(values)) statements.push({ sql, values }); return Reflect.apply(query, target, argumentsList); } });
      return key === "release" ? target.release.bind(target) : Reflect.get(target, key);
    } }); } };
    const ids = [a, b, ...Array.from({ length: 18 }, randomUUID)];
    assert.equal((await createMessagingViews(measured).draftAccess(actor, ids)).items.length, 20); assert.equal(statements.length, 1);
    assert.deepEqual(statements[0].values, [student.userId, ids]);
    assert.doesNotMatch(statements[0].sql, /\bmessage\b|\.subject|\.body|\.name|\.email/);
  });
});

test("migration011 upgrades populated010 data and fails readiness when generation tracking is incomplete", async (t) => {
  const fixture = await messagingFixture(t, { applyMessaging: false }), { pool } = fixture;
  for (const name of ["006_messaging_foundations.sql", "007_messaging_api_limits.sql", "008_unread_refresh_rate_limit.sql", "009_messaging_unread_access_notifications.sql", "010_messaging_reply_permission_notifications.sql"]) await pool.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), guardian = await seedMessagingMember(pool, { role: "parent_guardian" }), child = await seedMessagingMember(pool, { ageCategory: "under_18" });
  await linkGuardian(pool, guardian, child);
  const repository = createMessagingRepository(pool), actor = await messagingActorFor(student);
  const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Preserved migration fixture", initialMessage: "Historical content remains unchanged" })).conversation.id;
  await repository.archiveConversation(actor, { conversationId: id, archived: true }); await repository.advanceReadPosition(actor, { conversationId: id, sequence: "1" }); await repository.blockUser(actor, tutor.userId);
  const snapshot = async () => (await pool.query(`SELECT json_build_object('conversation',(SELECT json_agg(c) FROM conversation c),'messages',(SELECT json_agg(m) FROM message m),'participants',(SELECT json_agg(p ORDER BY p."identityId") FROM (SELECT "conversationId","identityId","participantType",status,"joinedAt","lastReadSequence","lastReadAt","archivedAt","leftAt" FROM conversation_participant) p),'blocks',(SELECT json_agg(b) FROM user_block b),'guardians',(SELECT json_agg(g) FROM guardian_student g)) AS value`)).rows[0].value;
  const before = await snapshot(), store = createAuthenticationStore(loadRealtimeConfig({ DATABASE_URL: fixture.connectionString }), logger); t.after(() => store.close());
  assert.equal(await store.readiness(), false);
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/011_messaging_read_access_generations.sql"), "utf8"));
  assert.deepEqual(await snapshot(), before); assert.equal(await store.readiness(), false, "Current readiness also requires migration012.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/012_messaging_durable_recovery.sql"), "utf8"));
  assert.deepEqual(await snapshot(), before); assert.equal(await store.readiness(), false, "Current readiness also requires migration013.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/013_account_presence_privacy.sql"), "utf8"));
  assert.deepEqual(await snapshot(), before); assert.equal(await store.readiness(), false, "Current readiness also requires migration014.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/014_messaging_receipts.sql"), "utf8"));
  assert.equal(await store.readiness(), true);
  assert.equal((await createMessagingViews(pool).getConversation(actor, id)).readAccessGeneration, "0");
  for (const [table, trigger] of [["messaging_profile", "messaging_profile_access_owner_guard"], ["user_block", "messaging_block_access_owner_guard"], ["messaging_profile", "messaging_profile_read_generation"], ["messaging_identity", "messaging_identity_read_generation"], ["conversation_participant", "messaging_participant_read_generation"], ["guardian_student", "messaging_guardian_read_generation"], ["user_block", "messaging_block_read_generation"], ["conversation", "messaging_conversation_read_generation"], ['"user"', "messaging_user_read_generation"]]) {
    await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`); assert.equal(await store.readiness(), false);
    await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`); assert.equal(await store.readiness(), true);
  }
});
