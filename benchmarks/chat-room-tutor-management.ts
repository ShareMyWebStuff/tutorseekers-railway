import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";
import type { TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { createTutorRoomRepository } from "../src/lib/chat-rooms/tutor-repository.js";
import { tutorRoomSorts, type TutorRoomQuery } from "../src/lib/chat-rooms/tutor-types.js";
import { ChatRoomError, type RoomStatus } from "../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL } from "../tests/chat-test-helpers.js";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms.js";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans.js";

const defaults = { rooms: 100, memberships: 1_000 } as const;
const hardLimits = { rooms: 10_000, memberships: 100_000 } as const;
// Normal account/profile and room guards run for every inserted row. Keep each
// seed statement small enough to retain the same ten-second statement timeout.
const batchMaximum = 100;
const controllerMemoryMaximum = 512 * 1024 * 1024;
const elapsedMaximumMs = 600_000;

export type TutorBenchmarkConfig = Readonly<{ rooms: number; memberships: number; highLoad: boolean; output: string }>;
export type TutorBenchmarkCohort = Readonly<{ label: string; ownerNumber: number; ownedRooms: number }>;
export type TutorBenchmarkRoomSeed = { number: number; ownerNumber: number | null; ordinal: number; status: RoomStatus; memberships: number; controlled: boolean };
type Fixture = Awaited<ReturnType<typeof chatFixture>>;
type Capture = ReturnType<typeof createPerformanceQueryCapture>;

export function tutorBenchmarkCohorts(rooms: number): readonly TutorBenchmarkCohort[] {
  assert([100, 1_000, 10_000].includes(rooms));
  return [
    { label: "owner-zero", ownerNumber: 1, ownedRooms: 0 },
    { label: "owner-one", ownerNumber: 2, ownedRooms: 1 },
    { label: "owner-fixed-25", ownerNumber: 3, ownedRooms: 25 },
    { label: rooms === 100 ? "owner-fifty" : "owner-hundred", ownerNumber: 4, ownedRooms: rooms === 100 ? 50 : 100 },
  ];
}

export function parseTutorBenchmarkConfig(args: readonly string[]): TutorBenchmarkConfig {
  const values = new Map<string, string>();
  let highLoad = false;
  for (let index = 0; index < args.length; index++) {
    assert(args[index].startsWith("--"), "Use named benchmark arguments.");
    const key = args[index].slice(2);
    if (key === "high-load") {
      assert(!highLoad, "Duplicate high-load acknowledgement.");
      highLoad = true;
      continue;
    }
    assert(["rooms", "memberships", "max-rooms", "max-memberships", "output"].includes(key) && !values.has(key), "Unknown or duplicate benchmark argument.");
    const value = args[++index];
    assert(value && !value.startsWith("--"), "An argument value is missing.");
    values.set(key, value);
  }
  const counts = {} as Record<keyof typeof defaults, number>;
  for (const dimension of ["rooms", "memberships"] as const) {
    const integer = (name: string, fallback: number) => {
      const raw = values.get(name) ?? String(fallback);
      assert(/^[1-9][0-9]*$/.test(raw), "Counts must be positive canonical integers.");
      const count = Number(raw);
      assert(Number.isSafeInteger(count), "Count exceeds the safe integer range.");
      return count;
    };
    counts[dimension] = integer(dimension, defaults[dimension]);
    const ceiling = integer(`max-${dimension}`, defaults[dimension]);
    assert(counts[dimension] <= ceiling && ceiling <= hardLimits[dimension], "The workload exceeds its explicit ceiling.");
    if (counts[dimension] > defaults[dimension]) {
      assert(highLoad && values.has(`max-${dimension}`), "Larger workloads require --high-load and explicit per-dimension ceilings.");
    }
  }
  assert([100, 1_000, 10_000].includes(counts.rooms), "Choose 100, 1000 or 10000 total rooms.");
  assert(counts.memberships >= counts.rooms, "The membership workload must cover the room population.");
  tutorBenchmarkRoomDistribution(counts);
  return { ...counts, highLoad, output: chatBenchmarkOutputPath(values.get("output") ?? "dist/chat-room-tutor-management/result.json") };
}

/** Fixed owner cohorts retain the same rooms and member counts as unrelated
 * tutor/platform populations grow. Draft tutor rooms contain only their owner. */
export function tutorBenchmarkRoomDistribution(config: Pick<TutorBenchmarkConfig, "rooms" | "memberships">): readonly TutorBenchmarkRoomSeed[] {
  const rooms: TutorBenchmarkRoomSeed[] = [];
  const statuses: readonly RoomStatus[] = ["draft", "active", "locked", "archived", "suspended", "active", "active"];
  for (const cohort of tutorBenchmarkCohorts(config.rooms)) {
    for (let ordinal = 1; ordinal <= cohort.ownedRooms; ordinal++) {
      const status = statuses[ordinal % statuses.length];
      rooms.push({ number: rooms.length + 1, ownerNumber: cohort.ownerNumber, ordinal, status, memberships: status === "draft" ? 1 : 10, controlled: true });
    }
  }
  const firstUnrelated = rooms.length + 1;
  for (let number = firstUnrelated; number <= config.rooms; number++) {
    const ordinal = number - firstUnrelated + 1;
    const ownerNumber = number % 5 === 0 ? null : 5 + Math.floor((ordinal - 1) / 10);
    const status = statuses[ordinal % statuses.length];
    rooms.push({ number, ownerNumber, ordinal, status, memberships: ownerNumber === null && status === "draft" ? 0 : 1, controlled: false });
  }
  let remaining = config.memberships - rooms.reduce((sum, room) => sum + room.memberships, 0);
  assert(remaining >= 0, "The requested membership population is smaller than the fixed cohorts.");
  const expandable = rooms.filter(room => !room.controlled && room.status !== "draft");
  const capacity = (room: TutorBenchmarkRoomSeed) => room.ownerNumber === null ? 10_000 : 100;
  assert(expandable.reduce((sum, room) => sum + capacity(room) - room.memberships, 0) >= remaining, "The normal room capacities cannot fit the requested population.");
  while (remaining > 0) {
    for (const room of expandable) {
      if (remaining === 0) break;
      if (room.memberships < capacity(room)) {
        room.memberships++;
        remaining--;
      }
    }
  }
  assert.equal(rooms.length, config.rooms);
  assert.equal(rooms.reduce((sum, room) => sum + room.memberships, 0), config.memberships);
  return rooms;
}

async function inTransaction(pool: Pool, operation: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await operation(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function seed(fixture: Fixture, config: TutorBenchmarkConfig, check: () => void) {
  const { pool } = fixture;
  const rooms = tutorBenchmarkRoomDistribution(config);
  const maximumOwner = Math.max(...rooms.map(room => room.ownerNumber ?? 0));
  const firstStudent = maximumOwner + 1;
  const accountCount = firstStudent + Math.max(...rooms.map(room => room.memberships));
  const started = performance.now();
  const progress = (phase: string, completed: number, total: number) => console.log(JSON.stringify({ phase: `tutor-room-benchmark.${phase}`, completed, total }));
  await pool.query('CREATE TABLE tutor_benchmark_account (n integer PRIMARY KEY,"userId" text NOT NULL UNIQUE,"identityId" uuid NOT NULL UNIQUE)');
  await pool.query('CREATE TABLE tutor_benchmark_room (n integer PRIMARY KEY,id uuid NOT NULL UNIQUE,members integer NOT NULL,"ownerN" integer,"targetStatus" text NOT NULL,ordinal integer NOT NULL)');
  for (let first = 0; first < accountCount; first += batchMaximum) {
    check();
    const last = Math.min(accountCount - 1, first + batchMaximum - 1);
    await inTransaction(pool, async client => {
      await client.query('INSERT INTO tutor_benchmark_account SELECT n,gen_random_uuid()::text,gen_random_uuid() FROM generate_series($1::int,$2::int) n', [first, last]);
      await client.query(`INSERT INTO "user" (id,name,email,"emailVerified",role)
        SELECT "userId",'Synthetic tutor management benchmark account',"userId"||'@example.test',true,
          CASE WHEN n=0 THEN 'admin' WHEN n<=$3 THEN 'tutor' ELSE 'student' END
        FROM tutor_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n`, [first, last, maximumOwner]);
      await client.query('INSERT INTO messaging_identity (id,"userId") SELECT "identityId","userId" FROM tutor_benchmark_account WHERE n BETWEEN $1 AND $2 ORDER BY n', [first, last]);
      await client.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus")
        SELECT "userId",'adult',CASE WHEN n<=$3 THEN 'verified' ELSE 'unverified' END,'enabled'
        FROM tutor_benchmark_account WHERE n BETWEEN $1 AND $2 AND n<>0 ORDER BY n`, [first, last, maximumOwner]);
    });
    progress("accounts", last + 1, accountCount);
  }
  for (let first = 0; first < rooms.length; first += batchMaximum) {
    check();
    const batch = rooms.slice(first, first + batchMaximum);
    const firstNumber = batch[0].number;
    const lastNumber = batch[batch.length - 1].number;
    await inTransaction(pool, async client => {
      await client.query(`INSERT INTO tutor_benchmark_room SELECT n,gen_random_uuid(),members,owner,status,ordinal
        FROM unnest($1::int[],$2::int[],$3::int[],$4::text[],$5::int[]) input(n,members,owner,status,ordinal)`,
      [batch.map(room => room.number), batch.map(room => room.memberships), batch.map(room => room.ownerNumber), batch.map(room => room.status), batch.map(room => room.ordinal)]);
      await client.query(`INSERT INTO chat_room (id,"ownershipType","ownerIdentityId","createdByIdentityId",name,description,subject,"educationLevel",visibility,audience,status,"postingMode","maxMembers")
        SELECT r.id,CASE WHEN r."ownerN" IS NULL THEN 'platform' ELSE 'tutor' END,owner."identityId",COALESCE(owner."identityId",admin."identityId"),
          'Synthetic teaching room '||lpad((r.ordinal%7)::text,2,'0'),'Synthetic bounded configuration.',
          CASE WHEN r.ordinal%2=0 THEN 'Mathematics' ELSE 'Science' END,'GCSE',
          CASE r.ordinal%3 WHEN 0 THEN 'public' WHEN 1 THEN 'approval_required' ELSE 'private' END,'adults',
          CASE WHEN r."targetStatus"='draft' THEN 'draft' ELSE 'active' END,
          CASE WHEN r."ownerN" IS NULL THEN 'all_members' WHEN r.ordinal%3=0 THEN 'owner_only' WHEN r.ordinal%3=1 THEN 'moderators_only' ELSE 'all_members' END,
          CASE WHEN r."ownerN" IS NULL THEN GREATEST(500,r.members) ELSE 100 END
        FROM tutor_benchmark_room r CROSS JOIN tutor_benchmark_account admin LEFT JOIN tutor_benchmark_account owner ON owner.n=r."ownerN"
        WHERE admin.n=0 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [firstNumber, lastNumber]);
      await client.query(`INSERT INTO chat_room_member ("roomId","identityId") SELECT r.id,a."identityId"
        FROM tutor_benchmark_room r JOIN tutor_benchmark_account a ON a.n=r."ownerN" WHERE r.n BETWEEN $1 AND $2 ORDER BY r.n`, [firstNumber, lastNumber]);
      await client.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType")
        SELECT r.id,COALESCE(owner."identityId",admin."identityId"),'room_created' FROM tutor_benchmark_room r CROSS JOIN tutor_benchmark_account admin
        LEFT JOIN tutor_benchmark_account owner ON owner.n=r."ownerN" WHERE admin.n=0 AND r.n BETWEEN $1 AND $2 ORDER BY r.n`, [firstNumber, lastNumber]);
    });
    progress("rooms", first + batch.length, rooms.length);
  }
  let roomNumbers: number[] = [];
  let accountNumbers: number[] = [];
  let memberships = rooms.filter(room => room.ownerNumber !== null).length;
  const flush = async () => {
    if (roomNumbers.length === 0) return;
    check();
    await pool.query(`INSERT INTO chat_room_member ("roomId","identityId","membershipRole")
      SELECT r.id,a."identityId",CASE WHEN a.n=$3 THEN 'moderator' ELSE 'member' END
      FROM unnest($1::int[],$2::int[]) input(room,member) JOIN tutor_benchmark_room r ON r.n=input.room JOIN tutor_benchmark_account a ON a.n=input.member
      ORDER BY r.n,a.n`, [roomNumbers, accountNumbers, firstStudent]);
    memberships += roomNumbers.length;
    roomNumbers = [];
    accountNumbers = [];
    if (memberships % 10_000 < batchMaximum || memberships === config.memberships) progress("memberships", memberships, config.memberships);
  };
  for (const room of rooms) {
    const tutorOwned = room.ownerNumber !== null;
    for (let slot = tutorOwned ? 2 : 1; slot <= room.memberships; slot++) {
      roomNumbers.push(room.number);
      accountNumbers.push(firstStudent + slot - (tutorOwned ? 2 : 1));
      if (roomNumbers.length === batchMaximum) await flush();
    }
  }
  await flush();
  assert.equal(memberships, config.memberships);
  for (let first = 1; first <= config.rooms; first += batchMaximum) {
    check();
    const last = Math.min(config.rooms, first + batchMaximum - 1);
    await inTransaction(pool, async client => {
      await client.query(`UPDATE chat_room r SET status=seed."targetStatus",
        "expiresAt"=CASE WHEN seed.n%11=0 THEN r."createdAt"+interval '1 microsecond' ELSE NULL END
        FROM tutor_benchmark_room seed WHERE r.id=seed.id AND seed.n BETWEEN $1 AND $2`, [first, last]);
      await client.query(`INSERT INTO chat_room_audit_event ("roomId","actorIdentityId","eventType",metadata)
        SELECT r.id,admin."identityId",'room_status_changed',jsonb_build_object('previousStatus','active','status',r."targetStatus")
        FROM tutor_benchmark_room r CROSS JOIN tutor_benchmark_account admin
        WHERE admin.n=0 AND r.n BETWEEN $1 AND $2 AND r."targetStatus" IN ('locked','archived','suspended')`, [first, last]);
    });
  }
  // Model a historical owner losing verification after valid room admission.
  await pool.query(`UPDATE messaging_profile p SET "tutorVerificationStatus"='unverified'
    FROM tutor_benchmark_account a WHERE a.n=5 AND p."userId"=a."userId"`);
  for (const table of ["user", "messaging_identity", "messaging_profile", "chat_room", "chat_room_member", "chat_room_audit_event", "tutor_benchmark_account", "tutor_benchmark_room"]) {
    check();
    await pool.query(`ANALYZE "${table}"`);
  }
  return { durationMs: performance.now() - started, accounts: accountCount, tutorAccounts: maximumOwner, maximumSqlBatchRows: batchMaximum,
    platformRooms: rooms.filter(room => room.ownerNumber === null).length,
    tutorRooms: rooms.filter(room => room.ownerNumber !== null).length,
    ineligibleOwnerRooms: rooms.filter(room => room.ownerNumber === 5).length,
    compulsoryOwnerOccupiesOneSlot: true, ordinaryDraftAdmissions: 0, constraintsAndTriggers: "enabled-origin" };
}

function safeErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
    ? error.code : "BENCHMARK_FAILED";
}

async function collectPlans(pool: Pool, schema: string, capture: Capture, check: () => void) {
  assert.match(schema, /^chat_test_[a-f0-9]{32}$/);
  const reports = [];
  for (const query of capture.privateQueries()) {
    check();
    if (!/\b(?:FROM|UPDATE|INSERT INTO)\s+chat_room(?:\s|_|$)/i.test(query.text)) continue;
    const write = /^\s*UPDATE chat_room SET /i.test(query.text) || /^\s*INSERT INTO chat_room_audit_event\b/i.test(query.text);
    if (query.writes && !write) continue;
    const base = { operation: query.label, statementSha256: createHash("sha256").update(query.text).digest("hex"), analyzed: true, rolledBackWrite: write };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const scope = (await client.query<{ schema: string; mode: string }>("SELECT current_schema() AS schema,current_setting('session_replication_role') AS mode")).rows[0];
      assert.equal(scope.schema, schema);
      assert.equal(scope.mode, "origin");
      await client.query("SET LOCAL statement_timeout='10000ms'");
      await client.query("SET LOCAL lock_timeout='2000ms'");
      const result = await client.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.text}`, [...query.values]);
      reports.push({ ...base, status: "PASS", ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"]) });
    } catch (error) {
      reports.push({ ...base, status: "FAIL", errorCode: safeErrorCode(error) });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  return reports;
}

async function actorFor(pool: Pool, accountNumber: number): Promise<TrustedMessagingActor> {
  const account = (await pool.query<{ userId: string }>('SELECT "userId" FROM tutor_benchmark_account WHERE n=$1', [accountNumber])).rows[0];
  assert(account);
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO "session" (id,"expiresAt",token,"updatedAt","userId")
    VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`, [sessionId, randomUUID(), account.userId]);
  return chatActorFor({ userId: account.userId, sessionId });
}

async function samples(fixture: Fixture, config: TutorBenchmarkConfig, check: () => void) {
  const { pool } = fixture;
  const reports = [];
  let configurationUpdates = 0;
  for (const cohort of tutorBenchmarkCohorts(config.rooms)) {
    check();
    const actor = await actorFor(pool, cohort.ownerNumber);
    const capture = createPerformanceQueryCapture(pool, { maxQueries: 256 });
    const repository = createTutorRoomRepository(capture.pool);
    const operationDurations = new Map<string, number[]>();
    const measure = async <Result>(label: string, run: () => Promise<Result>) => {
      check();
      const started = performance.now();
      try { return await capture.run(label, run); }
      finally { operationDurations.set(label, [...(operationDurations.get(label) ?? []), performance.now() - started]); }
    };
    const expected = (await pool.query<{ id: string; status: RoomStatus; members: number; expired: boolean }>(`SELECT seed.id,seed."targetStatus" AS status,seed.members,
      room."expiresAt" IS NOT NULL AS expired FROM tutor_benchmark_room seed JOIN chat_room room ON room.id=seed.id
      WHERE seed."ownerN"=$1 ORDER BY seed.ordinal`, [cohort.ownerNumber])).rows;
    assert.equal(expected.length, cohort.ownedRooms);
    const ownedIds = new Set(expected.map(room => room.id));
    const activeMemberships = expected.filter(room => room.status !== "suspended").reduce((sum, room) => sum + room.members, 0);
    await measure("tutor-initial-overview", async () => {
      const statistics = await repository.getTutorRoomStatistics(actor);
      assert.equal(statistics.totalRooms, cohort.ownedRooms);
      assert.equal(statistics.activeMemberships, activeMemberships);
      const page = await repository.listOwnedTutorRooms(actor);
      assert(page.items.length <= 20 && page.items.every(room => ownedIds.has(room.id)));
    });
    for (let sample = 0; sample < 5; sample++) {
      await measure("tutor-overview", async () => {
        await repository.getTutorRoomStatistics(actor);
        return repository.listOwnedTutorRooms(actor);
      });
      await measure("tutor-statistics", () => repository.getTutorRoomStatistics(actor));
      await measure("tutor-list", () => repository.listOwnedTutorRooms(actor));
      await measure("tutor-filtered-list", () => repository.listOwnedTutorRooms(actor, { status: "active", visibility: "public" }));
      await measure("tutor-name-search", () => repository.listOwnedTutorRooms(actor, { search: "Synthetic teaching room 01" }));
      await measure("tutor-subject-search", () => repository.listOwnedTutorRooms(actor, { search: "Mathematics" }));
    }
    const sortVerifications = [];
    for (const sort of tutorRoomSorts) {
      let keysetPageReads = 0;
      for (let repetition = 0; repetition < 5; repetition++) {
        const found: string[] = [];
        let cursor: string | undefined;
        do {
          const query: TutorRoomQuery = { sort, ...(cursor ? { cursor } : {}) };
          const operation = `${cursor ? "tutor-keyset" : "tutor-sort"}-${sort.replaceAll("_", "-")}`;
          const page = await measure(operation, () => repository.listOwnedTutorRooms(actor, query));
          if (cursor) keysetPageReads++;
          for (const room of page.items) {
            assert(ownedIds.has(room.id));
            if (room.kind === "suspended") assert.deepEqual(Object.keys(room).sort(), ["availability", "id", "kind", "name", "status"]);
            found.push(room.id);
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        assert.equal(found.length, cohort.ownedRooms);
        assert.equal(new Set(found).size, cohort.ownedRooms);
      }
      sortVerifications.push({ sort, repetitions: 5, rowsPerRepetition: cohort.ownedRooms, keysetPageReads });
    }
    const manageable = expected.find(room => room.status !== "suspended" && !room.expired);
    if (manageable) {
      for (let sample = 0; sample < 5; sample++) {
        await measure("tutor-room-details", () => repository.getTutorRoomForManagement(actor, { roomId: manageable.id }));
        await measure("tutor-membership-summary", () => repository.getTutorRoomMembershipSummary(actor, { roomId: manageable.id }));
      }
      const current = await repository.getTutorRoomForManagement(actor, { roomId: manageable.id });
      assert.equal(current.kind, "manageable");
      if (current.kind !== "manageable") throw new Error("A managed sample is required.");
      let currentVersion = current.version;
      for (let sample = 0; sample < 5; sample++) {
        const updated = await measure("tutor-configuration-update", () => repository.updateOwnedTutorRoom(actor, {
          roomId: manageable.id, expectedVersion: currentVersion, subject: `Synthetic benchmark subject ${sample}`,
        }));
        currentVersion = updated.version;
        configurationUpdates++;
      }
    }
    const suspended = expected.find(room => room.status === "suspended");
    if (suspended) {
      const summary = await measure("tutor-suspended-summary", () => repository.getTutorRoomForManagement(actor, { roomId: suspended.id }));
      assert.deepEqual(Object.keys(summary).sort(), ["availability", "id", "kind", "name", "status"]);
      await assert.rejects(() => repository.getTutorRoomMembershipSummary(actor, { roomId: suspended.id }), error => error instanceof ChatRoomError && error.reason === "ROOM_UNAVAILABLE");
    }
    assert(!capture.truncated);
    const latencies = [...operationDurations].map(([operation, values]) => {
      const sorted = [...values].sort((left, right) => left - right);
      const percentile = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
      return { operation, samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), maximumMs: sorted[sorted.length - 1] };
    });
    const queryPlans = await collectPlans(pool, fixture.schema, capture, check);
    assert(queryPlans.every(plan => plan.status === "PASS"));
    reports.push({ cohort: cohort.label, ownedRooms: cohort.ownedRooms, unrelatedRooms: config.rooms - cohort.ownedRooms,
      activeMembershipsExcludingSuspended: activeMemberships,
      compulsoryOwnerMemberships: cohort.ownedRooms,
      membershipPopulationIncludingSuspended: expected.reduce((sum, room) => sum + room.members, 0),
      suspendedRooms: expected.filter(room => room.status === "suspended").length,
      latencies, statementMetrics: capture.metrics(), sortVerifications, queryPlans });
  }
  const ineligible = await actorFor(pool, 5);
  await assert.rejects(() => createTutorRoomRepository(pool).getTutorRoomStatistics(ineligible), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED");
  return { cohorts: reports, configurationUpdates, ineligibleOwnerReadDenied: true };
}

async function main() {
  const config = parseTutorBenchmarkConfig(process.argv.slice(2));
  chatTestDatabaseURL();
  await ensureChatBenchmarkOutput(config.output);
  const started = performance.now();
  const cpuStarted = process.cpuUsage();
  const cancellation = new AbortController();
  const abort = () => cancellation.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let fixture: Fixture | undefined;
  let successful = false;
  let phase = "fixture";
  let maximumRssBytes = 0;
  let minimumHostFreeBytes = Number.POSITIVE_INFINITY;
  const report: Record<string, unknown> = {
    version: 1, kind: "isolated-owned-tutor-room-query-benchmark", measuredAt: new Date().toISOString(),
    requestedCounts: { rooms: config.rooms, memberships: config.memberships },
    environment: { node: process.version, logicalCpus: cpus().length, hostMemoryBytes: totalmem() },
    limits: { applicationPool: 4, fixtureControlPool: 1, connectionTimeoutMs: 2_000, statementTimeoutMs: 10_000,
      batchRows: batchMaximum, controllerRssBytes: controllerMemoryMaximum, minimumHostFreeBytes: controllerMemoryMaximum, elapsedMs: elapsedMaximumMs },
    expectedOwnedDatabaseLimits: { cpuCores: 2, memoryBytes: 512 * 1024 * 1024, verification: "Root resource ledger required; this program does not configure or certify container limits." },
    noRawSqlRoomOrAccountIdsBodiesCredentialsOrConfiguration: true,
    limitations: [
      "Synthetic local repository evidence, not HTTP, browser, realtime or production capacity certification.",
      "Initial overview is one sample after ANALYZE; five subsequent operation samples are warm sequential queries, not cold-cache guarantees.",
      "The fixed 25-room cohort has identical membership distribution across all tiers. The 100-room cohort exists only in the 1000/10000 tiers; the 100-room dataset uses an explicit 50-room comparison cohort.",
      "Five sort modes each paginate all owned rows five times; keyset sample counts depend on the actual page count.",
      "Controller resource observations occur between bounded operations/batches, not as continuous process telemetry.",
    ],
  };
  const check = () => {
    cancellation.signal.throwIfAborted();
    const rss = process.memoryUsage().rss;
    const free = freemem();
    maximumRssBytes = Math.max(maximumRssBytes, rss);
    minimumHostFreeBytes = Math.min(minimumHostFreeBytes, free);
    assert(rss < controllerMemoryMaximum && free >= controllerMemoryMaximum, "Benchmark memory ceiling reached.");
    assert(performance.now() - started < elapsedMaximumMs, "Benchmark time ceiling reached.");
  };
  try {
    check();
    fixture = await chatFixture(undefined, { maxConnections: 4, statementTimeoutMs: 10_000 });
    const integrity = (await fixture.pool.query(`SELECT current_setting('session_replication_role') AS mode,
      (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=current_schema() AND t.tgenabled NOT IN ('O','A')) AS "disabledTriggers",
      (SELECT count(*)::int FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
        WHERE n.nspname=current_schema() AND NOT c.convalidated) AS "unvalidatedConstraints"`)).rows[0];
    assert.deepEqual(integrity, { mode: "origin", disabledTriggers: 0, unvalidatedConstraints: 0 });
    report.integrityPreflight = integrity;
    phase = "seed";
    report.seed = await seed(fixture, config, check);
    const counts = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM chat_room) AS rooms,
      (SELECT count(*)::int FROM chat_room_member) AS memberships,(SELECT count(*)::int FROM chat_room_message) AS messages,
      (SELECT count(*)::int FROM chat_room_audit_event) AS "auditEvents"`)).rows[0];
    assert.equal(counts.rooms, config.rooms);
    assert.equal(counts.memberships, config.memberships);
    assert.equal(counts.messages, 0);
    report.seededCounts = counts;
    phase = "owned-query-operations-and-plans";
    const measured = await samples(fixture, config, check);
    report.cohorts = measured.cohorts;
    report.ineligibleOwnerReadDenied = measured.ineligibleOwnerReadDenied;
    const auditCount = (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event')).rows[0].count;
    assert.equal(auditCount, counts.auditEvents + measured.configurationUpdates, "Canonical updates audit once; rolled-back plan writes leave no audit.");
    report.actualCounts = { ...counts, auditEvents: auditCount };
    report.configurationUpdates = measured.configurationUpdates;
    report.planWriteRollbackVerified = true;
    phase = "notification-isolation";
    const jobs = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM push_notification_job) AS push,
      (SELECT count(*)::int FROM email_notification_intent) AS email`)).rows[0];
    assert.deepEqual(jobs, { push: 0, email: 0 });
    report.privateNotificationJobs = jobs;
    successful = true;
  } catch (error) {
    report.failurePhase = phase;
    report.errorCode = safeErrorCode(error);
  } finally {
    if (fixture) {
      try { await fixture.close(); report.ownedSchemaAndPoolCleaned = true; }
      catch { successful = false; report.ownedSchemaAndPoolCleaned = false; }
    } else {
      successful = false;
      report.ownedSchemaAndPoolCleaned = null;
    }
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    report.status = successful ? "PASS" : "FAIL";
    report.elapsedMs = performance.now() - started;
    report.controllerResources = { maximumRssBytes, minimumHostFreeBytes, cpuMicroseconds: process.cpuUsage(cpuStarted), observations: "bounded operation/batch boundaries" };
    await ensureChatBenchmarkOutput(config.output);
    await writeFile(config.output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  }
  console.log(JSON.stringify({ status: report.status, actualCounts: report.actualCounts ?? null, elapsedMs: report.elapsedMs, ownedSchemaAndPoolCleaned: report.ownedSchemaAndPoolCleaned }));
  if (!successful) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) {
  void main().catch(() => {
    console.error("Tutor room benchmark rejected unsafe configuration or could not preserve its evidence.");
    process.exitCode = 1;
  });
}
