import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { localMessagingAccounts, seedLocalMessagingFixture } from "../../scripts/lib/local-messaging-fixture.js";
import { messagingFixture } from "../messaging-test-helpers.js";

test("explicit local fixture uses supported authentication and reruns without duplicate accounts or conversations", { timeout: 120_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const password = randomBytes(24).toString("base64url");
  const first = await seedLocalMessagingFixture({ pool, password });
  const counts = async () => (await pool.query<{ users: number; conversations: number; messages: number; relationships: number; sessions: number }>(`SELECT (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages,(SELECT count(*)::int FROM guardian_student) AS relationships,(SELECT count(*)::int FROM session) AS sessions`)).rows[0];
  assert.deepEqual(await counts(), { users: 8, conversations: 5, messages: 77, relationships: 1, sessions: 0 });
  const credentials = await pool.query<{ password: string }>(`SELECT password FROM account WHERE "providerId"='credential'`);
  assert.equal(credentials.rowCount, 8);
  assert(credentials.rows.every((row) => row.password && row.password !== password && !row.password.includes(password)));
  const second = await seedLocalMessagingFixture({ pool, password });
  assert.deepEqual(second, first);
  assert.deepEqual(await counts(), { users: 8, conversations: 5, messages: 77, relationships: 1, sessions: 0 });
});

test("a fixture email collision never adopts or changes an unrelated account", { timeout: 10_000 }, async (t) => {
  const { pool } = await messagingFixture(t);
  const id = randomUUID();
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) VALUES ($1,'Existing unrelated member',$2,true,'student')`, [id, localMessagingAccounts[0].email]);
  await assert.rejects(seedLocalMessagingFixture({ pool, password: randomBytes(24).toString("base64url") }), /unrelated existing account/);
  assert.deepEqual((await pool.query<{ id: string; name: string; role: string }>('SELECT id,name,role FROM "user"')).rows, [{ id, name: "Existing unrelated member", role: "student" }]);
  assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM local_messaging_fixture_account')).rows[0].count, 0);
  assert.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM messaging_profile')).rows[0].count, 0);
});
