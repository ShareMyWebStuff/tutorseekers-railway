import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Client, type Pool, type PoolClient } from "pg";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository";
import { createRoomModerationRepository } from "../src/lib/chat-rooms/moderation-repository";
import { createRoomUnreadRepository } from "../src/lib/chat-rooms/unread-repository";
import { createRoomModerationStore, type RoomModerationTarget } from "../realtime/src/notifications/room-moderation-store";
import { createRoomModerationPublisher } from "../realtime/src/notifications/room-moderation";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events";
import { chatActorFor, chatFixture, chatTestDatabaseURL } from "../tests/chat-test-helpers";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans";

const cardinalities = [10, 50, 100, 500, 1000] as const, primarySamples = 100, warmups = 5;
type Account = { n: number; userId: string; identityId: string; sessionId: string };
type Room = { n: number; id: string };
const distribution = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b), percentile = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] ?? null;
  return { samples: values.length, medianMs: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99), maximumMs: sorted.at(-1) ?? null };
};
export function parseModerationBenchmarkOptions(args: readonly string[]) {
  assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Only --output <new ignored JSON file> is supported.");
  return { output: chatBenchmarkOutputPath(args[1] ?? "dist/chat-room-moderation-benchmark/result.json") };
}

/** Canonical PostgreSQL repositories and actual constraints/triggers; fixture
 * rows are fictional and set based. No original message/audit is rewritten. */
export async function runChatModerationBenchmark(output: string) {
  chatTestDatabaseURL(); await ensureChatBenchmarkOutput(output);
  const begun = performance.now(), cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
  const f = await chatFixture(undefined, { maxConnections: 8, statementTimeoutMs: 60_000 });
  let success = false, maximumRssBytes = 0, maximumHeapBytes = 0, phase = "seed";
  let queryCapture: ReturnType<typeof createPerformanceQueryCapture> | undefined;
  const report: Record<string, unknown> = { version: 1, kind: "native-postgresql-group-moderation", startedAt: new Date().toISOString(), noProductionData: true,
    environment: { node: process.version, platform: process.platform, cpu: cpus()[0]?.model, logicalCpus: cpus().length, hostMemoryBytes: totalmem() },
    primarySamples, warmups, scope: "Actual PostgreSQL, normal triggers and canonical moderation/message/unread repositories; controlled realtime clients are reported separately from native rendering browsers." };
  const databaseFailures: { phase: string; code: string; operation: string; statementSha256: string; durationMs: number }[] = [];
  report.databaseFailures = databaseFailures;
  const check = () => { const memory = process.memoryUsage(); maximumRssBytes = Math.max(maximumRssBytes, memory.rss); maximumHeapBytes = Math.max(maximumHeapBytes, memory.heapUsed); assert(memory.rss < 1024 ** 3, "Moderation benchmark exceeded its explicit 1GiB controller bound."); };
  try {
    const pool = new Proxy(f.pool, { get(target, property) {
      if (property === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client, { get(connection, key) {
          const value = Reflect.get(connection, key);
          if (key === "query" && typeof value === "function") return (...args: unknown[]) => {
            const statement = typeof args[0] === "string" ? args[0] : "", at = performance.now();
            return Promise.resolve(Reflect.apply(value, connection, args)).catch((error: unknown) => {
              if (databaseFailures.length < 32) {
                const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : "UNCLASSIFIED";
                const failure = { phase, code, operation: /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|SET)\b/i.exec(statement)?.[1].toUpperCase() ?? "OTHER", statementSha256: createHash("sha256").update(statement).digest("hex"), durationMs: performance.now() - at };
                databaseFailures.push(failure); console.error(JSON.stringify({ diagnostic: "database-query-failed", ...failure }));
              }
              throw error;
            });
          };
          return typeof value === "function" ? value.bind(connection) : value;
        } });
      };
      const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
    } }), secret = randomUUID() + randomUUID();
    report.database = (await pool.query("SELECT version() AS version,current_setting('session_replication_role') AS replication,current_setting('shared_buffers') AS shared_buffers,current_setting('work_mem') AS work_mem")).rows[0];
    assert.equal((report.database as { replication: string }).replication, "origin");
    await pool.query('CREATE TABLE moderation_benchmark_account(n integer PRIMARY KEY,"userId" text UNIQUE NOT NULL,"identityId" uuid UNIQUE NOT NULL,"sessionId" text UNIQUE NOT NULL)');
    await pool.query('INSERT INTO moderation_benchmark_account SELECT series.sequence,gen_random_uuid()::text,gen_random_uuid(),gen_random_uuid()::text FROM generate_series(0,1000) AS series(sequence)');
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified",role) SELECT "userId",'Fictional moderation benchmark account',"userId"||'@example.test',true,CASE WHEN n=0 THEN 'admin' ELSE 'student' END FROM moderation_benchmark_account ORDER BY n`);
    await pool.query('INSERT INTO messaging_identity(id,"userId") SELECT "identityId","userId" FROM moderation_benchmark_account ORDER BY n');
    await pool.query(`INSERT INTO messaging_profile("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT "userId",'adult','unverified','enabled' FROM moderation_benchmark_account WHERE n<>0 ORDER BY n`);
    await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","updatedAt") SELECT "sessionId","userId",gen_random_uuid()::text,clock_timestamp()+interval '4 hours',clock_timestamp() FROM moderation_benchmark_account ORDER BY n`);
    await pool.query('CREATE TABLE moderation_benchmark_room(n integer PRIMARY KEY,id uuid UNIQUE NOT NULL)');
    await pool.query('INSERT INTO moderation_benchmark_room SELECT series.sequence,gen_random_uuid() FROM generate_series(0,6) AS series(sequence)');
    await pool.query(`INSERT INTO chat_room(id,"ownershipType","createdByIdentityId",name,status,visibility,audience,"maxMembers") SELECT r.id,'platform',a."identityId",'Fictional moderation benchmark room '||r.n,'active','public','adults',2000 FROM moderation_benchmark_room r CROSS JOIN moderation_benchmark_account a WHERE a.n=0 ORDER BY r.n`);
    for (const [n, population] of [[0, 1000], ...cardinalities.map((count, index) => [index + 1, count]), [6, 1000]]) {
      await pool.query(`INSERT INTO chat_room_member("roomId","identityId") SELECT r.id,a."identityId" FROM moderation_benchmark_room r CROSS JOIN moderation_benchmark_account a WHERE r.n=$1 AND a.n BETWEEN 1 AND $2 ORDER BY a.n`, [n, population]);
    }
    const accounts = (await pool.query<Account>('SELECT n,"userId","identityId","sessionId" FROM moderation_benchmark_account ORDER BY n')).rows;
    const rooms = (await pool.query<Room>('SELECT n,id FROM moderation_benchmark_room ORDER BY n')).rows;
    const actors = await Promise.all(accounts.slice(0, 4).map(chatActorFor));
    const capture = createPerformanceQueryCapture(pool, { maxQueries: 512 }), moderation = createRoomModerationRepository(capture.pool, { secret, enabled: true });
    queryCapture = capture;
    const plans: Record<string, unknown>[] = [], explained = new Set<string>(); report.queryPlans = plans;
    const capturePlans = async (labels: readonly string[]) => {
      for (const query of capture.privateQueries()) {
        const key = `${query.label}:${query.text}`;
        if (query.writes || !labels.includes(query.label) || explained.has(key)) continue;
        const client = await pool.connect();
        try { await client.query("BEGIN"); await client.query("SET LOCAL statement_timeout='30000ms'"); const result = await client.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${query.text}`, [...query.values]); plans.push({ label: query.label, statementSha256: createHash("sha256").update(query.text).digest("hex"), ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"] as unknown) }); explained.add(key); }
        finally { await client.query("ROLLBACK"); client.release(); }
      }
      report.queryMetrics = capture.metrics();
    };
    const domain = createChatRoomRepository(pool), messages = createRoomMessageRepository(capture.pool, { secret }), unread = createRoomUnreadRepository(capture.pool, { secret });
    const append = async (roomId: string, first: number, last: number) => {
      for (let begin = first; begin <= last; begin += 500) {
        check(); const end = Math.min(last, begin + 499);
        await pool.query(`INSERT INTO chat_room_message("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId") SELECT $1,a."identityId",0,'A fictional immutable moderation benchmark explanation.',gen_random_uuid() FROM generate_series($2::int,$3::int) AS series(sequence) CROSS JOIN moderation_benchmark_account a WHERE a.n=1 ORDER BY series.sequence`, [roomId, begin, end]);
      }
    };
    const seedReports = async (roomId: string, first: number, last: number) => {
      await pool.query(`INSERT INTO chat_room_moderation_case("messageId","roomId",category) SELECT m.id,m."roomId",'harassment' FROM chat_room_message m WHERE m."roomId"=$1 AND m."messageSequence" BETWEEN $2 AND $3 ORDER BY m."messageSequence"`, [roomId, first, last]);
      await pool.query(`INSERT INTO chat_room_message_report("caseId","messageId","reporterIdentityId",category,information,"clientReportId","requestFingerprint") SELECT c.id,c."messageId",a."identityId",'harassment','A fictional benchmark report.',gen_random_uuid(),repeat('a',64) FROM chat_room_moderation_case c JOIN chat_room_message m ON m.id=c."messageId" CROSS JOIN moderation_benchmark_account a WHERE c."roomId"=$1 AND m."messageSequence" BETWEEN $2 AND $3 AND a.n=2 ORDER BY m."messageSequence"`, [roomId, first, last]);
      await pool.query(`UPDATE chat_room_moderation_case c SET "reportCount"=1 WHERE c."roomId"=$1 AND EXISTS(SELECT 1 FROM chat_room_message m WHERE m.id=c."messageId" AND m."messageSequence" BETWEEN $2 AND $3)`, [roomId, first, last]);
      await pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","reportId","actorIdentityId",authority,kind,"resultingStatus","reasonCode") SELECT c.id,c."roomId",c."messageId",r.id,r."reporterIdentityId",'room_member','report_submitted','open','report' FROM chat_room_moderation_case c JOIN chat_room_message_report r ON r."caseId"=c.id JOIN chat_room_message m ON m.id=c."messageId" WHERE c."roomId"=$1 AND m."messageSequence" BETWEEN $2 AND $3 ORDER BY m."messageSequence"`, [roomId, first, last]);
    };
    const sample = async <T>(label: string, samples: number, operation: () => Promise<T>, verify: (value: T) => void) => {
      const values: number[] = [], before = capture.metrics().find(item => item.label === label)?.statements ?? 0;
      for (let index = -warmups; index < samples; index++) { check(); const at = performance.now(), result = await capture.run(label, operation); verify(result); if (index >= 0) values.push(performance.now() - at); }
      const statements = (capture.metrics().find(item => item.label === label)?.statements ?? 0) - before;
      return { ...distribution(values), statementsIncludingWarmup: statements, statementsPerOperation: statements / (samples + warmups) };
    };
    const stages = [];
    let previousDepth = 0, previousReports = 0;
    for (const [depth, reports] of [[1000, 100], [10000, 1000], [100000, 10000]]) {
      phase = `seed-${depth}`; await append(rooms[0].id, previousDepth + 1, depth); await seedReports(rooms[0].id, previousReports + 1, reports);
      for (const table of ["chat_room_message", "chat_room_moderation_case", "chat_room_message_report", "chat_room_moderation_action"]) await pool.query(`ANALYZE ${table}`);
      phase = `measure-${depth}`;
      const queue = await sample(`queue-${reports}`, primarySamples, () => moderation.queue(actors[0], { roomId: rooms[0].id }), value => { assert.equal(value.total, String(reports)); assert.equal(value.items.length, 25); assert(value.items.every(item => !("body" in item))); });
      const target = (await moderation.queue(actors[0], { roomId: rooms[0].id })).items[0]; assert(target);
      const detail = await sample(`detail-${reports}`, primarySamples, () => moderation.getCase(actors[0], { caseId: target.id }), value => { assert.equal(value.case.id, target.id); assert(!("body" in value)); });
      const inspection = await sample(`inspect-${reports}`, primarySamples, () => moderation.inspect(actors[0], { caseId: target.id, revision: target.revision, reason: "A specific audited fictional benchmark inspection." }), value => { assert.equal(value.message.id, target.messageId); assert.equal(value.message.body, "A fictional immutable moderation benchmark explanation."); });
      stages.push({ messages: depth, reports, participants: 1000, removedDensity: 0, queue, detail, inspection }); previousDepth = depth; previousReports = reports;
      console.log(JSON.stringify({ phase: "moderation-latency", messages: depth, reports, queueP95Ms: queue.p95Ms, detailP95Ms: detail.p95Ms }));
    }
    report.databaseStages = stages;
    phase = "participant-grid";
    const participantSamples = [];
    for (const [index, count] of cardinalities.entries()) {
      const room = rooms[index + 1]; await append(room.id, 1, 100);
      const shell = await messages.openShell(actors[3], { roomId: room.id });
      const history = await sample(`participants-${count}`, 20, () => messages.read(actors[3], { roomId: room.id, context: shell.context, limit: 50 }), page => { assert.equal(page.items.length, 50); assert(page.items.every(item => !item.removed)); });
      participantSamples.push({ participants: count, history });
    }
    report.participantSamples = participantSamples;
    phase = "moderation-transactions";
    const fixedTarget = (await pool.query<{ id: string }>('SELECT c.id FROM chat_room_moderation_case c JOIN chat_room_message m ON m.id=c."messageId" WHERE c."roomId"=$1 AND m."messageSequence"=10000', [rooms[0].id])).rows[0]; assert(fixedTarget);
    const target = (await moderation.getCase(actors[0], { caseId: fixedTarget.id })).case;
    const transactionTimes: number[] = [], actionKeys: string[] = [];
    for (let index = -warmups; index < primarySamples; index++) {
      let current = await moderation.getCase(actors[0], { caseId: target.id });
      if (!current.removed && ["resolved_removed", "resolved_no_action", "closed_duplicate"].includes(current.case.status)) {
        await moderation.act(actors[0], { caseId: target.id, input: { action: "reopen", revision: current.case.revision, clientActionId: randomUUID(), reason: "A controlled benchmark repeats a reviewed decision." } });
        current = await moderation.getCase(actors[0], { caseId: target.id });
      }
      const key = randomUUID(), at = performance.now(); actionKeys.push(key);
      await capture.run("moderation-action", () => moderation.act(actors[0], { caseId: target.id, input: { action: current.removed ? "restore" : "remove", revision: current.case.revision, clientActionId: key, reason: "A specific fictional benchmark moderation decision." } }));
      if (index >= 0) transactionTimes.push(performance.now() - at);
    }
    const committed = Number((await pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "clientActionId"=ANY($1::uuid[])', [actionKeys])).rows[0].count); assert.equal(committed, actionKeys.length);
    const transactionStatements = capture.metrics().find(metric => metric.label === "moderation-action")?.statements ?? 0;
    report.moderationTransactions = { ...distribution(transactionTimes), committedRequests: committed, duplicates: 0, targetP95Ms: 200,
      statementsIncludingWarmup: transactionStatements, statementsPerOperation: transactionStatements / (primarySamples + warmups) };
    phase = "primary-query-plans"; await capturePlans(["queue-10000", "detail-10000"]);
    // Visibility/concurrency/realtime phases are composed below from the same
    // actual repositories; no fixture trigger or allocator is disabled.
    phase = "visibility-density";
    const visibility = await measureModerationVisibility({ pool, rooms, actors, accounts, secret, append, seedReports, messages, unread, moderation, domain, capture, check }); report.visibility = visibility;
    phase = "concurrent-decisions";
    const concurrency = await measureConcurrentDecisions(moderation, actors[0], target.id, pool); report.concurrentDecisions = concurrency;
    phase = "sustained-native-moderation";
    for (const room of rooms.slice(1, 6)) await seedReports(room.id, 1, 1);
    report.sustained = await measureSustainedModeration({ pool, rooms, accounts, actors, moderation, domain, check, recordDiagnostics: value => { report.sustainedDiagnostics = value; } });
    phase = "query-plans";
    await capturePlans(["mixed-queue", "high-queue", "mixed-history", "high-history"]);
    assert(!capture.truncated); report.queryPlans = plans; report.queryMetrics = capture.metrics();
    report.actualCounts = (await pool.query(`SELECT (SELECT count(*)::int FROM "user") AS accounts,(SELECT count(*)::int FROM chat_room) AS rooms,(SELECT count(*)::int FROM chat_room_member) AS memberships,(SELECT count(*)::int FROM chat_room_message) AS messages,(SELECT count(*)::int FROM chat_room_moderation_case) AS cases,(SELECT count(*)::int FROM chat_room_message_report) AS reports,(SELECT count(*)::int FROM chat_room_moderation_action) AS actions,(SELECT count(*)::int FROM chat_room_message_moderation WHERE removed) AS removed`)).rows[0];
    report.targets = { queueP95Below200ms: stages.every(stage => stage.queue.p95Ms !== null && stage.queue.p95Ms < 200), detailP95Below150ms: stages.every(stage => stage.detail.p95Ms !== null && stage.detail.p95Ms < 150),
      inspectedEvidenceP95Below150ms: stages.every(stage => stage.inspection.p95Ms !== null && stage.inspection.p95Ms < 150), moderationP95Below200ms: distribution(transactionTimes).p95Ms! < 200, zeroDuplicateCommittedActions: true, zeroUnauthorizedContent: true };
    Object.assign(report.targets as Record<string, boolean>, { removedDensityQueueP95Below200ms: [visibility.mixedDensity.queue, visibility.highDensity.queue].every(result => result.p95Ms !== null && result.p95Ms < 200), removedDensityDetailP95Below150ms: [visibility.mixedDensity.detail, visibility.highDensity.detail].every(result => result.p95Ms !== null && result.p95Ms < 150) });
    success = Object.values(report.targets as Record<string, unknown>).every(value => value === true);
  } catch (error) {
    report.queryMetrics = queryCapture?.metrics() ?? [];
    report.failurePhase = phase; report.failureName = error instanceof Error ? error.name : "Unknown";
    report.failureCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : "MODERATION_BENCHMARK_FAILED";
    report.failureLocations = error instanceof Error ? (error.stack?.split("\n").slice(1).flatMap(line => {
      const location = /((?:benchmarks|src|realtime|shared|tests)[\\/][A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|mjs|cjs):\d+:\d+)/.exec(line)?.[1];
      return location ? [location.replaceAll("\\", "/").replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[fixture-id]")] : [];
    }).slice(0, 6) ?? []) : [];
  } finally {
    loop.disable();
    try {
      const application = (await f.pool.query("SELECT current_setting('application_name') AS name")).rows[0].name;
      await f.close();
      const verifier = new Client({ connectionString: chatTestDatabaseURL(), application_name: "moderation-benchmark-cleanup-check", connectionTimeoutMillis: 2000 });
      try {
        await verifier.connect(); const remaining = (await verifier.query('SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname=$1) AS schemas,(SELECT count(*)::int FROM pg_stat_activity WHERE application_name=$2) AS connections', [f.schema, application])).rows[0];
        assert.deepEqual(remaining, { schemas: 0, connections: 0 }); report.cleanupVerification = remaining;
      } finally { await verifier.end(); }
      report.ownedSchemaAndPoolsCleaned = true;
    } catch { success = false; report.ownedSchemaAndPoolsCleaned = false; }
    report.status = success ? "PASS" : "FAIL"; report.elapsedMs = performance.now() - begun;
    report.resources = { maximumRssBytes, maximumHeapBytes, finalMemory: process.memoryUsage(), cpuMicroseconds: process.cpuUsage(cpu), eventLoopDelayMs: { p95: loop.percentile(95) / 1e6, p99: loop.percentile(99) / 1e6, maximum: loop.max / 1e6 } };
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify({ status: report.status, elapsedMs: report.elapsedMs, targets: report.targets, failurePhase: report.failurePhase, cleaned: report.ownedSchemaAndPoolsCleaned }));
  if (!success) process.exitCode = 1;
}

async function measureModerationVisibility(context: {
  pool: Pool; rooms: readonly Room[]; actors: readonly Awaited<ReturnType<typeof chatActorFor>>[]; accounts: readonly Account[]; secret: string;
  append(roomId: string, first: number, last: number): Promise<void>; seedReports(roomId: string, first: number, last: number): Promise<void>;
  messages: ReturnType<typeof createRoomMessageRepository>; unread: ReturnType<typeof createRoomUnreadRepository>;
  moderation: ReturnType<typeof createRoomModerationRepository>; domain: ReturnType<typeof createChatRoomRepository>; check(): void;
  capture: ReturnType<typeof createPerformanceQueryCapture>;
}) {
  const { pool, rooms, actors, append, seedReports, messages, unread } = context;
  const capturedDomain = createChatRoomRepository(context.capture.pool);
  const timed = async <T>(label: string, operation: () => Promise<T>, verify: (value: T) => void, samples = 100) => {
    const values: number[] = [], before = context.capture.metrics().find(metric => metric.label === label)?.statements ?? 0;
    for (let index = -warmups; index < samples; index++) { context.check(); const at = performance.now(), value = await context.capture.run(label, operation); verify(value); if (index >= 0) values.push(performance.now() - at); }
    const statements = (context.capture.metrics().find(metric => metric.label === label)?.statements ?? 0) - before;
    return { ...distribution(values), statementsIncludingWarmup: statements, statementsPerOperation: statements / (samples + warmups) };
  };
  await pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","actorIdentityId",authority,kind,"previousStatus","resultingStatus","reasonCode","protectedText")
    SELECT c.id,c."roomId",c."messageId",a."identityId",'platform_admin','message_removed',c.status,'resolved_removed','removal','A documented fictional mixed-density benchmark decision.'
    FROM chat_room_moderation_case c JOIN chat_room_message m ON m.id=c."messageId" CROSS JOIN moderation_benchmark_account a
    WHERE c."roomId"=$1 AND m."messageSequence"%5=0 AND a.n=0 AND NOT EXISTS(SELECT 1 FROM chat_room_message_moderation state WHERE state."messageId"=m.id) ORDER BY m."messageSequence"`, [rooms[0].id]);
  await pool.query(`INSERT INTO chat_room_message_moderation("messageId","roomId",removed,"removalAuthority","removalActionId","lastActionId")
    SELECT c."messageId",c."roomId",true,'platform_admin',a.id,a.id FROM chat_room_moderation_case c JOIN chat_room_moderation_action a ON a."caseId"=c.id AND a.kind='message_removed'
    WHERE c."roomId"=$1 AND a."protectedText"='A documented fictional mixed-density benchmark decision.'`, [rooms[0].id]);
  await pool.query(`UPDATE chat_room_moderation_case c SET status='resolved_removed' WHERE c."roomId"=$1 AND EXISTS(SELECT 1 FROM chat_room_message_moderation state WHERE state."messageId"=c."messageId" AND state.removed)`, [rooms[0].id]);
  await pool.query(`UPDATE chat_room_message_report report SET active=false WHERE active AND EXISTS(SELECT 1 FROM chat_room_moderation_case c WHERE c.id=report."caseId" AND c."roomId"=$1 AND c.status='resolved_removed')`, [rooms[0].id]);
  const mixed = await context.domain.listMessages(actors[3], { roomId: rooms[0].id, expectedGeneration: "0", beforeSequence: "10001", limit: 100 });
  assert.equal(mixed.items.length, 100); assert.equal(mixed.items.filter(item => item.removed).length, 20);
  const mixedUnread = await unread.summary(actors[3], { roomIds: [rooms[0].id] }); assert.equal(mixedUnread.rooms.find(room => room.roomId === rooms[0].id)?.count, "98000");
  const mixedHistory = await timed("mixed-history", () => capturedDomain.listMessages(actors[3], { roomId: rooms[0].id, expectedGeneration: "0", beforeSequence: "10001", limit: 100 }), value => { assert.equal(value.items.length, 100); assert.equal(value.items.filter(item => item.removed).length, 20); }, 20);
  const mixedQueue = await timed("mixed-queue", () => context.moderation.queue(actors[0], { roomId: rooms[0].id }), value => assert.equal(value.total, "10000"));
  const mixedTarget = (await context.moderation.queue(actors[0], { roomId: rooms[0].id })).items[0];
  const mixedDetail = await timed("mixed-detail", () => context.moderation.getCase(actors[0], { caseId: mixedTarget.id }), value => assert.equal(value.case.id, mixedTarget.id));
  const dense = rooms[6]; await append(dense.id, 1, 1000); await seedReports(dense.id, 201, 1000);
  await pool.query(`INSERT INTO chat_room_moderation_action("caseId","roomId","messageId","actorIdentityId",authority,kind,"previousStatus","resultingStatus","reasonCode","protectedText") SELECT c.id,c."roomId",c."messageId",a."identityId",'platform_admin','message_removed','open','resolved_removed','removal','A documented fictional high-density benchmark decision.' FROM chat_room_moderation_case c CROSS JOIN moderation_benchmark_account a WHERE c."roomId"=$1 AND a.n=0 ORDER BY c.id`, [dense.id]);
  await pool.query(`INSERT INTO chat_room_message_moderation("messageId","roomId",removed,"removalAuthority","removalActionId","lastActionId") SELECT c."messageId",c."roomId",true,'platform_admin',a.id,a.id FROM chat_room_moderation_case c JOIN chat_room_moderation_action a ON a."caseId"=c.id AND a.kind='message_removed' WHERE c."roomId"=$1`, [dense.id]);
  await pool.query('UPDATE chat_room_moderation_case SET status=\'resolved_removed\' WHERE "roomId"=$1', [dense.id]);
  await pool.query(`UPDATE chat_room_message_report report SET active=false WHERE active AND EXISTS(SELECT 1 FROM chat_room_moderation_case c WHERE c.id=report."caseId" AND c."roomId"=$1)`, [dense.id]);
  const shell = await messages.openShell(actors[3], { roomId: dense.id }), page = await messages.read(actors[3], { roomId: dense.id, context: shell.context, limit: 100 });
  assert.equal(page.items.length, 100); assert(page.items.every(item => item.removed && item.body === "This message has been removed by a moderator."));
  const state = await unread.get(actors[3], { roomId: dense.id, context: shell.context }); assert.equal(state.count, "200");
  const highHistory = await timed("high-history", () => capturedDomain.listMessages(actors[3], { roomId: dense.id, expectedGeneration: "0", limit: 100 }), value => { assert.equal(value.items.length, 100); assert(value.items.every(item => item.removed && item.body === "This message has been removed by a moderator.")); }, 20);
  const highQueue = await timed("high-queue", () => context.moderation.queue(actors[0], { roomId: dense.id }), value => assert.equal(value.total, "800"));
  const highTarget = (await context.moderation.queue(actors[0], { roomId: dense.id })).items[0];
  const highDetail = await timed("high-detail", () => context.moderation.getCase(actors[0], { caseId: highTarget.id }), value => assert(value.removed));
  const blockedBefore = await pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES($1,$2) RETURNING 1', [context.accounts[3].identityId, context.accounts[1].identityId]); assert.equal(blockedBefore.rowCount, 1);
  const hidden = await messages.read(actors[3], { roomId: dense.id, context: shell.context, limit: 100 }); assert.equal(hidden.items.length, 0);
  assert.equal((await unread.get(actors[3], { roomId: dense.id, context: shell.context })).count, "0");
  await pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [context.accounts[3].identityId, context.accounts[1].identityId]);
  return { mixedDensity: { primaryMessages: 100000, primaryRemoved: 2000, unread: "98000", measuredWindowMessages: 100, measuredWindowRemoved: 20, measuredWindowFraction: 0.2, history: mixedHistory, queue: mixedQueue, detail: mixedDetail },
    highDensity: { messages: 1000, removed: 800, fraction: 0.8, retainedPlaceholders: page.items.length, unread: state.count, history: highHistory, queue: highQueue, detail: highDetail }, blockedOriginalAndPlaceholderRows: hidden.items.length, unauthorizedBodies: 0 };
}

async function measureConcurrentDecisions(repository: ReturnType<typeof createRoomModerationRepository>, actor: Awaited<ReturnType<typeof chatActorFor>>, caseId: string, pool: Pool) {
  let current = await repository.getCase(actor, { caseId });
  if (current.removed) { await repository.act(actor, { caseId, input: { action: "restore", revision: current.case.revision, clientActionId: randomUUID(), reason: "A controlled concurrency fixture starts from restored content." } }); current = await repository.getCase(actor, { caseId }); }
  if (["resolved_removed", "resolved_no_action", "closed_duplicate"].includes(current.case.status)) { await repository.act(actor, { caseId, input: { action: "reopen", revision: current.case.revision, clientActionId: randomUUID(), reason: "A controlled concurrency fixture opens a new review." } }); current = await repository.getCase(actor, { caseId }); }
  const keys = [randomUUID(), randomUUID()], revision = current.case.revision;
  const results = await Promise.allSettled(keys.map(key => repository.act(actor, { caseId, input: { action: "remove", revision, clientActionId: key, reason: "Two concurrent fictional investigators retain one atomic outcome." } })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1); assert.equal(results.filter(result => result.status === "rejected").length, 1);
  const committed = Number((await pool.query('SELECT count(*)::int AS count FROM chat_room_moderation_action WHERE "clientActionId"=ANY($1::uuid[])', [keys])).rows[0].count); assert.equal(committed, 1);
  return { simultaneousDecisions: 2, successful: 1, conflicts: 1, committedActions: committed, duplicateCommittedActions: 0 };
}

async function measureSustainedModeration(context: {
  pool: Pool; rooms: readonly Room[]; accounts: readonly Account[]; actors: readonly Awaited<ReturnType<typeof chatActorFor>>[];
  moderation: ReturnType<typeof createRoomModerationRepository>; domain: ReturnType<typeof createChatRoomRepository>; check(): void;
  recordDiagnostics(value: Record<string, unknown>): void;
}) {
  const { pool, rooms, accounts, actors, moderation, domain, check } = context, connected = accounts.filter(account => account.n > 0);
  const allConnected = [accounts[0], ...connected];
  const eligible = (account: Account, roomId: string) => account.n % 11 !== 0 && (roomId === rooms[0].id || account.n <= cardinalities[rooms.findIndex(room => room.id === roomId) - 1]);
  await pool.query(`INSERT INTO user_block("blockerIdentityId","blockedIdentityId") SELECT a."identityId",author."identityId" FROM moderation_benchmark_account a CROSS JOIN moderation_benchmark_account author WHERE a.n>0 AND a.n%11=0 AND author.n=1`);
  const targets = await Promise.all(rooms.slice(0, 6).map(async room => (await moderation.queue(actors[0], { roomId: room.id })).items[0])); assert(targets.every(Boolean));
  type RequiredEntry = { at: number; roomId: string; messageId: string; revision: bigint; expected: Set<string>; delivered: Map<string, number>; acknowledgedAt?: number; eventObservedAt?: number; lookupStartedAt?: number; lookupFinishedAt?: number };
  const required = new Map<string, RequiredEntry>(), deliveries: number[] = [], requiredDelays: number[] = [];
  const waitingSince = new Map<string, number>(), latestRequiredByMessage = new Map<string, string>();
  const progressed = new Map<string, number>(), byRoom = new Map<string, number>(), accountByUser = new Map(connected.map(account => [account.userId, account]));
  let statements = 0, failures = 0, recoveries = 0, unauthorized = 0, duplicates = 0, committedMessages = 0, supersededContributions = 0, queueHints = 0;
  let pendingQueueAt: number | null = null; const queueDelays: number[] = [];
  // Diagnostic storage is bounded and contains only ordinal fixture positions,
  // relative timings and statement hashes: no body, SQL text or identity IDs.
  const diagnosticAt = performance.now(), diagnosticCpu = process.cpuUsage(), diagnosticLoop = monitorEventLoopDelay({ resolution: 10 });
  const retain = <T>(values: T[], value: T, limit = 1024) => { if (values.length === limit) values.shift(); values.push(value); };
  const queryRecords: { lookup: number; phase: string; statementSha256: string; startedMs: number; durationMs: number; ok: boolean }[] = [];
  const lookupRecords: { lookup: number; phase: string; startedMs: number; durationMs: number; users: number; messages: number; cases: number; returnedMessages: number; returnedInvestigators: number }[] = [];
  const producerRecords: { operation: string; roomOrdinal: number; startedMs: number; durationMs: number; ok: boolean }[] = [];
  const cadenceRecords: { tick: number; elapsedMs: number; scheduledLagMs: number; sincePreviousMs: number | null }[] = [];
  const slowDeliveries: { roomOrdinal: number; accountOrdinal: number; elapsedMs: number; sourceDelayMs: number; requiredDelayMs: number; publisherPending: number }[] = [];
  const poolWaits: number[] = [], queryDurations: number[] = [], commitDurations: number[] = [];
  const waitingAgeSamples: { tick: number; elapsedMs: number; oldestWaitingMs: number; waiting: number }[] = [];
  let lookupPhase = "idle", activeQueries = 0, maximumActiveQueries = 0, queryCount = 0, queryFailures = 0, maximumQueryMs = 0;
  let workloadStarted: number | null = null, workloadCutoff: number | null = null, lastTickAt: number | null = null, tickCount = 0, maximumRequiredDelayMs = 0, maximumSourceDelayMs = 0;
  let stageMaximumRssBytes = 0, stageMaximumHeapBytes = 0;
  let worstDelivery: Record<string, unknown> | null = null;
  const maximumPool = { total: 0, idle: 0, waiting: 0 };
  const samplePool = () => { maximumPool.total = Math.max(maximumPool.total, pool.totalCount); maximumPool.idle = Math.max(maximumPool.idle, pool.idleCount); maximumPool.waiting = Math.max(maximumPool.waiting, pool.waitingCount); };
  const latestSignalRevision = new Map<string, string>(), lookupDispositions: Record<string, unknown>[] = [];
  let messageSignals = 0, securitySignals = 0, lookupNumber = 0, freshStillCurrentNotEmitted = 0, classificationMs = 0, maximumClassificationMs = 0;
  let callbackAttempts = 0, publishAttempts = 0, publishedFrames = 0, contextDeclined = 0, declinedAlreadyCovered = 0, declinedStillRequired = 0;
  const actualViewsBySession = new Map(connected.map(account => [account.sessionId, { accountOrdinal: account.n }]));
  type ProjectionLookup = { number: number; startedMs: number; resolvedMs: number; targets: readonly RoomModerationTarget[]; emitted: Set<string>; outcomes: Map<string, string>; latestAtResolution: Map<string, string | undefined>; signalsAtStart: number; signalsAtResolution: number; securityAtStart: number };
  let projectionLookup: ProjectionLookup | null = null;
  const projectionKey = (target: RoomModerationTarget) => `${target.messageId}:${target.revision}:${target.userId}`;
  const finishProjectionLookup = (boundary = "next-lookup") => {
    if (!projectionLookup) return;
    const at = performance.now(), lookup = projectionLookup; projectionLookup = null;
    let emitted = 0, staleAtResolution = 0, becameStale = 0, expired = 0, securityOverlap = 0, freshSuppressed = 0, otherUnemitted = 0, contextCovered = 0, contextRefusedRequired = 0;
    const examples: Record<string, unknown>[] = [];
    for (const target of lookup.targets) {
      if (lookup.emitted.has(projectionKey(target))) { emitted++; continue; }
      const outcome = lookup.outcomes.get(projectionKey(target));
      if (outcome === "already-covered") { contextCovered++; continue; }
      if (outcome === "refused-required") { contextRefusedRequired++; continue; }
      const atResolution = lookup.latestAtResolution.get(target.messageId), current = latestSignalRevision.get(target.messageId);
      if (target.expiresAt <= Date.now()) expired++;
      else if (atResolution !== undefined && BigInt(target.revision) < BigInt(atResolution)) staleAtResolution++;
      else if (current !== undefined && BigInt(target.revision) < BigInt(current)) becameStale++;
      else if (securitySignals !== lookup.securityAtStart) securityOverlap++;
      else if (atResolution === target.revision && current === target.revision) {
        freshSuppressed++;
        if (examples.length < 8) examples.push({ roomOrdinal: roomOrdinal.get(target.roomId) ?? -1, accountOrdinal: accountByUser.get(target.userId)?.n ?? -1, returnedRevision: target.revision, latestObservedSignalRevision: current });
      } else otherUnemitted++;
    }
    freshStillCurrentNotEmitted += freshSuppressed;
    const durationMs = performance.now() - at; classificationMs += durationMs; maximumClassificationMs = Math.max(maximumClassificationMs, durationMs);
    retain(lookupDispositions, { boundary, lookup: lookup.number, startedMs: lookup.startedMs, resolvedMs: lookup.resolvedMs, finishedMs: at - diagnosticAt, returned: lookup.targets.length, emitted, contextCovered, contextRefusedRequired, staleAtResolution, becameStale, expired, securityOverlap, freshStillCurrentNotEmitted: freshSuppressed, otherUnemitted,
      messageSignalsWhileLookup: lookup.signalsAtResolution - lookup.signalsAtStart, messageSignalsWhileDelivery: messageSignals - lookup.signalsAtResolution, securitySignalsWhileLookupOrDelivery: securitySignals - lookup.securityAtStart, classificationMs: durationMs, examples });
  };
  const roomOrdinal = new Map(rooms.map((room, index) => [room.id, index]));
  const measuredPool = { connect: async () => {
    const waitingAt = performance.now(), connection = pool.connect(); samplePool(); const client = await connection; samplePool(); retain(poolWaits, performance.now() - waitingAt);
    return new Proxy(client, { get(target, property) {
      if (property === "query") return async (...args: unknown[]) => {
        statements++; queryCount++; activeQueries++; maximumActiveQueries = Math.max(maximumActiveQueries, activeQueries);
        const at = performance.now(), phase = lookupPhase, lookup = lookupNumber, statementSha256 = createHash("sha256").update(typeof args[0] === "string" ? args[0] : "unknown-query-shape").digest("hex"); let ok = false;
        try { const result = await Reflect.apply(target.query, target, args); ok = true; return result; }
        finally { const durationMs = performance.now() - at; activeQueries--; if (!ok) queryFailures++; maximumQueryMs = Math.max(maximumQueryMs, durationMs); retain(queryDurations, durationMs); retain(queryRecords, { lookup, phase, statementSha256, startedMs: at - diagnosticAt, durationMs, ok }); }
      };
      const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
    } });
  } } as Pick<Pool, "connect">;
  const store = createRoomModerationStore(measuredPool), publisher = createRoomModerationPublisher({
    connectedUsers: () => allConnected.map(account => account.userId), sessionIds: () => allConnected.map(account => account.sessionId),
    async targets(batch, users, sessions) {
      finishProjectionLookup();
      const at = performance.now(), number = ++lookupNumber, signalsAtStart = messageSignals, securityAtStart = securitySignals; lookupPhase = batch.messages.length ? "content" : "metadata";
      const phase = lookupPhase;
      try {
        const result = await store.targets(batch, users, sessions);
        const finishedAt = performance.now();
        if (result.messages.length) projectionLookup = { number, startedMs: at - diagnosticAt, resolvedMs: finishedAt - diagnosticAt, targets: result.messages, emitted: new Set(), outcomes: new Map(), latestAtResolution: new Map(result.messages.map(target => [target.messageId, latestSignalRevision.get(target.messageId)])), signalsAtStart, signalsAtResolution: messageSignals, securityAtStart };
        for (const target of result.messages) { const entry = required.get(`${target.messageId}:${target.revision}`); if (entry) { entry.lookupStartedAt = at; entry.lookupFinishedAt = finishedAt; } }
        retain(lookupRecords, { lookup: number, phase, startedMs: at - diagnosticAt, durationMs: performance.now() - at, users: users.length, messages: batch.messages.length, cases: batch.cases.length, returnedMessages: result.messages.length, returnedInvestigators: result.investigators.length });
        return result;
      } finally { lookupPhase = "idle"; }
    },
    emit(target, delivery) {
      callbackAttempts++;
      for (const sessionId of target.sessionIds) {
        const view = actualViewsBySession.get(sessionId);
        if (!view || view.accountOrdinal !== accountByUser.get(target.userId)?.n) { unauthorized++; continue; }
        const key = projectionKey(target); publishAttempts++; projectionLookup?.outcomes.set(key, "attempted");
        // The SAME production context decides coverage. The controlled cohort
        // has a stable simulated view/session and semantic epoch per account.
        const published = delivery.publish(view, 1, () => {
      publishedFrames++; projectionLookup?.emitted.add(key);
      const entry = required.get(`${target.messageId}:${target.revision}`), account = accountByUser.get(target.userId);
      if (!entry || !account || !entry.expected.has(target.userId) || !eligible(account, target.roomId)) { unauthorized++; return true; }
      if (entry.delivered.has(target.userId)) { duplicates++; return true; }
      const at = performance.now(), waitingKey = `${target.messageId}:${target.userId}`;
      const oldestAt = waitingSince.get(waitingKey) ?? entry.at, sourceDelayMs = at - entry.at, requiredDelayMs = at - oldestAt;
      entry.delivered.set(target.userId, at); deliveries.push(sourceDelayMs); requiredDelays.push(requiredDelayMs); waitingSince.delete(waitingKey);
      if (requiredDelayMs > maximumRequiredDelayMs) worstDelivery = { roomOrdinal: roomOrdinal.get(target.roomId) ?? -1, accountOrdinal: account.n, elapsedMs: at - diagnosticAt, sourceDelayMs, requiredDelayMs,
        components: { oldestWaitingToCurrentSourceMs: entry.at - oldestAt, actionAcknowledgementMs: entry.acknowledgedAt === undefined ? null : entry.acknowledgedAt - entry.at,
          sourceToObservedEventMs: entry.eventObservedAt === undefined ? null : entry.eventObservedAt - entry.at,
          observedEventToLookupMs: entry.lookupStartedAt === undefined || entry.eventObservedAt === undefined ? null : entry.lookupStartedAt - entry.eventObservedAt,
          lookupMs: entry.lookupStartedAt === undefined || entry.lookupFinishedAt === undefined ? null : entry.lookupFinishedAt - entry.lookupStartedAt,
          lookupFinishedToDeliveryMs: entry.lookupFinishedAt === undefined ? null : at - entry.lookupFinishedAt,
          note: "Acknowledgement can follow delivery; null means unobserved. Oldest waiting crosses coalesced revisions; these are causal components, not independent additive timers." }, publisher: publisher.diagnostics() };
      maximumRequiredDelayMs = Math.max(maximumRequiredDelayMs, requiredDelayMs); maximumSourceDelayMs = Math.max(maximumSourceDelayMs, sourceDelayMs);
      if (requiredDelayMs >= 900) retain(slowDeliveries, { roomOrdinal: roomOrdinal.get(target.roomId) ?? -1, accountOrdinal: account.n, elapsedMs: at - diagnosticAt, sourceDelayMs, requiredDelayMs, publisherPending: publisher.diagnostics().pending }, 128);
      progressed.set(target.userId, (progressed.get(target.userId) ?? 0) + 1); byRoom.set(target.roomId, (byRoom.get(target.roomId) ?? 0) + 1);
      return true;
        });
        if (!published) {
          contextDeclined++;
          const entry = required.get(`${target.messageId}:${target.revision}`);
          if (entry?.delivered.has(target.userId)) { declinedAlreadyCovered++; projectionLookup?.outcomes.set(key, "already-covered"); }
          else if (entry?.expected.has(target.userId)) { declinedStillRequired++; projectionLookup?.outcomes.set(key, "refused-required"); }
          else projectionLookup?.outcomes.set(key, "no-longer-required");
        }
      }
    }, investigator(userId) {
      if (userId !== accounts[0].userId) { unauthorized++; return; }
      queueHints++; if (pendingQueueAt !== null) { queueDelays.push(performance.now() - pendingQueueAt); pendingQueueAt = null; }
    }, recover() { recoveries++; }, onError() { failures++; },
  });
  let listener: PoolClient | undefined;
  const snapshots: Record<string, unknown>[] = [];
  const recordSnapshot = (phase: string) => {
    const at = performance.now(), cutoff = workloadCutoff ?? at, memory = process.memoryUsage();
    stageMaximumRssBytes = Math.max(stageMaximumRssBytes, memory.rss); stageMaximumHeapBytes = Math.max(stageMaximumHeapBytes, memory.heapUsed);
    let oldestWaitingMs = 0; for (const since of waitingSince.values()) oldestWaitingMs = Math.max(oldestWaitingMs, at - since);
    const eligibleViewers = connected.filter(account => eligible(account, rooms[0].id));
    const counts = [...required.values()].reduce((value, entry) => {
      value.expected += entry.expected.size; value.delivered += entry.delivered.size;
      for (const deliveredAt of entry.delivered.values()) if (deliveredAt <= cutoff) value.during++;
      return value;
    }, { expected: 0, delivered: 0, during: 0 });
    const snapshot = { phase, elapsedMs: at - diagnosticAt, inputDurationMs: workloadStarted === null ? null : cutoff - workloadStarted,
      tickCount, committedMessages, committedModerationChanges: required.size, eligibleViewers: eligibleViewers.length,
      starvedViewers: eligibleViewers.filter(account => !progressed.has(account.userId)).length, requiredContributions: counts.expected,
      deliveredDuringInput: counts.during, deliveredAfterInput: counts.delivered - counts.during, outstandingContributions: counts.expected - counts.delivered,
      waitingContributions: waitingSince.size, oldestWaitingMs, supersededContributions,
      continuousRequiredLatency: distribution(requiredDelays), sourceEventLatency: distribution(deliveries), queueHintLatency: distribution(queueDelays),
      maximumRequiredDelayMs, maximumSourceDelayMs, worstDelivery, unauthorized, duplicates, failures, recoveries, queueHints, callbackAttempts, publishAttempts, publishedFrames, contextDeclined, declinedAlreadyCovered, declinedStillRequired, freshStillCurrentNotEmitted, classificationMs, maximumClassificationMs,
      publisher: publisher.diagnostics(), pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount, maximumSampled: maximumPool }, activeQueries, maximumActiveQueries, queryCount, queryFailures, maximumQueryMs,
      queryDurationSamples: distribution(queryDurations), querySamplesTruncated: queryCount > queryDurations.length, poolWaitSamples: distribution(poolWaits), commitSamples: distribution(commitDurations),
      resources: { scope: "This sustained stage including final diagnostic aggregation; Node process CPU/memory, not PostgreSQL usage.", cpuMicroseconds: process.cpuUsage(diagnosticCpu), sampledRssBytes: memory.rss, sampledHeapBytes: memory.heapUsed, maximumSampledRssBytes: stageMaximumRssBytes, maximumSampledHeapBytes: stageMaximumHeapBytes,
        eventLoopDelayMs: { p95: diagnosticLoop.percentile(95) / 1e6, p99: diagnosticLoop.percentile(99) / 1e6, maximum: diagnosticLoop.max / 1e6 } } };
    retain(snapshots, snapshot, 8);
    context.recordDiagnostics({ scope: "Partial diagnostics before acceptance assertions and on failure; ordinal fixture positions and numeric timings only. Rings capped1024,slow deliveries128,checkpoints8. Workload/thresholds unchanged. Frames use the SAME production context with a stable simulated view/session and epoch per account. Callback attempts are separate; oracle counters never decide deduplication.",
      latest: snapshot, snapshots, queryRecords: [...queryRecords], lookupRecords: [...lookupRecords], lookupDispositions: [...lookupDispositions], producerRecords: [...producerRecords], cadenceRecords: [...cadenceRecords], waitingAgeSamples: [...waitingAgeSamples], slowDeliveries: [...slowDeliveries] });
  };
  const ownedRooms = new Set(rooms.slice(0, 6).map(room => room.id));
  const timedProducer = async <T>(operation: string, ordinal: number, action: () => Promise<T>) => {
    const at = performance.now(); let ok = false;
    try { const result = await action(); ok = true; return result; }
    finally { samplePool(); const durationMs = performance.now() - at; retain(producerRecords, { operation, roomOrdinal: ordinal, startedMs: at - diagnosticAt, durationMs, ok }); if (operation.endsWith("commit")) retain(commitDurations, durationMs); }
  };
  const wait = async (condition: () => boolean, message: string) => {
    const until = performance.now() + 10_000;
    while (!condition()) { if (performance.now() >= until) recordSnapshot("before-wait-deadline-assertion"); assert(performance.now() < until, message); await new Promise(done => setTimeout(done, 10)); }
  };
  diagnosticLoop.enable(); recordSnapshot("before-listen");
  try {
    listener = await pool.connect();
    listener.on("notification", notification => {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (!parsed.ok || !("roomId" in parsed.event) || typeof parsed.event.roomId !== "string" || !ownedRooms.has(parsed.event.roomId)) return;
      if (parsed.event.type === "chat.moderation.case_changed" && pendingQueueAt === null) pendingQueueAt = performance.now();
      if (parsed.event.type === "chat.room.message_moderated") {
        messageSignals++; latestSignalRevision.set(parsed.event.messageId, parsed.event.revision);
        const exact = required.get(`${parsed.event.messageId}:${parsed.event.revision}`); if (exact) exact.eventObservedAt = performance.now();
        // A newer authoritative state may coalesce an intermediate revision.
        // Retain the oldest waiting timestamp so supersession cannot disguise
        // a viewer that never makes progress during continuous activity.
        const previous = latestRequiredByMessage.get(parsed.event.messageId), entry = previous ? required.get(previous) : undefined;
        if (entry && entry.revision < BigInt(parsed.event.revision)) {
          for (const user of entry.expected) if (!entry.delivered.has(user)) { entry.expected.delete(user); supersededContributions++; }
        }
        latestRequiredByMessage.set(parsed.event.messageId, `${parsed.event.messageId}:${parsed.event.revision}`);
      }
      else if (parsed.event.type === "chat.room.access_changed" || parsed.event.type === "chat.room.membership_changed" || parsed.event.type === "chat.moderation.case_changed" && parsed.event.protected && !parsed.event.wasProtected) securitySignals++;
      publisher.receive(parsed.event);
    });
    await listener.query("LISTEN tutorseekers_realtime");
    const change = async (index: number) => {
      const target = targets[index]; let current = await timedProducer("case-read", index, () => moderation.getCase(actors[0], { caseId: target.id }));
      if (!current.removed && ["resolved_removed", "resolved_no_action", "closed_duplicate"].includes(current.case.status)) { await timedProducer("reopen-commit", index, () => moderation.act(actors[0], { caseId: target.id, input: { action: "reopen", revision: current.case.revision, clientActionId: randomUUID(), reason: "A documented continuing synthetic review." } })); current = await timedProducer("case-read-after-reopen", index, () => moderation.getCase(actors[0], { caseId: target.id })); }
      const revision = (BigInt(current.moderationRevision) + 1n).toString(), entry: RequiredEntry = { at: performance.now(), roomId: target.roomId, messageId: target.messageId, revision: BigInt(revision), expected: new Set(connected.filter(account => eligible(account, target.roomId)).map(account => account.userId)), delivered: new Map<string, number>() };
      for (const user of entry.expected) { const key = `${target.messageId}:${user}`; if (!waitingSince.has(key)) waitingSince.set(key, entry.at); }
      required.set(`${target.messageId}:${revision}`, entry);
      await timedProducer("decision-commit", index, () => moderation.act(actors[0], { caseId: target.id, input: { action: current.removed ? "restore" : "remove", revision: current.case.revision, clientActionId: randomUUID(), reason: "A fictional moderation action during sustained legitimate messaging." } }));
      entry.acknowledgedAt = performance.now();
    };
    const started = performance.now(); workloadStarted = started; let tick = 0;
    while (performance.now() - started < 30_000) {
      const delay = started + (++tick * 100) - performance.now(); if (delay > 0) await new Promise(done => setTimeout(done, delay)); check();
      const tickAt = performance.now(); tickCount = tick; retain(cadenceRecords, { tick, elapsedMs: tickAt - started, scheduledLagMs: tickAt - (started + tick * 100), sincePreviousMs: lastTickAt === null ? null : tickAt - lastTickAt }); lastTickAt = tickAt;
      const memory = process.memoryUsage(); stageMaximumRssBytes = Math.max(stageMaximumRssBytes, memory.rss); stageMaximumHeapBytes = Math.max(stageMaximumHeapBytes, memory.heapUsed);
      if (tick % 10 === 0) { let oldestWaitingMs = 0; for (const since of waitingSince.values()) oldestWaitingMs = Math.max(oldestWaitingMs, tickAt - since); retain(waitingAgeSamples, { tick, elapsedMs: tickAt - started, oldestWaitingMs, waiting: waitingSince.size }, 128); }
      await change(0); if (tick % 5 === 0) await change(1 + Math.floor(tick / 5 - 1) % 5);
      await timedProducer("message-commit", 0, () => domain.persistMessage(actors[1], { roomId: rooms[0].id, expectedGeneration: "0", body: "A fictional lesson continues during message moderation.", clientMessageId: randomUUID() })); committedMessages++;
    }
    const cutoff = performance.now(), progressDuring = new Map(progressed), roomsDuring = new Map(byRoom), queueHintsDuringInput = queueHints; workloadCutoff = cutoff;
    const settlingAt = performance.now(); await wait(() => [...required.values()].every(entry => entry.delivered.size === entry.expected.size), "A required authorised moderation update was lost during native production publication.");
    await wait(() => !publisher.diagnostics().active && publisher.diagnostics().pending === 0, "The native moderation publisher did not drain.");
    const settledAt = performance.now();
    finishProjectionLookup("completed-drain");
    recordSnapshot("before-any-sustained-target-assertion");
    assert.equal(waitingSince.size, 0);
    const requiredContributions = [...required.values()].reduce((sum, entry) => sum + entry.expected.size, 0), during = [...required.values()].reduce((sum, entry) => sum + [...entry.delivered.values()].filter(at => at <= cutoff).length, 0);
    const eligibleViewers = connected.filter(account => eligible(account, rooms[0].id)), starvedViewers = eligibleViewers.filter(account => !progressDuring.has(account.userId));
    assert.equal(starvedViewers.length, 0); assert.equal(unauthorized, 0); assert.equal(duplicates, 0); assert.equal(failures, 0); assert.equal(recoveries, 0); assert(rooms.slice(0, 6).every(room => (roomsDuring.get(room.id) ?? 0) > 0));
    assert(queueHintsDuringInput > 0); const queueLatency = distribution(queueDelays); assert(queueLatency.maximumMs !== null && queueLatency.maximumMs < 1000);
    const latency = distribution(deliveries), requiredLatency = distribution(requiredDelays); assert(requiredLatency.maximumMs !== null && requiredLatency.maximumMs < 1000, "A continuously required controlled moderation update missed one second.");
    const progress = [1, 500, 1000].map(n => ({ accountIndex: n, updatesDuringInput: progressDuring.get(accounts[n].userId) ?? 0, updatesTotal: progressed.get(accounts[n].userId) ?? 0 })); assert(progress.every(account => account.updatesDuringInput > 0));
    const deliveryOrder: Account[] = [];
    for (let first = 0; first < allConnected.length; first += 1000) deliveryOrder.push(...allConnected.slice(first, first + 1000)
      .filter(account => account.n > 0 && eligible(account, rooms[0].id)).sort((left, right) => left.userId.localeCompare(right.userId)));
    assert.equal(deliveryOrder.length, eligibleViewers.length);
    const publicationOrderProgress = [0, Math.floor(deliveryOrder.length / 2), deliveryOrder.length - 1].map((index, ordinal) => ({ position: ["first", "middle", "final"][ordinal], accountIndex: deliveryOrder[index].n, updatesDuringInput: progressDuring.get(deliveryOrder[index].userId) ?? 0 })); assert(publicationOrderProgress.every(account => account.updatesDuringInput > 0));
    const beforeCleanup = publisher.diagnostics(); assert(beforeCleanup.maximumPending <= 512); await publisher.stop(); const afterCleanup = publisher.diagnostics();
    assert.equal(afterCleanup.pending, 0); assert.equal(afterCleanup.fenceEntries, 0); assert.equal(afterCleanup.timer, false); assert.equal(afterCleanup.active, false);
    assert.equal(afterCleanup.deliveryJobs, 0); assert.equal(afterCleanup.deliveryCells, 0);
    return { durationMs: cutoff - started, committedMessages, committedModerationChanges: required.size, connectedSimulatedRecipients: connected.length, initialEligibleViewers: eligibleViewers.length,
      requiredContributions, supersededContributions, deliveredDuringInput: during, deliveredAfterInput: requiredContributions - during, separateSettlingMs: settledAt - settlingAt, starvedViewers: starvedViewers.length, progress, publicationOrderProgress,
      latency, continuousRequiredLatency: requiredLatency, privilegedQueue: { connectedInvestigators: 1, hintsDuringInput: queueHintsDuringInput, hintsTotal: queueHints, latencyFromCommittedSignal: queueLatency }, lookupStatements: statements, perRecipientWrites: 0, unauthorized, duplicates, failures, recoveries,
      rooms: rooms.slice(0, 6).map((room, index) => ({ population: index === 0 ? 1000 : cardinalities[index - 1], deliveredDuringInput: roomsDuring.get(room.id) ?? 0, deliveredContributions: byRoom.get(room.id) ?? 0 })),
      beforeCleanup, afterCleanup, scope: "Real PostgreSQL LISTEN and production current-authority targeting/publisher; 1000 simulated connected session recipients. Native rendering/Socket.IO end-to-end delivery is independently tested by chat:test:moderation." };
  } catch (error) { recordSnapshot("failure-before-cleanup"); throw error; }
  finally { await publisher.stop(); finishProjectionLookup("after-stop"); if (listener) { await listener.query("UNLISTEN *"); listener.release(); } diagnosticLoop.disable(); recordSnapshot("after-cleanup"); }
}

if (process.argv[1] && /chat-room-moderation\.(?:ts|js)$/.test(process.argv[1])) void runChatModerationBenchmark(parseModerationBenchmarkOptions(process.argv.slice(2)).output).catch(() => { console.error("Moderation benchmark rejected its configuration or could not retain evidence."); process.exitCode = 1; });
