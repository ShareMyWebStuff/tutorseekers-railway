import { Pool } from "pg";
import type { Logger } from "../logger";
import type { PushProcessorConfig } from "../../../shared/server/push-config";
import { createPushCredentialCodec } from "../../../shared/server/push-subscription-security";
import { createPushOutboxStore } from "../../../shared/server/push-outbox";
import { createPushProcessor } from "../../../shared/server/push-processor";
import { createWebPushTransport } from "../../../shared/server/push-transport";

export function createPushRuntime(config: Extract<PushProcessorConfig, { enabled: true }>, logger: Logger) {
  // Independent pool and periodic sweep: push-provider latency and database
  // trouble cannot consume Socket.IO's authentication/permission query pool.
  const pool = new Pool({ connectionString: config.databaseUrl, max: 2, connectionTimeoutMillis: 2000, statement_timeout: 3000, query_timeout: 4000, idleTimeoutMillis: 10_000 });
  pool.on("error", () => logger.warn("push_database_unavailable", { category: "database" }));
  const processor = createPushProcessor({ store: createPushOutboxStore(pool), codec: createPushCredentialCodec(config.encryptionKey), transport: createWebPushTransport(config.signing), policy: config.policy, logger });
  let closing: Promise<void> | undefined;
  return Object.freeze({
    start: processor.start,
    get diagnostics() { return processor.diagnostics; },
    close() { return closing ??= (async () => {
      const stopped = processor.stop();
      const results = await Promise.allSettled([stopped, pool.end()]);
      if (results.some((result) => result.status === "rejected")) throw new Error("Push background cleanup failed.");
    })(); },
    forceClose() { void processor.stop(); for (const client of ((pool as unknown as { _clients?: { connection?: { stream?: { destroy(): void } } }[] })._clients ?? [])) client.connection?.stream?.destroy(); },
  });
}
