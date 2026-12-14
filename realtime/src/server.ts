import { createServer } from "node:http";
import type { Socket as NetworkSocket } from "node:net";
import type { RealtimeConfig } from "./config";
import { handleHealthRequest } from "./health";
import { createLogger, operationalErrorCode } from "./logger";
import type { Logger } from "./logger";
import { closeRealtimeResources } from "./shutdown";
import { createSocketServer } from "./socket";

export function createRealtimeServer(config: RealtimeConfig, logger: Logger = createLogger(config.logLevel), options: { shutdownTimeoutMs?: number } = {}) {
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1) {
    throw new Error("shutdownTimeoutMs must be a positive integer.");
  }
  let shuttingDown = false;
  let startup: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  const connections = new Set<NetworkSocket>();
  const httpServer = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 }, (request, response) => {
    handleHealthRequest(request, response, shuttingDown);
  });
  httpServer.on("connection", (connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
  });
  httpServer.on("error", (error) => logger.error("server_error", { code: operationalErrorCode(error) }));
  const io = createSocketServer(httpServer, config, logger, () => shuttingDown);

  return {
    httpServer,
    io,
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
      return startup;
    },
    close(): Promise<void> {
      if (shutdown) return shutdown;
      shuttingDown = true;
      logger.info("shutdown_initiated");
      shutdown = (async () => {
        // A signal can arrive while the initial listen() is still pending.
        await startup?.catch(() => undefined);
        await closeRealtimeResources(httpServer, io, connections, shutdownTimeoutMs, logger);
        logger.info("shutdown_completed");
      })();
      return shutdown;
    },
  };
}
