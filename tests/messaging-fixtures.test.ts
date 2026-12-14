import assert from "node:assert/strict";
import { test } from "node:test";
import { messagingTestDatabaseURL } from "./messaging-test-helpers.js";

const configured = "postgresql://fixture:temporary@127.0.0.1:5432/tutorseekers_messaging_test";

test("messaging fixtures require the dedicated database variable and never use application DATABASE_URL", () => {
  assert.throws(() => messagingTestDatabaseURL({ DATABASE_URL: configured }), /MESSAGING_TEST_DATABASE_URL/);
  assert.equal(messagingTestDatabaseURL({ MESSAGING_TEST_DATABASE_URL: configured }), configured);
});

for (const [name, environment] of [
  ["remote host", { MESSAGING_TEST_DATABASE_URL: "postgresql://fixture:temporary@database.example/tutorseekers_messaging_test" }],
  ["loopback lookalike", { MESSAGING_TEST_DATABASE_URL: "postgresql://fixture:temporary@localhost.untrusted.example/tutorseekers_messaging_test" }],
  ["ordinary application database", { MESSAGING_TEST_DATABASE_URL: "postgresql://fixture:temporary@localhost/tutorseekers" }],
  ["query override", { MESSAGING_TEST_DATABASE_URL: `${configured}?host=database.example` }],
  ["URL fragment", { MESSAGING_TEST_DATABASE_URL: `${configured}#unexpected` }],
  ["production", { MESSAGING_TEST_DATABASE_URL: configured, NODE_ENV: "production" }],
  ["Railway environment", { MESSAGING_TEST_DATABASE_URL: configured, RAILWAY_ENVIRONMENT_ID: "fixture" }],
  ["Railway project", { MESSAGING_TEST_DATABASE_URL: configured, RAILWAY_PROJECT_ID: "fixture" }],
  ["Railway service", { MESSAGING_TEST_DATABASE_URL: configured, RAILWAY_SERVICE_ID: "fixture" }],
] as const) {
  test(`messaging fixtures reject ${name} before connecting`, () => {
    assert.throws(() => messagingTestDatabaseURL(environment));
  });
}

test("malformed fixture URLs never echo their input", () => {
  assert.throws(() => messagingTestDatabaseURL({ MESSAGING_TEST_DATABASE_URL: "private-password invalid URL" }), (error: unknown) => error instanceof Error && !error.message.includes("private-password"));
});
