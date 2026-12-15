import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createMessagingRecovery, type MessagingRecoveryDiagnostic } from "../../src/lib/messaging/recovery.js";
import { withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

const migration = "012_messaging_durable_recovery.sql";
const migrationDirectory = resolve(__dirname, "../../db/migrations");
const secret = "Fictional isolated durable recovery test secret";
const head = async (pool: Pool, userId: string) => (await pool.query<{ version: string; retainedThrough: string }>(
  'SELECT version::text,"retainedThrough"::text FROM messaging_sync_state WHERE "userId"=$1', [userId])).rows[0] ?? { version: "0", retainedThrough: "0" };
const append = (pool: Pick<Pool, "query">, schema: string, ids: string[], conversationId: string | null = null) => pool.query("SELECT messaging_append_sync_change($1,$2::text[],$3::uuid)", [schema, ids, conversationId]);
const cleanup = async (pool: Pick<Pool, "query">, schema: string, size = 500) => (await pool.query<{ removed: number }>("SELECT messaging_cleanup_sync_changes($1,$2) AS removed", [schema, size])).rows[0].removed;
const entries = async (pool: Pool, userId: string, after: string) => (await pool.query<{ version: string; kind: string; conversationId: string | null }>(
  'SELECT journal.version::text,kind,"conversationId" FROM messaging_sync_change journal WHERE "userId"=$1 AND journal.version>$2 ORDER BY journal.version', [userId, after])).rows;
function assertDiagnostics(events: readonly MessagingRecoveryDiagnostic[], expected: readonly MessagingRecoveryDiagnostic["reason"][]) {
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ["event", "reason"]);
    assert.equal(event.event, "messaging_sync_full_reconciliation");
    assert(["initial", "invalid_cursor", "expired_cursor", "journal_gap", "policy_deadline"].includes(event.reason));
  }
  for (const reason of expected) assert(events.some((event) => event.reason === reason), "The expected sanitized fallback reason was not observed.");
}

test("durable recovery captures business writes and supported SQL permission changes atomically", { timeout: 120_000 }, async (t) => {
  const f = await messagingFixture(t);
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(f.pool);
  const actor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const repository = createMessagingRepository(f.pool), views = createMessagingViews(f.pool), recovery = createMessagingRecovery(f.pool, { secret });
  const create = async (name: string) => (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: name, initialMessage: "Fictional durable history", clientMessageId: randomUUID() })).conversation.id;
  const id = await create("Durable journal fixture");
  const both = [student, tutor];
  const before = async () => new Map(await Promise.all([student, tutor, outsider].map(async (member) => [member.userId, (await head(f.pool, member.userId)).version] as const)));
  const assertAffected = async (previous: Map<string, string>, generic: boolean) => {
    for (const member of both) {
      const changes = await entries(f.pool, member.userId, previous.get(member.userId)!);
      assert(changes.length > 0, "Every affected participant needs durable recovery information.");
      assert(changes.every((entry) => generic ? entry.kind === "workspace" && entry.conversationId === null : entry.kind === "conversation" && entry.conversationId === id));
    }
    assert.equal((await head(f.pool, outsider.userId)).version, previous.get(outsider.userId));
  };

  await t.test("new conversations and genuine messages include recipients and sender, without private content", async () => {
    const previous = await before();
    await repository.sendMessage(tutorActor, { conversationId: id, body: "Fictional private journal sentinel", clientMessageId: randomUUID() });
    await assertAffected(previous, false);
    const columns = (await f.pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='messaging_sync_change' ORDER BY ordinal_position", [f.schema])).rows.map((row) => row.column_name);
    assert.deepEqual(columns, ["userId", "version", "kind", "conversationId", "createdAt"]);
    const earlier = await before();
    await create("A new recoverable conversation");
    for (const member of both) assert((await entries(f.pool, member.userId, earlier.get(member.userId)!)).length > 0);
    assert.equal((await head(f.pool, outsider.userId)).version, earlier.get(outsider.userId));
  });

  await t.test("message rollback restores allocator, history and all journal positions", async () => {
    const previous = await before();
    const count = (await f.pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM message WHERE "conversationId"=$1', [id])).rows[0].count;
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN");
      const allocated = (await client.query<{ sequence: string }>('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=$1 RETURNING ("nextMessageSequence"-1)::text AS sequence', [id])).rows[0].sequence;
      await client.query('INSERT INTO message ("conversationId","senderIdentityId",sequence,body) VALUES ($1,$2,$3,\'Rolled back fictional content\')', [id, tutor.identityId, allocated]);
      assert(BigInt((await client.query<{ version: string }>('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [student.userId])).rows[0].version) > BigInt(previous.get(student.userId)!));
      await client.query("ROLLBACK");
    } finally { await client.query("ROLLBACK"); client.release(); }
    for (const member of [student, tutor, outsider]) assert.equal((await head(f.pool, member.userId)).version, previous.get(member.userId));
    assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM message WHERE "conversationId"=$1', [id])).rows[0].count, count);
  });

  await t.test("read and archive changes are personal; idempotency and no-ops add nothing", async () => {
    let previous = await before();
    await repository.archiveConversation(actor, { conversationId: id, archived: true });
    assert.equal((await entries(f.pool, student.userId, previous.get(student.userId)!)).length, 1);
    assert.equal((await head(f.pool, tutor.userId)).version, previous.get(tutor.userId));
    previous = await before();
    await repository.archiveConversation(actor, { conversationId: id, archived: true });
    await repository.advanceReadPosition(actor, { conversationId: id, sequence: "0" });
    await f.pool.query('UPDATE messaging_profile SET "messagingStatus"="messagingStatus" WHERE "userId"=$1', [student.userId]);
    await f.pool.query("UPDATE conversation SET status=status WHERE id=$1", [id]);
    await f.pool.query('UPDATE "user" SET name=\'Harmless fictional rename\' WHERE id=$1', [student.userId]);
    for (const member of both) assert.equal((await head(f.pool, member.userId)).version, previous.get(member.userId));
    const key = randomUUID();
    await repository.sendMessage(tutorActor, { conversationId: id, body: "Restores archived inbox atomically", clientMessageId: key });
    assert.equal((await views.getConversation(actor, id)).archived, false);
    previous = await before();
    await repository.sendMessage(tutorActor, { conversationId: id, body: "Restores archived inbox atomically", clientMessageId: key });
    for (const member of both) assert.equal((await head(f.pool, member.userId)).version, previous.get(member.userId));
    await repository.advanceReadPosition(actor, { conversationId: id, sequence: "1" });
    assert(BigInt((await head(f.pool, student.userId)).version) > BigInt(previous.get(student.userId)!));
    assert.equal((await head(f.pool, tutor.userId)).version, previous.get(tutor.userId));
  });

  await t.test("direct blocking and closure record generic permissions while preserving historical read access", async () => {
    for (const mutate of [() => repository.blockUser(tutorActor, student.userId), () => repository.unblockUser(tutorActor, student.userId),
      () => f.pool.query("UPDATE conversation SET status='closed' WHERE id=$1", [id]), () => f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [id])]) {
      const previous = await before(); await mutate(); await assertAffected(previous, true);
      assert.equal((await views.getConversation(actor, id)).id, id);
    }
  });

  await t.test("profile restrictions, participant removal and account bans reach only affected users", async () => {
    for (const [mutation, restore] of [
      [() => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [tutor.userId]), () => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [tutor.userId])],
      [() => f.pool.query('UPDATE conversation_participant SET status=\'removed\',"leftAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2', [id, student.identityId]), () => f.pool.query('UPDATE conversation_participant SET status=\'active\',"leftAt"=NULL WHERE "conversationId"=$1 AND "identityId"=$2', [id, student.identityId])],
      [() => f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [tutor.userId]), () => f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [tutor.userId])],
    ]) {
      const previous = await before();
      await withBrowserCleanup(async () => { await mutation(); await assertAffected(previous, true); await assert.rejects(views.getConversation(actor, id)); }, [{ name: "restore SQL permission fixture", run: restore }]);
      assert.equal((await views.getConversation(actor, id)).id, id);
    }
    const previous = await before();
    await assert.rejects(f.pool.query('DELETE FROM conversation_participant WHERE "conversationId"=$1', [id]), { code: "23514" });
    for (const member of both) assert.equal((await head(f.pool, member.userId)).version, previous.get(member.userId));
  });

  await t.test("currently denied journal IDs are generic and another account/session cannot reuse a cursor", async () => {
    const boundary = await recovery.read(actor);
    await repository.sendMessage(tutorActor, { conversationId: id, body: "Never returned through the journal API" });
    await f.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [id]);
    try {
      const result = await recovery.read(actor, { cursor: boundary.nextCursor });
      assert(!result.requiresFullSync && result.changes.length > 0);
      assert(result.changes.every((entry) => entry.conversationId === null));
      const other = await recovery.read(await messagingActorFor(outsider), { cursor: boundary.nextCursor });
      assert(other.requiresFullSync && other.changes.length === 0);
      const sessionId = randomUUID();
      await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), student.userId]);
      const otherSession = await recovery.read(await messagingActorFor({ userId: student.userId, sessionId }), { cursor: boundary.nextCursor });
      assert(otherSession.requiresFullSync && otherSession.changes.length === 0);
    } finally { await f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [id]); }
  });

  await t.test("guardian revocation and rapid restoration retain durable generation protection", async () => {
    const child = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
    const relationship = await linkGuardian(f.pool, guardian, child), childActor = await messagingActorFor(child);
    const supervised = (await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Supervised durable fixture", initialMessage: "Fictional guardian-protected history" })).conversation.id;
    const generation = (await views.getConversation(childActor, supervised)).readAccessGeneration;
    const cursor = (await recovery.read(childActor)).nextCursor;
    await f.pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relationship]);
    const denied = await recovery.read(childActor, { cursor });
    assert(denied.changes.length > 0 && denied.changes.every((change) => change.conversationId === null));
    await assert.rejects(views.getConversation(childActor, supervised));
    await linkGuardian(f.pool, guardian, child);
    assert(BigInt((await views.getConversation(childActor, supervised)).readAccessGeneration) > BigInt(generation));
    const restored = await recovery.read(childActor, { cursor: denied.nextCursor });
    assert(restored.changes.length > 0 && restored.changes.every((change) => change.conversationId === null));
  });

  await t.test("account deletion journals surviving counterparts and preserves actual messages", async () => {
    const temporary = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const deletedId = (await repository.createConversation(actor, { tutorUserId: temporary.userId, subject: "Deleted counterpart recovery", initialMessage: "Preserved historical evidence" })).conversation.id;
    const previous = (await head(f.pool, student.userId)).version;
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [temporary.userId]);
    assert((await entries(f.pool, student.userId, previous)).some((entry) => entry.kind === "workspace" && entry.conversationId === null));
    assert.equal((await f.pool.query('SELECT 1 FROM messaging_sync_state WHERE "userId"=$1', [temporary.userId])).rowCount, 0);
    assert.equal((await f.pool.query('SELECT 1 FROM message WHERE "conversationId"=$1', [deletedId])).rowCount, 1);
  });

  await t.test("existing identity and participant guards reject unsupported ownership rewrites", async () => {
    const previous = await before();
    await assert.rejects(f.pool.query('UPDATE messaging_identity SET "userId"=NULL WHERE id=$1', [student.identityId]), { code: "23514" });
    await assert.rejects(f.pool.query('UPDATE messaging_identity SET "userId"=$1 WHERE id=$2', [outsider.userId, student.identityId]), { code: "23514" });
    for (const sql of [
      'UPDATE conversation_participant SET "identityId"=$3 WHERE "conversationId"=$1 AND "identityId"=$2',
      'UPDATE conversation_participant SET "conversationId"=$3 WHERE "conversationId"=$1 AND "identityId"=$2',
    ]) await assert.rejects(f.pool.query(sql, [id, student.identityId, randomUUID()]), { code: "23514" });
    await assert.rejects(f.pool.query('UPDATE conversation_participant SET "participantType"=\'supervising_guardian\' WHERE "conversationId"=$1 AND "identityId"=$2', [id, student.identityId]), { code: "23514" });
    for (const member of both) assert.equal((await head(f.pool, member.userId)).version, previous.get(member.userId));
  });

  await t.test("profile deletion and restoration remain recoverable without a notification listener", async () => {
    const previous = await before();
    await withBrowserCleanup(async () => {
      await f.pool.query('DELETE FROM messaging_profile WHERE "userId"=$1', [tutor.userId]);
      await assertAffected(previous, true); await assert.rejects(views.getConversation(actor, id));
    }, [{ name: "restore deleted eligibility fixture", run: () => f.pool.query('INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,\'adult\',\'verified\',\'enabled\')', [tutor.userId]) }]);
    assert.equal((await views.getConversation(actor, id)).id, id);
  });

  await t.test("supervised blocks and relationship deletion durably invalidate every required party", async () => {
    const child = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
    let relationship = await linkGuardian(f.pool, guardian, child);
    const childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian);
    const supervised = (await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Supervised relationship maintenance", initialMessage: "Fictional supervised content" })).conversation.id;
    for (const operation of ["block", "relationship-delete"] as const) {
      const participants = [child, guardian, tutor], old = new Map(await Promise.all(participants.map(async (member) => [member.userId, (await head(f.pool, member.userId)).version] as const)));
      await withBrowserCleanup(async () => {
        if (operation === "block") await repository.blockUser(guardianActor, tutor.userId);
        else await f.pool.query('DELETE FROM guardian_student WHERE id=$1', [relationship]);
        for (const member of participants) {
          const changes = await entries(f.pool, member.userId, old.get(member.userId)!);
          assert(changes.length > 0 && changes.every((change) => change.kind === "workspace" && change.conversationId === null));
        }
        await assert.rejects(views.getConversation(childActor, supervised));
      }, [{ name: "restore supervised permission fixture", run: async () => {
        if (operation === "block") await repository.unblockUser(guardianActor, tutor.userId);
        else relationship = await linkGuardian(f.pool, guardian, child);
      } }]);
      assert.equal((await views.getConversation(childActor, supervised)).id, supervised);
    }
  });

  await t.test("SQL-valid membership insertion records the changed arrangement for every member", async () => {
    const child = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" }), added = await seedMessagingMember(f.pool, { role: "parent_guardian" });
    await linkGuardian(f.pool, guardian, child);
    const childActor = await messagingActorFor(child);
    const supervised = (await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "SQL-valid additional guardian", initialMessage: "The current policy still denies more than three participants" })).conversation.id;
    const members = [child, guardian, added, tutor], previous = new Map(await Promise.all(members.map(async (member) => [member.userId, (await head(f.pool, member.userId)).version] as const)));
    await f.pool.query('INSERT INTO conversation_participant ("conversationId","identityId","participantType") VALUES ($1,$2,\'supervising_guardian\')', [supervised, added.identityId]);
    for (const member of members) {
      const changes = await entries(f.pool, member.userId, previous.get(member.userId)!);
      assert(changes.length > 0 && changes.every((change) => change.kind === "workspace" && change.conversationId === null));
    }
    await assert.rejects(views.getConversation(childActor, supervised));
  });

  await t.test("retention cleanup changes no message, membership, cursor or access-generation data", async () => {
    const business = async () => JSON.stringify((await f.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM message m) AS messages,
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p."conversationId",p."identityId") FROM conversation_participant p) AS participants`)).rows[0]);
    const original = await business();
    await f.pool.query('UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval \'8 days\'');
    let removed = 0;
    for (let iteration = 0; iteration < 10; iteration++) { const batch = await cleanup(f.pool, f.schema); removed += batch; if (!batch) break; }
    assert(removed > 0); assert.equal(await business() === original, true);
  });
});

test("per-recipient recovery counters serialize real commits without blocking unrelated users", { timeout: 45_000 }, async (t) => {
  const f = await messagingFixture(t), members = await Promise.all(Array.from({ length: 4 }, () => seedMessagingMember(f.pool)));
  for (const rollbackFirst of [false, true]) await t.test(rollbackFirst ? "rollback releases the next writer without a cursor gap" : "a late first writer cannot commit behind an advanced recipient cursor", async () => {
    const [shared, first, second, unrelated] = members;
    const original = await head(f.pool, shared.userId);
    const a = await f.pool.connect(), b = await f.pool.connect();
    let pending: Promise<unknown> = Promise.resolve();
    await withBrowserCleanup(async () => {
      await a.query("BEGIN"); await b.query("BEGIN");
      const aPid = (await a.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const bPid = (await b.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await append(a, f.schema, [shared.userId, first.userId]);
      pending = append(b, f.schema, [second.userId, shared.userId]); void pending.catch(() => undefined);
      await waitForMessagingCondition(async () => (await f.pool.query<{ blocked: boolean }>("SELECT $2::integer=ANY(pg_catalog.pg_blocking_pids($1::integer)) AS blocked", [bPid, aPid])).rows[0].blocked, "The second real backend did not wait for its recipient counter lock.");
      assert.equal((await head(f.pool, shared.userId)).version, original.version, "An uncommitted version must not become a published recovery boundary.");
      const independent = (await head(f.pool, unrelated.userId)).version;
      await append(f.pool, f.schema, [unrelated.userId]);
      assert.equal(BigInt((await head(f.pool, unrelated.userId)).version), BigInt(independent) + 1n);
      await a.query(rollbackFirst ? "ROLLBACK" : "COMMIT"); await pending; await b.query("COMMIT");
      const changes = await entries(f.pool, shared.userId, original.version);
      assert.equal(changes.length, rollbackFirst ? 1 : 2);
      assert(changes.every((entry, index) => BigInt(entry.version) === BigInt(original.version) + BigInt(index + 1)));
    }, [
      { name: "first concurrent transaction", run: () => a.query("ROLLBACK") },
      { name: "second concurrent append", run: () => pending },
      { name: "second concurrent transaction", run: () => b.query("ROLLBACK") },
      { name: "first concurrent connection", run: () => a.release() },
      { name: "second concurrent connection", run: () => b.release() },
    ]);
  });
  await t.test("oppositely ordered multi-recipient appends acquire one deterministic lock order", async () => {
    const participants = members.slice(0, 3), original = await Promise.all(participants.map((member) => head(f.pool, member.userId)));
    for (let iteration = 0; iteration < 8; iteration++) {
      await Promise.all([
        append(f.pool, f.schema, participants.map((member) => member.userId)),
        append(f.pool, f.schema, participants.map((member) => member.userId).reverse()),
      ]);
    }
    for (const [index, member] of participants.entries()) {
      const changes = await entries(f.pool, member.userId, original[index].version);
      assert.equal(changes.length, 16);
      assert(changes.every((entry, offset) => BigInt(entry.version) === BigInt(original[index].version) + BigInt(offset + 1)));
    }
  });
});

test("recovery pagination, retention and upgrade boundaries remain safe", { timeout: 120_000 }, async (t) => {
  await t.test("fixed upper pagination leaves later commits for the next independent recovery cycle", async (pageTest) => {
    const f = await messagingFixture(pageTest), student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student), sender = await messagingActorFor(tutor), repository = createMessagingRepository(f.pool), recovery = createMessagingRecovery(f.pool, { secret });
    const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Fixed replay upper boundary", initialMessage: "Fictional initial state" })).conversation.id;
    const initial = await recovery.read(actor); assert(initial.requiresFullSync);
    for (let index = 0; index < 23; index++) await repository.sendMessage(sender, { conversationId: id, body: "Fictional bounded replay change" });
    let cursor = initial.nextCursor, pages = 0;
    for (;;) {
      const page = await recovery.read(actor, { cursor, limit: 7 }); pages++;
      assert(!page.requiresFullSync && page.changes.length === 1 && page.changes[0].conversationId === id);
      if (pages === 1) await repository.sendMessage(sender, { conversationId: id, body: "Committed after the fixed upper boundary" });
      cursor = page.nextCursor; if (!page.hasMore) break;
      assert(pages < 5, "The replay upper boundary must not move with new writes.");
    }
    assert.equal(pages, 4);
    const later = await recovery.read(actor, { cursor }); assert(!later.hasMore && later.changes.length === 1);
    const anotherDevice = await recovery.read(actor, { cursor: initial.nextCursor, limit: 200 });
    assert(anotherDevice.changes.length === 1, "One device must not consume another device's journal.");
    assert.equal((await recovery.read(actor, { cursor: later.nextCursor })).changes.length, 0);
  });

  await t.test("the hard cap removes a prefix and expired cursors require an explicit fresh snapshot", async (retentionTest) => {
    const diagnostics: MessagingRecoveryDiagnostic[] = [];
    const f = await messagingFixture(retentionTest), member = await seedMessagingMember(f.pool), actor = await messagingActorFor(member), recovery = createMessagingRecovery(f.pool, { secret, diagnostic: (event) => diagnostics.push(event) });
    const old = (await recovery.read(actor)).nextCursor;
    await f.pool.query('DELETE FROM messaging_sync_change WHERE "userId"=$1', [member.userId]);
    await f.pool.query('UPDATE messaging_sync_state SET version=10001,"retainedThrough"=1 WHERE "userId"=$1', [member.userId]);
    await f.pool.query('INSERT INTO messaging_sync_change ("userId",version,kind) SELECT $1,generate_series(2,10001),\'workspace\'', [member.userId]);
    await append(f.pool, f.schema, [member.userId]);
    const state = await head(f.pool, member.userId);
    assert.deepEqual(state, { version: "10002", retainedThrough: "2" });
    assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM messaging_sync_change WHERE "userId"=$1', [member.userId])).rows[0].count, 10_000);
    assert((await recovery.read(actor, { cursor: old })).requiresFullSync);
    await f.pool.query('UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval \'8 days\' WHERE "userId"=$1', [member.userId]);
    assert.equal(await cleanup(f.pool, f.schema, 17), 17);
    assert.equal((await head(f.pool, member.userId)).retainedThrough, "19");
    await assert.rejects(cleanup(f.pool, f.schema, 1001), { code: "22023" });
    assertDiagnostics(diagnostics, ["initial", "expired_cursor"]);
  });

  await t.test("cleanup skips a locked head and never creates gaps during concurrent append", async (cleanupTest) => {
    const f = await messagingFixture(cleanupTest), member = await seedMessagingMember(f.pool);
    for (let index = 0; index < 6; index++) await append(f.pool, f.schema, [member.userId]);
    await f.pool.query('UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval \'8 days\' WHERE "userId"=$1', [member.userId]);
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN"); await append(client, f.schema, [member.userId]);
      assert.equal(await cleanup(f.pool, f.schema, 3), 0);
      await client.query("COMMIT");
    } finally { await client.query("ROLLBACK"); client.release(); }
    assert.equal(await cleanup(f.pool, f.schema, 3), 3);
    const state = await head(f.pool, member.userId), rows = await entries(f.pool, member.userId, state.retainedThrough);
    assert(rows.every((row, index) => BigInt(row.version) === BigInt(state.retainedThrough) + BigInt(index + 1)));
    assert.equal(rows.at(-1)?.version, state.version);
  });

  await t.test("an unexpected journal hole forces reconciliation instead of silently advancing", async (gapTest) => {
    const diagnostics: MessagingRecoveryDiagnostic[] = [];
    const f = await messagingFixture(gapTest), member = await seedMessagingMember(f.pool), actor = await messagingActorFor(member), recovery = createMessagingRecovery(f.pool, { secret, diagnostic: (event) => diagnostics.push(event) });
    const boundary = await recovery.read(actor), initial = (await head(f.pool, member.userId)).version;
    await append(f.pool, f.schema, [member.userId]); await append(f.pool, f.schema, [member.userId]);
    await f.pool.query('DELETE FROM messaging_sync_change WHERE "userId"=$1 AND version=$2', [member.userId, String(BigInt(initial) + 1n)]);
    const result = await recovery.read(actor, { cursor: boundary.nextCursor });
    assert(result.requiresFullSync && result.changes.length === 0);
    assertDiagnostics(diagnostics, ["initial", "journal_gap"]);
  });

  await t.test("a populated011 upgrade preserves business state and captures the first later change", async (upgradeTest) => {
    const f = await messagingFixture(upgradeTest, { applyMessaging: false });
    for (const name of (await readdir(migrationDirectory)).filter((name) => /^\d{3}_.*\.sql$/.test(name) && name >= "006" && name < "012").sort()) await f.pool.query(await readFile(resolve(migrationDirectory, name), "utf8"));
    const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await messagingActorFor(student), repository = createMessagingRepository(f.pool);
    const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Existing populated history", initialMessage: "Existing historical message" })).conversation.id;
    await repository.archiveConversation(actor, { conversationId: id, archived: true });
    const snapshot = async () => JSON.stringify(await Promise.all(["user", "session", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "guardian_student", "user_block"].map(async (name) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS records FROM "${name}" row`)).rows[0].records)));
    const original = await snapshot();
    const upgrading = await f.pool.connect();
    try {
      await upgrading.query("BEGIN");
      await upgrading.query(await readFile(resolve(migrationDirectory, migration), "utf8"));
      await upgrading.query("COMMIT");
    } catch (error) { await upgrading.query("ROLLBACK"); throw error; }
    finally { upgrading.release(); }
    assert(await snapshot() === original, "The additive migration must preserve all existing business and generation data.");
    assert.deepEqual(await head(f.pool, student.userId), { version: "0", retainedThrough: "0" });
    const recovery = createMessagingRecovery(f.pool, { secret }), boundary = await recovery.read(actor);
    await repository.sendMessage(await messagingActorFor(tutor), { conversationId: id, body: "First change after the initial boundary" });
    const caught = await recovery.read(actor, { cursor: boundary.nextCursor });
    assert(!caught.requiresFullSync && caught.changes.some((change) => change.conversationId === id));
    const views = createMessagingViews(f.pool); assert.equal((await views.getConversation(actor, id)).archived, false);
  });
});

test("clock-only counterpart ban expiry requires a fresh authorized snapshot after the journal was acknowledged", { timeout: 30_000 }, async (t) => {
  const diagnostics: MessagingRecoveryDiagnostic[] = [];
  const f = await messagingFixture(t), student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student), repository = createMessagingRepository(f.pool), recovery = createMessagingRecovery(f.pool, { secret, diagnostic: (event) => diagnostics.push(event) }), views = createMessagingViews(f.pool);
  const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Clock-only policy recovery", initialMessage: "Fictional history remains unreadable during an active ban" })).conversation.id;
  const generation = (await views.getConversation(actor, id)).readAccessGeneration, boundary = await recovery.read(actor);
  assert((await recovery.read(actor, { cursor: "invalid-fixture-cursor" })).requiresFullSync);
  await f.pool.query('UPDATE "user" SET banned=true,"banExpires"=clock_timestamp()+interval \'5 seconds\' WHERE id=$1', [tutor.userId]);
  const denied = await recovery.read(actor, { cursor: boundary.nextCursor });
  assert(!denied.requiresFullSync && denied.changes.some((change) => change.conversationId === null));
  await assert.rejects(views.getConversation(actor, id));
  const acknowledgedHead = (await head(f.pool, student.userId)).version;
  await waitForMessagingCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>="banExpires" AS expired FROM "user" WHERE id=$1', [tutor.userId])).rows[0].expired, "The actual database policy deadline did not elapse.", 10_000);
  assert.equal((await head(f.pool, student.userId)).version, acknowledgedHead, "No business DML or journal increment occurred at clock expiry.");
  const restored = await recovery.read(actor, { cursor: denied.nextCursor });
  assert(restored.requiresFullSync && restored.changes.length === 0, "A clock-driven access restoration must not be mistaken for unchanged state.");
  const conversation = await views.getConversation(actor, id);
  assert(conversation.canReply && BigInt(conversation.readAccessGeneration) > BigInt(generation));
  assertDiagnostics(diagnostics, ["initial", "invalid_cursor", "policy_deadline"]);
});

test("a policy deadline crossing during a scoped page cannot disappear from the next recovery position", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t), student = await seedMessagingMember(f.pool), firstTutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), secondTutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student), repository = createMessagingRepository(f.pool), recovery = createMessagingRecovery(f.pool, { secret });
  const first = (await repository.createConversation(actor, { tutorUserId: firstTutor.userId, subject: "Clock restoration outside changed scope", initialMessage: "Fictional temporarily unavailable history" })).conversation.id;
  const second = (await repository.createConversation(actor, { tutorUserId: secondTutor.userId, subject: "Independent scoped journal page", initialMessage: "Fictional unaffected history" })).conversation.id;
  const boundary = await recovery.read(actor);
  await f.pool.query('UPDATE "user" SET banned=true,"banExpires"=clock_timestamp()+interval \'5 seconds\' WHERE id=$1', [firstTutor.userId]);
  const acknowledged = await recovery.read(actor, { cursor: boundary.nextCursor });
  assert(acknowledged.changes.some((change) => change.conversationId === null));
  await repository.sendMessage(await messagingActorFor(secondTutor), { conversationId: second, body: "A scoped change independent of the clock restoration" });
  let held = 0;
  const delayedPool: Pick<Pool, "connect"> = { async connect() {
    const client = await f.pool.connect();
    return new Proxy(client, { get(target, key) {
      if (key === "query") return new Proxy(target.query, { apply(operation, _receiver, args) {
        if (typeof args[0] === "string" && args[0].includes('AS "recheckAt"') && held === 0) {
          held++;
          return (async () => {
            assert((await f.pool.query<{ pending: boolean }>('SELECT clock_timestamp()<"banExpires" AS pending FROM "user" WHERE id=$1', [firstTutor.userId])).rows[0].pending, "The fixture must reach the scoped read before its policy deadline.");
            await waitForMessagingCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>="banExpires" AS expired FROM "user" WHERE id=$1', [firstTutor.userId])).rows[0].expired, "The database policy deadline did not elapse during the held read.", 10_000);
            return Reflect.apply(operation, target, args);
          })();
        }
        return Reflect.apply(operation, target, args);
      } });
      return key === "release" ? target.release.bind(target) : Reflect.get(target, key);
    } });
  } };
  const scoped = await createMessagingRecovery(delayedPool, { secret }).read(actor, { cursor: acknowledged.nextCursor });
  assert.equal(held, 1);
  if (!scoped.requiresFullSync) {
    assert(scoped.changes.length === 1 && scoped.changes[0].conversationId === second);
    assert((await recovery.read(actor, { cursor: scoped.nextCursor })).requiresFullSync, "A due earlier policy deadline must survive an unrelated scoped acknowledgement.");
  }
  assert.equal((await createMessagingViews(f.pool).getConversation(actor, first)).id, first);
});

test("web metadata grants support genuine writes, recovery and cap pruning without journal updates or state deletion", { timeout: 30_000 }, async (t) => {
  const f = await messagingFixture(t);
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const role = `messaging_web_${randomUUID().replaceAll("-", "")}`;
  assert.match(role, /^messaging_web_[a-f0-9]{32}$/);
  await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
  let restrictedPool: Pool | undefined;
  await withBrowserCleanup(async () => {
    await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
    await f.pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${f.schema}" TO "${role}"`);
    await f.pool.query(`REVOKE ALL ON messaging_sync_state,messaging_sync_change FROM "${role}"`);
    await f.pool.query(`GRANT SELECT,INSERT,UPDATE ON messaging_sync_state TO "${role}"`);
    await f.pool.query(`GRANT SELECT,INSERT,DELETE ON messaging_sync_change TO "${role}"`);
    await f.pool.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${role}"`);
    const connection = new URL(f.connectionString);
    connection.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
    restrictedPool = new Pool({ connectionString: connection.toString(), max: 1, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
    const pool = restrictedPool;
    assert.equal((await pool.query<{ role: string }>("SELECT current_user AS role")).rows[0].role, role);
    assert.deepEqual((await pool.query<{ stateDelete: boolean; journalUpdate: boolean }>(
      "SELECT has_table_privilege(current_user,'messaging_sync_state','DELETE') AS \"stateDelete\",has_table_privilege(current_user,'messaging_sync_change','UPDATE') AS \"journalUpdate\""
    )).rows[0], { stateDelete: false, journalUpdate: false });
    // Remove only fictional recovery metadata, so real business creation must
    // insert both lazy heads while running with the restricted web grants.
    await f.pool.query('DELETE FROM messaging_sync_state WHERE "userId"=ANY($1::text[])', [[student.userId, tutor.userId]]);
    const repository = createMessagingRepository(pool), recovery = createMessagingRecovery(pool, { secret });
    const id = (await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Restricted web role fixture", initialMessage: "A genuine authorized creation under minimal metadata grants" })).conversation.id;
    for (const member of [student, tutor]) assert(BigInt((await head(pool, member.userId)).version) > 0n);
    const boundary = await recovery.read(actor);
    await repository.sendMessage(tutorActor, { conversationId: id, body: "A genuine counterpart reply under the restricted role" });
    const recovered = await recovery.read(actor, { cursor: boundary.nextCursor });
    assert(!recovered.requiresFullSync && recovered.changes.some((change) => change.conversationId === id));

    // A set-based, metadata-only fixture reaches the retention boundary; the
    // following real send must perform the cap deletion as the restricted role.
    await f.pool.query('DELETE FROM messaging_sync_change WHERE "userId"=$1', [student.userId]);
    await f.pool.query('UPDATE messaging_sync_state SET version=10000,"retainedThrough"=0 WHERE "userId"=$1', [student.userId]);
    await f.pool.query('INSERT INTO messaging_sync_change ("userId",version,kind) SELECT $1,generate_series(1,10000),\'workspace\'', [student.userId]);
    await repository.sendMessage(actor, { conversationId: id, body: "A real send prunes the capped prefix without excess metadata permissions" });
    assert.deepEqual(await head(pool, student.userId), { version: "10001", retainedThrough: "1" });
    assert.deepEqual((await pool.query<{ count: number; first: string; last: string }>(
      'SELECT count(*)::integer AS count,min(version)::text AS first,max(version)::text AS last FROM messaging_sync_change WHERE "userId"=$1', [student.userId]
    )).rows[0], { count: 10_000, first: "2", last: "10001" });
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM message WHERE "conversationId"=$1', [id])).rows[0].count, 3);
    await assert.rejects(pool.query('UPDATE messaging_sync_change SET "createdAt"="createdAt" WHERE false'), { code: "42501" });
    await assert.rejects(pool.query("DELETE FROM messaging_sync_state WHERE false"), { code: "42501" });
  }, [
    { name: "restricted web metadata pool", run: () => restrictedPool?.end() },
    { name: "restricted web metadata grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) },
    { name: "restricted web metadata role", run: () => f.pool.query(`DROP ROLE "${role}"`) },
  ]);
});
