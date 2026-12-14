import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { authorizeConversation } from "../../src/lib/messaging/eligibility.js";
import { canAccessMemberAsGuardian } from "../../src/lib/messaging/permissions.js";
import { withMessagingTransaction } from "../../src/lib/messaging/transactions.js";
import { MessagingError, type MessagingPolicyContext } from "../../src/lib/messaging/types.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function observeQueries(pool: Pool, observe: (text: string, result: { rowCount: number | null; rows: Record<string, unknown>[] }, client: PoolClient) => Promise<void>): Pick<Pool, "connect"> {
  return {
    async connect() {
      const client = await pool.connect();
      const query = (async (text: string, values?: unknown[]) => {
        const result = await client.query<Record<string, unknown>>(text, values);
        await observe(text, result, client);
        return result;
      }) as PoolClient["query"];
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") return query;
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  } as Pick<Pool, "connect">;
}

test("an eligibility profile inserted after the locking snapshot cannot authorize an unlocked messaging write", { timeout: 15_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool, { noProfile: true });
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const actor = await messagingActorFor(student);
  const selected = deferred();
  const resume = deferred();
  let intercepted = false;
  const checkedPool = observeQueries(pool, async (text, result) => {
    if (!intercepted && /FROM\s+messaging_profile\b/i.test(text) && /FOR SHARE/i.test(text)) {
      intercepted = true;
      assert.equal(result.rowCount, 1, "Only the tutor profile exists in the locking snapshot");
      selected.resolve();
      await resume.promise;
    }
  });
  const operation = createMessagingRepository(checkedPool).createConversation(actor, {
    tutorUserId: tutor.userId, subject: "An eligibility race", initialMessage: "Must not be committed with an unlocked profile",
  });
  t.after(() => resume.resolve());
  // Attach rejection handling before releasing the controlled asynchronous
  // boundary, so a fast safe denial never creates an unhandled rejection.
  const outcome = operation.then(() => "accepted" as const, (error: unknown) => {
    assert(error instanceof MessagingError);
    assert.equal(error.code, "NOT_AUTHORIZED");
    return "denied" as const;
  });
  await selected.promise;
  await pool.query('INSERT INTO messaging_profile ("userId","ageCategory","messagingStatus") VALUES ($1,\'adult\',\'enabled\')', [student.userId]);
  resume.resolve();
  assert.equal(await outcome, "denied");
  const persisted = await pool.query<{ conversations: number; messages: number }>("SELECT (SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages");
  assert.deepEqual(persisted.rows, [{ conversations: 0, messages: 0 }]);
  // A subsequent operation takes and verifies the newly created row normally.
  await createMessagingRepository(pool).createConversation(actor, {
    tutorUserId: tutor.userId, subject: "A later authorized request", initialMessage: "The profile can now be locked and checked",
  });
});

test("guardian-specific permission never bypasses the complete current conversation arrangement", { timeout: 15_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool, { ageCategory: "under_18" });
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
  await linkGuardian(pool, guardian, student);
  const repository = createMessagingRepository(pool);
  const created = await repository.createConversation(await messagingActorFor(student), {
    tutorUserId: tutor.userId, studentUserId: student.userId, guardianUserId: guardian.userId,
    subject: "Authorized supervision", initialMessage: "A supervised enquiry",
  });
  const context = await withMessagingTransaction(pool, await messagingActorFor(guardian), (client, identity) => authorizeConversation(client, identity, created.conversation.id));
  assert.equal(canAccessMemberAsGuardian(context, student.userId).allowed, true);
  const deniedContexts: MessagingPolicyContext[] = [
    { ...context, conversation: { ...context.conversation, status: "restricted" } },
    { ...context, conversationType: "direct" },
    { ...context, participants: context.participants.map((member) => member.userId === tutor.userId ? { ...member, activeBan: true } : member) },
    { ...context, participants: context.participants.map((member) => member.userId === tutor.userId ? { ...member, messagingStatus: "suspended" } : member) },
    { ...context, participants: context.participants.map((member) => member.userId === guardian.userId ? { ...member, participantType: "member" } : member) },
    { ...context, participants: context.participants.map((member) => member.userId === guardian.userId ? { ...member, status: "removed", leftAt: new Date().toISOString() } : member) },
    { ...context, relationships: context.relationships.map((relationship) => ({ ...relationship, status: "revoked", revokedAt: new Date().toISOString() })) },
    { ...context, participants: context.participants.map((member) => member.userId === student.userId ? { ...member, ageCategory: "adult" } : member) },
  ];
  for (const deniedContext of deniedContexts) assert.equal(canAccessMemberAsGuardian(deniedContext, student.userId).allowed, false);
});

test("removing the required supervising participant before authorization commits denies further contact", { timeout: 15_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const student = await seedMessagingMember(pool, { ageCategory: "under_18" });
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
  await linkGuardian(pool, guardian, student);
  const actor = await messagingActorFor(student);
  const repository = createMessagingRepository(pool);
  const created = await repository.createConversation(actor, {
    tutorUserId: tutor.userId, guardianUserId: guardian.userId,
    subject: "Required supervision", initialMessage: "A supervised enquiry",
  });
  const restriction = await pool.connect();
  let sending: Promise<{ error?: unknown }> | undefined;
  try {
    const restrictionPid = (await restriction.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await restriction.query("BEGIN");
    await restriction.query('UPDATE conversation_participant SET status=\'removed\' WHERE "conversationId"=$1 AND "identityId"=$2', [created.conversation.id, guardian.identityId]);
    sending = repository.sendMessage(actor, { conversationId: created.conversation.id, body: "This cannot continue without the guardian" }).then(() => ({}), (error: unknown) => ({ error }));
    await waitForMessagingCondition(async () => (await pool.query<{ waiting: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting", [restrictionPid])).rows[0].waiting, "The send must wait for the supervising membership update");
    await restriction.query("COMMIT");
    const result = await sending;
    assert(result.error instanceof MessagingError);
    assert.equal(result.error.code, "NOT_AUTHORIZED");
    await assert.rejects(repository.getConversation(actor, created.conversation.id), (error: unknown) => error instanceof MessagingError && error.code === "NOT_AUTHORIZED");
    assert.deepEqual(await repository.getUnreadCounts(actor), { unreadMessages: "0", unreadConversations: "0" });
    const messages = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [created.conversation.id]);
    assert.equal(messages.rows[0].count, 1);
  } finally {
    await restriction.query("ROLLBACK");
    await sending;
    restriction.release();
  }
});

for (const deleting of ["actor", "recipient"] as const) {
  test("an authorized send precedes a waiting " + deleting + " account deletion without losing historical authorship", { timeout: 15_000 }, async (t) => {
    const { pool } = await messagingFixture(t);
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const created = await createMessagingRepository(pool).createConversation(actor, { tutorUserId: tutor.userId, subject: "Deletion ordering", initialMessage: "Original history" });
    const entered = deferred();
    const resume = deferred();
    let intercepted = false;
    let sendingPid: number | undefined;
    const checkedPool = observeQueries(pool, async (text, _result, client) => {
      if (!intercepted && /FROM\s+messaging_identity\s+i\s+LEFT JOIN/i.test(text)) {
        intercepted = true;
        sendingPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        entered.resolve();
        await resume.promise;
      }
    });
    const sending = createMessagingRepository(checkedPool).sendMessage(actor, { conversationId: created.conversation.id, body: "Authorized before account deletion" }).then((value) => ({ value }), (error: unknown) => ({ error }));
    const deletion = await pool.connect();
    let deletingQuery: Promise<{ rowCount?: number | null; error?: unknown }> | undefined;
    t.after(() => resume.resolve());
    try {
      await entered.promise;
      assert(sendingPid);
      const deletionPid = (await deletion.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await deletion.query("BEGIN");
      const target = deleting === "actor" ? student : tutor;
      deletingQuery = deletion.query('DELETE FROM "user" WHERE id=$1', [target.userId]).then((result) => ({ rowCount: result.rowCount }), (error: unknown) => ({ error }));
      await waitForMessagingCondition(async () => (await pool.query<{ waiting: boolean }>("SELECT $1=ANY(pg_blocking_pids($2)) AS waiting", [sendingPid, deletionPid])).rows[0].waiting, "Account deletion must wait for the authorized transaction's user lock");
      resume.resolve();
      assert("value" in await sending, "The earlier authorized send must commit successfully");
      const deleted = await deletingQuery;
      assert.equal(deleted.error, undefined);
      assert.equal(deleted.rowCount, 1);
      await deletion.query("COMMIT");
      const history = await pool.query<{ count: number; last: string }>('SELECT count(*)::int AS count,max(sequence)::text AS last FROM message WHERE "conversationId"=$1', [created.conversation.id]);
      assert.deepEqual(history.rows, [{ count: 2, last: "2" }]);
      const identity = await pool.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1', [target.identityId]);
      assert.deepEqual(identity.rows, [{ userId: null }]);
    } finally {
      resume.resolve();
      await sending;
      await deletingQuery;
      await deletion.query("ROLLBACK");
      deletion.release();
    }
  });
}
