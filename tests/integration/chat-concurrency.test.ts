import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

type Outcome<Value> = { value: Value } | { error: unknown };
const outcome = <Value>(operation: Promise<Value>): Promise<Outcome<Value>> => operation.then(value => ({ value }), (error: unknown) => ({ error }));
const pid = async (client: PoolClient) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
const blocked = async (pool: Pool, blocker: number) => (await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))', [blocker])).rows[0].count;
const assertDenied = (result: Outcome<unknown>) => { assert("error" in result); assert(result.error instanceof ChatRoomError); };

// Test-only phase control inserts one real advisory-lock query immediately
// before the chosen INSERT. All domain code, authentication checks, SQL and
// independent PostgreSQL connections remain real; no old table trigger changes.
function gatedQueries(pool: Pool, statement: RegExp, key: string): Pool {
  return new Proxy(pool, { get(target, property) {
    if (property === "connect") return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, name) {
        if (name === "query") return (text: unknown, ...arguments_: unknown[]) => {
          if (typeof text === "string" && statement.test(text)) return (async () => {
            await owned.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
            return Reflect.apply(owned.query, owned, [text, ...arguments_]);
          })();
          return Reflect.apply(owned.query, owned, [text, ...arguments_]);
        };
        const value: unknown = Reflect.get(owned, name, owned);
        return typeof value === "function" ? value.bind(owned) : value;
      } });
    };
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("real independent PostgreSQL sessions protect room capacity, duplicate membership and ordering", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), first = await seedChatMember(f.pool), second = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), a = await chatActorFor(first), b = await chatActorFor(second);
  const room = async (name: string, maxMembers = 30) => repository.createTutorRoom(o, { name, visibility: "public", status: "active", maxMembers });
  await t.test("two concurrent creations retain independent ownership and complete owner memberships", async () => {
    const rooms = await Promise.all([room("Concurrent room creation"), room("Concurrent room creation")]);
    assert.notEqual(rooms[0].id, rooms[1].id);
    for (const item of rooms) {
      assert.equal(item.ownerIdentityId, owner.identityId);
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2 AND "membershipStatus"=\'active\'', [item.id, owner.identityId])).rows[0].count, 1);
    }
  });
  await t.test("two final-slot joins cannot exceed capacity", async () => {
    const r = await room("Final capacity slot", 2), gate = await f.pool.connect();
    let joins: Promise<Outcome<unknown>>[] = [];
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN"); await gate.query('SELECT id FROM chat_room WHERE id=$1 FOR UPDATE', [r.id]);
      joins = [outcome(repository.joinRoom(a, { roomId: r.id })), outcome(repository.joinRoom(b, { roomId: r.id }))];
      await waitForChatCondition(async () => await blocked(f.pool, gatePid) >= 1, "The real joins did not wait behind the held room row.");
      await gate.query("COMMIT");
      const results = await Promise.all(joins); assert.equal(results.filter(result => "value" in result).length, 1);
      for (const result of results) if ("error" in result) assert(result.error instanceof ChatRoomError && result.error.code === "CAPACITY_EXCEEDED");
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [r.id])).rows[0].count, 2);
    } finally { await gate.query("ROLLBACK"); await Promise.all(joins); gate.release(); }
  });
  await t.test("two concurrent joins by one identity create only one membership", async () => {
    const r = await room("Duplicate membership race"), gate = await f.pool.connect(); let operations: Promise<Outcome<unknown>>[] = [];
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN"); await gate.query('SELECT id FROM chat_room WHERE id=$1 FOR UPDATE', [r.id]);
      operations = [outcome(repository.joinRoom(a, { roomId: r.id })), outcome(repository.joinRoom(a, { roomId: r.id }))];
      await waitForChatCondition(async () => await blocked(f.pool, gatePid) >= 1, "The duplicate joins did not reach the room gate.");
      await gate.query("COMMIT"); const results = await Promise.all(operations);
      assert(results.some(result => "value" in result));
      for (const result of results) if ("error" in result) assert(result.error instanceof ChatRoomError && result.error.code === "UNAVAILABLE");
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [r.id, first.identityId])).rows[0].count, 1);
    } finally { await gate.query("ROLLBACK"); await Promise.all(operations); gate.release(); }
  });
  await t.test("independent concurrent sends allocate unique ordered room sequences", async () => {
    const r = await room("Concurrent sequence allocation"), membership = ownChatMembership(await repository.getMembership(o, { roomId: r.id }));
    const results = await Promise.all(Array.from({ length: 16 }, (_, index) => repository.persistMessage(o, { roomId: r.id, expectedGeneration: membership.membershipGeneration, body: `Synthetic concurrent item ${index}.`, clientMessageId: randomUUID() })));
    assert.equal(new Set(results.map(result => result.message.id)).size, 16);
    assert.deepEqual(results.map(result => BigInt(result.message.messageSequence)).sort((left, right) => left < right ? -1 : left > right ? 1 : 0), Array.from({ length: 16 }, (_, index) => BigInt(index + 1)));
    const history = await repository.listMessages(o, { roomId: r.id, expectedGeneration: membership.membershipGeneration, limit: 100 });
    assert.deepEqual(history.items.map(message => message.messageSequence), Array.from({ length: 16 }, (_, index) => String(index + 1)));
    assert.equal((await repository.getRoomForManagement(o, { roomId: r.id })).nextMessageSequence, "17");
  });
  await t.test("concurrent identical client keys return one persistent message", async () => {
    const r = await room("Concurrent idempotency"), membership = ownChatMembership(await repository.getMembership(o, { roomId: r.id }));
    const input = { roomId: r.id, expectedGeneration: membership.membershipGeneration, body: "One logical concurrent request.", clientMessageId: randomUUID() };
    const result = await Promise.all([repository.persistMessage(o, input), repository.persistMessage(o, input)]);
    assert.equal(result[0].message.id, result[1].message.id); assert.equal(result.filter(item => item.idempotent).length, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [r.id])).rows[0].count, 1);
    assert.equal((await repository.getRoomForManagement(o, { roomId: r.id })).nextMessageSequence, "2");
  });
  await t.test("concurrent read updates never regress the private membership cursor", async () => {
    const r = await room("Concurrent private reads"), own = ownChatMembership(await repository.getMembership(o, { roomId: r.id })), membership = await repository.joinRoom(a, { roomId: r.id });
    for (let index = 0; index < 10; index++) await repository.persistMessage(o, { roomId: r.id, expectedGeneration: own.membershipGeneration, body: `Read fixture ${index}.` });
    await Promise.all([repository.advanceRead(a, { roomId: r.id, expectedGeneration: membership.membershipGeneration, sequence: "10" }), repository.advanceRead(a, { roomId: r.id, expectedGeneration: membership.membershipGeneration, sequence: "5" })]);
    assert.equal(ownChatMembership(await repository.getMembership(a, { roomId: r.id })).lastReadSequence, "10");
  });
});

test("chat uses the unchanged canonical private-block lock protocol", { timeout: 60_000 }, async t => {
  const f = await chatFixture(t), ordinary = createChatRoomRepository(f.pool);
  const setup = async () => {
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), member = await seedChatMember(f.pool), peer = await seedChatMember(f.pool);
    const o = await chatActorFor(owner), m = await chatActorFor(member), p = await chatActorFor(peer);
    const room = await ordinary.createTutorRoom(o, { name: "Canonical block boundary", visibility: "public", status: "active" });
    const membership = await ordinary.joinRoom(m, { roomId: room.id }); await ordinary.joinRoom(p, { roomId: room.id });
    return { owner, member, peer, o, m, p, room, membership };
  };
  await t.test("a canonical block retaining its identity locks wins before a later chat send", async () => {
    const r = await setup(), key = String(randomInt(1, 2_147_483_647)), gate = await f.pool.connect();
    const blocking = createMessagingRepository(gatedQueries(f.pool, /^\s*INSERT INTO user_block\b/, key));
    let block: Promise<Outcome<unknown>> | undefined, send: Promise<Outcome<unknown>> | undefined;
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN"); await gate.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
      block = outcome(blocking.blockUser(r.o, r.member.userId)); let blockerPid: number | undefined;
      await waitForChatCondition(async () => { blockerPid = (await f.pool.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1', [gatePid])).rows[0]?.pid; return blockerPid !== undefined; }, "The canonical block did not retain its real identity locks before insertion.");
      send = outcome(ordinary.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "The committed canonical block wins." }));
      await waitForChatCondition(async () => await blocked(f.pool, blockerPid!) >= 1, "The chat send did not wait behind the canonical block's identity lock.");
      await gate.query("COMMIT"); assert("value" in await block); assertDenied(await send);
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [r.room.id])).rows[0].count, 0);
    } finally { await gate.query("ROLLBACK"); await block; await send; gate.release(); }
  });
  await t.test("a previously authorised chat send commits before the canonical block can acquire identity locks", async () => {
    const r = await setup(), key = String(randomInt(1, 2_147_483_647)), gate = await f.pool.connect();
    const controlled = createChatRoomRepository(gatedQueries(f.pool, /^\s*INSERT INTO chat_room_message\b/, key)), blocking = createMessagingRepository(f.pool);
    let send: Promise<Outcome<unknown>> | undefined, block: Promise<Outcome<unknown>> | undefined;
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN"); await gate.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
      send = outcome(controlled.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "The earlier authorised send retains its locks." })); let sendingPid: number | undefined;
      await waitForChatCondition(async () => { sendingPid = (await f.pool.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1', [gatePid])).rows[0]?.pid; return sendingPid !== undefined; }, "The authorised chat send did not reach the real advisory gate.");
      block = outcome(blocking.blockUser(r.o, r.member.userId));
      await waitForChatCondition(async () => await blocked(f.pool, sendingPid!) >= 1, "The canonical block did not wait behind the earlier chat operation.");
      await gate.query("COMMIT"); assert("value" in await send); assert("value" in await block);
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [r.room.id])).rows[0].count, 1);
      await assert.rejects(ordinary.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "A later send must observe the block." }), error => error instanceof ChatRoomError && error.code === "UNAVAILABLE");
    } finally { await gate.query("ROLLBACK"); await send; await block; gate.release(); }
  });
});

test("authoritative membership/owner/lifecycle changes win against waiting room writes", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), repository = createChatRoomRepository(f.pool);
  const setup = async () => {
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), member = await seedChatMember(f.pool);
    const o = await chatActorFor(owner), m = await chatActorFor(member);
    const room = await repository.createTutorRoom(o, { name: "Authoritative chat race", status: "active", visibility: "public" });
    const membership = await repository.joinRoom(m, { roomId: room.id });
    return { owner, member, o, m, room, membership };
  };
  for (const restriction of ["removed", "room_locked", "owner_unverified", "owner_banned", "generation_changed"] as const) await t.test(`${restriction} is rechecked after an actual lock wait`, async () => {
    const r = await setup(), gate = await f.pool.connect(); let sending: Promise<Outcome<unknown>> | undefined;
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN");
      if (restriction === "removed") await gate.query('INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId",source) VALUES ($1,$2,\'room_owner\',\'removed\',$3,\'canonical\')', [r.room.id, r.member.identityId, r.owner.identityId]);
      else if (restriction === "room_locked") await gate.query('UPDATE chat_room SET status=\'locked\' WHERE id=$1', [r.room.id]);
      else if (restriction === "owner_unverified") await gate.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [r.owner.userId]);
      else if (restriction === "owner_banned") await gate.query('UPDATE "user" SET banned=true WHERE id=$1', [r.owner.userId]);
      else await gate.query('UPDATE chat_room_member SET "membershipRole"=\'moderator\' WHERE "roomId"=$1 AND "identityId"=$2', [r.room.id, r.member.identityId]);
      sending = outcome(repository.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "A waiting stale request must be denied." }));
      await waitForChatCondition(async () => await blocked(f.pool, gatePid) >= 1, "The actual send did not wait behind the authoritative transition.");
      await gate.query("COMMIT"); assertDenied(await sending);
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [r.room.id])).rows[0].count, 0);
      assert.equal((await f.pool.query('SELECT "nextMessageSequence"::text AS next FROM chat_room WHERE id=$1', [r.room.id])).rows[0].next, "1");
    } finally { await gate.query("ROLLBACK"); await sending; gate.release(); }
  });
  await t.test("a fully authorised send retains its locks through persistence before member removal", async () => {
    const r = await setup(), gate = await f.pool.connect(), removal = await f.pool.connect();
    let sending: Promise<Outcome<unknown>> | undefined, removing: Promise<Outcome<unknown>> | undefined;
    const key = String(randomInt(1, 2_147_483_647));
    await f.pool.query(`CREATE TABLE chat_test_insert_gate ("roomId" uuid PRIMARY KEY,"lockKey" bigint NOT NULL);
      CREATE FUNCTION chat_test_wait_insert() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE item bigint; BEGIN SELECT "lockKey" INTO item FROM chat_test_insert_gate WHERE "roomId"=NEW."roomId"; IF item IS NOT NULL THEN PERFORM pg_advisory_xact_lock(item); END IF; RETURN NEW; END $$;
      CREATE TRIGGER zz_chat_test_wait_insert BEFORE INSERT ON chat_room_message FOR EACH ROW EXECUTE FUNCTION chat_test_wait_insert()`);
    try {
      const gatePid = await pid(gate); await gate.query("BEGIN"); await gate.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
      await f.pool.query('INSERT INTO chat_test_insert_gate VALUES ($1,$2)', [r.room.id, key]);
      sending = outcome(repository.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "The earlier authorised send commits exactly once." }));
      let sendingPid: number | undefined;
      await waitForChatCondition(async () => { sendingPid = (await f.pool.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1', [gatePid])).rows[0]?.pid; return sendingPid !== undefined; }, "The authorised send did not reach the fixture insert gate.");
      await removal.query("BEGIN"); removing = outcome(removal.query('INSERT INTO chat_room_restriction ("roomId","identityId",authority,"restrictionStatus","imposedByIdentityId",source) VALUES ($1,$2,\'room_owner\',\'removed\',$3,\'canonical\')', [r.room.id, r.member.identityId, r.owner.identityId]));
      await waitForChatCondition(async () => await blocked(f.pool, sendingPid!) >= 1, "Membership removal did not wait behind the in-flight send.");
      await gate.query("COMMIT"); assert("value" in await sending); assert("value" in await removing); await removal.query("COMMIT");
      assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [r.room.id])).rows[0].count, 1);
      await assert.rejects(repository.persistMessage(r.m, { roomId: r.room.id, expectedGeneration: r.membership.membershipGeneration, body: "Subsequent removed member send is denied." }), error => error instanceof ChatRoomError);
    } finally { await gate.query("ROLLBACK"); await sending; await removing; await removal.query("ROLLBACK"); gate.release(); removal.release(); }
  });
});
