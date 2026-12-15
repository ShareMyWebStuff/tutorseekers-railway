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

export type { RealtimeSocketServer } from "./connections/types";

export function createSocketServer<Events extends EventContract<Events> = ServerToClientEvents>(httpServer: HttpServer, config: RealtimeConfig, logger: Logger, isShuttingDown: () => boolean, authenticator: ReturnType<typeof createSocketAuthenticator<Events>>, monitor: ReturnType<typeof createSessionMonitor>, store: AuthenticationStore, typingHealthy: () => boolean = () => true) {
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
        if (typeof acknowledge === "function") acknowledge({ success: true, timestamp: Date.now() });
      };
      const onDisconnect = () => logger.debug("client_disconnected");
      const onError = () => logger.warn("socket_error");
      const unregisterTyping = typing.register({ ...activeSocket.data, socketId: activeSocket.id, isCurrent: () => connections.isReady(activeSocket) });
      const onTypingStart = (payload: unknown) => typing.start(activeSocket.id, payload);
      const onTypingStop = (payload: unknown) => { if (isConversationTypingInput(payload)) typing.stopSocket(activeSocket.id, payload.conversationId); };
      activeSocket.on("system:ping", onPing);
      activeSocket.on("conversation:typing-start", onTypingStart);
      activeSocket.on("conversation:typing-stop", onTypingStop);
      activeSocket.on("disconnect", onDisconnect);
      activeSocket.on("error", onError);
      logger.debug("client_connected");
      return () => {
        unregisterTyping();
        activeSocket.off("conversation:typing-start", onTypingStart);
        activeSocket.off("conversation:typing-stop", onTypingStop);
        activeSocket.off("system:ping", onPing);
        activeSocket.off("disconnect", onDisconnect);
        activeSocket.off("error", onError);
      };
    });
  });

  return { io, connections, typing };
}
