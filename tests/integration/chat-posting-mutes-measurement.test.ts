import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, platform } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { Pool } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { chatActorFor, chatFixture, seedChatMember } from "../chat-test-helpers";

type Statement = { text: string; values: readonly unknown[] };
function observedPool(pool: Pool, statements: Statement[]): Pool {
  return new Proxy(pool, { get(target, key) {
    if (key === "connect") return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, field) {
        if (field === "query") return (sql: unknown, ...args: unknown[]) => {
          if (typeof sql === "string") statements.push({ text: sql, values: Array.isArray(args[0]) ? args[0] : [] });
          return Reflect.apply(owned.query, owned, [sql, ...args]);
        };
        const value: unknown = Reflect.get(owned, field, owned); return typeof value === "function" ? value.bind(owned) : value;
      } });
    };
    const value: unknown = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("posting status remains one indexed set lookup at up to 1000 members", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), rooms = createChatRoomRepository(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), actor = await chatActorFor(admin);
  const statements: Statement[] = [], managed = createMemberManagementRepository(observedPool(f.pool, statements), { cursorSecret: "posting-mute-focused-measurement-secret", postingMutesEnabled: true });
  const cohorts: { members: number; samples: number; p95Ms: number; medianMs: number; maximumMs: number; statementsPerRequest: number }[] = [];
  let listingPlan: unknown, mutePlan: unknown;
  for (const count of [25, 100, 500, 1000]) {
    const room = await rooms.createPlatformRoom(actor, { name: `Posting status ${count}`, status: "active", maxMembers: 10_000 });
    const people = Array.from({ length: count }, (_, i) => ({ id: randomUUID(), name: `Measured Posting Member ${i.toString().padStart(4, "0")}`, email: `posting-${randomUUID()}@example.test` }));
    await f.pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) SELECT p.id,p.name,p.email,true,'student' FROM jsonb_to_recordset($1::jsonb) AS p(id text,name text,email text)`, [JSON.stringify(people)]);
    for (let offset = 0; offset < people.length; offset += 50) await f.pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT unnest($1::text[]),'adult','unverified','enabled'`, [people.slice(offset, offset + 50).map(p => p.id)]);
    const ids = (await f.pool.query<{ id: string }>('INSERT INTO messaging_identity ("userId") SELECT unnest($1::text[]) RETURNING id', [people.map(p => p.id)])).rows.map(p => p.id);
    await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") SELECT $1,unnest($2::uuid[])', [room.id, ids]);
    // Ordinary database guards remain enabled. This is controlled fixture
    // seeding, not a production timestamp bypass or an alternate mute API.
    await f.pool.query(`INSERT INTO chat_room_posting_mute ("roomId","identityId",authority,"imposedByIdentityId","expiresAt","reasonCode")
      SELECT $1,target.id,'platform_admin',$3,CASE WHEN target.ordinality%2=0 THEN NULL ELSE clock_timestamp()+interval '24 hours' END,'administrative_correction'
      FROM unnest($2::uuid[]) WITH ORDINALITY target(id,ordinality)`, [room.id, ids.filter((_, i) => i % 4 === 0), admin.identityId]);
    await f.pool.query('ANALYZE chat_room_member'); await f.pool.query('ANALYZE chat_room_posting_mute'); await f.pool.query('ANALYZE "user"');
    const samples: number[] = [], counts: number[] = [];
    for (let iteration = 0; iteration < 25; iteration++) {
      statements.length = 0; const start = performance.now(), page = await managed.listManagedMembers(actor, { roomId: room.id });
      const elapsed = performance.now() - start;
      assert.equal(page.summary.total, count); assert.equal(page.items.length, 25); assert(page.items.every(row => row.postingMute && typeof row.postingMute.muted === "boolean"));
      assert.equal(statements.filter(query => query.text.includes("FROM targets CROSS JOIN moment LEFT JOIN chat_room_posting_mute")).length, 1);
      assert(statements.length <= 26, "Listing statements must stay bounded independently of member count.");
      if (iteration >= 5) { samples.push(elapsed); counts.push(statements.length); }
    }
    assert.equal(new Set(counts).size, 1); samples.sort((a, b) => a - b);
    const p95Ms = samples[Math.ceil(samples.length * .95) - 1];
    if (!process.env.CI) assert(p95Ms < 200, `${count}-member posting status first page exceeded 200ms p95.`);
    cohorts.push({ members: count, samples: samples.length, p95Ms, medianMs: samples[Math.floor(samples.length / 2)], maximumMs: samples.at(-1)!, statementsPerRequest: counts[0] });
    if (count === 1000) {
      const list = statements.find(query => query.text.includes("WITH visible AS MATERIALIZED")), mute = statements.find(query => query.text.includes("FROM targets CROSS JOIN moment LEFT JOIN chat_room_posting_mute"));
      assert(list && mute);
      listingPlan = (await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${list.text}`, [...list.values])).rows[0]["QUERY PLAN"];
      mutePlan = (await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${mute.text}`, [...mute.values])).rows[0]["QUERY PLAN"];
      const indexes = await f.pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='chat_room_posting_mute'");
      assert(indexes.rows.some(row => row.indexdef.includes('chat_room_posting_mute_effective_idx') && row.indexdef.includes('WHERE ("revokedAt" IS NULL)')));
    }
  }
  assert.equal(new Set(cohorts.map(cohort => cohort.statementsPerRequest)).size, 1);
  const directory = resolve(__dirname, "../../dist/ts-chat-015c"); await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, "posting-mute-query-measurements.json"), JSON.stringify({ status: "PASS", scope: "Focused bounded first-page measurement, five warmups then twenty samples per cohort", hardware: { node: process.version, platform: platform(), cpu: cpus()[0]?.model, logicalCpus: cpus().length }, cohorts, listingPlan, mutePlan }, null, 2) + "\n");
  console.log("Posting mute focused query measurements:", JSON.stringify(cohorts));
});
