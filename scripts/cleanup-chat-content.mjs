import pg from "pg";

// Explicit bounded maintenance, also usable after disabling enforcement.
// Never prints configuration, rows, identities or fingerprints.
let pool;
try {
  if (!process.env.DATABASE_URL) throw new Error("Missing database configuration");
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  const result = await pool.query(`DELETE FROM chat_room_content_acceptance WHERE "messageId" IN
    (SELECT "messageId" FROM chat_room_content_acceptance WHERE "expiresAt"<=clock_timestamp()
     ORDER BY "expiresAt","messageId" LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
  console.log(JSON.stringify({ event: "chat_content_retention", deleted: result.rowCount }));
} catch {
  console.error("Chat content metadata cleanup could not complete."); process.exitCode = 1;
} finally { await pool?.end(); }
