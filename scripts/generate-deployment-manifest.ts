import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chatFixture } from "../tests/chat-test-helpers";
import { deploymentCatalog } from "../shared/server/deployment-catalog";
import { migrationSources, root } from "../shared/server/deployment-preflight";

// Explicit developer operation: only the existing guarded disposable test fixture
// may generate reference metadata. The preflight itself never creates a schema.
async function main() {
  const fixture = await chatFixture(undefined);
  try {
    const client = await fixture.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const catalog = await deploymentCatalog(client, fixture.schema);
      await client.query("ROLLBACK");
      const { digest } = await migrationSources();
      await writeFile(resolve(root, "scripts/deployment-manifest.json"), JSON.stringify({ migrationDigest: digest, catalog }, null, 2) + "\n");
      console.log("Deployment reference generated from all repository migrations in the guarded isolated fixture.");
    } finally { client.release(); }
  } finally { await fixture.close(); }
}
main().catch(() => { console.error("Reference generation failed; only an isolated CHAT_TEST_DATABASE_URL is accepted."); process.exitCode = 1; });
