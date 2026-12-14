import { Pool } from "pg";
import { seedLocalMessagingFixture, validateLocalMessagingSeedEnvironment } from "./lib/local-messaging-fixture";

async function main() {
  const configuration = validateLocalMessagingSeedEnvironment();
  const pool = new Pool({ connectionString: configuration.connectionString, max: 5, connectionTimeoutMillis: 3_000, statement_timeout: 10_000, query_timeout: 11_000 });
  try {
    const result = await seedLocalMessagingFixture({ pool, password: configuration.password });
    console.log("Local fictional messaging accounts are ready. Use the private MESSAGING_SEED_PASSWORD supplied in this shell; it has not been printed or stored by the fixture.");
    for (const member of Object.values(result.members)) console.log(`${member.name}: ${member.email}`);
  } finally { await pool.end(); }
}

void main().catch(() => {
  console.error("Local messaging seed refused or could not complete. Check the approved local database, migrations, ownership and private development password. No production credentials are printed.");
  process.exitCode = 1;
});
