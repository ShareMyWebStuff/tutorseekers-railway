import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { validateLocalMessagingSeedEnvironment } from "../scripts/lib/local-messaging-fixture.js";

const base = { MESSAGING_SEED_DATABASE_URL: "postgresql://local:temporary@127.0.0.1:55440/tutorseekers_messaging_development", MESSAGING_SEED_PASSWORD: randomBytes(24).toString("hex") };
test("local seed requires an explicit approved database and supplied development password", () => {
  assert.equal(validateLocalMessagingSeedEnvironment(base).connectionString, base.MESSAGING_SEED_DATABASE_URL);
  assert.throws(() => validateLocalMessagingSeedEnvironment({ DATABASE_URL: base.MESSAGING_SEED_DATABASE_URL }));
  assert.throws(() => validateLocalMessagingSeedEnvironment({ ...base, MESSAGING_SEED_PASSWORD: "short" }));
});
for (const [name, changes] of [
  ["production", { NODE_ENV: "production" }], ["Railway", { RAILWAY_SERVICE_ID: "fixture" }],
  ["remote host", { MESSAGING_SEED_DATABASE_URL: "postgresql://local:private@remote.example/tutorseekers_messaging_development" }],
  ["loopback lookalike", { MESSAGING_SEED_DATABASE_URL: "postgresql://127.0.0.1.remote.example/tutorseekers_messaging_development" }],
  ["query host override", { MESSAGING_SEED_DATABASE_URL: `${base.MESSAGING_SEED_DATABASE_URL}?host=remote.example` }],
  ["query database override", { MESSAGING_SEED_DATABASE_URL: `${base.MESSAGING_SEED_DATABASE_URL}?database=production` }],
  ["ordinary application database", { MESSAGING_SEED_DATABASE_URL: "postgresql://local:private@localhost/tutorseekers" }],
  ["fragment", { MESSAGING_SEED_DATABASE_URL: `${base.MESSAGING_SEED_DATABASE_URL}#private` }],
] as const) test(`local seed rejects ${name} without echoing configuration`, () => {
  assert.throws(() => validateLocalMessagingSeedEnvironment({ ...base, ...changes }), (error: unknown) => error instanceof Error && !error.message.includes("remote.example") && !error.message.includes(base.MESSAGING_SEED_PASSWORD));
});
