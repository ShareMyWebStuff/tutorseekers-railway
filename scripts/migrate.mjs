import { readFile, readdir } from "node:fs/promises";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL before running migrations.");
const reset = process.argv.includes("--reset");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
const directory = new URL("../db/migrations/", import.meta.url);

if (reset) {
  if (process.env.NODE_ENV === "production" || process.env.RAILWAY_ENVIRONMENT_ID ||
      process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID) {
    throw new Error("db:reset is only available locally, outside production and Railway environments.");
  }
  // Check the driver's resolved host: URL query parameters can override the hostname.
  if (!["localhost", "127.0.0.1", "::1"].includes(client.host)) {
    throw new Error("db:reset only supports local PostgreSQL connections (localhost, 127.0.0.1 or ::1).");
  }
}

await client.connect();
try {
  await client.query("BEGIN");
  // Serialize concurrent local or Railway deploys until this transaction finishes.
  await client.query("SELECT pg_advisory_xact_lock(816205422)");
  const postgis = await client.query("SELECT name FROM pg_available_extensions WHERE name = 'postgis'");
  if (postgis.rowCount === 0) {
    throw new Error("PostGIS is not installed on this PostgreSQL server. For local development, run npm run db:up and point DATABASE_URL to this project's PostGIS database. Keep its port in sync with POSTGRES_PORT in .env.");
  }
  if (reset) {
    // Reset and migration replay commit together; a failure restores the old schema.
    await client.query("DROP SCHEMA IF EXISTS public CASCADE");
    await client.query("CREATE SCHEMA public");
    await client.query("SET LOCAL search_path TO public");
  }
  await client.query("CREATE TABLE IF NOT EXISTS app_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const { rows } = await client.query("SELECT name FROM app_migration");
  const applied = new Set(rows.map(({ name }) => name));
  for (const name of (await readdir(directory)).filter(name => name.endsWith(".sql")).sort()) {
    if (applied.has(name)) continue;
    await client.query(await readFile(new URL(name, directory), "utf8"));
    await client.query("INSERT INTO app_migration (name) VALUES ($1)", [name]);
    console.log(`Applied ${name}`);
  }
  await client.query("COMMIT");
  if (reset) console.log("Local database reset and migrations complete.");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
