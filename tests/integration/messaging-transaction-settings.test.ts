import assert from "node:assert/strict";
import { test } from "node:test";
import { withMessagingTransaction } from "../../src/lib/messaging/transactions.js";
import { MessagingError } from "../../src/lib/messaging/types.js";
import { messagingActorFor, messagingFixture, seedMessagingMember } from "../messaging-test-helpers.js";

test("messaging timeout settings stay transaction-local after commit and database failure", { timeout: 20_000 }, async t => {
  const { pool } = await messagingFixture(t);
  const member = await seedMessagingMember(pool), actor = await messagingActorFor(member);
  // Pin a real physical connection so a different pooled client cannot hide a
  // setting that leaked after the transaction returned or rolled back.
  const client = await pool.connect();
  const pinned = { async connect() { return new Proxy(client, { get(target, key) {
    if (key === "release") return () => undefined;
    const value: unknown = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } }); } };
  const settings = async () => (await client.query<{ statement: string; lock: string; idle: string; application: string }>(`SELECT current_setting('statement_timeout') AS statement,current_setting('lock_timeout') AS lock,current_setting('idle_in_transaction_session_timeout') AS idle,current_setting('application_name') AS application`)).rows[0];
  try {
    const original = await settings();
    const inside = await withMessagingTransaction(pinned, actor, settings);
    assert.equal(inside.statement, "5s"); assert.equal(inside.lock, "2s"); assert.equal(inside.idle, "10s");
    assert.deepEqual(await settings(), original);
    await assert.rejects(() => withMessagingTransaction(pinned, actor, async () => {
      await client.query("SET LOCAL application_name='ts-rt-014-rollback-probe'");
      await client.query("SELECT 1/0");
    }), (error: unknown) => error instanceof MessagingError && error.code === "UNAVAILABLE");
    assert.deepEqual(await settings(), original);
    assert.equal(await withMessagingTransaction(pinned, actor, async () => (await client.query("SELECT 1 AS usable")).rows[0].usable), 1);
  } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
});
