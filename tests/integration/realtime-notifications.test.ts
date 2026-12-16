import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { Client, Pool } from "pg";
import { io, type Socket } from "socket.io-client";
import type { ClientToServerEvents } from "../../shared/realtime/index.js";
import { realtimeNotificationChannel, parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import type { DatabaseRealtimeEvent } from "../../shared/realtime/database-event-types.js";
import { publishRealtimeEvent } from "../../shared/server/realtime-event-publisher.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import type { Logger } from "../../realtime/src/logger.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import { createDatabaseEventHandlers } from "../../realtime/src/notifications/handlers.js";
import type { NotificationListenerOptions } from "../../realtime/src/notifications/types.js";

const origin = "http://localhost:3000";
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
interface TestEvents { "test:private": (value: { value: string }) => void; }
type TestSocket = Socket<TestEvents, ClientToServerEvents>;

function testDatabaseURL(): string {
  const configured = process.env.REALTIME_TEST_DATABASE_URL;
  assert(configured, "Set REALTIME_TEST_DATABASE_URL to a disposable local tutorseekers_realtime_test database. Normal DATABASE_URL is never used.");
  assert.notEqual(process.env.NODE_ENV, "production", "Notification fixtures cannot run in production.");
  for (const name of ["RAILWAY_ENVIRONMENT_ID", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]) assert(!process.env[name], "Notification fixtures cannot run on Railway.");
  const url = new URL(configured);
  assert(["postgres:", "postgresql:"].includes(url.protocol));
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Only a loopback disposable database is permitted.");
  assert.equal(url.pathname, "/tutorseekers_realtime_test");
  assert.equal(url.search, "", "The explicit test URL cannot override connection properties.");
  assert.equal(url.hash, "");
  return configured;
}

async function waitUntil(condition: () => boolean | Promise<boolean>, description: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert(Date.now() < deadline, description);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
  }
}

async function settleNotifications(): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
}

async function member(pool: Pool) {
  const userId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES ($1,'Disposable notification member',$2,true,'tutor')`, [userId, `${userId}@example.test`]);
  await session(pool, userId, sessionId);
  return { userId, sessionId };
}

async function session(pool: Pool, userId: string, sessionId: string = randomUUID()): Promise<string> {
  await pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,statement_timestamp()+interval '1 hour',$2,statement_timestamp(),$3)`, [sessionId, randomUUID(), userId]);
  return sessionId;
}

async function fixture(t: TestContext) {
  const connectionString = testDatabaseURL();
  const schema = `realtime_notify_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const url = new URL(connectionString);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: url.toString(), max: 6, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  t.after(async () => {
    await pool.end();
    assert.match(schema, /^realtime_notify_[a-f0-9]{32}$/);
    try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
  for (const name of ["001_auth.sql", "002_account_onboarding.sql", "003_default_tutor_accounts.sql", "004_realtime_auth_tickets.sql"]) {
    await pool.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
  }
  const preserved = await member(pool);
  const ticket = createRealtimeTicket();
  await pool.query(`INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,statement_timestamp()+interval '1 minute')`, [ticket.ticketHash, preserved.sessionId]);
  const migration = await pool.connect();
  try {
    await migration.query("BEGIN");
    await migration.query(await readFile(resolve(__dirname, "../../db/migrations/005_realtime_notifications.sql"), "utf8"));
    await migration.query(await readFile(resolve(__dirname, "../../db/migrations/006_messaging_foundations.sql"), "utf8"));
    for (const name of ["007_messaging_api_limits.sql", "008_unread_refresh_rate_limit.sql", "009_messaging_unread_access_notifications.sql", "010_messaging_reply_permission_notifications.sql", "011_messaging_read_access_generations.sql", "012_messaging_durable_recovery.sql", "013_account_presence_privacy.sql", "014_messaging_receipts.sql"]) {
      await migration.query(await readFile(resolve(__dirname, "../../db/migrations", name), "utf8"));
    }
    await migration.query("COMMIT");
  } catch (error) { await migration.query("ROLLBACK"); throw error; }
  finally { migration.release(); }
  return { pool, url: url.toString(), preserved, preservedTicketHash: ticket.ticketHash };
}

async function rawListener(t: TestContext, databaseUrl: string) {
  const events: DatabaseRealtimeEvent[] = [];
  const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000, query_timeout: 2_000 });
  client.on("error", () => undefined);
  client.on("notification", (message) => {
    const parsed = parseDatabaseRealtimeNotification(message.channel, message.payload);
    if (parsed.ok) events.push(parsed.event);
  });
  t.after(() => client.end());
  await client.connect();
  await client.query(`LISTEN ${realtimeNotificationChannel}`);
  return events;
}

async function serviceFixture(t: TestContext, environment: Awaited<ReturnType<typeof fixture>>, target?: { userId: string }) {
  const clients: { client: Client; pid: number }[] = [];
  const seenEvents = new Set<string>();
  const listenerFactory = (options: NotificationListenerOptions) => createNotificationListener({
    ...options,
    random: () => 1,
    createClient(settings) {
      const client = new Client({ connectionString: settings.databaseUrl, connectionTimeoutMillis: settings.connectTimeoutMs, statement_timeout: settings.connectTimeoutMs, query_timeout: settings.connectTimeoutMs + 100, application_name: "tutorseekers-notification-integration", keepAlive: true });
      return {
        async connect() {
          await client.connect();
          const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          clients.push({ client, pid: result.rows[0].pid });
        },
        query: (text) => client.query(text),
        end: () => client.end(),
        destroy() { client.connection.stream.destroy(); },
        on(event, callback) { client.addListener(event, callback); },
        off(event, callback) { client.removeListener(event, callback); },
      };
    },
  });
  const config = { ...loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: environment.url, REALTIME_ALLOWED_ORIGINS: origin, REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "300", REALTIME_LOG_LEVEL: "error" }), port: 0 };
  const service = createRealtimeServer<TestEvents>(config, logger, {
    notificationListenerFactory: listenerFactory,
    notificationHandlers: (connections) => {
      const production = createDatabaseEventHandlers(connections);
      return {
        "user.access_changed": async (event) => {
          await production["user.access_changed"](event);
          seenEvents.add(event.eventId);
          if (target?.userId !== event.userId) return;
          const result = await environment.pool.query<{ permitted: boolean }>(`SELECT (role='tutor' AND (banned IS DISTINCT FROM TRUE OR "banExpires"<=clock_timestamp())) AS permitted FROM "user" WHERE id=$1`, [event.userId]);
          if (result.rows[0]?.permitted) connections.emitToUser(event.userId, "test:private", { value: "authorised-current-state" });
        },
      };
    },
  });
  t.after(() => service.close());
  await service.listen();
  await waitUntil(() => service.notifications.listener.isListening(), "The real PostgreSQL LISTEN subscription did not become ready.");
  const address = service.httpServer.address();
  assert(address && typeof address !== "string");
  return { service, url: `http://127.0.0.1:${address.port}`, clients, seenEvents };
}

async function connect(t: TestContext, pool: Pool, url: string, sessionId: string): Promise<TestSocket> {
  const ticket = createRealtimeTicket();
  await pool.query(`INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,statement_timestamp()+interval '1 minute')`, [ticket.ticketHash, sessionId]);
  const socket: TestSocket = io(url, { autoConnect: false, reconnection: false, timeout: 2_000, transports: ["websocket"], extraHeaders: { Origin: origin }, auth: { ticket: ticket.ticket } });
  t.after(() => { socket.close(); socket.removeAllListeners(); socket.io.removeAllListeners(); });
  await new Promise<void>((resolveConnect, reject) => {
    const timeout = setTimeout(() => finish(new Error("The authenticated test socket did not connect.")), 3_000);
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("connect_error", onError);
      if (error) reject(error); else resolveConnect();
    };
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    socket.once("connect", onConnect);
    socket.once("connect_error", onError);
    socket.connect();
  });
  return socket;
}

test("real PostgreSQL notifications, transactional invalidation and recipient isolation", { timeout: 90_000 }, async (t) => {
  const environment = await fixture(t);
  const { pool } = environment;

  await t.test("the additive migration preserves existing members, sessions, roles and tickets", async () => {
    const result = await pool.query<{ role: string; sessionId: string; ticketHash: string }>(`SELECT u.role,s.id AS "sessionId",t."ticketHash" FROM "user" u JOIN session s ON s."userId"=u.id JOIN realtime_auth_ticket t ON t."sessionId"=s.id WHERE u.id=$1`, [environment.preserved.userId]);
    assert.deepEqual(result.rows, [{ role: "tutor", sessionId: environment.preserved.sessionId, ticketHash: environment.preservedTicketHash }]);
    // Messaging tables belong to additive migration 006. Notifications still
    // introduce no durable event history or outbox infrastructure.
    const unexpectedTables = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema=current_schema() AND table_name IN ('realtime_event_history','outbox')`);
    assert.equal(unexpectedTables.rows[0].count, 0);
  });

  await t.test("the publisher delivers only after commit and rollback delivers nothing", async (transaction) => {
    const received = await rawListener(transaction, environment.url);
    const memberId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const committed = await publishRealtimeEvent(client, { type: "user.access_changed", userId: memberId });
      await settleNotifications();
      assert.equal(received.some((event) => event.eventId === committed.eventId), false);
      await client.query("COMMIT");
      await waitUntil(() => received.some((event) => event.eventId === committed.eventId), "The committed publisher event was not delivered.");
      assert.deepEqual(received.find((event) => event.eventId === committed.eventId), committed);
      await client.query("BEGIN");
      const duplicate = await publishRealtimeEvent(client, { type: "user.access_changed", userId: memberId });
      await publishRealtimeEvent(client, duplicate);
      await client.query("COMMIT");
      await waitUntil(() => received.some((event) => event.eventId === duplicate.eventId), "The duplicate transaction signal was not delivered.");
      await settleNotifications();
      assert.equal(received.filter((event) => event.eventId === duplicate.eventId).length, 1, "PostgreSQL may coalesce identical payloads within one transaction.");
      await client.query("BEGIN");
      const rolledBack = await publishRealtimeEvent(client, { type: "session.revoked", sessionId: randomUUID() });
      await client.query("ROLLBACK");
      await settleNotifications();
      assert.equal(received.some((event) => event.eventId === rolledBack.eventId), false);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });

  await t.test("oversized legacy identifiers do not block existing session deletion or access updates", async () => {
    const oversizedUser = "u".repeat(9_000);
    const oversizedSession = "s".repeat(9_000);
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES ($1,'Legacy oversized identifier',$2,true,'tutor')`, [oversizedUser, `${randomUUID()}@example.test`]);
    await session(pool, oversizedUser, oversizedSession);
    assert.equal((await pool.query(`UPDATE "user" SET role='student' WHERE id=$1`, [oversizedUser])).rowCount, 1);
    assert.equal((await pool.query(`DELETE FROM session WHERE id=$1`, [oversizedSession])).rowCount, 1);
  });

  await t.test("trigger envelopes use the same contract and harmless profile/session updates do not notify", async (triggers) => {
    const received = await rawListener(triggers, environment.url);
    const account = await member(pool);
    const relevant = () => received.filter((event) => event.type === "user.access_changed" ? event.userId === account.userId : event.type === "session.revoked" && event.sessionId === account.sessionId);
    await pool.query(`UPDATE "user" SET name='Harmless profile update',"updatedAt"=statement_timestamp() WHERE id=$1`, [account.userId]);
    await pool.query(`UPDATE session SET "updatedAt"=statement_timestamp(),"expiresAt"="expiresAt"+interval '1 hour' WHERE id=$1`, [account.sessionId]);
    await settleNotifications();
    assert.equal(relevant().length, 0);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`UPDATE "user" SET role='student' WHERE id=$1`, [account.userId]);
      await settleNotifications();
      assert.equal(relevant().length, 0);
      await client.query("ROLLBACK");
      await settleNotifications();
      assert.equal(relevant().length, 0);
      await client.query("BEGIN");
      await client.query(`UPDATE "user" SET role='student' WHERE id=$1`, [account.userId]);
      await client.query("COMMIT");
      await waitUntil(() => relevant().some((event) => event.type === "user.access_changed"), "The committed role trigger event was not delivered.");
      const envelope = relevant()[0];
      assert.deepEqual(Object.keys(envelope).sort(), ["eventId", "occurredAt", "type", "userId", "version"]);
      assert.equal(parseDatabaseRealtimeNotification(realtimeNotificationChannel, JSON.stringify(envelope)).ok, true);
      await client.query(`DELETE FROM session WHERE id=$1`, [account.sessionId]);
      await waitUntil(() => relevant().some((event) => event.type === "session.revoked"), "The session deletion trigger event was not delivered.");
    } finally { await client.query("ROLLBACK"); client.release(); }
  });

  await t.test("database signals reach only permitted sockets and promptly revoke the affected desktop session and user", async (sockets) => {
    const a = await member(pool);
    const b = await member(pool);
    const c = await member(pool);
    const mobile = await session(pool, a.userId);
    const started = await serviceFixture(sockets, environment, a);
    const connections = await Promise.all([
      connect(sockets, pool, started.url, a.sessionId), connect(sockets, pool, started.url, a.sessionId),
      connect(sockets, pool, started.url, mobile), connect(sockets, pool, started.url, b.sessionId), connect(sockets, pool, started.url, c.sessionId),
    ]);
    const received = connections.map(() => [] as unknown[]);
    connections.forEach((socket, index) => socket.on("test:private", (payload) => received[index].push(payload)));
    assert.equal(started.clients.length, 1, "Additional browser sockets must not create PostgreSQL listeners.");
    assert.equal((await fetch(`${started.url}/ready`)).status, 200);
    const event = await publishRealtimeEvent(pool, { type: "user.access_changed", userId: a.userId });
    await waitUntil(() => received.slice(0, 3).every((events) => events.length === 1), "The trusted test handler did not deliver to all target sockets.");
    await Promise.all(connections.map((socket) => socket.timeout(2_000).emitWithAck("system:ping")));
    assert.deepEqual(received, [[{ value: "authorised-current-state" }], [{ value: "authorised-current-state" }], [{ value: "authorised-current-state" }], [], []]);
    assert(started.seenEvents.has(event.eventId));
    // Fabricated invalidations are merely hints: still-valid sessions must survive.
    await publishRealtimeEvent(pool, { type: "session.revoked", sessionId: b.sessionId });
    await publishRealtimeEvent(pool, { type: "user.access_changed", userId: randomUUID() });
    await pool.query("SELECT pg_notify($1,$2)", [realtimeNotificationChannel, '{"version":1,"type":"arbitrary:broadcast","room":"all"}']);
    await settleNotifications();
    assert(connections.every((socket) => socket.connected));
    const transaction = await pool.connect();
    try {
      await transaction.query("BEGIN");
      await transaction.query(`DELETE FROM session WHERE id=$1`, [a.sessionId]);
      await settleNotifications();
      assert(connections[0].connected && connections[1].connected, "Uncommitted revocation must not disconnect transports.");
      await transaction.query("COMMIT");
      await waitUntil(() => !connections[0].connected && !connections[1].connected, "Committed desktop revocation did not invalidate both tabs promptly.");
    } finally { await transaction.query("ROLLBACK"); transaction.release(); }
    assert(connections.slice(2).every((socket) => socket.connected));
    await pool.query(`UPDATE "user" SET banned=true,"banExpires"=statement_timestamp()+interval '1 hour' WHERE id=$1`, [a.userId]);
    await waitUntil(() => !connections[2].connected, "The account restriction did not invalidate the remaining mobile session.");
    assert(connections[3].connected && connections[4].connected);
    // A duplicate delayed event remains harmless after the member has gone offline.
    await pool.query("SELECT pg_notify($1,$2)", [realtimeNotificationChannel, JSON.stringify(event)]);
    await settleNotifications();
    assert(connections[3].connected && connections[4].connected);
  });

  await t.test("role changes and user deletion invalidate stale identities while unrelated profiles and expired bans remain valid", async (sockets) => {
    const account = await member(pool);
    const other = await member(pool);
    const started = await serviceFixture(sockets, environment);
    const target = await connect(sockets, pool, started.url, account.sessionId);
    const independent = await connect(sockets, pool, started.url, other.sessionId);
    await pool.query(`UPDATE "user" SET name='Another harmless profile name' WHERE id=$1`, [account.userId]);
    await pool.query(`UPDATE "user" SET banned=true,"banExpires"=statement_timestamp()-interval '1 second' WHERE id=$1`, [account.userId]);
    await settleNotifications();
    assert(target.connected && independent.connected);
    await pool.query(`UPDATE "user" SET banned=false,"banExpires"=NULL WHERE id=$1`, [account.userId]);
    await pool.query(`UPDATE "user" SET role='student' WHERE id=$1`, [account.userId]);
    await waitUntil(() => !target.connected, "The stale role connection was not invalidated.");
    assert(independent.connected);
    const fresh = await connect(sockets, pool, started.url, account.sessionId);
    await publishRealtimeEvent(pool, { type: "user.access_changed", userId: account.userId, occurredAt: "2020-01-01T00:00:00.000Z" });
    await settleNotifications();
    assert(fresh.connected, "A stale notification must compare current state rather than revoke a current identity.");
    await pool.query(`DELETE FROM "user" WHERE id=$1`, [account.userId]);
    await waitUntil(() => !fresh.connected, "Deleting a member did not invalidate its cascaded session.");
    assert(independent.connected);
  });

  await t.test("trusted private delivery excludes expired connections and tolerates offline recipients", async (sockets) => {
    const account = await member(pool);
    const independentSession = await session(pool, account.userId);
    const started = await serviceFixture(sockets, environment, account);
    const expired = await connect(sockets, pool, started.url, account.sessionId);
    const valid = await connect(sockets, pool, started.url, independentSession);
    const received: unknown[][] = [[], []];
    expired.on("test:private", (payload) => received[0].push(payload));
    valid.on("test:private", (payload) => received[1].push(payload));
    // Ordinary expiry updates intentionally do not generate trigger events.
    await pool.query(`UPDATE session SET "expiresAt"=statement_timestamp()-interval '1 second' WHERE id=$1`, [account.sessionId]);
    await publishRealtimeEvent(pool, { type: "user.access_changed", userId: account.userId });
    await waitUntil(() => !expired.connected && received[1].length === 1, "Current-state delivery did not exclude the expired session.");
    assert.deepEqual(received, [[], [{ value: "authorised-current-state" }]]);
    valid.close();
    await waitUntil(() => started.service.connections.getUserConnectionCount(account.userId) === 0, "The offline recipient was not cleaned up.");
    const event = await publishRealtimeEvent(pool, { type: "user.access_changed", userId: account.userId });
    await waitUntil(() => started.seenEvents.has(event.eventId), "An offline recipient prevented the valid event handler from completing.");
    assert.equal((await fetch(`${started.url}/ready`)).status, 200);
  });

  await t.test("listener interruption changes readiness, preserves valid sockets and reconciles missed revocation after re-subscription", async (sockets) => {
    const account = await member(pool);
    const other = await member(pool);
    const started = await serviceFixture(sockets, environment, other);
    const target = await connect(sockets, pool, started.url, account.sessionId);
    const independent = await connect(sockets, pool, started.url, other.sessionId);
    const oldPid = started.clients[0].pid;
    assert.equal((await pool.query<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [oldPid])).rows[0].terminated, true);
    await waitUntil(() => !started.service.notifications.listener.isListening(), "Listener termination was not detected.");
    assert.equal((await fetch(`${started.url}/health`)).status, 200);
    assert.equal((await fetch(`${started.url}/ready`)).status, 503);
    assert(target.connected && independent.connected, "A listener-only outage must not itself revoke valid authentication.");
    await pool.query(`DELETE FROM session WHERE id=$1`, [account.sessionId]);
    await waitUntil(() => started.clients.length === 2 && started.service.notifications.listener.isListening(), "The listener did not reconnect and restore LISTEN.");
    await waitUntil(() => !target.connected, "Post-subscription reconciliation missed the session revoked during the interruption.");
    assert(independent.connected);
    const received: unknown[] = [];
    independent.on("test:private", (payload) => received.push(payload));
    await publishRealtimeEvent(pool, { type: "user.access_changed", userId: other.userId });
    await waitUntil(() => received.length === 1, "The restored listener did not process a subsequent valid event exactly once.");
    await settleNotifications();
    assert.deepEqual(received, [{ value: "authorised-current-state" }]);
    assert.equal((await fetch(`${started.url}/ready`)).status, 200);
    await started.service.close();
    assert.equal(started.service.notifications.listener.getState(), "stopped");
    const active = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE pid=ANY($1::int[])", [started.clients.map((entry) => entry.pid)]);
    assert.equal(active.rows[0].count, 0, "Graceful shutdown must close every dedicated test listener backend.");
  });
});
