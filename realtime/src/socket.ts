import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import type { ServerToClientEvents, PingAcknowledgement } from "../../shared/realtime";
import type { RealtimeConfig } from "./config";
import type { Logger } from "./logger";
import type { createSocketAuthenticator } from "./auth/authenticate-socket";
import type { createSessionMonitor } from "./auth/session-monitor";
import { socketAuthenticationError } from "./auth/errors";
import { createConnectionManager, type ConnectionManager } from "./connections/connection-manager";
import type { AuthenticationStore } from "./auth/store";
import type { EventContract, RealtimeSocketServer } from "./connections/types";
import { createTypingManager } from "./messaging/typing-manager";
import { isConversationTypingInput, type ConversationTypingChanged } from "../../shared/realtime";
import { createPresenceManager, type PresenceClock } from "./presence/presence-manager";
import { createRoomSubscriptionManager, roomSocketName } from "./messaging/room-manager";

export type { RealtimeSocketServer } from "./connections/types";

export function createSocketServer<Events extends EventContract<Events> = ServerToClientEvents>(httpServer: HttpServer, config: RealtimeConfig, logger: Logger, isShuttingDown: () => boolean, authenticator: ReturnType<typeof createSocketAuthenticator<Events>>, monitor: ReturnType<typeof createSessionMonitor>, store: AuthenticationStore, typingHealthy: () => boolean = () => true, presenceClock?: PresenceClock) {
  const origins = new Set(config.allowedOrigins);
  const isAllowed = (origin: string | undefined) => origin !== undefined && origins.has(origin);
  const io: RealtimeSocketServer<Events> = new Server(httpServer, {
    path: "/socket.io/",
    serveClient: false,
    transports: ["polling", "websocket"],
    maxHttpBufferSize: 16 * 1024,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    connectTimeout: 10_000,
    upgradeTimeout: 10_000,
    perMessageDeflate: false,
    httpCompression: false,
    cors: {
      origin: [...config.allowedOrigins],
      methods: ["GET", "POST"],
      credentials: true,
      allowedHeaders: ["Content-Type"],
    },
    allowRequest: (request, callback) => {
      const permitted = !isShuttingDown() && isAllowed(request.headers.origin);
      callback(permitted ? null : "Connection not permitted", permitted);
    },
  });
  const connections = createConnectionManager<Events>(io, monitor, { timeoutMs: config.authTimeoutMs, isShuttingDown, logger, onDisconnect: () => authenticator.noteDisconnect(), validateSessions: (ids) => store.validateSessions(ids) });
  const typing = createTypingManager({
    lookup: (conversationId, userId, sessionId) => store.messaging?.typingState?.(conversationId, userId, sessionId) ?? Promise.resolve(null),
    isHealthy: () => !isShuttingDown() && typingHealthy(),
    emit(userId: string, payload: ConversationTypingChanged) {
      // The production shared contract is fixed; test event maps may extend it.
      const emit = connections.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
      emit(userId, "conversation:typing-changed", payload);
    },
  });
  const presence = createPresenceManager({
    clock: presenceClock,
    lookup: (conversationIds, userId, sessionId) => store.messaging?.presenceState?.(conversationIds, userId, sessionId) ?? Promise.resolve(null),
    isHealthy: () => !isShuttingDown() && typingHealthy(),
    hasConnections: connections.hasUserConnections,
    emit(socketId, event, payload) {
      // Presence subscriptions are connection-owned. Protected user rooms still
      // own authentication; no new room or client-selected identity is created.
      // The fixed presence map is the same production contract; generic test
      // server maps may extend it, which TypeScript cannot infer here.
      const emit = connections.emitToSocket as unknown as Parameters<typeof createPresenceManager>[0]["emit"];
      emit(socketId, event, payload);
    },
  });
  const rooms = createRoomSubscriptionManager({
    reactionsEnabled:process.env.CHAT_MESSAGE_REACTIONS_ENABLED==="true",
    lookup: (roomId, userId, sessionId) => store.rooms?.lookup(roomId, userId, sessionId) ?? Promise.resolve(null),
    lookupMany: store.rooms?.lookupMany,
    occupancyLookup: (roomId, candidates) => store.rooms?.lookupOccupancy(roomId, candidates) ?? Promise.resolve(null),
    isHealthy: () => !isShuttingDown() && typingHealthy(),
    async join(socketId, roomId) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket || !connections.isReady(socket)) throw new Error("Room connection unavailable.");
      await socket.join(roomSocketName(roomId));
    },
    async leave(socketId, roomId) { await io.sockets.sockets.get(socketId)?.leave(roomSocketName(roomId)); },
    emit(socketId, event, payload) {
      const emit = connections.emitToSocket as unknown as Parameters<typeof createRoomSubscriptionManager>[0]["emit"];
      emit(socketId, event, payload);
    },
  });

  io.engine.on("connection", (connection) => {
    // Engine.IO otherwise buffers a non-writable polling transport's close for
    // 30 seconds, including after fatal payload errors or namespace timeouts.
    // Writable polls still receive their close packet; retire other closed
    // polls immediately so they cannot retain a timer past service shutdown.
    if (connection.transport.name === "polling") connection.transport.discard();
  });

  // CORS does not protect WebSockets. Engine middleware also checks subsequent
  // polling requests and upgrades with an existing sid, unlike allowRequest.
  io.engine.use((request: IncomingMessage, _response: ServerResponse, next: (error?: Error) => void) => {
    if (isShuttingDown() || !isAllowed(request.headers.origin)) {
      next(new Error("Connection not permitted"));
      return;
    }
    next();
  });
  io.engine.on("connection_error", () => {
    logger.debug("connection_rejected");
  });
  io.use((_socket, next) => {
    next(isShuttingDown() ? new Error("Service shutting down") : undefined);
  });
  io.use(authenticator.middleware);
  io.use((socket, next) => {
    void connections.register(socket).then(() => next(), () => next(socketAuthenticationError("AUTH_UNAVAILABLE")));
  });

  io.on("connection", (socket) => {
    connections.activate(socket, (activeSocket) => {
      const onPing = (acknowledge: (response: PingAcknowledgement) => void) => {
        if (!connections.isReady(activeSocket)) { connections.disconnectSocket(activeSocket.id, "session_expired"); return; }
        // TypeScript contracts do not validate untrusted runtime packets.
        if (typeof acknowledge === "function" && connections.canWriteToSocket(activeSocket.id, 128)) acknowledge({ success: true, timestamp: Date.now() });
      };
      let presenceExplicitDisconnect = false;
      let roomUnexpectedDisconnect = false;
      const onDisconnect = (reason: string) => {
        presenceExplicitDisconnect = reason === "server namespace disconnect";
        roomUnexpectedDisconnect = ["transport close", "transport error", "ping timeout"].includes(reason);
        logger.debug("client_disconnected");
      };
      const onError = () => logger.warn("socket_error");
      const unregisterTyping = typing.register({ ...activeSocket.data, socketId: activeSocket.id, isCurrent: () => connections.isReady(activeSocket) });
      const roomIdentity = { ...activeSocket.data, socketId: activeSocket.id, isCurrent: () => connections.isReady(activeSocket) };
      const unregisterRoom = rooms.register(roomIdentity);
      let presenceDisposed = false;
      let unregisterPresence: (grace?: boolean) => void = () => undefined;
      // activate installs handlers before marking the existing registration
      // ready. Start metadata work only after that authenticated transition;
      // teardown during the handoff must not create an orphan contribution.
      queueMicrotask(() => {
        if (!presenceDisposed && connections.isReady(activeSocket)) unregisterPresence = presence.register({ ...activeSocket.data, socketId: activeSocket.id, isCurrent: () => connections.isReady(activeSocket) });
      });
      const onTypingStart = (payload: unknown) => typing.start(activeSocket.id, payload);
      const onTypingStop = (payload: unknown) => { if (isConversationTypingInput(payload)) typing.stopSocket(activeSocket.id, payload.conversationId); };
      const onPresenceSubscribe = (payload: unknown) => { presence.subscribe(activeSocket.id, payload); };
      const onPresenceActivity = (payload: unknown) => { presence.activity(activeSocket.id, payload); };
      const onPresenceVisibility = (payload: unknown) => { presence.visibility(activeSocket.id, payload); };
      const onRoomSubscribe = (payload: unknown, acknowledge: unknown) => rooms.subscribe(activeSocket.id, payload, acknowledge, roomIdentity);
      const onRoomUnsubscribe = (payload: unknown) => rooms.unsubscribe(activeSocket.id, payload);
      const onRoomTypingStart = (payload: unknown, acknowledge?: unknown) => rooms.typingStart(activeSocket.id, payload,
        typeof acknowledge === "function" ? (response: unknown) => {
          if (connections.canWriteToSocket(activeSocket.id, Buffer.byteLength(JSON.stringify(response), "utf8"))) acknowledge(response);
        } : undefined);
      const onRoomTypingStop = (payload: unknown) => rooms.typingStop(activeSocket.id, payload);
      const onRoomVisibility = (payload: unknown, acknowledge: unknown) => rooms.visibility(activeSocket.id, payload,
        typeof acknowledge === "function" ? (response: unknown) => {
          if (connections.canWriteToSocket(activeSocket.id, Buffer.byteLength(JSON.stringify(response), "utf8"))) acknowledge(response);
        } : acknowledge);
      const onRoomParticipants = (payload: unknown, acknowledge: unknown) => rooms.participants(activeSocket.id, payload,
        typeof acknowledge === "function" ? (response: unknown) => {
          const bytes = Buffer.byteLength(JSON.stringify(response), "utf8");
          if (connections.canWriteToSocket(activeSocket.id, bytes)) acknowledge(response);
        } : acknowledge);
      activeSocket.on("system:ping", onPing);
      activeSocket.on("conversation:typing-start", onTypingStart);
      activeSocket.on("conversation:typing-stop", onTypingStop);
      activeSocket.on("presence:subscribe", onPresenceSubscribe);
      activeSocket.on("presence:activity", onPresenceActivity);
      activeSocket.on("presence:visibility", onPresenceVisibility);
      activeSocket.on("chat:room:subscribe", onRoomSubscribe);
      activeSocket.on("chat:room:unsubscribe", onRoomUnsubscribe);
      activeSocket.on("chat:room:typing-start", onRoomTypingStart);
      activeSocket.on("chat:room:typing-stop", onRoomTypingStop);
      activeSocket.on("chat:room:occupancy-visibility", onRoomVisibility);
      activeSocket.on("chat:room:participants", onRoomParticipants);
      activeSocket.on("disconnect", onDisconnect);
      activeSocket.on("error", onError);
      logger.debug("client_connected");
      return () => {
        unregisterTyping();
        unregisterRoom(!activeSocket.connected && roomUnexpectedDisconnect);
        // Lifecycle.remove runs before an explicit server disconnect, and after
        // connected=false for a transport loss. Confirmed revocations also
        // synchronously mark the manager contribution as ineligible for grace.
        presenceDisposed = true; unregisterPresence(!activeSocket.connected && !presenceExplicitDisconnect);
        activeSocket.off("conversation:typing-start", onTypingStart);
        activeSocket.off("conversation:typing-stop", onTypingStop);
        activeSocket.off("presence:subscribe", onPresenceSubscribe);
        activeSocket.off("presence:activity", onPresenceActivity);
        activeSocket.off("presence:visibility", onPresenceVisibility);
        activeSocket.off("chat:room:subscribe", onRoomSubscribe);
        activeSocket.off("chat:room:unsubscribe", onRoomUnsubscribe);
        activeSocket.off("chat:room:typing-start", onRoomTypingStart);
        activeSocket.off("chat:room:typing-stop", onRoomTypingStop);
        activeSocket.off("chat:room:occupancy-visibility", onRoomVisibility);
        activeSocket.off("chat:room:participants", onRoomParticipants);
        activeSocket.off("system:ping", onPing);
        activeSocket.off("disconnect", onDisconnect);
        activeSocket.off("error", onError);
      };
    });
  });

  return { io, connections, typing, presence, rooms };
}
