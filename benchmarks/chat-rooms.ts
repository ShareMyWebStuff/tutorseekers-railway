import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { freemem, cpus, totalmem } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { createChatRoomRepository } from "../src/lib/chat-rooms/repository.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL } from "../tests/chat-test-helpers.js";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans.js";

const workspace = resolve(__dirname, "..");
const defaults = { accounts: 1_000, rooms: 20, memberships: 2_000, messages: 5_000 } as const;
const hardLimits = { accounts: 100_000, rooms: 1_000, memberships: 100_000, messages: 100_000 } as const;
type Count = keyof typeof defaults;
export type ChatBenchmarkConfig = Readonly<Record<Count, number> & { highLoad: boolean; output: string }>;
const inside = (root: string, child: string) => { const path = relative(root, child); return !!path && !path.startsWith("..") && !isAbsolute(path); };

export function chatBenchmarkOutputPath(value = "dist/chat-room-benchmark/result.json", root = workspace) {
  assert(typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0"));
  assert(!value.split(/[\\/]/).includes(".."), "Benchmark outputs cannot traverse directories.");
  const output = resolve(root, value), ignored = resolve(root, "dist");
  assert(inside(ignored, output) && output.endsWith(".json"), "Choose a new JSON result below this workspace's ignored dist directory.");
  return output;
}
export async function ensureChatBenchmarkOutput(output: string, root = workspace) {
  const ownedRoot = await realpath(root); assert.equal(ownedRoot.toLowerCase(), resolve(root).toLowerCase());
  assert.equal(chatBenchmarkOutputPath(output, root), output);
  const components = relative(ownedRoot, dirname(output)).split(/[\\/]/).filter(Boolean);
  let current = ownedRoot;
  for (const component of components) {
    current = resolve(current, component); assert(inside(ownedRoot, current));
    try { await mkdir(current); } catch (error) { if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error; }
    const stat = await lstat(current); assert(stat.isDirectory() && !stat.isSymbolicLink(), "Output parents must be ordinary owned directories.");
    assert(inside(ownedRoot, await realpath(current)));
  }
  try { await lstat(output); throw new Error("Benchmark evidence already exists."); }
  catch (error) { if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error; }
}
export function chatBenchmarkMembershipSizes(config: Pick<ChatBenchmarkConfig, "accounts" | "rooms" | "memberships">) {
  const eligible = config.accounts - 1;
  let remaining = config.memberships;
  const hot = Math.min(1_000, eligible, remaining - config.rooms + 1); remaining -= hot;
  const medium = Math.min(500, eligible, remaining - config.rooms + 2); remaining -= medium;
  const small = Math.min(10, eligible, remaining - config.rooms + 3); remaining -= small;
  const otherRooms = config.rooms - 3, ordinary = Math.floor(remaining / otherRooms), extra = remaining % otherRooms;
  assert(hot >= 1 && medium >= 1 && small >= 1 && ordinary >= 1 && ordinary + (extra ? 1 : 0) <= Math.min(100, eligible), "Requested memberships do not fit the bounded room distribution, including tutor-owned rooms.");
  return { hot, medium, small, ordinary, extra };
}
export function parseChatBenchmarkConfig(args: readonly string[]): ChatBenchmarkConfig {
  const values = new Map<string, string>(); let highLoad = false;
  const allowed = new Set<string>([...Object.keys(defaults), ...Object.keys(defaults).map(key => `max-${key}`), "output"]);
  for (let index = 0; index < args.length; index++) {
    assert(args[index].startsWith("--")); const key = args[index].slice(2);
    if (key === "high-load") { assert(!highLoad); highLoad = true; continue; }
    assert(allowed.has(key) && !values.has(key), "Unknown or duplicate benchmark option.");
    const value = args[++index]; assert(value !== undefined && !value.startsWith("--")); values.set(key, value);
  }
  const counts = {} as Record<Count, number>;
  for (const key of Object.keys(defaults) as Count[]) {
    const integer = (name: string, fallback: number) => { const raw = values.get(name) ?? String(fallback); assert(/^[1-9][0-9]*$/.test(raw)); const result = Number(raw); assert(Number.isSafeInteger(result)); return result; };
    counts[key] = integer(key, defaults[key]); const ceiling = integer(`max-${key}`, defaults[key]);
    assert(counts[key] <= hardLimits[key] && ceiling <= hardLimits[key] && counts[key] <= ceiling, "The requested dataset exceeds its explicit ceiling.");
    if (counts[key] > defaults[key]) assert(highLoad && values.has(`max-${key}`), "Larger datasets require --high-load and explicit per-dimension ceilings.");
  }
  assert(counts.accounts >= 4 && counts.rooms >= 4 && counts.memberships >= counts.rooms && counts.messages >= counts.rooms);
  chatBenchmarkMembershipSizes(counts);
  return { ...counts, highLoad, output: chatBenchmarkOutputPath(values.get("output")) };
}

type BenchmarkFixture = Awaited<ReturnType<typeof chatFixture>>;
async function seed(config: ChatBenchmarkConfig, fixture: BenchmarkFixture, check: () => void) {
  const { pool } = fixture, sizes = chatBenchmarkMembershipSizes(config), ownedRooms = Math.min(10, Math.max(1, Math.floor(config.rooms / 10))), firstOwned = config.rooms - ownedRooms + 1, started = performance.now();
  const progress = (phase: string, completed: number, total: number) => console.log(JSON.stringify({ phase: `chat-benchmark.${phase}`, completed, total }));
  await pool.query('CREATE TABLE chat_benchmark_account (n integer PRIMARY KEY,"userId" text NOT NULL UNIQUE,"identityId" uuid NOT NULL UNIQUE)');
  await pool.query('CREATE TABLE chat_benchmark_room (n integer PRIMARY KEY,id uuid NOT NULL UNIQUE,"memberCount" integer NOT NULL)');
  for (let first = 0; first < config.accounts; first += 1_000) {
    check(); const last = Math.min(config.accounts - 1, first + 999), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query('INSERT INTO chat_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid() FROM generate_series($1::int,$2::int) n', [first, last]);
      await client.query(`INSERT INTO "user" (id,name,email,"emailVerified",role)
        SELECT "userId",'Synthetic chat benchmark member',"userId"||'@example.test',true,
          CASE WHEN n=0 THEN 'admin' WHEN n=1 OR n%10=0 THEN 'tutor' WHEN n%5=0 THEN 'parent_guardian' ELSE 'student' END
        FROM chat_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n`, [first, last]);
      await client.query('INSERT INTO messaging_identity (id,"userId") SELECT "identityId","userId" FROM chat_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n', [first, last]);
      await client.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
        SELECT "userId",'adult',CASE WHEN n=1 OR n%10=0 THEN 'verified' ELSE 'unverified' END,'enabled'
        FROM chat_benchmark_account WHERE n BETWEEN $1 AND $2 AND n<>0 ORDER BY n`, [first, last]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    progress("accounts", last + 1, config.accounts);
  }
  for (let first = 1; first <= config.rooms; first += 1_000) {
    check(); const last = Math.min(config.rooms, first + 999);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO chat_benchmark_room
        SELECT n,gen_random_uuid(),CASE WHEN n=1 THEN $3 WHEN n=2 THEN $4 WHEN n=3 THEN $5 ELSE $6+CASE WHEN n-4<$7 THEN 1 ELSE 0 END END
        FROM generate_series($1::int,$2::int) n`, [first, last, sizes.hot, sizes.medium, sizes.small, sizes.ordinary, sizes.extra]);
      await client.query(`INSERT INTO chat_room (id,"ownershipType","ownerIdentityId","createdByIdentityId",name,visibility,audience,status,"maxMembers")
        SELECT r.id,CASE WHEN r.n>=$3 THEN 'tutor' ELSE 'platform' END,CASE WHEN r.n>=$3 THEN teacher."identityId" ELSE NULL END,
          CASE WHEN r.n>=$3 THEN teacher."identityId" ELSE admin."identityId" END,'Synthetic benchmark room '||r.n,'public','adults','active',CASE WHEN r.n=1 THEN 1500 WHEN r.n>=$3 THEN 100 ELSE 500 END
        FROM chat_benchmark_room r CROSS JOIN chat_benchmark_account admin CROSS JOIN chat_benchmark_account teacher WHERE admin.n=0 AND teacher.n=1 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [first, last, firstOwned]);
      await client.query(`INSERT INTO chat_room_member ("roomId","identityId") SELECT r.id,a."identityId" FROM chat_benchmark_room r CROSS JOIN chat_benchmark_account a WHERE a.n=1 AND r.n BETWEEN $1 AND $2 AND r.n>=$3 ORDER BY r.n`, [first, last, firstOwned]);
      await client.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType")
        SELECT r.id,CASE WHEN r.n>=$3 THEN teacher."identityId" ELSE admin."identityId" END,'room_created' FROM chat_benchmark_room r CROSS JOIN chat_benchmark_account admin CROSS JOIN chat_benchmark_account teacher WHERE admin.n=0 AND teacher.n=1 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [first, last, firstOwned]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    progress("rooms", last, config.rooms);
  }
  let memberships = ownedRooms;
  for (let number = 1; number <= config.rooms; number++) {
    check();
    const count = number === 1 ? sizes.hot : number === 2 ? sizes.medium : number === 3 ? sizes.small : sizes.ordinary + (number - 4 < sizes.extra ? 1 : 0);
    for (let first = 1; first <= count; first += 1_000) {
      const last = Math.min(count, first + 999);
      await pool.query(`INSERT INTO chat_room_member ("roomId","identityId") SELECT r.id,a."identityId" FROM chat_benchmark_room r JOIN chat_benchmark_account a ON a.n BETWEEN $2 AND $3 WHERE r.n=$1 AND (r.n<$4 OR a.n<>1) ORDER BY a.n`, [number, first, last, firstOwned]);
      memberships += last - first + 1 - (number >= firstOwned && first === 1 ? 1 : 0);
    }
    if (number % 20 === 0 || number === config.rooms) progress("memberships", memberships, config.memberships);
  }
  assert.equal(memberships, config.memberships);
  const half = Math.ceil(config.messages / 2);
  for (let first = 1; first <= config.messages; first += 1_000) {
    check(); const last = Math.min(config.messages, first + 999);
    await pool.query(`INSERT INTO chat_room_message ("roomId","senderIdentityId","senderMembershipGeneration",body,"clientMessageId")
      SELECT r.id,a."identityId",0,'Synthetic bounded chat benchmark message.',gen_random_uuid()
      FROM generate_series($1::int,$2::int) message(n)
      JOIN chat_benchmark_room r ON r.n=CASE WHEN message.n<=$3 THEN 1 ELSE 2+((message.n-$3-1)%$4) END
      JOIN chat_benchmark_account a ON a.n=1+((message.n-1)%r."memberCount") ORDER BY message.n`, [first, last, half, config.rooms - 1]);
    if (last % 10_000 === 0 || last === config.messages) progress("messages", last, config.messages);
  }
  for (const table of ["user", "messaging_identity", "messaging_profile", "chat_room", "chat_room_member", "chat_room_message", "chat_room_audit_event", "chat_benchmark_account", "chat_benchmark_room"]) {
    check(); await pool.query(`ANALYZE "${table}"`);
  }
  return { durationMs: performance.now() - started, memberDistribution: sizes, maximumSqlBatchRows: 1_000, profiles: config.accounts - 1,
    ownership: { platformRooms: config.rooms - ownedRooms, tutorOwnedRooms: ownedRooms, ownerOccupiesMembershipSlot: true }, messageDistribution: "half in first room, remainder spread; actual member authors", constraintsAndTriggers: "enabled-origin" };
}

async function canonicalSamples(pool: Pool, config: ChatBenchmarkConfig, check: () => void) {
  const sample = await pool.query<{ userId: string; identityId: string; n: number }>('SELECT n,"userId","identityId" FROM chat_benchmark_account WHERE n IN (0,1) ORDER BY n');
  const admin = sample.rows[0], member = sample.rows[1]; assert(admin.n === 0 && member.n === 1);
  const actor = async (record: typeof member) => {
    const sessionId = randomUUID();
    await pool.query('INSERT INTO "session" (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), record.userId]);
    return chatActorFor({ userId: record.userId, sessionId });
  };
  const memberActor = await actor(member), adminActor = await actor(admin);
  const hot = (await pool.query<{ id: string }>('SELECT id FROM chat_benchmark_room WHERE n=1')).rows[0].id;
  const capture = createPerformanceQueryCapture(pool, { maxQueries: 192 }), repository = createChatRoomRepository(capture.pool);
  const sampled = async <Value>(label: string, run: () => Promise<Value>) => { check(); return capture.run(label, run); };
  await sampled("chat-discovery", async () => { const page = await repository.discoverRooms(memberActor, { limit: 30 }); assert(page.items.length > 0); });
  await sampled("chat-room-details", () => repository.getRoom(memberActor, { roomId: hot }));
  await sampled("chat-own-read-state", () => repository.getMembership(memberActor, { roomId: hot }));
  await sampled("chat-member-pagination", () => repository.listMembers(adminActor, { roomId: hot, limit: 50 }));
  const recent = await sampled("chat-history-initial", () => repository.listMessages(memberActor, { roomId: hot, expectedGeneration: "0", limit: 50 }));
  assert(recent.items.length > 0);
  if (recent.nextCursor) await sampled("chat-history-keyset", () => repository.listMessages(memberActor, { roomId: hot, expectedGeneration: "0", limit: 50, beforeSequence: recent.nextCursor! }));
  await sampled("chat-audit-history", () => repository.listAudit(adminActor, { roomId: hot, limit: 50 }));
  const existing = (await pool.query<{ userId: string; identityId: string; body: string; clientMessageId: string; roomId: string }>(`SELECT i."userId",i.id AS "identityId",m.body,m."clientMessageId",m."roomId" FROM chat_room_message m JOIN messaging_identity i ON i.id=m."senderIdentityId" WHERE m."roomId"=$1 ORDER BY m."messageSequence" DESC LIMIT 1`, [hot])).rows[0];
  const sender = await actor({ ...existing, n: 1 });
  await sampled("chat-idempotent-replay", async () => { const result = await repository.persistMessage(sender, { roomId: existing.roomId, expectedGeneration: "0", body: existing.body, clientMessageId: existing.clientMessageId }); assert.equal(result.idempotent, true); });
  // These are bounded indexed shapes used by room admission and planned tutor
  // management. They are reported separately from complete repository timings.
  await sampled("chat-active-member-count", () => capture.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [hot]));
  await sampled("chat-owner-index-shape", async () => { const rows = await capture.pool.query('SELECT id FROM chat_room WHERE "ownershipType"=\'tutor\' AND "ownerIdentityId"=$1 ORDER BY id LIMIT 31', [member.identityId]); assert.equal(rows.rowCount, Math.min(10, Math.max(1, Math.floor(config.rooms / 10)))); });
  assert(!capture.truncated);
  return { capture, hotHistoryRows: Math.ceil(config.messages / 2), timings: capture.metrics(), limitations: ["No HTTP or realtime capacity measured.", "One synthetic room-created audit event per room; deep audit retention is not sampled."] };
}

async function plans(pool: Pool, schema: string, capture: ReturnType<typeof createPerformanceQueryCapture>, check: () => void) {
  assert(/^chat_test_[a-f0-9]{32}$/.test(schema));
  const reports = [];
  for (const query of capture.privateQueries()) {
    check(); if (query.writes) continue;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const scope = (await client.query<{ schema: string; mode: string }>("SELECT current_schema() AS schema,current_setting('session_replication_role') AS mode")).rows[0];
      assert.equal(scope.schema, schema); assert.equal(scope.mode, "origin");
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'");
      const result = await client.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.text}`, [...query.values]);
      reports.push({ label: query.label, statementSha256: createHash("sha256").update(query.text).digest("hex"), status: "PASS", ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"]) });
    } catch (error) {
      const errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : "PLAN_FAILED";
      reports.push({ label: query.label, statementSha256: createHash("sha256").update(query.text).digest("hex"), status: "FAIL", errorCode });
    } finally { await client.query("ROLLBACK"); client.release(); }
  }
  return reports;
}

async function main() {
  const config = parseChatBenchmarkConfig(process.argv.slice(2)); chatTestDatabaseURL(); await ensureChatBenchmarkOutput(config.output);
  const started = performance.now(), cpuStarted = process.cpuUsage(), cancellation = new AbortController();
  const abort = () => cancellation.abort(); process.once("SIGINT", abort); process.once("SIGTERM", abort);
  let fixture: BenchmarkFixture | undefined, successful = false, phase = "fixture", maximumControllerRssBytes = 0, minimumHostFreeBytes = Number.POSITIVE_INFINITY;
  const report: Record<string, unknown> = { version: 1, kind: "isolated-chat-schema-query-benchmark", measuredAt: new Date().toISOString(), requestedCounts: { accounts: config.accounts, rooms: config.rooms, memberships: config.memberships, messages: config.messages },
    environment: { node: process.version, logicalCpus: cpus().length, hostMemoryBytes: totalmem() }, noExternalProviderCalls: true, noRealtimeCapacityClaim: true, noRawIdentifiersOrBodies: true };
  const check = () => { cancellation.signal.throwIfAborted(); const rss = process.memoryUsage().rss, free = freemem(); maximumControllerRssBytes = Math.max(maximumControllerRssBytes, rss); minimumHostFreeBytes = Math.min(minimumHostFreeBytes, free); assert(rss < 512 * 1024 * 1024, "The benchmark controller reached its RSS ceiling."); assert(free >= 512 * 1024 * 1024, "Host free-memory ceiling reached."); };
  try {
    check(); fixture = await chatFixture(undefined, { maxConnections: 4, statementTimeoutMs: 60_000 });
    const configuration = (await fixture.pool.query(`SELECT current_setting('server_version_num')::int AS "serverVersion",current_setting('max_connections')::int AS "maxConnections",pg_size_bytes(current_setting('shared_buffers'))::float8 AS "sharedBuffersBytes",pg_size_bytes(current_setting('work_mem'))::float8 AS "workMemBytes",current_setting('session_replication_role') AS "replicationRole"`)).rows[0];
    assert.equal(configuration.replicationRole, "origin"); report.database = configuration;
    const integrity = (await fixture.pool.query(`SELECT
      (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND t.tgenabled NOT IN ('O','A')) AS "disabledTriggers",
      (SELECT count(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=current_schema() AND NOT c.convalidated) AS "unvalidatedConstraints"`)).rows[0];
    assert.deepEqual(integrity, { disabledTriggers: 0, unvalidatedConstraints: 0 }); report.integrityPreflight = integrity;
    phase = "seed"; report.seed = await seed(config, fixture, check);
    const counts = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM "user") AS accounts,(SELECT count(*)::int FROM chat_room) AS rooms,(SELECT count(*)::int FROM chat_room_member) AS memberships,(SELECT count(*)::int FROM chat_room_message) AS messages`)).rows[0];
    assert.deepEqual(counts, { accounts: config.accounts, rooms: config.rooms, memberships: config.memberships, messages: config.messages }); report.actualCounts = counts;
    phase = "canonical-sampling"; const sampled = await canonicalSamples(fixture.pool, config, check); report.queryTimings = sampled.timings; report.limitations = sampled.limitations; report.hotHistoryRows = sampled.hotHistoryRows;
    phase = "explain";
    report.queryPlans = await plans(fixture.pool, fixture.schema, sampled.capture, check);
    assert((report.queryPlans as { status: string }[]).every(plan => plan.status === "PASS"));
    phase = "storage-and-notification-isolation";
    report.storage = (await fixture.pool.query(`SELECT sum(pg_total_relation_size(c.oid))::float8 AS "totalRelationBytes",sum(pg_indexes_size(c.oid))::float8 AS "indexBytesIncludedInTotal" FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname IN ('chat_room','chat_room_member','chat_room_message','chat_room_audit_event')`)).rows[0];
    const jobs = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM push_notification_job) AS push,(SELECT count(*)::int FROM email_notification_intent) AS email`)).rows[0]; assert.deepEqual(jobs, { push: 0, email: 0 }); report.privateNotificationJobs = jobs;
    successful = true;
  } catch (error) { report.failurePhase = phase; report.errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : "BENCHMARK_FAILED"; }
  finally {
    if (fixture) {
      try { await fixture.close(); report.ownedSchemaAndPoolCleaned = true; } catch { successful = false; report.ownedSchemaAndPoolCleaned = false; }
    } else { successful = false; report.ownedSchemaAndPoolCleaned = null; report.cleanupScope = "Fixture creation did not return; helper owns its creation cleanup, not independently verified here."; }
    process.off("SIGINT", abort); process.off("SIGTERM", abort);
    report.status = successful ? "PASS" : "FAIL"; report.elapsedMs = performance.now() - started; report.finalControllerRssBytes = process.memoryUsage().rss;
    report.controllerResources = { maximumRssBytes: maximumControllerRssBytes, minimumHostFreeBytes, cpuMicroseconds: process.cpuUsage(cpuStarted), observationScope: "at bounded batch/operation boundaries; not continuous process sampling" };
    await ensureChatBenchmarkOutput(config.output);
    await writeFile(config.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify({ status: report.status, counts: report.actualCounts ?? null, elapsedMs: report.elapsedMs, ownedSchemaAndPoolCleaned: report.ownedSchemaAndPoolCleaned }));
  if (!successful) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(() => { console.error("Chat benchmark rejected unsafe configuration or could not preserve its evidence."); process.exitCode = 1; });
