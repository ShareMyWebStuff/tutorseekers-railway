import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { cpus, platform, release } from "node:os";
import { setImmediate } from "node:timers/promises";
import { Client, type Pool, type PoolClient, type QueryResult } from "pg";
import { createReceiptProofCodec } from "../src/lib/messaging/receipt-proof.js";
import { createMessagingReceipts } from "../src/lib/messaging/receipts.js";
import { createMessagingViews } from "../src/lib/messaging/views.js";
import { createMessagingRepository } from "../src/lib/messaging/repository.js";
import { createAccountPrivacyRepository } from "../src/lib/account-privacy/repository.js";
import { createMessagingRecovery } from "../src/lib/messaging/recovery.js";
import { createDeliveryReceipts, type ReceiptClock } from "../src/lib/messaging/client/delivery-receipts.js";
import { emptyReceiptEvidence, retainReceiptEvidence } from "../src/lib/messaging/client/receipt-evidence.js";
import { receiptRangeContains } from "../src/lib/messaging/receipt-ranges.js";
import { isMessagingReceiptsResponse, type MessagingReceiptWitness } from "../shared/messaging-receipts.js";
import { messagingActorFor, messagingFixture, seedMessagingMember, waitForMessagingCondition } from "../tests/messaging-test-helpers.js";
import { withBrowserCleanup } from "../tests/browser/browser-test-cleanup.js";
import { publishRealtimeEvent } from "../shared/server/realtime-event-publisher.js";
import { parseDatabaseRealtimeNotification } from "../shared/realtime/database-events.js";

type Query = { sql: string; values: unknown[] };
const memory = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
const round = (value: number) => Number(value.toFixed(3));
function instrument(pool: Pool) {
  const state = { statements: 0, dmlStatements: 0, dmlAffectedRows: 0, appendCalls: 0, projectionSelects: 0, projection: undefined as Query | undefined };
  const counted = new Proxy(pool, { get(target, property) {
    if (property !== "connect") { const value: unknown = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
    return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, name) {
        const value: unknown = Reflect.get(owned, name);
        if (name !== "query" || typeof value !== "function") return typeof value === "function" ? value.bind(owned) : value;
        return (...args: unknown[]) => {
          const sql = typeof args[0] === "string" ? args[0] : "";
          state.statements++; const dml = /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql);
          if (dml) state.dmlStatements++;
          if (/SELECT messaging_append_receipt_sync_change/i.test(sql)) state.appendCalls++;
          if (/WITH requested AS MATERIALIZED/.test(sql)) { state.projectionSelects++; state.projection = { sql, values: Array.isArray(args[1]) ? args[1] : [] }; }
          const result = Reflect.apply(value, owned, args) as Promise<QueryResult>;
          return result.then((row) => { if (dml) state.dmlAffectedRows += row.rowCount ?? 0; return row; });
        };
      } });
    };
  } });
  return { pool: counted, state, snapshot: () => ({ statements: state.statements, dmlStatements: state.dmlStatements, dmlAffectedRows: state.dmlAffectedRows, appendCalls: state.appendCalls, projectionSelects: state.projectionSelects }) };
}
class Clock implements ReceiptClock {
  value = 0; next = 0; readonly timers = new Map<number, { at: number; callback(): void }>();
  now = () => this.value;
  setTimeout = (callback: () => void, delay: number) => { const key = ++this.next; this.timers.set(key, { at: this.value + delay, callback }); return key; };
  clearTimeout = (key: number | ReturnType<typeof setTimeout>) => { this.timers.delete(Number(key)); };
  step() { const item = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0]; assert(item); this.value = item[1].at; this.timers.delete(item[0]); item[1].callback(); }
}
function planNodes(value: unknown): unknown[] {
  if (!value || typeof value !== "object") return [];
  const node = value as Record<string, unknown>;
  return [{ node: node["Node Type"], relation: node["Relation Name"], index: node["Index Name"], actualRows: node["Actual Rows"], loops: node["Actual Loops"] },
    ...(Array.isArray(node.Plans) ? node.Plans.flatMap(planNodes) : [])];
}
async function seedHot(client: PoolClient, conversationId: string, senderIdentityId: string, count: number) {
  await client.query("BEGIN");
  try {
    await client.query("CREATE TEMP TABLE receipt_benchmark_seed (conversation uuid,sender uuid,amount integer) ON COMMIT DROP");
    await client.query("INSERT INTO receipt_benchmark_seed VALUES ($1,$2,$3)", [conversationId, senderIdentityId, count]);
    await client.query(`DO $receipt_seed$ DECLARE target uuid; sender uuid; amount integer; next_sequence bigint; BEGIN
      SELECT seed.conversation,seed.sender,seed.amount INTO target,sender,amount FROM pg_temp.receipt_benchmark_seed seed;
      FOR item IN 1..amount LOOP
        UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=target RETURNING "nextMessageSequence"-1 INTO next_sequence;
        INSERT INTO message ("conversationId","senderIdentityId",sequence,body) VALUES (target,sender,next_sequence,'Synthetic authorised receipt benchmark content.');
      END LOOP;
    END $receipt_seed$`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function main() {
  const baselineHeap = memory();
  const fixture = await messagingFixture(undefined, { maxConnections: 8, statementTimeoutMs: 60000 });
  let listener: Client | undefined;
  return withBrowserCleanup(async () => {
    const started = performance.now(), sender = await seedMessagingMember(fixture.pool), recipient = await seedMessagingMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const senderActor = await messagingActorFor(sender), recipientActor = await messagingActorFor(recipient);
    const ids = Array.from({ length: 1000 }, () => randomUUID()); const hot = ids[0];
    const initialSeed = await fixture.pool.connect();
    try {
      await initialSeed.query("BEGIN");
      await initialSeed.query(`INSERT INTO conversation (id,subject,"conversationType","createdByIdentityId") SELECT id,'Synthetic receipt enquiry','direct',$2 FROM unnest($1::uuid[]) item(id)`, [ids, sender.identityId]);
      await initialSeed.query(`INSERT INTO conversation_participant ("conversationId","identityId") SELECT id,identity FROM unnest($1::uuid[],$2::uuid[]) item(id,identity)`, [ids.flatMap((id) => [id, id]), ids.flatMap(() => [sender.identityId, recipient.identityId])]);
      await initialSeed.query('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=ANY($1::uuid[])', [ids]);
      await initialSeed.query(`INSERT INTO message ("conversationId","senderIdentityId",sequence,body) SELECT id,$2,1,'Synthetic initial receipt body.' FROM unnest($1::uuid[]) item(id)`, [ids, sender.identityId]);
      await initialSeed.query("COMMIT");
    } catch (error) { await initialSeed.query("ROLLBACK"); throw error; }
    finally { initialSeed.release(); }
    const seedClient = await fixture.pool.connect();
    try { await seedHot(seedClient, hot, sender.identityId, 999); } finally { seedClient.release(); }
    const seedMs = performance.now() - started;
    await fixture.pool.query("ANALYZE conversation; ANALYZE conversation_participant; ANALYZE message; ANALYZE messaging_sync_change");
    const seen = new Set<string>(); let receiptNotifications = 0; let preferenceNotifications = 0;
    listener = new Client({ connectionString: fixture.connectionString, application_name: "receipt-benchmark-notifications" });
    listener.on("notification", (notification) => {
      const parsed = parseDatabaseRealtimeNotification(notification.channel, notification.payload);
      if (!parsed.ok) return;
      seen.add(parsed.event.eventId); if (seen.size > 256) seen.delete(seen.values().next().value!);
      if (parsed.event.type === "message.receipts_changed" && parsed.event.conversationId === hot) receiptNotifications++;
      if (parsed.event.type === "receipts.preference_changed" && parsed.event.userId === recipient.userId) preferenceNotifications++;
    });
    await listener.connect(); await listener.query("LISTEN tutorseekers_realtime");
    const counted = instrument(fixture.pool), codec = createReceiptProofCodec("receipt-benchmark-disposable-secret-2026"), receipts = createMessagingReceipts(counted.pool, codec);
    const views = createMessagingViews(counted.pool, { receiptProofCodec: codec }), repository = createMessagingRepository(counted.pool, { receiptProofCodec: codec });
    const privacy = createAccountPrivacyRepository(fixture.pool), recovery = createMessagingRecovery(counted.pool, { secret: "receipt-benchmark-disposable-secret-2026" });
    const samples: unknown[] = [];
    const journalHead = async () => BigInt((await fixture.pool.query('SELECT version::text FROM messaging_sync_state WHERE "userId"=$1', [sender.userId])).rows[0]?.version ?? "0");
    const measure = async (name: string, operation: () => Promise<unknown>) => {
      const before = counted.snapshot(), head = await journalHead(), time = performance.now(), notificationsBefore = receiptNotifications, preferenceBefore = preferenceNotifications; const evidence = await operation();
      const operationMs = performance.now() - time;
      const marker = await publishRealtimeEvent(fixture.pool, { type: "message.created", conversationId: randomUUID(), messageId: randomUUID() });
      await waitForMessagingCondition(() => seen.has(marker.eventId), "Benchmark committed notification observation did not settle.");
      const after = counted.snapshot(); const difference = Object.fromEntries(Object.keys(before).map((key) => [key, after[key as keyof typeof after] - before[key as keyof typeof before]]));
      const senderJournalPositions = String(await journalHead() - head);
      if (name === "duplicate-acknowledgements-no-persistent-change" || name === "independent-devices-concurrent-overlapping-coverage") { assert.equal(difference.dmlAffectedRows, 0); assert.equal(senderJournalPositions, "0"); assert.equal(receiptNotifications - notificationsBefore, 0); }
      samples.push({ name, elapsedMs: round(operationMs), ...difference, senderJournalPositions, committedReceiptNotifications: receiptNotifications - notificationsBefore, committedPreferenceNotifications: preferenceNotifications - preferenceBefore, evidence });
    };
    const projection = (fromSequence: string, toSequence: string) => receipts.projection(senderActor, { conversationIds: [hot], window: { conversationId: hot, fromSequence, toSequence } });
    let latestProof!: MessagingReceiptWitness;
    await measure("partial-recent-100-of-1000", async () => {
      const page = await views.listMessages(recipientActor, hot, { limit: 100, includeReceipts: true }); assert(page.receiptProof); latestProof = page.receiptProof;
      assert.equal(page.items.length, 100); assert.equal(page.items[0].sequence, "901");
      await receipts.acknowledge(recipientActor, hot, [latestProof]);
      const earlier = await projection("1", "300"), recent = await projection("901", "1000");
      assert.deepEqual(earlier.items[0].delivered, []); assert.deepEqual(recent.items[0].delivered, [{ fromSequence: "901", toSequence: "1000" }]);
      return { fullBodies: 100, earlierUnreceivedDelivered: 0, exactRanges: recent.items[0].delivered.length };
    });
    await measure("100-genuine-bodies-one-coalesced-ack", async () => {
      const client = await fixture.pool.connect(); try { await seedHot(client, hot, sender.identityId, 100); } finally { client.release(); }
      const page = await views.listMessages(recipientActor, hot, { limit: 100, afterSequence: "1000", includeReceipts: true }); assert(page.receiptProof); assert.equal(page.items.length, 100);
      const evidence = retainReceiptEvidence(emptyReceiptEvidence(), page.items, page); assert.equal(evidence.applied.length, 1);
      const clock = new Clock(); let requests = 0; let operation: Promise<unknown> | undefined;
      const lane = createDeliveryReceipts({ clock, acknowledge(id, proofs) { requests++; return operation = receipts.acknowledge(recipientActor, id, proofs); } });
      lane.select(hot); lane.start(); lane.applied(evidence.applied); assert.equal(requests, 0); clock.step(); assert(operation); await operation; await setImmediate(); lane.stop();
      assert.equal(requests, 1); assert.equal(clock.timers.size, 0);
      return { fullBodies: 100, acknowledgementOperations: requests, controlledBatchMs: clock.value, independentOfRendering: true };
    });
    await measure("duplicate-acknowledgements-no-persistent-change", async () => {
      for (let index = 0; index < 20; index++) await receipts.acknowledge(recipientActor, hot, [latestProof]);
      return { duplicateOperations: 20 };
    });
    await measure("independent-devices-concurrent-overlapping-coverage", async () => {
      const other = { ...recipient, sessionId: randomUUID() };
      await fixture.pool.query('INSERT INTO session (id,"expiresAt",token,"updatedAt","userId") VALUES ($1,clock_timestamp()+interval \'1 hour\',$2,clock_timestamp(),$3)', [other.sessionId, randomUUID(), other.userId]);
      const actor = await messagingActorFor(other), page = await views.listMessages(actor, hot, { limit: 100, includeReceipts: true }); assert(page.receiptProof);
      await Promise.all(Array.from({ length: 8 }, (_, index) => receipts.acknowledge(index % 2 ? actor : recipientActor, hot, [index % 2 ? page.receiptProof! : latestProof])));
      return { authenticatedSessions: 2, concurrentOperations: 8 };
    });
    await measure("1000-history-bodies-batched-exact-union", async () => {
      const witnesses: MessagingReceiptWitness[] = []; let after = "0"; let bodyCount = 0;
      while (bodyCount < 1000) {
        const page = await views.listMessages(recipientActor, hot, { limit: 100, afterSequence: after, includeReceipts: true }); assert(page.receiptProof); assert.equal(page.items.length, 100);
        witnesses.push(page.receiptProof); bodyCount += page.items.length; after = page.items.at(-1)!.sequence;
      }
      for (let offset = 0; offset < witnesses.length; offset += 8) await receipts.acknowledge(recipientActor, hot, witnesses.slice(offset, offset + 8));
      const result = await projection("1", "300"); assert.deepEqual(result.items[0].delivered, [{ fromSequence: "1", toSequence: "300" }]);
      return { bodies: bodyCount, historyOperations: 10, acknowledgementOperations: Math.ceil(witnesses.length / 8), perMessageRequests: false };
    });
    await measure("1000-conversations-50-item-batched-projection", async () => {
      const before = counted.state.projectionSelects;
      for (let offset = 0; offset < ids.length; offset += 50) { const result = await receipts.projection(senderActor, { conversationIds: ids.slice(offset, offset + 50) }); assert(isMessagingReceiptsResponse(result)); assert.equal(result.items.length, 50); }
      assert.equal(counted.state.projectionSelects - before, 20);
      return { conversations: 1000, metadataOperations: 20, projectionSelects: 20, perMessageQueries: false };
    });
    await measure("read-off-then-on-fresh-disclosure-boundary", async () => {
      await repository.advanceReadPosition(recipientActor, { conversationId: hot, sequence: "1000" });
      const previous = await privacy.getV2(recipientActor); await privacy.updateV2(recipientActor, { version: previous.version, sendReadReceipts: true });
      const page = await views.listMessages(recipientActor, hot, { limit: 100, afterSequence: "1000", includeReceipts: true }); assert(page.receiptProof);
      await repository.advanceReadPosition(recipientActor, { conversationId: hot, sequence: "1100", proofs: [page.receiptProof] });
      const earlier = await projection("701", "1000"), current = await projection("1001", "1100");
      assert.deepEqual(earlier.items[0].read, []); assert.equal(receiptRangeContains(current.items[0].read, "1100"), true);
      const enabled = await privacy.getV2(recipientActor); await privacy.updateV2(recipientActor, { version: enabled.version, sendReadReceipts: false });
      const disabled = await projection("1001", "1100"); assert.deepEqual(disabled.items[0].read, []);
      return { earlierPrivateReadDisclosure: 0, currentReadOnlyNew100: true, optOutRemovesRead: true };
    });
    await measure("existing-journal-receipt-only-backlog", async () => {
      const initial = await recovery.read(senderActor, { version: 2 });
      await fixture.pool.query("SELECT messaging_append_receipt_sync_change(current_schema(),$1::text[],$2::uuid) FROM generate_series(1,250)", [[sender.userId], hot]);
      let cursor = initial.nextCursor, pages = 0; let more = true;
      while (more) { const page = await recovery.read(senderActor, { cursor, version: 2, limit: 100 }); assert(!page.requiresFullSync); assert(page.changes.every((change) => change.type === "receipts.changed")); pages++; more = page.hasMore; cursor = page.nextCursor; }
      assert.equal(pages, 3); return { rawJournalEntries: 250, boundedPages: pages, noBodiesOrUnreadFetches: true };
    });
    const captured = counted.state.projection; assert(captured);
    const raw = (await fixture.pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${captured.sql}`, captured.values)).rows[0]["QUERY PLAN"][0];
    const rangeSizes = (await fixture.pool.query(`SELECT fragments,pg_column_size((SELECT range_agg(int8range(value*2+1,value*2+2,'[)')) FROM generate_series(0,fragments-1) sample(value))) AS bytes FROM unnest(ARRAY[1,8,64,256]) sizes(fragments)`)).rows;
    const storage = (await fixture.pool.query(`SELECT count(*)::int AS receipt_rows,COALESCE(avg(pg_column_size(receipt)),0)::float AS mean_tuple_bytes,pg_total_relation_size('conversation_receipt')::text AS relation_bytes FROM conversation_receipt receipt`)).rows[0];
    const output = { measured: true, productionCapacityClaim: false, seed: { accounts: 2, conversations: 1000, messages: 2099, seedMs: round(seedMs) },
      environment: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model, cpuCount: cpus().length },
      timing: "Client batching uses only an injected monotonic coordinator clock; SQL/operation latency is actual wall time.",
      queryAccounting: "Web repository statement calls and affected client-issued DML rows are instrumented; SQL functions also mutate recipient heads/journals, whose position deltas are measured separately. Seeding, privacy setup, auth-monitor background work and direct SQL backlog fixture are identified separately, not claimed as HTTP traffic.",
      samples, projectionPlan: { planningMs: raw["Planning Time"], executionMs: raw["Execution Time"], nodes: planNodes(raw.Plan) }, storage, rangeSizes,
      estimates: [100, 1000, 10000].map((concurrentAccounts) => ({ concurrentAccounts, assumptions: "One received eligible message/account/minute, one delivery batch,50% eligible public reads, one sender device; continuous30-day arithmetic, excludes transport/auth/other views.",
        receiptMutationsPerSecond: concurrentAccounts * 1.5 / 60, receiptMutationsPer30Days: concurrentAccounts * 1.5 * 60 * 24 * 30,
        receiptRowsAt10ActiveRelationshipsPerAccount: concurrentAccounts * 10, tupleBytesAt10ActiveRelationships: concurrentAccounts * 10 * Number(storage.mean_tuple_bytes) })),
      memory: { baselineHeap, retainedDuringFixtureHeap: memory() }, elapsedMs: round(performance.now() - started) };
    return output;
  }, [{ name: "receipt benchmark notification listener", run: () => listener?.end() }, { name: "receipt benchmark disposable schema and pool", run: () => fixture.close() }]);
}
main().then(async (result) => {
  const final = { ...result, memory: { ...result.memory, afterCleanupHeap: memory() }, cleanup: { notificationListenerClosed: true, fixturePoolAndSchemaReleased: true } };
  await mkdir(resolve(__dirname, "../dist/messaging-receipts-benchmark"), { recursive: true });
  await writeFile(resolve(__dirname, "../dist/messaging-receipts-benchmark/results.json"), JSON.stringify(final, null, 2) + "\n");
  console.log(JSON.stringify({ passed: true, workloads: final.samples.length, elapsedMs: final.elapsedMs, result: "dist/messaging-receipts-benchmark/results.json" }));
}).catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Receipt benchmark failed."); process.exitCode = 1; });
