import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser/browser-test-cleanup";

test("a rejected cached service close cannot prevent independent fixture cleanup", async () => {
  const visited: string[] = [];
  const close = Promise.reject(new Error("Realtime shutdown exceeded its time limit."));
  await assert.rejects(cleanupBrowserFixture([
    { name: "realtime", run: () => { visited.push("realtime"); return close; } },
    { name: "web-process", run: () => { visited.push("web-process"); } },
    { name: "database-fixture", run: () => cleanupBrowserFixture([
      { name: "database-pool", run: () => { visited.push("database-pool"); throw new Error("A second cleanup failed."); } },
      { name: "fixture-schema", run: () => { visited.push("fixture-schema"); } },
      { name: "admin-pool", run: () => { visited.push("admin-pool"); } },
    ]) },
  ]), (error: unknown) => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors.map((failure: Error) => failure.message), ["realtime: shutdown-deadline", "database-fixture: database-pool: Error"]);
    return true;
  });
  assert.deepEqual(visited, ["realtime", "web-process", "database-pool", "fixture-schema", "admin-pool"]);
});

test("cleanup diagnostics exclude raw errors containing credentials and private data", async () => {
  const sensitive = "postgresql://fixture:fictional-secret@localhost/db?ticket=fictional-ticket";
  await assert.rejects(cleanupBrowserFixture([{ name: "database", run: () => { throw new Error(sensitive); } }]), (error: unknown) => {
    assert(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0].message, "database: Error");
    assert.equal("cause" in error.errors[0], false);
    assert.equal(error.message.includes(sensitive), false);
    return true;
  });
});

test("scenario cleanup preserves the exact original assertion and restores all state", async () => {
  const original = new assert.AssertionError({ message: "Controlled offline failure." });
  let restored = false;
  await assert.rejects(withBrowserCleanup(async () => { throw original; }, [{ name: "network-online", run: () => { restored = true; } }]), (error: unknown) => error === original);
  assert.equal(restored, true);
  assert.equal(await withBrowserCleanup(async () => 42, []), 42);
});

test("simultaneous scenario and cleanup failures retain both without hiding later cleanup", async () => {
  const original = new assert.AssertionError({ message: "Controlled service downtime assertion." });
  let databaseClosed = false;
  await assert.rejects(withBrowserCleanup(async () => { throw original; }, [
    { name: "service-restart", run: () => { throw new Error("Realtime shutdown exceeded its time limit."); } },
    { name: "database", run: () => { databaseClosed = true; } },
  ]), (error: unknown) => {
    assert(error instanceof AggregateError);
    assert.equal(error.errors[0], original);
    assert(error.errors[1] instanceof AggregateError);
    assert.equal(error.errors[1].errors[0].message, "service-restart: shutdown-deadline");
    return true;
  });
  assert.equal(databaseClosed, true);
});
