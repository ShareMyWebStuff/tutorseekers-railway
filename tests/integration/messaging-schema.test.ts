import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { linkGuardian, messagingFixture, seedMessagingMember, type MessagingMemberFixture } from "../messaging-test-helpers.js";

type QueryClient = Pick<PoolClient, "query">;
const integrityFailure = (error: unknown) => error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" && error.code.startsWith("23");

async function rejectedTransaction(pool: Pool, operation: (client: PoolClient) => Promise<unknown>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assert.rejects(async () => { await operation(client); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }, integrityFailure);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function append(client: QueryClient, conversationId: string, senderIdentityId: string, body = "A plain text message", clientMessageId: string | null = null) {
  const allocation = await client.query<{ sequence: string }>('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=$1 RETURNING ("nextMessageSequence"-1)::text AS sequence', [conversationId]);
  assert.equal(allocation.rows.length, 1);
  const inserted = await client.query<{ id: string; sequence: string; body: string; createdAt: Date }>('INSERT INTO message ("conversationId","senderIdentityId",sequence,body,"clientMessageId") VALUES ($1,$2,$3,$4,$5) RETURNING id,sequence::text,body,"createdAt"', [conversationId, senderIdentityId, allocation.rows[0].sequence, body, clientMessageId]);
  return inserted.rows[0];
}

async function createConversation(pool: Pool, members: readonly MessagingMemberFixture[], options: { subject?: string; body?: string; supervised?: boolean } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ id: string; subject: string }>('INSERT INTO conversation (subject,"conversationType","createdByIdentityId") VALUES ($1,$2,$3) RETURNING id,subject', [options.subject ?? "Mathematics help", options.supervised ? "supervised" : "direct", members[0].identityId]);
    const conversation = result.rows[0];
    for (const [index, member] of members.entries()) {
      await client.query('INSERT INTO conversation_participant ("conversationId","identityId","participantType") VALUES ($1,$2,$3)', [conversation.id, member.identityId, options.supervised && index >= 2 ? "supervising_guardian" : "member"]);
    }
    const initial = await append(client, conversation.id, members[0].identityId, options.body);
    await client.query("COMMIT");
    return { ...conversation, initial };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

test("messaging migration preserves authentication data and grants no assumed eligibility", { timeout: 30_000 }, async (t) => {
  const fixture = await messagingFixture(t, { applyMessaging: false });
  const userId = randomUUID();
  const sessionId = randomUUID();
  const generated = createRealtimeTicket();
  await fixture.pool.query('INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES ($1,$2,$3,true,$4)', [userId, "Existing member", userId + "@example.test", "admin"]);
  await fixture.pool.query('INSERT INTO session (id,"userId",token,"expiresAt","updatedAt") VALUES ($1,$2,$3,clock_timestamp()+interval \'1 hour\',clock_timestamp())', [sessionId, userId, randomUUID()]);
  await fixture.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [generated.ticketHash, sessionId]);
  await fixture.applyMessagingMigration();
  const result = await fixture.pool.query<{ id: string; role: string; sessionId: string; ticketHash: string }>('SELECT u.id,u.role,s.id AS "sessionId",t."ticketHash" FROM "user" u JOIN session s ON s."userId"=u.id JOIN realtime_auth_ticket t ON t."sessionId"=s.id WHERE u.id=$1', [userId]);
  assert.deepEqual(result.rows, [{ id: userId, role: "admin", sessionId, ticketHash: generated.ticketHash }]);
  const profiles = await fixture.pool.query<{ profiles: number; identities: number }>('SELECT (SELECT count(*)::int FROM messaging_profile) AS profiles,(SELECT count(*)::int FROM messaging_identity) AS identities');
  assert.deepEqual(profiles.rows, [{ profiles: 0, identities: 0 }]);
  const profile = await fixture.pool.query('INSERT INTO messaging_profile ("userId") VALUES ($1) RETURNING "ageCategory","tutorVerificationStatus","messagingStatus"', [userId]);
  assert.deepEqual(profile.rows, [{ ageCategory: "unknown", tutorVerificationStatus: "unverified", messagingStatus: "pending" }]);
});

test("real PostgreSQL messaging constraints, immutable history and transactional integrity", { timeout: 60_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool);
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const outsider = await seedMessagingMember(pool);
  const direct = await createConversation(pool, [student, tutor], { subject: "\u00a0  Algebra  and geometry \t", body: "Hello 🙂\nSecond line\n你好" });

  await t.test("subjects trim surrounding whitespace while Unicode multiline messages remain exact", async () => {
    assert.equal(direct.subject, "Algebra  and geometry");
    assert.equal(direct.initial.body, "Hello 🙂\nSecond line\n你好");
    const second = await createConversation(pool, [student, tutor], { subject: "🙂".repeat(150), body: "🙂".repeat(10_000) });
    assert.equal([...second.subject].length, 150);
    assert.equal([...second.initial.body].length, 10_000);
    const repeated = await createConversation(pool, [student, tutor], { subject: direct.subject });
    assert.notEqual(repeated.id, direct.id);
  });

  await t.test("empty or oversized subjects and bodies fail without leaving partial conversations", async () => {
    const initial = Number((await pool.query<{ count: string }>("SELECT count(*) FROM conversation")).rows[0].count);
    for (const subject of ["", " \t\n\r\u00a0\u2003", "x".repeat(151)]) {
      await rejectedTransaction(pool, (client) => client.query('INSERT INTO conversation (subject,"conversationType","createdByIdentityId") VALUES ($1,\'direct\',$2)', [subject, student.identityId]));
    }
    for (const body of ["", " \t\n\r\u00a0\u2003", "x".repeat(10_001)]) {
      await rejectedTransaction(pool, (client) => append(client, direct.id, student.identityId, body));
    }
    assert.equal(Number((await pool.query<{ count: string }>("SELECT count(*) FROM conversation")).rows[0].count), initial);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct.id])).rows[0].count, 1);
  });

  await t.test("participant uniqueness and sender membership are enforced independently of application code", async () => {
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO conversation_participant ("conversationId","identityId") VALUES ($1,$2)', [direct.id, student.identityId]));
    await rejectedTransaction(pool, (client) => append(client, direct.id, outsider.identityId));
    await rejectedTransaction(pool, (client) => client.query('UPDATE conversation_participant SET "participantType"=\'supervising_guardian\' WHERE "conversationId"=$1 AND "identityId"=$2', [direct.id, student.identityId]));
  });

  await t.test("invalid profile, conversation, participant and relationship statuses are rejected", async () => {
    for (const column of ["ageCategory", "tutorVerificationStatus", "messagingStatus"]) {
      await rejectedTransaction(pool, (client) => client.query('UPDATE messaging_profile SET "' + column + '"=\'unsupported\' WHERE "userId"=$1', [student.userId]));
    }
    await rejectedTransaction(pool, (client) => client.query('UPDATE conversation SET status=\'unsupported\' WHERE id=$1', [direct.id]));
    await rejectedTransaction(pool, (client) => client.query('UPDATE conversation_participant SET status=\'unsupported\' WHERE "conversationId"=$1 AND "identityId"=$2', [direct.id, student.identityId]));
    await rejectedTransaction(pool, (client) => client.query('UPDATE conversation SET "conversationType"=\'supervised\' WHERE id=$1', [direct.id]));
  });

  await t.test("conversation creation requires every participant and an initial message in one transaction", async () => {
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO conversation (subject,"conversationType","createdByIdentityId") VALUES (\'No initial message\',\'direct\',$1)', [student.identityId]));
    await rejectedTransaction(pool, async (client) => {
      const created = await client.query<{ id: string }>('INSERT INTO conversation (subject,"conversationType","createdByIdentityId") VALUES (\'Partial members\',\'direct\',$1) RETURNING id', [student.identityId]);
      await client.query('INSERT INTO conversation_participant ("conversationId","identityId") VALUES ($1,$2)', [created.rows[0].id, student.identityId]);
    });
    await rejectedTransaction(pool, async (client) => {
      const created = await client.query<{ id: string }>('INSERT INTO conversation (subject,"conversationType","createdByIdentityId") VALUES (\'Missing guardian\',\'supervised\',$1) RETURNING id', [student.identityId]);
      await client.query('INSERT INTO conversation_participant ("conversationId","identityId") VALUES ($1,$2),($1,$3)', [created.rows[0].id, student.identityId, tutor.identityId]);
      await append(client, created.rows[0].id, student.identityId);
    });
  });

  await t.test("sequences require atomic allocation and remain ordered independently of timestamps", async () => {
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO message ("conversationId","senderIdentityId",sequence,body) VALUES ($1,$2,1,\'Duplicate sequence\')', [direct.id, student.identityId]));
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO message ("conversationId","senderIdentityId",sequence,body) VALUES ($1,$2,100,\'Unallocated sequence\')', [direct.id, student.identityId]));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await append(client, direct.id, tutor.identityId, "Reply one");
      await append(client, direct.id, student.identityId, "Reply two");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    const rows = await pool.query<{ sequence: string }>('SELECT sequence::text FROM message WHERE "conversationId"=$1 ORDER BY sequence', [direct.id]);
    assert.deepEqual(rows.rows.map((row) => row.sequence), ["1", "2", "3"]);
    const allocated = await pool.query<{ next: string }>('SELECT "nextMessageSequence"::text AS next FROM conversation WHERE id=$1', [direct.id]);
    assert.equal(allocated.rows[0].next, "4");
  });

  await t.test("message idempotency keys are unique per protected sender across conversations", async () => {
    const key = randomUUID();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await append(client, direct.id, student.identityId, "An idempotent submission", key);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    const other = await createConversation(pool, [student, tutor]);
    await rejectedTransaction(pool, (connection) => append(connection, other.id, student.identityId, "Conflicting submission", key));
    const count = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "senderIdentityId"=$1 AND "clientMessageId"=$2', [student.identityId, key]);
    assert.equal(count.rows[0].count, 1);
  });

  await t.test("read positions are monotonic, bounded by existing messages and independent per participant", async () => {
    await pool.query('UPDATE conversation_participant SET "lastReadSequence"=2,"lastReadAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2', [direct.id, student.identityId]);
    for (const cursor of ["-1", "1", "9999"]) {
      await rejectedTransaction(pool, (client) => client.query('UPDATE conversation_participant SET "lastReadSequence"=$1 WHERE "conversationId"=$2 AND "identityId"=$3', [cursor, direct.id, student.identityId]));
    }
    const state = await pool.query<{ identityId: string; sequence: string }>('SELECT "identityId","lastReadSequence"::text AS sequence FROM conversation_participant WHERE "conversationId"=$1 ORDER BY "identityId"', [direct.id]);
    assert.equal(state.rows.find((row) => row.identityId === student.identityId)?.sequence, "2");
    assert.equal(state.rows.find((row) => row.identityId === tutor.identityId)?.sequence, "0");
  });

  await t.test("messages and historical identity relationships cannot be rewritten or deleted", async () => {
    await rejectedTransaction(pool, (client) => client.query("UPDATE message SET body='Edited' WHERE id=$1", [direct.initial.id]));
    await rejectedTransaction(pool, (client) => client.query("DELETE FROM message WHERE id=$1", [direct.initial.id]));
    await rejectedTransaction(pool, (client) => client.query('DELETE FROM conversation_participant WHERE "conversationId"=$1 AND "identityId"=$2', [direct.id, student.identityId]));
    await rejectedTransaction(pool, (client) => client.query('UPDATE messaging_identity SET "userId"=$1 WHERE id=$2', [outsider.userId, student.identityId]));
    await rejectedTransaction(pool, (client) => client.query('UPDATE messaging_identity SET "userId"=NULL WHERE id=$1', [student.identityId]));
  });

  await t.test("failed message transactions roll back body, allocation and latest-message metadata together", async () => {
    const before = (await pool.query('SELECT "lastMessageAt","updatedAt","nextMessageSequence"::text FROM conversation WHERE id=$1', [direct.id])).rows[0];
    const countBefore = (await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct.id])).rows[0].count;
    const client = await pool.connect();
    try { await client.query("BEGIN"); await append(client, direct.id, tutor.identityId, "Rolled back"); await client.query("ROLLBACK"); }
    finally { client.release(); }
    const after = (await pool.query('SELECT "lastMessageAt","updatedAt","nextMessageSequence"::text FROM conversation WHERE id=$1', [direct.id])).rows[0];
    assert.deepEqual(after, before);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct.id])).rows[0].count, countBefore);
  });

  await t.test("guardian relationships preserve history and reject duplicates, self-links and incorrect account roles", async () => {
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const relationship = await linkGuardian(pool, guardian, child);
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId",status) VALUES ($1,$2,\'pending\')', [guardian.identityId, child.identityId]));
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId") VALUES ($1,$1)', [guardian.identityId]));
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId",status) VALUES ($1,$2,\'unsupported\')', [guardian.identityId, child.identityId]));
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId") VALUES ($1,$2)', [student.identityId, child.identityId]));
    await pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relationship]);
    await rejectedTransaction(pool, (client) => client.query('UPDATE guardian_student SET status=\'verified\',"revokedAt"=NULL WHERE id=$1', [relationship]));
    await linkGuardian(pool, guardian, child);
    const records = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM guardian_student WHERE "guardianIdentityId"=$1 AND "studentIdentityId"=$2', [guardian.identityId, child.identityId]);
    assert.equal(records.rows[0].count, 2);
  });

  await t.test("self-blocks and duplicate blocks are rejected without destroying existing evidence", async () => {
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$1)', [student.identityId]));
    await pool.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, outsider.identityId]);
    await rejectedTransaction(pool, (client) => client.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [student.identityId, outsider.identityId]));
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct.id])).rows[0].count > 0, true);
  });

  await t.test("account deletion unlinks identity and removes authentication while preserving messages and relationships", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const linked = await linkGuardian(pool, guardian, child);
    const supervised = await createConversation(pool, [child, tutor, guardian], { supervised: true, body: "Preserved safeguarding history" });
    await pool.query('DELETE FROM "user" WHERE id=$1', [child.userId]);
    const identity = await pool.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1', [child.identityId]);
    assert.deepEqual(identity.rows, [{ userId: null }]);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM session WHERE "userId"=$1', [child.userId])).rows[0].count, 0);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM messaging_profile WHERE "userId"=$1', [child.userId])).rows[0].count, 0);
    const history = await pool.query<{ senderIdentityId: string; body: string }>('SELECT "senderIdentityId",body FROM message WHERE "conversationId"=$1', [supervised.id]);
    assert.deepEqual(history.rows, [{ senderIdentityId: child.identityId, body: "Preserved safeguarding history" }]);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM guardian_student WHERE id=$1', [linked])).rows[0].count, 1);
    await rejectedTransaction(pool, (client) => client.query('UPDATE messaging_identity SET "userId"=$1 WHERE id=$2', [outsider.userId, child.identityId]));
  });
});
