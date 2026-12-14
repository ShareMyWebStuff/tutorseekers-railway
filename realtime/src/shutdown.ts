import type { Server as HttpServer } from "node:http";
import type { Socket as NetworkSocket } from "node:net";
import process from "node:process";
import type { RealtimeSocketServer } from "./socket";
import type { Logger } from "./logger";
import { operationalErrorCode } from "./logger";

export function closeRealtimeResources(httpServer: HttpServer, io: RealtimeSocketServer, connections: ReadonlySet<NetworkSocket>, timeoutMs: number, logger: Logger): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error && operationalErrorCode(error) !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    };
    const timeout = setTimeout(() => {
      logger.error("shutdown_timeout");
      // closeAllConnections does not close upgraded WebSockets or incomplete
      // HTTP requests. Track raw TCP sockets to bound those lifetimes as well.
      for (const connection of connections) connection.destroy();
      httpServer.closeAllConnections();
      finish(new Error("Realtime shutdown exceeded its time limit."));
    }, timeoutMs);

    // Socket.IO closes clients, its engine and then its attached HTTP server.
    void io.close((error?: Error) => finish(error)).catch(finish);
    httpServer.closeIdleConnections();
  });
}

// Only the executable entry point registers signals; constructing test servers
// never changes the process's listeners. Disposing removes both handlers.
export function registerShutdownHandlers(close: () => Promise<void>, logger: Logger): () => void {
  const dispose = () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  };
  const handle = (signal: "SIGINT" | "SIGTERM") => {
    logger.info("shutdown_signal", { signal });
    void close().catch(() => {
      process.exitCode = 1;
    }).finally(dispose);
  };
  const onInterrupt = () => handle("SIGINT");
  const onTerminate = () => handle("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  return dispose;
}
