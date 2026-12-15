import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { io, type Socket } from "socket.io-client";
import { Pool } from "pg";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { AuthenticationStore } from "../../realtime/src/auth/store.js";
import type { Logger } from "../../realtime/src/logger.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { createMessagingNotificationStore } from "../../realtime/src/notifications/messaging-store.js";
import { isConversationTypingChanged, type ClientToServerEvents, type ConversationTypingChanged, type ServerToClientEvents } from "../../shared/realtime/index.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { conversationAccessSql } from "../../shared/server/messaging-access-sql.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { cleanupBrowserFixture, withBrowserCleanup } from "../browser/browser-test-cleanup.js";
import { linkGuardian, messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition, type MessagingMemberFixture } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
type Browser = Socket<ServerToClientEvents, ClientToServerEvents>;
const packet = (conversationId: string) => ({ version: 1 as const, conversationId });

test("real authenticated typing is ephemeral, session-scoped and constrained by canonical direct and supervised permissions", { timeout: 120_000 }, async (t) => {
  const f = await messagingFixture(undefined, { maxConnections: 12 });
  const resources: { name: string; run(): unknown | Promise<unknown> }[] = [];
  t.after(() => cleanupBrowserFixture([...resources].reverse().concat([{ name: "typing database fixture", run: () => f.close() }])));
  const student = await seedMessagingMember(f.pool), tutor = await seedMessagingMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(f.pool, { role: "admin" });
  const studentActor = await messagingActorFor(student), tutorActor = await messagingActorFor(tutor), repository = createMessagingRepository(f.pool), views = createMessagingViews(f.pool);
  const direct = (await repository.createConversation(studentActor, { tutorUserId: tutor.userId, subject: "Fictional direct typing", initialMessage: "Existing authorized historical message" })).conversation.id;
  const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: f.connectionString, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const actualStore = createAuthenticationStore(config, logger);
  const actualLookup = actualStore.messaging!.typingState!;
  let fail = false, hold = false, held = 0, lookupCount = 0, release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const store: AuthenticationStore = { ...actualStore, messaging: { ...actualStore.messaging!, async typingState(...args) {
    lookupCount++;
    if (fail) throw new Error("Controlled private policy database failure");
    const result = await actualLookup(...args);
    if (hold) { held++; await gate; }
    return result;
  } } };
  const seen = new Set<string>(); let notifications = 0;
  const service = createRealtimeServer(config, logger, { store, notificationListenerFactory: (options) => createNotificationListener({ ...options, onNotification(notification) {
    const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
    if (parsed.ok) { notifications++; seen.add(parsed.event.eventId); if (seen.size > 256) seen.delete(seen.values().next().value!); }
    options.onNotification(notification);
  } }) });
  resources.push({ name: "typing realtime service", run: () => service.close() });
  await service.listen(); await waitForMessagingCondition(() => service.notifications.listener.isListening(), "The typing fixture listener did not subscribe.");
  const address = service.httpServer.address(); assert(address && typeof address !== "string");
  const sockets: Browser[] = [];
  const connect = async (member: MessagingMemberFixture) => {
    const ticket = createRealtimeTicket();
    await f.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const socket: Browser = io(`http://127.0.0.1:${address.port}`, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket, userId: "forged", role: "admin" } });
    const received: ConversationTypingChanged[] = [];
    socket.on("conversation:typing-changed", (value) => { assert(isConversationTypingChanged(value)); received.push(value); });
    resources.push({ name: "typing authenticated socket", run: () => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); } }); sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("The typing fixture socket did not authenticate.")), 3_000);
      const finish = (error?: Error) => { clearTimeout(timer); socket.off("connect", connected); socket.off("connect_error", failed); if (error) reject(error); else resolve(); };
      const connected = () => finish(), failed = (error: Error) => finish(error);
      socket.once("connect", connected); socket.once("connect_error", failed); socket.connect();
    });
    return { socket, received };
  };
  const first = await connect(student), second = await connect(student), recipient = await connect(tutor), unrelated = await connect(outsider);
  const ping = () => Promise.all(sockets.filter((socket) => socket.connected).map((socket) => socket.timeout(3_000).emitWithAck("system:ping")));
  const drain = async () => { await ping(); await waitForMessagingCondition(() => service.typing.getDiagnostics().activeLookups === 0 && service.typing.getDiagnostics().pending === 0, "Typing policy checks did not drain."); await ping(); };
  const barrier = async () => {
    const event = await publishRealtimeEvent(f.pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
    await waitForMessagingCondition(() => seen.has(event.eventId) && service.notifications.dispatcher.getDiagnostics().active === 0 && service.notifications.dispatcher.getDiagnostics().pending === 0 && !service.notifications.dispatcher.getDiagnostics().reconciling, "Committed typing permission notifications did not settle.");
    await drain();
  };
  const stopAll = async () => { for (const socket of sockets) if (socket.id) service.typing.stopSocket(socket.id); await drain(); };
  const clearReceived = () => { for (const value of [first, second, recipient, unrelated]) value.received.length = 0; };
  await barrier();

  await t.test("authorized student and tutor use protected participant rooms and never expose self activity across tabs", async () => {
    first.socket.emit("conversation:typing-start", packet(direct)); await drain();
    assert.equal(recipient.received.length, 1); assert.equal(recipient.received[0].participantId, student.userId);
    assert(first.received.length === 0 && second.received.length === 0 && unrelated.received.length === 0);
    second.socket.emit("conversation:typing-start", packet(direct)); await drain();
    first.socket.emit("conversation:typing-stop", packet(direct)); await drain();
    assert.equal(service.typing.getDiagnostics().activeSources, 1); assert.equal(recipient.received.length, 1);
    second.socket.emit("conversation:typing-stop", packet(direct)); await drain(); assert.equal(recipient.received.at(-1)?.isTyping, false);
    recipient.socket.emit("conversation:typing-start", packet(direct)); await drain();
    assert.equal(first.received.at(-1)?.participantId, tutor.userId); assert.equal(second.received.at(-1)?.participantId, tutor.userId);
    assert.equal(unrelated.received.length, 0); await stopAll();
  });

  await t.test("unknown conversations, unrelated administrators and malformed packets do not disclose activity or create unrestricted queries", async () => {
    clearReceived(); const before = lookupCount;
    for (let index = 0; index < 100; index++) first.socket.emit("conversation:typing-start", { ...packet(direct), body: "Forbidden draft metadata" } as never);
    await drain(); assert.equal(lookupCount, before);
    unrelated.socket.emit("conversation:typing-start", packet(direct)); await drain();
    first.socket.emit("conversation:typing-start", packet(randomUUID())); await drain();
    assert.equal(service.typing.getDiagnostics().activeSources, 0); assert([first, second, recipient, unrelated].every((value) => value.received.length === 0));
  });

  await t.test("accepted typing performs no business, read, archive, generation, journal or synchronization writes and no NOTIFY", async () => {
    await barrier(); clearReceived();
    const snapshot = async () => JSON.stringify(await Promise.all(["message", "conversation", "conversation_participant", "messaging_sync_state", "messaging_sync_change"].map(async (table) => (await f.pool.query(`SELECT jsonb_agg(to_jsonb(row) ORDER BY to_jsonb(row)::text) AS rows FROM "${table}" row`)).rows[0].rows)));
    const before = await snapshot(), count = notifications, unread = await repository.getUnreadCounts(studentActor);
    first.socket.emit("conversation:typing-start", packet(direct)); await drain(); first.socket.emit("conversation:typing-stop", packet(direct)); await drain();
    assert.equal(await snapshot(), before); assert.equal(notifications, count); assert.deepEqual(await repository.getUnreadCounts(studentActor), unread); assert.equal(recipient.received.length, 2);
  });

  await t.test("real excessive refresh packets coalesce before SQL while a valid stop remains effective", async () => {
    const temporary = await connect(student); await barrier(); clearReceived(); const before = lookupCount;
    for (let index = 0; index < 100; index++) temporary.socket.emit("conversation:typing-start", packet(direct));
    await drain(); assert.equal(lookupCount - before, 1); assert.equal(service.typing.getDiagnostics().activeSources, 1);
    temporary.socket.emit("conversation:typing-stop", { ...packet(direct), userId: "forged" } as never); await drain(); assert.equal(service.typing.getDiagnostics().activeSources, 1);
    temporary.socket.emit("conversation:typing-stop", packet(direct)); await drain(); assert.equal(service.typing.getDiagnostics().activeSources, 0); assert.equal(recipient.received.at(-1)?.isTyping, false);
    temporary.socket.close();
  });

  await t.test("direct block and closed/restricted states suppress activity while preserving only the historical access policy", async () => {
    for (const mode of ["block", "closed", "restricted"] as const) {
      first.socket.emit("conversation:typing-start", packet(direct)); await drain();
      await withBrowserCleanup(async () => {
        if (mode === "block") await repository.blockUser(tutorActor, student.userId); else await f.pool.query("UPDATE conversation SET status=$2 WHERE id=$1", [direct, mode]);
        await barrier(); assert.equal(service.typing.getDiagnostics().activeSources, 0);
        if (mode !== "restricted") assert.equal((await views.getConversation(studentActor, direct)).canReply, false); else await assert.rejects(views.getConversation(studentActor, direct));
        clearReceived(); first.socket.emit("conversation:typing-start", packet(direct)); recipient.socket.emit("conversation:typing-start", packet(direct)); await drain();
        assert([first, second, recipient, unrelated].every((value) => value.received.length === 0));
      }, [{ name: "restore direct typing permissions", run: async () => { if (mode === "block") await repository.unblockUser(tutorActor, student.userId); else await f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [direct]); await barrier(); } }]);
    }
  });

  await t.test("delayed successful authorization cannot revive typing after a socket stop, disconnect or counterpart access signal", async () => {
    for (const mode of ["stop", "disconnect", "restriction"] as const) {
      const temporary = await connect(student);
      hold = true; held = 0; gate = new Promise<void>((resolve) => { release = resolve; }); clearReceived();
      await withBrowserCleanup(async () => {
        temporary.socket.emit("conversation:typing-start", packet(direct)); await waitForMessagingCondition(() => held === 1, "The real successful typing policy query was not held.");
        if (mode === "stop") { temporary.socket.emit("conversation:typing-stop", packet(direct)); await ping(); }
        else if (mode === "disconnect") { temporary.socket.close(); await waitForMessagingCondition(() => service.typing.getDiagnostics().sources === sockets.filter((socket) => socket.connected).length, "The disconnected typing source was retained."); }
        else { await f.pool.query("UPDATE conversation SET status='restricted' WHERE id=$1", [direct]); const event = await publishRealtimeEvent(f.pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() }); await waitForMessagingCondition(() => seen.has(event.eventId), "The later permission signal did not pass the held typing lookup."); }
        hold = false; release!(); await drain(); assert.equal(service.typing.getDiagnostics().activeSources, 0); assert.equal(recipient.received.filter((value) => value.isTyping).length, 0);
      }, [{ name: "release held typing permission", run: async () => { hold = false; release?.(); await f.pool.query("UPDATE conversation SET status='active' WHERE id=$1", [direct]); await barrier(); } }]);
    }
  });

  await t.test("policy failures suppress optional typing but preserve authenticated connections and ordinary message submission", async () => {
    fail = true; clearReceived();
    await withBrowserCleanup(async () => {
      first.socket.emit("conversation:typing-start", packet(direct)); await drain(); assert.equal(recipient.received.length, 0); assert(first.socket.connected && recipient.socket.connected);
      const saved = await repository.sendMessage(studentActor, { conversationId: direct, body: "Ordinary messaging remains available when typing lookup fails", clientMessageId: randomUUID() }); assert(saved.message.id);
    }, [{ name: "restore typing lookup", run: () => { fail = false; } }]);
    await barrier();
  });

  await t.test("supervised visibility is symmetric for all three authorized roles and revocation/block/removal invalidates every affected source", async () => {
    const child = await seedMessagingMember(f.pool, { ageCategory: "under_18" }), guardian = await seedMessagingMember(f.pool, { role: "parent_guardian" });
    const relationship = await linkGuardian(f.pool, guardian, child), childActor = await messagingActorFor(child);
    const supervised = (await repository.createConversation(childActor, { tutorUserId: tutor.userId, studentUserId: child.userId, guardianUserId: guardian.userId, subject: "Fictional supervised typing", initialMessage: "Protected three-party historical content" })).conversation.id;
    const childConnection = await connect(child), guardianConnection = await connect(guardian); await barrier();
    const notificationStore = createMessagingNotificationStore(f.pool);
    for (const member of [child, tutor, guardian]) {
      const allowed = await notificationStore.typingState(supervised, member.userId, member.sessionId);
      assert.deepEqual([...allowed!.participantUserIds].sort(), [child.userId, tutor.userId, guardian.userId].sort());
      const canonical = await f.pool.query<{ id: string }>(`SELECT account.id FROM "user" account JOIN conversation c ON c.id=$1 WHERE account.id=ANY($2::text[]) AND ${conversationAccessSql({ userAlias: "account" }, "c", "send")} ORDER BY account.id`, [supervised, [child.userId, tutor.userId, guardian.userId]]);
      assert.deepEqual(allowed!.participantUserIds, canonical.rows.map((row) => row.id), "One whole-arrangement canonical predicate must equal each recipient's send policy.");
    }
    childConnection.socket.emit("conversation:typing-start", packet(supervised)); guardianConnection.socket.emit("conversation:typing-start", packet(supervised)); await drain();
    assert.equal(service.typing.getDiagnostics().activeSources, 2); assert(guardianConnection.received.some((value) => value.participantId === child.userId)); assert(childConnection.received.some((value) => value.participantId === guardian.userId));
    await f.pool.query('UPDATE guardian_student SET status=\'revoked\',"revokedAt"=clock_timestamp() WHERE id=$1', [relationship]); await barrier(); assert.equal(service.typing.getDiagnostics().activeSources, 0);
    for (const member of [child, tutor, guardian]) assert.equal(await notificationStore.typingState(supervised, member.userId, member.sessionId), null);
    await linkGuardian(f.pool, guardian, child); await barrier();
    for (const [mutate, restore] of [
      [() => repository.blockUser(tutorActor, child.userId), () => repository.unblockUser(tutorActor, child.userId)],
      [() => f.pool.query('UPDATE conversation_participant SET status=\'removed\',"leftAt"=clock_timestamp() WHERE "conversationId"=$1 AND "identityId"=$2', [supervised, guardian.identityId]), () => f.pool.query('UPDATE conversation_participant SET status=\'active\',"leftAt"=NULL WHERE "conversationId"=$1 AND "identityId"=$2', [supervised, guardian.identityId])],
      [() => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [child.userId]), () => f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [child.userId])],
    ]) await withBrowserCleanup(async () => { await mutate(); await barrier(); for (const member of [child, tutor, guardian]) assert.equal(await notificationStore.typingState(supervised, member.userId, member.sessionId), null); }, [{ name: "restore supervised typing permissions", run: async () => { await restore(); await barrier(); } }]);
  });

  await t.test("a genuine lost stop expires on the server and unexpected disconnect removes an active socket contribution", { timeout: 20_000 }, async () => {
    const temporary = await connect(student); await barrier(); clearReceived();
    const expired = service.typing.getDiagnostics().expired;
    temporary.socket.emit("conversation:typing-start", packet(direct)); await drain();
    assert.equal(recipient.received.at(-1)?.isTyping, true); assert.equal(service.typing.getDiagnostics().activeSources, 1);
    // Deliberately send no stop event. The actual shared expiry timer must
    // remove this contribution even though both transports remain healthy.
    await waitForMessagingCondition(() => service.typing.getDiagnostics().expired === expired + 1 && service.typing.getDiagnostics().activeSources === 0, "The real lost-stop source did not expire on the server.", 12_000);
    await ping(); assert.equal(recipient.received.at(-1)?.isTyping, false); assert(temporary.socket.connected && recipient.socket.connected);
    temporary.socket.emit("conversation:typing-start", packet(direct)); await drain(); assert.equal(service.typing.getDiagnostics().activeSources, 1);
    temporary.socket.close(); await waitForMessagingCondition(() => service.typing.getDiagnostics().activeSources === 0, "The disconnected active typing source was retained.");
    await ping(); assert.equal(recipient.received.at(-1)?.isTyping, false); assert(recipient.socket.connected);
  });

  await t.test("account suspension and session deletion retire only invalidated sources while valid independent sessions remain connected", async () => {
    const otherSession = randomUUID(); await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [otherSession, randomUUID(), student.userId]);
    const device = await connect({ ...student, sessionId: otherSession }); await barrier();
    first.socket.emit("conversation:typing-start", packet(direct)); device.socket.emit("conversation:typing-start", packet(direct)); await drain();
    await f.pool.query('DELETE FROM session WHERE id=$1', [otherSession]); await barrier(); assert(!device.socket.connected); assert(first.socket.connected && second.socket.connected); assert.equal(service.typing.getDiagnostics().activeSources, 1);
    await withBrowserCleanup(async () => { await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [student.userId]); await barrier(); assert.equal(service.typing.getDiagnostics().activeSources, 0); assert(!first.socket.connected && !second.socket.connected); assert(recipient.socket.connected && unrelated.socket.connected); }, [{ name: "restore suspended typing fixture account", run: async () => { await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [student.userId]); await barrier(); } }]);
  });

  await t.test("typing authorization needs only existing narrow policy columns and rejects missing, expired and mismatched sessions", async () => {
    const role = `typing_reader_${randomUUID().replaceAll("-", "")}`;
    assert.match(role, /^typing_reader_[a-f0-9]{32}$/);
    await f.pool.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
    let restricted: Pool | undefined;
    await withBrowserCleanup(async () => {
      await f.pool.query(`GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`);
      for (const [table, columns] of [
        ['"user"', 'id,role,banned,"banExpires"'], ['session', 'id,"userId","expiresAt"'],
        ['conversation', 'id,status,"conversationType","createdByIdentityId"'],
        ['conversation_participant', '"conversationId","identityId","participantType",status,"leftAt"'],
        ['messaging_identity', 'id,"userId"'], ['messaging_profile', '"userId","ageCategory","tutorVerificationStatus","messagingStatus"'],
        ['guardian_student', '"guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt"'],
        ['user_block', '"blockerIdentityId","blockedIdentityId"'],
      ]) await f.pool.query(`GRANT SELECT (${columns}) ON ${table} TO "${role}"`);
      const connection = new URL(f.connectionString); connection.searchParams.set("options", `-c search_path=${f.schema},public -c role=${role}`);
      restricted = new Pool({ connectionString: connection.toString(), max: 1, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
      const pool = restricted, notificationStore = createMessagingNotificationStore(pool);
      assert.equal((await pool.query<{ role: string }>("SELECT current_user AS role")).rows[0].role, role);
      const actual = await notificationStore.typingState(direct, student.userId, student.sessionId);
      assert.deepEqual(actual?.participantUserIds, [student.userId, tutor.userId].sort());
      assert.equal(await notificationStore.typingState(direct, student.userId, tutor.sessionId), null);
      assert.equal(await notificationStore.typingState(direct, student.userId, randomUUID()), null);
      const expiredSession = randomUUID();
      await f.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()-interval \'1 second\',$2,clock_timestamp(),$3)', [expiredSession, randomUUID(), student.userId]);
      assert.equal(await notificationStore.typingState(direct, student.userId, expiredSession), null);
      await assert.rejects(pool.query("SELECT body FROM message LIMIT 1"), { code: "42501" });
      await assert.rejects(pool.query("SELECT subject FROM conversation LIMIT 1"), { code: "42501" });
      await assert.rejects(pool.query('SELECT email FROM "user" LIMIT 1'), { code: "42501" });
      await assert.rejects(pool.query('UPDATE conversation_participant SET "lastReadSequence"=0 WHERE false'), { code: "42501" });
      await assert.rejects(pool.query("SELECT version FROM messaging_sync_state LIMIT 1"), { code: "42501" });
      await assert.rejects(pool.query("INSERT INTO messaging_sync_state (\"userId\") VALUES ('forbidden')"), { code: "42501" });
    }, [
      { name: "typing restricted reader pool", run: () => restricted?.end() },
      { name: "typing restricted reader grants", run: () => f.pool.query(`DROP OWNED BY "${role}"`) },
      { name: "typing restricted reader role", run: () => f.pool.query(`DROP ROLE "${role}"`) },
    ]);
  });
});
