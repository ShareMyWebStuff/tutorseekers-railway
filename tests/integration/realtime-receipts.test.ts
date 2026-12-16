import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import type { Logger } from "../../realtime/src/logger.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { isConversationReceiptsChanged, isReceiptPreference, type ConversationReceiptsChanged, type ReceiptPreference } from "../../shared/realtime/receipt-events.js";
import type { ClientToServerEvents, ServerToClientEvents } from "../../shared/realtime/index.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { cleanupBrowserFixture } from "../browser/browser-test-cleanup.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
type Client = { socket: Socket<ServerToClientEvents, ClientToServerEvents>; userId: string; receipts: ConversationReceiptsChanged[]; preferences: ReceiptPreference[]; readPositions: unknown[]; messages: number; unread: number };

test("real PostgreSQL receipt notifications enforce current policy, commit boundaries and private recipient isolation", { timeout: 60000 }, async (t) => {
  const fixture = await messagingFixture(undefined, { maxConnections: 12 });
  const resources: { name: string; run(): unknown | Promise<unknown> }[] = [];
  t.after(() => cleanupBrowserFixture([...resources].reverse().concat([{ name: "receipt PostgreSQL schema", run: () => fixture.close() }])));
  const student = await seedMessagingMember(fixture.pool);
  const tutor = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const stranger = await seedMessagingMember(fixture.pool, { role: "admin" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const repository = createMessagingRepository(fixture.pool), privacy = createAccountPrivacyRepository(fixture.pool);
  const conversationId = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional receipt notification isolation", initialMessage: "A committed fictional body.", clientMessageId: randomUUID() })).conversation.id;
  const seen = new Set<string>();
  const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: fixture.connectionString, REALTIME_ALLOWED_ORIGINS: origin,
    REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const service = createRealtimeServer(config, logger, { notificationListenerFactory: (options) => createNotificationListener({ ...options,
    onNotification(notification) { const event = parseDatabaseRealtimeNotification(notification.channel, notification.payload); if (event.ok) { seen.add(event.event.eventId); if (seen.size > 256) seen.delete(seen.values().next().value!); } options.onNotification(notification); } }) });
  resources.push({ name: "receipt realtime service", run: () => service.close() });
  await service.listen();
  await waitForMessagingCondition(() => service.notifications.listener.isListening(), "The receipt listener did not subscribe.");
  const clients: Client[] = [];
  const connect = async (member: MessagingMemberFixture) => {
    const address = service.httpServer.address(); assert(address && typeof address !== "string");
    const ticket = createRealtimeTicket();
    await fixture.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Client["socket"] = io(`http://127.0.0.1:${address.port}`, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket } });
    const value: Client = { socket, userId: member.userId, receipts: [], preferences: [], readPositions: [], messages: 0, unread: 0 };
    socket.on("conversation:receipts-changed", (event) => { assert(isConversationReceiptsChanged(event)); value.receipts.push(event); });
    socket.on("receipts:preference", (event) => { assert(isReceiptPreference(event)); value.preferences.push(event); });
    socket.on("conversation:read-position-changed", (event) => value.readPositions.push(event));
    socket.on("message:created", () => { value.messages++; }); socket.on("message:unread-count-changed", () => { value.unread++; });
    resources.push({ name: "receipt authenticated socket", run: () => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("The receipt socket did not authenticate.")), 3000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish(), failed = (error: Error) => finish(error);
      socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    clients.push(value); return value;
  };
  const anotherSession = async (member: MessagingMemberFixture) => {
    const extra = { ...member, sessionId: randomUUID() };
    await fixture.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [extra.sessionId, randomUUID(), member.userId]);
    return extra;
  };
  const senders = [await connect(student), await connect(await anotherSession(student))];
  const recipients = [await connect(tutor), await connect(await anotherSession(tutor))];
  const outsider = await connect(stranger);
  const ping = async () => { await Promise.all(clients.filter((value) => value.socket.connected).map((value) => value.socket.timeout(3000).emitWithAck("system:ping"))); };
  const drain = async () => {
    const barrier = await publishRealtimeEvent(fixture.pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    await waitForMessagingCondition(() => seen.has(barrier.eventId) && service.notifications.dispatcher.getDiagnostics().active === 0 && service.notifications.dispatcher.getDiagnostics().pending === 0 && !service.notifications.dispatcher.getDiagnostics().reconciling && service.presence.getDiagnostics().activeLookups === 0 && service.presence.getDiagnostics().pending === 0,
      "The committed receipt notification barrier did not settle.");
    await ping();
  };
  const clear = () => { for (const value of clients) { value.receipts.length = 0; value.preferences.length = 0; value.readPositions.length = 0; value.messages = 0; value.unread = 0; } };
  const signal = () => publishRealtimeEvent(fixture.pool, { type: "message.receipts_changed", conversationId, userId: tutor.userId });
  const insertCoverage = async (client: Pick<typeof fixture.pool, "query">) => client.query(`INSERT INTO conversation_receipt ("conversationId","identityId","policyGeneration","deliveredRanges")
    SELECT id,$2,"receiptPolicyGeneration",int8multirange(int8range(1,2,'[)')) FROM conversation WHERE id=$1
    ON CONFLICT ("conversationId","identityId") DO UPDATE SET "policyGeneration"=excluded."policyGeneration","deliveredRanges"=excluded."deliveredRanges"`, [conversationId, tutor.identityId]);
  await drain(); clear();

  await t.test("default connections publish no new own receipt preference and no unproved delivery", async () => {
    await signal(); await drain();
    assert(clients.every((value) => value.preferences.length === 0 && value.receipts.length === 0));
  });
  await t.test("a rolled-back receipt and notification are never visible", async () => {
    const client = await fixture.pool.connect();
    try { await client.query("BEGIN"); await insertCoverage(client); const event = await publishRealtimeEvent(client, { type: "message.receipts_changed", conversationId, userId: tutor.userId }); await client.query("ROLLBACK"); await drain(); assert(!seen.has(event.eventId)); }
    finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS total FROM conversation_receipt")).rows[0].total, 0);
    assert(clients.every((value) => value.receipts.length === 0));
  });
  await t.test("committed eligible coverage targets both sender sessions and no recipient or outsider", async () => {
    clear(); const client = await fixture.pool.connect();
    try { await client.query("BEGIN"); await insertCoverage(client); await publishRealtimeEvent(client, { type: "message.receipts_changed", conversationId, userId: tutor.userId }); await client.query("COMMIT"); }
    finally { client.release(); }
    await drain();
    for (const value of senders) assert.deepEqual(value.receipts, [{ version: 1, conversationId, reset: false }]);
    for (const value of [...recipients, outsider]) assert.deepEqual(value.receipts, []);
    assert(clients.every((value) => value.messages === 0 && value.unread === 0));
  });
  await t.test("duplicate metadata signals do not write receipts, unread positions or conversation activity", async () => {
    clear();
    const before = (await fixture.pool.query('SELECT row_to_json(c)::text AS value FROM conversation c WHERE id=$1', [conversationId])).rows[0].value;
    await signal(); await signal(); await drain();
    const after = (await fixture.pool.query('SELECT row_to_json(c)::text AS value FROM conversation c WHERE id=$1', [conversationId])).rows[0].value;
    assert.equal(after, before); assert(clients.every((value) => value.messages === 0 && value.unread === 0));
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS total FROM conversation_receipt")).rows[0].total, 1);
  });
  await t.test("consent changes reset peers and update only the owner's authenticated devices", async () => {
    clear(); const previous = await privacy.getV2(tutorActor);
    await privacy.updateV2(tutorActor, { version: previous.version, sendReadReceipts: true }); await drain();
    for (const value of senders) { assert(value.receipts.some((event) => event.reset && event.conversationId === null)); assert.equal(value.preferences.length, 0); }
    for (const value of recipients) { assert(value.preferences.some((event) => event.sendReadReceipts)); assert.equal(value.receipts.length, 0); }
    assert.equal(outsider.preferences.length + outsider.receipts.length, 0);
    assert(clients.every((value) => value.messages === 0 && value.unread === 0));
  });
  await t.test("legacy private reading never publishes a public receipt or another user's read cursor", async () => {
    clear(); await repository.advanceReadPosition(tutorActor, { conversationId, sequence: "1" }); await drain();
    assert(senders.every((value) => value.readPositions.length === 0 && value.receipts.length === 0 && value.unread === 0));
    assert(recipients.every((value) => value.readPositions.length > 0));
    assert.equal((await fixture.pool.query('SELECT "readRanges"::text AS ranges FROM conversation_receipt WHERE "conversationId"=$1', [conversationId])).rows[0].ranges, "{}");
  });
  await t.test("block and restore retire prior coverage even where private read access generation is unchanged", async () => {
    clear(); await repository.blockUser(studentActor, tutor.userId); await drain();
    assert(senders.every((value) => value.receipts.some((event) => event.reset)));
    clear(); await signal(); await drain(); assert(clients.every((value) => value.receipts.length === 0));
    await repository.unblockUser(studentActor, tutor.userId); await drain(); clear();
    await signal(); await drain(); assert(clients.every((value) => value.receipts.length === 0));
    const privateScope = (await fixture.pool.query('SELECT "readAccessGeneration"::text AS generation FROM conversation_participant WHERE "conversationId"=$1', [conversationId])).rows;
    assert(privateScope.every((value) => value.generation === "0"));
  });
  await t.test("fresh current-policy coverage can notify again without reauthenticating or changing message order", async () => {
    clear(); await insertCoverage(fixture.pool); await signal(); await drain();
    assert(senders.every((value) => value.receipts.some((event) => !event.reset && event.conversationId === conversationId)));
    assert(recipients.every((value) => value.receipts.length === 0)); assert.equal(outsider.receipts.length, 0);
    assert.equal((await fixture.pool.query('SELECT sequence::text FROM message WHERE "conversationId"=$1', [conversationId])).rows[0].sequence, "1");
    assert.equal(service.connections.getUserConnectionCount(student.userId), 2); assert.equal(service.connections.getUserConnectionCount(tutor.userId), 2);
  });
});
