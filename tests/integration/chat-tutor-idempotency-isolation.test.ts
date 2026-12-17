import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository.js";
import { createTutorRoomRepository } from "../../src/lib/chat-rooms/tutor-repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, seedChatMember } from "../chat-test-helpers.js";

test("administrator and tutor requests stay distinct for the same protected identity after an explicit fixture role change", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const member = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const actor = await chatActorFor(member);
  const administration = createChatRoomAdminRepository(fixture.pool);
  const teaching = createTutorRoomRepository(fixture.pool);
  const request = { requestId: randomUUID(), name: "Same actor separate operation", postingMode: "all_members" as const };
  const platform = await administration.createPlatformRoom(actor, request);

  // This is an explicit isolated fictional fixture transition. Application
  // creation/management never changes account roles, profiles or verification.
  await fixture.pool.query('UPDATE "user" SET role=\'tutor\' WHERE id=$1', [member.userId]);
  await fixture.pool.query('INSERT INTO messaging_profile ("userId","ageCategory","tutorVerificationStatus","messagingStatus") VALUES ($1,\'adult\',\'verified\',\'enabled\')', [member.userId]);
  const owned = await teaching.createOwnedTutorRoom(actor, request);
  assert.notEqual(owned.room.id, platform.room.id);
  assert.equal(owned.idempotent, false);
  assert.deepEqual((await fixture.pool.query('SELECT "ownershipType","ownerIdentityId","createdByIdentityId" FROM chat_room WHERE id=$1', [owned.room.id])).rows[0], { ownershipType: "tutor", ownerIdentityId: member.identityId, createdByIdentityId: member.identityId });
  assert.equal((await teaching.createOwnedTutorRoom(actor, request)).idempotent, true);
  await assert.rejects(administration.createPlatformRoom(actor, request), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED");

  await fixture.pool.query('UPDATE "user" SET role=\'admin\' WHERE id=$1', [member.userId]);
  await assert.rejects(teaching.createOwnedTutorRoom(actor, request), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED");
  const platformReplay = await administration.createPlatformRoom(actor, request);
  assert.equal(platformReplay.idempotent, true);
  assert.equal(platformReplay.room.id, platform.room.id);
  for (const table of ["chat_room_admin_create_request", "chat_room_tutor_create_request"]) {
    assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE "actorIdentityId"=$1 AND "requestId"=$2`, [member.identityId, request.requestId])).rows[0].count, 1);
  }
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [owned.room.id])).rows[0].count, 1);
  assert.equal((await fixture.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'room_created\'', [platform.room.id])).rows[0].count, 1);
});
