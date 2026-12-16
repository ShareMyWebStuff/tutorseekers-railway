import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { AuthenticationStore } from "../../realtime/src/auth/store.js";
import type { Logger } from "../../realtime/src/logger.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import type { PresenceClock } from "../../realtime/src/presence/presence-manager.js";
import { isPresenceChanged, isPresencePreference, isPresenceRemoved, isPresenceSnapshot, type ClientToServerEvents, type PresencePreference, type PresenceStatus, type ServerToClientEvents } from "../../shared/realtime/index.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

type Browser = Socket<ServerToClientEvents, ClientToServerEvents>;
const origin = "http://localhost:3000", logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
class Clock implements PresenceClock {
  value = 0; next = 0; timers = new Map<number, { at: number; callback(): void }>();
  settle: () => Promise<void> = async () => undefined;
  now = () => this.value;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.next; this.timers.set(id, { at: this.value + delay, callback }); return id; };
  clearTimeout = (timer: ReturnType<typeof setTimeout> | number) => { this.timers.delete(Number(timer)); };
  async advance(ms: number) {
    const until = this.value + ms; let count = 0;
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break;
      assert(++count < 100_000); this.value = due[1].at; this.timers.delete(due[0]); due[1].callback(); await this.settle();
    }
    this.value = until; await this.settle();
  }
}

test("real authenticated presence preserves privacy, canonical communication policy, session ownership and durable messaging isolation", { timeout: 120_000 }, async (t) => {
  const f = await messagingFixture(undefined, { maxConnections: 12 }), resources: { name: string; run(): unknown | Promise<unknown> }[] = [];
  t.after(() => cleanupBrowserFixture([...resources].reverse().concat([{ name: "presence database fixture", run: () => f.close() }])));
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(f.pool, { role: "admin" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), repository = createMessagingRepository(f.pool), views = createMessagingViews(f.pool), privacy = createAccountPrivacyRepository(f.pool);
  const direct = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional presence relationship", initialMessage: "Existing authorised message" })).conversation.id;
  const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: f.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const clock = new Clock(), seen = new Set<string>(); let notifications = 0, dropPreferences = false, fail = false, held = 0, holdViewer = false, gate: Promise<void> | undefined, release: (() => void) | undefined;
  const makeService = () => {
    const actual = createAuthenticationStore(config, logger), original = actual.messaging!.presenceState!;
    const store: AuthenticationStore = { ...actual, messaging: { ...actual.messaging!, async presenceState(...args) {
      if (fail) throw new Error("Controlled optional presence policy failure");
      const result = await original(...args);
      if (holdViewer && args[1] === student.userId && args[0].includes(direct)) { held++; await gate; }
      return result;
    } } };
    const created = createRealtimeServer(config, logger, { store, presenceClock: clock, notificationListenerFactory: (options) => createNotificationListener({ ...options, onNotification(notification) {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (parsed.ok) { notifications++; seen.add(parsed.event.eventId); if (seen.size > 256) seen.delete(seen.values().next().value!); if (dropPreferences && parsed.event.type === "presence.preference_changed") return; }
      options.onNotification(notification);
    } }) });
    resources.push({ name: "presence realtime service", run: () => created.close() }); return created;
  };
  let service = makeService();
  await service.listen(); await waitForMessagingCondition(() => service.notifications.listener.isListening(), "The presence fixture listener did not subscribe.");
  const clients: { socket: Browser; userId: string; values: Map<string, PresenceStatus>; grants: Map<string, readonly string[]>; subscriptionId?: string; sequence: bigint; preference?: PresencePreference; snapshots: number; publicPackets: unknown[]; subscribe(...ids: string[]): void }[] = [];
  const connect = async (member: MessagingMemberFixture) => {
    const address = service.httpServer.address(); assert(address && typeof address !== "string");
    const ticket = createRealtimeTicket(); await f.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Browser = io(`http://127.0.0.1:${address.port}`, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket, userId: "forged", role: "admin" } });
    const client: (typeof clients)[number] = { socket, userId: member.userId, values: new Map(), grants: new Map(), sequence: BigInt(0), snapshots: 0, publicPackets: [], subscribe(...ids) { this.subscriptionId = randomUUID(); this.sequence = BigInt(0); this.values.clear(); this.grants.clear(); socket.emit("presence:subscribe", { version: 1, subscriptionId: this.subscriptionId, conversationIds: ids }); } };
    socket.on("presence:preference", (value) => { assert(isPresencePreference(value)); client.preference = value; });
    socket.on("presence:snapshot", (value) => {
      assert(isPresenceSnapshot(value)); client.publicPackets.push(value); if (value.subscriptionId !== client.subscriptionId || BigInt(value.sequence) <= client.sequence) return;
      client.sequence = BigInt(value.sequence); client.snapshots++; client.values.clear(); client.grants.clear();
      for (const row of value.participants) { assert.notEqual(row.participantId, member.userId); client.values.set(row.participantId, row.status); }
      for (const row of value.conversations) client.grants.set(row.conversationId, row.participantIds);
    });
    socket.on("presence:changed", (value) => { assert(isPresenceChanged(value)); client.publicPackets.push(value); if (value.subscriptionId === client.subscriptionId && BigInt(value.sequence) > client.sequence) { client.sequence = BigInt(value.sequence); client.values.set(value.participantId, value.status); } });
    socket.on("presence:removed", (value) => { assert(isPresenceRemoved(value)); client.publicPackets.push(value); if (value.subscriptionId === client.subscriptionId && BigInt(value.sequence) > client.sequence) { client.sequence = BigInt(value.sequence); for (const id of value.participantIds) client.values.delete(id); } });
    socket.on("disconnect", () => { client.values.clear(); client.grants.clear(); });
    resources.push({ name: "presence authenticated socket", run: () => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); } }); clients.push(client);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("The presence socket did not authenticate.")), 3_000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish(), failed = (error: Error) => finish(error); socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    return client;
  };
  const first = await connect(tutor), viewer = await connect(student), unrelated = await connect(outsider);
  const ping = async () => { await Promise.all(clients.filter((client) => client.socket.connected).map((client) => client.socket.timeout(3_000).emitWithAck("system:ping"))); };
  const drain = async () => { await ping(); await waitForMessagingCondition(() => service.presence.getDiagnostics().activeLookups === 0 && service.presence.getDiagnostics().pending === 0, "Presence permission checks did not drain."); await ping(); };
  clock.settle = drain;
  const barrier = async () => {
    const event = await publishRealtimeEvent(f.pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    await waitForMessagingCondition(() => seen.has(event.eventId) && service.notifications.dispatcher.getDiagnostics().active === 0 && service.notifications.dispatcher.getDiagnostics().pending === 0 && !service.notifications.dispatcher.getDiagnostics().reconciling, "Committed presence invalidations did not settle."); await drain();
  };
  const share = async (member: MessagingMemberFixture, enabled: boolean) => { const actor = await messagingActorFor(member), current = await privacy.get(actor); await privacy.update(actor, { shareOnlinePresence: enabled, version: current.version }); await barrier(); };
  const visible = async (client: (typeof clients)[number], value = true) => { client.socket.emit("presence:visibility", { version: 1, visible: value }); await drain(); };
  await barrier();

  await t.test("sharing is disabled by default without misleading Offline indicators", async () => {
    viewer.subscribe(direct); first.subscribe(direct); await drain(); assert.equal(viewer.values.size, 0); assert.equal(first.values.size, 0);
    assert.equal(first.preference?.shareOnlinePresence, false); assert.equal(viewer.preference?.shareOnlinePresence, false); assert.equal(unrelated.preference?.eligible, false);
  });
  await t.test("confirmed sharing propagates automatically to authorised peers and other owner sessions", async () => {
    await share(tutor, true); await visible(first); assert.equal(viewer.values.get(tutor.userId), "online"); assert.equal(first.values.size, 0); assert.equal(unrelated.values.size, 0);
    const other = await connect(tutor); await drain(); assert.equal(other.preference?.shareOnlinePresence, true); assert.equal(other.preference?.preferenceVersion, first.preference?.preferenceVersion); other.socket.close(); await drain();
    await share(student, true); await visible(viewer); assert.equal(first.values.get(student.userId), "online");
  });
  await t.test("unrelated administrators and malformed arbitrary-account requests reveal no presence or unbounded SQL", async () => {
    const before = service.presence.getDiagnostics().queries;
    for (let index = 0; index < 100; index++) viewer.socket.emit("presence:subscribe", { version: 1, subscriptionId: randomUUID(), conversationIds: [direct], userId: tutor.userId } as never);
    await drain(); assert.equal(service.presence.getDiagnostics().queries, before);
    unrelated.subscribe(direct); await drain(); assert.equal(unrelated.values.size, 0);
    unrelated.subscribe(randomUUID()); await drain(); assert.equal(unrelated.values.size, 0); viewer.subscribe(direct); await drain();
  });
  await t.test("five-minute inactivity and genuine renewed activity transition without an activity SQL query", async () => {
    await clock.advance(300_000); assert.equal(viewer.values.get(tutor.userId), "away");
    const before = service.presence.getDiagnostics().queries; first.socket.emit("presence:activity", { version: 1 }); await drain(); assert.equal(viewer.values.get(tutor.userId), "online");
    for (let index = 0; index < 100; index++) first.socket.emit("presence:activity", { version: 1 }); await drain(); assert.equal(service.presence.getDiagnostics().queries, before);
  });
  const secondSession: MessagingMemberFixture = { ...tutor, sessionId: randomUUID() };
  await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [secondSession.sessionId, randomUUID(), tutor.userId]);
  let second = await connect(secondSession); await visible(second);
  await t.test("multiple devices and hidden tabs preserve Online until all active contributions become Away", async () => {
    await visible(first, false); await clock.advance(30_000); assert.equal(viewer.values.get(tutor.userId), "online");
    await visible(second, false); await clock.advance(30_000); assert.equal(viewer.values.get(tutor.userId), "away");
    await visible(second); assert.equal(viewer.values.get(tutor.userId), "online");
  });
  await t.test("disconnecting one device preserves another and the final loss uses exactly the disconnect grace", async () => {
    first.socket.close(); await drain(); assert.equal(viewer.values.get(tutor.userId), "online");
    second.socket.close(); await drain(); await clock.advance(14_999); assert.equal(viewer.values.get(tutor.userId), "online");
    await clock.advance(1); assert.equal(viewer.values.get(tutor.userId), "offline");
    second = await connect(secondSession); await visible(second); assert.equal(viewer.values.get(tutor.userId), "online");
  });
  await t.test("direct blocks, closure and restrictions remove presence while existing historical read policy is preserved", async () => {
    for (const mode of ["block", "closed", "restricted"] as const) await withBrowserCleanup(async () => {
      if (mode === "block") await repository.blockUser(tutorActor, student.userId); else await f.pool.query("UPDATE conversation SET status=$2 WHERE id=$1", [direct, mode]);
      await barrier(); assert.equal(viewer.values.get(tutor.userId), undefined);
      if (mode !== "restricted") assert.equal((await views.getConversation(studentActor, direct)).canReply, false);
    }, [{ name: "restore direct presence permission", run: async () => { if (mode === "block") await repository.unblockUser(tutorActor, student.userId); else await f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [direct]); await barrier(); } }]);
    assert.equal(viewer.values.get(tutor.userId), "online");
  });
  await t.test("unchanged statuses receive fresh snapshots and a deliberately lost privacy signal cannot preserve visibility", async () => {
    const before = viewer.snapshots; await clock.advance(75_000); assert(viewer.snapshots > before); assert.equal(viewer.values.get(tutor.userId), "online");
    await withBrowserCleanup(async () => { dropPreferences = true; await share(tutor, false); await clock.advance(75_000); assert.equal(viewer.values.get(tutor.userId), undefined); }, [{ name: "restore preference signal delivery", run: async () => { dropPreferences = false; await share(tutor, true); } }]);
  });
  await t.test("privacy opt-out fences a real successful metadata result captured before the committed change", async () => {
    holdViewer = true; gate = new Promise<void>((resolve) => { release = resolve; }); held = 0;
    await withBrowserCleanup(async () => {
      viewer.subscribe(direct); await waitForMessagingCondition(() => held > 0, "The presence result was not held after actual PostgreSQL validation.");
      const current = await privacy.get(tutorActor); await privacy.update(tutorActor, { shareOnlinePresence: false, version: current.version });
      await waitForMessagingCondition(() => viewer.values.get(tutor.userId) === undefined, "Committed opt-out did not clear held presence.");
      holdViewer = false; release!(); await barrier(); assert.equal(viewer.values.get(tutor.userId), undefined);
    }, [{ name: "release presence policy gate and restore preference", run: async () => { holdViewer = false; release?.(); await share(tutor, true); } }]);
  });
  const minor = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
  let relationship = await linkGuardian(f.pool, guardian, minor);
  const minorActor = await messagingActorFor(minor);
  const supervised = (await repository.createConversation(minorActor, { tutorUserId: tutor.userId, guardianUserId: guardian.userId, subject: "Fictional supervised presence", initialMessage: "Guardian supervision is required." })).conversation.id;
  const child = await connect(minor), adult = await connect(guardian); await share(guardian, true); await visible(adult); child.subscribe(supervised); adult.subscribe(supervised); second.subscribe(direct, supervised); await drain();
  await t.test("under-18 viewers may see authorised adults but never publish personal presence", async () => {
    assert.equal(child.preference?.eligible, false); assert.equal(child.preference?.shareOnlinePresence, false);
    await assert.rejects(privacy.update(minorActor, { shareOnlinePresence: true, version: "0" }), (error: unknown) => error instanceof Error && "status" in error && error.status === 403);
    await visible(child); child.socket.emit("presence:activity", { version: 1 }); await drain();
    assert(child.values.has(tutor.userId)); assert.equal(child.values.get(guardian.userId), "online"); assert(!adult.values.has(minor.userId)); assert(!second.values.has(minor.userId));
  });
  await t.test("guardian revocation invalidates the entire supervised relationship and only a fresh relationship restores access", async () => {
    await withBrowserCleanup(async () => {
      await f.pool.query("UPDATE guardian_student SET status='revoked',\"revokedAt\"=clock_timestamp() WHERE id=$1", [relationship]); await barrier(); assert.equal(child.values.size, 0); assert.equal(adult.values.size, 0); assert.equal(second.grants.has(supervised), false);
    }, [{ name: "new verified supervision", run: async () => { relationship = await linkGuardian(f.pool, guardian, minor); await barrier(); } }]);
    assert(child.values.has(tutor.userId)); assert(child.values.has(guardian.userId));
  });
  await t.test("ordinary activity and status transitions make no PostgreSQL business/preference writes, NOTIFY or recovery records", async () => {
    await barrier(); const tables = ["message", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change", "account_presence_preference"];
    const fingerprints = async () => JSON.stringify(await Promise.all(tables.map(async (table) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS rows FROM "${table}" row`)).rows[0].rows)));
    const before = await fingerprints(), count = notifications, unread = await repository.getUnreadCounts(studentActor);
    await visible(second, false); await clock.advance(30_000); await visible(second); second.socket.emit("presence:activity", { version: 1 }); await drain();
    assert.equal(await fingerprints(), before); assert.equal(notifications, count); assert.deepEqual(await repository.getUnreadCounts(studentActor), unread);
    const typing: unknown[] = []; const record = (value: unknown) => typing.push(value); child.socket.on("conversation:typing-changed", record);
    second.socket.emit("conversation:typing-start", { version: 1, conversationId: supervised }); await waitForMessagingCondition(() => typing.length > 0, "Independent typing stopped functioning with presence enabled.");
    second.socket.emit("conversation:typing-stop", { version: 1, conversationId: supervised }); child.socket.off("conversation:typing-changed", record);
  });
  await t.test("a presence policy outage cannot prevent an ordinary authorised message transaction", async () => {
    await withBrowserCleanup(async () => {
      fail = true; service.presence.invalidateConversation(direct); await drain(); assert.equal(viewer.values.get(tutor.userId), undefined);
      const before = (await f.pool.query('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct])).rows[0].count;
      await repository.sendMessage(studentActor, { conversationId: direct, body: "A fictional ordinary message during optional presence failure.", clientMessageId: randomUUID() });
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM message WHERE "conversationId"=$1', [direct])).rows[0].count, before + 1);
    }, [{ name: "restore optional presence store", run: async () => { fail = false; service.presence.invalidateAll(); await barrier(); } }]);
  });
  await t.test("confirmed session revocation removes that device promptly while preserving another valid session", async () => {
    const extraSession: MessagingMemberFixture = { ...tutor, sessionId: randomUUID() };
    await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [extraSession.sessionId, randomUUID(), tutor.userId]);
    const extra = await connect(extraSession); await visible(extra);
    await f.pool.query("DELETE FROM session WHERE id=$1", [secondSession.sessionId]); await barrier(); await waitForMessagingCondition(() => !second.socket.connected, "The revoked presence session remained connected.");
    assert(extra.socket.connected); assert.equal(viewer.values.get(tutor.userId), "online");
  });
  await t.test("server restart discards all old process state and fresh authenticated subscriptions recover", async () => {
    const previous = service; for (const client of clients) client.socket.close(); await previous.close();
    for (const key of ["sources", "accounts", "subscriptions", "participants", "pending", "activeLookups", "expiryEntries"] as const) assert.equal(previous.presence.getDiagnostics()[key], 0);
    assert.equal(previous.presence.getDiagnostics().timerActive, false);
    service = makeService(); await service.listen(); await waitForMessagingCondition(() => service.notifications.listener.isListening(), "Restarted presence listener did not become ready.");
    const nextViewer = await connect(student), nextTutor = await connect(tutor); nextViewer.subscribe(direct); await drain();
    assert.equal(nextViewer.values.get(tutor.userId), "away"); await visible(nextTutor); assert.equal(nextViewer.values.get(tutor.userId), "online");
  });
});
