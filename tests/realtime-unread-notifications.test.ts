import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { QueryResult, QueryResultRow } from "pg";
import type { Socket } from "socket.io-client";
import type { ClientToServerEvents, ServerToClientEvents, UnreadCountChanged } from "../shared/realtime/index.js";
import type { ConnectionManager } from "../realtime/src/connections/connection-manager.js";
import { invalidateConnectedUnreadCounts } from "../realtime/src/notifications/handlers.js";
import { conversationAccessSql } from "../shared/server/messaging-access-sql.js";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher.js";
import { createMessagingNotificationStore, type MessagingNotificationStore } from "../realtime/src/notifications/messaging-store.js";
import type { Queryable } from "../realtime/src/auth/store.js";
import { TestAuthenticationStore } from "./realtime-helpers.js";
import { connectClient, protocolBarrier, startConnectionHarness, waitFor } from "./realtime-connections-helpers.js";

const noRecipients: MessagingNotificationStore = { messageCreatedRecipients: async () => [], messageReadRecipient: async () => null, messageCreatedState: async () => null, messageReadState: async () => null, archiveRecipient: async () => null, conversationCapabilityRecipients: async () => [] };

test("created messages invalidate only resolved application users across tabs and never expose the database envelope", async (t) => {
  const conversationId = randomUUID(), messageId = randomUUID();
  const lookups: string[][] = [];
  const store = Object.assign(new TestAuthenticationStore(), { messaging: { ...noRecipients, messageCreatedState: async (conversation: string, message: string) => { lookups.push([conversation, message]); return { conversationId: conversation, messageId: message, sequence: "1", senderUserId: "sender", participantUserIds: ["sender", "student", "guardian", "offline"] }; } } });
  const { service, client } = await startConnectionHarness(t, { store });
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().reconciliations > 0, "Initial reconciliation did not finish.");
  const browsers = [client({ userId: "student", sessionId: "student-tab" }), client({ userId: "student", sessionId: "student-device" }), client({ userId: "guardian", sessionId: "guardian-tab" }), client({ userId: "sender", sessionId: "sender-tab" }), client({ userId: "unrelated", sessionId: "unrelated-tab" })];
  await Promise.all(browsers.map(connectClient));
  const received: UnreadCountChanged[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => browser.on("message:unread-count-changed", (payload) => received[index].push(payload)));
  const event = createDatabaseRealtimeEvent({ type: "message.created", conversationId, messageId });
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  assert(service.notifications.dispatcher.dispatch(event));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 1, "The created signal was not handled.");
  await protocolBarrier(browsers);
  assert.deepEqual(lookups, [[conversationId, messageId]]);
  assert.deepEqual(received, [[{ version: 1 }], [{ version: 1 }], [{ version: 1 }], [], []]);
  assert(browsers.every((browser) => browser.connected), "An offline recipient must not affect connected peers.");
});

test("missing or mismatched authoritative records cannot route created/read invalidations", async (t) => {
  const store = Object.assign(new TestAuthenticationStore(), { messaging: noRecipients });
  const { service, client } = await startConnectionHarness(t, { store });
  const browser = client(); await connectClient(browser);
  const received: unknown[] = []; browser.onAny((name, payload) => received.push([name, payload]));
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  assert(service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.created", conversationId: randomUUID(), messageId: randomUUID() })));
  assert(service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.read", conversationId: randomUUID(), userId: "trusted-user", sequence: "1" })));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 2, "Empty lookups were not handled.");
  await protocolBarrier([browser]); assert.deepEqual(received, []);
});

test("delayed and duplicate read signals refresh only the reader's sessions using the current database decision", async (t) => {
  const lookups: string[][] = [];
  const store = Object.assign(new TestAuthenticationStore(), { messaging: { ...noRecipients, messageReadState: async (conversation: string, user: string, sequence: string) => { lookups.push([conversation, user, sequence]); return user === "reader" && BigInt(sequence) <= BigInt(10) ? { conversationId: conversation, userId: "reader", sequence: "10" } : null; } } });
  const { service, client } = await startConnectionHarness(t, { store });
  const browsers = [client({ userId: "reader", sessionId: "reader-one" }), client({ userId: "reader", sessionId: "reader-two" }), client({ userId: "tutor", sessionId: "tutor-one" })];
  await Promise.all(browsers.map(connectClient));
  const received: unknown[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => browser.on("message:unread-count-changed", (payload) => received[index].push(payload)));
  const conversationId = randomUUID();
  const event = createDatabaseRealtimeEvent({ type: "message.read", conversationId, userId: "reader", sequence: "2" });
  for (let index = 0; index < 2; index++) {
    const before = service.notifications.dispatcher.getDiagnostics().processed;
    assert(service.notifications.dispatcher.dispatch(event));
    await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 1, "A read invalidation was not handled.");
  }
  await protocolBarrier(browsers);
  assert.deepEqual(lookups, [[conversationId, "reader", "2"], [conversationId, "reader", "2"]]);
  assert.deepEqual(received, [[{ version: 1 }, { version: 1 }], [{ version: 1 }, { version: 1 }], []]);
});

test("listener resubscription validates sessions before invalidating each remaining trusted user room", async (t) => {
  const store = Object.assign(new TestAuthenticationStore(), { messaging: noRecipients });
  const { service, client } = await startConnectionHarness(t, { store });
  const browsers = [client({ userId: "reader", sessionId: "reader-one" }), client({ userId: "reader", sessionId: "reader-two" }), client({ userId: "revoked", sessionId: "revoked-session" })];
  await Promise.all(browsers.map(connectClient));
  const received: unknown[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => browser.on("message:unread-count-changed", (payload) => received[index].push(payload)));
  await service.notifications.listener.stop();
  store.sessions.delete("revoked-session");
  const before = service.notifications.dispatcher.getDiagnostics().reconciliations;
  service.notifications.listener.start();
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().reconciliations === before + 1, "Recovery reconciliation did not finish.");
  await waitFor(() => !browsers[2].connected, "The revoked session survived recovery validation.");
  await protocolBarrier(browsers.slice(0, 2));
  assert.deepEqual(received, [[{ version: 1 }], [{ version: 1 }], []]);
});

test("the messaging lookup binds only identifiers and rejects malformed identifiers/cursors before querying", async () => {
  const queries: { sql: string; values?: unknown[] }[] = [];
  const database: Queryable = { async query<Row extends QueryResultRow>(sql: string, values?: unknown[]) { queries.push({ sql, values }); return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] } as QueryResult<Row>; } };
  const store = createMessagingNotificationStore(database);
  assert.deepEqual(await store.messageCreatedRecipients("invalid", randomUUID()), []);
  for (const cursor of ["-1", "01", "1.5", "9223372036854775808"]) assert.equal(await store.messageReadRecipient(randomUUID(), "member", cursor), null);
  assert.equal(queries.length, 0);
  const conversation = randomUUID(), message = randomUUID();
  await store.messageCreatedRecipients(conversation, message);
  await store.messageReadRecipient(conversation, "member", "9007199254740993");
  assert.deepEqual(queries.map((query) => query.values), [[conversation, message], [conversation, "member", "9007199254740993"]]);
  for (const query of queries) assert.doesNotMatch(query.sql, /\bm\.body\b|c\.subject|\bemail\b|\btoken\b/i);
  assert.throws(() => conversationAccessSql({ userAlias: 'recipient; DELETE FROM "user"' }));
});

test("recovery yields after a bounded user batch and stops before sending any later batch", async () => {
  let stopping = false;
  let snapshots = 0;
  const deliveries: string[] = [];
  const connections: Pick<ConnectionManager, "emitToUser" | "getConnectedUserIds"> = {
    getConnectedUserIds: () => { snapshots++; return Array.from({ length: 251 }, (_, index) => `member-${index}`); },
    emitToUser: (userId, event, ...args) => { if (event === "message:unread-count-changed") { assert.deepEqual(args, [{ version: 1 }]); deliveries.push(userId); } else { assert.equal(event, "conversation:changed"); assert.deepEqual(args, [{ version: 1, conversationId: null }]); } return 1; },
  };
  const recovering = invalidateConnectedUnreadCounts(connections, () => stopping);
  assert.equal(deliveries.length, 100, "The first batch must yield before processing further users.");
  stopping = true;
  await recovering;
  assert.equal(snapshots, 1);
  assert.equal(deliveries.length, 100);
  await invalidateConnectedUnreadCounts(connections, () => true);
  assert.equal(deliveries.length, 100);
});

function typedUnreadContract(manager: ConnectionManager, browser: Socket<ServerToClientEvents, ClientToServerEvents>) {
  manager.emitToUser("member", "message:unread-count-changed", { version: 1 });
  // @ts-expect-error production event names remain closed
  manager.emitToUser("member", "invented:event", { version: 1 });
  // @ts-expect-error unread invalidation versions are exact
  manager.emitToUser("member", "message:unread-count-changed", { version: 2 });
  // @ts-expect-error private message metadata is not part of the browser payload
  manager.emitToUser("member", "message:unread-count-changed", { version: 1, conversationId: "private" });
  // @ts-expect-error browsers cannot initiate an unread invalidation
  browser.emit("message:unread-count-changed", { version: 1 });
  browser.emit("system:ping", (response) => { const success: true = response.success; void success; });
}
void typedUnreadContract;
