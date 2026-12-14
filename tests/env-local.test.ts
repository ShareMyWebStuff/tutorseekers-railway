import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";

async function fixture(t: TestContext) {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, "tutorseekers-env-"));
  t.after(async () => {
    const pathFromRoot = relative(temporaryRoot, resolve(directory));
    assert.ok(pathFromRoot.startsWith("tutorseekers-env-") && !pathFromRoot.includes(".."));
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(join(directory, "scripts"));
  await copyFile(new URL("../scripts/env-local.mjs", import.meta.url), join(directory, "scripts/env-local.mjs"));
  await copyFile(new URL("../.env.example", import.meta.url), join(directory, ".env.example"));
  return directory;
}

function setup(directory: string) {
  const result = spawnSync(process.execPath, [join(directory, "scripts/env-local.mjs")], {
    cwd: directory,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("local environment setup generates secrets and includes realtime defaults", async (t) => {
  const directory = await fixture(t);
  const result = setup(directory);
  const environment = await readFile(join(directory, ".env"), "utf8");
  assert.ok(/^BETTER_AUTH_SECRET=[a-f0-9]{64}$/m.test(environment), "auth secret is generated");
  assert.ok(/^POSTGRES_PASSWORD=[a-f0-9]{48}$/m.test(environment), "database password is generated");
  assert.ok(!/=GENERATE_/.test(environment), "placeholder values are replaced");
  assert.match(environment, /^REALTIME_PORT=3001$/m);
  assert.match(environment, /^REALTIME_ALLOWED_ORIGINS=http:\/\/localhost:3000$/m);
  assert.match(environment, /^NEXT_PUBLIC_REALTIME_URL=http:\/\/localhost:3001$/m);
  assert.doesNotMatch(environment, /^NODE_ENV=/m);
  assert.doesNotMatch(result.stdout, /[a-f0-9]{48}/);
});

test("repeated local setup preserves every existing environment value", async (t) => {
  const directory = await fixture(t);
  const existing = "# custom settings\r\nREALTIME_PORT=4301\r\nREALTIME_ALLOWED_ORIGINS=https://dev.example.test\r\nCUSTOM_VALUE=keep-this\r\n";
  await writeFile(join(directory, ".env"), existing);
  setup(directory);
  setup(directory);
  assert.equal(await readFile(join(directory, ".env"), "utf8"), existing);
});
