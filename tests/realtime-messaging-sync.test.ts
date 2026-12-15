import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { QueryResult, QueryResultRow } from "pg";
import { isConversationChangedEvent, isConversationReadPositionChangedEvent, isMessageCreatedEvent } from "../shared/realtime/messaging-events.js";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher.js";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events.js";
import { createMessagingNotificationStore, type MessagingNotificationStore } from "../realtime/src/notifications/messaging-store.js";
import type { Queryable } from "../realtime/src/auth/store.js";
import { TestAuthenticationStore } from "./realtime-helpers.js";
import { connectClient, protocolBarrier, startConnectionHarness, waitFor } from "./realtime-connections-helpers.js";

const emptyStore: MessagingNotificationStore = { messageCreatedState: async () => null, messageReadState: async () => null, archiveRecipient: async () => null, conversationCapabilityRecipients: async () => [], messageCreatedRecipients: async () => [], messageReadRecipient: async () => null };

test("browser messaging contracts reject malformed, noncanonical and private extra fields", () => {
  const conversationId = randomUUID(), messageId = randomUUID();
  const created = { version: 1, conversationId, messageId, sequence: "9223372036854775807" };
  const read = { version: 1, conversationId, sequence: "9007199254740993" };
  assert(isMessageCreatedEvent(created));
  assert(isConversationReadPositionChangedEvent(read));
  assert(isConversationChangedEvent({ version: 1, conversationId }));
  assert(isConversationChangedEvent({ version: 1, conversationId: null }));
  for (const sequence of [0, "0", "01", "-1", "1.5", "1e3", "9223372036854775808", "9".repeat(100)]) {
    assert.equal(isMessageCreatedEvent({ ...created, sequence }), false);
    assert.equal(isConversationReadPositionChangedEvent({ ...read, sequence }), false);
  }
  for (const value of [null, [], {}, { ...created, version: 2 }, { ...created, conversationId: "invalid" }, { ...created, messageId: "invalid" }, { ...created, body: "private" }, Object.assign(Object.create({ inherited: true }), created)]) assert.equal(isMessageCreatedEvent(value), false);
  assert.equal(isConversationReadPositionChangedEvent({ ...read, userId: "private-reader" }), false);
  for (const value of [{ version: 1 }, { version: 1, conversationId: "invalid" }, { version: 1, conversationId, archived: true }]) assert.equal(isConversationChangedEvent(value), false);
});

test("the internal archive notification is exact and cannot carry personal archive state or private content", () => {
  const archive = createDatabaseRealtimeEvent({ type: "conversation.archive_changed", conversationId: randomUUID(), userId: "member" });
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(archive)), { ok: true, event: archive });
  for (const extra of [{ archived: true }, { body: "private" }, { sequence: "1" }]) assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify({ ...archive, ...extra })), { ok: false, reason: "invalid_event" });
});

test("one authoritative created lookup delivers live events to sender devices and unread events only to recipients", async (t) => {
  const conversationId = randomUUID(), messageId = randomUUID();
  let lookups = 0;
  const store = Object.assign(new TestAuthenticationStore(), { messaging: { ...emptyStore,
    messageCreatedState: async () => { lookups++; return { conversationId, messageId, sequence: "9007199254740993", senderUserId: "sender", participantUserIds: ["sender", "recipient", "offline"] }; },
    messageCreatedRecipients: async () => { throw new Error("A redundant recipient query must not be used."); },
  } });
  const { service, client } = await startConnectionHarness(t, { store });
  const browsers = [client({ userId: "sender", sessionId: "sender-one" }), client({ userId: "sender", sessionId: "sender-two" }), client({ userId: "recipient", sessionId: "recipient-one" }), client({ userId: "unrelated", sessionId: "unrelated-one" })];
  await Promise.all(browsers.map(connectClient));
  const live: unknown[][] = browsers.map(() => []), unread: unknown[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => { browser.on("message:created", (payload) => live[index].push(payload)); browser.on("message:unread-count-changed", (payload) => unread[index].push(payload)); });
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.created", conversationId, messageId }));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 1, "The created event was not handled.");
  await protocolBarrier(browsers);
  const payload = { version: 1, conversationId, messageId, sequence: "9007199254740993" };
  assert.deepEqual(live, [[payload], [payload], [payload], []]);
  assert.deepEqual(unread, [[], [], [{ version: 1 }], []]);
  assert.equal(lookups, 1);
});

test("read and archive synchronization stays in the affected user's room and forwards the authoritative newer cursor", async (t) => {
  const conversationId = randomUUID();
  const store = Object.assign(new TestAuthenticationStore(), { messaging: { ...emptyStore,
    messageReadState: async () => ({ conversationId, userId: "reader", sequence: "9223372036854775807" }), archiveRecipient: async () => "reader",
  } });
  const { service, client } = await startConnectionHarness(t, { store });
  const browsers = [client({ userId: "reader", sessionId: "reader-one" }), client({ userId: "reader", sessionId: "reader-two" }), client({ userId: "other", sessionId: "other-one" })];
  await Promise.all(browsers.map(connectClient));
  const read: unknown[][] = browsers.map(() => []), archive: unknown[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => { browser.on("conversation:read-position-changed", (payload) => read[index].push(payload)); browser.on("conversation:changed", (payload) => archive[index].push(payload)); });
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.read", conversationId, userId: "reader", sequence: "1" }));
  service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "conversation.archive_changed", conversationId, userId: "reader" }));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 2, "Private state signals were not handled.");
  await protocolBarrier(browsers);
  const position = { version: 1, conversationId, sequence: "9223372036854775807" };
  assert.deepEqual(read, [[position], [position], []]);
  assert.deepEqual(archive, [[{ version: 1, conversationId }], [{ version: 1, conversationId }], []]);
});

test("the richer created store projects sender/participants/sequence with one bounded content-free query", async () => {
  const conversationId = randomUUID(), messageId = randomUUID();
  const queries: { sql: string; values?: unknown[] }[] = [];
  const database: Queryable = { async query<Row extends QueryResultRow>(sql: string, values?: unknown[]) {
    queries.push({ sql, values });
    return { command: "SELECT", rowCount: 2, oid: 0, fields: [], rows: ["sender", "recipient"].map((userId) => ({ conversationId, messageId, sequence: "9007199254740993", senderUserId: "sender", userId })) } as unknown as QueryResult<Row>;
  } };
  const store = createMessagingNotificationStore(database);
  assert.deepEqual(await store.messageCreatedState(conversationId, messageId), { conversationId, messageId, sequence: "9007199254740993", senderUserId: "sender", participantUserIds: ["sender", "recipient"] });
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].values, [conversationId, messageId]);
  assert.doesNotMatch(queries[0].sql, /\bm\.body\b|c\.subject|\bemail\b|\btoken\b/i);
});
