import { Pool } from "pg";
import type { Logger } from "../logger";
import type { EmailProcessorConfig } from "../../../shared/server/email-config";
import { createEmailOutboxStore } from "../../../shared/server/email-outbox";
import { createEmailProcessor } from "../../../shared/server/email-processor";
import { createLogEmailProvider, createResendEmailProvider } from "../../../shared/server/email-provider";

export function createEmailRuntime(config: Extract<EmailProcessorConfig, { enabled: true }>, logger: Logger) {
  const provider = config.provider === "resend" ? createResendEmailProvider({ apiKey: config.apiKey, logger }) : createLogEmailProvider({ logger });
  const pool = new Pool({ connectionString: config.databaseUrl, max: 2, connectionTimeoutMillis: 2000, statement_timeout: 3000, query_timeout: 4000, idleTimeoutMillis: 10_000 });
  pool.on("error", () => logger.warn("email_database_unavailable", { category: "database" }));
  const processor = createEmailProcessor({ store: createEmailOutboxStore(pool), provider, from: config.from, baseUrl: config.baseUrl, addressHashKey: config.addressHashKey, policy: config.policy, logger });
  let closing: Promise<void> | undefined;
  return Object.freeze({
    start: processor.start,
    get diagnostics() { return processor.diagnostics; },
    close() { return closing ??= (async () => {
      const results = await Promise.allSettled([processor.stop(), pool.end()]);
      if (results.some((result) => result.status === "rejected")) throw new Error("Email background cleanup failed.");
    })(); },
    forceClose() { void processor.stop(); for (const client of ((pool as unknown as { _clients?: { connection?: { stream?: { destroy(): void } } }[] })._clients ?? [])) client.connection?.stream?.destroy(); },
  });
}
export type EmailRuntime = ReturnType<typeof createEmailRuntime>;
