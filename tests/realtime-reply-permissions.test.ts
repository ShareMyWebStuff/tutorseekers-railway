import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher.js";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events.js";
import { createMessagingNotificationStore, type MessagingNotificationStore } from "../realtime/src/notifications/messaging-store.js";
import { TestAuthenticationStore } from "./realtime-helpers.js";
import { connectClient, protocolBarrier, startConnectionHarness, waitFor } from "./realtime-connections-helpers.js";

test("capability notifications contain only an exact conversation identifier", () => {
  const event = createDatabaseRealtimeEvent({ type: "conversation.capabilities_changed", conversationId: randomUUID() });
  assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(event)), { ok: true, event });
  for (const fields of [{ blocked: true }, { userId: "member" }, { canReply: false }, { body: "private" }, { conversationId: "invalid" }]) assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify({ ...event, ...fields })).ok, false);
});

test("capability handlers route current readable participants to every device without refreshing unread", async (t) => {
  const conversationId = randomUUID();
  let lookups = 0;
  const messaging: MessagingNotificationStore = { messageCreatedState: async () => null, messageReadState: async () => null, messageCreatedRecipients: async () => [], messageReadRecipient: async () => null, archiveRecipient: async () => null,
    conversationCapabilityRecipients: async (id) => { assert.equal(id, conversationId); lookups++; return ["student", "tutor", "offline"]; },
  };
  const { service, client } = await startConnectionHarness(t, { store: Object.assign(new TestAuthenticationStore(), { messaging }) });
  const browsers = [client({ userId: "student", sessionId: "student-one" }), client({ userId: "student", sessionId: "student-two" }), client({ userId: "tutor", sessionId: "tutor-one" }), client({ userId: "unrelated", sessionId: "unrelated-one" })];
  await Promise.all(browsers.map(connectClient));
  const seen: unknown[][] = browsers.map(() => []);
  browsers.forEach((browser, index) => browser.onAny((name, payload) => seen[index].push([name, payload])));
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "conversation.capabilities_changed", conversationId }));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 1, "The capability notification was not processed.");
  await protocolBarrier(browsers);
  const expected = [["conversation:changed", { version: 1, conversationId }]];
  assert.deepEqual(seen, [expected, expected, expected, []]);
  assert.equal(lookups, 1);
});

test("missing or currently inaccessible conversations cannot produce capability events", async (t) => {
  const store = createMessagingNotificationStore({ query: async () => ({ command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] }) });
  assert.deepEqual(await store.conversationCapabilityRecipients("invalid"), []);
  const { service, client } = await startConnectionHarness(t, { store: Object.assign(new TestAuthenticationStore(), { messaging: store }) });
  const browser = client(); await connectClient(browser);
  const seen: unknown[] = []; browser.onAny((name, payload) => seen.push([name, payload]));
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  service.notifications.dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "conversation.capabilities_changed", conversationId: randomUUID() }));
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 1, "The inaccessible notification was not processed.");
  await protocolBarrier([browser]); assert.deepEqual(seen, []);
});
