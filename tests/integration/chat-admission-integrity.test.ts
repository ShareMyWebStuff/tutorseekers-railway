import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import type { RoomStatus } from "../../src/lib/chat-rooms/types.js";
import { chatFixture, rejectedChatTransaction, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const checkViolation = (error: unknown) => error !== null && typeof error === "object" && "code" in error && error.code === "23514";

async function platformRoom(pool: Pool, creator: string, name: string, status: RoomStatus = "active") {
  const initial = status === "draft" ? "draft" : "active";
  const room = (await pool.query<{ id: string }>(
    'INSERT INTO chat_room ("ownershipType","createdByIdentityId",name,status,visibility) VALUES (\'platform\',$1,$2,$3,\'public\') RETURNING id',
    [creator, name, initial],
  )).rows[0].id;
  if (status !== initial) await pool.query('UPDATE chat_room SET status=$2 WHERE id=$1', [room, status]);
  return room;
}

async function tutorDraft(pool: Pool, owner: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const room = (await client.query<{ id: string }>(
      'INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,status) VALUES (\'tutor\',$1,$1,$2,\'draft\') RETURNING id',
      [owner, "Only the compulsory tutor owner may enter this draft"],
    )).rows[0].id;
    await insertMembership(client, room, owner);
    await client.query("COMMIT");
    return room;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

function insertMembership(client: Pick<PoolClient, "query">, roomId: string, identityId: string, role: "member" | "moderator" = "member") {
  return client.query('INSERT INTO chat_room_member ("roomId","identityId","membershipRole") VALUES ($1,$2,$3)', [roomId, identityId, role]);
}

async function memberSnapshot(pool: Pool, roomId: string, identityId: string) {
  return (await pool.query<{ value: Record<string, unknown> }>(
    'SELECT to_jsonb(member) AS value FROM chat_room_member member WHERE "roomId"=$1 AND "identityId"=$2',
    [roomId, identityId],
  )).rows[0]?.value;
}

test("PostgreSQL admission guards enforce the complete draft and lifecycle integrity grid", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const unrelatedTutor = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(fixture.pool);
  const guardian = await seedChatMember(fixture.pool, { role: "parent_guardian" });
  const platformDraft = await platformRoom(fixture.pool, admin.identityId, "Platform draft has no owner exception", "draft");
  const ownedDraft = await tutorDraft(fixture.pool, owner.identityId);

  await t.test("1. draft platform room rejects an ordinary member with 23514", async () => {
    await rejectedChatTransaction(fixture.pool, client => insertMembership(client, platformDraft, student.identityId), checkViolation);
    assert.equal(await memberSnapshot(fixture.pool, platformDraft, student.identityId), undefined);
  });

  await t.test("2. draft platform room rejects a moderator with 23514", async () => {
    await rejectedChatTransaction(fixture.pool, client => insertMembership(client, platformDraft, student.identityId, "moderator"), checkViolation);
    assert.equal(await memberSnapshot(fixture.pool, platformDraft, student.identityId), undefined);
  });

  await t.test("3. draft tutor room commits its compulsory active owner membership", async () => {
    const member = await memberSnapshot(fixture.pool, ownedDraft, owner.identityId);
    assert(member);
    assert.equal(member.membershipStatus, "active");
    assert.equal(member.membershipRole, "member");
    assert.equal(member.historyStartSequence, 1);
    assert.equal(member.lastReadSequence, 0);
    assert.equal((await fixture.pool.query('SELECT "ownerIdentityId" FROM chat_room WHERE id=$1', [ownedDraft])).rows[0].ownerIdentityId, owner.identityId);
  });

  for (const [number, label, person] of [
    [4, "unrelated verified tutor", unrelatedTutor],
    [5, "student", student],
    [6, "guardian", guardian],
  ] as const) await t.test(`${number}. draft tutor room rejects an unrelated ${label} with 23514`, async () => {
    await rejectedChatTransaction(fixture.pool, client => insertMembership(client, ownedDraft, person.identityId), checkViolation);
    assert.equal(await memberSnapshot(fixture.pool, ownedDraft, person.identityId), undefined);
  });

  await t.test("7. expired draft rejects initial owner membership and cannot commit an orphan room", async () => {
    const client = await fixture.pool.connect();
    let roomId: string | undefined;
    try {
      await client.query("BEGIN");
      roomId = (await client.query<{ id: string }>(
        'INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,status,"expiresAt") VALUES (\'tutor\',$1,$1,$2,\'draft\',clock_timestamp()+interval \'100 milliseconds\') RETURNING id',
        [owner.identityId, "Owner admission expires before the actual insert"],
      )).rows[0].id;
      await waitForChatCondition(async () => (await client.query<{ expired: boolean }>(
        'SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [roomId],
      )).rows[0].expired, "The actual database expiry did not become current.");
      await client.query("SAVEPOINT expired_owner_admission");
      await assert.rejects(insertMembership(client, roomId, owner.identityId), checkViolation);
      await client.query("ROLLBACK TO SAVEPOINT expired_owner_admission");
      await assert.rejects(client.query("COMMIT"), checkViolation);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE id=$1', [roomId])).rowCount, 0);
  });

  for (const [number, status] of [[8, "locked"], [9, "archived"], [10, "suspended"]] as const) await t.test(`${number}. ${status} room rejects a new membership with 23514`, async () => {
    const room = await platformRoom(fixture.pool, admin.identityId, `${status} rooms deny new admission`, status);
    await rejectedChatTransaction(fixture.pool, client => insertMembership(client, room, student.identityId), checkViolation);
    assert.equal(await memberSnapshot(fixture.pool, room, student.identityId), undefined);
  });

  await t.test("11. active room permits a valid new ordinary membership", async () => {
    const room = await platformRoom(fixture.pool, admin.identityId, "Active admission remains supported");
    await insertMembership(fixture.pool, room, student.identityId);
    const member = await memberSnapshot(fixture.pool, room, student.identityId);
    assert(member);
    assert.equal(member.membershipStatus, "active");
    assert.equal(member.membershipRole, "member");
    assert.equal(member.membershipGeneration, 0);
    assert.equal(member.version, 0);
    assert.equal(member.restrictionRevision, 0);
  });

  await t.test("12. a former LEFT membership cannot reactivate after its room becomes draft", async () => {
    const room = await platformRoom(fixture.pool, admin.identityId, "Draft does not restore old voluntary membership");
    await insertMembership(fixture.pool, room, student.identityId);
    await fixture.pool.query('UPDATE chat_room_member SET "membershipStatus"=\'left\' WHERE "roomId"=$1 AND "identityId"=$2', [room, student.identityId]);
    const before = await memberSnapshot(fixture.pool, room, student.identityId);
    await fixture.pool.query('UPDATE chat_room SET status=\'suspended\' WHERE id=$1', [room]);
    await fixture.pool.query('UPDATE chat_room SET status=\'draft\' WHERE id=$1', [room]);
    await rejectedChatTransaction(fixture.pool, client => client.query(
      'UPDATE chat_room_member SET "membershipStatus"=\'active\' WHERE "roomId"=$1 AND "identityId"=$2', [room, student.identityId],
    ), checkViolation);
    assert.deepEqual(await memberSnapshot(fixture.pool, room, student.identityId), before);
  });

  await t.test("13. failed admission leaves a valid existing active membership completely unchanged", async () => {
    const room = await platformRoom(fixture.pool, admin.identityId, "Existing membership survives denied admissions");
    await insertMembership(fixture.pool, room, student.identityId);
    const before = await memberSnapshot(fixture.pool, room, student.identityId);
    await fixture.pool.query('UPDATE chat_room SET status=\'locked\' WHERE id=$1', [room]);
    await rejectedChatTransaction(fixture.pool, client => insertMembership(client, room, guardian.identityId), checkViolation);
    assert.deepEqual(await memberSnapshot(fixture.pool, room, student.identityId), before);
    assert.equal(before?.membershipStatus, "active");
  });

  await t.test("14. the compulsory tutor owner constraint rejects an orphan room at COMMIT with 23514", async () => {
    const client = await fixture.pool.connect();
    let roomId: string | undefined;
    try {
      await client.query("BEGIN");
      roomId = (await client.query<{ id: string }>(
        'INSERT INTO chat_room ("ownershipType","ownerIdentityId","createdByIdentityId",name,status) VALUES (\'tutor\',$1,$1,$2,\'draft\') RETURNING id',
        [owner.identityId, "A draft owner row must exist by transaction commit"],
      )).rows[0].id;
      assert.equal((await client.query('SELECT id FROM chat_room WHERE id=$1', [roomId])).rowCount, 1);
      await assert.rejects(client.query("COMMIT"), checkViolation);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    assert.equal((await fixture.pool.query('SELECT id FROM chat_room WHERE id=$1', [roomId])).rowCount, 0);
  });
});
