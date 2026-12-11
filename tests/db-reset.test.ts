import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../scripts/migrate.mjs", import.meta.url));
const localURL = "postgresql://test:test@127.0.0.1:5432/reset_test";

const rejectedTargets: { name: string; url: string; env?: Partial<NodeJS.ProcessEnv> }[] = [
  { name: "remote hostname", url: "postgresql://test:test@db.railway.internal:5432/reset_test" },
  { name: "remote IP address", url: "postgresql://test:test@192.0.2.1:5432/reset_test" },
  { name: "localhost lookalike", url: "postgresql://test:test@localhost.example.com:5432/reset_test" },
  { name: "query parameter overriding localhost", url: `${localURL}?host=db.railway.internal` },
  { name: "production environment", url: localURL, env: { NODE_ENV: "production" } },
  { name: "Railway environment", url: localURL, env: { RAILWAY_ENVIRONMENT_ID: "test-environment" } },
  { name: "Railway project", url: localURL, env: { RAILWAY_PROJECT_ID: "test-project" } },
  { name: "Railway service", url: localURL, env: { RAILWAY_SERVICE_ID: "test-service" } },
];

for (const target of rejectedTargets) {
  test(`db:reset refuses ${target.name} before connecting`, () => {
    const result = spawnSync(process.execPath, [script, "--reset"], {
      env: {
        ...process.env,
        NODE_ENV: "development",
        RAILWAY_ENVIRONMENT_ID: "",
        RAILWAY_PROJECT_ID: "",
        RAILWAY_SERVICE_ID: "",
        DATABASE_URL: target.url,
        ...target.env,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /db:reset (?:only supports local PostgreSQL connections|is only available locally)/);
    assert.doesNotMatch(result.stderr, /ECONNREFUSED|ENOTFOUND|ETIMEDOUT/);
  });
}
