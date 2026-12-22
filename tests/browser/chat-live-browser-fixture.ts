import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { io, type Socket } from "socket.io-client";
import { createRealtimeServer } from "../../realtime/src/server.js";
import { createAuthenticationStore } from "../../realtime/src/database.js";
import { loadRealtimeConfig } from "../../realtime/src/config.js";
import { createNotificationListener } from "../../realtime/src/notifications/listener.js";
import type { Logger } from "../../realtime/src/logger.js";
import type { ClientToServerEvents, ServerToClientEvents, RoomSubscriptionAcknowledgement } from "../../shared/realtime/index.js";
import { isRoomChangedEvent, isRoomUnavailableEvent, isRoomSubscriptionAcknowledgement } from "../../shared/realtime/index.js";
import { isRoomOccupancySummary, isRoomOccupancyUnavailableEvent, isRoomParticipantsAcknowledgement, isRoomVisibilityAcknowledgement } from "../../shared/realtime/room-occupancy-events.js";
import { isRoomTypingChanged, type RoomTypingChanged } from "../../shared/realtime/room-typing-events.js";
import { createRealtimeTicket } from "../../shared/server/realtime-ticket.js";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events.js";
import type { ChatMemberFixture } from "../chat-test-helpers.js";
import { messagesBrowserFixture } from "./chat-messages-browser-fixture.js";
import { cleanupBrowserFixture } from "./browser-test-cleanup.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
type Service = ReturnType<typeof createRealtimeServer>;
type Peer = Socket<ServerToClientEvents, ClientToServerEvents>;

function origin(name: string) {
  const value = new URL(process.env[name] ?? "");
  assert(value.protocol === "http:" && ["localhost", "127.0.0.1"].includes(value.hostname) && value.port);
  assert(value.pathname === "/" && !value.username && !value.password && !value.search && !value.hash);
  return value;
}

/** The established room/browser fixture supplies actual Better Auth sessions,
 * web process, schema and cleanup. This wrapper adds one existing RT service,
 * a genuinely restricted principal and the existing persistent PG listener. */
export async function liveRoomBrowserFixture(t: TestContext) {
  const web = origin("CHAT_LIVE_BROWSER_WEB_URL"), realtime = origin("CHAT_LIVE_BROWSER_REALTIME_URL");
  assert.notEqual(web.hostname, realtime.hostname, "Separate loopback hostnames keep web cookies off the realtime connection.");
  const deferred: (() => unknown | Promise<unknown>)[] = [];
  const services = new Set<Service>(), peers = new Set<Peer>();
  const serviceStores = new WeakMap<Service, ReturnType<typeof createAuthenticationStore>>();
  const closes = new Map<Service, Promise<void>>();
  const shutdownMeasurements: { elapsedMs: number; completed: boolean; before: ReturnType<typeof shutdownState>; after: ReturnType<typeof shutdownState> }[] = [];
  function shutdownState(instance: Service) {
    return { sockets: instance.io.sockets.sockets.size, transports: instance.io.engine.clientsCount, listening: instance.httpServer.listening,
      occupancy: instance.rooms.getOccupancyDiagnostics(), typing: instance.rooms.getTypingDiagnostics(), roomAuthority: instance.rooms.getDiagnostics(),
      unread: instance.notifications.unread.diagnostics(), groupNotifications: instance.notifications.group.diagnostics(), moderation: instance.notifications.moderation.diagnostics(), pool: serviceStores.get(instance)?.getPoolDiagnostics?.(),
      listener: instance.notifications.listener.getDiagnostics(), dispatcher: instance.notifications.dispatcher.getDiagnostics() };
  }
  function closeService(instance: Service) {
    const existing = closes.get(instance); if (existing) return existing;
    const started = performance.now(), before = shutdownState(instance);
    const closing = (async () => {
      let completed = false;
      try { await instance.close(); completed = true; }
      finally {
        const measurement = { elapsedMs: Math.round((performance.now() - started) * 100) / 100, completed, before, after: shutdownState(instance) };
        shutdownMeasurements.push(measurement);
        console.log("Sanitised room realtime shutdown:", JSON.stringify(measurement));
      }
    })();
    closes.set(instance, closing); return closing;
  }
  let service: Service | undefined, roleCreated = false;
  let base: Awaited<ReturnType<typeof messagesBrowserFixture>> | undefined;
  const role = `chat_live_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  assert.match(role, /^chat_live_[a-f0-9]{32}$/);
  t.after(() => cleanupBrowserFixture([
    { name: "room-live-peers", run: () => { for (const peer of peers) peer.disconnect(); } },
    ...[...services].reverse().map(instance => ({ name: "room-live-realtime", run: () => closeService(instance) })),
    { name: "room-live-role", run: async () => {
      if (!roleCreated || !base) return;
      await base.pool.query(`DROP OWNED BY "${role}"`);
      await base.pool.query(`DROP ROLE "${role}"`);
    } },
    ...deferred.map(run => ({ name: "room-live-base", run })),
  ]));
  const previous = { web: process.env.CHAT_MESSAGES_BROWSER_WEB_URL, screenshots: process.env.CHAT_MESSAGES_BROWSER_SCREENSHOTS };
  process.env.CHAT_MESSAGES_BROWSER_WEB_URL = web.origin;
  process.env.CHAT_MESSAGES_BROWSER_SCREENSHOTS = process.env.CHAT_LIVE_BROWSER_SCREENSHOTS ?? "dist/chat-live-browser/screenshots";
  try {
    base = await messagesBrowserFixture({ after(callback: (context: TestContext) => unknown) { deferred.push(() => callback(t)); } } as TestContext);
  } finally {
    for (const [name, value] of Object.entries({ CHAT_MESSAGES_BROWSER_WEB_URL: previous.web, CHAT_MESSAGES_BROWSER_SCREENSHOTS: previous.screenshots })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  const fixture = base;
  await fixture.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  roleCreated = true;
  await fixture.pool.query(`GRANT USAGE ON SCHEMA "${fixture.schema}" TO "${role}"`);
  const grants = [
    'SELECT (id,name,role,banned,"banExpires") ON "user"',
    'SELECT (id,"userId","expiresAt") ON session',
    'SELECT ("ticketHash","sessionId","expiresAt"),DELETE ON realtime_auth_ticket',
    'SELECT ("sessionId","windowExpiresAt"),DELETE ON realtime_ticket_rate_limit',
    'SELECT (id,"conversationId","senderIdentityId",sequence) ON message',
    'SELECT (id,status,"conversationType","createdByIdentityId","receiptPolicyGeneration") ON conversation',
    'SELECT ("conversationId","identityId","participantType",status,"leftAt","lastReadSequence") ON conversation_participant',
    'SELECT (id,"userId") ON messaging_identity',
    'SELECT ("userId","ageCategory","tutorVerificationStatus","messagingStatus") ON messaging_profile',
    'SELECT ("guardianIdentityId","studentIdentityId",status,"verifiedAt","revokedAt") ON guardian_student',
    'SELECT ("blockerIdentityId","blockedIdentityId") ON user_block',
    'SELECT ON messaging_sync_state,messaging_sync_change',
    'SELECT ("userId","shareOnlinePresence","shareRoomPresence","shareRoomTyping","sendReadReceipts",version) ON account_presence_preference',
    'SELECT ("conversationId","identityId","policyGeneration","deliveredRanges") ON conversation_receipt',
    'UPDATE ("retainedThrough") ON messaging_sync_state',
    'DELETE ON messaging_sync_change',
    'EXECUTE ON FUNCTION messaging_cleanup_sync_changes(text,integer)',
    'SELECT (id,name,"ownershipType","ownerIdentityId","createdByIdentityId",visibility,audience,status,"postingMode","maxMembers","nextMessageSequence",version,"expiresAt") ON chat_room',
    'SELECT ("roomId","identityId","membershipRole","membershipStatus","leftAt","joinedAt","membershipGeneration","restrictionRevision","historyStartSequence") ON chat_room_member',
    'SELECT ("roomId","identityId","expiresAt","revokedAt") ON chat_room_posting_mute',
    'SELECT (id,"roomId","senderIdentityId","messageSequence","createdAt","mentionRecipients") ON chat_room_message',
    'SELECT ("userId",enabled,sound,content,revision,"updatedAt") ON account_group_notification_preference',
    'SELECT ("roomId","identityId","admissionAt",mode,"muteUntil",revision,"updatedAt") ON chat_room_notification_preference',
    'SELECT ("roomId","messageId","routeId","reactorIdentityId") ON chat_room_message_reaction',
    'SELECT ("messageId","roomId",removed,revision,"changeSequence") ON chat_room_message_moderation',
    'SELECT (id,"roomId","messageId",protected,"authorAuthority") ON chat_room_moderation_case',
    'SELECT ("caseId","reporterIdentityId") ON chat_room_message_report',
    'SELECT ("caseId","actorIdentityId",kind) ON chat_room_moderation_action',
  ];
  for (const grant of grants) await fixture.pool.query(`GRANT ${grant} TO "${role}"`);
  const restrictedUrl = new URL(fixture.connectionString); restrictedUrl.username = role; restrictedUrl.password = password;
  const restricted = new Pool({ connectionString: restrictedUrl.toString(), max: 1, connectionTimeoutMillis: 2_000 });
  try {
    assert.equal((await restricted.query('SELECT current_user AS principal')).rows[0].principal, role);
    for (const sql of ['SELECT information FROM chat_room_message_report LIMIT 1', 'SELECT "protectedText" FROM chat_room_moderation_action LIMIT 1', 'SELECT category FROM chat_room_moderation_case LIMIT 1']) await assert.rejects(restricted.query(sql), { code: "42501" });
    for (const sql of ['SELECT "mentionSpans" FROM chat_room_message LIMIT 1','SELECT body FROM chat_room_message LIMIT 1', 'SELECT rules FROM chat_room LIMIT 1', 'SELECT body FROM message LIMIT 1', 'SELECT email FROM "user" LIMIT 1', 'SELECT token FROM session LIMIT 1', 'SELECT "lastReadSequence" FROM chat_room_member LIMIT 1', 'UPDATE account_group_notification_preference SET enabled=false WHERE false', 'UPDATE chat_room SET version=version WHERE false']) await assert.rejects(restricted.query(sql), { code: "42501" });
  } finally { await restricted.end(); }
  const wire = { cookieFree: true, minimalEvents: true, pinHints: 0, mentionResets: 0, roomEvents: 0, occupancyEvents: 0, typingEvents: 0, roomMessageNotifications: 0, roomAccessNotifications: 0 };
  const observedRooms = new Set(Object.values(fixture.messageRooms).map(room => room.id));
  const outgoing = new Map<string, number>();
  const typingProjections = new Map<string, RoomTypingChanged>();
  const typingOutgoing = new Map<string, number>();
  const protocolMetrics = {
    participants: { requests: 0, accepted: 0, failures: {} as Record<string, number> },
    visibility: { requests: 0, positive: 0, negative: 0, acknowledged: 0, accepted: 0, failures: {} as Record<string, number>, recoveryAttempts: 0, recovered: 0 },
  };
  let store: ReturnType<typeof createAuthenticationStore> | undefined;
  const startRealtime = async () => {
    if (service && !service.isShuttingDown) return;
    typingProjections.clear();
    const config = loadRealtimeConfig({ NODE_ENV: "test", DATABASE_URL: restrictedUrl.toString(), REALTIME_PORT: realtime.port,
      REALTIME_ALLOWED_ORIGINS: web.origin, REALTIME_DB_POOL_MAX: "4", REALTIME_SESSION_CHECK_INTERVAL_SECONDS: "60", REALTIME_LOG_LEVEL: "error" });
    store = createAuthenticationStore(config, quiet);
    service = createRealtimeServer(config, quiet, { store, notificationListenerFactory: options => createNotificationListener({ ...options,
      onNotification(notification) {
        const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
        if (parsed.ok && "roomId" in parsed.event && typeof parsed.event.roomId === "string" && observedRooms.has(parsed.event.roomId)) {
          if (parsed.event.type === "chat.room.message_created") wire.roomMessageNotifications++;
          if (parsed.event.type === "chat.room.access_changed") wire.roomAccessNotifications++;
        }
        options.onNotification(notification);
      },
    }) });
    const instance = service; services.add(instance); serviceStores.set(instance, store);
    instance.httpServer.prependListener("request", request => { if (request.url?.startsWith("/socket.io/")) wire.cookieFree &&= request.headers.cookie === undefined; });
    instance.httpServer.on("upgrade", request => { wire.cookieFree &&= request.headers.cookie === undefined; });
    instance.io.on("connection", socket => {
      const rateLimitedSources = new Set<string>();
      // Observe public requests and their real ACKs without changing admission,
      // budgets, packet order or browser behavior. No scoped IDs are reported.
      socket.use((packet, next) => {
        const [event, input] = packet;
        if (event !== "chat:room:participants" && event !== "chat:room:occupancy-visibility") { next(); return; }
        const callback = packet[packet.length - 1];
        const visibility = event === "chat:room:occupancy-visibility";
        const visible = !!input && typeof input === "object" && "visible" in input && input.visible === true;
        const source = !!input && typeof input === "object" && "subscriptionId" in input && typeof input.subscriptionId === "string" ? input.subscriptionId : null;
        if (visibility) {
          protocolMetrics.visibility.requests++;
          if (visible) { protocolMetrics.visibility.positive++; if (source && rateLimitedSources.has(source)) protocolMetrics.visibility.recoveryAttempts++; }
          else protocolMetrics.visibility.negative++;
        } else protocolMetrics.participants.requests++;
        if (typeof callback === "function") packet[packet.length - 1] = (value: unknown) => {
          if (visibility && isRoomVisibilityAcknowledgement(value)) {
            protocolMetrics.visibility.acknowledged++;
            if (value.ok) {
              protocolMetrics.visibility.accepted++;
              if (visible && source && rateLimitedSources.delete(source)) protocolMetrics.visibility.recovered++;
            } else {
              protocolMetrics.visibility.failures[value.code] = (protocolMetrics.visibility.failures[value.code] ?? 0) + 1;
              if (visible && source && value.code === "RATE_LIMITED") rateLimitedSources.add(source);
            }
          } else if (!visibility && isRoomParticipantsAcknowledgement(value)) {
            if (value.ok) protocolMetrics.participants.accepted++;
            else protocolMetrics.participants.failures[value.code] = (protocolMetrics.participants.failures[value.code] ?? 0) + 1;
          }
          callback(value);
        };
        next();
      });
      socket.onAnyOutgoing((event, ...args: unknown[]) => {
      if (!event.startsWith("chat:room:")) return;
      if (event === "chat:room:typing-changed") {
        wire.typingEvents++;
        wire.minimalEvents &&= args.length === 1 && isRoomTypingChanged(args[0]);
        if (isRoomTypingChanged(args[0])) typingProjections.set(socket.data.userId!, args[0]);
        typingOutgoing.set(socket.data.userId!, (typingOutgoing.get(socket.data.userId!) ?? 0) + 1);
        return;
      }
      if (event === "chat:room:occupancy" || event === "chat:room:occupancy-unavailable") {
        wire.occupancyEvents++;
        wire.minimalEvents &&= args.length === 1 && (event === "chat:room:occupancy" ? isRoomOccupancySummary(args[0]) : isRoomOccupancyUnavailableEvent(args[0]));
        return;
      }
      if(event==="chat:room:pins-changed")wire.pinHints++;
      if(event==="chat:room:mentions-reset")wire.mentionResets++;
      wire.roomEvents++;
      outgoing.set(socket.data.userId!, (outgoing.get(socket.data.userId!) ?? 0) + 1);
      wire.minimalEvents &&= args.length === 1 && (event === "chat:room:unavailable" ? isRoomUnavailableEvent(args[0]) : ["chat:room:changed", "chat:room:access-changed", "chat:room:mentions-reset", "chat:room:pins-changed", "chat:room:reactions-changed", "chat:room:reactions-reset"].includes(event) && isRoomChangedEvent(args[0]));
      });
    });
    await instance.listen();
    await untilTutor(() => instance.notifications.listener.isListening(), "The existing room realtime listener did not subscribe.");
    assert.equal(await store.readiness(), true, "Restricted room realtime readiness did not pass.");
  };
  await startRealtime();
  const current = () => { assert(service); return service; };
  const stopRealtime = async () => { if (service) await closeService(service); };
  const connectPeer = async (member: Pick<ChatMemberFixture, "userId" | "sessionId">) => {
    const ticket = createRealtimeTicket();
    await fixture.pool.query('INSERT INTO realtime_auth_ticket ("ticketHash","sessionId","expiresAt") VALUES ($1,$2,clock_timestamp()+interval \'1 minute\')', [ticket.ticketHash, member.sessionId]);
    const peer: Peer = io(realtime.origin, { autoConnect: false, reconnection: false, transports: ["websocket"], extraHeaders: { Origin: web.origin }, auth: { ticket: ticket.ticket } });
    peers.add(peer);
    await new Promise<void>((resolve, reject) => { peer.once("connect", resolve); peer.once("connect_error", reject); peer.connect(); });
    return peer;
  };
  const subscribe = async (peer: Peer, roomId: string) => {
    const input = { roomId, subscriptionId: randomUUID() };
    let initialHint = false;
    const changed = (value: unknown) => { if (isRoomChangedEvent(value) && value.roomId === input.roomId && value.subscriptionId === input.subscriptionId) initialHint = true; };
    peer.on("chat:room:changed", changed);
    try {
      const ack = await new Promise<RoomSubscriptionAcknowledgement>((resolve, reject) => peer.timeout(5_000).emit("chat:room:subscribe", input, (error, result) => error ? reject(error) : resolve(result)));
      assert(isRoomSubscriptionAcknowledgement(ack)); assert.equal(ack.ok, true);
      if (ack.ok) assert.deepEqual(ack, { ok: true, ...input });
      await untilTutor(() => initialHint, "The initial subscription catch-up hint did not settle before the workload baseline.");
      return input;
    } finally { peer.off("chat:room:changed", changed); }
  };
  const connectionUsage = async () => {
    const result = await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1', [role]);
    return { connections: result.rows[0].count, pool: store?.getPoolDiagnostics?.(), listener: current().notifications.listener.getDiagnostics() };
  };
  return { ...fixture, realtime, wire, outgoing, typingProjections, typingOutgoing, shutdownMeasurements, occupancyProtocolMetrics: () => structuredClone(protocolMetrics), observeRoom: (roomId: string) => observedRooms.add(roomId), service: current, startRealtime, stopRealtime, connectPeer, subscribe, connectionUsage };
}
