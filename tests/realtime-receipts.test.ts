import assert from "node:assert/strict";
import { test } from "node:test";
import { isConversationReceiptsChanged, isReceiptPreference } from "../shared/realtime/receipt-events";
import { createDatabaseRealtimeEvent } from "../shared/server/realtime-event-publisher";
import { validateDatabaseRealtimeEvent } from "../shared/realtime/database-events";
import { createDatabaseEventHandlers } from "../realtime/src/notifications/handlers";
import type { MessagingNotificationStore } from "../realtime/src/notifications/messaging-store";
import { connectClient, protocolBarrier, startConnectionHarness } from "./realtime-connections-helpers";
import { isMessagingSyncResponse } from "../shared/messaging-sync";
import { createEventDispatcher } from "../realtime/src/notifications/dispatcher";
import { setImmediate } from "node:timers/promises";

const conversationId = "31000000-0000-4000-8000-000000000001";
test("a receipt burst cannot queue privacy withdrawal behind ordinary receipt progress", async () => {
  const seen: string[] = []; let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const dispatcher = createEventDispatcher({ concurrency: 1, queueMax: 100, reconcile: async () => undefined,
    logger: { debug() {}, info() {}, warn() {}, error() {} }, handlers: {
      "session.revoked": async () => undefined, "user.access_changed": async () => undefined,
      "message.receipts_changed": async (event) => { seen.push(event.userId); if (event.userId === "first") await held; },
      "receipts.preference_changed": async () => { seen.push("withdrawal"); },
    } });
  try {
    dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.receipts_changed", conversationId, userId: "first" }));
    await setImmediate();
    for (let index = 0; index < 30; index++) dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "message.receipts_changed", conversationId, userId: `reader-${index}` }));
    dispatcher.dispatch(createDatabaseRealtimeEvent({ type: "receipts.preference_changed", userId: "owner" }));
    release(); await setImmediate();
    assert.deepEqual(seen.slice(0, 2), ["first", "withdrawal"]); assert.equal(seen.length, 32);
    assert.equal(dispatcher.getDiagnostics().pending, 0);
  } finally { release(); await dispatcher.stop(); }
});
test("legacy recovery envelopes retain their contract while negotiated v2 carries scoped receipt metadata", () => {
  const page = { version: 2, nextCursor: "opaque", hasMore: false, requiresFullSync: false, changes: [{ type: "receipts.changed", conversationId }] };
  assert(isMessagingSyncResponse(page));
  assert.equal(isMessagingSyncResponse({ ...page, version: 1 }), false);
  assert.equal(isMessagingSyncResponse({ ...page, changes: [{ type: "receipts.changed", conversationId: null }] }), false);
  assert.equal(isMessagingSyncResponse({ ...page, changes: [{ type: "receipts.changed", conversationId, sequence: "20" }] }), false);
  assert(isMessagingSyncResponse({ ...page, version: 1, changes: [{ type: "conversation.changed", conversationId }] }));
});
function store(): MessagingNotificationStore {
  return { messageCreatedState: async () => null, messageReadState: async () => null,
    conversationCapabilityRecipients: async () => [], messageCreatedRecipients: async () => [],
    messageReadRecipient: async () => null, archiveRecipient: async () => null };
}

test("receipt invalidations permit only scoped progress or a content-free reset", () => {
  assert(isConversationReceiptsChanged({ version: 1, conversationId, reset: false }));
  assert(isConversationReceiptsChanged({ version: 1, conversationId: null, reset: true }));
  for (const value of [null, [], { version: 1, conversationId: null, reset: false }, { version: 1, conversationId, reset: 1 },
    { version: 1, conversationId, reset: false, readSequence: "20" }, { version: 2, conversationId, reset: false },
    Object.assign(Object.create({ activity: true }), { version: 1, conversationId, reset: true })]) assert.equal(isConversationReceiptsChanged(value), false);
});

test("own receipt preferences reject unsupported eligibility and int64 versions", () => {
  const value = { version: 1, eligible: true, sendReadReceipts: false, preferenceVersion: "9223372036854775807" };
  assert(isReceiptPreference(value));
  for (const change of [{ eligible: false, sendReadReceipts: true }, { preferenceVersion: "9223372036854775808" },
    { preferenceVersion: "01" }, { preferenceVersion: 1 }, { participantId: "peer" }]) assert.equal(isReceiptPreference({ ...value, ...change }), false);
});

test("transactional receipt events accept no public status, cursor or selected recipient", () => {
  for (const input of [{ type: "message.receipts_changed" as const, conversationId, userId: "recipient" }, { type: "receipts.preference_changed" as const, userId: "recipient" }]) {
    const event = createDatabaseRealtimeEvent(input);
    assert(validateDatabaseRealtimeEvent(event));
    assert.equal(validateDatabaseRealtimeEvent({ ...event, readSequence: "20" }), null);
    assert.equal(validateDatabaseRealtimeEvent({ ...event, userId: "" }), null);
  }
});

test("committed receipt progress reaches both authorised sender devices without any message or unread event", { timeout: 8000 }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const sender = [client({ userId: "sender", sessionId: "sender-a" }), client({ userId: "sender", sessionId: "sender-b" })];
  const recipient = client({ userId: "recipient", sessionId: "recipient-a" });
  const stranger = client({ userId: "stranger", sessionId: "stranger-a" });
  const clients = [...sender, recipient, stranger];
  await Promise.all(clients.map(connectClient));
  const observed = clients.map(() => [] as { name: string; value: unknown }[]);
  clients.forEach((socket, index) => socket.onAny((name, value) => observed[index].push({ name, value })));
  let allowed = true; let lookups = 0;
  const messaging = store();
  messaging.receiptChangeRecipients = async (id, userId) => { assert.equal(id, conversationId); assert.equal(userId, "recipient"); lookups++; return allowed ? ["sender"] : []; };
  const handlers = createDatabaseEventHandlers(service.connections, messaging);
  const event = createDatabaseRealtimeEvent({ type: "message.receipts_changed", conversationId, userId: "recipient" });
  assert(event.type === "message.receipts_changed");
  await handlers["message.receipts_changed"]!(event); await protocolBarrier(clients);
  const expected = [{ name: "conversation:receipts-changed", value: { version: 1, conversationId, reset: false } }];
  assert.deepEqual(observed, [expected, expected, [], []]);
  allowed = false;
  await handlers["message.receipts_changed"]!(event); await protocolBarrier(clients);
  assert.equal(lookups, 2); assert.deepEqual(observed, [expected, expected, [], []]);
});

test("privacy withdrawal clears known peers and sends the authoritative preference only to the owner", { timeout: 8000 }, async (t) => {
  const { service, client } = await startConnectionHarness(t);
  const clients = [client({ userId: "sender", sessionId: "sender-a" }), client({ userId: "recipient", sessionId: "recipient-a" }), client({ userId: "stranger", sessionId: "stranger-a" })];
  await Promise.all(clients.map(connectClient));
  const observed = clients.map(() => [] as { name: string; value: unknown }[]);
  clients.forEach((socket, index) => socket.onAny((name, value) => observed[index].push({ name, value })));
  const preference = { version: 1 as const, eligible: true, sendReadReceipts: false, preferenceVersion: "4" };
  const messaging = store();
  messaging.receiptRelatedUserIds = async (userId, connected) => { assert.equal(userId, "recipient"); assert(connected.includes("sender")); return ["sender"]; };
  messaging.receiptPreferenceState = async () => preference;
  const handlers = createDatabaseEventHandlers(service.connections, messaging);
  const event = createDatabaseRealtimeEvent({ type: "receipts.preference_changed", userId: "recipient" });
  assert(event.type === "receipts.preference_changed");
  await handlers["receipts.preference_changed"]!(event); await protocolBarrier(clients);
  assert.deepEqual(observed, [[{ name: "conversation:receipts-changed", value: { version: 1, conversationId: null, reset: true } }],
    [{ name: "receipts:preference", value: preference }], []]);
});
