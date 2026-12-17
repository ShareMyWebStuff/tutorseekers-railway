import { Pool } from "pg";
import { seedLocalChatRoomFixture, validateLocalChatSeedEnvironment } from "./lib/local-chat-room-fixture";

async function main() {
  const configuration = validateLocalChatSeedEnvironment();
  const pool = new Pool({ connectionString: configuration.connectionString, max: 5, connectionTimeoutMillis: 3_000, statement_timeout: 10_000, query_timeout: 11_000 });
  try {
    const result = await seedLocalChatRoomFixture({ pool, password: configuration.password });
    console.log(`Prepared ${result.totalRooms} fictional database-only chat rooms, including ${result.platformRooms} platform rooms. No chat UI or live group messaging is exposed.`);
    console.log("Use the private CHAT_SEED_PASSWORD supplied in this shell; it has not been printed or stored by the fixture.");
    for (const member of Object.values(result.members)) console.log(`${member.name}: ${member.email}`);
  } finally { await pool.end(); }
}
void main().catch(() => { console.error("Chat seed refused or could not complete. Check the dedicated local development database, migration 017, ownership and private password. No real accounts are adopted or automatically verified."); process.exitCode = 1; });
