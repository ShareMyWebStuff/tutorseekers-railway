import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, type Pool } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../../shared/realtime/database-events.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

type Membership = { identityId: string; archivedAt: string | null; lastReadSequence: string; lastReadAt: string | null; status: string; leftAt: string | null };
const memberships = async (pool: Pool, id: string) => (await pool.query<Membership>('SELECT "identityId","archivedAt"::text,"lastReadSequence"::text,"lastReadAt"::text,status,"leftAt"::text FROM conversation_participant WHERE "conversationId"=$1 ORDER BY "identityId"', [id])).rows;
const readPositions = (rows: readonly Membership[]) => rows.map(({ identityId, lastReadSequence, lastReadAt }) => ({ identityId, lastReadSequence, lastReadAt }));
const metadata = async (pool: Pool, id: string) => (await pool.query('SELECT "nextMessageSequence"::text,"updatedAt"::text,"lastMessageAt"::text,(SELECT count(*)::text FROM message WHERE "conversationId"=$1) AS messages FROM conversation WHERE id=$1', [id])).rows[0];
const outcome = <Value>(operation: Promise<Value>) => operation.then((value) => ({ value }), (error: unknown) => ({ error }));

test("genuine messages restore personal archives transactionally without changing permissions or read progress", { timeout: 120_000 }, async (t) => {
  const environment = await messagingFixture(t);
  const { pool } = environment;
  const repository = createMessagingRepository(pool);
  const views = createMessagingViews(pool);
  const received: DatabaseRealtimeEvent[] = [];
  const barriers = new Set<string>();
  const barrierChannel = `archive_barrier_${randomUUID().replaceAll("-", "")}`;
  const listener = new Client({ connectionString: environment.connectionString, connectionTimeoutMillis: 2_000 });
  listener.on("error", () => undefined);
  listener.on("notification", (notification) => {
    if (notification.channel === barrierChannel && notification.payload) { barriers.add(notification.payload); return; }
    const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
    if (parsed.ok) received.push(parsed.event);
  });
  await listener.connect();
  t.after(() => listener.end());
  await listener.query(`LISTEN ${realtimeNotificationChannel}`);
  await listener.query(`LISTEN ${barrierChannel}`);
  const synchronize = async () => {
    const token = randomUUID();
    await pool.query("SELECT pg_notify($1,$2)", [barrierChannel, token]);
    await waitForMessagingCondition(() => barriers.has(token), "The notification listener did not reach the committed test barrier.");
  };
  const createdEvents = (id: string) => received.filter((event) => event.type === "message.created" && event.conversationId === id);
  const direct = async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const studentActor = await messagingActorFor(student);
    const tutorActor = await messagingActorFor(tutor);
    const created = await repository.createConversation(studentActor, { subject: "Fictional archive regression", initialMessage: "An initial enquiry", tutorUserId: tutor.userId });
    return { student, tutor, studentActor, tutorActor, id: created.conversation.id };
  };

  for (const archived of ["recipient", "sender", "both"] as const) {
    await t.test(`a genuine reply restores the archived ${archived} to the active inbox`, async () => {
      const members = await direct();
      if (archived !== "sender") await repository.archiveConversation(members.studentActor, { conversationId: members.id });
      if (archived !== "recipient") await repository.archiveConversation(members.tutorActor, { conversationId: members.id });
      const before = await memberships(pool, members.id);
      const senderUnread = await repository.getConversationUnreadCount(members.tutorActor, members.id);
      await repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "A genuinely new tutor reply", clientMessageId: randomUUID() });
      const after = await memberships(pool, members.id);
      assert(after.every((member) => member.archivedAt === null), "A new reply must restore each eligible participant's archived membership.");
      assert.deepEqual(readPositions(after), readPositions(before));
      for (const actor of [members.studentActor, members.tutorActor]) {
        assert((await views.listConversations(actor, { folder: "all", search: "", limit: 10 })).items.some((item) => item.id === members.id));
      }
      assert.equal(await repository.getConversationUnreadCount(members.studentActor, members.id), "1");
      assert.equal(await repository.getConversationUnreadCount(members.tutorActor, members.id), senderUnread);
    });
  }

  await t.test("supervised restoration includes the eligible guardian and preserves three independent cursors", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian), tutorActor = await messagingActorFor(tutor);
    const initial = await repository.createConversation(childActor, { subject: "Supervised archive", initialMessage: "A supervised enquiry", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId });
    const id = initial.conversation.id;
    await repository.sendMessage(tutorActor, { conversationId: id, body: "An earlier tutor reply" });
    await repository.advanceReadPosition(childActor, { conversationId: id, sequence: "2" });
    await repository.advanceReadPosition(guardianActor, { conversationId: id, sequence: "1" });
    await repository.advanceReadPosition(tutorActor, { conversationId: id, sequence: "1" });
    for (const actor of [childActor, guardianActor, tutorActor]) await repository.archiveConversation(actor, { conversationId: id });
    const before = await memberships(pool, id);
    await repository.sendMessage(guardianActor, { conversationId: id, body: "The supervising guardian replies" });
    const after = await memberships(pool, id);
    assert(after.every((member) => member.archivedAt === null));
    assert.deepEqual(readPositions(after), readPositions(before));
    for (const actor of [childActor, guardianActor, tutorActor]) assert((await repository.listConversations(actor)).items.some((item) => item.id === id));
    assert.equal(await repository.getConversationUnreadCount(childActor, id), "1");
    assert.equal(await repository.getConversationUnreadCount(guardianActor, id), "1");
    assert.equal(await repository.getConversationUnreadCount(tutorActor, id), "1");
  });

  await t.test("restoration is confined to the sent conversation and its actual participants", async () => {
    const members = await direct();
    const other = await repository.createConversation(members.studentActor, { subject: "A separate archived enquiry", initialMessage: "An unrelated history", tutorUserId: members.tutor.userId });
    const unrelated = await direct();
    for (const id of [members.id, other.conversation.id]) {
      for (const actor of [members.studentActor, members.tutorActor]) await repository.archiveConversation(actor, { conversationId: id });
    }
    await repository.archiveConversation(unrelated.studentActor, { conversationId: unrelated.id });
    const otherBefore = await memberships(pool, other.conversation.id), unrelatedBefore = await memberships(pool, unrelated.id);
    await repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "Only this conversation becomes active" });
    assert((await memberships(pool, members.id)).every((member) => member.archivedAt === null));
    assert.deepEqual(await memberships(pool, other.conversation.id), otherBefore);
    assert.deepEqual(await memberships(pool, unrelated.id), unrelatedBefore);
  });

  await t.test("idempotent and conflicting retries preserve later archives, metadata and notification count", async () => {
    const members = await direct();
    const input = { conversationId: members.id, body: "An original tutor submission", clientMessageId: randomUUID() };
    const original = await repository.sendMessage(members.tutorActor, input);
    for (const actor of [members.studentActor, members.tutorActor]) await repository.archiveConversation(actor, { conversationId: members.id });
    const before = await memberships(pool, members.id), beforeMetadata = await metadata(pool, members.id);
    await synchronize();
    const eventCount = createdEvents(members.id).length;
    assert.equal(eventCount, 2, "The real listener must observe the initial message and genuine reply before retry assertions.");
    const retried = await repository.sendMessage(members.tutorActor, input);
    assert.equal(retried.idempotent, true);
    assert.deepEqual(retried.message, original.message);
    await assert.rejects(repository.sendMessage(members.tutorActor, { ...input, body: "Conflicting content" }), (error: unknown) => error instanceof MessagingError && error.code === "IDEMPOTENCY_CONFLICT");
    await synchronize();
    assert.deepEqual(await memberships(pool, members.id), before);
    assert.deepEqual(await metadata(pool, members.id), beforeMetadata);
    assert.equal(createdEvents(members.id).length, eventCount);
  });

  await t.test("a real deferred commit failure rolls back message, restoration, metadata and notification", async () => {
    const members = await direct();
    for (const actor of [members.studentActor, members.tutorActor]) await repository.archiveConversation(actor, { conversationId: members.id });
    await pool.query(`CREATE TABLE archive_test_commit_failure ("conversationId" uuid PRIMARY KEY);
      CREATE FUNCTION archive_test_reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS(SELECT 1 FROM archive_test_commit_failure WHERE "conversationId"=NEW."conversationId") THEN RAISE EXCEPTION 'Controlled archive fixture commit failure'; END IF;
        RETURN NULL; END; $$;
      CREATE CONSTRAINT TRIGGER archive_test_commit_failure AFTER INSERT ON message DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION archive_test_reject_commit();`);
    await pool.query('INSERT INTO archive_test_commit_failure ("conversationId") VALUES ($1)', [members.id]);
    const before = await memberships(pool, members.id), beforeMetadata = await metadata(pool, members.id);
    await synchronize();
    const eventCount = createdEvents(members.id).length;
    assert.equal(eventCount, 1, "The real listener must observe the initial committed message before rollback assertions.");
    await assert.rejects(repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "This transaction must roll back", clientMessageId: randomUUID() }), (error: unknown) => error instanceof MessagingError && error.code === "UNAVAILABLE");
    await synchronize();
    assert.deepEqual(await memberships(pool, members.id), before);
    assert.deepEqual(await metadata(pool, members.id), beforeMetadata);
    assert.equal(createdEvents(members.id).length, eventCount);
  });

  await t.test("current safeguarding restrictions never restore or reinstate membership", async (restricted) => {
    for (const change of ["removed", "restricted", "ineligible", "deleted", "blocked", "unrelated"] as const) {
      await restricted.test(change, async () => {
        const members = await direct();
        for (const actor of [members.studentActor, members.tutorActor]) await repository.archiveConversation(actor, { conversationId: members.id });
        if (change === "removed" || change === "restricted") await pool.query('UPDATE conversation_participant SET status=$1 WHERE "conversationId"=$2 AND "identityId"=$3', [change, members.id, members.student.identityId]);
        if (change === "ineligible") await pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["restricted", members.student.userId]);
        if (change === "deleted") await pool.query('DELETE FROM "user" WHERE id=$1', [members.student.userId]);
        if (change === "blocked") await repository.blockUser(members.studentActor, members.tutor.userId);
        const actor = change === "unrelated" ? await messagingActorFor(await seedMessagingMember(pool)) : members.tutorActor;
        const before = await memberships(pool, members.id), beforeMetadata = await metadata(pool, members.id);
        await assert.rejects(repository.sendMessage(actor, { conversationId: members.id, body: "A denied message cannot restore access" }), (error: unknown) => error instanceof MessagingError && error.code === "NOT_AUTHORIZED");
        assert.deepEqual(await memberships(pool, members.id), before);
        assert.deepEqual(await metadata(pool, members.id), beforeMetadata);
      });
    }
    await restricted.test("revoked guardian", async () => {
      const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
      const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
      const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const relationshipId = await linkGuardian(pool, guardian, child);
      const childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian), tutorActor = await messagingActorFor(tutor);
      const initial = await repository.createConversation(childActor, { subject: "Revoked archive", initialMessage: "An initially authorized enquiry", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId });
      for (const actor of [childActor, guardianActor, tutorActor]) await repository.archiveConversation(actor, { conversationId: initial.conversation.id });
      await pool.query('UPDATE guardian_student SET status=$1,"revokedAt"=clock_timestamp() WHERE id=$2', ["revoked", relationshipId]);
      const before = await memberships(pool, initial.conversation.id);
      await assert.rejects(repository.sendMessage(tutorActor, { conversationId: initial.conversation.id, body: "Revoked supervision cannot restore access" }), (error: unknown) => error instanceof MessagingError && error.code === "NOT_AUTHORIZED");
      assert.deepEqual(await memberships(pool, initial.conversation.id), before);
    });
  });

  await t.test("sending restores the sender without reading earlier incoming messages", async () => {
    const members = await direct();
    await repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "Earlier incoming message one" });
    await repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "Earlier incoming message two" });
    await repository.archiveConversation(members.studentActor, { conversationId: members.id });
    const before = await memberships(pool, members.id);
    assert.equal(await repository.getConversationUnreadCount(members.studentActor, members.id), "2");
    await repository.sendMessage(members.studentActor, { conversationId: members.id, body: "A reply does not acknowledge earlier incoming messages" });
    const after = await memberships(pool, members.id);
    assert.equal(after.find((member) => member.identityId === members.student.identityId)?.archivedAt, null);
    assert.deepEqual(readPositions(after), readPositions(before));
    assert.equal(await repository.getConversationUnreadCount(members.studentActor, members.id), "2");
  });

  await pool.query(`CREATE TABLE archive_test_write_gate ("conversationId" uuid PRIMARY KEY,kind text NOT NULL,"lockKey" bigint NOT NULL);
    CREATE FUNCTION archive_test_wait_write() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE gate_key bigint; BEGIN
      SELECT "lockKey" INTO gate_key FROM archive_test_write_gate WHERE "conversationId"=NEW."conversationId" AND kind=TG_ARGV[0];
      IF gate_key IS NOT NULL THEN PERFORM pg_advisory_xact_lock(gate_key); END IF; RETURN NEW; END; $$;
    CREATE TRIGGER zz_archive_test_wait_send BEFORE INSERT ON message FOR EACH ROW EXECUTE FUNCTION archive_test_wait_write('send');
    CREATE TRIGGER zz_archive_test_wait_archive BEFORE UPDATE ON conversation_participant FOR EACH ROW WHEN (NEW."archivedAt" IS NOT NULL) EXECUTE FUNCTION archive_test_wait_write('archive');`);
  for (const winner of ["archive", "send"] as const) {
    await t.test(`the ${winner} transaction winning the shared lock order determines the final personal archive`, async () => {
      const members = await direct();
      if (winner === "send") for (const actor of [members.studentActor, members.tutorActor]) await repository.archiveConversation(actor, { conversationId: members.id });
      const gate = await pool.connect();
      let first: ReturnType<typeof outcome> | undefined, second: ReturnType<typeof outcome> | undefined;
      try {
        const gatePid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const key = String(randomInt(1, 2_147_483_647));
        await pool.query('INSERT INTO archive_test_write_gate ("conversationId",kind,"lockKey") VALUES ($1,$2,$3)', [members.id, winner, key]);
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
        const archive = () => repository.archiveConversation(members.studentActor, { conversationId: members.id });
        const send = () => repository.sendMessage(members.tutorActor, { conversationId: members.id, body: "A real concurrent reply", clientMessageId: randomUUID() });
        first = outcome<unknown>(winner === "archive" ? archive() : send());
        let firstPid: number | undefined;
        await waitForMessagingCondition(async () => { firstPid = (await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [gatePid])).rows[0]?.pid; return firstPid !== undefined; }, "The first operation did not reach its real PostgreSQL write gate.");
        second = outcome<unknown>(winner === "archive" ? send() : archive());
        await waitForMessagingCondition(async () => (await pool.query("SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [firstPid])).rowCount === 1, "The competing operation did not wait on the first operation's authorization locks.");
        await gate.query("COMMIT");
        assert("value" in await first);
        assert("value" in await second);
        const final = await memberships(pool, members.id);
        assert.equal(final.find((member) => member.identityId === members.student.identityId)?.archivedAt !== null, winner === "send", "An archive after the send wins; a send after an earlier archive restores.");
        assert.equal(final.find((member) => member.identityId === members.tutor.identityId)?.archivedAt, null);
      } finally { await gate.query("ROLLBACK"); await first; await second; gate.release(); }
    });
  }
});
