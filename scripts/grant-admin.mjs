import pg from "pg";

const [id] = process.argv.slice(2);
if (!id || process.argv.length !== 3) throw new Error("Usage: npm run admin:grant -- USER_ID");
if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL before granting Admin.");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const result = await client.query('UPDATE "user" SET role = $1, "updatedAt" = now() WHERE id = $2', ["admin", id]);
  if (result.rowCount !== 1) throw new Error("No account matched that user ID.");
  console.log("Admin role granted.");
} finally {
  await client.end();
}
