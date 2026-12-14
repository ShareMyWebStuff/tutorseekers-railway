import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

type Outcome<Value> = { value: Value } | { error: unknown };
const outcome = <Value>(operation: Promise<Value>): Promise<Outcome<Value>> => operation.then((value) => ({ value }), (error: unknown) => ({ error }));
const pid = async (client: PoolClient) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
const denied = (result: Outcome<unknown>) => {
  assert("error" in result, "The current authoritative restriction must deny the operation.");
  assert(result.error instanceof MessagingError);
  assert(["NOT_AUTHORIZED", "AUTHENTICATION_REQUIRED"].includes(result.error.code));
};
const blockedBy = async (pool: Pool, blocker: number, blocked?: number): Promise<number | undefined> => {
  const result = await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND ($2::integer IS NULL OR pid=$2)", [blocker, blocked ?? null]);
  return result.rows[0]?.pid;
};

test("real PostgreSQL messaging authorization races and commit boundaries", { timeout: 60_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const repository = createMessagingRepository(pool);
  // Fixture-only gate. It pauses an already-authorized INSERT while the real
  // production transaction retains its user/identity/profile/membership locks.
  await pool.query(`
    CREATE TABLE messaging_test_insert_gate ("conversationId" uuid PRIMARY KEY,"lockKey" bigint NOT NULL);
    CREATE FUNCTION messaging_test_wait_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE lock_key bigint;
    BEGIN
      SELECT "lockKey" INTO lock_key FROM messaging_test_insert_gate WHERE "conversationId"=NEW."conversationId";
      IF lock_key IS NOT NULL THEN PERFORM pg_advisory_xact_lock(lock_key); END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER zz_messaging_test_wait_insert BEFORE INSERT ON message FOR EACH ROW EXECUTE FUNCTION messaging_test_wait_insert();
  `);

  const conversation = async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const created = await repository.createConversation(actor, { subject: "Transactional authorization fixture", initialMessage: "An initial fixture enquiry", tutorUserId: tutor.userId });
    return { student, tutor, actor, conversationId: created.conversation.id };
  };

  await t.test("a send that wins authorization commits before a new absent-block FK can be inserted", async () => {
    const members = await conversation();
    const gate = await pool.connect();
    const blocking = await pool.connect();
    let sending: Promise<Outcome<unknown>> | undefined;
    let inserting: Promise<Outcome<unknown>> | undefined;
    try {
      const gatePid = await pid(gate);
      const blockingPid = await pid(blocking);
      const key = String(randomInt(1, 2_147_483_647));
      await pool.query('INSERT INTO messaging_test_insert_gate ("conversationId","lockKey") VALUES ($1,$2)', [members.conversationId, key]);
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
      sending = outcome(repository.sendMessage(members.actor, { conversationId: members.conversationId, body: "The authorized send precedes the block" }));
      let sendingPid: number | undefined;
      await waitForMessagingCondition(async () => { sendingPid = await blockedBy(pool, gatePid); return sendingPid !== undefined; }, "The authorized send did not reach the controlled insert gate.");
      await blocking.query("BEGIN");
      inserting = outcome(blocking.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [members.tutor.identityId, members.student.identityId]));
      await waitForMessagingCondition(async () => (await blockedBy(pool, sendingPid!, blockingPid)) !== undefined, "The absent-block foreign key did not wait behind the send's identity locks.");
      await gate.query("COMMIT");
      assert("value" in await sending);
      assert("value" in await inserting);
      await blocking.query("COMMIT");
      const rows = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM message WHERE "conversationId"=$1', [members.conversationId]);
      assert.equal(rows.rows[0].count, "2");
      denied(await outcome(repository.sendMessage(members.actor, { conversationId: members.conversationId, body: "Future contact is blocked" })));
    } finally {
      await gate.query("ROLLBACK");
      await sending;
      await inserting;
      await blocking.query("ROLLBACK");
      gate.release();
      blocking.release();
    }
  });

  await t.test("a block FK that wins its identity lock is visible before a waiting send can proceed", async () => {
    const members = await conversation();
    const blocking = await pool.connect();
    let sending: Promise<Outcome<unknown>> | undefined;
    try {
      const blockingPid = await pid(blocking);
      await blocking.query("BEGIN");
      await blocking.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [members.tutor.identityId, members.student.identityId]);
      sending = outcome(repository.sendMessage(members.actor, { conversationId: members.conversationId, body: "A committed block wins this race" }));
      await waitForMessagingCondition(async () => (await blockedBy(pool, blockingPid)) !== undefined, "The send did not wait for the new blocking relationship's foreign key lock.");
      await blocking.query("COMMIT");
      denied(await sending);
      assert.equal((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM message WHERE "conversationId"=$1', [members.conversationId])).rows[0].count, "1");
    } finally { await blocking.query("ROLLBACK"); await sending; blocking.release(); }
  });

  await t.test("a session that expires after authorization cannot commit its delayed message or allocator update", async () => {
    const members = await conversation();
    const gate = await pool.connect();
    let sending: Promise<Outcome<unknown>> | undefined;
    try {
      const gatePid = await pid(gate);
      const key = String(randomInt(1, 2_147_483_647));
      await pool.query('INSERT INTO messaging_test_insert_gate ("conversationId","lockKey") VALUES ($1,$2)', [members.conversationId, key]);
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
      await pool.query(`UPDATE session SET "expiresAt"=clock_timestamp()+interval '1 second' WHERE id=$1`, [members.student.sessionId]);
      sending = outcome(repository.sendMessage(members.actor, { conversationId: members.conversationId, body: "This session expires before commit" }));
      await waitForMessagingCondition(async () => (await blockedBy(pool, gatePid)) !== undefined, "The session must initially be valid and reach the controlled message insert.");
      await waitForMessagingCondition(async () => (await pool.query<{ expired: boolean }>('SELECT "expiresAt"<=clock_timestamp() AS expired FROM session WHERE id=$1', [members.student.sessionId])).rows[0].expired, "The fixture session did not expire.");
      await gate.query("COMMIT");
      const result = await sending;
      denied(result);
      assert("error" in result && result.error instanceof MessagingError && result.error.code === "AUTHENTICATION_REQUIRED");
      const persisted = await pool.query<{ count: string; next: string }>('SELECT (SELECT count(*)::text FROM message WHERE "conversationId"=$1) AS count,"nextMessageSequence"::text AS next FROM conversation WHERE id=$1', [members.conversationId]);
      assert.deepEqual(persisted.rows, [{ count: "1", next: "2" }]);
    } finally { await gate.query("ROLLBACK"); await sending; gate.release(); }
  });

  for (const change of ["under_18", "restricted"] as const) {
    await t.test(`a committed ${change} profile transition defeats an older direct-send attempt`, async () => {
      const members = await conversation();
      const restriction = await pool.connect();
      let sending: Promise<Outcome<unknown>> | undefined;
      try {
        const restrictionPid = await pid(restriction);
        await restriction.query("BEGIN");
        if (change === "under_18") await restriction.query('UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', [change, members.student.userId]);
        else await restriction.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', [change, members.student.userId]);
        sending = outcome(repository.sendMessage(members.actor, { conversationId: members.conversationId, body: "The authoritative profile transition wins" }));
        await waitForMessagingCondition(async () => (await blockedBy(pool, restrictionPid)) !== undefined, "The send did not wait for authoritative profile locks.");
        await restriction.query("COMMIT");
        denied(await sending);
        assert.equal((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM message WHERE "conversationId"=$1', [members.conversationId])).rows[0].count, "1");
      } finally { await restriction.query("ROLLBACK"); await sending; restriction.release(); }
    });
  }

  await t.test("a successful idempotency key cannot bypass later messaging restrictions", async () => {
    const members = await conversation();
    const key = randomUUID();
    const input = { conversationId: members.conversationId, body: "The original authorized message", clientMessageId: key };
    await repository.sendMessage(members.actor, input);
    await pool.query(`UPDATE messaging_profile SET "messagingStatus"='suspended' WHERE "userId"=$1`, [members.student.userId]);
    const result = await outcome(repository.sendMessage(members.actor, input));
    denied(result);
    if ("error" in result && result.error instanceof Error) {
      assert.doesNotMatch(result.error.message, /original authorized|conversationId|clientMessageId/);
      assert.equal(result.error.message.includes(members.conversationId), false);
    }
    assert.equal((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM message WHERE "conversationId"=$1', [members.conversationId])).rows[0].count, "2");
  });
});
