import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, platform, totalmem } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { Pool } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { ChatRoomError } from "../../src/lib/chat-rooms/types";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import type { TrustedMessagingActor } from "../../src/lib/messaging/actor";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember } from "../chat-test-helpers";
const denied = (error: unknown) => error instanceof ChatRoomError
  && ["NOT_AUTHORIZED", "AUTHENTICATION_REQUIRED", "INVALID_INPUT"].includes(error.code)
  && error.message === "The chat room operation could not be completed.";
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";
type CapturedQuery = { text: string; values: readonly unknown[] };
function observedPool(pool: Pool, observe: (query: CapturedQuery) => void): Pool {
  return new Proxy(pool, { get(target, property) {
    if (property === "connect") return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, name) {
        if (name === "query") return (sql: unknown, ...arguments_: unknown[]) => {
          if (typeof sql === "string") observe({ text: sql, values: Array.isArray(arguments_[0]) ? arguments_[0] : [] });
          return Reflect.apply(owned.query, owned, [sql, ...arguments_]);
        };
        const value: unknown = Reflect.get(owned, name, owned); return typeof value === "function" ? value.bind(owned) : value;
      } });
    };
    const value: unknown = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("focused member query measurements remain bounded at 25, 100, 500 and 1000 members", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), rooms = createChatRoomRepository(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), actor = await chatActorFor(admin);
  const statements: CapturedQuery[] = [];
  const management = createMemberManagementRepository(observedPool(f.pool, query => statements.push(query)), { cursorSecret: "focused-member-management-measurement-secret" });
  const cohorts: { members: number; samples: number; warmups: number; medianMs: number; p95Ms: number; maximumMs: number; queryCount: number }[] = [];
  let plan: unknown;
  for (const count of [25, 100, 500, 1000]) {
    const room = await rooms.createPlatformRoom(actor, { name: `Focused ${count}-member query room`, status: "active", maxMembers: 10_000 });
    const people = Array.from({ length: count }, (_, index) => ({ id: randomUUID(), name: `Measured Member ${index.toString().padStart(4, "0")}`, email: `measured-${randomUUID()}@example.test` }));
    await f.pool.query(`INSERT INTO "user" (id,name,email,"emailVerified",role) SELECT p.id,p.name,p.email,true,'student' FROM jsonb_to_recordset($1::jsonb) AS p(id text,name text,email text)`, [JSON.stringify(people)]);
    // Normal per-row profile triggers remain enabled. Bounded fixture batches
    // avoid making one seed statement exceed the unchanged fixture timeout.
    for (let offset = 0; offset < people.length; offset += 50) await f.pool.query(`INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") SELECT unnest($1::text[]),'adult','unverified','enabled'`, [people.slice(offset, offset + 50).map(value => value.id)]);
    const identities = await f.pool.query<{ id: string }>(`INSERT INTO messaging_identity ("userId") SELECT unnest($1::text[]) RETURNING id`, [people.map(value => value.id)]);
    await f.pool.query(`INSERT INTO chat_room_member ("roomId","identityId") SELECT $1,unnest($2::uuid[])`, [room.id, identities.rows.map(value => value.id)]);
    await f.pool.query('ANALYZE chat_room_member'); await f.pool.query('ANALYZE "user"');
    const samples: number[] = [], queryCounts: number[] = [];
    for (let iteration = 0; iteration < 25; iteration++) {
      statements.length = 0; const start = performance.now();
      const page = await management.listManagedMembers(actor, { roomId: room.id });
      const duration = performance.now() - start;
      assert.equal(page.items.length, 25); assert.equal(page.summary.total, count);
      assert(statements.length <= 25, "Canonical transaction and set-based reads must remain bounded.");
      assert(!statements.some(query => /^\s*(?:INSERT|UPDATE|DELETE|ALTER|CREATE)\b/i.test(query.text)), "Management reads must not mutate existing state.");
      if (iteration >= 5) { samples.push(duration); queryCounts.push(statements.length); }
    }
    assert.equal(new Set(queryCounts).size, 1); samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    if (!process.env.CI) assert(p95 < 200, `The ${count}-member first page exceeded the controlled 200ms p95 target.`);
    cohorts.push({ members: count, samples: samples.length, warmups: 5, medianMs: samples[Math.floor(samples.length / 2)], p95Ms: p95, maximumMs: samples.at(-1)!, queryCount: queryCounts[0] });
    if (count === 1000) {
      const pageQuery = [...statements].reverse().find(query => query.text.includes("chat_room_member") && /ORDER BY/i.test(query.text) && /LIMIT/i.test(query.text));
      assert(pageQuery, "Capture the actual bounded page SQL for the representative plan.");
      plan = (await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${pageQuery.text}`, [...pageQuery.values])).rows[0]["QUERY PLAN"];
    }
  }
  assert.equal(new Set(cohorts.map(value => value.queryCount)).size, 1, "Query count grew with membership.");
  const directory = resolve(__dirname, "../../dist/ts-chat-015a"); await mkdir(directory, { recursive: true });
  const report = { status: "PASS", scope: "Focused canonical PostgreSQL first-page reads, without sustained or platform load", latencyGateEnforced: !process.env.CI, hardware: { node: process.version, platform: platform(), cpu: cpus()[0]?.model, logicalCpus: cpus().length, hostMemoryBytes: totalmem() }, cohorts, representativePlan: plan };
  await writeFile(resolve(directory, "member-query-measurements.json"), JSON.stringify(report, null, 2) + "\n");
  console.log("Focused member query measurements:", JSON.stringify({ cohorts, representativePlanRecorded: Boolean(plan) }));
});

test("TS-CHAT-015A room-scoped, privacy-filtered member management", { timeout: 120_000 }, async t => {
  const f = await chatFixture(t), rooms = createChatRoomRepository(f.pool);
  const management = createMemberManagementRepository(f.pool, { cursorSecret: "focused-member-management-integration-secret" });
  const privateMessages = createMessagingRepository(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const moderator = await seedChatMember(f.pool), member = await seedChatMember(f.pool), target = await seedChatMember(f.pool);
  const otherOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), adminTarget = await seedChatMember(f.pool);
  const accounts = [admin, owner, moderator, member, target, otherOwner, adminTarget];
  const [adminActor, ownerActor, moderatorActor, memberActor, targetActor, otherOwnerActor, adminTargetActor] = await Promise.all(accounts.map(chatActorFor));
  const room = await rooms.createTutorRoom(ownerActor, { name: "Focused read-only management", visibility: "public", status: "active", maxMembers: 100 });
  const otherRoom = await rooms.createTutorRoom(otherOwnerActor, { name: "Other owner's private room", visibility: "private", status: "active" });
  for (const [person, name] of [[owner, "Rowan Tutor Owner"], [moderator, "Morgan Room Moderator"], [member, "Alex Ordinary Member"], [target, "Casey 100%_Literal"]] as const) await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [person.userId, name]);
  for (const actor of [moderatorActor, memberActor, targetActor, adminTargetActor]) await rooms.joinRoom(actor, { roomId: room.id });
  await f.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [adminTarget.userId]);
  const modMembership = ownChatMembership(await rooms.getMembership(moderatorActor, { roomId: room.id }));
  await rooms.changeMembership(adminActor, { roomId: room.id, userId: moderator.userId, expectedGeneration: modMembership.membershipGeneration, expectedVersion: modMembership.version, membershipRole: "moderator" });
  const reference = async (actor = ownerActor, search = "Casey") => {
    const page = await management.listManagedMembers(actor, { roomId: room.id, search }); assert.equal(page.items.length, 1); return page.items[0].memberRef;
  };
  await t.test("administrator, owner and moderator reuse canonical authority and derived ownership", async () => {
    const administrator = await management.listManagedMembers(adminActor, { roomId: room.id });
    assert.equal(administrator.room.authority, "platform_admin"); assert.equal(administrator.summary.total, 5);
    for (const row of administrator.items) {
      assert.deepEqual(Object.keys(row).sort(), ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt"].sort());
      for (const identity of accounts) for (const id of [identity.identityId, identity.userId, identity.sessionId]) assert(!JSON.stringify(row).includes(id));
    }
    assert(!/lastReadSequence|historyStartSequence|notification|reporter|safeguarding|email|dateOfBirth|phone|presence/i.test(JSON.stringify(administrator)));
    const own = await management.listManagedMembers(ownerActor, { roomId: room.id });
    assert.equal(own.room.authority, "room_owner"); assert.equal(own.summary.total, 4);
    assert.equal(own.items.find(value => value.displayName === "Rowan Tutor Owner")?.roomRole, "owner");
    assert.equal(own.items.find(value => value.displayName === "Morgan Room Moderator")?.roomRole, "moderator");
    const mod = await management.listManagedMembers(moderatorActor, { roomId: room.id });
    assert.equal(mod.room.authority, "room_moderator"); assert.equal(mod.summary.total, 3); assert(!mod.items.some(value => value.roomRole === "owner"));
  });
  await t.test("ordinary members, unrelated tutors and cross-room references cannot inspect management", async () => {
    const ref = await reference();
    for (const actor of [memberActor, otherOwnerActor]) {
      await assert.rejects(async () => management.listManagedMembers(actor, { roomId: room.id }), denied);
      await assert.rejects(async () => management.getManagedMember(actor, { roomId: room.id, memberRef: ref }), denied);
    }
    await assert.rejects(async () => management.listManagedMembers(ownerActor, { roomId: otherRoom.id }), denied);
    await assert.rejects(async () => management.getManagedMember(adminActor, { roomId: otherRoom.id, memberRef: await reference(adminActor) }), denied);
    await assert.rejects(async () => management.listManagedMembers({} as TrustedMessagingActor, { roomId: room.id }), denied);
  });
  await t.test("both block directions conceal rows, details, search hits and aggregate counts", async () => {
    for (const blocker of [targetActor, ownerActor]) {
      const ref = await reference(), blocked = blocker === targetActor ? owner.userId : target.userId;
      await privateMessages.blockUser(blocker, blocked);
      const hidden = await management.listManagedMembers(ownerActor, { roomId: room.id });
      assert.equal(hidden.summary.total, 3); assert(!hidden.items.some(value => value.displayName === "Casey 100%_Literal"));
      assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Casey" })).summary.total, 0);
      await assert.rejects(async () => management.getManagedMember(ownerActor, { roomId: room.id, memberRef: ref }), denied);
      await privateMessages.unblockUser(blocker, blocked);
    }
  });
  await t.test("search is case-insensitive, literal, trimmed, bounded and room-scoped", async () => {
    for (const search of ["cAsEy", "  100%_Literal  ", "%_"]) {
      const page = await management.listManagedMembers(ownerActor, { roomId: room.id, search });
      assert.equal(page.items.length, 1); assert.equal(page.items[0].displayName, "Casey 100%_Literal");
    }
    const none = await management.listManagedMembers(ownerActor, { roomId: room.id, search: "not-a-member" });
    assert.deepEqual(none.items, []); assert.equal(none.summary.total, 0); assert.equal(none.nextCursor, null);
    await assert.rejects(async () => management.listManagedMembers(ownerActor, { roomId: room.id, search: "x".repeat(201) }), invalid);
  });
  await t.test("search indexes approved display labels, concealing contact and nonvisible metadata", async () => {
    const label = await seedChatMember(f.pool); await rooms.addMember(ownerActor, { roomId: room.id, userId: label.userId });
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [label.userId, "private@example.test"]);
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "private" })).summary.total, 0);
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Room member" })).items.length, 1);
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [label.userId, "A\u200bda"]);
    const visible = await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Ada" });
    assert.equal(visible.items.length, 1); assert.equal(visible.items[0].displayName, "Ada");
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [label.userId, "Ame\u0301lie"]);
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Amélie" })).items[0].displayName, "Amélie");
  });
  await t.test("roles and actual restriction statuses filter the same visible summary dataset", async () => {
    const own = await management.listManagedMembers(ownerActor, { roomId: room.id, role: "owner" });
    assert.equal(own.items.length, 1); assert.equal(own.items[0].roomRole, "owner"); assert.equal(own.summary.total, 1);
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, role: "moderator" })).items.length, 1);
    const current = ownChatMembership(await rooms.getMembership(targetActor, { roomId: room.id }));
    await rooms.changeMembership(ownerActor, { roomId: room.id, userId: target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "restricted" });
    const restricted = await management.listManagedMembers(ownerActor, { roomId: room.id, status: "restricted" });
    assert.equal(restricted.summary.total, 1); assert.equal(restricted.summary.restricted, 1); assert.equal(restricted.items[0].membershipStatus, "restricted");
  });
  await t.test("details expose safe dates and permitted layers while concealing higher-authority provenance", async () => {
    const staleRef = await reference(), current = await rooms.getMembershipForManagement(adminActor, { roomId: room.id, userId: target.userId });
    await rooms.changeMembership(adminActor, { roomId: room.id, userId: target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "banned" });
    await assert.rejects(async () => management.getManagedMember(ownerActor, { roomId: room.id, memberRef: staleRef }), denied);
    const detail = await management.getManagedMember(ownerActor, { roomId: room.id, memberRef: await reference() });
    assert.deepEqual(Object.keys(detail).sort(), ["memberRef", "displayName", "roomRole", "membershipStatus", "joinedAt", "leftAt", "effectiveRestrictionStatus", "higherAuthorityRestriction", "restrictions"].sort());
    assert.equal(detail.effectiveRestrictionStatus, "banned"); assert.equal(detail.higherAuthorityRestriction, true); assert(detail.leftAt);
    assert.deepEqual(detail.restrictions.map(value => value.authority), ["room_owner"]);
    assert(detail.restrictions.every(value => Object.keys(value).sort().join() === ["authority", "imposedAt", "restrictionStatus"].sort().join()));
    const privileged = await management.getManagedMember(adminActor, { roomId: room.id, memberRef: await reference(adminActor) });
    assert.equal(privileged.higherAuthorityRestriction, false); assert.equal(privileged.restrictions.length, 2);
    assert(!/imposedByIdentityId|clearedByIdentityId|source|restrictionRevision|membershipGeneration|lastRead|historyStart|email|reporter|protectedText/.test(JSON.stringify(detail)));
  });
  await t.test("retired accounts retain the protected former-member display convention", async () => {
    const retired = await seedChatMember(f.pool), actor = await chatActorFor(retired);
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [retired.userId, "Retired Private Display"]);
    await rooms.joinRoom(actor, { roomId: room.id }); const ref = await reference(ownerActor, "Retired Private Display");
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [retired.userId]);
    assert.equal((await management.getManagedMember(ownerActor, { roomId: room.id, memberRef: ref })).displayName, "Former member");
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Retired Private Display" })).summary.total, 0);
    assert.equal((await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Former member" })).items.length, 1);
  });
  await t.test("duplicate display names paginate once per admission under every supported ordering", async () => {
    const identifiers: string[] = [];
    for (let index = 0; index < 7; index++) {
      const duplicate = await seedChatMember(f.pool); identifiers.push(duplicate.identityId);
      await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [duplicate.userId, "Duplicate Name"]);
      await rooms.addMember(ownerActor, { roomId: room.id, userId: duplicate.userId });
    }
    const expected = (await f.pool.query<{ joined: string }>(`SELECT to_char("joinedAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS joined FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=ANY($2::uuid[])`, [room.id, identifiers])).rows.map(value => value.joined).sort();
    assert.equal(new Set(expected).size, 7, "The fixture must distinguish admissions independently of randomized public references.");
    for (const sort of ["name_asc", "name_desc", "newest", "oldest"] as const) {
      const all: string[] = []; let cursor: string | undefined;
      do {
        const page = await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Duplicate Name", sort, limit: 2, ...(cursor ? { cursor } : {}) });
        assert(page.items.length <= 2); all.push(...page.items.map(value => value.joinedAt)); cursor = page.nextCursor ?? undefined;
        assert(all.length <= 8, "Pagination failed to terminate at the room result set.");
      } while (cursor);
      assert.equal(all.length, 7); assert.deepEqual([...all].sort(), expected);
      const repeated = await management.listManagedMembers(ownerActor, { roomId: room.id, search: "Duplicate Name", sort, limit: 2 });
      assert.deepEqual(repeated.items.map(value => value.joinedAt), all.slice(0, 2));
    }
  });
  await t.test("invalid, cross-room, changed-filter and changed-sort cursors fail safely", async () => {
    const page = await management.listManagedMembers(ownerActor, { roomId: room.id, limit: 2 }); assert(page.nextCursor);
    for (const input of [{ cursor: "invalid" }, { cursor: page.nextCursor, roomId: otherRoom.id }, { cursor: page.nextCursor, search: "Duplicate" }, { cursor: page.nextCursor, sort: "oldest" as const }]) await assert.rejects(async () => management.listManagedMembers(ownerActor, { roomId: room.id, limit: 2, ...input }), denied);
    await assert.rejects(async () => management.listManagedMembers(ownerActor, { roomId: room.id, limit: 101 }), invalid);
    assert((await management.listManagedMembers(ownerActor, { roomId: room.id })).items.length <= 25);
  });
  await t.test("current restrictions, suspended accounts, expired and revoked sessions reject retained actors", async () => {
    await f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [moderator.userId]);
    await assert.rejects(async () => management.listManagedMembers(moderatorActor, { roomId: room.id }), denied);
    await f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'enabled\' WHERE "userId"=$1', [moderator.userId]);
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [moderator.userId]);
    await assert.rejects(async () => management.listManagedMembers(moderatorActor, { roomId: room.id }), denied);
    await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [moderator.userId]);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [moderator.sessionId]);
    await assert.rejects(async () => management.listManagedMembers(moderatorActor, { roomId: room.id }), denied);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [moderator.sessionId]);
    await f.pool.query('DELETE FROM session WHERE id=$1', [moderator.sessionId]);
    await assert.rejects(async () => management.listManagedMembers(moderatorActor, { roomId: room.id }), denied);
  });
  await t.test("withdrawn moderator authority rejects previously issued cursors and details", async () => {
    const replacement = await seedChatMember(f.pool), actor = await chatActorFor(replacement), joined = await rooms.joinRoom(actor, { roomId: room.id });
    await rooms.changeMembership(adminActor, { roomId: room.id, userId: replacement.userId, expectedGeneration: joined.membershipGeneration, expectedVersion: joined.version, membershipRole: "moderator" });
    const page = await management.listManagedMembers(actor, { roomId: room.id, limit: 2 }); assert(page.nextCursor);
    const current = await rooms.getMembershipForManagement(adminActor, { roomId: room.id, userId: replacement.userId });
    await rooms.changeMembership(adminActor, { roomId: room.id, userId: replacement.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "member" });
    await assert.rejects(async () => management.listManagedMembers(actor, { roomId: room.id, limit: 2, cursor: page.nextCursor! }), denied);
    await assert.rejects(async () => management.getManagedMember(actor, { roomId: room.id, memberRef: page.items[0].memberRef }), denied);
  });
});
