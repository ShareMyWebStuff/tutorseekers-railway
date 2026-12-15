import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store.js";
import type { Logger } from "../../realtime/src/logger.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
type BrowserSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

test("committed messaging signals privately reconcile authoritative unread totals across real authenticated connections", { timeout: 120_000 }, async (t) => {
  // Reuse the existing exact-name, loopback-only database and random-schema
  // safeguards. This suite never falls back to application DATABASE_URL.
  const environment = await messagingFixture(undefined, { maxConnections: 12 });
  const { pool } = environment;
  const resources: (() => Promise<unknown> | void)[] = [];
  t.after(async () => {
    try { for (const close of resources.reverse()) await close(); }
    finally { await environment.close(); }
  });
  const repository = createMessagingRepository(pool);
  const notificationStore = createMessagingNotificationStore(pool);
  const seen = new Map<string, DatabaseRealtimeEvent>();
  const listenerPids: number[] = [];
  let allowListener = true;
  const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: environment.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const service = createRealtimeServer(config, logger, {
    notificationListenerFactory: (options) => createNotificationListener({
      ...options,
      random: () => 0,
      onNotification(notification) {
        const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
        if (parsed.ok) {
          seen.set(parsed.event.eventId, parsed.event);
          if (seen.size > 256) seen.delete(seen.keys().next().value!);
        }
        options.onNotification(notification);
      },
      createClient(settings) {
        const client = new Client({ connectionString: settings.databaseUrl, connectionTimeoutMillis: settings.connectTimeoutMs, query_timeout: settings.connectTimeoutMs + 100 });
        return {
          async connect() {
            if (!allowListener) throw new Error("Controlled isolated listener outage");
            await client.connect();
            listenerPids.push((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid);
          },
          query: (sql) => client.query(sql),
          end: () => client.end(),
          destroy() { client.connection.stream.destroy(); },
          on(event, callback) { client.on(event, callback); },
          off(event, callback) { client.off(event, callback); },
        };
      },
    }),
  });
  resources.push(() => service.close());
  await service.listen();
  await waitForMessagingCondition(() => service.notifications.listener.isListening(), "The real messaging notification listener did not subscribe.");
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  const socketUrl = `http://127.0.0.1:${address.port}`;
  const sockets: BrowserSocket[] = [];
  const connect = async (member: MessagingMemberFixture) => {
    const ticket = createRealtimeTicket();
    await pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: BrowserSocket = io(socketUrl, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket } });
    const received: unknown[] = [];
    socket.on("message:unread-count-changed", (payload) => received.push(payload));
    resources.push(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("The authenticated unread-count test socket did not connect.")), 3_000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish();
      const failed = (error: Error) => finish(error);
      socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    return { socket, received };
  };
  const idle = () => waitForMessagingCondition(() => {
    const state = service.notifications.dispatcher.getDiagnostics();
    return state.active === 0 && state.pending === 0 && !state.reconciling && !state.reconciliationNeeded;
  }, "The bounded messaging dispatcher did not finish its work.");
  const settle = async (eventId: string) => {
    await waitForMessagingCondition(() => seen.has(eventId), "A committed notification did not reach the real listener.");
    await idle();
    await Promise.all(sockets.filter((socket) => socket.connected).map((socket) => socket.timeout(3_000).emitWithAck("system:ping")));
  };
  const barrier = async () => {
    // An authoritative missing-message signal follows previous committed work,
    // allowing negative delivery assertions without arbitrary settling sleeps.
    const event = await publishRealtimeEvent(pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    await settle(event.eventId);
  };
  const settleMessage = async (messageId: string) => {
    await waitForMessagingCondition(() => [...seen.values()].some((event) => event.type === "message.created" && event.messageId === messageId), "A saved message did not publish its committed signal.");
    await barrier();
  };

  const student = await seedMessagingMember(pool);
  const tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const unrelated = await seedMessagingMember(pool, { role: "parent_guardian" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const secondSession = randomUUID();
  await pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [secondSession, randomUUID(), student.userId]);
  const tabs = [await connect(student), await connect(student), await connect({ ...student, sessionId: secondSession })];
  const tutorConnection = await connect(tutor), unrelatedConnection = await connect(unrelated);
  await idle();
  let conversationId = "";
  let replyId = "";
  const replyKey = randomUUID();

  await t.test("new committed messages target application-user rooms, exclude their sender and retain exact authoritative totals", async () => {
    const created = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional live unread fixture", initialMessage: "A tutoring enquiry" });
    conversationId = created.conversation.id;
    await settleMessage(created.message.id);
    const before = tabs.map((tab) => tab.received.length);
    const tutorBefore = tutorConnection.received.length;
    const unrelatedBefore = unrelatedConnection.received.length;
    const reply = await repository.sendMessage(tutorActor, { conversationId, body: "A real persisted tutor reply", clientMessageId: replyKey });
    replyId = reply.message.id;
    await settleMessage(replyId);
    tabs.forEach((tab, index) => { assert.equal(tab.received.length, before[index] + 1); assert.deepEqual(tab.received.at(-1), { version: 1 }); });
    assert.equal(tutorConnection.received.length, tutorBefore);
    assert.equal(unrelatedConnection.received.length, unrelatedBefore);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "1", unreadConversations: "1" });
    assert.deepEqual(await notificationStore.messageCreatedRecipients(conversationId, replyId), [student.userId]);
    assert.notEqual(student.userId, student.identityId, "The fixture must distinguish application IDs from protected messaging IDs.");
  });

  await t.test("one committed read invalidates every reader tab/device without exposing it to other participants", async () => {
    const before = tabs.map((tab) => tab.received.length), tutorBefore = tutorConnection.received.length;
    await repository.advanceReadPosition(studentActor, { conversationId, sequence: "2" });
    await barrier();
    tabs.forEach((tab, index) => assert.equal(tab.received.length, before[index] + 1));
    assert.equal(tutorConnection.received.length, tutorBefore);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "0", unreadConversations: "0" });
    assert.equal(await notificationStore.messageReadRecipient(conversationId, student.userId, "1"), student.userId);
    assert.equal(await notificationStore.messageReadRecipient(conversationId, student.userId, "3"), null);
    const duplicate = await publishRealtimeEvent(pool, { type: "message.read", conversationId, userId: student.userId, sequence: "1" });
    await settle(duplicate.eventId);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "0", unreadConversations: "0" });
    assert.equal(tutorConnection.received.length, tutorBefore);
  });

  await t.test("idempotent writes do not duplicate messages or signals, and rollback emits no invalidation", async () => {
    const before = tabs.map((tab) => tab.received.length);
    const retried = await repository.sendMessage(tutorActor, { conversationId, body: "A real persisted tutor reply", clientMessageId: replyKey });
    assert(retried.idempotent);
    const transaction = await pool.connect();
    try {
      await transaction.query("BEGIN");
      await transaction.query('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=$1', [conversationId]);
      const inserted = await transaction.query<{ id: string }>('INSERT INTO message ("conversationId","senderIdentityId",sequence,body) VALUES ($1,$2,3,$3) RETURNING id', [conversationId, tutor.identityId, "Rolled-back fictional message"]);
      await publishRealtimeEvent(transaction, { type: "message.created", conversationId, messageId: inserted.rows[0].id });
      await transaction.query("ROLLBACK");
    } finally { transaction.release(); }
    await barrier();
    tabs.forEach((tab, index) => assert.equal(tab.received.length, before[index]));
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [conversationId])).rows[0].count, 2);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "0", unreadConversations: "0" });
  });

  await t.test("a genuinely new reply restores archives before the private count invalidation is observed", async () => {
    await repository.archiveConversation(studentActor, { conversationId });
    const before = tabs.map((tab) => tab.received.length);
    const reply = await repository.sendMessage(tutorActor, { conversationId, body: "A new reply restores the active inbox", clientMessageId: randomUUID() });
    await settleMessage(reply.message.id);
    tabs.forEach((tab, index) => assert.equal(tab.received.length, before[index] + 1));
    assert.equal((await repository.getConversation(studentActor, conversationId)).archivedAt, null);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "1", unreadConversations: "1" });
  });

  await t.test("supervised replies notify only the eligible child and verified guardian, with independent read invalidations", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" });
    const guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian);
    const childConnection = await connect(child), guardianConnection = await connect(guardian);
    const created = await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Supervised live fixture", initialMessage: "An authorized supervised enquiry" });
    await settleMessage(created.message.id);
    const childBefore = childConnection.received.length, guardianBefore = guardianConnection.received.length, unrelatedBefore = unrelatedConnection.received.length;
    const reply = await repository.sendMessage(tutorActor, { conversationId: created.conversation.id, body: "A supervised tutor reply" });
    await settleMessage(reply.message.id);
    assert.equal(childConnection.received.length, childBefore + 1);
    assert.equal(guardianConnection.received.length, guardianBefore + 1);
    assert.equal(unrelatedConnection.received.length, unrelatedBefore);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(created.conversation.id, reply.message.id), [child.userId, guardian.userId].sort());
    await repository.advanceReadPosition(childActor, { conversationId: created.conversation.id, sequence: "2" });
    await barrier();
    assert.equal(guardianConnection.received.length, guardianBefore + 1, "A student's read progress must remain private to their own sessions.");
    assert.deepEqual(await repository.getUnreadCounts(childActor), { unreadMessages: "0", unreadConversations: "0" });
    assert.deepEqual(await repository.getUnreadCounts(guardianActor), { unreadMessages: "2", unreadConversations: "1" });
    for (const restriction of ["block", "membership", "conversation"] as const) {
      const before = [childConnection.received.length, guardianConnection.received.length];
      if (restriction === "block") await repository.blockUser(childActor, tutor.userId);
      else if (restriction === "membership") await pool.query('UPDATE conversation_participant SET status=$1 WHERE "conversationId"=$2 AND "identityId"=$3', ["restricted", created.conversation.id, guardian.identityId]);
      else await pool.query('UPDATE conversation SET status=$1 WHERE id=$2', ["restricted", created.conversation.id]);
      await barrier();
      assert(childConnection.received.length > before[0]);
      assert(guardianConnection.received.length > before[1]);
      assert.equal(unrelatedConnection.received.length, unrelatedBefore);
      assert.deepEqual(await repository.getUnreadCounts(guardianActor), { unreadMessages: "0", unreadConversations: "0" });
      const restricted = guardianConnection.received.length;
      if (restriction === "block") await repository.unblockUser(childActor, tutor.userId);
      else if (restriction === "membership") await pool.query('UPDATE conversation_participant SET status=$1 WHERE "conversationId"=$2 AND "identityId"=$3', ["active", created.conversation.id, guardian.identityId]);
      else await pool.query('UPDATE conversation SET status=$1 WHERE id=$2', ["active", created.conversation.id]);
      await barrier();
      assert(guardianConnection.received.length > restricted);
      assert.deepEqual(await repository.getUnreadCounts(guardianActor), { unreadMessages: "2", unreadConversations: "1" });
    }
    const beforeRevocation = [childConnection.received.length, guardianConnection.received.length];
    await pool.query('UPDATE guardian_student SET status=$1,"revokedAt"=clock_timestamp() WHERE "guardianIdentityId"=$2 AND "studentIdentityId"=$3', ["revoked", guardian.identityId, child.identityId]);
    await barrier();
    assert(childConnection.received.length > beforeRevocation[0]);
    assert(guardianConnection.received.length > beforeRevocation[1]);
    assert.equal(unrelatedConnection.received.length, unrelatedBefore);
    assert.deepEqual(await repository.getUnreadCounts(guardianActor), { unreadMessages: "0", unreadConversations: "0" });
    assert.deepEqual(await notificationStore.messageCreatedRecipients(created.conversation.id, reply.message.id), []);
    assert.equal(await notificationStore.messageReadRecipient(created.conversation.id, child.userId, "2"), null);
  });

  await t.test("missing, mismatched and currently inaccessible records cannot select a private recipient", async () => {
    assert.deepEqual(await notificationStore.messageCreatedRecipients("invalid", replyId), []);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(randomUUID(), replyId), []);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(conversationId, randomUUID()), []);
    assert.equal(await notificationStore.messageReadRecipient(conversationId, unrelated.userId, "1"), null);
    assert.equal(await notificationStore.messageReadRecipient(conversationId, student.userId, "9223372036854775808"), null);
    await pool.query('UPDATE conversation SET status=$1 WHERE id=$2', ["restricted", conversationId]);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(conversationId, replyId), []);
    assert.equal(await notificationStore.messageReadRecipient(conversationId, student.userId, "1"), null);
    await pool.query('UPDATE conversation SET status=$1 WHERE id=$2', ["active", conversationId]);
    const other = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Isolated access fixture", initialMessage: "A separate enquiry" });
    await settleMessage(other.message.id);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(conversationId, other.message.id), []);
    await pool.query('UPDATE conversation_participant SET status=$1 WHERE "conversationId"=$2 AND "identityId"=$3', ["removed", other.conversation.id, student.identityId]);
    assert.deepEqual(await notificationStore.messageCreatedRecipients(other.conversation.id, other.message.id), []);
  });

  await t.test("listener recovery reconciles missed unread changes while authenticated sockets stay connected", async () => {
    await barrier();
    const before = tabs.map((tab) => tab.received.length), connectionsBefore = listenerPids.length;
    allowListener = false;
    await pool.query("SELECT pg_terminate_backend($1)", [listenerPids.at(-1)]);
    await waitForMessagingCondition(() => !service.notifications.listener.isListening(), "The isolated listener did not observe its disconnection.");
    const saved = await repository.sendMessage(tutorActor, { conversationId, body: "A message committed during a listener-only outage" });
    assert(sockets.every((socket) => socket.connected));
    tabs.forEach((tab, index) => assert.equal(tab.received.length, before[index]));
    allowListener = true;
    await waitForMessagingCondition(() => listenerPids.length > connectionsBefore && service.notifications.listener.isListening(), "The real PostgreSQL listener did not recover.", 10_000);
    await waitForMessagingCondition(() => tabs.every((tab, index) => tab.received.length > before[index]), "Recovered listener did not invalidate connected members' unread totals.");
    assert(sockets.every((socket) => socket.connected));
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "2", unreadConversations: "1" });
    assert(![...seen.values()].some((event) => event.type === "message.created" && event.messageId === saved.message.id), "Recovery must refetch state rather than invent a durable notification replay.");
  });

  await t.test("unread refresh limits remain independent of exhausted inbox capacity and retain fixed rows", async () => {
    const views = createMessagingViews(pool);
    assert((await views.rateLimit(studentActor, "browse", 1)).allowed);
    assert.equal((await views.rateLimit(studentActor, "browse", 1)).allowed, false);
    assert((await views.rateLimit(studentActor, "unread", 2)).allowed);
    assert((await views.rateLimit(studentActor, "unread", 2)).allowed);
    const limited = await views.rateLimit(studentActor, "unread", 2);
    assert.equal(limited.allowed, false);
    assert(limited.retryAfter > 0 && limited.retryAfter <= 60);
    assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM messaging_api_rate_limit WHERE "userId"=$1', [student.userId])).rows[0].count, 2);
    await assert.rejects(pool.query('INSERT INTO messaging_api_rate_limit ("userId",action,"windowExpiresAt","requestCount") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\',1)', [student.userId, "unbounded-new-action"]), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "23514");
  });

  await t.test("messaging eligibility changes invalidate affected counts without unrelated private activity or reconnects", async () => {
    await barrier();
    const before = tabs.map((tab) => tab.received.length), unrelatedBefore = unrelatedConnection.received.length;
    await pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["restricted", tutor.userId]);
    await barrier();
    tabs.forEach((tab, index) => assert(tab.received.length > before[index]));
    assert.equal(unrelatedConnection.received.length, unrelatedBefore);
    assert(sockets.every((socket) => socket.connected));
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "0", unreadConversations: "0" });
    const restricted = tabs.map((tab) => tab.received.length);
    await pool.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["enabled", tutor.userId]);
    await barrier();
    tabs.forEach((tab, index) => assert(tab.received.length > restricted[index]));
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "2", unreadConversations: "1" });
    const restored = tabs.map((tab) => tab.received.length);
    const transaction = await pool.connect();
    try {
      await transaction.query("BEGIN");
      await transaction.query('UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', ["restricted", tutor.userId]);
      await transaction.query("ROLLBACK");
    } finally { transaction.release(); }
    await pool.query('UPDATE messaging_profile SET "messagingStatus"="messagingStatus","updatedAt"=clock_timestamp() WHERE "userId"=$1', [tutor.userId]);
    await repository.archiveConversation(studentActor, { conversationId });
    await repository.archiveConversation(studentActor, { conversationId, archived: false });
    await barrier();
    tabs.forEach((tab, index) => assert.equal(tab.received.length, restored[index], "Rolled-back or harmless changes must not create unread invalidations."));
  });

  await t.test("account deletion captures affected counterparts before protected identities are unlinked", async () => {
    const departing = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const departingActor = await messagingActorFor(departing);
    const created = await repository.createConversation(studentActor, { tutorUserId: departing.userId, subject: "Deleted account fixture", initialMessage: "A separate tutoring enquiry" });
    const reply = await repository.sendMessage(departingActor, { conversationId: created.conversation.id, body: "A message preceding deletion" });
    await settleMessage(reply.message.id);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "3", unreadConversations: "2" });
    const before = tabs.map((tab) => tab.received.length), unrelatedBefore = unrelatedConnection.received.length;
    await pool.query('DELETE FROM "user" WHERE id=$1', [departing.userId]);
    await barrier();
    tabs.forEach((tab, index) => assert(tab.received.length > before[index]));
    assert.equal(unrelatedConnection.received.length, unrelatedBefore);
    assert.deepEqual(await repository.getUnreadCounts(studentActor), { unreadMessages: "2", unreadConversations: "1" });
  });

  await t.test("recipient queries need only documented identifier and policy columns, never private content or writes", async () => {
    const role = `unread_reader_${randomUUID().replaceAll("-", "")}`;
    assert.match(role, /^unread_reader_[a-f0-9]{32}$/);
    await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
    const client = await pool.connect();
    try {
      await pool.query(`GRANT USAGE ON SCHEMA "${environment.schema}" TO "${role}"`);
      for (const grant of [
        'SELECT (id,role,banned,"banExpires") ON "user"',
        'SELECT (id,"conversationId","senderIdentityId",sequence) ON message',
        'SELECT (id,status,"conversationType","createdByIdentityId") ON conversation',
        'SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence") ON conversation_participant',
        'SELECT (id,"userId") ON messaging_identity',
        'SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile',
        'SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt") ON guardian_student',
        'SELECT ("blockerIdentityId","blockedIdentityId") ON user_block',
      ]) await pool.query(`GRANT ${grant} TO "${role}"`);
      await client.query(`SET ROLE "${role}"`);
      const restricted = createMessagingNotificationStore(client);
      assert.deepEqual(await restricted.messageCreatedRecipients(conversationId, replyId), [student.userId]);
      assert.equal(await restricted.messageReadRecipient(conversationId, student.userId, "2"), student.userId);
      for (const sql of ['SELECT body FROM message LIMIT 1', 'SELECT subject FROM conversation LIMIT 1', 'SELECT email FROM "user" LIMIT 1', 'DELETE FROM message WHERE false']) {
        await assert.rejects(client.query(sql), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501");
      }
    } finally {
      await client.query("RESET ROLE");
      client.release();
      await pool.query(`DROP OWNED BY "${role}"`);
      await pool.query(`DROP ROLE "${role}"`);
    }
  });
});
