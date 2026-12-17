import assert from "node:assert/strict";
import { test } from "node:test";
import { chatTestDatabaseURL } from "./chat-test-helpers.js";

const url = "postgresql://chat_test:isolated_fixture_only@127.0.0.1:55441/tutorseekers_chat_test";
test("chat fixtures require their explicit loopback database and never fall back to the application URL", () => {
  assert.equal(chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url }), url);
  assert.throws(() => chatTestDatabaseURL({ DATABASE_URL: url }));
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace("tutorseekers_chat_test", "tutorseekers") }));
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace("tutorseekers_chat_test", "tutorseekers_messaging_test") }));
});
test("chat fixtures reject production, Railway, remote hosts and implicit ports", () => {
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url, NODE_ENV: "production" }));
  for (const key of ["RAILWAY_PROJECT_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_SERVICE_ID", "RAILWAY_STATIC_URL"]) assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url, [key]: "configured" }));
  for (const host of ["db.example.test", "127.0.0.2", "production", "localhost.example.test"]) assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace("127.0.0.1", host) }));
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace(":55441", "") }));
});
test("chat fixtures reject driver overrides, fragments, incorrect schemes and database-name escapes", () => {
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: "never-print-this-private-fixture-input" }), error => error instanceof Error && !error.message.includes("never-print-this-private-fixture-input"));
  for (const suffix of ["?host=db.example.test", "?options=-csearch_path=public", "#fragment", "?dbname=tutorseekers"]) assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url + suffix }));
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace("postgresql:", "https:") }));
  assert.throws(() => chatTestDatabaseURL({ CHAT_TEST_DATABASE_URL: url.replace("tutorseekers_chat_test", "tutorseekers_chat_test%2Fother") }));
});
