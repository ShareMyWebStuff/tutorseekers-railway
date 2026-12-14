import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const template = await readFile(new URL("../.env.example", import.meta.url), "utf8");
const local = template
  .replaceAll("GENERATE_DB_PASSWORD", randomBytes(24).toString("hex"))
  .replace("GENERATE_AUTH_SECRET", randomBytes(32).toString("hex"));

try {
  await writeFile(new URL("../.env", import.meta.url), local, { flag: "wx", mode: 0o600 });
  console.log("Created .env with a local database password and auth secret.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Using the existing .env without changing its values. Realtime defaults work locally; see .env.example for optional overrides.");
}
