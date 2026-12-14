import type { IncomingMessage, ServerResponse, Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData } from "../../shared/realtime";
import type { RealtimeConfig } from "./config";
import type { Logger } from "./logger";
import type { createSocketAuthenticator } from "./auth/authenticate-socket";
import type { createSessionMonitor } from "./auth/session-monitor";

export type RealtimeSocketServer = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

export function createSocketServer(httpServer: HttpServer, config: RealtimeConfig, logger: Logger, isShuttingDown: () => boolean, authenticator: ReturnType<typeof createSocketAuthenticator>, monitor: ReturnType<typeof createSessionMonitor>): RealtimeSocketServer {
  const origins = new Set(config.allowedOrigins);
  const isAllowed = (origin: string | undefined) => origin !== undefined && origins.has(origin);
  const io: RealtimeSocketServer = new Server(httpServer, {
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

  io.on("connection", (socket) => {
    monitor.add(socket);
    logger.debug("client_connected");
    socket.on("system:ping", (acknowledge) => {
      if (socket.data.sessionExpiresAt <= Date.now()) {
        socket.disconnect(true);
        return;
      }
      // TypeScript contracts do not validate untrusted runtime packets.
      if (!isShuttingDown() && typeof acknowledge === "function") {
        acknowledge({ success: true, timestamp: Date.now() });
      }
    });
    socket.on("disconnect", () => logger.debug("client_disconnected"));
    socket.on("error", () => logger.warn("socket_error"));
  });

  return io;
}
