import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store.js";
import { createMessagingApi } from "../../src/lib/messaging/api.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
type Browser = Socket<ServerToClientEvents, ClientToServerEvents>;

test("real committed live messaging, private state events and targeted summary projection", { timeout: 120_000 }, async (t) => {
  const environment = await messagingFixture(undefined);
  const { pool } = environment;
  const cleanup: (() => unknown | Promise<unknown>)[] = [];
  t.after(async () => { try { for (const close of cleanup.reverse()) await close(); } finally { await environment.close(); } });
  const repository = createMessagingRepository(pool), views = createMessagingViews(pool), notifications = createMessagingNotificationStore(pool);
  const seen = new Map<string, DatabaseRealtimeEvent>();
  const service = createRealtimeServer({ ...loadRealtimeConfig({ DATABASE_URL: environment.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_LOG_LEVEL: "error" }), port: 0 }, { debug() {}, info() {}, warn() {}, error() {} }, {
    notificationListenerFactory: (options) => createNotificationListener({ ...options, onNotification(notification) {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (parsed.ok) { seen.set(parsed.event.eventId, parsed.event); if (seen.size > 256) seen.delete(seen.keys().next().value!); }
      options.onNotification(notification);
    } }),
  });
  cleanup.push(() => service.close());
  await service.listen();
  await waitForMessagingCondition(() => service.notifications.listener.isListening(), "The actual live-message listener did not subscribe.");
  const address = service.httpServer.address(); assert(address && typeof address !== "string");
  const connections: { socket: Browser; events: { name: string; payload: unknown }[] }[] = [];
  const connect = async (member: MessagingMemberFixture) => {
    const ticket = createRealtimeTicket();
    await pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Browser = io(`http://127.0.0.1:${address.port}`, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket } });
    const events: { name: string; payload: unknown }[] = [];
    socket.onAny((name, payload) => events.push({ name, payload }));
    cleanup.push(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
    await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("A live-message test socket did not authenticate.")), 3_000); socket.once("connect", () => { clearTimeout(timer); resolve(); }); socket.once("connect_error", (error) => { clearTimeout(timer); reject(error); }); socket.connect(); });
    const connection = { socket, events }; connections.push(connection); return connection;
  };
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(pool);
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), outsiderActor = await messagingActorFor(outsider);
  const studentTabs = [await connect(student), await connect(student)], tutorTab = await connect(tutor), outsiderTab = await connect(outsider);
  const barrier = async () => {
    const marker = await publishRealtimeEvent(pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    await waitForMessagingCondition(() => seen.has(marker.eventId), "The listener did not receive the committed barrier.");
    // User-access notifications also schedule presence lookups and the group
    // unread invalidator. Fence their real queues before ordering socket emits.
    await waitForMessagingCondition(() => {
      const state = service.notifications.dispatcher.getDiagnostics(), presence = service.presence.getDiagnostics(), unread = service.notifications.unread.diagnostics();
      return state.active === 0 && state.pending === 0 && !state.reconciling && !state.reconciliationNeeded
        && presence.activeLookups === 0 && presence.pending === 0
        && unread.pending === 0 && !unread.timer && !unread.active && !unread.recovery;
    }, "Live state, presence and group unread handlers did not finish.");
    await Promise.all(connections.filter((connection) => connection.socket.connected).map((connection) => connection.socket.timeout(3_000).emitWithAck("system:ping")));
  };
  const of = (connection: typeof tutorTab, name: string) => connection.events.filter((event) => event.name === name).map((event) => event.payload);
  const initial = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Maths_100% — Θ", initialMessage: "An initial fictional enquiry", clientMessageId: randomUUID() });
  const id = initial.conversation.id;
  await barrier();

  await t.test("new messages reach all sender/recipient devices with exact persisted IDs and sequence", async () => {
    const beforeLive = connections.map((connection) => of(connection, "message:created").length), beforeUnread = of(tutorTab, "message:unread-count-changed").length;
    const reply = await repository.sendMessage(tutorActor, { conversationId: id, body: "Unicode π, emoji 🧮 and 3 < 5", clientMessageId: randomUUID() });
    await barrier();
    const expected = { version: 1, conversationId: id, messageId: reply.message.id, sequence: "2" };
    for (const connection of [...studentTabs, tutorTab]) assert.deepEqual(of(connection, "message:created").at(-1), expected);
    connections.forEach((connection, index) => assert.equal(of(connection, "message:created").length, beforeLive[index] + (connection === outsiderTab ? 0 : 1)));
    assert.equal(of(tutorTab, "message:unread-count-changed").length, beforeUnread);
    assert.equal(await repository.getConversationUnreadCount(studentActor, id), "1");
    assert.deepEqual((await notifications.messageCreatedState(id, reply.message.id))?.participantUserIds, [student.userId, tutor.userId].sort());
    assert.equal(await notifications.messageCreatedState(randomUUID(), reply.message.id), null);
  });

  await t.test("delayed read events publish the current persisted cursor only to the reader's rooms", async () => {
    const tutorBefore = of(tutorTab, "conversation:read-position-changed").length;
    await repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "2" });
    await publishRealtimeEvent(pool, { type: "message.read", conversationId: id, userId: student.userId, sequence: "1" });
    await barrier();
    for (const connection of studentTabs) assert.deepEqual(of(connection, "conversation:read-position-changed").at(-1), { version: 1, conversationId: id, sequence: "2" });
    assert.equal(of(tutorTab, "conversation:read-position-changed").length, tutorBefore);
    assert.equal(of(outsiderTab, "conversation:read-position-changed").length, 0);
  });

  await t.test("archive/restore emits once per actual change and never exposes another participant's personal decision", async () => {
    const before = studentTabs.map((connection) => of(connection, "conversation:changed").length), tutorBefore = of(tutorTab, "conversation:changed").length;
    await repository.archiveConversation(studentActor, { conversationId: id, archived: true });
    await barrier();
    studentTabs.forEach((connection, index) => { assert.equal(of(connection, "conversation:changed").length, before[index] + 1); assert.deepEqual(of(connection, "conversation:changed").at(-1), { version: 1, conversationId: id }); });
    await repository.archiveConversation(studentActor, { conversationId: id, archived: true });
    await barrier();
    studentTabs.forEach((connection, index) => assert.equal(of(connection, "conversation:changed").length, before[index] + 1));
    await repository.archiveConversation(studentActor, { conversationId: id, archived: false });
    await barrier();
    studentTabs.forEach((connection, index) => assert.equal(of(connection, "conversation:changed").length, before[index] + 2));
    assert.equal(of(tutorTab, "conversation:changed").length, tutorBefore);
    assert.equal(await notifications.archiveRecipient(id, outsider.userId), null);
  });

  await t.test("automatic restoration uses only the created flow and an idempotent retry preserves a later archive", async () => {
    await repository.archiveConversation(studentActor, { conversationId: id }); await barrier();
    const before = studentTabs.map((connection) => of(connection, "conversation:changed").length);
    const input = { conversationId: id, body: "A genuine reply restores an archive", clientMessageId: randomUUID() };
    await repository.sendMessage(tutorActor, input); await barrier();
    assert.equal((await views.getConversation(studentActor, id)).archived, false);
    studentTabs.forEach((connection, index) => assert.equal(of(connection, "conversation:changed").length, before[index]));
    await repository.archiveConversation(studentActor, { conversationId: id }); await barrier();
    const count = studentTabs.map((connection) => connection.events.length);
    assert((await repository.sendMessage(tutorActor, input)).idempotent);
    await barrier();
    studentTabs.forEach((connection, index) => assert.equal(connection.events.length, count[index]));
    assert.equal((await views.getConversation(studentActor, id)).archived, true);
  });

  await t.test("targeted summary uses exact server metadata search, current archive/read state and a persisted sequence fence", async () => {
    const api = createMessagingApi({ getService: async () => ({ actor: studentActor, repository, views }), trustedOrigins: () => [origin] });
    for (const [search, matches] of [["maths_100%", true], ["DISPOSABLE", true], ["100_", false], ["missing subject", false], ["Θ", true]] as const) {
      const response = await api.summary(new Request(`${origin}/api/messaging/conversations/${id}/summary`, { headers: { "X-Messaging-Search": encodeURIComponent(search) } }), id);
      assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.json();
      assert.equal(body.matchesSearch, matches); assert.equal(body.latestSequence, "3"); assert.equal(body.conversation.id, id); assert.equal(body.conversation.archived, true); assert.equal(body.conversation.lastReadSequence, "2");
      assert(!JSON.stringify(body).includes(student.identityId)); assert(!JSON.stringify(body).includes(tutor.identityId));
    }
    const foreign = createMessagingApi({ getService: async () => ({ actor: outsiderActor, repository, views }), trustedOrigins: () => [origin] });
    const denied = await foreign.summary(new Request(`${origin}/api/messaging/conversations/${id}/summary`), id);
    assert.equal(denied.status, 404); assert(!JSON.stringify(await denied.json()).includes("Maths_100%"));
    assert.equal((await api.summary(new Request(`${origin}/api/messaging/conversations/${id}/summary?q=private`), id)).status, 400);
  });

  await t.test("the richer queries and archive lookup work under existing narrow column grants", async () => {
    const role = `live_reader_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
    const client = await pool.connect();
    try {
      await pool.query(`GRANT USAGE ON SCHEMA "${environment.schema}" TO "${role}"`);
      for (const grant of ['SELECT (id,role,banned,"banExpires") ON "user"', 'SELECT (id,"conversationId","senderIdentityId",sequence) ON message', 'SELECT (id,status,"conversationType","createdByIdentityId") ON conversation', 'SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence") ON conversation_participant', 'SELECT (id,"userId") ON messaging_identity', 'SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile', 'SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt") ON guardian_student', 'SELECT ("blockerIdentityId","blockedIdentityId") ON user_block']) await pool.query(`GRANT ${grant} TO "${role}"`);
      await client.query(`SET ROLE "${role}"`);
      const store = createMessagingNotificationStore(client);
      assert.deepEqual((await store.messageCreatedState(id, initial.message.id))?.participantUserIds, [student.userId, tutor.userId].sort());
      assert.equal((await store.messageReadState(id, student.userId, "1"))?.sequence, "2");
      assert.equal(await store.archiveRecipient(id, student.userId), student.userId);
      for (const sql of ['SELECT body FROM message LIMIT 1', 'SELECT subject FROM conversation LIMIT 1', 'SELECT "archivedAt" FROM conversation_participant LIMIT 1', 'DELETE FROM message WHERE false']) await assert.rejects(client.query(sql), (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "42501");
    } finally { await client.query("RESET ROLE"); client.release(); await pool.query(`DROP OWNED BY "${role}"`); await pool.query(`DROP ROLE "${role}"`); }
  });

  await t.test("failed archive commit rolls back both the flag and its notification", async () => {
    await repository.archiveConversation(studentActor, { conversationId: id, archived: false }); await barrier();
    await pool.query(`CREATE TABLE live_archive_failure ("conversationId" uuid PRIMARY KEY);
      CREATE FUNCTION live_archive_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS(SELECT 1 FROM live_archive_failure WHERE "conversationId"=NEW."conversationId") THEN RAISE EXCEPTION 'Controlled live archive commit failure'; END IF; RETURN NULL; END; $$;
      CREATE CONSTRAINT TRIGGER live_archive_fail AFTER UPDATE ON conversation_participant DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD."archivedAt" IS DISTINCT FROM NEW."archivedAt") EXECUTE FUNCTION live_archive_fail();`);
    await pool.query('INSERT INTO live_archive_failure ("conversationId") VALUES ($1)', [id]);
    const before = studentTabs.map((connection) => connection.events.length);
    await assert.rejects(repository.archiveConversation(studentActor, { conversationId: id }));
    await barrier();
    studentTabs.forEach((connection, index) => assert.equal(connection.events.length, before[index]));
    assert.equal((await views.getConversation(studentActor, id)).archived, false);
    await pool.query('DELETE FROM live_archive_failure WHERE "conversationId"=$1', [id]);
  });

  await t.test("supervised live delivery includes the eligible guardian and revocation suppresses subsequent private events", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const relationship = await linkGuardian(pool, guardian, child);
    const childActor = await messagingActorFor(child), guardianActor = await messagingActorFor(guardian);
    const childTab = await connect(child), guardianTab = await connect(guardian);
    const enquiry = await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "A supervised live fixture", initialMessage: "An authorized initial message" });
    await barrier();
    const reply = await repository.sendMessage(tutorActor, { conversationId: enquiry.conversation.id, body: "A supervised reply" }); await barrier();
    for (const connection of [childTab, guardianTab, tutorTab]) assert.deepEqual(of(connection, "message:created").at(-1), { version: 1, conversationId: enquiry.conversation.id, messageId: reply.message.id, sequence: "2" });
    await pool.query('UPDATE guardian_student SET status=$1,"revokedAt"=clock_timestamp() WHERE id=$2', ["revoked", relationship]); await barrier();
    const before = [childTab.events.length, guardianTab.events.length];
    await publishRealtimeEvent(pool, { type: "message.created", conversationId: enquiry.conversation.id, messageId: reply.message.id });
    await publishRealtimeEvent(pool, { type: "message.read", conversationId: enquiry.conversation.id, userId: child.userId, sequence: "1" });
    await publishRealtimeEvent(pool, { type: "conversation.archive_changed", conversationId: enquiry.conversation.id, userId: guardian.userId }); await barrier();
    const newPacketShape = (connection: typeof childTab, offset: number) => JSON.stringify(connection.events.slice(offset).map(event => ({ name: event.name,
      keys: event.payload && typeof event.payload === "object" ? Object.keys(event.payload).sort() : [] })));
    assert.equal(childTab.events.length, before[0], `Unexpected post-revocation child packets: ${newPacketShape(childTab, before[0])}`);
    assert.equal(guardianTab.events.length, before[1], `Unexpected post-revocation guardian packets: ${newPacketShape(guardianTab, before[1])}`);
    await assert.rejects(views.getConversationSummary(guardianActor, enquiry.conversation.id, ""));
  });
});
