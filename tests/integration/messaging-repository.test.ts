import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import type { TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../messaging-test-helpers.js";

const denied = (operation: Promise<unknown>) => assert.rejects(operation, (error: unknown) => error instanceof MessagingError && (error.code === "NOT_AUTHORIZED" || error.code === "AUTHENTICATION_REQUIRED"));
const invalid = (operation: Promise<unknown>) => assert.rejects(operation, (error: unknown) => error instanceof MessagingError && error.code === "INVALID_INPUT");

test("real PostgreSQL messaging repositories, authorisation, read positions and concurrent writes", { timeout: 120_000 }, async (t) => {
  const environment = await messagingFixture(t);
  const { pool } = environment;
  const repository = createMessagingRepository(pool);
  const members = {
    tutorA: await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }),
    tutorB: await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }),
    unverifiedTutor: await seedMessagingMember(pool, { role: "tutor" }),
    studentA: await seedMessagingMember(pool),
    studentB: await seedMessagingMember(pool),
    childA: await seedMessagingMember(pool, { ageCategory: "under_18" }),
    childB: await seedMessagingMember(pool, { ageCategory: "under_18" }),
    guardianA: await seedMessagingMember(pool, { role: "parent_guardian" }),
    guardianB: await seedMessagingMember(pool, { role: "parent_guardian" }),
    unrelatedGuardian: await seedMessagingMember(pool, { role: "parent_guardian" }),
    admin: await seedMessagingMember(pool, { role: "admin" }),
    suspended: await seedMessagingMember(pool, { messagingStatus: "suspended" }),
    unknown: await seedMessagingMember(pool, { ageCategory: "unknown" }),
    missing: await seedMessagingMember(pool, { noProfile: true }),
  };
  const actors = Object.fromEntries(await Promise.all(Object.entries(members).map(async ([name, member]) => [name, await messagingActorFor(member)]))) as Record<keyof typeof members, TrustedMessagingActor>;
  await linkGuardian(pool, members.guardianA, members.childA);
  await linkGuardian(pool, members.guardianB, members.childB);
  const direct = (actor: TrustedMessagingActor, tutorUserId = members.tutorA.userId, extra: { clientMessageId?: string; subject?: string; initialMessage?: string } = {}) => repository.createConversation(actor, { subject: "Tutoring enquiry", initialMessage: "An initial plain-text enquiry", tutorUserId, ...extra });

  await t.test("current database eligibility and the actor boundary enforce the initial initiation matrix", async () => {
    const allowedStudent = await direct(actors.studentA);
    const allowedGuardian = await direct(actors.guardianA);
    assert.equal(allowedStudent.conversation.conversationType, "direct");
    assert.equal(allowedGuardian.conversation.conversationType, "direct");
    for (const [actor, recipient] of [
      [actors.studentA, members.unverifiedTutor.userId], [actors.studentA, members.studentB.userId],
      [actors.tutorA, members.studentA.userId], [actors.tutorA, members.guardianA.userId],
      [actors.tutorA, members.tutorB.userId], [actors.guardianA, members.guardianB.userId],
      [actors.childA, members.tutorA.userId], [actors.admin, members.tutorA.userId],
      [actors.suspended, members.tutorA.userId], [actors.unknown, members.tutorA.userId],
      [actors.missing, members.tutorA.userId],
    ] as const) await denied(direct(actor, recipient));
    await denied(direct({} as TrustedMessagingActor));
    await denied(repository.getConversation(actors.studentB, allowedStudent.conversation.id));
    await denied(repository.listMessages(actors.admin, { conversationId: allowedStudent.conversation.id }));
    await denied(repository.advanceReadPosition(actors.studentB, { conversationId: allowedStudent.conversation.id, sequence: "1" }));
    const reply = await repository.sendMessage(actors.tutorA, { conversationId: allowedStudent.conversation.id, body: "A permitted tutor reply" });
    assert.equal(reply.message.senderUserId, members.tutorA.userId);
    const suspendedSession = await messagingActorFor(members.suspended);
    await denied(repository.sendMessage(suspendedSession, { conversationId: allowedStudent.conversation.id, body: "Not a participant" }));
  });

  await t.test("subjects, Unicode and multiline plain text retain their intended content", async () => {
    const body = "  Hello 🙂\n第二行\nA final line  ";
    const created = await direct(actors.studentA, members.tutorA.userId, { subject: "  Maths   support  ", initialMessage: body });
    assert.equal(created.conversation.subject, "Maths   support");
    assert.equal(created.message.body, body);
    assert.equal(created.message.sequence, "1");
    assert(Number.isFinite(Date.parse(created.message.createdAt)));
    for (const subject of ["", " \t\n", "x".repeat(151)]) await invalid(direct(actors.studentA, members.tutorA.userId, { subject }));
    for (const initialMessage of ["", " \t\n", "x".repeat(10_001)]) await invalid(direct(actors.studentA, members.tutorA.userId, { initialMessage }));
  });

  await t.test("supervision requires both membership and a current verified guardian relationship", async () => {
    const supervised = await repository.createConversation(actors.childA, {
      subject: "Supervised tutoring", initialMessage: "A supervised enquiry", tutorUserId: members.tutorA.userId,
      studentUserId: members.childA.userId, guardianUserId: members.guardianA.userId,
    });
    assert.equal(supervised.conversation.conversationType, "supervised");
    await repository.getConversation(actors.guardianA, supervised.conversation.id);
    await denied(repository.getConversation(actors.unrelatedGuardian, supervised.conversation.id));
    await denied(repository.getConversation(actors.guardianB, supervised.conversation.id));
    await repository.sendMessage(actors.tutorA, { conversationId: supervised.conversation.id, body: "A supervised tutor reply" });
    await denied(repository.createConversation(actors.guardianA, {
      subject: "Unrelated student", initialMessage: "Not permitted", tutorUserId: members.tutorA.userId,
      studentUserId: members.childB.userId, guardianUserId: members.guardianA.userId,
    }));
    const pendingGuardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    await linkGuardian(pool, pendingGuardian, members.childB, "pending");
    await denied(repository.createConversation(await messagingActorFor(pendingGuardian), {
      subject: "Pending supervision", initialMessage: "Not permitted", tutorUserId: members.tutorA.userId,
      studentUserId: members.childB.userId, guardianUserId: pendingGuardian.userId,
    }));
    const guardianStarted = await repository.createConversation(actors.guardianB, {
      subject: "Guardian-led tutoring", initialMessage: "An authorised supervised enquiry", tutorUserId: members.tutorA.userId,
      studentUserId: members.childB.userId, guardianUserId: members.guardianB.userId,
    });
    await repository.getConversation(actors.childB, guardianStarted.conversation.id);
  });

  await t.test("read cursors and unread messages remain independent across participants and devices", async (readState) => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const studentActor = await messagingActorFor(student);
    const tutorActor = await messagingActorFor(tutor);
    const created = await direct(studentActor, tutor.userId);
    const id = created.conversation.id;
    assert.equal(await repository.getConversationUnreadCount(studentActor, id), "0");
    assert.equal(await repository.getConversationUnreadCount(tutorActor, id), "1");
    await repository.sendMessage(tutorActor, { conversationId: id, body: "Reply one" });
    await repository.sendMessage(studentActor, { conversationId: id, body: "Another outgoing message" });
    assert.equal(await repository.getConversationUnreadCount(studentActor, id), "1", "Sending must not mark earlier incoming messages read");
    assert.equal(await repository.getConversationUnreadCount(tutorActor, id), "2");
    await repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "2" });
    await repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "1" });
    assert.equal(await repository.getConversationUnreadCount(studentActor, id), "0");
    assert.equal(await repository.getConversationUnreadCount(tutorActor, id), "2");
    const another = await direct(studentActor, tutor.userId);
    await repository.sendMessage(tutorActor, { conversationId: another.conversation.id, body: "An unread second conversation" });
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "1", unreadConversations: "1" });
    assert.deepEqual(await repository.getUnreadCounts(tutorActor), { unreadMessages: "3", unreadConversations: "2" });
    const newest = await repository.sendMessage(tutorActor, { conversationId: id, body: "Reply two" });
    await Promise.all([repository.advanceReadPosition(studentActor, { conversationId: id, sequence: newest.message.sequence }), repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "2" })]);
    await invalid(repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "99999" }));
    const secondSession = randomUUID();
    await pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`, [secondSession, randomUUID(), student.userId]);
    const secondActor = await messagingActorFor({ userId: student.userId, sessionId: secondSession });
    const reconnectPool = new Pool({ connectionString: environment.connectionString, max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
    readState.after(() => reconnectPool.end());
    const reconnected = createMessagingRepository(reconnectPool);
    assert.equal(await reconnected.advanceReadPosition(secondActor, { conversationId: id, sequence: "1" }), newest.message.sequence);
    await pool.query(`DELETE FROM session WHERE id=$1`, [student.sessionId]);
    await denied(repository.getConversation(studentActor, id));
    assert.equal(await reconnected.getConversationUnreadCount(secondActor, id), "0");
  });

  await t.test("supervising guardians own a separate read cursor and personal archiving preserves unread counts", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child);
    const guardianActor = await messagingActorFor(guardian);
    const tutorActor = await messagingActorFor(tutor);
    const created = await repository.createConversation(childActor, { subject: "Supervised read state", initialMessage: "A child enquiry", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId });
    await repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "A tutor reply for both readers" });
    await repository.advanceReadPosition(childActor, { conversationId: created.conversation.id, sequence: "2" });
    assert.equal(await repository.getConversationUnreadCount(childActor, created.conversation.id), "0");
    assert.equal(await repository.getConversationUnreadCount(guardianActor, created.conversation.id), "2");
    await repository.archiveConversation(guardianActor, { conversationId: created.conversation.id, archived: true });
    assert.equal((await repository.listConversations(guardianActor)).items.length, 0);
    assert.deepEqual(await repository.getUnreadCounts(guardianActor), { unreadMessages: "2", unreadConversations: "1" });
    await repository.getConversation(guardianActor, created.conversation.id);
    await repository.archiveConversation(guardianActor, { conversationId: created.conversation.id, archived: false });
    assert.equal((await repository.listConversations(guardianActor)).items.length, 1);
  });

  await t.test("parallel writes allocate unique ordered sequences and idempotency is scoped to the sender", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const otherActor = await messagingActorFor(tutor);
    const first = await direct(actor, tutor.userId);
    const id = first.conversation.id;
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => repository.sendMessage(index % 2 ? actor : otherActor, { conversationId: id, body: `Concurrent synthetic message ${index}`, clientMessageId: randomUUID() })));
    assert.deepEqual(results.map((result) => BigInt(result.message.sequence)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0), Array.from({ length: 12 }, (_, index) => BigInt(index + 2)));
    const clientMessageId = randomUUID();
    const identical = await Promise.all(Array.from({ length: 6 }, () => repository.sendMessage(actor, { conversationId: id, body: "The same logical submission", clientMessageId })));
    assert.equal(new Set(identical.map((result) => result.message.id)).size, 1);
    assert.equal(identical.filter((result) => !result.idempotent).length, 1);
    await assert.rejects(repository.sendMessage(actor, { conversationId: id, body: "A conflicting reused key", clientMessageId }), (error: unknown) => error instanceof MessagingError && error.code === "IDEMPOTENCY_CONFLICT");
    const second = await direct(actor, tutor.userId);
    await assert.rejects(repository.sendMessage(actor, { conversationId: second.conversation.id, body: "The same logical submission", clientMessageId }), (error: unknown) => error instanceof MessagingError && error.code === "IDEMPOTENCY_CONFLICT" && !error.message.includes(id));
    const permittedOtherSender = await repository.sendMessage(otherActor, { conversationId: id, body: "Another sender can use that UUID independently", clientMessageId });
    assert.notEqual(permittedOtherSender.message.id, identical[0].message.id);
    const latest = await repository.listMessages(actor, { conversationId: id, limit: 5 });
    assert.equal(latest.items.length, 5);
    assert(latest.nextCursor);
    const older = await repository.listMessages(actor, { conversationId: id, limit: 5, beforeSequence: latest.nextCursor });
    assert(older.items.every((message) => BigInt(message.sequence) < BigInt(latest.nextCursor!)));
    assert.equal(new Set([...latest.items, ...older.items].map((message) => message.id)).size, 10);
  });

  await t.test("parallel initial conversation retries create one conversation and conflicting intent leaves no orphan", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const clientMessageId = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => direct(actor, tutor.userId, { clientMessageId })));
    assert.equal(new Set(results.map((result) => result.conversation.id)).size, 1);
    assert.equal(new Set(results.map((result) => result.message.id)).size, 1);
    assert.equal(results.filter((result) => !result.idempotent).length, 1);
    await assert.rejects(direct(actor, tutor.userId, { clientMessageId, subject: "Conflicting initial intent" }), (error: unknown) => error instanceof MessagingError && error.code === "IDEMPOTENCY_CONFLICT");
    const persisted = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM conversation WHERE "createdByIdentityId"=$1`, [student.identityId]);
    assert.equal(persisted.rows[0].count, "1");
  });

  await t.test("conversation keyset cursors retain microsecond precision and UUID ordering", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const created = await Promise.all(Array.from({ length: 6 }, () => direct(actor, tutor.userId)));
    const ids = created.map((value) => value.conversation.id);
    // Synthetic metadata is fixture-only; the production repository gets these
    // timestamps from the immutable latest message trigger.
    await pool.query(`UPDATE conversation SET "lastMessageAt"='2026-01-01T00:00:00.123456Z'::timestamptz WHERE id=ANY($1::uuid[])`, [ids.slice(0, 3)]);
    await pool.query(`UPDATE conversation SET "lastMessageAt"='2026-01-01T00:00:00.123455Z'::timestamptz WHERE id=ANY($1::uuid[])`, [ids.slice(3)]);
    const seen: string[] = [];
    let cursor: Awaited<ReturnType<typeof repository.listConversations>>["nextCursor"] = null;
    do {
      const page = await repository.listConversations(actor, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(seen.length, 6);
    assert.equal(new Set(seen).size, 6);
    const expected = (await pool.query<{ id: string }>(`SELECT id FROM conversation WHERE id=ANY($1::uuid[]) ORDER BY "lastMessageAt" DESC,id DESC`, [ids])).rows.map((row) => row.id);
    assert.deepEqual(seen, expected);
  });

  await t.test("bigint sequences remain exact decimal strings beyond JavaScript's safe integer range", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const created = await direct(actor, tutor.userId);
    await pool.query(`UPDATE conversation SET "nextMessageSequence"=9007199254740993 WHERE id=$1`, [created.conversation.id]);
    const sent = await repository.sendMessage(actor, { conversationId: created.conversation.id, body: "An exact large sequence" });
    assert.equal(sent.message.sequence, "9007199254740993");
    assert.equal(await repository.advanceReadPosition(actor, { conversationId: created.conversation.id, sequence: sent.message.sequence }), "9007199254740993");
  });

  await t.test("blocks stop both directions of direct sending while retaining authorised history", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const studentActor = await messagingActorFor(student);
    const tutorActor = await messagingActorFor(tutor);
    const created = await direct(studentActor, tutor.userId);
    await repository.blockUser(tutorActor, student.userId);
    await repository.blockUser(tutorActor, student.userId);
    assert.equal((await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2`, [tutor.identityId, student.identityId])).rows[0].count, "1");
    await denied(direct(studentActor, tutor.userId));
    await denied(repository.sendMessage(studentActor, { conversationId: created.conversation.id, body: "Blocked outgoing" }));
    await denied(repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "Blocked reply" }));
    assert.equal((await repository.listMessages(studentActor, { conversationId: created.conversation.id })).items.length, 1);
    await repository.unblockUser(tutorActor, student.userId);
    await repository.sendMessage(studentActor, { conversationId: created.conversation.id, body: "Contact restored by explicit unblock" });
  });

  await t.test("guardian revocation, blocks and removed supervision agree across read, list and unread access", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const relationshipId = await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child);
    const guardianActor = await messagingActorFor(guardian);
    const tutorActor = await messagingActorFor(tutor);
    const created = await repository.createConversation(childActor, { subject: "Current supervision", initialMessage: "A supervised enquiry", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId });
    await repository.blockUser(guardianActor, tutor.userId);
    for (const actor of [childActor, guardianActor, tutorActor]) {
      await denied(repository.getConversation(actor, created.conversation.id));
      await denied(repository.listMessages(actor, { conversationId: created.conversation.id }));
      assert.deepEqual(await repository.getUnreadCounts(actor), { unreadMessages: "0", unreadConversations: "0" });
      assert.equal((await repository.listConversations(actor)).items.length, 0);
    }
    await repository.unblockUser(guardianActor, tutor.userId);
    await pool.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE id=$1`, [relationshipId]);
    await denied(repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "Cannot continue unsupervised" }));
    await denied(repository.getConversation(childActor, created.conversation.id));
    assert.equal((await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM message WHERE "conversationId"=$1`, [created.conversation.id])).rows[0].count, "1");
  });

  await t.test("removing the only supervisor and reaching adulthood never silently downgrade supervised history", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child);
    const guardianActor = await messagingActorFor(guardian);
    const tutorActor = await messagingActorFor(tutor);
    const input = { subject: "Preserved supervision", initialMessage: "Guardian-authored evidence", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId };
    const removed = await repository.createConversation(guardianActor, input);
    await pool.query(`UPDATE conversation_participant SET status='removed',"leftAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2`, [removed.conversation.id, guardian.identityId]);
    await denied(repository.sendMessage(tutorActor, { conversationId: removed.conversation.id, body: "No private continuation" }));
    await denied(repository.getConversation(childActor, removed.conversation.id));
    await denied(repository.getConversation(guardianActor, removed.conversation.id));
    const author = await pool.query<{ senderIdentityId: string }>(`SELECT "senderIdentityId" FROM message WHERE "conversationId"=$1`, [removed.conversation.id]);
    assert.deepEqual(author.rows, [{ senderIdentityId: guardian.identityId }]);
    const transition = await repository.createConversation(childActor, input);
    await pool.query(`UPDATE messaging_profile SET "ageCategory"='adult' WHERE "userId"=$1`, [child.userId]);
    await denied(repository.getConversation(childActor, transition.conversation.id));
    await denied(repository.sendMessage(tutorActor, { conversationId: transition.conversation.id, body: "No automatic adult conversion" }));
    assert.equal((await pool.query<{ conversationType: string }>(`SELECT "conversationType" FROM conversation WHERE id=$1`, [transition.conversation.id])).rows[0].conversationType, "supervised");
  });

  await t.test("account changes, conversation status and deleted accounts preserve data without retaining access", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const tutorActor = await messagingActorFor(tutor);
    const created = await direct(actor, tutor.userId);
    await pool.query(`UPDATE conversation SET status='closed' WHERE id=$1`, [created.conversation.id]);
    await repository.listMessages(actor, { conversationId: created.conversation.id });
    await denied(repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "Closed conversation" }));
    await pool.query(`UPDATE conversation SET status='restricted' WHERE id=$1`, [created.conversation.id]);
    await denied(repository.getConversation(actor, created.conversation.id));
    assert.deepEqual(await repository.getUnreadCounts(actor), { unreadMessages: "0", unreadConversations: "0" });
    await pool.query(`UPDATE conversation SET status='active' WHERE id=$1`, [created.conversation.id]);
    await pool.query(`UPDATE messaging_profile SET "messagingStatus"='suspended' WHERE "userId"=$1`, [tutor.userId]);
    await denied(repository.getConversation(actor, created.conversation.id));
    await pool.query(`UPDATE messaging_profile SET "messagingStatus"='enabled' WHERE "userId"=$1`, [tutor.userId]);
    await pool.query(`UPDATE "user" SET banned=true,"banExpires"=clock_timestamp()+interval '1 hour' WHERE id=$1`, [tutor.userId]);
    await denied(repository.sendMessage(actor, { conversationId: created.conversation.id, body: "A banned recipient" }));
    await pool.query(`UPDATE "user" SET "banExpires"=clock_timestamp()-interval '1 second' WHERE id=$1`, [tutor.userId]);
    await repository.getConversation(actor, created.conversation.id);
    await pool.query(`DELETE FROM "user" WHERE id=$1`, [tutor.userId]);
    await denied(repository.getConversation(actor, created.conversation.id));
    const preserved = await pool.query<{ userId: string | null; participants: number; messages: number }>(`SELECT i."userId",(SELECT count(*)::int FROM conversation_participant WHERE "conversationId"=$1) AS participants,(SELECT count(*)::int FROM message WHERE "conversationId"=$1) AS messages FROM messaging_identity i WHERE i.id=$2`, [created.conversation.id, tutor.identityId]);
    assert.deepEqual(preserved.rows, [{ userId: null, participants: 2, messages: 1 }]);
  });

  await t.test("concurrent account suspension and guardian revocation cannot win authorisation after they commit", async () => {
    const student = await seedMessagingMember(pool);
    const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await messagingActorFor(student);
    const created = await direct(actor, tutor.userId);
    const restriction = await pool.connect();
    try {
      const pid = (await restriction.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await restriction.query("BEGIN");
      await restriction.query(`UPDATE "user" SET banned=true WHERE id=$1`, [student.userId]);
      const sending = repository.sendMessage(actor, { conversationId: created.conversation.id, body: "Must not pass a committed ban" });
      const outcome = sending.then(() => "sent", (error: unknown) => error);
      await waitForMessagingCondition(async () => (await pool.query<{ blocked: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked", [pid])).rows[0].blocked, "The send did not wait for authoritative account locks.");
      await restriction.query("COMMIT");
      assert(await outcome instanceof MessagingError);
    } finally { await restriction.query("ROLLBACK"); restriction.release(); }
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const relationshipId = await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child);
    const supervised = await repository.createConversation(childActor, { subject: "Concurrent safeguarding", initialMessage: "A supervised enquiry", tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId });
    const revocation = await pool.connect();
    try {
      const pid = (await revocation.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await revocation.query("BEGIN");
      await revocation.query(`UPDATE guardian_student SET status='revoked',"revokedAt"=clock_timestamp() WHERE id=$1`, [relationshipId]);
      const outcome = repository.sendMessage(childActor, { conversationId: supervised.conversation.id, body: "Must not pass committed revocation" }).then(() => "sent", (error: unknown) => error);
      await waitForMessagingCondition(async () => (await pool.query<{ blocked: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked", [pid])).rows[0].blocked, "The send did not wait for current guardian relationship locks.");
      await revocation.query("COMMIT");
      assert(await outcome instanceof MessagingError);
    } finally { await revocation.query("ROLLBACK"); revocation.release(); }
  });

  await t.test("a failed initial insert rolls back its conversation, membership and allocator metadata", async () => {
    await pool.query(`CREATE FUNCTION messaging_test_reject_initial() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.body='Controlled initial failure' THEN RAISE EXCEPTION 'Controlled fixture failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER messaging_test_reject_initial BEFORE INSERT ON message FOR EACH ROW EXECUTE FUNCTION messaging_test_reject_initial()`);
    const before = (await pool.query<{ conversations: string; participants: string; messages: string }>(`SELECT (SELECT count(*)::text FROM conversation) AS conversations,(SELECT count(*)::text FROM conversation_participant) AS participants,(SELECT count(*)::text FROM message) AS messages`)).rows[0];
    try {
      await assert.rejects(direct(actors.studentA, members.tutorA.userId, { initialMessage: "Controlled initial failure" }), (error: unknown) => error instanceof MessagingError && !error.message.includes("Controlled"));
      const after = (await pool.query<typeof before>(`SELECT (SELECT count(*)::text FROM conversation) AS conversations,(SELECT count(*)::text FROM conversation_participant) AS participants,(SELECT count(*)::text FROM message) AS messages`)).rows[0];
      assert.deepEqual(after, before);
    } finally {
      await pool.query("DROP TRIGGER messaging_test_reject_initial ON message");
      await pool.query("DROP FUNCTION messaging_test_reject_initial()");
    }
  });
});
