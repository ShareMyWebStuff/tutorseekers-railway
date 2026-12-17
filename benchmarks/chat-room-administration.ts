import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { createChatRoomAdminRepository } from "../src/lib/chat-rooms/admin-repository.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL } from "../tests/chat-test-helpers.js";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms.js";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans.js";

const defaults = { rooms: 100, memberships: 1_000 } as const;
const hardLimits = { rooms: 10_000, memberships: 100_000 } as const;
export type AdminBenchmarkConfig = Readonly<{ rooms: number; memberships: number; highLoad: boolean; output: string }>;
type Fixture = Awaited<ReturnType<typeof chatFixture>>;
type RoomSeed = { n: number; members: number; tutor: boolean; owner: number | null; status: string };

export function parseAdminBenchmarkConfig(args: readonly string[]): AdminBenchmarkConfig {
  const values = new Map<string, string>();
  let highLoad = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    assert(flag.startsWith("--"), "Use named benchmark arguments.");
    const key = flag.slice(2);
    if (key === "high-load") { assert(!highLoad); highLoad = true; continue; }
    assert(["rooms", "memberships", "max-rooms", "max-memberships", "output"].includes(key) && !values.has(key), "Unknown or duplicate benchmark option.");
    const value = args[++index]; assert(value && !value.startsWith("--")); values.set(key, value);
  }
  const counts = {} as Record<keyof typeof defaults, number>;
  for (const key of ["rooms", "memberships"] as const) {
    const integer = (name: string, fallback: number) => {
      const raw = values.get(name) ?? String(fallback); assert(/^[1-9][0-9]*$/.test(raw));
      const count = Number(raw); assert(Number.isSafeInteger(count)); return count;
    };
    counts[key] = integer(key, defaults[key]);
    const ceiling = integer(`max-${key}`, defaults[key]);
    assert(counts[key] <= ceiling && ceiling <= hardLimits[key], "The dataset exceeds its explicit ceiling.");
    if (counts[key] > defaults[key]) assert(highLoad && values.has(`max-${key}`), "Larger datasets require --high-load and explicit per-dimension ceilings.");
  }
  assert([100, 1_000, 10_000].includes(counts.rooms), "Choose a representative 100, 1000 or 10000 room dataset.");
  assert(counts.memberships >= counts.rooms, "Provide at least one membership per room on average.");
  adminBenchmarkRoomDistribution(counts);
  return { ...counts, highLoad, output: chatBenchmarkOutputPath(values.get("output") ?? "dist/chat-room-administration/result.json") };
}

/** Draft platform rooms have no memberships; tutor owners occupy a capacity slot. */
export function adminBenchmarkRoomDistribution(config: Pick<AdminBenchmarkConfig, "rooms" | "memberships">): readonly RoomSeed[] {
  const statuses = ["draft", "active", "locked", "archived", "suspended", "active", "active"];
  const rooms = Array.from({ length: config.rooms }, (_, index): RoomSeed => {
    const n = index + 1, tutor = n % 10 === 0, status = statuses[n % statuses.length];
    return { n, tutor, owner: tutor ? (n % 20 === 0 ? 2 : 1) : null, status,
      members: tutor ? status === "draft" ? 1 : Math.min(100, Math.max(1, Math.floor(config.memberships / config.rooms))) : 0 };
  });
  const platform = rooms.filter(room => !room.tutor && room.status !== "draft");
  const remaining = config.memberships - rooms.reduce((sum, room) => sum + room.members, 0);
  const ordinary = Math.floor(remaining / platform.length), extra = remaining % platform.length;
  assert(remaining > 0 && ordinary >= 1 && ordinary + (extra ? 1 : 0) <= 10_000, "Memberships do not fit the normal platform/tutor capacities.");
  platform.forEach((room, index) => { room.members = ordinary + (index < extra ? 1 : 0); });
  assert.equal(rooms.reduce((sum, room) => sum + room.members, 0), config.memberships);
  return rooms;
}

async function seed(fixture: Fixture, config: AdminBenchmarkConfig, check: () => void) {
  const { pool } = fixture, rooms = adminBenchmarkRoomDistribution(config);
  const accounts = Math.max(4, Math.max(...rooms.map(room => room.members)) + 3), started = performance.now();
  const progress = (phase: string, completed: number, total: number) => console.log(JSON.stringify({ phase: `chat-admin-benchmark.${phase}`, completed, total }));
  await pool.query('CREATE TABLE admin_benchmark_account (n integer PRIMARY KEY,"userId" text NOT NULL UNIQUE,"identityId" uuid NOT NULL UNIQUE)');
  await pool.query('CREATE TABLE admin_benchmark_room (n integer PRIMARY KEY,id uuid NOT NULL UNIQUE,members integer NOT NULL,"ownerN" integer,"targetStatus" text NOT NULL)');
  for (let first = 0; first < accounts; first += 1_000) {
    check(); const last = Math.min(accounts - 1, first + 999), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query('INSERT INTO admin_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid() FROM generate_series($1::int,$2::int) n', [first, last]);
      await client.query(`INSERT INTO "user" (id,name,email,"emailVerified",role)
        SELECT "userId",CASE WHEN n=1 THEN 'Synthetic verified tutor' WHEN n=2 THEN 'Synthetic unavailable tutor' ELSE 'Synthetic administration benchmark member' END,
          "userId"||'@example.test',true,CASE WHEN n=0 THEN 'admin' WHEN n IN (1,2) THEN 'tutor' ELSE 'student' END
        FROM admin_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n`, [first, last]);
      await client.query('INSERT INTO messaging_identity (id,"userId") SELECT "identityId","userId" FROM admin_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n', [first, last]);
      await client.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
        SELECT "userId",'adult',CASE WHEN n IN (1,2) THEN 'verified' ELSE 'unverified' END,'enabled'
        FROM admin_benchmark_account WHERE n BETWEEN $1 AND $2 AND n<>0 ORDER BY n`, [first, last]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    progress("accounts", last + 1, accounts);
  }
  for (let first = 0; first < rooms.length; first += 1_000) {
    check(); const batch = rooms.slice(first, first + 1_000), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO admin_benchmark_room SELECT n,gen_random_uuid(),members,owner,status
        FROM unnest($1::int[],$2::int[],$3::int[],$4::text[]) AS input(n,members,owner,status)`, [batch.map(room => room.n), batch.map(room => room.members), batch.map(room => room.owner), batch.map(room => room.status)]);
      await client.query(`INSERT INTO chat_room (id,"ownershipType","ownerIdentityId","createdByIdentityId",name,subject,"educationLevel",visibility,audience,status,"maxMembers")
        SELECT r.id,CASE WHEN r."ownerN" IS NULL THEN 'platform' ELSE 'tutor' END,owner."identityId",COALESCE(owner."identityId",admin."identityId"),
          'Synthetic room '||lpad((r.n%25)::text,2,'0'),CASE WHEN r.n%3=0 THEN 'Mathematics' ELSE 'Science' END,'GCSE',
          CASE r.n%3 WHEN 0 THEN 'public' WHEN 1 THEN 'approval_required' ELSE 'private' END,'adults',
          CASE WHEN r."targetStatus"='draft' THEN 'draft' ELSE 'active' END,CASE WHEN r."ownerN" IS NULL THEN GREATEST(500,r.members) ELSE 100 END
        FROM admin_benchmark_room r CROSS JOIN admin_benchmark_account admin LEFT JOIN admin_benchmark_account owner ON owner.n=r."ownerN"
        WHERE admin.n=0 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [batch[0].n, batch.at(-1)!.n]);
      await client.query(`INSERT INTO chat_room_member ("roomId","identityId") SELECT r.id,owner."identityId"
        FROM admin_benchmark_room r JOIN admin_benchmark_account owner ON owner.n=r."ownerN" WHERE r.n BETWEEN $1 AND $2 ORDER BY r.n`, [batch[0].n, batch.at(-1)!.n]);
      await client.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType") SELECT r.id,COALESCE(owner."identityId",a."identityId"),'room_created'
        FROM admin_benchmark_room r CROSS JOIN admin_benchmark_account a LEFT JOIN admin_benchmark_account owner ON owner.n=r."ownerN" WHERE a.n=0 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [batch[0].n, batch.at(-1)!.n]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    progress("rooms", first + batch.length, rooms.length);
  }
  let roomNumbers: number[] = [], memberNumbers: number[] = [], inserted = rooms.filter(room => room.tutor).length;
  const flush = async () => {
    if (!roomNumbers.length) return; check();
    await pool.query(`INSERT INTO chat_room_member ("roomId","identityId","membershipRole") SELECT r.id,a."identityId",CASE WHEN input.member=3 THEN 'moderator' ELSE 'member' END
      FROM unnest($1::int[],$2::int[]) input(room,member) JOIN admin_benchmark_room r ON r.n=input.room JOIN admin_benchmark_account a ON a.n=input.member ORDER BY r.n,a.n`, [roomNumbers, memberNumbers]);
    inserted += roomNumbers.length; roomNumbers = []; memberNumbers = [];
    if (inserted % 10_000 < 1_000 || inserted === config.memberships) progress("memberships", inserted, config.memberships);
  };
  for (const room of rooms) for (let slot = room.tutor ? 2 : 1; slot <= room.members; slot++) {
    roomNumbers.push(room.n); memberNumbers.push(room.tutor ? slot + 1 : slot + 2);
    if (roomNumbers.length === 1_000) await flush();
  }
  await flush(); assert.equal(inserted, config.memberships);
  for (let first = 1; first <= config.rooms; first += 1_000) {
    check(); const last = Math.min(config.rooms, first + 999), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`UPDATE chat_room r SET status=seed."targetStatus",audience=CASE WHEN seed.n%7=0 AND seed.n%23=0 THEN 'supervised' WHEN seed.n%4=0 THEN 'verified_tutors' ELSE 'adults' END,
        "expiresAt"=CASE WHEN seed.n%11=0 THEN r."createdAt"+interval '1 microsecond' ELSE NULL END
        FROM admin_benchmark_room seed WHERE r.id=seed.id AND seed.n BETWEEN $1 AND $2`, [first, last]);
      await client.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata)
        SELECT r.id,a."identityId",'room_status_changed',jsonb_build_object('previousStatus','active','status',r."targetStatus")
        FROM admin_benchmark_room r CROSS JOIN admin_benchmark_account a WHERE a.n=0 AND r.n BETWEEN $1 AND $2 AND r."targetStatus" IN ('locked','archived','suspended')`, [first, last]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  await pool.query(`UPDATE messaging_profile p SET "tutorVerificationStatus"='unverified' FROM admin_benchmark_account a WHERE a.n=2 AND p."userId"=a."userId"`);
  check();
  await pool.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType")
    SELECT r.id,a."identityId",'room_updated' FROM generate_series(1,1000) entry CROSS JOIN admin_benchmark_room r CROSS JOIN admin_benchmark_account a WHERE r.n=1 AND a.n=0`);
  for (const table of ["user", "messaging_identity", "messaging_profile", "chat_room", "chat_room_member", "chat_room_audit_event", "admin_benchmark_room", "admin_benchmark_account"]) {
    check(); await pool.query(`ANALYZE "${table}"`);
  }
  return { durationMs: performance.now() - started, accounts, maximumSqlBatchRows: 1_000, deepRoomAuditEvents: 1_001,
    tutorRooms: rooms.filter(room => room.tutor).length, draftPlatformMemberships: 0, ownerConsumesCapacity: true, constraintsAndTriggers: "enabled-origin",
    notes: "Members seeded while rooms accepted admission, then rooms closed/expired and one tutor lost verification; no messages or provider calls." };
}

async function samples(pool: Pool, config: AdminBenchmarkConfig, check: () => void) {
  const userId = (await pool.query<{ userId: string }>('SELECT "userId" FROM admin_benchmark_account WHERE n=0')).rows[0].userId;
  const sessionId = randomUUID();
  await pool.query('INSERT INTO "session" (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [sessionId, randomUUID(), userId]);
  const actor = await chatActorFor({ userId, sessionId });
  const roomId = (await pool.query<{ id: string }>('SELECT id FROM admin_benchmark_room WHERE n=1')).rows[0].id;
  const capture = createPerformanceQueryCapture(pool, { maxQueries: 384 }), repository = createChatRoomAdminRepository(capture.pool);
  const durations = new Map<string, number[]>();
  const measure = async <Result>(label: string, run: () => Promise<Result>): Promise<Result> => {
    check(); const started = performance.now();
    try { return await capture.run(label, run); }
    finally { durations.set(label, [...(durations.get(label) ?? []), performance.now() - started]); }
  };
  await measure("admin-initial-overview", async () => { const stats = await repository.getAdminRoomStatistics(actor); assert.equal(stats.totalRooms, config.rooms); const page = await repository.listRoomsForAdministration(actor); assert.equal(page.items.length, 25); });
  for (let sample = 0; sample < 5; sample++) {
    await measure("admin-statistics", () => repository.getAdminRoomStatistics(actor));
    await measure("admin-list", () => repository.listRoomsForAdministration(actor));
    await measure("admin-filtered-list", () => repository.listRoomsForAdministration(actor, { ownership: "platform", status: "active", visibility: "public" }));
    await measure("admin-name-search", () => repository.listRoomsForAdministration(actor, { search: "Synthetic room 01" }));
    await measure("admin-subject-search", () => repository.listRoomsForAdministration(actor, { search: "Mathematics" }));
    await measure("admin-owner-search", () => repository.listRoomsForAdministration(actor, { search: "Synthetic verified tutor", ownership: "tutor" }));
    await measure("admin-owner-unavailable", () => repository.listRoomsForAdministration(actor, { availability: "owner_unavailable" }));
    await measure("admin-membership-summary", () => repository.getRoomMembershipSummary(actor, { roomId }));
    await measure("admin-room-details", () => repository.getRoomForManagement(actor, { roomId }));
    await measure("admin-audit-history", () => repository.listAudit(actor, { roomId }));
  }
  const first = await measure("admin-name-sorted", () => repository.listRoomsForAdministration(actor, { sort: "name_asc" }));
  assert(first.nextCursor);
  const second = await measure("admin-list-keyset", () => repository.listRoomsForAdministration(actor, { sort: "name_asc", cursor: first.nextCursor! }));
  assert(!second.items.some(room => first.items.some(previous => previous.id === room.id)));
  const audit = await repository.listAudit(actor, { roomId }); assert(audit.nextCursor);
  await measure("admin-audit-keyset", () => repository.listAudit(actor, { roomId, cursor: audit.nextCursor! }));
  let detail = await repository.getRoomForManagement(actor, { roomId });
  for (let sample = 0; sample < 5; sample++) detail = { ...detail, ...await measure("admin-configuration-update", () => repository.updateRoom(actor, { roomId, expectedVersion: detail.version, subject: `Synthetic benchmark subject ${sample}` })) };
  assert(!capture.truncated);
  const operationLatencies = [...durations].map(([label, values]) => {
    const sorted = [...values].sort((left, right) => left - right), percentile = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
    return { label, samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maximumMs: sorted.at(-1) };
  });
  return { capture, operationLatencies, statementMetrics: capture.metrics() };
}

async function plans(pool: Pool, schema: string, capture: ReturnType<typeof createPerformanceQueryCapture>, check: () => void) {
  assert.match(schema, /^chat_test_[a-f0-9]{32}$/);
  const reports = [];
  for (const query of capture.privateQueries()) {
    check();
    if (!/\b(?:FROM|UPDATE|INSERT INTO)\s+chat_room(?:\s|_|$)/i.test(query.text)) continue;
    const analyzeWrite = /^\s*UPDATE chat_room SET /i.test(query.text) || /^\s*INSERT INTO chat_room_audit_event\b/i.test(query.text);
    if (query.writes && !analyzeWrite) continue;
    const base = { label: query.label, statementSha256: createHash("sha256").update(query.text).digest("hex"), analyzed: true, rolledBackWrite: analyzeWrite };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const scope = (await client.query<{ schema: string; mode: string }>("SELECT current_schema() AS schema,current_setting('session_replication_role') AS mode")).rows[0];
      assert.equal(scope.schema, schema); assert.equal(scope.mode, "origin");
      await client.query("SET LOCAL statement_timeout='10000ms'"); await client.query("SET LOCAL lock_timeout='2000ms'");
      const result = await client.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.text}`, [...query.values]);
      reports.push({ ...base, status: "PASS", ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"]) });
    } catch (error) { reports.push({ ...base, status: "FAIL", errorCode: safeErrorCode(error) }); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }
  assert(reports.some(report => report.rolledBackWrite), "Capture must include the actual configuration update.");
  return reports;
}

function safeErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : "BENCHMARK_FAILED";
}

async function main() {
  const config = parseAdminBenchmarkConfig(process.argv.slice(2));
  chatTestDatabaseURL(); await ensureChatBenchmarkOutput(config.output);
  const started = performance.now(), cpuStarted = process.cpuUsage(), cancellation = new AbortController();
  const abort = () => cancellation.abort(); process.once("SIGINT", abort); process.once("SIGTERM", abort);
  let fixture: Fixture | undefined, successful = false, phase = "fixture", maximumRssBytes = 0, minimumHostFreeBytes = Number.POSITIVE_INFINITY;
  const report: Record<string, unknown> = { version: 1, kind: "isolated-chat-administration-query-benchmark", measuredAt: new Date().toISOString(), requestedCounts: { rooms: config.rooms, memberships: config.memberships },
    environment: { node: process.version, logicalCpus: cpus().length, hostMemoryBytes: totalmem() }, noRawIdentifiersBodiesOrSql: true, noProviderCalls: true,
    limits: { applicationPool: 4, fixtureControlPool: 1, connectionTimeoutMs: 2_000, statementTimeoutMs: 10_000, maximumBatchRows: 1_000, controllerRssBytes: 512 * 1024 * 1024, minimumHostFreeBytes: 512 * 1024 * 1024, elapsedMs: 600_000 },
    limitations: ["Synthetic local query evidence, not an HTTP, browser or production scalability claim.", "Five sequential warm operation samples; initial overview is one sample after ANALYZE, not a cold-cache guarantee.", "Membership/audience/eligibility changes model historical room configurations; no message rows are created.", "Plan parameters remain private in memory; exported plans contain only allowlisted numeric metrics and relation/index names."] };
  const check = () => {
    cancellation.signal.throwIfAborted();
    const rss = process.memoryUsage().rss, free = freemem(); maximumRssBytes = Math.max(maximumRssBytes, rss); minimumHostFreeBytes = Math.min(minimumHostFreeBytes, free);
    assert(rss < 512 * 1024 * 1024 && free >= 512 * 1024 * 1024, "Benchmark memory ceiling reached.");
    assert(performance.now() - started < 600_000, "Benchmark elapsed-time ceiling reached.");
  };
  try {
    check(); fixture = await chatFixture(undefined, { maxConnections: 4, statementTimeoutMs: 10_000 });
    const integrity = (await fixture.pool.query(`SELECT current_setting('session_replication_role') AS mode,
      (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND t.tgenabled NOT IN ('O','A')) AS "disabledTriggers",
      (SELECT count(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=current_schema() AND NOT c.convalidated) AS "unvalidatedConstraints"`)).rows[0];
    assert.deepEqual(integrity, { mode: "origin", disabledTriggers: 0, unvalidatedConstraints: 0 }); report.integrityPreflight = integrity;
    phase = "seed"; report.seed = await seed(fixture, config, check);
    const counts = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM chat_room) AS rooms,(SELECT count(*)::int FROM chat_room_member) AS memberships,(SELECT count(*)::int FROM chat_room_message) AS messages,(SELECT count(*)::int FROM chat_room_audit_event) AS "auditEvents"`)).rows[0];
    assert.equal(counts.rooms, config.rooms); assert.equal(counts.memberships, config.memberships); assert.equal(counts.messages, 0); report.seededCounts = counts; report.actualCounts = counts;
    phase = "operations"; const measured = await samples(fixture.pool, config, check); report.operationLatencies = measured.operationLatencies; report.statementMetrics = measured.statementMetrics;
    phase = "explain"; const collectedPlans = await plans(fixture.pool, fixture.schema, measured.capture, check); report.queryPlans = collectedPlans;
    assert(collectedPlans.every(plan => plan.status === "PASS"));
    const finalAuditCount = (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event')).rows[0].count;
    assert.equal(finalAuditCount, counts.auditEvents + 5, "Configuration samples create one audit each; rolled-back plans leave none.");
    report.actualCounts = { ...counts, auditEvents: finalAuditCount }; report.planWriteRollbackVerified = true;
    phase = "notification-isolation";
    const jobs = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM push_notification_job) AS push,(SELECT count(*)::int FROM email_notification_intent) AS email`)).rows[0];
    assert.deepEqual(jobs, { push: 0, email: 0 }); report.privateNotificationJobs = jobs; successful = true;
  } catch (error) { report.failurePhase = phase; report.errorCode = safeErrorCode(error); }
  finally {
    if (fixture) { try { await fixture.close(); report.ownedSchemaAndPoolCleaned = true; } catch { successful = false; report.ownedSchemaAndPoolCleaned = false; } }
    else { successful = false; report.ownedSchemaAndPoolCleaned = null; }
    process.off("SIGINT", abort); process.off("SIGTERM", abort);
    report.status = successful ? "PASS" : "FAIL"; report.elapsedMs = performance.now() - started;
    report.controllerResources = { maximumRssBytes, minimumHostFreeBytes, cpuMicroseconds: process.cpuUsage(cpuStarted), observations: "bounded operation/batch boundaries" };
    await ensureChatBenchmarkOutput(config.output); await writeFile(config.output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify({ status: report.status, counts: report.actualCounts ?? null, elapsedMs: report.elapsedMs, ownedSchemaAndPoolCleaned: report.ownedSchemaAndPoolCleaned }));
  if (!successful) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main().catch(() => { console.error("Administration benchmark rejected unsafe configuration or could not preserve its evidence."); process.exitCode = 1; });
