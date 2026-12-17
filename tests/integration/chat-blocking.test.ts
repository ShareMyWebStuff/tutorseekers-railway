import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError, type ChatRoomMessage } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

const denied = (error: unknown) => error instanceof ChatRoomError;

async function roomFixture(fixture: Awaited<ReturnType<typeof chatFixture>>) {
  const repository = createChatRoomRepository(fixture.pool);
  const people = [await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" })];
  for (let index = 0; index < 3; index++) people.push(await seedChatMember(fixture.pool));
  const actors = await Promise.all(people.map(chatActorFor));
  const room = await repository.createTutorRoom(actors[0], { name: "Individual block policy", visibility: "public", status: "active" });
  const memberships = [ownChatMembership(await repository.getMembership(actors[0], { roomId: room.id }))];
  for (const actor of actors.slice(1)) memberships.push(await repository.joinRoom(actor, { roomId: room.id }));
  const post = (index: number, body: string, clientMessageId?: string) => repository.persistMessage(actors[index], {
    roomId: room.id, expectedGeneration: memberships[index].membershipGeneration, body, ...(clientMessageId ? { clientMessageId } : {}),
  });
  const history = (index: number, options: { limit?: number; beforeSequence?: string; afterSequence?: string } = {}) => repository.listMessages(actors[index], {
    roomId: room.id, expectedGeneration: memberships[index].membershipGeneration, limit: 100, ...options,
  });
  const leave = async (index: number) => {
    memberships[index] = await repository.leaveRoom(actors[index], {
      roomId: room.id, expectedGeneration: memberships[index].membershipGeneration, expectedVersion: memberships[index].version,
    });
  };
  return { fixture, repository, people, actors, memberships, room, post, history, leave, privateMessages: createMessagingRepository(fixture.pool) };
}

test("individual blocks preserve unrelated room access and protect blocked content", { timeout: 120_000 }, async t => {
  const fixture = await chatFixture(t);

  for (const direction of ["member-to-owner", "owner-to-member"] as const) {
    await t.test(`${direction} affects only that active member and preserves owner management`, async () => {
      const r = await roomFixture(fixture);
      const ownerMessage = await r.post(0, "Owner contribution remains available to unrelated members.");
      const memberMessage = await r.post(1, "This author will be hidden from the owner.");
      const source = direction === "member-to-owner" ? 1 : 0;
      const target = direction === "member-to-owner" ? 0 : 1;
      await r.privateMessages.blockUser(r.actors[source], r.people[target].userId);
      await assert.rejects(r.history(1), denied);
      await assert.rejects(r.post(1, "Blocked owner relationship cannot post."), denied);
      assert(!(await r.repository.discoverRooms(r.actors[1], { limit: 100 })).items.some(room => room.id === r.room.id));
      assert((await r.history(2)).items.some(message => message.id === ownerMessage.message.id));
      await r.post(2, "Unrelated eligible participation remains available.");
      assert((await r.repository.discoverRooms(r.actors[3], { limit: 100 })).items.some(room => room.id === r.room.id));
      const changed = await r.repository.updateRoom(r.actors[0], { roomId: r.room.id, expectedVersion: r.room.version, rules: "Owner management remains available." });
      assert.equal(changed.rules, "Owner management remains available.");
      assert(!(await r.history(0)).items.some(message => message.id === memberMessage.message.id));
      const participants = await r.repository.listMembers(r.actors[0], { roomId: r.room.id, limit: 100 });
      assert(!participants.items.some(member => member.identityId === r.people[1].identityId));
      await assert.rejects(r.repository.getMembership(r.actors[0], { roomId: r.room.id, userId: r.people[1].userId }), error => error instanceof ChatRoomError && error.code === "UNAVAILABLE");
      const otherRoom = await r.repository.createTutorRoom(r.actors[0], { name: "New admission remains individual", visibility: "public", status: "active" });
      await assert.rejects(r.repository.joinRoom(r.actors[1], { roomId: otherRoom.id }), denied);
      assert.equal((await r.repository.joinRoom(r.actors[3], { roomId: otherRoom.id })).membershipStatus, "active");
    });

    await t.test(`${direction} involving a former member cannot disable other members or management`, async () => {
      const r = await roomFixture(fixture);
      const formerMessage = await r.post(1, "Retained contribution by a former blocked member.");
      await r.leave(1);
      const source = direction === "member-to-owner" ? 1 : 0;
      const target = direction === "member-to-owner" ? 0 : 1;
      await r.privateMessages.blockUser(r.actors[source], r.people[target].userId);
      assert((await r.history(2)).items.some(message => message.id === formerMessage.message.id));
      await r.post(2, "A former member cannot disable this room.");
      assert((await r.repository.discoverRooms(r.actors[3], { limit: 100 })).items.some(room => room.id === r.room.id));
      await r.repository.updateRoom(r.actors[0], { roomId: r.room.id, expectedVersion: r.room.version, description: "Management survives former-member blocks." });
      assert(!(await r.history(0)).items.some(message => message.id === formerMessage.message.id));
      assert.equal((await fixture.pool.query('SELECT body FROM chat_room_message WHERE id=$1', [formerMessage.message.id])).rows[0].body, formerMessage.message.body);
    });
  }

  await t.test("ordinary peer blocks filter both directions while a third member and both posters remain eligible", async () => {
    const r = await roomFixture(fixture);
    const first = await r.post(1, "First peer contribution.");
    const second = await r.post(2, "Second peer contribution.");
    await r.privateMessages.blockUser(r.actors[1], r.people[2].userId);
    assert(!(await r.history(1)).items.some(message => message.id === second.message.id));
    assert(!(await r.history(2)).items.some(message => message.id === first.message.id));
    assert((await r.history(3)).items.some(message => message.id === first.message.id));
    assert((await r.history(3)).items.some(message => message.id === second.message.id));
    await r.post(1, "First blocked peer can still post to the room.");
    await r.post(2, "Second blocked peer can still post to the room.");
    assert((await r.repository.discoverRooms(r.actors[1], { limit: 100 })).items.some(room => room.id === r.room.id));
    await r.leave(2);
    assert(!(await r.history(1)).items.some(message => message.senderIdentityId === r.people[2].identityId));
    await r.privateMessages.unblockUser(r.actors[1], r.people[2].userId);
    assert((await r.history(1)).items.some(message => message.id === second.message.id));
    await assert.rejects(r.history(2), denied);
  });

  await t.test("unblocking does not bypass a removed membership or restore stale history generations", async () => {
    const r = await roomFixture(fixture);
    const before = await r.post(0, "Content from before voluntary departure.");
    await r.leave(1);
    await r.privateMessages.blockUser(r.actors[1], r.people[0].userId);
    await r.privateMessages.unblockUser(r.actors[1], r.people[0].userId);
    await assert.rejects(r.history(1), denied);
    const left = r.memberships[1];
    r.memberships[1] = await r.repository.joinRoom(r.actors[1], { roomId: r.room.id, expectedGeneration: left.membershipGeneration });
    const after = await r.post(0, "New membership content.");
    assert.deepEqual((await r.history(1)).items.map(message => message.id), [after.message.id]);
    assert(!(await r.history(1)).items.some(message => message.id === before.message.id));
    await assert.rejects(r.repository.listMessages(r.actors[1], { roomId: r.room.id, expectedGeneration: left.membershipGeneration, limit: 10 }), denied);
    const current = r.memberships[1];
    const removed = await r.repository.changeMembership(r.actors[0], { roomId: r.room.id, userId: r.people[1].userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "removed" });
    await r.privateMessages.blockUser(r.actors[1], r.people[0].userId);
    await r.privateMessages.unblockUser(r.actors[1], r.people[0].userId);
    await assert.rejects(r.repository.joinRoom(r.actors[1], { roomId: r.room.id, expectedGeneration: removed.membershipGeneration }), denied);
    await assert.rejects(r.post(1, "Unblock is not membership restoration."), denied);
  });

  await t.test("owner-relationship blocks deny idempotent body replay before inspecting the key", async () => {
    const r = await roomFixture(fixture);
    const key = randomUUID();
    await r.post(1, "Original current-membership message.", key);
    await r.privateMessages.blockUser(r.actors[1], r.people[0].userId);
    await assert.rejects(r.post(1, "Original current-membership message.", key), error => error instanceof ChatRoomError && error.code === "UNAVAILABLE");
    await r.privateMessages.unblockUser(r.actors[1], r.people[0].userId);
    assert.equal((await r.post(1, "Original current-membership message.", key)).idempotent, true);
  });

  await t.test("participant pages filter consecutive blocked identities before LIMIT and expose visible-only cursors", async () => {
    const r = await roomFixture(fixture);
    const hidden = [r.people[1]];
    for (let index = 0; index < 12; index++) {
      const member = await seedChatMember(fixture.pool);
      await r.repository.addMember(r.actors[0], { roomId: r.room.id, userId: member.userId });
      hidden.push(member);
    }
    for (const member of hidden) await r.privateMessages.blockUser(r.actors[0], member.userId);
    const expected = [r.people[0].identityId, r.people[2].identityId, r.people[3].identityId].sort();
    const first = await r.repository.listMembers(r.actors[0], { roomId: r.room.id, limit: 2 });
    assert.deepEqual(first.items.map(member => member.identityId), expected.slice(0, 2));
    assert.equal(first.nextCursor, expected[1]);
    const second = await r.repository.listMembers(r.actors[0], { roomId: r.room.id, limit: 2, cursor: first.nextCursor! });
    assert.deepEqual(second.items.map(member => member.identityId), expected.slice(2));
    assert.equal(second.nextCursor, null);
  });

  await t.test("private block semantics still deny sending and retain otherwise-authorized direct history", async () => {
    const r = await roomFixture(fixture);
    const conversation = await r.privateMessages.createConversation(r.actors[1], { subject: "Independent direct permissions", tutorUserId: r.people[0].userId, initialMessage: "Existing direct history." });
    await r.privateMessages.blockUser(r.actors[1], r.people[0].userId);
    await assert.rejects(r.privateMessages.sendMessage(r.actors[0], { conversationId: conversation.conversation.id, body: "Direct sends remain blocked." }));
    assert.equal((await r.privateMessages.listMessages(r.actors[1], { conversationId: conversation.conversation.id, limit: 10 })).items.length, 1);
  });

  await t.test("owner verification revocation and administrator suspension remain room-wide restrictions", async () => {
    const r = await roomFixture(fixture);
    await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["unverified", r.people[0].userId]);
    for (const index of [1, 2, 3]) await assert.rejects(r.history(index), denied);
    await fixture.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', ["verified", r.people[0].userId]);
    const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
    await r.repository.changeRoomStatus(await chatActorFor(admin), { roomId: r.room.id, expectedVersion: r.room.version, status: "suspended" });
    for (const index of [1, 2, 3]) await assert.rejects(r.history(index), denied);
  });
});

test("history and read cursors remain correct across consecutive hidden author sequences", { timeout: 60_000 }, async t => {
  const fixture = await chatFixture(t);
  const r = await roomFixture(fixture);
  const first = await r.post(3, "Visible first.");
  const second = await r.post(3, "Visible second.");
  const hidden: ChatRoomMessage[] = [];
  for (let index = 0; index < 12; index++) hidden.push((await r.post(2, `Hidden author contribution ${index}.`)).message);
  const last = await r.post(3, "Visible last after a long hidden gap.");
  await r.privateMessages.blockUser(r.actors[1], r.people[2].userId);

  await t.test("backward filtering occurs before LIMIT and preserves numeric keysets", async () => {
    const page = await r.history(1, { limit: 2 });
    assert.deepEqual(page.items.map(message => message.messageSequence), [second.message.messageSequence, last.message.messageSequence]);
    assert.equal(page.nextCursor, second.message.messageSequence);
    const older = await r.history(1, { limit: 2, beforeSequence: page.nextCursor! });
    assert.deepEqual(older.items.map(message => message.id), [first.message.id]);
    assert.equal(older.nextCursor, null);
  });
  await t.test("forward filtering fills visible pages across more hidden messages than the page size", async () => {
    const page = await r.history(1, { limit: 2, afterSequence: "0" });
    assert.deepEqual(page.items.map(message => message.id), [first.message.id, second.message.id]);
    assert.equal(page.nextCursor, second.message.messageSequence);
    const next = await r.history(1, { limit: 2, afterSequence: page.nextCursor! });
    assert.deepEqual(next.items.map(message => message.id), [last.message.id]);
    assert.equal(next.nextCursor, null);
  });
  await t.test("a hidden cursor target is rejected and a subsequent visible target advances monotonically", async () => {
    const own = r.memberships[1];
    await assert.rejects(r.repository.advanceRead(r.actors[1], { roomId: r.room.id, expectedGeneration: own.membershipGeneration, sequence: hidden[5].messageSequence }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
    assert.equal(ownChatMembership(await r.repository.getMembership(r.actors[1], { roomId: r.room.id })).lastReadSequence, own.lastReadSequence);
    const advanced = await r.repository.advanceRead(r.actors[1], { roomId: r.room.id, expectedGeneration: own.membershipGeneration, sequence: last.message.messageSequence });
    assert.equal(advanced.lastReadSequence, last.message.messageSequence);
    const stale = await r.repository.advanceRead(r.actors[1], { roomId: r.room.id, expectedGeneration: own.membershipGeneration, sequence: first.message.messageSequence });
    assert.equal(stale.lastReadSequence, last.message.messageSequence);
    await assert.rejects(r.repository.advanceRead(r.actors[1], { roomId: r.room.id, expectedGeneration: own.membershipGeneration, sequence: hidden[5].messageSequence }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
  });
});

// A real advisory gate controls the canonical operation's phase while retaining
// its actual protected-identity locks and all production authorization queries.
function gateCanonicalQuery(pool: Pool, statement: RegExp, key: string): Pool {
  return new Proxy(pool, { get(target, property) {
    if (property === "connect") return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(owned, name) {
        if (name === "query") return (sql: unknown, ...arguments_: unknown[]) => {
          if (typeof sql === "string" && statement.test(sql)) return (async () => {
            await owned.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
            return Reflect.apply(owned.query, owned, [sql, ...arguments_]);
          })();
          return Reflect.apply(owned.query, owned, [sql, ...arguments_]);
        };
        const value: unknown = Reflect.get(owned, name, owned);
        return typeof value === "function" ? value.bind(owned) : value;
      } });
    };
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("canonical block and unblock races use current state without locking unrelated participants", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  for (const unblock of [false, true]) await t.test(unblock ? "waiting reads observe committed unblock" : "peer block fences history/discovery/join while unrelated readers proceed", async () => {
    const r = await roomFixture(fixture);
    const peerMessage = await r.post(2, "Protected peer history during a canonical block race.");
    const secondRoom = await r.repository.createTutorRoom(r.actors[0], { name: "Concurrent admission remains individual", visibility: "public", status: "active" });
    await r.repository.joinRoom(r.actors[2], { roomId: secondRoom.id });
    if (unblock) await r.privateMessages.blockUser(r.actors[1], r.people[2].userId);
    const key = String(randomInt(1, 2_147_483_647));
    const gate = await fixture.pool.connect();
    const controlled = createMessagingRepository(gateCanonicalQuery(fixture.pool, unblock ? /^\s*DELETE FROM user_block\b/ : /^\s*INSERT INTO user_block\b/, key));
    let mutation: Promise<void> | undefined;
    let activities: Promise<unknown[]> | undefined;
    try {
      await gate.query("BEGIN");
      const gatePid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await gate.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
      mutation = unblock ? controlled.unblockUser(r.actors[1], r.people[2].userId) : controlled.blockUser(r.actors[1], r.people[2].userId);
      let canonicalPid: number | undefined;
      await waitForChatCondition(async () => {
        canonicalPid = (await fixture.pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1", [gatePid])).rows[0]?.pid;
        return canonicalPid !== undefined;
      }, "Canonical block mutation did not retain its protected identity locks.");
      const history = r.history(1);
      const discovery = r.repository.discoverRooms(r.actors[1], { limit: 100 });
      const joining = r.repository.joinRoom(r.actors[1], { roomId: secondRoom.id });
      activities = Promise.all([history, discovery, joining]);
      await waitForChatCondition(async () => (await fixture.pool.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [canonicalPid])).rows[0].count > 0, "Room activity did not wait for the canonical block boundary.");
      assert((await r.history(3)).items.some(message => message.id === peerMessage.message.id));
      await gate.query("COMMIT");
      await mutation;
      await activities;
      assert.equal((await history).items.some(message => message.id === peerMessage.message.id), unblock);
      assert((await discovery).items.some(room => room.id === r.room.id));
      assert.equal((await joining).membershipStatus, "active");
    } finally {
      await gate.query("ROLLBACK");
      await mutation?.catch(() => undefined);
      await activities?.catch(() => undefined);
      gate.release();
    }
  });
});
