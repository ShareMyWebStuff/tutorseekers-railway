import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { ContentPolicyError, type ContentReason } from "../../src/lib/chat-rooms/content-policy";
import { chatContentMetrics } from "../../src/lib/chat-rooms/content-enforcement";
import { contentAllowanceSql } from "../../shared/server/chat-content-sql.mjs";
import { ChatRoomError, type ChatRoom } from "../../src/lib/chat-rooms/types";
import { chatActorFor, chatFixture, seedChatMember } from "../chat-test-helpers";

test("durable content controls use authoritative transactions and exact accepted allowances", { timeout: 180000 }, async t => {
  const settings = { CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_CONTENT_CONTROLS_ENABLED: "false", CHAT_SPAM_FINGERPRINT_KEY: "c".repeat(64), CHAT_SPAM_BURST_LIMIT: "8", CHAT_SPAM_BURST_WINDOW_SECONDS: "10", CHAT_SPAM_DUPLICATE_LIMIT: "3", CHAT_SPAM_DUPLICATE_WINDOW_SECONDS: "60" };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]])); Object.assign(process.env, settings);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const f = await chatFixture(t, { maxConnections: 25 }), core = createChatRoomRepository(f.pool), messages = createRoomMessageRepository(f.pool, { secret: "disposable-content-control-context-secret-32" });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool), peer = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), s = await chatActorFor(student), p = await chatActorFor(peer);
  const rooms: ChatRoom[] = [];
  for (const name of ["Fictional content controls one", "Fictional content controls two"]) { const room = await core.createTutorRoom(o, { name, status: "active", visibility: "public", audience: "adults" }); await core.joinRoom(s, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id }); rooms.push(room); }
  const contexts = await Promise.all(rooms.map(room => messages.open(s, { roomId: room.id })));
  const send = (body: string, room = 0, clientMessageId = randomUUID()) => messages.send(s, { roomId: rooms[room].id, context: contexts[room].context, body, clientMessageId });
  const rejected = (reason: ContentReason) => (error: unknown) => error instanceof ContentPolicyError && error.decision.reason === reason;
  const reset = async () => { await f.pool.query("DELETE FROM chat_room_content_acceptance"); Object.assign(process.env, settings); };
  // Metadata is immutable after 035. Model elapsed time by replacing owned
  // fictional fixture rows atomically, without weakening the production guard.
  const age = (seconds: number) => f.pool.query(`WITH old AS (DELETE FROM chat_room_content_acceptance RETURNING *)
    INSERT INTO chat_room_content_acceptance SELECT "messageId","identityId","roomId",fingerprint,
    "acceptedAt"-($1::int*interval '1 second'),"expiresAt"-($1::int*interval '1 second') FROM old`, [seconds]);
  await t.test("eight accepted short messages across rooms, ninth rejected without sequence or read side effects; expiry renews admission", async () => {
    for (let i = 0; i < 8; i++) await send(String(i), i % 2);
    const before = (await f.pool.query('SELECT "nextMessageSequence"::text FROM chat_room WHERE id=$1', [rooms[0].id])).rows;
    const read = (await f.pool.query('SELECT "lastReadSequence"::text FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [rooms[0].id])).rows;
    await assert.rejects(send("No"), rejected("SPAM_BURST"));
    assert.deepEqual((await f.pool.query('SELECT "nextMessageSequence"::text FROM chat_room WHERE id=$1', [rooms[0].id])).rows, before);
    assert.deepEqual((await f.pool.query('SELECT "lastReadSequence"::text FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [rooms[0].id])).rows, read);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 8);
    await age(11);
    await send("OK");
  });
  await t.test("three normalised duplicates allowed, fourth rejected; room/account separation and UUID replay remain correct", async () => {
    await reset(); const key = randomUUID(), first = await send("  Fictional   lesson example  ", 0, key);
    assert.equal(first.message.body, "  Fictional   lesson example  ", "Detection must preserve the entire original validated body");
    await send("FICTIONAL lesson example"); await send("Ｆｉｃｔｉｏｎａｌ lesson example");
    await assert.rejects(send("fictional lesson example"), rejected("SPAM_DUPLICATE"));
    assert.equal((await send("  Fictional   lesson example  ", 0, key)).idempotent, true);
    await assert.rejects(send("changed body", 0, key), e => e instanceof ChatRoomError && e.code === "IDEMPOTENCY_CONFLICT");
    await send("fictional lesson example", 1);
    const other = await messages.open(p, { roomId: rooms[0].id }); await messages.send(p, { roomId: rooms[0].id, context: other.context, body: "fictional lesson example", clientMessageId: randomUUID() });
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 5);
    process.env.CHAT_CONTENT_CONTROLS_ENABLED = "true"; process.env.CHAT_CONTENT_PROHIBITED_PHRASES_JSON = '["fictional lesson"]';
    try { assert.equal((await send("  Fictional   lesson example  ", 0, key)).idempotent, true); await assert.rejects(send("fictional lesson example", 1), rejected("CONTENT_PHRASE")); }
    finally { delete process.env.CHAT_CONTENT_PROHIBITED_PHRASES_JSON; }
  });
  await t.test("20 independent concurrent cross-room submissions have exactly eight successes and twelve typed rejections", async () => {
    await reset(); const start = performance.now();
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => send(`Independent lesson number ${i}`, i % 2)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 8);
    const failures = results.filter(r => r.status === "rejected"); assert.equal(failures.length, 12);
    for (const failure of failures) { assert(failure.status === "rejected" && rejected("SPAM_BURST")(failure.reason)); }
    t.diagnostic(`20 cross-room attempts: ${(performance.now() - start).toFixed(2)}ms`);
  });
  await t.test("20 same-room equivalent submissions have exactly three successes and seventeen duplicate rejections", async () => {
    await reset(); process.env.CHAT_SPAM_BURST_LIMIT = "100";
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => send(i % 2 ? "A fictional repeated lesson" : "A FICTIONAL repeated lesson")));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 3);
    for (const result of results) if (result.status === "rejected") assert(rejected("SPAM_DUPLICATE")(result.reason));
  });
  await t.test("transaction failure rolls back message and acceptance atomically", async () => {
    await reset(); const before = (await f.pool.query('SELECT count(*)::int AS n FROM chat_room_message')).rows[0].n;
    const failures = chatContentMetrics().enforcement_failure;
    await f.pool.query(`CREATE FUNCTION fixture_content_rollback() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fictional rollback'; END $$;
      CREATE TRIGGER fixture_content_rollback BEFORE INSERT ON chat_room_content_acceptance FOR EACH ROW EXECUTE FUNCTION fixture_content_rollback()`);
    try { await assert.rejects(send("Fictional rolled back contribution"), e => e instanceof ChatRoomError && !(e instanceof ContentPolicyError)); }
    finally { await f.pool.query("DROP TRIGGER fixture_content_rollback ON chat_room_content_acceptance; DROP FUNCTION fixture_content_rollback()"); }
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_message')).rows[0].n, before);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 0); await send("Accepted after rollback");
    assert.equal(chatContentMetrics().enforcement_failure, failures + 1);
  });
  await t.test("canonical creation path is protected; disabled controls create no new acceptance; expired cleanup is bounded", async () => {
    await reset(); process.env.CHAT_CONTENT_CONTROLS_ENABLED = "true"; process.env.CHAT_CONTENT_MAX_LINKS = "0";
    try { await assert.rejects(core.persistMessage(s, { roomId: rooms[0].id, expectedGeneration: "0", body: "www.fictional.edu" }), rejected("CONTENT_LINKS")); }
    finally { delete process.env.CHAT_CONTENT_MAX_LINKS; }
    process.env.CHAT_SPAM_CONTROLS_ENABLED = "false"; process.env.CHAT_CONTENT_CONTROLS_ENABLED = "false";
    for (let i = 0; i < 10; i++) await send("A repeated disabled control lesson");
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 0);
    Object.assign(process.env, settings); await send("Renewable accepted state");
    await age(301);
    await send("Fresh accepted state"); assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 1);
  });
  await t.test("current account and membership authority is checked before any content policy information", async () => {
    await reset(); process.env.CHAT_CONTENT_CONTROLS_ENABLED = "true"; process.env.CHAT_CONTENT_MAX_LINKS = "0";
    const denied = (error: unknown) => error instanceof ChatRoomError && !(error instanceof ContentPolicyError);
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [student.userId]);
    try { await assert.rejects(send("www.fictional.edu"), denied); }
    finally { await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [student.userId]); delete process.env.CHAT_CONTENT_MAX_LINKS; }
    const membership = await core.getMembership(s, { roomId: rooms[1].id }); assert(membership);
    await core.leaveRoom(s, { roomId: rooms[1].id, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version });
    await assert.rejects(send("A protected new submission", 1), denied);
  });
  await t.test("sender serialization cannot extend an expired room's posting authority", async () => {
    await reset(); const blocker = await f.pool.connect(); let released = false;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('chat-content:'||$1::text,0))", [student.identityId]);
      await f.pool.query(`UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval '1 second' WHERE id=$1`, [rooms[0].id]);
      const pending = send("A fictional contribution held across room expiry"); void pending.catch(() => undefined);
      // Wait for the actual database deadline, rather than a cosmetic delay.
      await f.pool.query(`SELECT pg_sleep(GREATEST(0,extract(epoch FROM ("expiresAt"-clock_timestamp())))+0.01) FROM chat_room WHERE id=$1`, [rooms[0].id]);
      await blocker.query("COMMIT"); released = true;
      await assert.rejects(pending, e => e instanceof ChatRoomError && e.reason === "ROOM_EXPIRED");
    } finally {
      if (!released) await blocker.query("ROLLBACK"); blocker.release();
      await f.pool.query('UPDATE chat_room SET "expiresAt"=NULL WHERE id=$1', [rooms[0].id]);
    }
  });
  await t.test("representative indexed admission queries avoid expired history scans", async () => {
    await reset();
    await f.pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId")
      SELECT $1,$2,0,'Fictional query plan entry '||n,gen_random_uuid() FROM generate_series(1,2000) n`, [rooms[0].id, student.identityId]);
    await f.pool.query(`INSERT INTO chat_room_content_acceptance ("messageId","identityId","roomId",fingerprint,"acceptedAt","expiresAt")
      SELECT id,"senderIdentityId","roomId",repeat('e',64),clock_timestamp()-interval '120 seconds',clock_timestamp()-interval '60 seconds'
      FROM chat_room_message WHERE body LIKE 'Fictional query plan entry %'`);
    await f.pool.query("ANALYZE chat_room_content_acceptance");
    const now = (await f.pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
    type Plan = { "Node Type": string; "Index Name"?: string; Plans?: Plan[] };
    for (const duplicate of [false, true]) {
      const result = await f.pool.query<{ "QUERY PLAN": { Plan: Plan; "Execution Time": number }[] }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${contentAllowanceSql(duplicate)}`, duplicate ? [student.identityId, now, 60, 8, rooms[0].id, "e".repeat(64)] : [student.identityId, now, 60, 8]);
      const plan = result.rows[0]["QUERY PLAN"][0], indexes: string[] = [];
      const visit = (node: Plan) => { if (node["Index Name"]) indexes.push(node["Index Name"]!); for (const child of node.Plans ?? []) visit(child); }; visit(plan.Plan);
      assert(indexes.includes(duplicate ? "chat_content_duplicate" : "chat_content_burst"));
      t.diagnostic(`${duplicate ? "Duplicate" : "Burst"} query over 2000 expired entries: ${plan["Execution Time"]}ms; indexes=${indexes.join(",")}`);
    }
  });
  await t.test("explicit maintenance drains expired metadata in bounded batches without needing an enforcement key", async () => {
    assert.match(f.schema, /^chat_test_[a-f0-9]{32}$/);
    const configured = process.env.CHAT_TEST_DATABASE_URL; assert(configured);
    const scoped = new URL(configured); scoped.searchParams.set("options", `-c search_path=${f.schema}`);
    for (let i = 0; i < 2; i++) {
      const { stdout } = await promisify(execFile)(process.execPath, ["scripts/cleanup-chat-content.mjs"], { windowsHide: true, env: { ...process.env, DATABASE_URL: scoped.toString(), CHAT_SPAM_FINGERPRINT_KEY: "" } });
      assert.deepEqual(JSON.parse(stdout), { event: "chat_content_retention", deleted: 1000 });
    }
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM chat_room_content_acceptance')).rows[0].n, 0);
  });
});
