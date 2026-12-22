import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { Pool } from "pg";
import { chatFixture, chatActorFor, seedChatMember } from "../chat-test-helpers";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { ContentPolicyError } from "../../src/lib/chat-rooms/content-policy";
import { webWrites } from "../../shared/server/deployment-permissions";
import { contentCleanupSelection, contentCleanupDelete, contentAllowanceSql } from "../../shared/server/chat-content-sql.mjs";
const denied = (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "42501";
test("CHAT-R37 native restricted logins support sends, replay, exact allowances and maintenance", { timeout: 180000 }, async t => {
  const settings = { CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_CONTENT_CONTROLS_ENABLED: "false", CHAT_SPAM_FINGERPRINT_KEY: "c".repeat(64), CHAT_SPAM_BURST_LIMIT: "8", CHAT_SPAM_DUPLICATE_LIMIT: "3" };
  const previous = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]])); Object.assign(process.env, settings);
  const f = await chatFixture(undefined), roles: string[] = [], pools: Pool[] = [];
  t.after(async () => {
    for (const [k,v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await Promise.all(pools.map(p => p.end())); for (const r of roles) await f.pool.query(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`); } finally { await f.close(); }
  });
  const login = async (lane: string) => {
    const role = `content_${lane}_${randomUUID().replaceAll("-", "")}`, password = randomBytes(32).toString("hex");
    await f.pool.query(`CREATE ROLE "${role}" LOGIN NOINHERIT PASSWORD '${password}'; GRANT USAGE ON SCHEMA "${f.schema}" TO "${role}"`); roles.push(role);
    const url = new URL(f.connectionString); url.username = role; url.password = password;
    const pool = new Pool({ connectionString: url.toString(), max: 20, statement_timeout: 10000 }); pools.push(pool);
    assert.deepEqual((await pool.query(`SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0], { name: role, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
    assert.notEqual((await f.pool.query(`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname=$1`, [f.schema])).rows[0].owner, role);
    return { role, pool, url: url.toString() };
  };
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await chatActorFor(owner), core = createChatRoomRepository(f.pool);
  const rooms = await Promise.all(["one", "two"].map(name => core.createTutorRoom(actor, { name: `Restricted content fixture ${name}`, status: "active", visibility: "public", audience: "adults" })));
  const web = await login("web"), maintenance = await login("maintenance");
  await f.pool.query(`GRANT SELECT(id,name,role,banned,"banExpires"),UPDATE(id) ON "user" TO "${web.role}";
    GRANT SELECT(id,"userId","expiresAt"),UPDATE(id) ON session TO "${web.role}";
    GRANT SELECT("userId","ageCategory","tutorVerificationStatus","messagingStatus"),UPDATE("userId") ON messaging_profile TO "${web.role}";
    GRANT SELECT(id,"userId"),INSERT("userId"),UPDATE(id) ON messaging_identity TO "${web.role}";
    GRANT SELECT("blockerIdentityId","blockedIdentityId") ON user_block TO "${web.role}";
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${f.schema}" TO "${web.role}"`);
  for (const [table, writes] of Object.entries(webWrites)) {
    const quote = (names: readonly string[]) => names.map(n => `"${n}"`).join(",");
    await f.pool.query(`GRANT SELECT,INSERT(${quote(writes.insert)}) ON "${table}" TO "${web.role}"`);
    if (writes.update) await f.pool.query(`GRANT UPDATE(${quote(writes.update)}) ON "${table}" TO "${web.role}"`);
    if (writes.delete) await f.pool.query(`GRANT DELETE ON "${table}" TO "${web.role}"`);
  }
  await f.pool.query(`GRANT SELECT("messageId","expiresAt",revision),DELETE,UPDATE("messageId") ON chat_room_content_acceptance TO "${maintenance.role}"`);
  for (const lane of ["realtime", "notification"]) { const r = await login(lane); await assert.rejects(r.pool.query("SELECT * FROM chat_room_content_acceptance"), denied); }
  const repository = createChatRoomRepository(web.pool);
  const send = (body: string, room = 0, clientMessageId = randomUUID()) => repository.persistMessage(actor, { roomId: rooms[room].id, expectedGeneration: "0", body, clientMessageId });
  await f.pool.query(`REVOKE UPDATE("messageId") ON chat_room_content_acceptance FROM "${web.role}"`);
  await assert.rejects(web.pool.query(contentCleanupSelection, [32]), denied);
  const snapshot = async () => (await f.pool.query(`SELECT (SELECT count(*)::int FROM chat_room_message) AS messages,(SELECT count(*)::int FROM chat_room_content_acceptance) AS metadata,(SELECT sum("nextMessageSequence")::text FROM chat_room) AS sequence`)).rows;
  const before = await snapshot(), id = randomUUID(); await assert.rejects(send("Fictional rollback lesson", 0, id)); assert.deepEqual(await snapshot(), before);
  await f.pool.query(`GRANT UPDATE("messageId") ON chat_room_content_acceptance TO "${web.role}"`);
  const first = await send("Fictional rollback lesson", 0, id); assert.equal((await send("Fictional rollback lesson", 0, id)).idempotent, true);
  for (const assignment of ['"messageId"="messageId"', 'fingerprint=NULL', '"acceptedAt"=statement_timestamp()', '"expiresAt"=statement_timestamp()']) await assert.rejects(web.pool.query(`UPDATE chat_room_content_acceptance SET ${assignment} WHERE "messageId"=$1`, [first.message.id]), denied);
  await assert.rejects(maintenance.pool.query("SELECT fingerprint FROM chat_room_content_acceptance"), denied);
  await assert.rejects(web.pool.query('SELECT email FROM "user"'), denied);
  for (const duplicate of [false, true]) {
    await f.pool.query("DELETE FROM chat_room_content_acceptance"); process.env.CHAT_SPAM_BURST_LIMIT = duplicate ? "100" : "8";
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => send(duplicate ? "Fictional equivalent classroom lesson" : `Fictional unique lesson ${i}`, duplicate ? 0 : i % 2)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, duplicate ? 3 : 8);
    const failures = results.filter(r => r.status === "rejected"); assert.equal(failures.length, duplicate ? 17 : 12);
    for (const failure of failures) assert(failure.status === "rejected" && failure.reason instanceof ContentPolicyError && failure.reason.decision.reason === (duplicate ? "SPAM_DUPLICATE" : "SPAM_BURST"));
    t.diagnostic(duplicate ? "Restricted duplicate: 3 accepted, 17 typed rejections" : "Restricted cross-room burst: 8 accepted, 12 typed rejections");
  }
  const age = () => f.pool.query(`WITH old AS (DELETE FROM chat_room_content_acceptance RETURNING *) INSERT INTO chat_room_content_acceptance SELECT "messageId","identityId","roomId",fingerprint,"acceptedAt"-interval '301 seconds',"expiresAt"-interval '301 seconds' FROM old`);
  await age();
  await Promise.all([send("Fresh acceptance reclaims expired metadata"), maintenance.pool.query(contentCleanupDelete,[1000]), maintenance.pool.query(contentCleanupDelete,[1000])]);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_content_acceptance")).rows[0].n, 1);
  await age();
  const result = await promisify(execFile)(process.execPath, ["scripts/cleanup-chat-content.mjs"], { windowsHide: true, env: { ...process.env, DATABASE_URL: maintenance.url } });
  assert.deepEqual(JSON.parse(result.stdout), { event: "chat_content_retention", deleted: 1 });
  process.env.CHAT_SPAM_CONTROLS_ENABLED = "false"; await f.pool.query(`REVOKE ALL ON chat_room_content_acceptance FROM "${web.role}"`);
  await send("Disabled controls avoid all acceptance table access");
});
type Plan = { "Node Type": string; "Index Name"?: string; "Index Cond"?: string; "Actual Rows": number; "Rows Removed by Filter"?: number; Plans?: Plan[] };
const flatten = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(flatten)];
test("CHAT-R38 actual production SQL bounds expiry work, locks, concurrency and allowance ordering", { timeout: 180000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const room = await core.createTutorRoom(await chatActorFor(owner), { name: "Fictional cleanup query fixture", status: "active", visibility: "public", audience: "adults" });
  for (let start = 1; start <= 12250; start += 250) await f.pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body) SELECT $1,$2,0,'Fictional cleanup plan entry '||n FROM generate_series($3::int,$4::int) n`, [room.id, owner.identityId, start, start + 249]);
  const ids: string[] = (await f.pool.query('SELECT id FROM chat_room_message WHERE "roomId"=$1 ORDER BY id', [room.id])).rows.map(r => r.id);
  const seed = (keys: string[], expired: boolean) => f.pool.query(`INSERT INTO chat_room_content_acceptance ("messageId","identityId","roomId",fingerprint,"acceptedAt","expiresAt") SELECT id,"senderIdentityId","roomId",CASE WHEN row_number() OVER (ORDER BY id)<=20 THEN repeat('c',64) ELSE md5(id::text)||md5(id::text) END,statement_timestamp()-($2::int*interval '1 second'),statement_timestamp()+($3::int*interval '1 second') FROM chat_room_message WHERE id=ANY($1::uuid[])`, [keys, expired ? 120 : 0, expired ? -60 : 300]);
  await seed(ids.slice(0,10000),false); await f.pool.query("ANALYZE chat_room_content_acceptance");
  const explained = (await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${contentCleanupSelection}`, [32])).rows[0]["QUERY PLAN"][0];
  const nodes = flatten(explained.Plan); assert(nodes.some(n => n["Index Name"] === "chat_content_expiry" && n["Index Cond"]?.includes("statement_timestamp()")));
  const removed = nodes.reduce((n,p) => n + (p["Rows Removed by Filter"] ?? 0),0); assert(removed<100);
  for (const node of nodes.filter(n => n["Node Type"] === "Sort")) assert(node["Actual Rows"]<=32);
  assert.equal((await f.pool.query(contentCleanupDelete,[32])).rowCount,0);
  t.diagnostic(JSON.stringify({ fixture:10000,removed,milliseconds:explained["Execution Time"],nodes:nodes.map(n => ({ type:n["Node Type"],index:n["Index Name"],condition:n["Index Cond"]?.replace(/'[^']*'/g,"'[REDACTED]'"),rows:n["Actual Rows"] })) }));
  const now = (await f.pool.query("SELECT statement_timestamp()::text AS now")).rows[0].now;
  for (const duplicate of [false,true]) {
    const params = duplicate ? [owner.identityId,now,60,8,room.id,"c".repeat(64)] : [owner.identityId,now,60,8];
    const plan = (await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${contentAllowanceSql(duplicate)}`,params)).rows[0]["QUERY PLAN"][0], parts = flatten(plan.Plan);
    assert(parts.some(n => n["Index Name"] === (duplicate ? "chat_content_duplicate" : "chat_content_burst"))); assert(!parts.some(n => n["Node Type"] === "Sort"));
    t.diagnostic(`${duplicate ? "Duplicate" : "Burst"} actual timestamp-cast SQL: indexed native ordering, ${plan["Execution Time"]}ms`);
  }
  await seed(ids.slice(10000,10010),true); assert.equal((await f.pool.query(contentCleanupDelete,[32])).rowCount,10);
  await seed(ids.slice(10010),true);
  const lock = await f.pool.connect();
  try {
    await lock.query("BEGIN"); await lock.query(`SELECT "messageId" FROM chat_room_content_acceptance WHERE "expiresAt"<=statement_timestamp() ORDER BY "expiresAt","messageId" LIMIT 5 FOR UPDATE`);
    const results = await Promise.all(Array.from({ length:3 },() => f.pool.query(`${contentCleanupDelete} RETURNING "messageId"`,[32])));
    const deleted = results.flatMap(r => r.rows.map(row => row.messageId)); assert.equal(new Set(deleted).size,deleted.length); for (const r of results) assert((r.rowCount ?? 0)<=32);
    t.diagnostic(`Locked-head concurrent cleanup: ${deleted.length} distinct deletions, each <=32`);
  } finally { await lock.query("ROLLBACK"); lock.release(); }
  let drained=0; for (;;) { const r=await f.pool.query(contentCleanupDelete,[1000]); assert((r.rowCount ?? 0)<=1000); drained+=r.rowCount ?? 0; if(!r.rowCount) break; }
  assert(drained>1000); assert.deepEqual((await f.pool.query('SELECT "messageId" FROM chat_room_content_acceptance ORDER BY "messageId"')).rows.map(r => r.messageId),ids.slice(0,10000));
  t.diagnostic(`Remaining expired metadata drained safely: ${drained}; 10000 unexpired records unchanged`);
});
