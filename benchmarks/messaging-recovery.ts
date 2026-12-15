import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { resolve } from "node:path";
import type { Pool } from "pg";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createMessagingViews } from "../src/lib/messaging/views.js";
import { createMessagingRecovery } from "../src/lib/messaging/recovery.js";
import { createMessagingApi } from "../src/lib/messaging/api.js";
import { isMessagingSyncResponse, messagingSyncCursorHeader } from "../shared/messaging-sync.js";
import type { MessagingPage, MessagingMessage } from "../shared/messaging.js";
import { messagingActorFor, messagingFixture } from "../tests/messaging-test-helpers.js";
import { withBrowserCleanup } from "../tests/browser/browser-test-cleanup.js";

const root = resolve(__dirname, "..");
const origin = "http://localhost:3000";
let stage = "fixture";
type Member = { userId: string; identityId: string; sessionId: string };
type Query = { sql: string; values: unknown[] };
function nodes(value: unknown): { node: string; relation?: string; index?: string; rows?: number; loops?: number }[] {
  if (!value || typeof value !== "object") return [];
  const item = value as Record<string, unknown>;
  const result = typeof item["Node Type"] === "string" ? [{ node: item["Node Type"],
    ...(typeof item["Relation Name"] === "string" ? { relation: item["Relation Name"] } : {}),
    ...(typeof item["Index Name"] === "string" ? { index: item["Index Name"] } : {}),
    ...(typeof item["Actual Rows"] === "number" ? { rows: item["Actual Rows"] } : {}),
    ...(typeof item["Actual Loops"] === "number" ? { loops: item["Actual Loops"] } : {}),
  }] : [];
  if (Array.isArray(item.Plans)) for (const child of item.Plans) result.push(...nodes(child));
  return result;
}
async function explain(pool: Pool, name: string, query: Query) {
  const raw: unknown = (await pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query.sql}`, query.values)).rows[0]["QUERY PLAN"];
  assert(Array.isArray(raw)); const plan = raw[0] as Record<string, unknown>;
  return { name, planningMs: plan["Planning Time"], executionMs: plan["Execution Time"], nodes: nodes(plan.Plan) };
}
async function seed(pool: Pool) {
  const started = performance.now();
  const users: Member[] = Array.from({ length: 1000 }, () => ({ userId: randomUUID(), identityId: randomUUID(), sessionId: randomUUID() }));
  const roles = users.map((_, index) => index < 450 ? "tutor" : index < 900 ? "student" : "parent_guardian");
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role)
    SELECT id,'Synthetic recovery member',id||'@example.test',true,role FROM unnest($1::text[],$2::text[]) item(id,role)`, [users.map((user) => user.userId), roles]);
  await pool.query('INSERT INTO messaging_identity (id,"userId") SELECT * FROM unnest($1::uuid[],$2::text[])', [users.map((user) => user.identityId), users.map((user) => user.userId)]);
  await pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
    SELECT id,'adult',CASE WHEN role='tutor' THEN 'verified' ELSE 'unverified' END,'enabled' FROM unnest($1::text[],$2::text[]) item(id,role)`, [users.map((user) => user.userId), roles]);
  const tutors = users.slice(0, 450), students = users.slice(450, 900), hot = students[0];
  const conversations = Array.from({ length: 10_000 }, (_, index) => ({ id: randomUUID(), student: index < 1000 ? hot : students[1 + index % (students.length - 1)], tutor: tutors[index % tutors.length] }));
  for (let offset = 0; offset < conversations.length; offset += 250) {
    const batch = conversations.slice(offset, offset + 250), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO conversation (id,subject,"conversationType","createdByIdentityId") SELECT id,'Synthetic recovery enquiry','direct',sender FROM unnest($1::uuid[],$2::uuid[]) item(id,sender)`, [batch.map((item) => item.id), batch.map((item) => item.student.identityId)]);
      await client.query('INSERT INTO conversation_participant ("conversationId","identityId") SELECT * FROM unnest($1::uuid[],$2::uuid[])', [batch.flatMap((item) => [item.id, item.id]), batch.flatMap((item) => [item.student.identityId, item.tutor.identityId])]);
      for (let sequence = 1; sequence <= 10; sequence++) {
        await client.query('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=ANY($1::uuid[])', [batch.map((item) => item.id)]);
        await client.query(`INSERT INTO message ("conversationId","senderIdentityId",sequence,body) SELECT id,sender,$3::bigint,'Synthetic recovery history' FROM unnest($1::uuid[],$2::uuid[]) item(id,sender)`, [batch.map((item) => item.id), batch.map((item) => sequence % 2 ? item.student.identityId : item.tutor.identityId), String(sequence)]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    if ((offset + batch.length) % 1000 === 0) console.log(JSON.stringify({ stage: "legacy-history-seed", conversations: offset + batch.length, messages: (offset + batch.length) * 10, elapsedMs: performance.now() - started }));
  }
  for (const member of [hot, tutors[0]]) await pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'2 hours\',$2,clock_timestamp(),$3)', [member.sessionId, randomUUID(), member.userId]);
  return { users, reader: hot, sender: tutors[0], conversationId: conversations[0].id };
}

async function main() {
  const f = await messagingFixture(undefined, { applyMessaging: false, statementTimeoutMs: 60_000, maxConnections: 8 });
  const started = performance.now();
  return withBrowserCleanup(async () => {
    for (const name of (await readdir(resolve(root, "db/migrations"))).filter((name) => /^\d{3}_.*\.sql$/.test(name) && name >= "006" && name < "012").sort()) await f.pool.query(await readFile(resolve(root, "db/migrations", name), "utf8"));
    stage = "legacy-history-seed";
    const seedingStarted = performance.now(), fixture = await seed(f.pool), seedMs = performance.now() - seedingStarted;
    const counts = (await f.pool.query<{ members: number; conversations: number; messages: number }>(`SELECT (SELECT count(*)::integer FROM "user") AS members,(SELECT count(*)::integer FROM conversation) AS conversations,(SELECT count(*)::integer FROM message) AS messages`)).rows[0];
    assert.deepEqual(counts, { members: 1000, conversations: 10_000, messages: 100_000 });
    const ownedConversations = (await f.pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM conversation_participant WHERE "identityId"=$1', [fixture.reader.identityId])).rows[0].count;
    assert.equal(ownedConversations, 1000);
    const reader = await messagingActorFor(fixture.reader), sender = await messagingActorFor(fixture.sender), repository = createMessagingRepository(f.pool);
    const writeSamples = async () => {
      const samples = [];
      for (let sample = 0; sample < 3; sample++) {
        const before = performance.now();
        for (let index = 0; index < 10; index++) await repository.sendMessage(sender, { conversationId: fixture.conversationId, body: "Synthetic measured durable write", clientMessageId: randomUUID() });
        samples.push((performance.now() - before) / 10);
      }
      return samples;
    };
    stage = "legacy-write-samples";
    const legacyWriteMs = await writeSamples();
    stage = "migration012";
    const migrationStarted = performance.now(), migrationClient = await f.pool.connect();
    try { await migrationClient.query("BEGIN"); await migrationClient.query(await readFile(resolve(root, "db/migrations/012_messaging_durable_recovery.sql"), "utf8")); await migrationClient.query("COMMIT"); }
    catch (error) { await migrationClient.query("ROLLBACK"); throw error; }
    finally { migrationClient.release(); }
    const migrationMs = performance.now() - migrationStarted;
    // Fixture priming, not a production backfill: activate1000 synthetic heads
    // through the real appender so metadata lookup plans have realistic size.
    await f.pool.query("SELECT messaging_append_sync_change($1,$2::text[],NULL)", [f.schema, fixture.users.map((member) => member.userId)]);
    // A different related tutor has a real future policy deadline. The measured
    // selected conversation's sender stays eligible; deadline plans therefore
    // exercise affected memberships without changing its recovery assertions.
    await f.pool.query('UPDATE "user" SET banned=true,"banExpires"=clock_timestamp()+interval \'12 hours\' WHERE id=$1', [fixture.users[449].userId]);
    stage = "durable-write-samples";
    const durableWriteMs = await writeSamples();
    let queryCount = 0, trackingSync = true;
    const captured = new Map<string, Query>();
    const measured: Pick<Pool, "connect"> = { async connect() {
      const client = await f.pool.connect();
      return new Proxy(client, { get(target, key) {
        if (key === "query") return new Proxy(target.query, { apply(operation, _receiver, args) {
          queryCount++;
          const [sql, values] = args;
          if (trackingSync && typeof sql === "string" && Array.isArray(values)) {
            const name = sql.includes("FROM messaging_sync_change") ? "recipient journal page" : sql.includes("FROM messaging_sync_state") ? "recipient recovery head" : sql.includes('AS "recheckAt"') ? "indexed membership policy deadline" : sql.includes("SELECT c.id FROM conversation c WHERE c.id=ANY") ? "current authorized recovery identifiers" : null;
            if (name && !captured.has(name)) captured.set(name, { sql, values });
          }
          return Reflect.apply(operation, target, args);
        } });
        return key === "release" ? target.release.bind(target) : Reflect.get(target, key);
      } });
    } };
    const recovery = createMessagingRecovery(measured, { secret: randomUUID() }), views = createMessagingViews(measured);
    const api = createMessagingApi({ getService: async () => ({ actor: reader, repository, views, recovery }), trustedOrigins: () => [origin] });
    const request = (path: string, cursor?: string) => new Request(`${origin}${path}`, { headers: {
      "X-Messaging-Expected-User": fixture.reader.userId, "X-Messaging-Expected-Session": fixture.reader.sessionId,
      ...(cursor ? { [messagingSyncCursorHeader]: cursor } : {}),
    } });
    const call = async (cursor?: string) => { const response = await api.sync(request("/api/messaging/sync?limit=100", cursor)); assert.equal(response.status, 200); assert(response.headers.get("cache-control")?.includes("no-store")); const value: unknown = await response.json(); assert(isMessagingSyncResponse(value)); return value; };
    stage = "initial-boundary";
    const boundary = await call(); assert(boundary.requiresFullSync);
    const lastSequence = (await f.pool.query<{ sequence: string }>('SELECT ("nextMessageSequence"-1)::text AS sequence FROM conversation WHERE id=$1', [fixture.conversationId])).rows[0].sequence;
    stage = "durable-backlog";
    const backlogStarted = performance.now();
    for (let index = 0; index < 1000; index++) {
      await repository.sendMessage(sender, { conversationId: fixture.conversationId, body: "Synthetic missed-message backlog", clientMessageId: randomUUID() });
      if ((index + 1) % 250 === 0) console.log(JSON.stringify({ stage: "durable-backlog", committedMessages: index + 1 }));
    }
    const backlogWriteMs = performance.now() - backlogStarted;
    for (const table of ["user", "messaging_identity", "messaging_profile", "conversation", "conversation_participant", "message", "messaging_sync_state", "messaging_sync_change"]) await f.pool.query(`ANALYZE "${table}"`);
    stage = "recovery-latency-samples";
    const handlerMs: number[] = [], handlerQueries: number[] = [], factoryMs: number[] = [];
    for (let sample = 0; sample < 3; sample++) {
      let before = performance.now(); const queries = queryCount; const result = await call(boundary.nextCursor);
      handlerMs.push(performance.now() - before); handlerQueries.push(queryCount - queries); assert(result.hasMore && result.changes.length === 1);
      before = performance.now(); await recovery.read(reader, { cursor: boundary.nextCursor, limit: 100 }); factoryMs.push(performance.now() - before);
    }
    stage = "fixed-upper-recovery";
    const recoveryStarted = performance.now(); let cursor = boundary.nextCursor, pages = 0;
    for (;;) {
      const page = await call(cursor); assert(!page.requiresFullSync); pages++;
      assert(page.changes.length === 1 && page.changes[0].conversationId === fixture.conversationId);
      if (pages === 1) await repository.sendMessage(sender, { conversationId: fixture.conversationId, body: "Synthetic commit during fixed-boundary recovery" });
      cursor = page.nextCursor; if (!page.hasMore) break;
      assert(pages <= 10);
    }
    const incrementalRecoveryMs = performance.now() - recoveryStarted; assert.equal(pages, 10);
    const later = await call(cursor); assert(later.changes.length === 1 && !later.hasMore); cursor = later.nextCursor;
    assert.equal((await call(cursor)).changes.length, 0);
    stage = "concurrent-recovery";
    let active = 0, maxActive = 0;
    const concurrentStarted = performance.now();
    await Promise.all(Array.from({ length: 8 }, async () => {
      active++; maxActive = Math.max(maxActive, active);
      try { assert((await call(boundary.nextCursor)).hasMore); } finally { active--; }
    }));
    const concurrentMs = performance.now() - concurrentStarted;
    stage = "metadata-query-plans";
    const plans = [];
    for (const [name, query] of captured) {
      assert.doesNotMatch(query.sql, /\bmessage\b|\.body|\.subject|\.email|\.name/);
      plans.push(await explain(f.pool, name, query));
    }
    assert.equal(plans.length, 4);
    trackingSync = false;
    stage = "selected-history-recovery";
    const unreadBeforeHistory = await repository.getConversationUnreadCount(reader, fixture.conversationId);
    const historyStarted = performance.now(); let after = lastSequence, historyRequests = 0, recoveredMessages = 0;
    const seen = new Set<string>(); let retained: MessagingMessage[] = [];
    for (;;) {
      const response = await api.messages(request(`/api/messaging/conversations/${fixture.conversationId}/messages?afterSequence=${after}&limit=50`), fixture.conversationId);
      assert.equal(response.status, 200); const page = await response.json() as MessagingPage<MessagingMessage>; historyRequests++;
      for (const message of page.items) { assert(!seen.has(message.id)); seen.add(message.id); assert.equal(BigInt(message.sequence), BigInt(after) + 1n); after = message.sequence; recoveredMessages++; retained.push(message); }
      retained = retained.slice(-300); if (!page.nextCursor) break; assert(historyRequests <= 21);
    }
    const selectedHistoryMs = performance.now() - historyStarted;
    assert.equal(recoveredMessages, 1001); assert.equal(retained.length, 300);
    assert.equal(await repository.getConversationUnreadCount(reader, fixture.conversationId), unreadBeforeHistory);
    const storage = (await f.pool.query<{ heads: number; changes: number; headBytes: number; journalBytes: number; averageRecordBytes: number }>(`SELECT
      (SELECT count(*)::integer FROM messaging_sync_state) AS heads,(SELECT count(*)::integer FROM messaging_sync_change) AS changes,
      pg_total_relation_size('messaging_sync_state')::double precision AS "headBytes",pg_total_relation_size('messaging_sync_change')::double precision AS "journalBytes",
      (SELECT avg(pg_column_size(record))::double precision FROM messaging_sync_change record) AS "averageRecordBytes"`)).rows[0];
    await f.pool.query('UPDATE messaging_sync_change SET "createdAt"=clock_timestamp()-interval \'8 days\'');
    stage = "retention-query-plan";
    const cleanupSource = (await f.pool.query<{ body: string }>("SELECT prosrc AS body FROM pg_proc WHERE oid='messaging_cleanup_sync_changes(text,integer)'::regprocedure")).rows[0].body;
    const candidates = /FOR target_user IN EXECUTE pg_catalog\.format\(\s*'((?:[^']|'')*)', schema_name\) USING batch_size/.exec(cleanupSource);
    assert(candidates, "Measure the installed cleanup selector, not a separate approximation.");
    assert.match(f.schema, /^messaging_test_[a-f0-9]{32}$/);
    plans.push(await explain(f.pool, "installed bounded retention head selector", { sql: candidates[1].replaceAll("''", "'").replaceAll("%1$I", `"${f.schema}"`), values: [1000] }));
    stage = "retention-cleanup";
    const cleanupStarted = performance.now(); let cleanupCalls = 0, removed = 0, maximumDeletionBatch = 0;
    for (;;) {
      const batch = (await f.pool.query<{ removed: number }>("SELECT messaging_cleanup_sync_changes($1,1000) AS removed", [f.schema])).rows[0].removed;
      cleanupCalls++; removed += batch; maximumDeletionBatch = Math.max(maximumDeletionBatch, batch); assert(batch <= 1000);
      if (!batch) break; assert(cleanupCalls < 100);
    }
    const cleanupMs = performance.now() - cleanupStarted;
    assert.equal(removed, storage.changes); assert((await call(boundary.nextCursor)).requiresFullSync);
    const finalMessages = (await f.pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM message")).rows[0].count;
    assert.equal(finalMessages, 101061);
    const versions = (await f.pool.query<{ postgres: string; postgis: string }>("SELECT current_setting('server_version') AS postgres,(SELECT extversion FROM pg_extension WHERE extname='postgis') AS postgis")).rows[0];
    const report = {
      synthetic: true, productionCapacityClaim: false,
      environment: { platform: platform(), release: release(), node: process.version, cpu: cpus()[0]?.model, ...versions },
      initialDataset: counts, memberConversations: ownedConversations, seedMs, migrationMs,
      writeMillisecondsPerMessage: { legacy011: legacyWriteMs, durable012: durableWriteMs, samples: 3, messagesPerSample: 10 },
      backlog: { committedMessages: 1000, additionalDuringRecovery: 1, writeMs: backlogWriteMs },
      synchronization: { inProcessHandlerMs: handlerMs, handlerSqlQueries: handlerQueries, repositoryFactoryMs: factoryMs, pages, maximumPageRows: 100, incrementalRecoveryMs, concurrentRequests: 8, maximumConcurrentInProcessRequests: maxActive, concurrentMs, transport: "In-process Request/Response; trusted fixture session resolver plus actual PostgreSQL authentication/rate checks. No network or browser latency." },
      selectedHistory: { historyRequests, recoveredMessages, retainedBodies: retained.length, durationMs: selectedHistoryMs, unreadChangedByFetch: false },
      storage, retention: { cleanupCalls, removed, maximumDeletionBatch, cleanupMs, expiredCursorFullSync: true, actualMessagesPreserved: true },
      plans, totalMs: performance.now() - started,
    };
    await mkdir(resolve(root, "dist/messaging-recovery-benchmark"), { recursive: true });
    await writeFile(resolve(root, "dist/messaging-recovery-benchmark/results.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ ...report, plans: plans.map((plan) => ({ name: plan.name, planningMs: plan.planningMs, executionMs: plan.executionMs,
      indexes: [...new Set(plan.nodes.flatMap((node) => node.index ? [node.index] : []))],
      executedSequentialScans: plan.nodes.filter((node) => node.node === "Seq Scan" && (node.loops ?? 0) > 0).map((node) => node.relation),
    })) }));
  }, [{ name: "recovery benchmark database fixture", run: () => f.close() }]);
}

main().catch((error: unknown) => {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^(?:[0-9A-Z]{5}|ERR_ASSERTION)$/.test(error.code) ? error.code : "unclassified";
  console.error(JSON.stringify({ event: "recovery_benchmark_failed", stage, category: error instanceof Error ? error.name : "unknown", code }));
  process.exitCode = 1;
});
