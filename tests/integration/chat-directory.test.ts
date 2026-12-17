import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Pool } from "pg";
import { createRoomDirectoryRepository, directorySelectionSql } from "../../src/lib/chat-rooms/directory-repository.js";
import { canAccessRoomDirectory, canListMyRoom, canViewMemberRoomDetails } from "../../src/lib/chat-rooms/directory-policy.js";
import { canDiscoverRoom, canReadRoomMessages } from "../../src/lib/chat-rooms/permissions.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { hasOwnerBlockConflict, loadMember, loadRoom } from "../../src/lib/chat-rooms/transactions.js";
import { ChatRoomError, roomAudiences, roomVisibilities, type ChatRoomAccount, type CreateRoomInput, type RoomPolicyContext } from "../../src/lib/chat-rooms/types.js";
import { directorySections } from "../../src/lib/chat-rooms/directory-types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition, type ChatMemberFixture } from "../chat-test-helpers.js";

const cursorSecret = "disposable-directory-tests-secret-32-characters";
const concealed = (error: unknown) => error instanceof ChatRoomError && error.code === "UNAVAILABLE" && error.reason === "ROOM_UNAVAILABLE";
const failure = (code: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && error.code === code;
const config = (name: string, changes: Partial<CreateRoomInput> = {}): CreateRoomInput => ({ name, status: "active", visibility: "public", ...changes });

async function currentAccount(pool: Pick<Pool, "query">, identityId: string): Promise<ChatRoomAccount> {
  return (await pool.query<ChatRoomAccount>(`SELECT i.id AS "identityId",i."userId",u.role,
    p."ageCategory",p."tutorVerificationStatus",p."messagingStatus",
    (u.id IS NULL OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))) AS "activeBan"
    FROM messaging_identity i LEFT JOIN "user" u ON u.id=i."userId"
    LEFT JOIN messaging_profile p ON p."userId"=u.id WHERE i.id=$1`, [identityId])).rows[0];
}

async function currentContext(pool: Pool, roomId: string, actor: ChatRoomAccount): Promise<RoomPolicyContext> {
  const client = await pool.connect();
  try {
    const room = await loadRoom(client, roomId);
    assert(room && actor.identityId);
    const owner = room.ownerIdentityId ? await currentAccount(client, room.ownerIdentityId) : null;
    return { room, actor, owner, membership: await loadMember(client, roomId, actor.identityId), now: Date.now(), blockConflict: await hasOwnerBlockConflict(client, actor.identityId, room.ownerIdentityId) };
  } finally { client.release(); }
}

test("member directory uses current memberships, safe projections and read-only availability", { timeout: 120_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), directory = createRoomDirectoryRepository(f.pool, { cursorSecret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), other = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(student), stranger = await chatActorFor(other);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Jane Smith", owner.userId]);
  const publicRoom = await core.createPlatformRoom(a, config("Community mathematics", { description: "Current PostgreSQL content", subject: "Mathematics", educationLevel: "GCSE", rules: "Be kind.", maxMembers: 2 }));
  const privateRoom = await core.createPlatformRoom(a, config("Private study room", { visibility: "private" }));
  const approval = await core.createTutorRoom(o, config("Approval study room", { visibility: "approval_required" }));
  const tutorRoom = await core.createTutorRoom(o, config("Tutor study group", { maxMembers: 2 }));
  const lounge = await core.createPlatformRoom(a, config("Tutors' Lounge", { audience: "verified_tutors" }));
  await core.joinRoom(s, { roomId: publicRoom.id });
  await core.joinRoom(stranger, { roomId: publicRoom.id });
  await core.addMember(a, { roomId: privateRoom.id, userId: student.userId });
  await core.addMember(o, { roomId: approval.id, userId: student.userId });
  await core.joinRoom(s, { roomId: tutorRoom.id });

  await t.test("joined rooms include private and approved membership while nonmembers cannot discover private details", async () => {
    const mine = await directory.listRooms(s, { tab: "my-rooms" });
    assert.deepEqual(new Set(mine.items.map(room => room.id)), new Set([publicRoom.id, privateRoom.id, approval.id, tutorRoom.id]));
    assert(mine.items.every(room => room.joined));
    assert.equal((await directory.getRoomDetails(s, { roomId: privateRoom.id })).visibility, "private");
    assert(!(await directory.listRooms(stranger, { tab: "community" })).items.some(room => room.id === privateRoom.id));
    await assert.rejects(directory.getRoomDetails(stranger, { roomId: privateRoom.id }), concealed);
    for (const roomId of [randomUUID(), "invalid", "00000000-0000-0000-0000-000000000000"]) await assert.rejects(async () => directory.getRoomDetails(stranger, { roomId }), concealed);
  });

  await t.test("ownership sections use real records, tutor-only audience and current safe host names", async () => {
    const community = await directory.listRooms(s, { tab: "community" }), tutors = await directory.listRooms(s, { tab: "tutors" });
    assert(community.items.every(room => room.ownershipType === "platform"));
    assert(tutors.items.every(room => room.ownershipType === "tutor"));
    assert(!community.items.some(room => room.id === lounge.id));
    assert((await directory.listRooms(o, { tab: "community" })).items.some(room => room.id === lounge.id));
    assert.equal(tutors.items.find(room => room.id === tutorRoom.id)?.hostName, "Jane Smith");
    const published = await core.createPlatformRoom(a, config("Newly published community"));
    assert((await directory.listRooms(s, { tab: "community" })).items.some(room => room.id === published.id));
    assert.deepEqual(await directory.getDirectoryAccess(a), { eligible: false, canManageTutorRooms: false, canManagePlatformRooms: true });
    assert.deepEqual(await directory.getDirectoryAccess(o), { eligible: true, canManageTutorRooms: true, canManagePlatformRooms: false });
    await assert.rejects(directory.getRoomDetails(a, { roomId: publicRoom.id }), concealed);
    assert.equal((await directory.getRoomDetails(o, { roomId: tutorRoom.id })).canManage, true);
    assert.equal((await directory.getRoomDetails(s, { roomId: tutorRoom.id })).canManage, false);
  });

  await t.test("active counts include tutor owners, full existing memberships retain access, locked rooms are read-only", async () => {
    const full = await directory.getRoomDetails(s, { roomId: tutorRoom.id });
    assert.equal(full.activeMembers, 2); assert.equal(full.maxMembers, 2); assert.equal(full.joined, true); assert.equal(full.availability, "joined");
    assert.equal((await directory.getRoomDetails(stranger, { roomId: tutorRoom.id })).availability, "full");
    assert.equal((await directory.getRoomDetails(s, { roomId: approval.id })).activeMembers, 2);
    assert.equal((await directory.getRoomDetails(stranger, { roomId: approval.id })).availability, "approval_required");
    await core.changeRoomStatus(a, { roomId: privateRoom.id, expectedVersion: privateRoom.version, status: "locked" });
    const locked = await directory.getRoomDetails(s, { roomId: privateRoom.id });
    assert.equal(locked.availability, "locked"); assert.equal(locked.joined, true);
    assert((await directory.listRooms(s, { tab: "my-rooms" })).items.some(room => room.id === privateRoom.id));
  });

  await t.test("list/detail requests leave memberships, history, read cursors, audit and notifications unchanged", async () => {
    const snapshot = async () => (await f.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m."roomId",m."identityId") FROM chat_room_member m) AS members,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM chat_room r) AS rooms,
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM chat_room_message m) AS messages,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM chat_room_audit_event a) AS audit,
      (SELECT count(*) FROM email_notification_intent) AS email,
      (SELECT count(*) FROM push_notification_job) AS push,
      (SELECT count(*) FROM messaging_sync_change) AS private_sync`)).rows[0];
    const before = await snapshot();
    for (const tab of directorySections) await directory.listRooms(s, { tab });
    const detail = await directory.getRoomDetails(s, { roomId: publicRoom.id });
    await directory.getRoomDetails(stranger, { roomId: approval.id });
    assert.equal(detail.description, "Current PostgreSQL content"); assert.equal(detail.rules, "Be kind.");
    assert.deepEqual(await snapshot(), before);
    const allowed = ["id", "name", "description", "subject", "educationLevel", "ownershipType", "hostName", "visibility", "status", "activeMembers", "maxMembers", "joined", "availability", "audience", "postingMode", "rules", "expiresAt", "canManage"];
    assert.deepEqual(Object.keys(detail).sort(), allowed.sort());
    const serialized = JSON.stringify(detail);
    for (const hidden of [admin.identityId, owner.identityId, student.identityId, owner.userId, student.userId, "@example.test", "nextMessageSequence", "membershipGeneration", "lastReadSequence", "historyStartSequence", "version"]) assert(!serialized.includes(hidden));
  });

  await t.test("former private membership loses details without changing historical boundaries", async () => {
    const membership = ownChatMembership(await core.getMembership(s, { roomId: approval.id }));
    await core.leaveRoom(s, { roomId: approval.id, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version });
    assert(!(await directory.listRooms(s, { tab: "my-rooms" })).items.some(room => room.id === approval.id));
    assert((await directory.listRooms(s, { tab: "tutors" })).items.some(room => room.id === approval.id), "Former members can rediscover approval/public rooms under the canonical policy.");
    const privateMembership = ownChatMembership(await core.getMembership(s, { roomId: privateRoom.id }));
    await core.leaveRoom(s, { roomId: privateRoom.id, expectedGeneration: privateMembership.membershipGeneration, expectedVersion: privateMembership.version });
    const storedBefore = (await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [privateRoom.id, student.identityId])).rows;
    await assert.rejects(directory.getRoomDetails(s, { roomId: privateRoom.id }), concealed);
    assert.deepEqual((await f.pool.query('SELECT * FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [privateRoom.id, student.identityId])).rows, storedBefore);
  });

  await t.test("administrator suspension after listing immediately conceals details; archived history stays canonical only", async () => {
    assert((await directory.listRooms(s, { tab: "community" })).items.some(room => room.id === publicRoom.id));
    await core.changeRoomStatus(a, { roomId: publicRoom.id, expectedVersion: publicRoom.version, status: "suspended" });
    await assert.rejects(directory.getRoomDetails(s, { roomId: publicRoom.id }), concealed);
    assert(!(await directory.listRooms(s, { tab: "my-rooms" })).items.some(room => room.id === publicRoom.id));
    await core.changeRoomStatus(a, { roomId: tutorRoom.id, expectedVersion: tutorRoom.version, status: "archived" });
    const ctx = await currentContext(f.pool, tutorRoom.id, await currentAccount(f.pool, student.identityId));
    assert(canReadRoomMessages(ctx).allowed, "The new directory does not remove existing archived reading rights.");
    assert.equal(canViewMemberRoomDetails(ctx).allowed, false);
    await assert.rejects(directory.getRoomDetails(s, { roomId: tutorRoom.id }), concealed);
  });
});

test("SQL directory eligibility has canonical policy parity before every bounded page", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), directory = createRoomDirectoryRepository(f.pool, { cursorSecret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const a = await chatActorFor(admin), o = await chatActorFor(owner);
  const definitions: { label: string; member: ChatMemberFixture }[] = [
    { label: "student", member: await seedChatMember(f.pool) },
    { label: "guardian", member: await seedChatMember(f.pool, { role: "parent_guardian" }) },
    { label: "owner", member: owner },
    { label: "verified tutor", member: await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }) },
    { label: "unknown age", member: await seedChatMember(f.pool, { ageCategory: "unknown" }) },
    { label: "under18", member: await seedChatMember(f.pool, { ageCategory: "under_18" }) },
    { label: "unverified tutor", member: await seedChatMember(f.pool, { role: "tutor" }) },
    { label: "restricted", member: await seedChatMember(f.pool, { messagingStatus: "restricted" }) },
    { label: "no profile", member: await seedChatMember(f.pool, { noProfile: true }) },
    { label: "administrator", member: admin },
    { label: "expired ban", member: await seedChatMember(f.pool, { banned: true, banExpires: new Date(Date.now() - 60_000) }) },
    { label: "current ban", member: await seedChatMember(f.pool, { banned: true }) },
  ];
  const student = definitions[0].member, s = await chatActorFor(student);
  const ids: string[] = [];
  const create = async (ownership: "platform" | "tutor", input: CreateRoomInput) => {
    const room = ownership === "platform" ? await core.createPlatformRoom(a, input) : await core.createTutorRoom(o, input);
    ids.push(room.id); return room;
  };
  for (const ownership of ["platform", "tutor"] as const) for (const audience of roomAudiences) for (const visibility of roomVisibilities) {
    const room = await create(ownership, config(`${ownership}/${audience}/${visibility}`, { audience, visibility }));
    if (audience === "adults" && visibility === "private") await core.addMember(ownership === "platform" ? a : o, { roomId: room.id, userId: student.userId });
  }
  for (const ownership of ["platform", "tutor"] as const) {
    await create(ownership, config(`${ownership}/draft`, { status: "draft" }));
    for (const status of ["locked", "archived", "suspended"] as const) {
      const room = await create(ownership, config(`${ownership}/${status}`));
      await core.joinRoom(s, { roomId: room.id });
      await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status });
    }
    const expired = await create(ownership, config(`${ownership}/expired`));
    await f.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [expired.id]);
    await waitForChatCondition(async () => (await f.pool.query('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [expired.id])).rows[0].expired, "The test expiry must be current.");
  }
  for (const membershipStatus of ["active", "left", "removed", "restricted", "banned"] as const) {
    const room = await create("tutor", config(`Membership ${membershipStatus}`));
    const member = await core.joinRoom(s, { roomId: room.id });
    if (membershipStatus === "left") await core.leaveRoom(s, { roomId: room.id, expectedGeneration: member.membershipGeneration, expectedVersion: member.version });
    else if (membershipStatus !== "active") await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus });
  }
  for (const state of ["unverified", "deleted", "suspended"] as const) {
    const unavailableOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const room = await core.createTutorRoom(await chatActorFor(unavailableOwner), config(`Owner ${state}`)); ids.push(room.id);
    if (state === "deleted") await f.pool.query('DELETE FROM "user" WHERE id=$1', [unavailableOwner.userId]);
    else if (state === "suspended") await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [unavailableOwner.userId]);
    else await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [unavailableOwner.userId]);
  }
  const privateMessaging = createMessagingRepository(f.pool);
  const peer = await seedChatMember(f.pool), peerRoom = await create("platform", config("Unrelated peer block"));
  await core.joinRoom(await chatActorFor(peer), { roomId: peerRoom.id });
  await privateMessaging.blockUser(s, peer.userId);
  for (const direction of ["actor blocks owner", "owner blocks actor"] as const) {
    const blockedOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await chatActorFor(blockedOwner);
    const room = await core.createTutorRoom(actor, config(direction)); ids.push(room.id);
    if (direction === "actor blocks owner") await privateMessaging.blockUser(s, blockedOwner.userId);
    else await privateMessaging.blockUser(actor, student.userId);
  }

  for (const { label, member } of definitions) await t.test(`${label}: exact SQL/policy parity across sections and details`, async () => {
    const actor = await chatActorFor(member), account = await currentAccount(f.pool, member.identityId);
    const contexts = await Promise.all(ids.map(id => currentContext(f.pool, id, account)));
    if (!canAccessRoomDirectory(account).allowed) {
      for (const tab of directorySections) await assert.rejects(directory.listRooms(actor, { tab }), failure("NOT_AUTHORIZED"));
      assert.equal((await directory.getDirectoryAccess(actor)).eligible, false);
      await assert.rejects(directory.getRoomDetails(actor, { roomId: ids[0] }), account.activeBan ? failure("NOT_AUTHORIZED") : concealed);
      return;
    }
    for (const tab of directorySections) {
      const expected = contexts.filter(ctx => tab === "my-rooms" ? canListMyRoom(ctx).allowed : ctx.room?.ownershipType === (tab === "community" ? "platform" : "tutor") && canDiscoverRoom(ctx).allowed).map(ctx => ctx.room!.id).sort();
      const actual: string[] = [];
      let cursor: string | undefined, pages = 0;
      do {
        const page = await directory.listRooms(actor, { tab, ...(cursor ? { cursor } : {}) });
        assert(page.items.length <= 12); assert(++pages <= ids.length + 1);
        for (const room of page.items) {
          assert(!actual.includes(room.id)); actual.push(room.id);
          assert.equal((await directory.getRoomDetails(actor, { roomId: room.id })).id, room.id);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(actual.sort(), expected, `SQL must neither leak nor omit ${tab} rooms.`);
    }
    for (const ctx of contexts.filter(ctx => !canViewMemberRoomDetails(ctx).allowed)) await assert.rejects(directory.getRoomDetails(actor, { roomId: ctx.room!.id }), concealed);
    assert((await directory.listRooms(actor, { tab: "community" })).items.length > 0);
  });

  await t.test("representative plans keep membership aggregation bounded to selected rooms", async () => {
    await f.pool.query("ANALYZE chat_room; ANALYZE chat_room_member");
    const plans: Record<string, unknown> = {};
    for (const tab of directorySections) {
      const { from, where, key, direction } = directorySelectionSql(tab);
      const result = await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) WITH selected AS MATERIALIZED (
        SELECT r.id,${key} AS "sortKey" ${from} WHERE ${where}
        ORDER BY ${key} ${direction},r.id ${direction} LIMIT 13
      ) SELECT selected.id,members.count FROM selected LEFT JOIN LATERAL (
        SELECT count(*)::int AS count FROM chat_room_member m WHERE m."roomId"=selected.id
          AND m."membershipStatus"='active' AND m."leftAt" IS NULL
      ) members ON true`, [student.userId, student.identityId]);
      const plan = result.rows[0]["QUERY PLAN"][0];
      const visit = (node: Record<string, unknown>): Record<string, unknown>[] => [node, ...((node.Plans ?? []) as Record<string, unknown>[]).flatMap(visit)];
      const nodes = visit(plan.Plan);
      const limit = nodes.find(node => node["Node Type"] === "Limit"); assert(limit); assert(Number(limit["Actual Rows"]) <= 13);
      const aggregate = nodes.find(node => node["Node Type"] === "Aggregate" && (node.Plans as Record<string, unknown>[] | undefined)?.some(child => child["Relation Name"] === "chat_room_member"));
      assert(aggregate); assert(Number(aggregate["Actual Loops"]) <= 13);
      plans[tab] = plan;
      t.diagnostic(`${tab}: selected ${limit["Actual Rows"]} rooms, membership aggregate ${aggregate["Actual Loops"]} loops, ${plan["Execution Time"]}ms; existing indexed identity/room joins, no new index justified at this fixture size.`);
    }
    const evidence = resolve("dist/ts-chat-004/query-plans.json"); await mkdir(resolve("dist/ts-chat-004"), { recursive: true });
    await writeFile(evidence, JSON.stringify(plans, null, 2) + "\n");
  });
});

test("directory keysets remain scoped, deterministic and filtered before pagination", { timeout: 120_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), directory = createRoomDirectoryRepository(f.pool, { cursorSecret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), other = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(student);
  const community: string[] = [], tutors: string[] = [];
  for (let index = 0; index < 27; index++) {
    const room = await core.createPlatformRoom(a, config(`Community ${String(index).padStart(2, "0")}`)); community.push(room.id);
    const tutor = await core.createTutorRoom(o, config(`Tutor ${String(index).padStart(2, "0")}`)); tutors.unshift(tutor.id);
    await core.joinRoom(s, { roomId: room.id });
  }
  await core.createPlatformRoom(a, config("AAAA private excluded", { visibility: "private" }));
  await core.createTutorRoom(o, config("AAAA draft excluded", { status: "draft" }));
  for (const [tab, expected] of [["community", community], ["my-rooms", community], ["tutors", tutors]] as const) await t.test(`${tab}: full bounded pages, stable ordering and no ownership gaps`, async () => {
    const first = await directory.listRooms(s, { tab }); assert.equal(first.items.length, 12); assert(first.nextCursor);
    const second = await directory.listRooms(s, { tab, cursor: first.nextCursor }); assert.equal(second.items.length, 12); assert(second.nextCursor);
    const third = await directory.listRooms(s, { tab, cursor: second.nextCursor }); assert.equal(third.items.length, 3); assert.equal(third.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items, ...third.items].map(room => room.id), expected);
    const returned = await directory.listRooms(s, { tab, cursor: first.nextCursor });
    assert.deepEqual(returned.items, second.items, "Returning to an unchanged section/cursor reproduces the page.");
    assert(returned.nextCursor);
    assert.deepEqual((await directory.listRooms(s, { tab, cursor: returned.nextCursor })).items, third.items, "Freshly encrypted cursors retain the same continuation semantics.");
  });
  await t.test("cross-account, cross-session, cross-section and forged cursors are rejected", async () => {
    const first = await directory.listRooms(s, { tab: "community" }); assert(first.nextCursor);
    await assert.rejects(directory.listRooms(await chatActorFor(other), { tab: "community", cursor: first.nextCursor }), failure("INVALID_INPUT"));
    await assert.rejects(directory.listRooms(s, { tab: "tutors", cursor: first.nextCursor }), failure("INVALID_INPUT"));
    const sessionId = randomUUID(); await f.pool.query('INSERT INTO session (id,token,"expiresAt","updatedAt","userId") VALUES ($1,$2,clock_timestamp()+interval \'1 hour\',clock_timestamp(),$3)', [sessionId, randomUUID(), student.userId]);
    await assert.rejects(directory.listRooms(await chatActorFor({ userId: student.userId, sessionId }), { tab: "community", cursor: first.nextCursor }), failure("INVALID_INPUT"));
    await assert.rejects(directory.listRooms(s, { tab: "community", cursor: first.nextCursor.slice(0, -8) + "AAAAAAAA" }), failure("INVALID_INPUT"));
  });
  await t.test("an unavailable/renamed anchor yields a safe reset and never reveals hidden metadata", async () => {
    const page = await directory.listRooms(s, { tab: "community" }); assert(page.nextCursor);
    const anchor = page.items.at(-1)!;
    const source = await core.getRoomForManagement(a, { roomId: anchor.id });
    await core.updateRoom(a, { roomId: anchor.id, expectedVersion: source.version, name: "Changed sorting key" });
    await assert.rejects(directory.listRooms(s, { tab: "community", cursor: page.nextCursor }), failure("INVALID_INPUT"));
    const fresh = await directory.listRooms(s, { tab: "community" }); assert(fresh.nextCursor);
    const suspended = await core.getRoomForManagement(a, { roomId: fresh.items.at(-1)!.id });
    await core.changeRoomStatus(a, { roomId: suspended.id, expectedVersion: suspended.version, status: "suspended" });
    await assert.rejects(directory.listRooms(s, { tab: "community", cursor: fresh.nextCursor }), failure("INVALID_INPUT"));
    await assert.rejects(directory.getRoomDetails(s, { roomId: suspended.id }), concealed);
  });
  await t.test("verification and session revocation are rechecked with an already resolved actor", async () => {
    assert((await directory.listRooms(s, { tab: "tutors" })).items.length > 0);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [owner.userId]);
    assert.deepEqual((await directory.listRooms(s, { tab: "tutors" })).items, []);
    await assert.rejects(directory.getRoomDetails(s, { roomId: tutors[0] }), concealed);
    await f.pool.query('DELETE FROM session WHERE id=$1', [student.sessionId]);
    await assert.rejects(directory.listRooms(s, { tab: "community" }), failure("AUTHENTICATION_REQUIRED"));
    await assert.rejects(directory.getRoomDetails(s, { roomId: community[0] }), failure("AUTHENTICATION_REQUIRED"));
  });
});
