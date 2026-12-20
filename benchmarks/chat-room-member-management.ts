import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { Client, type Pool } from "pg";
import { createMemberManagementRepository } from "../src/lib/chat-rooms/member-management-repository";
import { canSendRoomMessage } from "../src/lib/chat-rooms/permissions";
import { withChatRoomTransaction } from "../src/lib/chat-rooms/transactions";
import type { ManagedMemberAction, ManagedMemberActionResult } from "../shared/chat-room-member-management";
import type { ManagedPostingMuteResult, PostingMuteAction, PostingMuteDuration } from "../shared/chat-room-posting-mutes";
import { chatTestDatabaseURL } from "../tests/chat-test-helpers";
import { chatBenchmarkOutputPath, ensureChatBenchmarkOutput } from "./chat-rooms";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "./performance/sql-plans";
import { createMemberBenchmarkFixture, memberBenchmarkFailure, memberBenchmarkNames } from "./chat-room-member-management-fixture";

export const memberManagementPopulations = [25, 100, 250, 500, 1000] as const;
export const memberManagementScenarioNames = ["first-page", "subsequent-page", "display-name-search", "status-filter", "role-filter", "member-details", "restriction-inspection", "posting-inspection", "remove", "restrict", "ban", "reinstate", "mute", "extend", "revoke", "effective-posting-permission"] as const;
const warmups = 5, samples = 100;
export function parseMemberManagementBenchmarkOptions(args: readonly string[]) {
  assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Only --output <new ignored JSON file> is supported.");
  return { output: chatBenchmarkOutputPath(args[1] ?? "dist/chat-room-member-management-benchmark/result.json") };
}
export function memberManagementDistribution(values: readonly number[]) {
  assert(values.length > 0 && values.every(value => Number.isFinite(value) && value >= 0));
  const sorted = [...values].sort((a, b) => a - b), at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
  return { samples: values.length, medianMs: at(.5), p95Ms: at(.95), p99Ms: at(.99), maximumMs: sorted.at(-1)! };
}

type Statement = { statements: number; writeStatements: number; affectedRows: number; totalDatabaseMs: number; maximumStatementMs: number };
/** Counts explicit client DML separately from trigger effects. Canonical audit
 * and receipt row totals independently prove committed writes and uniqueness. */
function statementMeter(pool: Pool) {
  let current: Statement | null = null;
  const wrap = <T extends object>(target: T): T => new Proxy(target, { get(object, key) {
    const member: unknown = Reflect.get(object, key);
    if (key === "connect" && typeof member === "function") return async () => wrap(await Reflect.apply(member, object, []));
    if (key === "query" && typeof member === "function") return async (...args: unknown[]) => {
      const own = current, text = typeof args[0] === "string" ? args[0] : "", at = performance.now();
      const result = await Reflect.apply(member, object, args);
      if (own) {
        const duration = performance.now() - at; own.statements++; own.totalDatabaseMs += duration; own.maximumStatementMs = Math.max(own.maximumStatementMs, duration);
        if (/\bINSERT\s+INTO\b|\bUPDATE\s+(?!OF\b|SKIP\b|NOWAIT\b)"?[A-Za-z_][A-Za-z0-9_]*"?|\bDELETE\s+FROM\b/i.test(text)) { own.writeStatements++; own.affectedRows += result.rowCount ?? 0; }
      }
      return result;
    };
    return typeof member === "function" ? member.bind(object) : member;
  } });
  return { pool: wrap(pool), async measure<T>(operation: () => Promise<T>) {
    assert.equal(current, null); const count: Statement = { statements: 0, writeStatements: 0, affectedRows: 0, totalDatabaseMs: 0, maximumStatementMs: 0 }; current = count;
    try { return { result: await operation(), count }; } finally { current = null; }
  } };
}

export async function runMemberManagementBenchmark(output: string) {
  chatTestDatabaseURL(); await ensureChatBenchmarkOutput(output);
  const started = performance.now(), cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
  const initialMemory = process.memoryUsage();
  let maximumRssBytes = initialMemory.rss, maximumHeapBytes = initialMemory.heapUsed, memorySamples = 1, phase = "seed", success = false;
  const report: Record<string, unknown> = { version: 1, kind: "native-postgresql-member-management", startedAt: new Date().toISOString(), warmups, measuredSamples: samples,
    environment: { node: process.version, platform: process.platform, cpu: cpus()[0]?.model, logicalCpus: cpus().length, hostMemoryBytes: totalmem() },
    scope: "Real PostgreSQL and canonical authorised repository operations. Preparation and canonical reset are outside operation latency. No network/browser latency or production-capacity claim.",
    writeMeasurement: "Explicit application SQL DML statements/affected rows; trigger-created audit, receipt and layer totals are recorded separately.", scenarios: [], queryPlans: [] };
  let ownedFixture: Awaited<ReturnType<typeof createMemberBenchmarkFixture>> | undefined;
  const failures: unknown[] = [];
  const check = () => { const memory = process.memoryUsage(); memorySamples++; maximumRssBytes = Math.max(maximumRssBytes, memory.rss); maximumHeapBytes = Math.max(maximumHeapBytes, memory.heapUsed); assert(memory.rss < 1024 ** 3, "Qualification controller exceeded its explicit 1GiB process bound."); };
  let observer: Client | undefined, observerTimer: ReturnType<typeof setTimeout> | undefined, observerWork: Promise<void> | undefined, observing = true;
  const locks = { samples: 0, samplesWithWaiters: 0, maximumWaiters: 0, maximumWaitingStatementAgeMs: 0, unavailable: false };
  const sampleLocks = async () => {
    const fixture = ownedFixture;
    if (!observing || !observer || !fixture) return;
    try {
      const value = (await observer.query<{ waiters: number; oldestMs: number }>(`SELECT count(*)::int AS waiters,COALESCE(max(extract(epoch FROM clock_timestamp()-query_start)*1000),0)::float8 AS "oldestMs"
        FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'`, [`chat_fixture_${fixture.schema.slice("chat_test_".length).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5")}`])).rows[0];
      locks.samples++; if (value.waiters) locks.samplesWithWaiters++; locks.maximumWaiters = Math.max(locks.maximumWaiters, value.waiters); locks.maximumWaitingStatementAgeMs = Math.max(locks.maximumWaitingStatementAgeMs, value.oldestMs);
    } catch { locks.unavailable = true; }
    finally { if (observing) observerTimer = setTimeout(() => { observerWork = sampleLocks(); }, 250); }
  };
  try {
    const fixture = await createMemberBenchmarkFixture(memberManagementPopulations, true, step => { phase = `seed-${step}`; }); ownedFixture = fixture;
    report.database = fixture.configuration;
    report.seededRooms = fixture.rooms.map(({ members, ownershipType, actorAuthority, capacity }) => ({ members, ownershipType, actorAuthority, capacity }));
    observer = new Client({ connectionString: fixture.connectionString, application_name: "member_management_lock_observer" }); await observer.connect(); observerWork = sampleLocks();
    const receiptBaseline = Number((await fixture.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM chat_room_member_moderation_operation')).rows[0].count);
    const ids = new Set<string>(); let actualMutations = 0;
    for (const room of fixture.rooms) {
      const meter = statementMeter(fixture.pool), capture = createPerformanceQueryCapture(meter.pool, { maxQueries: 512 });
      const management = createMemberManagementRepository(capture.pool, { cursorSecret: fixture.secret, postingMutesEnabled: true }), actor = fixture.actors.owner;
      const target = fixture.accounts[2];
      const reference = async (search = memberBenchmarkNames.target) => { const page = await management.listManagedMembers(actor, { roomId: room.id, search }); assert.equal(page.items.length, 1); return page.items[0].memberRef; };
      const prepareMember = async (action: ManagedMemberAction) => {
        const review = await management.reviewManagedMember(actor, { roomId: room.id, memberRef: await reference() });
        const capability = review.actions.find(value => value.action === action); assert(capability, `Current ${action} capability is required.`);
        const clientActionId = randomUUID(); assert(!ids.has(clientActionId)); ids.add(clientActionId);
        return { roomId: room.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId, reasonCode: "administrative_correction" as const, confirmed: true as const } };
      };
      const member = async (action: ManagedMemberAction) => { const result = await management.actManagedMember(actor, await prepareMember(action)); assert.equal(result.idempotent, false); actualMutations++; return result; };
      const preparePosting = async (action: PostingMuteAction, duration?: PostingMuteDuration) => {
        const review = await management.reviewManagedPostingMute(actor, { roomId: room.id, memberRef: await reference() });
        const capability = review.actions.find(value => value.action === action && value.authority === room.actorAuthority); assert(capability, `Current ${action} posting capability is required.`);
        const clientActionId = randomUUID(); assert(!ids.has(clientActionId)); ids.add(clientActionId);
        return { roomId: room.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId, reasonCode: "administrative_correction" as const, confirmed: true as const, ...(duration ? { duration } : {}) } };
      };
      const posting = async (action: PostingMuteAction, duration?: PostingMuteDuration) => { const result = await management.actManagedPostingMute(actor, await preparePosting(action, duration)); assert.equal(result.idempotent, false); actualMutations++; return result; };
      const resetMembership = async () => {
        const state = await fixture.core.getMembershipForManagement(actor, { roomId: room.id, userId: target.userId });
        if (state.membershipStatus !== "active") await member("reinstate");
      };
      const records: unknown[] = [];
      const measure = async <T>(name: typeof memberManagementScenarioNames[number], limit: number, prepare: () => Promise<() => Promise<T>>, verify: (value: T) => void) => {
        phase = `${room.members}-${name}`; const times: number[] = [], counts: Statement[] = []; const stageCpu = process.cpuUsage(), stageMemory = process.memoryUsage();
        for (let index = -warmups; index < samples; index++) {
          check(); const operation = await prepare(), at = performance.now();
          const value = await capture.run(name, () => meter.measure(operation)); const elapsed = performance.now() - at;
          verify(value.result); if (index >= 0) { times.push(elapsed); counts.push(value.count); }
        }
        const latency = memberManagementDistribution(times), statementCounts = counts.map(value => value.statements), writes = counts.map(value => value.writeStatements);
        const metrics = { name, population: room.members, ownershipType: room.ownershipType, actorAuthority: room.actorAuthority, ...latency, targetP95Ms: limit, targetPassed: latency.p95Ms < limit,
          queryCount: { minimum: Math.min(...statementCounts), maximum: Math.max(...statementCounts), median: memberManagementDistribution(statementCounts).medianMs },
          explicitWriteStatements: { minimum: Math.min(...writes), maximum: Math.max(...writes), total: writes.reduce((sum, value) => sum + value, 0) },
          explicitAffectedRows: counts.reduce((sum, value) => sum + value.affectedRows, 0), databaseTiming: memberManagementDistribution(counts.map(value => value.totalDatabaseMs)),
          maximumStatementMs: Math.max(...counts.map(value => value.maximumStatementMs)), cpuMicroseconds: process.cpuUsage(stageCpu), memoryBeforeBytes: stageMemory.heapUsed, memoryAfterBytes: process.memoryUsage().heapUsed };
        records.push(metrics); (report.scenarios as unknown[]).push(metrics);
        assert.equal(new Set(statementCounts).size, 1, `${name} statement count must remain bounded and stable.`);
      };
      const first = await management.listManagedMembers(actor, { roomId: room.id, limit: 10 }); assert(first.nextCursor);
      const detailRef = await reference(), restrictionRef = await reference("Synthetic Member 0014"), postingRef = await reference("Synthetic Member 0009");
      await measure("first-page", 200, async () => () => management.listManagedMembers(actor, { roomId: room.id }), value => { assert.equal(value.summary.total, room.members); assert.equal(value.items.length, 25); });
      await measure("subsequent-page", 200, async () => () => management.listManagedMembers(actor, { roomId: room.id, limit: 10, cursor: first.nextCursor! }), value => { assert.equal(value.items.length, 10); });
      await measure("display-name-search", 200, async () => () => management.listManagedMembers(actor, { roomId: room.id, search: "Synthetic Member 00" }), value => { assert(value.summary.total > 0); assert(value.items.length <= 25); });
      await measure("status-filter", 200, async () => () => management.listManagedMembers(actor, { roomId: room.id, status: "banned" }), value => { assert(value.summary.banned > 0); assert(value.items.every(item => item.membershipStatus === "banned")); });
      await measure("role-filter", 200, async () => () => management.listManagedMembers(actor, { roomId: room.id, role: "moderator" }), value => { assert(value.summary.total > 0); assert(value.items.every(item => item.roomRole === "moderator")); });
      await measure("member-details", 150, async () => () => management.getManagedMember(actor, { roomId: room.id, memberRef: detailRef }), value => { assert.equal(value.displayName, memberBenchmarkNames.target); });
      await measure("restriction-inspection", 150, async () => () => management.reviewManagedMember(actor, { roomId: room.id, memberRef: restrictionRef }), value => { assert.equal(value.detail.restrictions.length, room.ownershipType === "tutor" ? 2 : 1); assert.equal(value.detail.higherAuthorityRestriction, room.ownershipType === "platform"); assert.equal(value.detail.effectiveRestrictionStatus, "banned"); });
      await measure("posting-inspection", 150, async () => () => management.reviewManagedPostingMute(actor, { roomId: room.id, memberRef: postingRef }), value => { assert(value.postingMute.muted); assert(value.higherAuthorityMute); });
      for (const action of ["remove", "restrict", "ban"] as const) await measure<ManagedMemberActionResult>(action, 200, async () => { await resetMembership(); const request = await prepareMember(action); return async () => { const result = await management.actManagedMember(actor, request); actualMutations++; return result; }; }, value => { assert.equal(value.idempotent, false); assert.equal(value.detail?.membershipStatus, { remove: "removed", restrict: "restricted", ban: "banned" }[action]); });
      await measure<ManagedMemberActionResult>("reinstate", 200, async () => { await resetMembership(); await member("remove"); const request = await prepareMember("reinstate"); return async () => { const result = await management.actManagedMember(actor, request); actualMutations++; return result; }; }, value => { assert.equal(value.idempotent, false); assert.equal(value.detail?.membershipStatus, "active"); });
      await measure<ManagedPostingMuteResult>("mute", 200, async () => { const review = await management.reviewManagedPostingMute(actor, { roomId: room.id, memberRef: await reference() }); if (review.postingMute.muted) await posting("revoke"); const request = await preparePosting("mute", "5_minutes"); return async () => { const result = await management.actManagedPostingMute(actor, request); actualMutations++; return result; }; }, value => { assert.equal(value.idempotent, false); assert(value.review.postingMute.muted); });
      await measure<ManagedPostingMuteResult>("extend", 200, async () => { await posting("revoke"); await posting("mute", "5_minutes"); const request = await preparePosting("extend", "15_minutes"); return async () => { const result = await management.actManagedPostingMute(actor, request); actualMutations++; return result; }; }, value => { assert.equal(value.idempotent, false); assert(value.review.postingMute.expiresAt); assert(Date.parse(value.review.postingMute.expiresAt!) - Date.parse(value.review.postingMute.serverNow) > 14 * 60_000); });
      await measure<ManagedPostingMuteResult>("revoke", 200, async () => { const review = await management.reviewManagedPostingMute(actor, { roomId: room.id, memberRef: await reference() }); if (!review.postingMute.muted) await posting("mute", "5_minutes"); const request = await preparePosting("revoke"); return async () => { const result = await management.actManagedPostingMute(actor, request); actualMutations++; return result; }; }, value => { assert.equal(value.idempotent, false); assert.equal(value.review.postingMute.muted, false); });
      await measure("effective-posting-permission", 150, async () => () => withChatRoomTransaction(capture.pool, fixture.actors.target, { roomId: room.id, postingMute: true }, async tx => canSendRoomMessage(tx.context)), value => assert(value.allowed));
      assert(!capture.truncated, "SQL capture must not silently omit representative statements.");
      if (room.members === 1000) {
        const queries = capture.privateQueries(), selected = [queries.find(query => query.label === "first-page" && query.text.includes("WITH visible AS MATERIALIZED")), queries.find(query => query.label === "first-page" && query.text.includes("targets AS (SELECT DISTINCT unnest"))];
        assert(selected.every(Boolean));
        for (const query of selected) {
          const client = await fixture.pool.connect();
          try { await client.query("BEGIN"); const result = await client.query(`EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ${query!.text}`, [...query!.values]); (report.queryPlans as unknown[]).push({ kind: query!.text.includes("WITH visible") ? "member-list" : "effective-mute-batch", statementSha256: createHash("sha256").update(query!.text).digest("hex"), ...sanitizePerformancePlan(result.rows[0]["QUERY PLAN"]) }); }
          finally { await client.query("ROLLBACK"); client.release(); }
        }
      }
      console.log(JSON.stringify({ phase: "member-management-population-complete", members: room.members, ownershipType: room.ownershipType, actorAuthority: room.actorAuthority, scenarios: records.length, missedTargets: records.filter(value => !(value as { targetPassed: boolean }).targetPassed).length }));
    }
    const receipt = (await fixture.pool.query<{ total: string; distinct: string }>('SELECT count(*)::text AS total,count(DISTINCT ("actorIdentityId","clientActionId"))::text AS distinct FROM chat_room_member_moderation_operation')).rows[0];
    assert.equal(Number(receipt.total) - receiptBaseline, actualMutations, "Every confirmed state change must have exactly one durable operation receipt."); assert.equal(receipt.total, receipt.distinct);
    report.committedWrites = (await fixture.pool.query(`SELECT (SELECT count(*)::int FROM chat_room_audit_event) AS audit_rows,(SELECT count(*)::int FROM chat_room_member_moderation_operation) AS receipt_rows,
      (SELECT count(*)::int FROM chat_room_restriction) AS restriction_slots,(SELECT count(*)::int FROM chat_room_posting_mute) AS mute_slots,(SELECT count(*)::int FROM chat_room_message) AS original_messages`)).rows[0];
    report.confirmedMutations = actualMutations; report.duplicateConfirmedActions = 0;
    const results = report.scenarios as { name: string; population: number; ownershipType: string; actorAuthority: string; queryCount: { maximum: number }; targetPassed: boolean }[];
    report.queryCountContexts = ["tutor", "platform"].map(ownershipType => {
      const first = results.filter(value => value.name === "first-page" && value.ownershipType === ownershipType), counts = first.map(value => value.queryCount.maximum);
      assert.equal(new Set(counts).size, 1, `First-page SQL count must not grow within the legitimate ${ownershipType} authority context.`);
      return { ownershipType, actorAuthority: first[0].actorAuthority, populations: first.map(value => value.population), firstPageStatementCounts: counts };
    });
    report.missedTargets = results.filter(value => !value.targetPassed);
    assert.equal((report.missedTargets as unknown[]).length, 0, "A required member-management latency target was missed; retain the actual report for investigation.");
    success = true;
  } catch (error) { failures.push(error); report.failure = { phase, ...memberBenchmarkFailure(error) }; }
  finally {
    const cleanupFailures: { phase: string; name: string; message: string }[] = [];
    const cleanup = async (name: string, action: () => Promise<unknown>) => { try { await action(); } catch (error) { failures.push(error); cleanupFailures.push({ phase: name, name: error instanceof Error ? error.name : "UnknownError", message: error instanceof Error ? error.message.slice(0, 500) : "Cleanup failed" }); } };
    observing = false; if (observerTimer) clearTimeout(observerTimer);
    await cleanup("lock-observer-inflight", async () => observerWork);
    await cleanup("lock-observer-close", async () => observer?.end());
    report.lockWaitSampling = { ...locks, interpretation: "250ms samples of actual fixture connections; age is the statement's age while observed waiting, not elapsed lock-wait time. No observed waiter is not proof that no shorter wait occurred." };
    const finalMemory = process.memoryUsage(); memorySamples++; maximumRssBytes = Math.max(maximumRssBytes, finalMemory.rss); maximumHeapBytes = Math.max(maximumHeapBytes, finalMemory.heapUsed);
    report.cpuMicroseconds = process.cpuUsage(cpu); report.maximumRssBytes = maximumRssBytes; report.maximumHeapBytes = maximumHeapBytes; report.memorySampling = { samples: memorySamples, scope: "Node startup, operation boundaries and final sampling; no continuous or fixture-seed peak claim." }; report.eventLoopDelayMs = { p95: loop.percentile(95) / 1e6, p99: loop.percentile(99) / 1e6, maximum: loop.max / 1e6 }; loop.disable();
    const owned = ownedFixture;
    if (owned) {
      await cleanup("fixture-close", () => owned.close());
      const audit = new Client({ connectionString: chatTestDatabaseURL() });
      await cleanup("schema-verification", async () => { await audit.connect(); const schema = (await audit.query<{ present: boolean }>('SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present', [owned.schema])).rows[0]; assert.equal(schema.present, false); assert.equal(owned.pool.totalCount, 0); assert.equal(owned.pool.idleCount, 0); assert.equal(owned.pool.waitingCount, 0); report.cleanup = { ownedSchemaPresent: schema.present, poolTotal: owned.pool.totalCount, poolIdle: owned.pool.idleCount, poolWaiting: owned.pool.waitingCount, observerClosed: true, lockObserverTimers: 0 }; });
      await cleanup("schema-auditor-close", () => audit.end());
    }
    report.cleanupFailures = cleanupFailures;
    report.durationMs = performance.now() - started; report.status = success && !failures.length ? "PASS" : "FAIL"; report.endedAt = new Date().toISOString();
    await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  }
  if (failures.length) throw new AggregateError(failures, "Member-management qualification or cleanup failed.");
}

if (process.argv[1] && /chat-room-member-management\.(?:ts|js)$/.test(process.argv[1])) void runMemberManagementBenchmark(parseMemberManagementBenchmarkOptions(process.argv.slice(2)).output).catch(() => { console.error("Member-management benchmark failed. Inspect the requested report if it was successfully written; output-creation failures may prevent retention."); process.exitCode = 1; });
