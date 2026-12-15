import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import type { MessagingConversationSummary, MessagingConversationsResponse, MessagingFolder } from "../../shared/messaging.js";
import { encodeMessagingConversationCursor } from "../../shared/messaging-cursor.js";
import { createMessagingApi } from "../../src/lib/messaging/api.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { createMessagingViews } from "../../src/lib/messaging/views.js";
import { messagingActorFor, messagingFixture, seedMessagingMember } from "../messaging-test-helpers.js";

const origin = "http://localhost:3000";
const idFor = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
const boundary = (item: MessagingConversationSummary) => { assert(item.lastMessageAt); return encodeMessagingConversationCursor({ id: item.id, lastMessageAt: item.lastMessageAt }); };
const ids = (items: readonly MessagingConversationSummary[]) => items.map((item) => item.id);

test("real keyset inbox pagination reaches every row in both directions without loading all history", { timeout: 120_000 }, async (t) => {
  const { pool } = await messagingFixture(t, { statementTimeoutMs: 30_000 });
  const student = await seedMessagingMember(pool), tutor = await seedMessagingMember(pool, { role: "tutor", tutorVerificationStatus: "verified" }), outsider = await seedMessagingMember(pool);
  await pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Approved tutor Ω", tutor.userId]);
  const actor = await messagingActorFor(tutor), studentActor = await messagingActorFor(student), outsiderActor = await messagingActorFor(outsider);
  const repository = createMessagingRepository(pool), views = createMessagingViews(pool);
  // Keep all real constraints, immutable message triggers and deferred shape
  // checks enabled. Each batch creates a complete, committed arrangement.
  for (let offset = 0; offset < 1_000; offset += 100) {
    const indexes = Array.from({ length: 100 }, (_, index) => offset + index + 1);
    const conversationIds = indexes.map(idFor), client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO conversation (id,subject,"conversationType","createdByIdentityId")
        SELECT item.id,item.subject,'direct',$3::uuid FROM unnest($1::uuid[],$2::text[]) AS item(id,subject)`,
      [conversationIds, indexes.map((index) => `${index <= 330 ? "Subset330 Maths_100% Θ" : "Other enquiry"} ${index}`), student.identityId]);
      await client.query('INSERT INTO conversation_participant ("conversationId","identityId") SELECT * FROM unnest($1::uuid[],$2::uuid[])', [conversationIds.flatMap((id) => [id, id]), conversationIds.flatMap(() => [student.identityId, tutor.identityId])]);
      await client.query('UPDATE conversation SET "nextMessageSequence"="nextMessageSequence"+1 WHERE id=ANY($1::uuid[])', [conversationIds]);
      await client.query(`INSERT INTO message ("conversationId","senderIdentityId",sequence,body) SELECT id,$2::uuid,1,'Fictional pagination enquiry' FROM unnest($1::uuid[]) AS item(id)`, [conversationIds, student.identityId]);
      // Ten-row timestamp ties and adjacent microseconds within one millisecond
      // prove that cursors retain PostgreSQL precision and the UUID tie-break.
      await client.query(`UPDATE conversation c SET "lastMessageAt"='2000-01-01T12:00:00Z'::timestamptz+item.micros*interval '1 microsecond'
        FROM unnest($1::uuid[],$2::int[]) AS item(id,micros) WHERE c.id=item.id`, [conversationIds, indexes.map((index) => Math.floor(index / 10))]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  for (const table of ["conversation", "conversation_participant", "message", "messaging_identity", "messaging_profile", "user"]) await pool.query(`ANALYZE "${table}"`);
  const expected = Array.from({ length: 1_000 }, (_, index) => idFor(1_000 - index));
  type Page = Awaited<ReturnType<typeof views.listConversations>>;
  type Criteria = { folder?: MessagingFolder; search?: string; limit?: number };
  const page = (criteria: Criteria = {}, cursor?: string, direction: "older" | "newer" = "older", inclusive = false) => views.listConversations(actor, { folder: criteria.folder ?? "all", search: criteria.search ?? "", limit: criteria.limit ?? 37, ...(cursor ? { cursor } : {}), direction, ...(inclusive ? { inclusive } : {}) });
  const walk = async (criteria: Criteria = {}) => {
    const found: string[] = []; let cursor: string | undefined; let last!: Page;
    for (let count = 0; count < 100; count++) {
      last = await page(criteria, cursor);
      assert(last.items.length <= (criteria.limit ?? 37));
      found.push(...ids(last.items));
      if (!last.nextCursor) { assert.equal(new Set(found).size, found.length); return { found, last }; }
      assert.notEqual(last.nextCursor, cursor, "A forward cursor must advance."); cursor = last.nextCursor;
    }
    assert.fail("Pagination did not reach its bounded final page.");
  };
  const reverse = async (last: Page, criteria: Criteria = {}) => {
    let found = ids(last.items), cursor = last.previousCursor;
    for (let count = 0; count < 100; count++) {
      if (!cursor) { assert.equal(new Set(found).size, found.length); return found; }
      const current = await page(criteria, cursor, "newer");
      assert(current.items.length <= (criteria.limit ?? 37));
      found = [...ids(current.items), ...found];
      assert.notEqual(current.previousCursor, cursor, "A reverse cursor must advance."); cursor = current.previousCursor;
    }
    assert.fail("Reverse pagination did not reach the newest page.");
  };

  await t.test("1000 conversations remain reachable forwards and backwards with exact tuple ordering", async () => {
    const first = await page(); assert.equal(first.previousCursor, null);
    assert.equal(first.items[0].lastMessageAt, "2000-01-01T12:00:00.000100Z");
    const result = await walk(); assert.deepEqual(result.found, expected); assert.equal(result.last.nextCursor, null);
    assert.deepEqual(await reverse(result.last), expected);
    // Exercise a different partition of the same ties instead of testing only
    // page sizes which happen to align with timestamp groups.
    assert.deepEqual((await walk({ limit: 100 })).found, expected);
  });

  await t.test("the330-row search subset and literal wildcard Unicode metadata are complete in both directions", async () => {
    const subset = Array.from({ length: 330 }, (_, index) => idFor(330 - index));
    for (const search of ["Subset330", "Maths_100%", "Θ"]) {
      const result = await walk({ search }); assert.deepEqual(result.found, subset);
      assert.deepEqual(await reverse(result.last, { search }), subset);
    }
    assert.deepEqual((await walk({ search: "Approved tutor Ω" })).found, expected);
    assert.deepEqual((await walk({ search: "MathsX100%" })).found, []);
  });

  await t.test("empty upper/lower boundaries retain an opposite cursor and inclusive refresh retrieves the anchor", async () => {
    const first = (await page()).items[0], last = (await walk()).last.items.at(-1)!;
    const newer = await page({}, boundary(first), "newer");
    assert.deepEqual(newer.items, []); assert.equal(newer.previousCursor, null); assert.equal(newer.nextCursor, boundary(first));
    assert.equal((await page({}, newer.nextCursor!, "older", true)).items[0].id, first.id);
    const older = await page({}, boundary(last));
    assert.deepEqual(older.items, []); assert.equal(older.nextCursor, null); assert.equal(older.previousCursor, boundary(last));
    assert.equal((await page({}, older.previousCursor!, "newer", true)).items.at(-1)!.id, last.id);
  });

  await t.test("All, Unread, Archived and filtered pages apply membership before either cursor direction", async () => {
    const archived = Array.from({ length: 250 }, (_, index) => idFor((index + 1) * 4));
    const read = Array.from({ length: 200 }, (_, index) => idFor((index + 1) * 5));
    await pool.query('UPDATE conversation_participant SET "archivedAt"=clock_timestamp() WHERE "identityId"=$1 AND "conversationId"=ANY($2::uuid[])', [tutor.identityId, archived]);
    await pool.query('UPDATE conversation_participant SET "lastReadSequence"=1,"lastReadAt"=clock_timestamp() WHERE "identityId"=$1 AND "conversationId"=ANY($2::uuid[])', [tutor.identityId, read]);
    const archivedSet = new Set(archived), readSet = new Set(read);
    for (const folder of ["all", "unread", "archived"] as const) for (const search of ["", "Subset330"]) {
      const wanted = expected.filter((id) => (folder === "archived" ? archivedSet.has(id) : !archivedSet.has(id) && (folder !== "unread" || !readSet.has(id))) && (!search || Number.parseInt(id.slice(-12), 16) <= 330));
      const result = await walk({ folder, search }); assert.deepEqual(result.found, wanted);
      assert.deepEqual(await reverse(result.last, { folder, search }), wanted);
    }
    await pool.query('UPDATE conversation_participant SET "archivedAt"=NULL WHERE "identityId"=$1', [tutor.identityId]);
  });

  await t.test("an archived or live-reordered cursor row does not strand either side of an older window", async () => {
    const newest = await page({ limit: 100 }), middle = await page({ limit: 100 }, newest.nextCursor!);
    const anchor = middle.items[0], before = middle.previousCursor!;
    await repository.archiveConversation(actor, { conversationId: anchor.id, archived: true });
    assert.deepEqual(ids((await page({ limit: 100 }, before, "newer")).items), expected.slice(0, 100));
    assert.deepEqual(ids((await page({ limit: 100 }, middle.nextCursor!)).items), expected.slice(200, 300));
    await repository.archiveConversation(actor, { conversationId: anchor.id, archived: false });
    await repository.sendMessage(studentActor, { conversationId: anchor.id, body: "A fictional live reorder" });
    const result = await walk();
    const reordered = [anchor.id, ...expected.filter((id) => id !== anchor.id)];
    assert.deepEqual(result.found, reordered); assert.deepEqual(await reverse(result.last), reordered);
    let back = await page({ limit: 100 }, before, "newer");
    const reachable = ids(back.items);
    for (let count = 0; back.previousCursor && count < 3; count++) { back = await page({ limit: 100 }, back.previousCursor, "newer"); reachable.push(...ids(back.items)); }
    assert.equal(back.previousCursor, null);
    assert(reachable.includes(anchor.id), "Reverse navigation from the old tuple can still retrieve the moved anchor.");
    assert.equal(new Set(reachable).size, reachable.length);
  });

  await t.test("HTTP direction, inclusive cursors and page limits are validated without exposing other accounts", async () => {
    const api = createMessagingApi({ getService: async () => ({ actor, views, repository }), trustedOrigins: () => [origin] });
    const first = await page(); const cursor = first.nextCursor!;
    for (const query of ["direction=newer", "direction=sideways", "inclusive=true", "inclusive=maybe", "limit=101", "cursor=bad", "q=private"]) {
      const response = await api.conversations(new Request(`${origin}/api/messaging/conversations?${query}`));
      assert.equal(response.status, 400); assert.equal(response.headers.get("cache-control"), "no-store");
    }
    const response = await api.conversations(new Request(`${origin}/api/messaging/conversations?direction=newer&inclusive=true&limit=100&cursor=${encodeURIComponent(cursor)}`, { headers: { "X-Messaging-Search": encodeURIComponent("Approved tutor Ω") } }));
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    const body: MessagingConversationsResponse = await response.json(); assert(body.items.length > 0 && body.items.length <= 100);
    assert(body.items.some((item) => boundary(item) === cursor));
    const foreign = await views.listConversations(outsiderActor, { folder: "all", search: "", limit: 100, cursor, direction: "newer" });
    assert.deepEqual(foreign.items, []);
    await pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [student.userId]);
    assert.deepEqual((await page({}, cursor, "newer")).items, []); assert.deepEqual((await page({}, cursor)).items, []);
    await assert.rejects(views.getConversation(actor, first.items[0].id));
    await pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [student.userId]);
  });

  await t.test("actual forward and reverse projections retain indexed bounded queries", async () => {
    const captured: { sql: string; values: unknown[] }[] = [];
    const measured: Pick<Pool, "connect"> = { async connect() {
      const client = await pool.connect();
      return new Proxy(client, { get(target, key) {
        if (key === "query") return new Proxy(target.query, { apply(query, _receiver, argumentsList) {
          const [sql, values] = argumentsList;
          if (typeof sql === "string" && sql.includes('ORDER BY c."lastMessageAt"') && sql.includes("LIMIT $7") && Array.isArray(values)) captured.push({ sql, values });
          return Reflect.apply(query, target, argumentsList);
        } });
        return key === "release" ? target.release.bind(target) : Reflect.get(target, key);
      } });
    } };
    const measuredViews = createMessagingViews(measured), first = await page({ limit: 100 });
    for (const direction of ["older", "newer"] as const) await measuredViews.listConversations(actor, { folder: "all", search: "", limit: 37, cursor: first.nextCursor!, direction });
    assert.equal(captured.length, 2);
    for (const [index, query] of captured.entries()) {
      assert.equal(query.values.at(-1), 38, "The database fetches at most one extra row for its cursor.");
      const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, query.values);
      const plan: unknown = result.rows[0]["QUERY PLAN"]; assert(Array.isArray(plan));
      const root: unknown = plan[0]; assert(root && typeof root === "object" && "Plan" in root && "Execution Time" in root);
      const indexes = new Set<string>(), scans = new Set<string>();
      const inspect = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if ("Index Name" in node && typeof node["Index Name"] === "string") indexes.add(node["Index Name"]);
        if ("Node Type" in node && node["Node Type"] === "Seq Scan" && "Actual Loops" in node && Number(node["Actual Loops"]) > 0 && "Relation Name" in node && typeof node["Relation Name"] === "string") scans.add(node["Relation Name"]);
        if ("Plans" in node && Array.isArray(node.Plans)) node.Plans.forEach(inspect);
      };
      inspect(root.Plan);
      assert(indexes.has("message_conversation_sequence_key"));
      assert(!scans.has("message"), "Pagination must not scan the complete message history.");
      t.diagnostic(JSON.stringify({ direction: index ? "newer" : "older", executionMs: root["Execution Time"], indexes: [...indexes], executedSequentialScans: [...scans] }));
    }
  });
});
