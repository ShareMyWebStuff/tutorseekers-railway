import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents, PresencePreference, RoomNotificationsReset, ServerToClientEvents } from "../../shared/realtime/index.js";
import { isPresencePreference, isRoomNotificationsReset } from "../../shared/realtime/index.js";
import { isRoomUnreadChangedEvent, type RoomUnreadChangedEvent } from "../../shared/realtime/room-unread-events.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const migrationName = "010_messaging_reply_permission_notifications.sql";
type Browser = Socket<ServerToClientEvents, ClientToServerEvents>;

test("permission changes reach only affected current devices across real realtime instances", { timeout: 120_000 }, async (t) => {
  const fixture = await messagingFixture(undefined);
  const { pool } = fixture;
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => { try { for (const close of cleanup.reverse()) await close(); } finally { await fixture.close(); } });
  const repository = createMessagingRepository(pool), views = createMessagingViews(pool), privacy = createAccountPrivacyRepository(pool);
  const instances = await Promise.all([0, 1].map(async () => {
    const seen = new Map<string, DatabaseRealtimeEvent>();
    const service = createRealtimeServer({ ...loadRealtimeConfig({ DATABASE_URL: fixture.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_LOG_LEVEL: "error" }), port: 0 }, logger, {
      notificationListenerFactory: (options) => createNotificationListener({ ...options, onNotification(notification) {
        const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
        if (parsed.ok) { seen.set(parsed.event.eventId, parsed.event); if (seen.size > 256) seen.delete(seen.keys().next().value!); }
        options.onNotification(notification);
      } }),
    });
    cleanup.push(() => service.close());
    await service.listen();
    await waitForMessagingCondition(() => service.notifications.listener.isListening(), "A permission listener did not subscribe.");
    const address = service.httpServer.address(); assert(address && typeof address !== "string");
    return { service, seen, port: address.port };
  }));
  const browsers: { socket: Browser; events: { name: string; payload: unknown }[]; ownPreferences: PresencePreference[]; roomUnread: RoomUnreadChangedEvent[]; notificationResets: RoomNotificationsReset[] }[] = [];
  const connect = async (member: MessagingMemberFixture, instance = 0, expectedEligible = true) => {
    const initialPrivacy = await privacy.get(await messagingActorFor(member));
    assert.equal(initialPrivacy.eligible, expectedEligible);
    assert.equal(initialPrivacy.shareOnlinePresence, false);
    assert.equal(initialPrivacy.version, "0");
    const expectedPreference: PresencePreference = { version: 1, eligible: initialPrivacy.eligible,
      shareOnlinePresence: initialPrivacy.shareOnlinePresence, preferenceVersion: initialPrivacy.version };
    const ticket = createRealtimeTicket();
    await pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Browser = io(`http://127.0.0.1:${instances[instance].port}`, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket } });
    const events: { name: string; payload: unknown }[] = [];
    const ownPreferences: PresencePreference[] = [];
    const roomUnread: RoomUnreadChangedEvent[] = [];
    const notificationResets: RoomNotificationsReset[] = [];
    socket.onAny((name, payload: unknown) => {
      if (name === "presence:preference") {
        assert(isPresencePreference(payload), "A private own-preference packet violated its exact contract.");
        assert.deepEqual(payload, expectedPreference, "A private preference did not match this socket member's authoritative account settings.");
        ownPreferences.push(payload);
      } else if (name === "chat:unread-changed") {
        assert(isRoomUnreadChangedEvent(payload), "A group unread hint must contain exactly version and reset, without private metadata.");
        roomUnread.push(payload);
      } else if (name === "chat:notifications-reset") {
        assert(isRoomNotificationsReset(payload), "A group notification withdrawal must retain its exact versioned, content-free contract.");
        assert.deepEqual(payload, { version: 1, roomId: null }, "An account withdrawal in this private-only fixture must disclose no room identifier or activity metadata.");
        notificationResets.push(payload);
      } else events.push({ name, payload });
    });
    cleanup.push(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
    await new Promise<void>((done, reject) => { const timer = setTimeout(() => reject(new Error("A permission test socket did not authenticate.")), 3_000); socket.once("connect", () => { clearTimeout(timer); done(); }); socket.once("connect_error", (error) => { clearTimeout(timer); reject(error); }); socket.connect(); });
    await waitForMessagingCondition(() => ownPreferences.length > 0, "The authenticated member did not receive their authoritative own preference.", 3_000);
    const browser = { socket, events, ownPreferences, roomUnread, notificationResets }; browsers.push(browser); return browser;
  };
  const barrier = async () => {
    const marker = await publishRealtimeEvent(pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    for (const instance of instances) {
      await waitForMessagingCondition(() => instance.seen.has(marker.eventId), "A permission listener missed the transaction barrier.");
      await waitForMessagingCondition(() => {
        const state = instance.service.notifications.dispatcher.getDiagnostics(), presence = instance.service.presence.getDiagnostics(), unread = instance.service.notifications.unread.diagnostics();
        return state.active === 0 && state.pending === 0 && !state.reconciling && !state.reconciliationNeeded
          && presence.activeLookups === 0 && presence.pending === 0
          && unread.pending === 0 && !unread.timer && !unread.active && !unread.recovery;
      }, "Permission, presence and group unread handlers did not finish.");
    }
    await Promise.all(browsers.map((browser) => browser.socket.timeout(3_000).emitWithAck("system:ping")));
  };
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(pool);
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor);
  const tabs = [await connect(student), await connect(student, 1), await connect(tutor), await connect(outsider, 1)];
  const created = await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Permission regression fixture", initialMessage: "Fictional historical content", clientMessageId: randomUUID() });
  const id = created.conversation.id;
  await barrier();
  const clear = () => { for (const browser of browsers) { browser.events.length = 0; browser.roomUnread.length = 0; browser.notificationResets.length = 0; } };
  const assertNotificationResetRecipients = (expected: readonly (typeof browsers)[number][]) => {
    for (const browser of browsers) {
      if (expected.includes(browser)) {
        assert(browser.notificationResets.length > 0, "An affected account's devices must withdraw optional group notification presentation.");
        for (const packet of browser.notificationResets) assert.deepEqual(packet, { version: 1, roomId: null });
      } else assert.deepEqual(browser.notificationResets, [], "A group notification withdrawal must not reveal an unrelated account's private activity.");
    }
  };
  const assertRoomUnreadRecipients = (expected: readonly (typeof browsers)[number][]) => {
    for (const browser of browsers) {
      if (expected.includes(browser)) {
        assert(browser.roomUnread.length > 0, "A changed account's devices must withdraw their potentially stale group unread state.");
        for (const packet of browser.roomUnread) assert.deepEqual(packet, { version: 1, reset: true });
      } else assert.deepEqual(browser.roomUnread, [], "A group unread hint must not target an unaffected account.");
    }
  };
  const assertPersonalChange = () => {
    for (const browser of tabs.slice(0, 3)) assert.deepEqual(browser.events, [{ name: "conversation:changed", payload: { version: 1, conversationId: id } }]);
    assert.deepEqual(tabs[3].events, []);
  };

  await t.test("direct block and unblock refresh capabilities without unread events or loss of historical reads", async () => {
    clear();
    await repository.blockUser(tutorActor, student.userId); await barrier();
    assertPersonalChange();
    assertRoomUnreadRecipients(tabs.slice(0, 3));
    assertNotificationResetRecipients(tabs.slice(0, 3));
    for (const actor of [studentActor, tutorActor]) assert.equal((await views.getConversation(actor, id)).canReply, false);
    assert.equal((await repository.listMessages(studentActor, { conversationId: id })).items[0].body, "Fictional historical content");
    await assert.rejects(repository.sendMessage(studentActor, { conversationId: id, body: "Must be denied" }));
    clear();
    await repository.unblockUser(tutorActor, student.userId); await barrier(); assertPersonalChange();
    assertRoomUnreadRecipients(tabs.slice(0, 3));
    assertNotificationResetRecipients(tabs.slice(0, 3));
    assert.equal((await views.getConversation(studentActor, id)).canReply, true);
  });

  await t.test("closing and reopening are personal capability invalidations for both participants", async () => {
    for (const status of ["closed", "active"]) {
      clear(); await pool.query("UPDATE conversation SET status=$1 WHERE id=$2", [status, id]); await barrier(); assertPersonalChange();
      assertRoomUnreadRecipients([]);
      assertNotificationResetRecipients([]);
      for (const actor of [studentActor, tutorActor]) assert.equal((await views.getConversation(actor, id)).canReply, status === "active");
    }
  });

  await t.test("uncommitted permission changes cannot notify before the writer commits", async () => {
    clear();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [tutor.identityId, student.identityId]);
      await barrier(); assert(browsers.every((browser) => browser.events.length === 0));
      assertRoomUnreadRecipients([]);
      assertNotificationResetRecipients([]);
      await client.query("COMMIT"); await barrier(); assertPersonalChange();
      assertRoomUnreadRecipients(tabs.slice(0, 3));
      assertNotificationResetRecipients(tabs.slice(0, 3));
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    await repository.unblockUser(tutorActor, student.userId); await barrier();
  });

  await t.test("no-op blocks, absent unblock, unchanged status and unrelated pairs emit no permission updates", async () => {
    await repository.blockUser(tutorActor, student.userId); await barrier(); clear();
    await repository.blockUser(tutorActor, student.userId); await barrier();
    assert(browsers.every((browser) => browser.events.length === 0));
    assertRoomUnreadRecipients([]);
    assertNotificationResetRecipients([]);
    await repository.unblockUser(tutorActor, student.userId); await barrier(); clear();
    await repository.unblockUser(tutorActor, student.userId);
    await pool.query("UPDATE conversation SET status=status WHERE id=$1", [id]);
    await repository.blockUser(tutorActor, outsider.userId); await barrier();
    assert(browsers.every((browser) => browser.events.length === 0));
    assertRoomUnreadRecipients([tabs[2], tabs[3]]);
    assertNotificationResetRecipients([tabs[2], tabs[3]]);
  });

  await t.test("rollback discards block and status notifications while retaining read, archive and cursor state", async () => {
    await repository.archiveConversation(studentActor, { conversationId: id, archived: true });
    await repository.advanceReadPosition(studentActor, { conversationId: id, sequence: "1" });
    await barrier(); clear();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query('INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [tutor.identityId, student.identityId]);
      await client.query("UPDATE conversation SET status='closed' WHERE id=$1", [id]);
      await client.query("ROLLBACK");
    } finally { client.release(); }
    await barrier(); assert(browsers.every((browser) => browser.events.length === 0));
    assertRoomUnreadRecipients([]);
    assertNotificationResetRecipients([]);
    const current = await views.getConversation(studentActor, id);
    assert.equal(current.canReply, true); assert.equal(current.archived, true); assert.equal(current.lastReadSequence, "1");
  });

  await t.test("restriction and restoration retain existing unread and read-access invalidation", async () => {
    for (const status of ["restricted", "active"]) {
      clear(); await pool.query("UPDATE conversation SET status=$1 WHERE id=$2", [status, id]); await barrier();
      for (const browser of tabs.slice(0, 3)) assert.deepEqual(browser.events, [{ name: "message:unread-count-changed", payload: { version: 1 } }, { name: "conversation:changed", payload: { version: 1, conversationId: null } }]);
      assert.deepEqual(tabs[3].events, []);
      assertRoomUnreadRecipients(tabs.slice(0, 3));
      assertNotificationResetRecipients(tabs.slice(0, 3));
      if (status === "restricted") await assert.rejects(views.getConversation(studentActor, id));
      else assert.equal((await views.getConversation(studentActor, id)).canReply, true);
    }
  });

  await t.test("supervised guardian and block changes still revoke and restore all required participants", async () => {
    const child = await seedMessagingMember(pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
    const relationship = await linkGuardian(pool, guardian, child), childActor = await messagingActorFor(child);
    const childTab = await connect(child, 0, false), guardianTab = await connect(guardian, 1);
    const supervised = await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Supervised permission fixture", initialMessage: "Fictional supervised history" });
    await barrier();
    for (const restore of [false, true]) {
      clear();
      if (restore) await linkGuardian(pool, guardian, child);
      else await pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relationship]);
      await barrier();
      for (const browser of [childTab, guardianTab, tabs[2]]) assert(browser.events.some((event) => event.name === "conversation:changed" && (event.payload as { conversationId: unknown }).conversationId === null));
      assert.deepEqual(tabs[0].events, []); assert.deepEqual(tabs[1].events, []); assert.deepEqual(tabs[3].events, []);
      assertRoomUnreadRecipients([childTab, guardianTab, tabs[2]]);
      assertNotificationResetRecipients([childTab, guardianTab, tabs[2]]);
      if (restore) assert.equal((await views.getConversation(childActor, supervised.conversation.id)).canReply, true);
      else await assert.rejects(views.getConversation(childActor, supervised.conversation.id));
    }
    clear(); await repository.blockUser(tutorActor, child.userId); await barrier();
    for (const browser of [childTab, guardianTab, tabs[2]]) assert(browser.events.some((event) => event.name === "message:unread-count-changed"));
    assertRoomUnreadRecipients([childTab, guardianTab, tabs[2]]);
    assertNotificationResetRecipients([childTab, guardianTab, tabs[2]]);
    await assert.rejects(views.getConversation(childActor, supervised.conversation.id));
    clear(); await repository.unblockUser(tutorActor, child.userId); await barrier();
    assertRoomUnreadRecipients([childTab, guardianTab, tabs[2]]);
    assertNotificationResetRecipients([childTab, guardianTab, tabs[2]]);
    assert.equal((await views.getConversation(childActor, supervised.conversation.id)).canReply, true);
  });
});

test("migration010 upgrades populated009 databases without changing persisted messaging state", async (t) => {
  const fixture = await messagingFixture(t, { applyMessaging: false });
  const { pool } = fixture;
  for (const name of ["006_messaging_foundations.sql", "007_messaging_api_limits.sql", "008_unread_refresh_rate_limit.sql", "009_messaging_unread_access_notifications.sql"]) await pool.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const child = await seedMessagingMember(pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(pool, { role: "parent_guardian" });
  await linkGuardian(pool, guardian, child);
  const actor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), repository = createMessagingRepository(pool);
  const created = await repository.createConversation(actor, { tutorUserId: tutor.userId, subject: "Preserved upgrade fixture", initialMessage: "Preserved fictional content" });
  await repository.advanceReadPosition(actor, { conversationId: created.conversation.id, sequence: "1" });
  await repository.archiveConversation(actor, { conversationId: created.conversation.id, archived: true });
  await repository.blockUser(tutorActor, student.userId);
  const snapshot = async () => (await pool.query(`SELECT json_build_object('conversations',(SELECT json_agg(c) FROM conversation c),'messages',(SELECT json_agg(m) FROM message m),'participants',(SELECT json_agg(p ORDER BY p."identityId") FROM conversation_participant p),'blocks',(SELECT json_agg(b) FROM user_block b),'guardians',(SELECT json_agg(g) FROM guardian_student g)) AS value`)).rows[0].value;
  const before = await snapshot();
  const store = createAuthenticationStore(loadRealtimeConfig({ DATABASE_URL: fixture.connectionString }), logger);
  t.after(() => store.close());
  assert.equal(await store.readiness(), false);
  const client = await pool.connect();
  try { await client.query("BEGIN"); await client.query(await readFile(resolve(__dirname, "../../db/migrations", migrationName), "utf8")); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  assert.deepEqual(await snapshot(), before);
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/011_messaging_read_access_generations.sql"), "utf8"));
  assert.equal(await store.readiness(), false, "Current readiness also requires migration012.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/012_messaging_durable_recovery.sql"), "utf8"));
  assert.equal(await store.readiness(), false, "Current readiness also requires migration013.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/013_account_presence_privacy.sql"), "utf8"));
  assert.equal(await store.readiness(), false, "Current readiness also requires migration014.");
  await pool.query(await readFile(resolve(__dirname, "../../db/migrations/014_messaging_receipts.sql"), "utf8"));
  assert.equal(await store.readiness(), true);
  for (const [table, trigger] of [["user_block", "messaging_block_reply_permission_changed"], ["conversation", "messaging_conversation_reply_permission_changed"]]) {
    await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`); assert.equal(await store.readiness(), false);
    await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`); assert.equal(await store.readiness(), true);
  }
});
