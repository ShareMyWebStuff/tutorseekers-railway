import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { canDiscoverRoom, canViewRoomDetails } from "../../src/lib/chat-rooms/permissions.js";
import { loadMember, loadRoom } from "../../src/lib/chat-rooms/transactions.js";
import { ChatRoomError, roomAudiences, roomVisibilities, type ChatRoomAccount, type RoomPolicyContext, type RoomStatus } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

async function currentAccount(pool: Pick<PoolClient, "query">, identityId: string): Promise<ChatRoomAccount> {
  const result = await pool.query<ChatRoomAccount>(`SELECT i.id AS "identityId",i."userId",u.role,
      p."ageCategory",p."tutorVerificationStatus",p."messagingStatus",
      (u.id IS NULL OR (u.banned IS TRUE AND (u."banExpires" IS NULL OR u."banExpires">clock_timestamp()))) AS "activeBan"
    FROM messaging_identity i LEFT JOIN "user" u ON u.id=i."userId"
    LEFT JOIN messaging_profile p ON p."userId"=u.id WHERE i.id=$1`, [identityId]);
  assert(result.rows[0]);
  return result.rows[0];
}

// Only data mapping is shared with the repository. The expected result comes
// from the canonical policy, never the discovery SQL or its WHERE predicates.
async function policyContext(pool: Pool, roomId: string, actor: ChatRoomAccount): Promise<RoomPolicyContext> {
  const client = await pool.connect();
  try {
    const room = await loadRoom(client, roomId);
    assert(room);
    const owner = room.ownerIdentityId ? await currentAccount(client, room.ownerIdentityId) : null;
    const membership = actor.identityId ? await loadMember(client, roomId, actor.identityId) : null;
    const blockConflict = room.ownerIdentityId !== null && actor.identityId !== room.ownerIdentityId && (await client.query<{ blocked: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM user_block WHERE ("blockerIdentityId"=$1 AND "blockedIdentityId"=$2)
        OR ("blockerIdentityId"=$2 AND "blockedIdentityId"=$1)
    ) AS blocked`, [actor.identityId, room.ownerIdentityId])).rows[0].blocked;
    return { actor, room, owner, membership, blockConflict, now: Date.now() };
  } finally { client.release(); }
}

test("actual paginated SQL discovery agrees in both directions with canonical TypeScript authority", { timeout: 180_000 }, async t => {
  const fixture = await chatFixture(t);
  const repository = createChatRoomRepository(fixture.pool);
  const privateMessages = createMessagingRepository(fixture.pool);
  const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const adminActor = await chatActorFor(admin);
  const ownerActor = await chatActorFor(owner);
  const definitions = [
    { label: "administrator", person: admin },
    { label: "room owner", person: owner },
    { label: "verified tutor", person: await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" }) },
    { label: "unverified tutor", person: await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "unverified" }) },
    { label: "adult student", person: await seedChatMember(fixture.pool) },
    { label: "adult guardian", person: await seedChatMember(fixture.pool, { role: "parent_guardian" }) },
    { label: "under-18 student", person: await seedChatMember(fixture.pool, { ageCategory: "under_18" }) },
    { label: "unknown age", person: await seedChatMember(fixture.pool, { ageCategory: "unknown" }) },
    { label: "missing profile", person: await seedChatMember(fixture.pool, { noProfile: true }) },
    { label: "restricted account", person: await seedChatMember(fixture.pool, { messagingStatus: "restricted" }) },
    { label: "suspended account", person: await seedChatMember(fixture.pool, { banned: true }) },
  ];
  const student = definitions.find(item => item.label === "adult student")!.person;
  const guardian = definitions.find(item => item.label === "adult guardian")!.person;
  const studentActor = await chatActorFor(student);
  const rooms: string[] = [];
  let ordinal = 0;
  const create = async (ownership: "platform" | "tutor", options: Parameters<typeof repository.createTutorRoom>[1] = { name: "Parity room" }) => {
    const config = { ...options, name: `Parity room ${++ordinal}: ${options.name}` };
    const room = ownership === "platform" ? await repository.createPlatformRoom(adminActor, config) : await repository.createTutorRoom(ownerActor, config);
    rooms.push(room.id);
    return room;
  };

  // A bounded 2×5×3 matrix independently crosses ownership, audience and
  // visibility. Lifecycle/membership/revocation vectors extend it below.
  for (const ownership of ["platform", "tutor"] as const) for (const audience of roomAudiences) for (const visibility of roomVisibilities) {
    await create(ownership, { name: `${ownership}/${audience}/${visibility}`, audience, visibility, status: "active" });
  }
  for (const ownership of ["platform", "tutor"] as const) {
    await create(ownership, { name: `${ownership}/draft`, visibility: "public", status: "draft" });
    for (const status of ["locked", "archived", "suspended"] as const satisfies readonly RoomStatus[]) {
      const room = await create(ownership, { name: `${ownership}/${status}`, visibility: "public", status: "active" });
      await repository.changeRoomStatus(adminActor, { roomId: room.id, expectedVersion: room.version, status });
    }
    const expired = await create(ownership, { name: `${ownership}/expired`, visibility: "public", status: "active" });
    await fixture.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [expired.id]);
    await waitForChatCondition(async () => (await fixture.pool.query<{ expired: boolean }>('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [expired.id])).rows[0].expired, "The isolated expiry vector did not become current.");
  }
  for (const status of ["active", "left", "removed", "restricted", "banned"] as const) {
    const room = await create("tutor", { name: `membership/${status}`, visibility: "public", status: "active" });
    const member = await repository.joinRoom(studentActor, { roomId: room.id });
    const input = { roomId: room.id, expectedGeneration: member.membershipGeneration, expectedVersion: member.version };
    if (status === "left") await repository.leaveRoom(studentActor, input);
    else if (status !== "active") await repository.changeMembership(ownerActor, { ...input, userId: student.userId, membershipStatus: status });
  }
  for (const state of ["deleted", "verification revoked"] as const) {
    const unavailableOwner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const room = await repository.createTutorRoom(await chatActorFor(unavailableOwner), { name: `Owner ${state}`, visibility: "public", status: "active" });
    rooms.push(room.id);
    if (state === "deleted") await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [unavailableOwner.userId]);
    else await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["unverified", unavailableOwner.userId]);
  }

  const former = await seedChatMember(fixture.pool);
  const formerActor = await chatActorFor(former);
  const formerRoom = await create("tutor", { name: "former blocks owner", visibility: "public", status: "active" });
  const formerMembership = await repository.joinRoom(formerActor, { roomId: formerRoom.id });
  await repository.leaveRoom(formerActor, { roomId: formerRoom.id, expectedGeneration: formerMembership.membershipGeneration, expectedVersion: formerMembership.version });
  await privateMessages.blockUser(formerActor, owner.userId);

  const peer = await seedChatMember(fixture.pool);
  const peerRoom = await create("platform", { name: "ordinary peer block", visibility: "public", status: "active" });
  await repository.joinRoom(await chatActorFor(peer), { roomId: peerRoom.id });
  await privateMessages.blockUser(studentActor, peer.userId);
  for (const direction of ["member blocks owner", "owner blocks member"] as const) {
    const blockedOwner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const actor = await chatActorFor(blockedOwner);
    const room = await repository.createTutorRoom(actor, { name: direction, visibility: "public", status: "active" });
    rooms.push(room.id);
    if (direction === "member blocks owner") await privateMessages.blockUser(studentActor, blockedOwner.userId);
    else await privateMessages.blockUser(actor, guardian.userId);
  }

  for (const definition of definitions) await t.test(`${definition.label}: no false-positive or false-negative rooms on every page`, async () => {
    const account = await currentAccount(fixture.pool, definition.person.identityId);
    const actor = await chatActorFor(definition.person);
    const contexts = await Promise.all(rooms.map(roomId => policyContext(fixture.pool, roomId, account)));
    const expected = contexts.filter(context => canDiscoverRoom(context).allowed).map(context => context.room!.id).sort();
    if (account.activeBan) {
      assert.deepEqual(expected, []);
      const privateRoom = contexts.find(context => context.room!.visibility === "private")!.room!;
      const accountDenied = (error: unknown) => {
        assert(error instanceof ChatRoomError);
        assert.equal(error.code, "NOT_AUTHORIZED");
        assert(!error.message.includes(privateRoom.id));
        assert(!error.message.includes(privateRoom.name));
        return true;
      };
      await assert.rejects(repository.discoverRooms(actor, { limit: 3 }), accountDenied);
      await assert.rejects(repository.getRoom(actor, { roomId: privateRoom.id }), accountDenied);
      return;
    }
    const actual: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await repository.discoverRooms(actor, { limit: 3, ...(cursor ? { cursor } : {}) });
      pages++;
      assert(pages <= rooms.length + 1, "Discovery cursors must make bounded forward progress.");
      for (const room of page.items) {
        assert(expected.includes(room.id), "SQL discovery leaked a room the canonical policy conceals.");
        assert(!actual.includes(room.id), "A room appeared on multiple discovery pages.");
        actual.push(room.id);
      }
      if (page.nextCursor !== null) {
        assert(page.items.length > 0);
        assert.equal(page.nextCursor, page.items.at(-1)!.id);
        assert(expected.includes(page.nextCursor), "A cursor must not reveal a concealed room identifier.");
        if (cursor) assert(page.nextCursor > cursor);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(actual, expected);
    if (expected.length > 3) assert(pages > 1);

    const concealed = contexts.find(context => context.room!.visibility === "private" && !canViewRoomDetails(context).allowed);
    if (concealed) await assert.rejects(repository.getRoom(actor, { roomId: concealed.room!.id }), error => {
      assert(error instanceof ChatRoomError);
      assert.equal(error.code, "UNAVAILABLE");
      assert(!error.message.includes(concealed.room!.id));
      assert(!error.message.includes(concealed.room!.name));
      return true;
    });
  });
});
