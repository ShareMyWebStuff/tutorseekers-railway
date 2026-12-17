import assert from "node:assert/strict";
import test from "node:test";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import {
  chatActorFor,
  chatFixture,
  ownChatMembership,
  rejectedChatTransaction,
  seedChatMember,
} from "../chat-test-helpers.js";

test("a former student blocking the tutor preserves unrelated participation and owner management", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const repository = createChatRoomRepository(fixture.pool);
  const privateMessages = createMessagingRepository(fixture.pool);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const formerStudent = await seedChatMember(fixture.pool);
  const unrelatedStudent = await seedChatMember(fixture.pool);
  const discoveryStudent = await seedChatMember(fixture.pool);
  const ownerActor = await chatActorFor(owner);
  const formerActor = await chatActorFor(formerStudent);
  const unrelatedActor = await chatActorFor(unrelatedStudent);
  const discoveryActor = await chatActorFor(discoveryStudent);
  const room = await repository.createTutorRoom(ownerActor, {
    name: "Unrelated participation survives a former member block",
    visibility: "public",
    status: "active",
  });
  const formerMembership = await repository.joinRoom(formerActor, { roomId: room.id });
  const unrelatedMembership = await repository.joinRoom(unrelatedActor, { roomId: room.id });
  const ownerMembership = ownChatMembership(await repository.getMembership(ownerActor, { roomId: room.id }));
  const initial = await repository.persistMessage(ownerActor, {
    roomId: room.id,
    expectedGeneration: ownerMembership.membershipGeneration,
    body: "A current member can still read this room contribution.",
  });
  assert.deepEqual(
    (await repository.listMessages(unrelatedActor, {
      roomId: room.id,
      expectedGeneration: unrelatedMembership.membershipGeneration,
      limit: 10,
    })).items.map(message => message.id),
    [initial.message.id],
  );

  await repository.leaveRoom(formerActor, {
    roomId: room.id,
    expectedGeneration: formerMembership.membershipGeneration,
    expectedVersion: formerMembership.version,
  });
  await privateMessages.blockUser(formerActor, owner.userId);

  // Exercise each independently so the red run records every affected surface.
  const [history, sending, discovery, management] = await Promise.allSettled([
    repository.listMessages(unrelatedActor, {
      roomId: room.id,
      expectedGeneration: unrelatedMembership.membershipGeneration,
      limit: 10,
    }),
    repository.persistMessage(unrelatedActor, {
      roomId: room.id,
      expectedGeneration: unrelatedMembership.membershipGeneration,
      body: "An unrelated eligible member retains posting authority.",
    }),
    repository.discoverRooms(discoveryActor, { limit: 100 }),
    repository.updateRoom(ownerActor, {
      roomId: room.id,
      expectedVersion: room.version,
      description: "Legitimate owner management survives individual blocks.",
    }),
  ]);

  assert.deepEqual({
    historyAvailable: history.status === "fulfilled" && history.value.items.some(message => message.id === initial.message.id),
    sendingAvailable: sending.status === "fulfilled",
    discoverable: discovery.status === "fulfilled" && discovery.value.items.some(item => item.id === room.id),
    ownerManagementAvailable: management.status === "fulfilled",
  }, {
    historyAvailable: true,
    sendingAvailable: true,
    discoverable: true,
    ownerManagementAvailable: true,
  });
});

test("a room moderator cannot restore a platform administrator ban", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const repository = createChatRoomRepository(fixture.pool);
  const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const moderator = await seedChatMember(fixture.pool);
  const student = await seedChatMember(fixture.pool);
  const adminActor = await chatActorFor(admin);
  const ownerActor = await chatActorFor(owner);
  const moderatorActor = await chatActorFor(moderator);
  const studentActor = await chatActorFor(student);
  const room = await repository.createTutorRoom(ownerActor, {
    name: "Platform restrictions retain their authority",
    visibility: "public",
    status: "active",
  });
  await repository.addMember(ownerActor, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
  const membership = await repository.joinRoom(studentActor, { roomId: room.id });
  const banned = await repository.changeMembership(adminActor, {
    roomId: room.id,
    userId: student.userId,
    expectedGeneration: membership.membershipGeneration,
    expectedVersion: membership.version,
    membershipStatus: "banned",
  });

  await assert.rejects(repository.changeMembership(moderatorActor, {
    roomId: room.id,
    userId: student.userId,
    expectedGeneration: banned.membershipGeneration,
    expectedVersion: banned.version,
    membershipStatus: "active",
  }), error => error instanceof ChatRoomError);
  const retained = await repository.getMembership(adminActor, { roomId: room.id, userId: student.userId });
  assert(retained);
  assert.equal(retained.membershipStatus, "banned");
  assert.equal(retained.membershipGeneration, banned.membershipGeneration);
  assert.equal(retained.version, banned.version);
});

test("a room moderator cannot represent another member's removal as voluntary LEFT", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const repository = createChatRoomRepository(fixture.pool);
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const moderator = await seedChatMember(fixture.pool);
  const student = await seedChatMember(fixture.pool);
  const ownerActor = await chatActorFor(owner);
  const moderatorActor = await chatActorFor(moderator);
  const studentActor = await chatActorFor(student);
  const room = await repository.createTutorRoom(ownerActor, {
    name: "Only the member can choose voluntary departure",
    visibility: "public",
    status: "active",
  });
  await repository.addMember(ownerActor, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
  const membership = await repository.joinRoom(studentActor, { roomId: room.id });

  await assert.rejects(repository.changeMembership(moderatorActor, {
    roomId: room.id,
    userId: student.userId,
    expectedGeneration: membership.membershipGeneration,
    expectedVersion: membership.version,
    membershipStatus: "left",
  } as unknown as Parameters<typeof repository.changeMembership>[1]), error => error instanceof ChatRoomError);
  const retained = await repository.getMembership(ownerActor, { roomId: room.id, userId: student.userId });
  assert(retained);
  assert.equal(retained.membershipStatus, "active");
  assert.equal(retained.membershipGeneration, membership.membershipGeneration);
  assert.equal(retained.version, membership.version);
});

test("direct SQL rejects an ordinary active membership in a draft platform room with 23514", { timeout: 45_000 }, async t => {
  const fixture = await chatFixture(t);
  const repository = createChatRoomRepository(fixture.pool);
  const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const student = await seedChatMember(fixture.pool);
  const room = await repository.createPlatformRoom(await chatActorFor(admin), {
    name: "Draft platform rooms reject ordinary membership",
    status: "draft",
  });

  await rejectedChatTransaction(fixture.pool, client => client.query(
    'INSERT INTO chat_room_member ("roomId","identityId","membershipRole","membershipStatus") VALUES ($1,$2,$3,$4)',
    [room.id, student.identityId, "member", "active"],
  ), error => error !== null && typeof error === "object" && "code" in error && error.code === "23514");
  assert.equal((await fixture.pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1',
    [room.id],
  )).rows[0].count, 0);
});
