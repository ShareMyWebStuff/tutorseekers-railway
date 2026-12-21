import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { Client, Pool, type PoolClient } from "pg";
import { cleanupBrowserFixture, withBrowserCleanup } from "./browser/browser-test-cleanup.js";
import type { ChatRoomMember } from "../src/lib/chat-rooms/types.js";
import type { ChatMemberSummary } from "../src/lib/chat-rooms/repository.js";
export { messagingActorFor as chatActorFor, seedMessagingMember as seedChatMember, linkGuardian, waitForMessagingCondition as waitForChatCondition } from "./messaging-test-helpers.js";
export type { MessagingMemberFixture as ChatMemberFixture } from "./messaging-test-helpers.js";

export const chatMigration = "017_chat_room_foundations.sql";
export function ownChatMembership(member: ChatRoomMember | ChatMemberSummary | null): ChatRoomMember {
  assert(member && "lastReadSequence" in member && "historyStartSequence" in member, "The current member must receive its own private read state.");
  return member;
}
export function chatTestDatabaseURL(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = environment.CHAT_TEST_DATABASE_URL;
  assert(configured, "Set CHAT_TEST_DATABASE_URL to an isolated loopback database named tutorseekers_chat_test. Normal DATABASE_URL is never used.");
  assert.notEqual(environment.NODE_ENV, "production", "Chat fixtures are unavailable in production.");
  assert(!Object.entries(environment).some(([key, value]) => key.startsWith("RAILWAY_") && value), "Chat fixtures are unavailable on Railway.");
  let url: URL;
  try { url = new URL(configured); }
  catch { throw new Error("Use a valid PostgreSQL chat test URL."); }
  assert(["postgres:", "postgresql:"].includes(url.protocol));
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Only a loopback disposable database is permitted.");
  assert(url.port, "Use an explicit local test port.");
  assert.equal(url.pathname, "/tutorseekers_chat_test", "Use the named disposable chat test database.");
  assert.equal(url.search, "", "Connection-property overrides are forbidden.");
  assert.equal(url.hash, "");
  const effective = new Client({ connectionString: configured });
  assert(["localhost", "127.0.0.1", "::1"].includes(effective.host));
  assert.equal(effective.database, "tutorseekers_chat_test");
  return configured;
}

export async function chatFixture(t: Pick<TestContext, "after"> | undefined, options: { through016?: boolean; throughMigration?:string; maxConnections?: number; statementTimeoutMs?: number } = {}) {
  if(options.throughMigration){assert(!options.through016);assert.match(options.throughMigration,/^\d{3}_[a-z_]+\.sql$/);assert((await readdir(resolve(__dirname,"../db/migrations"))).includes(options.throughMigration));}
  const connectionString = chatTestDatabaseURL();
  const nonce = randomUUID(), schema = `chat_test_${nonce.replaceAll("-", "")}`;
  const admin = new Pool({ connectionString, max: 1, application_name: `chat_fixture_admin_${nonce}`, connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  const scoped = new URL(connectionString); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const timeout = options.statementTimeoutMs ?? 10_000;
  const pool = new Pool({ connectionString: scoped.toString(), max: options.maxConnections ?? 20, application_name: `chat_fixture_${nonce}`, connectionTimeoutMillis: 2_000, statement_timeout: timeout, query_timeout: timeout + 1_000 });
  let schemaCreated = false, closing: Promise<void> | undefined;
  const close = () => closing ??= cleanupBrowserFixture([
    { name: "chat-pool", run: () => pool.end() },
    { name: "chat-schema", run: async () => {
      if (!schemaCreated) return;
      assert.match(schema, /^chat_test_[a-f0-9]{32}$/);
      const owner = await admin.query<{ nonce: string }>(`SELECT nonce FROM "${schema}".chat_fixture_owner`);
      assert.deepEqual(owner.rows, [{ nonce }], "The disposable schema ownership record changed.");
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } },
    { name: "chat-admin-pool", run: () => admin.end() },
  ]);
  t?.after(close);
  const applyMigration = async (name: string) => {
    assert.match(name, /^\d{3}_[a-z_]+\.sql$/);
    const client = await pool.connect();
    try { await client.query("BEGIN"); await client.query(await readFile(resolve(__dirname, "../db/migrations", name), "utf8")); await client.query("COMMIT"); }
    catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  };
  try {
    await admin.query("BEGIN");
    try { await admin.query(`CREATE SCHEMA "${schema}"`); await admin.query(`CREATE TABLE "${schema}".chat_fixture_owner (nonce uuid PRIMARY KEY)`); await admin.query(`INSERT INTO "${schema}".chat_fixture_owner VALUES ($1)`, [nonce]); await admin.query("COMMIT"); schemaCreated = true; }
    catch (error) { await admin.query("ROLLBACK"); throw error; }
    await admin.query("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public");
    for (const name of (await readdir(resolve(__dirname, "../db/migrations"))).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name) && (!options.through016 || name < chatMigration)&&(!options.throughMigration||name<=options.throughMigration)).sort()) await applyMigration(name);
    return { pool, schema, connectionString: scoped.toString(), close, applyMigration, applyChatMigration: () => applyMigration(chatMigration) };
  } catch (error) { return withBrowserCleanup(async () => { throw error; }, [{ name: "chat-fixture", run: close }]); }
}

export const isIntegrityError = (error: unknown) => error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" && error.code.startsWith("23");
export async function rejectedChatTransaction(pool: Pool, operation: (client: PoolClient) => Promise<unknown>, predicate: (error: unknown) => boolean = isIntegrityError) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await assert.rejects(async () => { await operation(client); await client.query("SET CONSTRAINTS ALL IMMEDIATE"); }, predicate); }
  finally { await client.query("ROLLBACK"); client.release(); }
}
