import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseDatabaseRealtimeNotification, realtimeNotificationChannel } from "../shared/realtime/database-events.js";
import { createDatabaseRealtimeEvent, publishRealtimeEvent } from "../shared/server/realtime-event-publisher.js";
import type { DatabaseRealtimeEventInput } from "../shared/realtime/database-event-types.js";
import { connectClient, protocolBarrier, startConnectionHarness, waitFor } from "./realtime-connections-helpers.js";

test("messaging signals have strict content-free identifiers and exact bigint read cursors", async () => {
  const conversationId = randomUUID();
  const created = createDatabaseRealtimeEvent({ type: "message.created", conversationId, messageId: randomUUID() });
  const read = createDatabaseRealtimeEvent({ type: "message.read", conversationId, userId: "member", sequence: "9007199254740993" });
  for (const event of [created, read]) assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(event)), { ok: true, event });
  for (const sequence of [1, "", "-1", "01", "1.5", "9223372036854775808", "1e3"]) {
    assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify({ ...read, sequence })), { ok: false, reason: "invalid_event" });
  }
  const invalid: unknown[] = [
    { ...created, conversationId: "not-a-uuid" }, { ...created, messageId: "not-a-uuid" },
    { ...created, body: "private content" }, { ...read, subject: "private subject" },
    { ...read, token: "private credential" }, { ...created, userId: "arbitrary target" },
  ];
  for (const value of invalid) {
    assert.deepEqual(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(value)), { ok: false, reason: "invalid_event" });
    let called = false;
    await assert.rejects(publishRealtimeEvent({ query: async () => { called = true; } }, value as DatabaseRealtimeEventInput));
    assert.equal(called, false);
  }
});

test("accepted messaging notifications do not emit a browser event or alter authenticated connections", async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const browser = client();
  await connectClient(browser);
  const received: string[] = [];
  browser.onAny((name) => received.push(name));
  const before = service.notifications.dispatcher.getDiagnostics().processed;
  const conversationId = randomUUID();
  for (const input of [
    { type: "message.created", conversationId, messageId: randomUUID() },
    { type: "message.read", conversationId, userId: "trusted-user", sequence: "1" },
  ] as const) {
    const event = createDatabaseRealtimeEvent(input);
    assert(service.notifications.dispatcher.receive(realtimeNotificationChannel, JSON.stringify(event)));
  }
  await waitFor(() => service.notifications.dispatcher.getDiagnostics().processed === before + 2, "Messaging persistence signals were not consumed.");
  await protocolBarrier([browser]);
  assert.deepEqual(received, []);
  assert(browser.connected);
});
