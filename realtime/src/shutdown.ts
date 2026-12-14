import type { Server as HttpServer } from "node:http";
import type { Socket as NetworkSocket } from "node:net";
import process from "node:process";
import type { RealtimeSocketServer } from "./socket";
import type { Logger } from "./logger";
import { operationalErrorCode } from "./logger";
import type { EventContract } from "./connections/types";

export function closeRealtimeResources<Events extends EventContract<Events>>(httpServer: HttpServer, io: RealtimeSocketServer<Events>, connections: ReadonlySet<NetworkSocket>, timeoutMs: number, logger: Logger, cleanup: () => Promise<void> = async () => undefined, forceCleanup: () => void = () => undefined): Promise<void> {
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
      try { forceCleanup(); } catch { logger.error("forced_cleanup_failed"); }
      finish(new Error("Realtime shutdown exceeded its time limit."));
    }, timeoutMs);

    // The single deadline also covers pending authentication, background work
    // and the database pool, rather than granting each resource its own budget.
    const networkClosed = new Promise<void>((complete, fail) => {
      void io.close((error?: Error) => {
        if (error && operationalErrorCode(error) !== "ERR_SERVER_NOT_RUNNING") fail(error);
        else complete();
      }).catch(fail);
    });
    void Promise.allSettled([networkClosed, cleanup()]).then((results) => {
      const failed = results.find((result) => result.status === "rejected");
      finish(failed?.status === "rejected" ? new Error("Realtime resource cleanup failed.") : undefined);
    });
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
