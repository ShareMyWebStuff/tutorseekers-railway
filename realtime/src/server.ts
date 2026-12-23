import { roomTiming } from "./room-timing.js";
import { createRoomNotificationPublisher } from "./notifications/room-notifications";
import { createRoomModerationPublisher } from "./notifications/room-moderation";
import { createServer } from "node:http";
import type { Socket as NetworkSocket } from "node:net";
import type { Duplex } from "node:stream";
import type { RealtimeConfig } from "./config";
import { handleHealthRequest } from "./health";
import { createLogger, operationalErrorCode } from "./logger";
import type { Logger } from "./logger";
import { closeRealtimeResources } from "./shutdown";
import { createSocketServer } from "./socket";
import { createAuthenticationStore } from "./database";
import type { AuthenticationStore } from "./auth/store";
import { createSocketAuthenticator } from "./auth/authenticate-socket";
import { createSessionMonitor } from "./auth/session-monitor";
import { createTicketCleanup } from "./auth/ticket-cleanup";
import { createMessagingSyncCleanup } from "./auth/messaging-sync-cleanup";
import { createReadinessCheck } from "./readiness";
import type { ServerToClientEvents } from "../../shared/realtime";
import type { EventContract } from "./connections/types";
import type { ConnectionManager } from "./connections/connection-manager";
import { createNotificationListener } from "./notifications/listener";
import type { NotificationListener, NotificationListenerOptions } from "./notifications/types";
import { createEventDispatcher } from "./notifications/dispatcher";
import { createDatabaseEventHandlers, invalidateConnectedUnreadCounts, type DatabaseEventHandlers } from "./notifications/handlers";
import { parseDatabaseRealtimeNotification } from "../../shared/realtime/database-events";
import type { PresenceClock } from "./presence/presence-manager";
import { createPushRuntime } from "./push/runtime";
import { createEmailRuntime, type EmailRuntime } from "./email/runtime";
import { createRealtimeObservability, type ObservationOptions } from "./observability";
import { createRoomUnreadInvalidator } from "./notifications/room-unread";

export function createRealtimeServer<Events extends EventContract<Events> = ServerToClientEvents>(config: RealtimeConfig, logger: Logger = createLogger(config.logLevel), options: {
  shutdownTimeoutMs?: number;
  store?: AuthenticationStore;
  notificationListenerFactory?: (options: NotificationListenerOptions) => NotificationListener;
  notificationHandlers?: (connections: ConnectionManager<Events>) => Partial<DatabaseEventHandlers>;
  presenceClock?: PresenceClock;
  emailRuntimeFactory?: typeof createEmailRuntime;
  observability?: ObservationOptions;
} = {}) {
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1) {
    throw new Error("shutdownTimeoutMs must be a positive integer.");
  }
  let shuttingDown = false;
  let started = false;
  let startup: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  const connections = new Set<NetworkSocket>();
  const activeResponses = new WeakMap<NetworkSocket, number>();
  const upgradedConnections = new Set<Duplex>();
  const store = options.store ?? createAuthenticationStore(config, logger);
  const authenticator = createSocketAuthenticator<Events>(store, { authTimeoutMs: config.authTimeoutMs, isShuttingDown: () => shuttingDown, logger });
  const monitor = createSessionMonitor(store, { intervalMs: config.sessionCheckIntervalSeconds * 1_000, logger });
  const cleanup = createTicketCleanup(store, { logger });
  const syncCleanup = createMessagingSyncCleanup(store, { logger });
  const push = config.push?.enabled ? createPushRuntime(config.push, logger) : undefined;
  if (config.push && !config.push.enabled && config.push.reason === "configuration") logger.warn("push_configuration_unavailable", { category: "configuration" });
  let email: EmailRuntime | undefined;
  if (config.email?.enabled) {
    try { email = (options.emailRuntimeFactory ?? createEmailRuntime)(config.email, logger); }
    catch { logger.warn("email_configuration_unavailable", { category: "configuration" }); }
  } else if (config.email?.reason === "configuration") logger.warn("email_configuration_unavailable", { category: "configuration" });
  const isReady = createReadinessCheck(store, () => started && !shuttingDown && listener.isListening());
  const httpServer = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 }, (request, response) => {
    if (request.method === "GET" && request.url?.split("?", 1)[0] === "/ready") {
      void isReady().then((ready) => {
        if (response.destroyed) return;
        response.writeHead(ready ? 200 : 503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        response.end(JSON.stringify({ status: ready ? "ready" : "unavailable", service: "tutorseekers-realtime" }));
      });
      return;
    }
    if (request.method === "GET" && request.url?.split("?", 1)[0] === "/push/ready") {
      const ready = !!push?.diagnostics.ready && !shuttingDown;
      response.writeHead(ready ? 200 : 503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify({ status: ready ? "ready" : push ? "unavailable" : "disabled", service: "tutorseekers-push" })); return;
    }
    if (request.method === "GET" && request.url?.split("?", 1)[0] === "/email/ready") {
      const ready = !!email?.diagnostics.ready && !shuttingDown;
      response.writeHead(ready ? 200 : 503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify({ status: ready ? "ready" : email ? "unavailable" : "disabled", service: "tutorseekers-email" })); return;
    }
    handleHealthRequest(request, response, shuttingDown);
  });
  httpServer.on("connection", (connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
    // Socket.IO may still be awaiting its adapters before it closes the HTTP
    // listener. A late browser preconnect cannot become new shutdown work.
    if (shuttingDown) connection.destroy();
  });
  httpServer.on("upgrade", (_request, connection) => {
    upgradedConnections.add(connection);
    connection.once("close", () => upgradedConnections.delete(connection));
    if (shuttingDown) connection.destroy();
  });
  httpServer.on("error", (error) => logger.error("server_error", { code: operationalErrorCode(error) }));
  const { io, connections: connectionManager, typing, presence, rooms } = createSocketServer<Events>(httpServer, config, logger, () => shuttingDown, authenticator, monitor, store, () => listener.isListening(), options.presenceClock);
  // Register after Socket.IO attaches, ahead of its wrapper, so every admitted
  // response is tracked before a handler can finish it. Counts also preserve
  // concurrent pipelined responses; weak ownership retains no idle socket.
  httpServer.prependListener("request", (request, response) => {
    const connection = request.socket;
    activeResponses.set(connection, (activeResponses.get(connection) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      response.off("finish", release); response.off("close", release);
      const remaining = (activeResponses.get(connection) ?? 1) - 1;
      if (remaining > 0) activeResponses.set(connection, remaining);
      else {
        activeResponses.delete(connection);
        if (shuttingDown) connection.destroy();
      }
    };
    response.once("finish", release); response.once("close", release);
  });
  const groupUnread = createRoomUnreadInvalidator({
    connectedUsers: () => connectionManager.getConnectedUserIds(),
    recipients: (batch, users) => store.rooms?.unreadRecipients(batch, users) ?? Promise.resolve([]),
    emit(userId, reset) {
      if (shuttingDown || !store.rooms) return;
      const emit = connectionManager.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
      emit(userId, "chat:unread-changed", { version: 1, reset });
    },
    onError: () => logger.warn("chat_unread_invalidation_failed"),
  });
  const bookmarks = process.env.CHAT_MESSAGE_BOOKMARKS_ENABLED==="true";
  const emitBookmark = (sessionId:string,reset:boolean)=>{
    if(shuttingDown)return;
    const emit=connectionManager.emitToSession as ConnectionManager<ServerToClientEvents>["emitToSession"];
    emit(sessionId,"chat:bookmarks-changed",{version:1,reset});
  };
  // Policy resets depend on original visibility alone. They cannot indicate
  // whether a bookmark exists and work outside the room subscription.
  const projectionPolicy = (emit:(sessionId:string,reset:boolean)=>void)=>createRoomUnreadInvalidator({
    connectedUsers:()=>connectionManager.getConnectedSessionIds(),
    async recipients(batch,sessions){
      const owners=new Map(sessions.map(id=>[id,connectionManager.getConnectedSessionUserId(id)]));
      const users=[...new Set([...owners.values()].filter((id):id is string=>!!id))];
      const viewers=new Set((await store.rooms?.unreadRecipients(batch,users,true)??[]).map(row=>row.userId));
      const targets=[];
      for(let i=0;i<sessions.length;i+=100){
        const verified=await store.validateSessions(sessions.slice(i,i+100));
        for(const [id,s] of verified)if(s.sessionExpiresAt>Date.now()&&viewers.has(s.userId)&&owners.get(id)===s.userId)
          targets.push({userId:id,reset:false});
      }
      return targets;
    },
    emit,
    onError:()=>logger.warn("chat_projection_policy_failed"),
  });
  const bookmarkPolicy=projectionPolicy(sessionId=>emitBookmark(sessionId,true));
  const emitContent=(sessionId:string,reset:boolean)=>{
    if(shuttingDown)return;
    const emit=connectionManager.emitToSession as ConnectionManager<ServerToClientEvents>["emitToSession"];
    emit(sessionId,"chat:content-changed",{version:1,reset});
    // Edits change previews, not bookmark authority. Reserve withdrawal
    // for policy changes so continuous edits cannot starve saved navigation.
    if(bookmarks)emitBookmark(sessionId,reset);
  };
  const edits=projectionPolicy(emitContent);
  const protectedContent=projectionPolicy(id=>emitContent(id,true));
  const groupNotifications = createRoomNotificationPublisher({
    connectedUsers: () => connectionManager.getConnectedUserIds(),
    sessionUser: sessionId => connectionManager.getConnectedSessionUserId(sessionId),
    recipients: (ids, users) => store.groupNotifications?.recipients(ids, users, connectionManager.getConnectedSessionIds()) ?? Promise.resolve([]),
    emit(_userId, payload, target) {
      if (shuttingDown || !store.groupNotifications) return [];
      const emit = connectionManager.emitToSessionAfterBaseline as ConnectionManager<ServerToClientEvents>["emitToSessionAfterBaseline"];
      return target.sessionIds.filter(sessionId => emit(sessionId, target.committedAt, "chat:notification", payload) > 0);
    },
    reset(userId, roomId) {
      if (shuttingDown || !store.groupNotifications) return;
      const emit = connectionManager.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
      emit(userId, "chat:notifications-reset", { version: 1, roomId });
    },
    onError: () => logger.warn("chat_notification_delivery_failed"),
  });
  const moderation = createRoomModerationPublisher({
    connectedUsers: () => connectionManager.getConnectedUserIds(), sessionIds: () => connectionManager.getConnectedSessionIds(),
    targets: (batch, users, sessions) => store.moderation?.targets(batch, users, sessions) ?? Promise.resolve({ messages: [], investigators: [] }),
    isHealthy: () => !shuttingDown && listener.isListening(),
    emit(target, delivery) {
      if (shuttingDown || !store.moderation) return;
      rooms.moderated(target, delivery);
      const emit = connectionManager.emitToSession as ConnectionManager<ServerToClientEvents>["emitToSession"];
      const known = new Set(groupNotifications.withdrawSessions(target.userId, target.roomId, target.messageId));
      for (const session of target.sessionIds) if (known.has(session)) emit(session, "chat:notification-withdrawn", { version: 1, roomId: target.roomId, messageId: target.messageId });
    },
    investigator(_userId, reset, sessionIds) {
      if (shuttingDown || !store.moderation) return;
      const emit = connectionManager.emitToSession as ConnectionManager<ServerToClientEvents>["emitToSession"];
      for (const sessionId of sessionIds) emit(sessionId, "chat:moderation-changed", { version: 1, reset });
    },
    recover() { rooms.contentRecovery(); groupUnread.recover(); groupNotifications.recover(); },
    onError: () => logger.warn("chat_moderation_invalidation_failed"),
  });
  const handlers=createDatabaseEventHandlers(connectionManager, store.messaging);
  const retireMentions=async(userId:string)=>{
    if(!store.rooms?.mentionRooms)return;
    const ids=rooms.subscribedRooms();
    for(let i=0;i<ids.length;i+=256){
      const batch=ids.slice(i,i+256);
      try{
        for(const row of await store.rooms.mentionRooms(userId,batch))rooms.invalidateMentions(row.roomId);
      }catch{
        for(const id of batch)rooms.invalidateMentions(id);
        logger.warn("chat_mention_invalidation_failed");
      }
    }
  };
  const dispatcher = createEventDispatcher({
    handlers: {
      ...handlers,
      "user.access_changed": async event=>{await Promise.all([handlers["user.access_changed"](event),retireMentions(event.userId)]);},
      "chat.bookmarks.changed": async ({userId})=>{
        const sessions=connectionManager.getUserSessionIds(userId);
        for(let i=0;i<sessions.length && !shuttingDown;i+=100){
          const verified=await store.validateSessions(sessions.slice(i,i+100));
          for(const [id,session] of verified){
            if(session.userId===userId && session.role!=="admin" && session.sessionExpiresAt>Date.now()
              && connectionManager.getConnectedSessionUserId(id)===userId)emitBookmark(id,false);
          }
        }
      },
      "chat.room.message_moderated": async () => { /* Captured before coalescing below. */ },
      "chat.moderation.case_changed": async () => { /* Protected audience batch below. */ },
      "chat.moderation.investigator_withdrawn": async () => { /* Exact own investigator cache batch below. */ },
      "chat.notifications.preference_changed": async () => { /* Fenced before bounded dispatcher admission. */ },
      "chat.room.reaction_eligibility_changed": async event=>{
        if(store.rooms?.pinViewers)await rooms.pinsChanged(event.roomId,event.messageId,store.rooms.pinViewers,"eligibility");
      },
      "chat.room.reactions_changed": async (event,routes)=>{
        if(store.rooms?.pinViewers)await rooms.pinsChanged(event.roomId,event.messageId,store.rooms.pinViewers,routes??[event.routeId]);
      },
      "chat.room.pins_changed": async event=>{
        if(store.rooms?.pinViewers)await rooms.pinsChanged(event.roomId,event.messageId,store.rooms.pinViewers);
      },
      "chat.room.message_created": async event => { rooms.changed(event.roomId); },
      "chat.room.access_changed": async () => { /* Fenced before bounded dispatch below. */ },
      "chat.room.membership_changed": async () => { /* Exact member fenced before dispatch. */ },
      "chat.room.posting_changed": async () => { /* Posting alone fenced before dispatch; reading and occupancy remain. */ },
      "chat.room.account_changed": async event=>retireMentions(event.userId),
      "chat.room.read_changed": async event => { groupUnread.ownRead(event.userId); },
      ...options.notificationHandlers?.(connectionManager),
    },
    concurrency: config.eventConcurrency,
    queueMax: config.eventQueueMax,
    reconcile: async () => {
      groupUnread.recover();
      groupNotifications.recover();
      moderation.recover(false);
      typing.invalidateAll();
      presence.invalidateAll();
      await rooms.reconcile();
      await monitor.reconcile();
      if (store.messaging && !shuttingDown) await invalidateConnectedUnreadCounts(connectionManager, () => shuttingDown);
    },
    logger,
  });
  const listener = (options.notificationListenerFactory ?? createNotificationListener)({
    databaseUrl: config.listenerDatabaseUrl,
    connectTimeoutMs: config.listenerConnectTimeoutMs,
    retryMaxMs: config.listenerRetryMaxMs,
    logger,
    onNotification: (notification) => {
      // Fence asynchronous typing checks before bounded event-queue admission.
      // A later successful lookup cannot revive pre-revocation activity.
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (parsed.ok) {
        const event = parsed.event;
        if (event.type === "chat.room.message_created") roomTiming("arrival");
        if(event.type==="chat.bookmarks.changed"){
          if(bookmarks)dispatcher.receive(notification.channel,notification.payload);
          return;
        }
        // Capture every target before dispatcher coalescing. Never enter the
        // created-message, notification, mention or unread delivery paths.
        if (event.type === "chat.room.attachment_withdrawn") {
          protectedContent.message(event.messageId);
          return;
        }
        if(event.type==="chat.room.message_edited"){edits.message(event.messageId);return;}
        if(event.type==="chat.room.reaction_eligibility_changed")protectedContent.message(event.messageId);
        if(bookmarks && event.type==="chat.room.message_moderated")
          bookmarkPolicy.message(event.messageId);
        if(event.type==="chat.room.reactions_changed"||event.type==="chat.room.reaction_eligibility_changed"){
          if(process.env.CHAT_MESSAGE_REACTIONS_ENABLED==="true")dispatcher.receive(notification.channel,notification.payload);
          return;
        }
        if(event.type==="chat.room.pins_changed")return dispatcher.receive(notification.channel,notification.payload);
        groupNotifications.receive(event);
        moderation.receive(event);
        // Read-cursor events retain their dispatcher ordering above. Access
        // fences run before queue admission, including an exact member subject.
        if (event.type !== "chat.room.read_changed") groupUnread.receive(event);
        if (event.type === "session.revoked") { typing.invalidateSession(event.sessionId); presence.invalidateSession(event.sessionId); rooms.invalidateSession(event.sessionId); }
        else if (event.type === "user.access_changed") { typing.invalidateUser(event.userId); presence.invalidateUser(event.userId); rooms.invalidateUser(event.userId); }
        else if (event.type === "chat.room.access_changed") rooms.invalidateRoom(event.roomId);
        else if (event.type === "chat.room.membership_changed") { rooms.invalidateMentions(event.roomId); rooms.invalidateMembership(event.roomId, event.userId); }
        else if (event.type === "chat.room.posting_changed") rooms.invalidatePosting(event.roomId, event.userId);
        else if (event.type === "chat.room.account_changed") rooms.invalidateUser(event.userId);
        else if (event.type === "conversation.capabilities_changed") { typing.invalidateConversation(event.conversationId); presence.invalidateConversation(event.conversationId); }
        else if (event.type === "presence.preference_changed") { presence.invalidateUser(event.userId); rooms.invalidateOccupancyUser(event.userId); }
      }
      dispatcher.receive(notification.channel, notification.payload);
    },
    onSubscribed: () => { typing.invalidateAll(); presence.invalidateAll(); dispatcher.reconcile(); },
    onUnavailable: () => { typing.invalidateAll(); presence.invalidateAll(); rooms.unavailable(); groupUnread.recover(); groupNotifications.recover(); moderation.recover(false); },
  });
  const observability = createRealtimeObservability(logger, {
    network: () => ({
      sockets: io.sockets.sockets.size, transports: io.engine.clientsCount, tcpConnections: connections.size,
      ...(config.roomMetricsEnabled ? rooms.getRoomCounts() : {}),
    }),
    delivery: connectionManager.getDeliveryDiagnostics,
    pool: () => store.getPoolDiagnostics?.(),
    sessions: monitor.getDiagnostics,
    listener: listener.getDiagnostics,
    dispatcher: dispatcher.getDiagnostics,
    typing: typing.getDiagnostics,
    presence: presence.getDiagnostics,
    push: () => push?.diagnostics,
    email: () => email?.diagnostics,
  }, options.observability);

  function close(): Promise<void> {
    if (shutdown) return shutdown;
    shuttingDown = true;
    // Assign the shared promise before invoking cleanup, including callbacks
    // that can throw synchronously or re-enter close().
    shutdown = Promise.resolve().then(async () => {
      const attempt = (stop: () => unknown): Promise<unknown> => {
        try { return Promise.resolve(stop()); }
        catch (error) { return Promise.reject(error); }
      };
      logger.info("shutdown_initiated");
      // Invoke every independent stop even if an earlier resource fails.
      // Stop schedules before ending the pool, while awaiting all operations
      // under the same network/background cleanup deadline.
      const stopped = Promise.allSettled([
        attempt(() => observability.stop()), attempt(() => listener.stop()),
        attempt(() => dispatcher.stop()), attempt(() => monitor.stop()),
        attempt(()=>edits.stop()), attempt(()=>protectedContent.stop()), attempt(() => bookmarkPolicy.stop()), attempt(() => groupUnread.stop()), attempt(() => groupNotifications.stop()), attempt(() => moderation.stop()),
        attempt(() => typing.stop()), attempt(() => presence.stop()),
        attempt(() => rooms.stop()), attempt(() => connectionManager.stop()),
        attempt(() => authenticator.stop()), attempt(() => cleanup.stop()),
        attempt(() => syncCleanup.stop()), attempt(() => push?.close()),
        attempt(() => email?.close()), attempt(() => store.close()),
      ]);
      // HTTP closeIdleConnections does not cover TCP preconnects or partial
      // headers. They have no admitted response to finish. Admitted requests
      // retain their existing graceful shutdown deadline, including a stalled
      // handler; upgraded transports retain the explicit close below.
      for (const connection of connections) if (!activeResponses.has(connection)) connection.destroy();
      // Namespace disconnect starts the application shutdown. An upgraded
      // transport can then wait up to 30 seconds for an uncooperative peer's
      // WebSocket close reply, even with no remaining Engine.IO clients.
      // These TCP connections belong to this service and cannot delay close.
      for (const connection of upgradedConnections) connection.destroy();
      await startup?.catch(() => undefined);
      await closeRealtimeResources(httpServer, io, connections, shutdownTimeoutMs, logger, async () => {
        const results = await stopped;
        if (results.some((result) => result.status === "rejected")) throw new Error("Realtime background cleanup failed.");
      }, () => {
        const failures: unknown[] = [];
        for (const force of [() => listener.forceStop(), () => push?.forceClose(), () => email?.forceClose(), () => store.forceClose?.()]) {
          try { force(); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, "Realtime forced cleanup failed.");
      });
      logger.info("shutdown_completed");
    });
    return shutdown;
  }

  return {
    httpServer,
    io,
    connections: connectionManager,
    typing,
    presence,
    rooms,
    notifications: { listener, dispatcher, unread: groupUnread, group: groupNotifications, moderation },
    push,
    email,
    observability,
    getPoolDiagnostics: () => store.getPoolDiagnostics?.(),
    get isShuttingDown() { return shuttingDown; },
    listen(): Promise<void> {
      if (shuttingDown) return Promise.reject(new Error("Cannot start a shutting-down realtime server."));
      if (startup) return startup;
      logger.info("service_starting", { port: config.port });
      startup = new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          httpServer.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          started = true;
          if (!shuttingDown) { cleanup.start(); syncCleanup.start(); listener.start(); push?.start(); email?.start(); observability.start(); }
          const address = httpServer.address();
          logger.info("service_listening", { host: "0.0.0.0", port: typeof address === "object" && address ? address.port : config.port });
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        try {
          httpServer.listen(config.port, "0.0.0.0");
        } catch (error) {
          httpServer.off("error", onError);
          httpServer.off("listening", onListening);
          reject(error);
        }
      });
      return startup.catch(async (error: unknown) => {
        await close().catch(() => undefined);
        throw error;
      });
    },
    close,
  };
}
