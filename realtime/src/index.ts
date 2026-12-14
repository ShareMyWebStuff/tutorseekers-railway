import process from "node:process";
import { ConfigurationError, loadRealtimeConfig } from "./config";
import type { RealtimeConfig } from "./config";
import { createLogger, operationalErrorCode } from "./logger";
import { createRealtimeServer } from "./server";
import { registerShutdownHandlers } from "./shutdown";

async function main(): Promise<void> {
  let config: RealtimeConfig;
  try {
    config = loadRealtimeConfig();
  } catch (error) {
    createLogger("info").error("configuration_validation_failed", {
      reason: error instanceof ConfigurationError ? error.message : "Invalid realtime configuration.",
    });
    process.exitCode = 1;
    return;
  }

  const logger = createLogger(config.logLevel);
  const service = createRealtimeServer(config, logger);
  const disposeSignals = registerShutdownHandlers(() => service.close(), logger);
  try {
    await service.listen();
  } catch (error) {
    logger.error("startup_failed", { code: operationalErrorCode(error) });
    disposeSignals();
    await service.close().catch(() => logger.error("shutdown_failed"));
    process.exitCode = 1;
  }
}

void main();
