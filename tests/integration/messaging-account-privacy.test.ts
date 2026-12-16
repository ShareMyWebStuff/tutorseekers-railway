import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Client, Pool } from "pg";
import { betterAuth } from "better-auth";
import { createAuthOptions } from "../../src/lib/auth-options.js";
import { createMessagingActorResolver } from "../../src/lib/messaging/actor.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createAccountPrivacyApi } from "../../src/lib/account-privacy/api.js";
import { AccountPrivacyError, createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { isAccountPrivacy, type AccountPrivacy } from "../../shared/account-privacy.js";
import { conversationAccessSql } from "../../shared/server/messaging-access-sql.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging.js";
import { seedLocalMessagingFixture, type LocalMessagingAccountKey } from "../../scripts/lib/local-messaging-fixture.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000", logger = { debug() {}, info() {}, warn() {}, error() {} };
const migrationDirectory = resolve(__dirname, "../../db/migrations");

test("real account privacy API and batched presence lookup preserve explicit consent, trusted age and current permissions", { timeout: 120_000 }, async (t) => {
  const f = await messagingFixture(undefined, { maxConnections: 12 });
  const listener = new Client({ connectionString: f.connectionString });
  t.after(() => cleanupBrowserFixture([{ name: "privacy SQL listener", run: () => listener.end() }, { name: "privacy fixture", run: () => f.close() }]));
  const password = randomBytes(24).toString("base64url"), seeded = await seedLocalMessagingFixture({ pool: f.pool, password });
  const auth = betterAuth(createAuthOptions({ database: f.pool, baseURL: origin, secret: randomBytes(32).toString("hex") }));
  const resolver = createMessagingActorResolver((headers) => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
  const repository = createAccountPrivacyRepository(f.pool), store = createMessagingNotificationStore(f.pool);
  const api = createAccountPrivacyApi({ async getService(headers) { return { actor: await resolver(headers), repository }; }, trustedOrigins: () => [origin] });
  const cookies = new Map<LocalMessagingAccountKey, string>();
  const sessions = new Map<LocalMessagingAccountKey, string>();
  const signIn = async (key: LocalMessagingAccountKey) => {
    const response = await auth.api.signInEmail({ headers: new Headers({ origin }), body: { email: seeded.members[key].email, password }, asResponse: true });
    assert.equal(response.status, 200); const cookie = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; "); cookies.set(key, cookie);
    const current = await auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true } }); assert(current); sessions.set(key, current.session.id); return cookie;
  };
  for (const key of ["student", "tutor", "minor", "guardian", "unverified", "restricted", "unrelated"] as const) await signIn(key);
  const actor = (key: LocalMessagingAccountKey) => resolver(new Headers({ cookie: cookies.get(key)! }));
  const request = (key: LocalMessagingAccountKey | null, method = "GET", body?: unknown, extra: Record<string, string> = {}) => new Request(`${origin}/api/account/privacy`, { method, headers: { ...(key ? { cookie: cookies.get(key)! } : {}), ...(method === "PATCH" ? { origin, "content-type": "application/json" } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const response = async (value: Response, status = 200) => {
    assert.equal(value.status, status); assert.equal(value.headers.get("cache-control"), "no-store"); const result: unknown = await value.json();
    if (status === 200) assert(isAccountPrivacy(result));
    assert(!JSON.stringify(result).match(/"(?:userId|email|ageCategory|role|messagingStatus|token|sessionId)"\s*:/)); return result as AccountPrivacy;
  };
  const update = async (key: LocalMessagingAccountKey, shareOnlinePresence: boolean) => {
    const current = await repository.get(await actor(key));
    return repository.update(await actor(key), { shareOnlinePresence, version: current.version });
  };
  const presenceEvents: Record<string, unknown>[] = [], barriers = new Set<string>();
  await listener.connect();
  listener.on("notification", (notification) => {
    const event: unknown = JSON.parse(notification.payload!);
    if (event && typeof event === "object" && "barrier" in event && typeof event.barrier === "string") barriers.add(event.barrier);
    else if (event && typeof event === "object" && "type" in event && event.type === "presence.preference_changed") presenceEvents.push(event as Record<string, unknown>);
  });
  await listener.query("LISTEN tutorseekers_realtime");
  const barrier = async () => { const marker = randomUUID(); await f.pool.query("SELECT pg_notify('tutorseekers_realtime',$1)", [JSON.stringify({ barrier: marker })]); await waitForMessagingCondition(() => barriers.has(marker), "The privacy transaction notification barrier did not arrive."); };

  await t.test("existing and newly created accounts default to effective false/version zero without backfilled preference rows", async () => {
    for (const key of ["student", "tutor", "guardian"] as const) assert.deepEqual(await response(await api.get(request(key))), { eligible: true, shareOnlinePresence: false, version: "0" });
    assert.deepEqual(await response(await api.get(request("minor"))), { eligible: false, shareOnlinePresence: false, version: "0" });
    const fresh = await seedMessagingMember(f.pool); assert.deepEqual(await repository.get(await messagingActorFor(fresh)), { eligible: true, shareOnlinePresence: false, version: "0" });
    assert.equal((await f.pool.query("SELECT 1 FROM account_presence_preference")).rowCount, 0);
  });

  await t.test("eligible adult students, verified tutors and guardians enable and disable through real Better Auth cookies", async () => {
    for (const key of ["student", "tutor", "guardian"] as const) {
      const enabled = await response(await api.patch(request(key, "PATCH", { shareOnlinePresence: true, version: "0" }))); assert.deepEqual(enabled, { eligible: true, shareOnlinePresence: true, version: "1" });
      const disabled = await response(await api.patch(request(key, "PATCH", { shareOnlinePresence: false, version: "1" }))); assert.deepEqual(disabled, { eligible: true, shareOnlinePresence: false, version: "2" });
    }
  });

  await t.test("initially hidden peers remain internal invalidation dependencies without becoming authorised public participants", async () => {
    const viewer = await seedMessagingMember(f.pool), peer = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const conversation = (await createMessagingRepository(f.pool).createConversation(await messagingActorFor(viewer), {
      tutorUserId: peer.userId, subject: "Private dependency fixture", initialMessage: "Fictional relationship", clientMessageId: randomUUID(),
    })).conversation.id;
    const before = await store.presenceState([conversation, conversation], viewer.userId, viewer.sessionId); assert(before);
    assert.deepEqual(before.participants, []); assert.deepEqual(before.relationshipUserIds, [peer.userId]);
    await repository.update(await messagingActorFor(peer), { shareOnlinePresence: true, version: "0" });
    const enabled = await store.presenceState([conversation], viewer.userId, viewer.sessionId); assert(enabled);
    assert.deepEqual(enabled.relationshipUserIds, [peer.userId]); assert.equal(enabled.participants[0]?.userId, peer.userId);
    await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [peer.userId]);
    const hidden = await store.presenceState([conversation], viewer.userId, viewer.sessionId); assert(hidden);
    assert.deepEqual(hidden.participants, []); assert.deepEqual(hidden.relationshipUserIds, [peer.userId]);
    const unrelated = seeded.members.unrelated;
    const denied = await store.presenceState([conversation, randomUUID()], unrelated.userId, sessions.get("unrelated")!); assert(denied);
    assert.deepEqual(denied.participants, []); assert.deepEqual(denied.relationshipUserIds, []);
    assert.deepEqual((await store.presenceState([], viewer.userId, viewer.sessionId))!.relationshipUserIds, []);
  });

  await t.test("under-18, unknown age, unverified tutors, restricted profiles, administrators and suspended accounts cannot opt in", async () => {
    for (const key of ["minor", "unverified", "restricted"] as const) {
      assert.equal((await response(await api.get(request(key)))).eligible, false);
      await response(await api.patch(request(key, "PATCH", { shareOnlinePresence: true, version: "0" })), 403);
    }
    const studentId = seeded.members.student.userId;
    for (const [mutate, restore] of [
      [() => f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [studentId]), () => f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [studentId])],
      [() => f.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [studentId]), () => f.pool.query('UPDATE "user" SET role=\'student\' WHERE id=$1', [studentId])],
      [() => f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [studentId]), () => f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [studentId])],
    ]) await withBrowserCleanup(async () => { await mutate(); const current = await response(await api.get(request("student"))); assert(!current.eligible && !current.shareOnlinePresence); await response(await api.patch(request("student", "PATCH", { shareOnlinePresence: true, version: current.version })), 403); }, [{ name: "restore private presence eligibility", run: restore }]);
    const absent = await seedMessagingMember(f.pool, { noProfile: true }); await assert.rejects(repository.update(await messagingActorFor(absent), { shareOnlinePresence: true, version: "0" }), (error: unknown) => error instanceof AccountPrivacyError && error.status === 403);
    await response(await api.patch(request("minor", "PATCH", { shareOnlinePresence: false, version: "0" })));
  });

  await t.test("preferences cannot select another actor or trust client age, role, eligibility or stale session hints", async () => {
    await response(await api.get(request(null)), 401);
    const tutor = await update("tutor", true);
    await response(await api.patch(request("student", "PATCH", { shareOnlinePresence: true, version: "2", userId: seeded.members.tutor.userId })), 400);
    await response(await api.patch(request("minor", "PATCH", { shareOnlinePresence: true, version: "0", ageCategory: "adult", eligible: true })), 400);
    await response(await api.get(request("student", "GET", undefined, { [messagingExpectedUserHeader]: seeded.members.tutor.userId, [messagingExpectedSessionHeader]: "stale-session" })), 401);
    await update("student", false); assert.deepEqual(await repository.get(await actor("tutor")), tutor);
  });

  await t.test("saved preference and version persist across independently authenticated sessions", async () => {
    const before = await repository.get(await actor("tutor")); await signIn("tutor"); assert.deepEqual(await response(await api.get(request("tutor"))), before);
  });

  await t.test("concurrent opt-ins serialize and obsolete opt-in cannot overwrite a later confirmed opt-out", async () => {
    const current = await repository.get(await actor("student")), owner = await actor("student");
    const writes = await Promise.allSettled([repository.update(owner, { shareOnlinePresence: true, version: current.version }), repository.update(owner, { shareOnlinePresence: true, version: current.version })]);
    assert.equal(writes.filter((value) => value.status === "fulfilled").length, 1);
    assert(writes.some((value) => value.status === "rejected" && value.reason instanceof AccountPrivacyError && value.reason.status === 409));
    const enabled = await repository.get(owner), disabled = await repository.update(owner, { shareOnlinePresence: false, version: enabled.version });
    await response(await api.patch(request("student", "PATCH", { shareOnlinePresence: true, version: enabled.version })), 409);
    assert.deepEqual(await repository.get(owner), disabled);
  });

  await t.test("preference metadata alone changes and committed notifications contain only the supported invalidation envelope", async () => {
    const snapshot = async () => JSON.stringify(await Promise.all(["message", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change"].map(async (table) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS rows FROM "${table}" row`)).rows[0].rows)));
    await barrier(); const before = await snapshot(), notifications = presenceEvents.length;
    await update("student", true); await barrier(); assert.equal(await snapshot(), before); assert.equal(presenceEvents.length, notifications + 1);
    const event = presenceEvents.at(-1)!; assert.deepEqual(Object.keys(event).sort(), ["eventId", "occurredAt", "type", "userId", "version"]); assert.equal(event.userId, seeded.members.student.userId); assert.equal(event.version, 1);
    const current = await repository.get(await actor("student")); await repository.update(await actor("student"), { shareOnlinePresence: true, version: current.version }); await barrier(); assert.equal(presenceEvents.length, notifications + 1);
  });

  await t.test("rollback restores preference/version and publishes no successful privacy invalidation", async () => {
    await barrier(); const before = await repository.get(await actor("student")), notifications = presenceEvents.length, client = await f.pool.connect();
    try { await client.query("BEGIN"); await client.query('UPDATE account_presence_preference SET "shareOnlinePresence"=false WHERE "userId"=$1', [seeded.members.student.userId]); await client.query("ROLLBACK"); }
    finally { await client.query("ROLLBACK"); client.release(); }
    await barrier(); assert.deepEqual(await repository.get(await actor("student")), before); assert.equal(presenceEvents.length, notifications);
  });

  await t.test("a formerly opted-in adult immediately becomes unpublishable after trusted age loss and can still opt out", async () => {
    const owner = await actor("student"), before = await repository.get(owner); assert(before.shareOnlinePresence);
    await withBrowserCleanup(async () => {
      await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'under_18\' WHERE "userId"=$1', [seeded.members.student.userId]);
      assert.deepEqual(await repository.get(owner), { eligible: false, shareOnlinePresence: false, version: before.version });
      const current = await store.presenceState([], seeded.members.student.userId, sessions.get("student")!); assert(current && !current.eligible && !current.shareOnlinePresence);
      await response(await api.patch(request("student", "PATCH", { shareOnlinePresence: true, version: before.version })), 403);
      const disabled = await response(await api.patch(request("student", "PATCH", { shareOnlinePresence: false, version: before.version }))); assert(!disabled.eligible && !disabled.shareOnlinePresence && BigInt(disabled.version) > BigInt(before.version));
    }, [{ name: "restore trusted adult age", run: () => f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [seeded.members.student.userId]) }]);
  });

  await t.test("ownership, version and live-account deletion guards prevent preference marker reset while account cascade remains valid", async () => {
    const id = seeded.members.student.userId, before = await repository.get(await actor("student"));
    await assert.rejects(f.pool.query('UPDATE account_presence_preference SET "userId"=$2 WHERE "userId"=$1', [id, seeded.members.unrelated.userId]), { code: "23514" });
    await assert.rejects(f.pool.query('DELETE FROM account_presence_preference WHERE "userId"=$1', [id]), { code: "23514" });
    await f.pool.query('UPDATE account_presence_preference SET version=0 WHERE "userId"=$1', [id]); assert.deepEqual(await repository.get(await actor("student")), before);
    const temporary = await seedMessagingMember(f.pool); await repository.update(await messagingActorFor(temporary), { shareOnlinePresence: true, version: "0" });
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [temporary.userId]); assert.equal((await f.pool.query('SELECT 1 FROM account_presence_preference WHERE "userId"=$1', [temporary.userId])).rowCount, 0);
  });

  await t.test("atomic rate rows bound per-account privacy actions without consuming messaging browse allowances", async () => {
    const owner = await actor("unrelated");
    const results = await Promise.all(Array.from({ length: 8 }, () => repository.rateLimit(owner, "privacy-write", 3)));
    assert.equal(results.filter((value) => value.allowed).length, 3); assert(results.every((value) => value.retryAfter >= 1 && value.retryAfter <= 60));
    assert.equal((await f.pool.query('SELECT 1 FROM messaging_api_rate_limit WHERE "userId"=$1 AND action=\'browse\'', [seeded.members.unrelated.userId])).rowCount, 0);
    const limitedApi = createAccountPrivacyApi({ async getService(headers) { return { actor: await resolver(headers), repository }; }, trustedOrigins: () => [origin], limits: { "privacy-write": 3 } });
    const limited = await limitedApi.patch(request("unrelated", "PATCH", { shareOnlinePresence: false, version: "0" })); assert.equal(limited.status, 429); assert(Number(limited.headers.get("retry-after")) > 0);
  });

  await t.test("batched presence returns only opted-in eligible adults and permits a supervised under-18 viewer without publishing them", async () => {
    await update("tutor", true); await update("guardian", true);
    const minor = seeded.members.minor;
    // A privileged malformed preference never substitutes for trusted age.
    await f.pool.query('INSERT INTO account_presence_preference ("userId","shareOnlinePresence") VALUES ($1,true)', [minor.userId]);
    const minorOwn = await store.presenceState([], minor.userId, sessions.get("minor")!); assert(minorOwn && !minorOwn.eligible && !minorOwn.shareOnlinePresence && minorOwn.participants.length === 0);
    const supervised = await store.presenceState([seeded.conversations.supervised], minor.userId, sessions.get("minor")!);
    assert.deepEqual(supervised!.participants.map((value) => value.userId).sort(), [seeded.members.tutor.userId, seeded.members.guardian.userId].sort());
    const tutor = seeded.members.tutor, viewed = await store.presenceState([seeded.conversations.supervised], tutor.userId, sessions.get("tutor")!);
    assert(viewed!.participants.every((value) => value.userId !== minor.userId && value.userId !== tutor.userId));
    const canonical = await f.pool.query<{ id: string }>(`SELECT c.id FROM conversation c WHERE c.id=$2 AND ${conversationAccessSql("$1", "c", "send")}`, [minor.userId, seeded.conversations.supervised]); assert.equal(canonical.rowCount, 1);
  });

  await t.test("current direct blocks apply across shared conversations and guardian/profile/conversation restrictions hide targets", async () => {
    const student = seeded.members.student, tutor = seeded.members.tutor, owner = await actor("student"), messaging = createMessagingRepository(f.pool);
    const direct = (await messaging.createConversation(owner, { tutorUserId: tutor.userId, subject: "Presence policy fixture", initialMessage: "Fictional authorized history" })).conversation.id;
    assert((await store.presenceState([direct], student.userId, sessions.get("student")!))!.participants.some((value) => value.userId === tutor.userId));
    for (const [mutate, restore] of [
      [async () => { await messaging.blockUser(owner, tutor.userId); assert.equal((await store.presenceState([seeded.conversations.history], student.userId, sessions.get("student")!))!.participants.length, 0); }, () => messaging.unblockUser(owner, tutor.userId)],
      [() => f.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [direct]), () => f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [direct])],
      [() => f.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [direct]), () => f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [direct])],
      [() => f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'unknown\' WHERE "userId"=$1', [tutor.userId]), () => f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [tutor.userId])],
    ]) await withBrowserCleanup(async () => { await mutate(); assert.equal((await store.presenceState([direct], student.userId, sessions.get("student")!))!.participants.length, 0); }, [{ name: "restore presence relationship", run: restore }]);
    const relation = (await f.pool.query<{ id: string }>('SELECT id FROM guardian_student WHERE "studentIdentityId"=(SELECT id FROM messaging_identity WHERE "userId"=$1) AND status=\'verified\'', [seeded.members.minor.userId])).rows[0].id;
    await withBrowserCleanup(async () => { await f.pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relation]); assert.equal((await store.presenceState([seeded.conversations.supervised], tutor.userId, sessions.get("tutor")!))!.participants.length, 0); }, [{ name: "restore fixture guardian relation", run: () => f.pool.query('INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId",status,"verifiedAt") SELECT "guardianIdentityId","studentIdentityId",\'verified\',clock_timestamp() FROM guardian_student WHERE id=$1', [relation]) }]);
  });

  await t.test("bounded lookup rejects arbitrary actor/session ownership and malformed subscriptions before any SQL", async () => {
    let queries = 0;
    const measured = createMessagingNotificationStore({ async query<Row extends import("pg").QueryResultRow>(sql: string, values?: unknown[]) { queries++; return f.pool.query<Row>(sql, values); } });
    const student = seeded.members.student;
    assert.equal(await measured.presenceState(Array.from({ length: 51 }, () => randomUUID()), student.userId, sessions.get("student")!), null);
    assert.equal(await measured.presenceState(["invalid"], student.userId, sessions.get("student")!), null); assert.equal(queries, 0);
    const result = await measured.presenceState(Array.from({ length: 50 }, () => seeded.conversations.history), student.userId, sessions.get("student")!); assert(result); assert.equal(queries, 1);
    assert.equal(await store.presenceState([], student.userId, sessions.get("tutor")!), null);
    const outsider = seeded.members.unrelated; assert.deepEqual((await store.presenceState([seeded.conversations.history, randomUUID()], outsider.userId, sessions.get("unrelated")!))!.participants, []);
  });

  await t.test("presence uses narrow existing policy columns plus preference SELECT while denying private data and preference writes", async () => {
    const role = `presence_reader_${randomUUID().replaceAll("-", "")}`; assert.match(role, /^presence_reader_[a-f0-9]{32}$/);
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    let restricted: Pool | undefined;
    await withBrowserCleanup(async () => {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
      for (const [table, columns] of [
        ['"user"', 'id,role,banned,"banExpires"'], ['session', 'id,"userId","expiresAt"'], ['conversation', 'id,status,"conversationType","createdByIdentityId"'],
        ['conversation_participant', '"conversationId","identityId","participantType",status,"leftAt"'], ['messaging_identity', 'id,"userId"'],
        ['messaging_profile', '"userId","ageCategory","tutorVerificationStatus","messagingStatus"'], ['guardian_student', '"guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt"'],
        ['user_block', '"blockerIdentityId","blockedIdentityId"'], ['account_presence_preference', '"userId","shareOnlinePresence",version'],
      ]) await f.pool.query(`GRANT SELECT (${columns}) ON ${table} TO "${role}"`);
      const connection = new URL(f.connectionString); connection.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
      restricted = new Pool({ connectionString: connection.toString(), max: 1, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
      const pool = restricted, reader = createMessagingNotificationStore(pool), student = seeded.members.student;
      assert.equal((await pool.query<{ role: string }>("SELECT current_user AS role")).rows[0].role, role);
      const direct = await reader.presenceState([seeded.conversations.history], student.userId, sessions.get("student")!); assert(direct?.participants.some((value) => value.userId === seeded.members.tutor.userId));
      const supervised = await reader.presenceState([seeded.conversations.supervised], seeded.members.minor.userId, sessions.get("minor")!); assert.equal(supervised?.participants.length, 2);
      for (const sql of ["SELECT body FROM message LIMIT 1", "SELECT subject FROM conversation LIMIT 1", 'SELECT email FROM "user" LIMIT 1', 'UPDATE account_presence_preference SET "shareOnlinePresence"=true WHERE false', "DELETE FROM account_presence_preference WHERE false", 'INSERT INTO account_presence_preference ("userId") VALUES (\'forbidden\')']) await assert.rejects(pool.query(sql), { code: "42501" });
    }, [{ name: "presence reader pool", run: () => restricted?.end() }, { name: "presence reader grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) }, { name: "presence reader role", run: () => f.pool.query(`DROP ROLE "${role}"`) }]);
  });
});

test("migration013 upgrades populated012 additively and current readiness verifies its schema and enabled guards", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t, { applyMessaging: false });
  for (const name of (await readdir(migrationDirectory)).filter((value) => /^\d{3}_[a-z_]+\.sql$/.test(value) && value >= "006" && value < "013").sort()) await f.pool.query(await readFile(resolve(migrationDirectory, name), "utf8"));
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  await createMessagingRepository(f.pool).createConversation(await messagingActorFor(student), { tutorUserId: tutor.userId, subject: "Populated upgrade fixture", initialMessage: "Preserve existing business and recovery state" });
  const snapshot = async () => JSON.stringify(await Promise.all(["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "guardian_student", "user_block", "messaging_sync_state", "messaging_sync_change"].map(async (table) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS rows FROM "${table}" row`)).rows[0].rows)));
  const before = await snapshot(), authStore = createAuthenticationStore(loadRealtimeConfig({ DATABASE_URL: f.connectionString }), logger); t.after(() => authStore.close());
  assert.equal(await authStore.readiness(), false);
  await f.pool.query(await readFile(resolve(migrationDirectory, "013_account_presence_privacy.sql"), "utf8")); assert.equal(await snapshot(), before); assert.equal(await authStore.readiness(), false, "Current readiness also requires migration014.");
  const preference = createAccountPrivacyRepository(f.pool); assert.deepEqual(await preference.get(await messagingActorFor(student)), { eligible: true, shareOnlinePresence: false, version: "0" });
  const columns = (await f.pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='account_presence_preference' ORDER BY ordinal_position", [f.schema])).rows.map((row) => row.column_name);
  assert.deepEqual(columns, ["userId", "shareOnlinePresence", "version"]);
  await f.pool.query(await readFile(resolve(migrationDirectory, "014_messaging_receipts.sql"), "utf8")); assert.equal(await authStore.readiness(), true);
  for (const trigger of ["account_presence_preference_guard", "account_presence_preference_changed"]) {
    await f.pool.query(`ALTER TABLE account_presence_preference DISABLE TRIGGER ${trigger}`); assert.equal(await authStore.readiness(), false);
    await f.pool.query(`ALTER TABLE account_presence_preference ENABLE TRIGGER ${trigger}`); assert.equal(await authStore.readiness(), true);
  }
});
