import { Client } from "pg";
import { readChatLocaleCompatibility } from "../src/lib/chat-rooms/locale-compatibility";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("A database connection is required.");
  const client = new Client({ connectionString: process.env.DATABASE_URL, application_name: "chat_locale_readonly_check",
    connectionTimeoutMillis: 5_000, statement_timeout: 5_000, query_timeout: 6_000 });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const report = await readChatLocaleCompatibility(client);
    console.log(JSON.stringify(report, null, 2));
    if (!report.supported) {
      console.error("Unsupported database for Unicode chat search. Review the reported locale/probes and the chat-room deployment prerequisites; this command does not change the database.");
      process.exitCode = 1;
    }
  } finally {
    try { await client.query("ROLLBACK"); } finally { await client.end(); }
  }
}

void main().catch(() => {
  console.error("Chat locale verification could not complete. Set DATABASE_URL to the intended PostgreSQL database and check read access/connectivity. No database changes were requested; connection details are not printed.");
  process.exitCode = 1;
});
