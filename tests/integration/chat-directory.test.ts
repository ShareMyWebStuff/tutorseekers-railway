import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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
import { directorySections, directorySorts } from "../../src/lib/chat-rooms/directory-types.js";
import { createPerformanceQueryCapture, sanitizePerformancePlan } from "../../benchmarks/performance/sql-plans.js";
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
    const evidence = resolve("dist/ts-chat-005/base-directory-query-plans.json"); await mkdir(resolve("dist/ts-chat-005"), { recursive: true });
    await writeFile(evidence, JSON.stringify(plans, null, 2) + "\n");
  });
});

test("directory search and combined filters preserve privacy, capacity and opaque keysets", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), directory = createRoomDirectoryRepository(f.pool, { cursorSecret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(student), stranger = await chatActorFor(outsider);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Dr O'Brien Élodie", owner.userId]);
  const maths = await core.createPlatformRoom(a, config("Mathematics workshop", { description: "Algebra and calculus for curious learners", subject: "Mathematics", educationLevel: "GCSE", maxMembers: 5 }));
  const science = await core.createPlatformRoom(a, config("Curious workshop", { description: "Laboratory observations", subject: "Science", educationLevel: "A-Level" }));
  const literal = await core.createPlatformRoom(a, config("Café O'Brien 100%_\\", { subject: "Cafe\u0301\u00a0 étude", educationLevel: "GCSE\u00a0  revision" }));
  await core.createPlatformRoom(a, config("Canonical metadata duplicate", { subject: "CAFÉ ÉTUDE", educationLevel: "gcse revision" }));
  const publicTutor = await core.createTutorRoom(o, config("Tutor public workshop", { subject: "Mathematics", educationLevel: "GCSE", maxMembers: 2 }));
  const approvalTutor = await core.createTutorRoom(o, config("Tutor approved workshop", { subject: "Mathematics", educationLevel: "GCSE", visibility: "approval_required", maxMembers: 5 }));
  const locked = await core.createTutorRoom(o, config("Tutor locked workshop", { subject: "Mathematics", educationLevel: "GCSE" }));
  await core.changeRoomStatus(a, { roomId: locked.id, expectedVersion: locked.version, status: "locked" });
  const privateRoom = await core.createPlatformRoom(a, config("Unfindable secret vector", { subject: "Confidential subject vector", educationLevel: "Confidential level vector", visibility: "private" }));
  await core.addMember(a, { roomId: privateRoom.id, userId: student.userId });
  await core.joinRoom(s, { roomId: maths.id }); await core.joinRoom(s, { roomId: publicTutor.id });

  await t.test("name, description, subject, education level and safe tutor display name are searchable", async () => {
    for (const [query, id] of [
      [{ tab: "community", q: "Mathematics workshop" }, maths.id],
      [{ tab: "community", q: "CALCULUS" }, maths.id],
      [{ tab: "community", q: "Science" }, science.id],
      [{ tab: "community", q: "A-Level" }, science.id],
      [{ tab: "tutors", q: "O'Brien Élodie" }, publicTutor.id],
      [{ tab: "community", q: "GCSE calculus" }, maths.id],
    ] as const) assert((await directory.listRooms(s, query)).items.some(room => room.id === id));
    assert.deepEqual((await directory.listRooms(s, { tab: "tutors", q: `${owner.userId}@example.test` })).items, []);
    assert.deepEqual((await directory.listRooms(s, { tab: "community", q: "TutorSeekers Community" })).items, [], "The fixed platform host label is not an invented search field.");
  });

  await t.test("Unicode, apostrophes, NFC, whitespace and wildcard punctuation are literal", async () => {
    for (const q of ["café O'Brien", "Cafe\u0301", "100%_\\", "%", "_", "\\"]) assert((await directory.listRooms(s, { tab: "community", q })).items.some(room => room.id === literal.id));
    assert.deepEqual((await directory.listRooms(s, { tab: "community", q: "nonexistent%_\\" })).items, []);
    const normalized = await directory.listRooms(s, { tab: "community", subject: " café\u00a0 étude ", level: " GCSE\t revision " });
    assert.equal(normalized.items.length, 2);
    assert(normalized.items.some(room => room.id === literal.id));
    const options = await directory.getFilterOptions(s, { tab: "community" });
    assert.equal(options.subjects.filter(value => value.toLowerCase() === "café étude").length, 1);
    assert.equal(options.levels.filter(value => value.toLowerCase() === "gcse revision").length, 1);
  });

  await t.test("combined metadata, visibility, capacity and membership criteria all apply before pagination", async () => {
    const query = { tab: "tutors", subject: "mathematics", level: "gcse", visibility: "approval_required", availability: "available", membership: "not_joined", sort: "oldest" } as const;
    assert.deepEqual((await directory.listRooms(s, query)).items.map(room => room.id), [approvalTutor.id]);
    assert.deepEqual((await directory.listRooms(s, { ...query, membership: "joined" })).items, []);
    assert.deepEqual((await directory.listRooms(s, { tab: "tutors", availability: "full" })).items.map(room => room.id), [publicTutor.id]);
    assert.equal((await directory.getRoomDetails(s, { roomId: publicTutor.id })).joined, true);
    assert((await directory.listRooms(s, { tab: "tutors", availability: "locked" })).items.some(room => room.id === locked.id));
    for (const availability of ["available", "full"] as const) assert(!(await directory.listRooms(s, { tab: "tutors", availability })).items.some(room => room.id === locked.id));
    assert.deepEqual((await directory.listRooms(s, { tab: "tutors", visibility: "public", membership: "joined" })).items.map(room => room.id), [publicTutor.id]);
  });

  await t.test("exact private room searches and filter options reveal nothing to nonmembers", async () => {
    for (const tab of ["community", "tutors", "my-rooms"] as const) {
      assert.deepEqual((await directory.listRooms(stranger, { tab, q: privateRoom.name })).items, []);
      const options = JSON.stringify(await directory.getFilterOptions(stranger, { tab }));
      assert(!options.includes("Confidential"));
    }
    assert.deepEqual((await directory.listRooms(s, { tab: "my-rooms", q: privateRoom.name, visibility: "private" })).items.map(room => room.id), [privateRoom.id]);
    assert((await directory.getFilterOptions(s, { tab: "my-rooms" })).subjects.includes("Confidential subject vector"));
    assert(!(await directory.getFilterOptions(s, { tab: "community" })).subjects.includes("Confidential subject vector"));
  });

  await t.test("hidden lifecycle, ineligible owners and all restriction layers stay concealed from search and options", async () => {
    const hidden: string[] = [];
    for (const [label, changes] of [
      ["draft", { status: "draft" }], ["supervised", { audience: "supervised" }], ["suspended", {}], ["archived", {}], ["expired", {}],
    ] as const) {
      const room = await core.createPlatformRoom(a, config(`Hidden ${label} sentinel`, { ...changes, subject: `Hidden metadata ${label}`, educationLevel: `Hidden level ${label}` })); hidden.push(room.id);
      if (label === "suspended" || label === "archived") await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status: label });
      if (label === "expired") {
        await f.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [room.id]);
        await waitForChatCondition(async () => (await f.pool.query('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [room.id])).rows[0].expired, "Synthetic expiry is current.");
      }
    }
    const revoked = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const revokedRoom = await core.createTutorRoom(await chatActorFor(revoked), config("Hidden revoked owner sentinel", { subject: "Hidden revoked metadata" })); hidden.push(revokedRoom.id);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [revoked.userId]);
    for (const membershipStatus of ["removed", "restricted", "banned"] as const) {
      const room = await core.createTutorRoom(o, config(`Hidden ${membershipStatus} sentinel`, { subject: `Hidden restriction ${membershipStatus}` })); hidden.push(room.id);
      const membership = await core.joinRoom(s, { roomId: room.id });
      await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus });
    }
    for (const tab of directorySections) {
      assert.deepEqual((await directory.listRooms(s, { tab, q: "Hidden sentinel" })).items, []);
      const options = JSON.stringify(await directory.getFilterOptions(s, { tab })); assert(!options.includes("Hidden"));
    }
    for (const roomId of hidden) await assert.rejects(directory.getRoomDetails(s, { roomId }), concealed);
  });

  const matchingIds: string[] = [], fillerIds: string[] = [];
  await t.test("more than twelve matching rooms remain reachable after earlier nonmatching rooms", async () => {
    for (let index = 0; index < 26; index++) {
      await core.createPlatformRoom(a, config(`AAA nonmatch ${index}`, { subject: "Different subject" }));
      matchingIds.push((await core.createPlatformRoom(a, config("Pagination vector", { subject: "Mathematics", educationLevel: "GCSE", maxMembers: 30 }))).id);
    }
    const expected = [...matchingIds].sort(), query = { tab: "community", q: "Pagination vector", subject: "Mathematics", level: "GCSE", sort: "name_asc" } as const;
    const first = await directory.listRooms(s, query); assert.equal(first.items.length, 12); assert(first.nextCursor);
    const second = await directory.listRooms(s, { ...query, cursor: first.nextCursor }); assert.equal(second.items.length, 12); assert(second.nextCursor);
    const third = await directory.listRooms(s, { ...query, cursor: second.nextCursor }); assert.equal(third.items.length, 2); assert.equal(third.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items, ...third.items].map(room => room.id), expected);
    for (const patch of [{ q: "Mathematics" }, { subject: "Science" }, { level: "A-Level" }, { visibility: "public" }, { availability: "available" }, { membership: "not_joined" }, { sort: "oldest" }] as const) await assert.rejects(directory.listRooms(s, { ...query, ...patch, cursor: first.nextCursor }), failure("INVALID_INPUT"));
    const restored = await directory.listRooms(s, { ...query, q: " Pagination   vector ", cursor: first.nextCursor });
    assert.deepEqual(restored.items, second.items);
  });

  await t.test("identical names and timestamps use UUID ties for every supported ordering", async () => {
    assert.match(f.schema, /^chat_test_[a-f0-9]{32}$/);
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN");
      assert.equal((await client.query('SELECT current_schema() AS schema')).rows[0].schema, f.schema);
      // Synthetic seed only: immutable timestamps cannot otherwise be made to
      // tie deterministically. The named guard is restored before any read.
      await client.query(`ALTER TABLE "${f.schema}".chat_room DISABLE TRIGGER chat_room_guard`);
      await client.query('UPDATE chat_room SET "createdAt"=\'2026-01-01T10:00:00.123456Z\',"updatedAt"=\'2026-01-01T10:00:00.123456Z\' WHERE id=ANY($1::uuid[])', [matchingIds]);
      await client.query(`ALTER TABLE "${f.schema}".chat_room ENABLE TRIGGER chat_room_guard`);
      assert.equal((await client.query(`SELECT tgenabled FROM pg_trigger WHERE tgrelid='chat_room'::regclass AND tgname='chat_room_guard'`)).rows[0].tgenabled, "O");
      assert.equal((await client.query("SELECT current_setting('session_replication_role') AS mode")).rows[0].mode, "origin");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    for (const sort of directorySorts) {
      const actual: string[] = []; let cursor: string | undefined;
      do {
        const page = await directory.listRooms(s, { tab: "community", q: "Pagination vector", sort, ...(cursor ? { cursor } : {}) });
        actual.push(...page.items.map(room => room.id)); cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(actual, [...matchingIds].sort().sort((left, right) => sort === "newest" || sort === "name_desc" ? right.localeCompare(left) : left.localeCompare(right)));
      assert.equal(new Set(actual).size, 26);
    }
    await assert.rejects(f.pool.query('UPDATE chat_room SET "createdAt"=clock_timestamp() WHERE id=$1', [matchingIds[0]]), error => error !== null && typeof error === "object" && "code" in error && error.code === "23514");
  });

  await t.test("filter suggestions are bounded, deterministic, deduplicated and permit typed values beyond the bound", async () => {
    for (let index = 0; index < 55; index++) fillerIds.push((await core.createPlatformRoom(a, config(`Catalogue item ${index}`, { subject: `Catalogue subject ${String(index).padStart(2, "0")}`, educationLevel: `Catalogue level ${String(index).padStart(2, "0")}` }))).id);
    const options = await directory.getFilterOptions(s, { tab: "community" });
    assert.equal(options.subjects.length, 50); assert.equal(options.levels.length, 50);
    assert.equal(options.subjectsTruncated, true); assert.equal(options.levelsTruncated, true);
    assert.equal(new Set(options.subjects.map(value => value.toLowerCase())).size, 50);
    assert.deepEqual(await directory.getFilterOptions(s, { tab: "community" }), options);
    assert(!options.subjects.includes("Catalogue subject 54"));
    assert.equal((await directory.listRooms(s, { tab: "community", subject: "Catalogue subject 54" })).items.length, 1);
    await assert.rejects(directory.getFilterOptions(a, { tab: "community" }), failure("NOT_AUTHORIZED"));
    assert.deepEqual((await directory.getFilterOptions(stranger, { tab: "my-rooms" })).subjects, []);
  });

  await t.test("search and suggestions do not change memberships, read cursors, audit or notifications", async () => {
    const snapshot = async () => (await f.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m."roomId",m."identityId") FROM chat_room_member m) AS members,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM chat_room_audit_event a) AS audit,
      (SELECT count(*) FROM chat_room_message) AS messages,
      (SELECT count(*) FROM email_notification_intent) AS email,
      (SELECT count(*) FROM push_notification_job) AS push`)).rows[0];
    const before = await snapshot();
    for (const tab of directorySections) { await directory.getFilterOptions(s, { tab }); await directory.listRooms(s, { tab, q: "Mathematics" }); }
    await directory.listRooms(s, { tab: "tutors", availability: "full", membership: "joined" });
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("actual keyword, combined, capacity, tutor, suggestion and keyset query plans remain bounded", async () => {
    const peers = await Promise.all(Array.from({ length: 10 }, () => seedChatMember(f.pool)));
    await f.pool.query('INSERT INTO chat_room_member ("roomId","identityId") SELECT room,identity FROM unnest($1::uuid[]) room CROSS JOIN unnest($2::uuid[]) identity', [[...matchingIds, ...fillerIds], peers.map(member => member.identityId)]);
    await f.pool.query("ANALYZE chat_room; ANALYZE chat_room_member");
    const dataset = (await f.pool.query<{ rooms: number; memberships: number }>('SELECT (SELECT count(*)::int FROM chat_room) AS rooms,(SELECT count(*)::int FROM chat_room_member) AS memberships')).rows[0];
    assert(dataset.rooms <= 200 && dataset.memberships <= 2_000);
    t.diagnostic(`Representative synthetic dataset: ${dataset.rooms} rooms and ${dataset.memberships} memberships; no message bodies or external providers.`);
    const capture = createPerformanceQueryCapture(f.pool, { maxQueries: 128 }), observed = createRoomDirectoryRepository(capture.pool, { cursorSecret });
    await capture.run("keyword", () => observed.listRooms(s, { tab: "community", q: "Pagination vector" }));
    await capture.run("combined", () => observed.listRooms(s, { tab: "community", q: "Pagination", subject: "Mathematics", level: "GCSE", visibility: "public", membership: "not_joined", sort: "oldest" }));
    const capacityQuery = { tab: "community", q: "Pagination", availability: "available", sort: "oldest" } as const;
    const page = await capture.run("capacity", () => observed.listRooms(s, capacityQuery)); assert(page.nextCursor);
    await capture.run("tutor", () => observed.listRooms(s, { tab: "tutors", q: "Élodie", availability: "available" }));
    await capture.run("options", () => observed.getFilterOptions(s, { tab: "community" }));
    await capture.run("keyset", () => observed.listRooms(s, { ...capacityQuery, cursor: page.nextCursor! }));
    const plans: unknown[] = [];
    for (const captured of capture.privateQueries().filter(query => query.text.includes("WITH anchor AS") || query.text.includes("WITH eligible AS"))) {
      assert.equal(captured.writes, false);
      const explained = await f.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${captured.text}`, [...captured.values]);
      const safe = sanitizePerformancePlan(explained.rows[0]["QUERY PLAN"]);
      assert(safe.nodes.some(node => node.node === "Limit"));
      assert(safe.nodes.filter(node => node.node === "Limit").every(node => (node.actualRows ?? 0) <= (captured.label === "options" ? 51 : 13)));
      if (captured.label === "capacity" || captured.label === "keyset") {
        assert(captured.text.includes('capacity.count AS "capacityCount"'));
        assert(!captured.text.includes('m."roomId"=selected.id'), "A pre-filtered count is reused for the displayed result.");
        assert(safe.nodes.some(node => node.relation === "chat_room_member" && !!node.index), "Capacity uses the existing room-membership indexes in the representative dataset.");
      }
      plans.push({ label: captured.label, statementSha256: createHash("sha256").update(captured.text).digest("hex"), ...safe });
      t.diagnostic(`${captured.label}: ${safe.executionMs}ms; maximum selected/suggestion bound ${captured.label === "options" ? 51 : 13}; membership nodes ${safe.nodes.filter(node => node.relation === "chat_room_member").map(node => `${node.node}${node.index ? `:${node.index}` : ""}`).join(", ")}; indexes ${[...new Set(safe.nodes.flatMap(node => node.index ? [node.index] : []))].join(", ")}.`);
    }
    assert.equal(plans.length, 6); assert.equal(capture.truncated, false);
    await mkdir(resolve("dist/ts-chat-005"), { recursive: true }); await writeFile(resolve("dist/ts-chat-005/search-query-plans.json"), JSON.stringify(plans, null, 2) + "\n");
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
