import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createMessagingViews } from "../src/lib/messaging/views.js";
import { conversationAccessSql } from "../src/lib/messaging/access-sql.js";
import { createMessagingNotificationStore } from "../realtime/src/notifications/messaging-store.js";
import type { Queryable } from "../realtime/src/auth/store.js";
import { messagingActorFor, messagingFixture } from "../tests/messaging-test-helpers.js";

type SyntheticMember = { userId: string; identityId: string; role: "student" | "tutor" | "parent_guardian"; age: "adult" | "under_18" };
type PlanNode = { "Node Type"?: unknown; "Relation Name"?: unknown; "Index Name"?: unknown; "Actual Rows"?: unknown; "Actual Loops"?: unknown; Plans?: unknown };
type SafePlanNode = { node: string; relation?: string; index?: string; rows?: number; loops?: number };

function safePlanNodes(value: unknown): SafePlanNode[] {
  if (!value || typeof value !== "object") return [];
  const node = value as PlanNode;
  const safe: SafePlanNode[] = typeof node["Node Type"] === "string" ? [{
    node: node["Node Type"],
    ...(typeof node["Relation Name"] === "string" ? { relation: node["Relation Name"] } : {}),
    ...(typeof node["Index Name"] === "string" ? { index: node["Index Name"] } : {}),
    ...(typeof node["Actual Rows"] === "number" ? { rows: node["Actual Rows"] } : {}),
    ...(typeof node["Actual Loops"] === "number" ? { loops: node["Actual Loops"] } : {}),
  }] : [];
  if (Array.isArray(node.Plans)) for (const child of node.Plans) safe.push(...safePlanNodes(child));
  return safe;
}

async function explain(pool: Queryable, name: string, sql: string, values: unknown[]) {
  const result = await pool.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values);
  const plans = result.rows[0]["QUERY PLAN"];
  assert(Array.isArray(plans));
  const plan = plans[0] as Record<string, unknown>;
  const triggers = Array.isArray(plan.Triggers) ? plan.Triggers.flatMap((value: unknown) => {
    if (!value || typeof value !== "object" || !("Trigger Name" in value) || typeof value["Trigger Name"] !== "string") return [];
    return [{ name: value["Trigger Name"], ...( "Calls" in value && typeof value.Calls === "number" ? { calls: value.Calls } : {}), ...( "Time" in value && typeof value.Time === "number" ? { timeMs: value.Time } : {}) }];
  }) : [];
  const report = { name, planningMs: plan["Planning Time"], executionMs: plan["Execution Time"], nodes: safePlanNodes(plan.Plan), triggers };
  // Only aggregate timings and node/index names are recorded. PostgreSQL's raw
  // filter/index conditions can contain bound identifiers, so they are omitted.
  console.log(JSON.stringify({ name, planningMs: report.planningMs, executionMs: report.executionMs,
    indexes: [...new Set(report.nodes.flatMap((node) => node.index ? [node.index] : []))],
    executedSequentialScans: report.nodes.filter((node) => node.node === "Seq Scan" && (node.loops ?? 0) > 0).map((node) => node.relation),
    ...(triggers.length ? { triggers } : {}),
  }));
  return report;
}

async function seed(pool: Pool) {
  const members: SyntheticMember[] = Array.from({ length: 1_000 }, (_, index) => ({
    userId: randomUUID(), identityId: randomUUID(),
    role: index < 450 ? "tutor" : index < 900 ? "student" : "parent_guardian",
    age: index >= 850 && index < 900 ? "under_18" : "adult",
  }));
  await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) SELECT member.id,'Synthetic benchmark member',member.id||'@example.test',true,member.role FROM unnest($1::text[],$2::text[]) AS member(id,role)`, [members.map((member) => member.userId), members.map((member) => member.role)]);
  await pool.query(`INSERT INTO messaging_identity (id,"userId") SELECT * FROM unnest($1::uuid[],$2::text[])`, [members.map((member) => member.identityId), members.map((member) => member.userId)]);
  await pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT member.id,member.age,CASE WHEN member.role='tutor' THEN 'verified' ELSE 'unverified' END,'enabled' FROM unnest($1::text[],$2::text[],$3::text[]) AS member(id,age,role)`, [members.map((member) => member.userId), members.map((member) => member.age), members.map((member) => member.role)]);
  const students = members.slice(450, 850);
  const tutors = members.slice(0, 450);
  const children = members.slice(850, 900);
  const guardians = members.slice(900);
  await pool.query(`INSERT INTO guardian_student ("guardianIdentityId","studentIdentityId",status) SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::text[])`, [guardians.map((member) => member.identityId), guardians.map((_, index) => children[index % children.length].identityId), guardians.map(() => "verified")]);
  const blocks = guardians.flatMap((guardian) => tutors.slice(0, 20).map((tutor) => [guardian.identityId, tutor.identityId] as const));
  await pool.query(`INSERT INTO user_block ("blockerIdentityId","blockedIdentityId") SELECT * FROM unnest($1::uuid[],$2::uuid[])`, [blocks.map(([guardian]) => guardian), blocks.map(([, tutor]) => tutor)]);
  const conversations = Array.from({ length: 10_000 }, (_, index) => ({ id: randomUUID(), student: students[index % students.length], tutor: tutors[(index * 7) % tutors.length] }));
  for (let offset = 0; offset < conversations.length; offset += 250) {
    const batch = conversations.slice(offset, offset + 250);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO conversation (id,subject,"conversationType","createdByIdentityId") SELECT item.id,'Synthetic tutoring enquiry','direct',item.student FROM unnest($1::uuid[],$2::uuid[]) AS item(id,student)`, [batch.map((conversation) => conversation.id), batch.map((conversation) => conversation.student.identityId)]);
      await client.query(`INSERT INTO conversation_participant ("conversationId","identityId") SELECT * FROM unnest($1::uuid[],$2::uuid[])`, [batch.flatMap((conversation) => [conversation.id, conversation.id]), batch.flatMap((conversation) => [conversation.student.identityId, conversation.tutor.identityId])]);
      for (let sequence = 1; sequence <= 10; sequence++) {
        await client.query(`UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=ANY($1::uuid[])`, [batch.map((conversation) => conversation.id)]);
        await client.query(`INSERT INTO message ("conversationId","senderIdentityId",sequence,body) SELECT item.id,item.sender,$3::bigint,'Synthetic benchmark plain text' FROM unnest($1::uuid[],$2::uuid[]) AS item(id,sender)`, [batch.map((conversation) => conversation.id), batch.map((conversation) => sequence % 2 ? conversation.student.identityId : conversation.tutor.identityId), String(sequence)]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval '1 hour',$2,clock_timestamp(),$3)`, [sessionId, randomUUID(), students[0].userId]);
  for (const table of ["user", "messaging_identity", "messaging_profile", "guardian_student", "user_block", "conversation", "conversation_participant", "message"]) await pool.query(`VACUUM (ANALYZE) "${table}"`);
  return { member: { ...students[0], sessionId }, conversation: conversations[0], guardian: guardians[0], child: children[0] };
}

async function main() {
  const environment = await messagingFixture(undefined, { statementTimeoutMs: 60_000, maxConnections: 4 });
  const started = performance.now();
  try {
    const fixtures = await seed(environment.pool);
    const counts = (await environment.pool.query<{ members: number; conversations: number; messages: number }>(`SELECT (SELECT count(*)::int FROM "user") AS members,(SELECT count(*)::int FROM conversation) AS conversations,(SELECT count(*)::int FROM message) AS messages`)).rows[0];
    assert.deepEqual(counts, { members: 1_000, conversations: 10_000, messages: 100_000 });
    const repository = createMessagingRepository(environment.pool);
    const actor = await messagingActorFor(fixtures.member);
    const timings: number[] = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      const before = performance.now();
      const page = await repository.listConversations(actor, { limit: 20 });
      assert.equal(page.items.length, 20);
      assert(page.nextCursor);
      timings.push(performance.now() - before);
    }
    assert.deepEqual(await repository.getUnreadCounts(actor), { unreadMessages: "125", unreadConversations: "25" });
    const views = createMessagingViews(environment.pool);
    const uiFirstPageMs: number[] = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      const before = performance.now();
      const page = await views.listConversations(actor, { search: "", folder: "all", limit: 20 });
      uiFirstPageMs.push(performance.now() - before);
      assert.equal(page.items.length, 20);
      assert(page.nextCursor && page.capabilities.canStart);
      assert(page.items.every((item) => item.participants.length === 2 && item.participants.every((member) => member.name.length > 0) && item.preview !== null && item.preview.body.length > 0 && item.unreadCount === "5"));
    }
    const filteredStarted = performance.now();
    const filtered = await views.listConversations(actor, { search: "tutoring enquiry", folder: "unread", limit: 20 });
    const uiFilteredSearchMs = performance.now() - filteredStarted;
    assert.equal(filtered.items.length, 20);
    assert(filtered.items.every((item) => item.unreadCount === "5" && !item.archived));
    const plans = [];
    plans.push(await explain(environment.pool, "member first conversation page", `SELECT c.id,c."lastMessageAt" FROM messaging_identity viewer JOIN conversation_participant own ON own."identityId"=viewer.id JOIN conversation c ON c.id=own."conversationId" WHERE viewer."userId"=$1 AND own."archivedAt" IS NULL AND ${conversationAccessSql("$1")} ORDER BY c."lastMessageAt" DESC,c.id DESC LIMIT 20`, [fixtures.member.userId]));
    plans.push(await explain(environment.pool, "recent conversation messages", `SELECT id,sequence,body FROM message WHERE "conversationId"=$1 ORDER BY sequence DESC LIMIT 50`, [fixtures.conversation.id]));
    plans.push(await explain(environment.pool, "older message keyset page", `SELECT id,sequence,body FROM message WHERE "conversationId"=$1 AND sequence<$2::bigint ORDER BY sequence DESC LIMIT 50`, [fixtures.conversation.id, "6"]));
    plans.push(await explain(environment.pool, "total unread messages and conversations", `SELECT count(*)::text AS messages,count(DISTINCT c.id)::text AS conversations FROM messaging_identity viewer JOIN conversation_participant own ON own."identityId"=viewer.id JOIN conversation c ON c.id=own."conversationId" JOIN message m ON m."conversationId"=c.id AND m.sequence>own."lastReadSequence" AND m."senderIdentityId"<>viewer.id WHERE viewer."userId"=$1 AND ${conversationAccessSql("$1")}`, [fixtures.member.userId]));
    plans.push(await explain(environment.pool, "conversation unread messages", `SELECT count(*)::text FROM message m WHERE m."conversationId"=$1 AND m.sequence>0 AND m."senderIdentityId"<>$2::uuid`, [fixtures.conversation.id, fixtures.member.identityId]));
    plans.push(await explain(environment.pool, "blocking in either direction", `SELECT 1 FROM user_block WHERE ("blockerIdentityId"=$1 AND "blockedIdentityId"=$2) OR ("blockerIdentityId"=$2 AND "blockedIdentityId"=$1) LIMIT 1`, [fixtures.guardian.identityId, fixtures.conversation.tutor.identityId]));
    plans.push(await explain(environment.pool, "verified guardian relationship", `SELECT 1 FROM guardian_student WHERE "guardianIdentityId"=$1 AND "studentIdentityId"=$2 AND status='verified' AND "verifiedAt" IS NOT NULL AND "revokedAt" IS NULL LIMIT 1`, [fixtures.guardian.identityId, fixtures.child.identityId]));
    const latest = (await environment.pool.query<{ id: string }>('SELECT id FROM message WHERE "conversationId"=$1 AND sequence=10', [fixtures.conversation.id])).rows[0];
    // Reading the member's own first message preserves the fixture's unread
    // totals while permitting a real committed read-notification lookup.
    await repository.advanceReadPosition(actor, { conversationId: fixtures.conversation.id, sequence: "1" });
    const notificationQueries = new Map<string, { sql: string; values: unknown[] }>();
    let lookup = "";
    const notifications = createMessagingNotificationStore({ query: (sql, values) => { notificationQueries.set(lookup, { sql, values: values ?? [] }); return environment.pool.query(sql, values); } });
    const notificationRecipientMs: number[] = [], notificationReadMs: number[] = [], notificationCapabilityMs: number[] = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      lookup = "message notification recipients";
      let before = performance.now();
      assert.deepEqual(await notifications.messageCreatedRecipients(fixtures.conversation.id, latest.id), [fixtures.member.userId]);
      notificationRecipientMs.push(performance.now() - before);
      lookup = "read notification recipient";
      before = performance.now();
      assert.equal(await notifications.messageReadRecipient(fixtures.conversation.id, fixtures.member.userId, "1"), fixtures.member.userId);
      notificationReadMs.push(performance.now() - before);
      lookup = "conversation capability notification recipients";
      before = performance.now();
      assert.deepEqual(await notifications.conversationCapabilityRecipients(fixtures.conversation.id), [fixtures.member.userId, fixtures.conversation.tutor.userId].sort());
      notificationCapabilityMs.push(performance.now() - before);
    }
    for (const [name, query] of notificationQueries) plans.push(await explain(environment.pool, name, query.sql, query.values));
    const draftQueries: { sql: string; values: unknown[] }[] = [];
    const measuredPool: Pick<Pool, "connect"> = { async connect() {
      const client = await environment.pool.connect();
      return new Proxy(client, { get(target, key) {
        if (key === "query") return new Proxy(target.query, { apply(query, _receiver, argumentsList) {
          const [sql, values] = argumentsList;
          if (typeof sql === "string" && sql.includes("WITH requested AS") && Array.isArray(values)) draftQueries.push({ sql, values });
          return Reflect.apply(query, target, argumentsList);
        } });
        return key === "release" ? target.release.bind(target) : Reflect.get(target, key);
      } });
    } };
    const draftViews = createMessagingViews(measuredPool), draftIds = filtered.items.map((item) => item.id), draftAccessMs: number[] = [];
    assert.equal(draftIds.length, 20);
    for (let iteration = 0; iteration < 3; iteration++) {
      const before = performance.now(), result = await draftViews.draftAccess(actor, draftIds);
      draftAccessMs.push(performance.now() - before);
      assert.equal(result.items.length, 20);
      assert(result.items.every((item) => item.canRead && item.readAccessGeneration !== null && Object.keys(item).length === 3));
    }
    assert.equal(draftQueries.length, 3, "Each maximum-size check uses one permission projection.");
    assert.doesNotMatch(draftQueries[0].sql, /\bmessage\b|\.body|\.subject|\.name|\.email/);
    const draftPlan = await explain(environment.pool, "twenty draft read permissions", draftQueries[0].sql, draftQueries[0].values);
    assert(!draftPlan.nodes.some((node) => node.relation === "message"));
    plans.push(draftPlan);
    // Explain the exact enumeration installed by migration010 rather than a
    // separately maintained approximation of its identity-scoped trigger SQL.
    const source = (await environment.pool.query<{ body: string }>("SELECT prosrc AS body FROM pg_catalog.pg_proc WHERE oid='messaging_notify_reply_permission_changed()'::regprocedure")).rows[0].body;
    const match = /affected_sql := pg_catalog\.format\(\s*'((?:[^']|'')*)', TG_TABLE_SCHEMA\)/.exec(source);
    assert(match, "The installed permission trigger must expose its scoped enumeration query.");
    assert.match(environment.schema, /^messaging_test_[a-f0-9]{32}$/);
    const enumeration = match[1].replaceAll("''", "'").replaceAll("%1$I", `"${environment.schema}"`);
    const pair = [fixtures.member.identityId, fixtures.conversation.tutor.identityId];
    assert.equal((await environment.pool.query(enumeration, pair)).rowCount, 3);
    plans.push(await explain(environment.pool, "changed block pair direct conversations", enumeration, pair));
    // Retrieve the exact installed generation UPDATE and its identity-scoped
    // enumeration. Both restriction and EXPLAIN ANALYZE writes are rolled back.
    const generationSource = (await environment.pool.query<{ body: string }>("SELECT prosrc AS body FROM pg_catalog.pg_proc WHERE oid='messaging_advance_read_access_generation()'::regprocedure")).rows[0].body;
    const policyMatch = /\$read_policy\$([\s\S]*?)\$read_policy\$/.exec(generationSource);
    const updateMatch = /EXECUTE pg_catalog\.format\(\s*'((?:[^']|'')*)', affected_sql, TG_TABLE_SCHEMA, read_policy\)/.exec(generationSource);
    const scopeMatch = /affected_sql := pg_catalog\.format\('(SELECT "conversationId" AS id FROM %I\.conversation_participant[^']*)', TG_TABLE_SCHEMA\)/.exec(generationSource);
    assert(policyMatch && updateMatch && scopeMatch, "Measure installed generation SQL, never a separately maintained policy.");
    const schemaName = `"${environment.schema}"`;
    const updateSql = updateMatch[1].replaceAll("''", "'").replaceAll("%1$s", scopeMatch[1].replaceAll("%I", schemaName)).replaceAll("%2$I", schemaName).replaceAll("%3$s", policyMatch[1].replaceAll("%1$I", schemaName));
    assert.doesNotMatch(updateSql, /\bmessage\b|\.body|\.subject|\.name|\.email/);
    const beforeGeneration = (await views.draftAccess(actor, draftIds)).items[0].readAccessGeneration;
    const generationClient = await environment.pool.connect();
    try {
      await generationClient.query("BEGIN");
      await generationClient.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [fixtures.member.userId]);
      const beforeExplain = (await generationClient.query<{ count: number; generation: string }>('SELECT count(*)::int AS count,min("readAccessGeneration")::text AS generation FROM conversation_participant WHERE "identityId"=$1', [fixtures.member.identityId])).rows[0];
      assert.equal(beforeExplain.count, 25);
      const generationPlan = await explain(generationClient, "targeted denied membership generations", updateSql, [[fixtures.member.identityId]]);
      assert(!generationPlan.nodes.some((node) => node.relation === "message"));
      plans.push(generationPlan);
      const afterExplain = (await generationClient.query<{ generation: string }>('SELECT min("readAccessGeneration")::text AS generation FROM conversation_participant WHERE "identityId"=$1', [fixtures.member.identityId])).rows[0].generation;
      assert.equal(BigInt(afterExplain), BigInt(beforeExplain.generation) + BigInt(1));
    } finally { await generationClient.query("ROLLBACK"); generationClient.release(); }
    assert.equal((await views.draftAccess(actor, draftIds)).items[0].readAccessGeneration, beforeGeneration);
    const report = { generatedAt: new Date().toISOString(), runtime: process.version, counts, seededAndMeasuredMs: performance.now() - started, repositoryFirstPageMs: timings, uiFirstPageMs, uiFilteredSearchMs, notificationRecipientMs, notificationReadMs, notificationCapabilityMs, draftAccessMs, plans, notes: "Synthetic local fixture only; no production throughput/capacity guarantee. UI, draft permission and notification samples use the actual production queries and policy; generation UPDATE is obtained from the installed trigger. Plans omit conditions, parameters, identifiers and private content. All triggers/constraints stayed enabled; data exists only in a random disposable test schema." };
    const output = resolve(__dirname, "../dist/messaging-benchmark/results.json");
    await mkdir(resolve(__dirname, "../dist/messaging-benchmark"), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ counts, repositoryFirstPageMs: timings, uiFirstPageMs, uiFilteredSearchMs, notificationRecipientMs, notificationReadMs, notificationCapabilityMs, draftAccessMs, output: "dist/messaging-benchmark/results.json" }));
  } finally { await environment.close(); }
}

void main().catch(() => { console.error("The isolated messaging benchmark failed; no application database is used."); process.exitCode = 1; });
