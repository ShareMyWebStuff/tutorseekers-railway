import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository.js";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { createRoomDirectoryRepository } from "../../src/lib/chat-rooms/directory-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { ChatRoomError, type ChatRoom } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember } from "../chat-test-helpers.js";

const secret = "unread-room-list-isolated-integration-secret-32";
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";

test("joined-only unread navigation reaches archived history without widening discovery or cursor authority", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), unread = createRoomUnreadRepository(f.pool, { secret });
  const history = createRoomMessageRepository(f.pool, { secret }), directory = createRoomDirectoryRepository(f.pool, { cursorSecret: secret }), privateMessages = createMessagingRepository(f.pool);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), viewer = await seedChatMember(f.pool), peer = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), stranger = await seedChatMember(f.pool);
  const o = await chatActorFor(owner), v = await chatActorFor(viewer), p = await chatActorFor(peer), a = await chatActorFor(admin), x = await chatActorFor(stranger);
  const rooms: ChatRoom[] = [];
  for (let index = 1; index <= 15; index++) {
    const room = await core.createTutorRoom(o, { name: `Unread navigation ${String(index).padStart(2, "0")}`, visibility: "public", status: "active" });
    await core.joinRoom(v, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id });
    await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Fictional navigation unread message" }); rooms.push(room);
  }
  await core.changeRoomStatus(a, { roomId: rooms[0].id, expectedVersion: rooms[0].version, status: "archived" });
  await core.changeRoomStatus(a, { roomId: rooms[1].id, expectedVersion: rooms[1].version, status: "locked" });
  await core.updateRoom(a, { roomId: rooms[2].id, expectedVersion: rooms[2].version, visibility: "private" });

  await t.test("12-row pages list every eligible unread room including archived and private joined conversations", async () => {
    const first = await unread.list(v); assert.equal(first.items.length, 12); assert(first.nextCursor);
    assert.deepEqual(first.items.map(room => room.name), rooms.slice(0, 12).map(room => room.name));
    assert.equal(first.items[0].status, "archived"); assert.equal(first.items[1].status, "locked"); assert(first.items.every(room => room.count === "1"));
    const next = await unread.list(v, { cursor: first.nextCursor }); assert.equal(next.items.length, 3); assert.equal(next.nextCursor, null);
    assert.deepEqual([...first.items, ...next.items].map(room => room.roomId), rooms.map(room => room.id));
    assert.equal((await unread.summary(v)).total, "15");
    const activeDirectory = await directory.listRooms(v, { tab: "my-rooms" }); assert(!activeDirectory.items.some(room => room.id === rooms[0].id));
    const archivedChat = await history.open(v, { roomId: rooms[0].id }); assert.equal(archivedChat.room.canSend, false); assert.equal(archivedChat.page.items.length, 1);
    for (const room of first.items) assert.deepEqual(Object.keys(room).sort(), ["count", "name", "roomId", "status"]);
  });
  await t.test("another account, another session and ordinary directory cursors cannot reuse an unread-list cursor", async () => {
    const first = await unread.list(v); assert(first.nextCursor);
    await assert.rejects(unread.list(p, { cursor: first.nextCursor }), invalid);
    const deviceId = randomUUID(); await f.pool.query('INSERT INTO session (id,token,"expiresAt","updatedAt","userId") VALUES ($1,$2,clock_timestamp()+interval \'1 day\',clock_timestamp(),$3)', [deviceId, randomUUID(), viewer.userId]);
    await assert.rejects(unread.list(await chatActorFor({ userId: viewer.userId, sessionId: deviceId }), { cursor: first.nextCursor }), invalid);
    const normal = await directory.listRooms(v, { tab: "my-rooms" }); assert(normal.nextCursor);
    await assert.rejects(unread.list(v, { cursor: normal.nextCursor }), invalid);
    assert.deepEqual((await unread.list(x)).items, []); await assert.rejects(unread.list(a), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED");
  });
  await t.test("renamed, revoked and replaced-admission anchors fail closed while a read-only anchor remains pageable", async () => {
    const first = await unread.list(v); assert(first.nextCursor); const anchor = first.items.at(-1)!;
    const current = await core.getRoomForManagement(o, { roomId: anchor.roomId });
    await core.updateRoom(o, { roomId: anchor.roomId, expectedVersion: current.version, name: current.name + " renamed" });
    await assert.rejects(unread.list(v, { cursor: first.nextCursor }), invalid);
    const renamed = await core.getRoomForManagement(o, { roomId: anchor.roomId }); await core.updateRoom(o, { roomId: anchor.roomId, expectedVersion: renamed.version, name: current.name });
    const stable = await unread.list(v); assert(stable.nextCursor);
    await privateMessages.blockUser(v, owner.userId);
    try { assert.deepEqual((await unread.list(v)).items, []); await assert.rejects(unread.list(v, { cursor: stable.nextCursor }), invalid); }
    finally { await privateMessages.unblockUser(v, owner.userId); }
    const shell = await history.openShell(v, { roomId: anchor.roomId }), state = await unread.get(v, { roomId: anchor.roomId, context: shell.context });
    await unread.advance(v, { roomId: anchor.roomId, context: shell.context, markAll: state.readToken! });
    assert.equal((await unread.list(v, { cursor: stable.nextCursor })).items.length, 3, "Reading the anchor alone must not break a still-authorised page link.");
    const membership = ownChatMembership(await core.getMembership(v, { roomId: anchor.roomId }));
    const left = await core.leaveRoom(v, { roomId: anchor.roomId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version });
    await core.joinRoom(v, { roomId: anchor.roomId, expectedGeneration: left.membershipGeneration });
    await assert.rejects(unread.list(v, { cursor: stable.nextCursor }), invalid);
  });
  await t.test("blocked-only, pre-admission, own-only, suspended and inaccessible private room titles stay absent", async () => {
    const make = async (name: string, admission = true) => {
      const room = await core.createTutorRoom(o, { name, visibility: "public", status: "active" });
      await core.joinRoom(p, { roomId: room.id }); if (admission) await core.joinRoom(v, { roomId: room.id }); return room;
    };
    const hidden = await make("AAA blocked-only hidden name"); await core.persistMessage(p, { roomId: hidden.id, expectedGeneration: "0", body: "Blocked peer metadata must stay hidden" });
    const pre = await make("AAA old admission hidden name", false); await core.persistMessage(o, { roomId: pre.id, expectedGeneration: "0", body: "Before the viewer joined" }); await core.joinRoom(v, { roomId: pre.id });
    const own = await make("AAA own-only hidden name"); await core.persistMessage(v, { roomId: own.id, expectedGeneration: "0", body: "Only the viewer's own message" });
    const suspended = await make("AAA suspended hidden name"); await core.persistMessage(o, { roomId: suspended.id, expectedGeneration: "0", body: "Unavailable history" }); await core.changeRoomStatus(a, { roomId: suspended.id, expectedVersion: suspended.version, status: "suspended" });
    const privateRoom = await make("AAA inaccessible private name", false); await core.persistMessage(o, { roomId: privateRoom.id, expectedGeneration: "0", body: "Private history" }); await core.updateRoom(a, { roomId: privateRoom.id, expectedVersion: privateRoom.version, visibility: "private" });
    await privateMessages.blockUser(v, peer.userId);
    try {
      const first = await unread.list(v), names = JSON.stringify(first);
      for (const room of [hidden, pre, own, suspended, privateRoom]) assert(!names.includes(room.name));
      assert.equal(first.items.length, 12);
    } finally { await privateMessages.unblockUser(v, peer.userId); }
  });
});
