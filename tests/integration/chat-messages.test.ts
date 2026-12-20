import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository.js";
import { createRoomMembershipRepository } from "../../src/lib/chat-rooms/membership-repository.js";
import { createRoomDirectoryRepository } from "../../src/lib/chat-rooms/directory-repository.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { ChatRoomError, type CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";
import { createPerformanceQueryCapture } from "../../benchmarks/performance/sql-plans.js";

const secret = "room-message-disposable-integration-test-secret-32";
const denied = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);
const config = (name: string, extra: Partial<CreateRoomInput> = {}): CreateRoomInput => ({ name, status: "active", visibility: "public", ...extra });

test("persistent room message workspace preserves permissions, safe projections, paging and submission identity", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), messages = createRoomMessageRepository(f.pool, { secret });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), student = await seedChatMember(f.pool), peer = await seedChatMember(f.pool), outsider = await seedChatMember(f.pool);
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true }), o = await chatActorFor(owner), s = await chatActorFor(student), p = await chatActorFor(peer), stranger = await chatActorFor(outsider), a = await chatActorFor(admin);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Tutor Host", owner.userId]); await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Student Member", student.userId]);
  const create = async (name: string, extra: Partial<CreateRoomInput> = {}) => { const room = await core.createTutorRoom(o, config(name, extra)); if (room.visibility === "public") { await core.joinRoom(s, { roomId: room.id }); await core.joinRoom(p, { roomId: room.id }); } return room; };
  const send = (actor: typeof s, roomId: string, context: string, body: string, clientMessageId = randomUUID()) => messages.send(actor, { roomId, context, body, clientMessageId });

  await t.test("the server shell returns only original context and departure credentials without querying or serialising history", async () => {
    const room = await create("Private metadata must stay in client memory", { description: "Protected shell description", rules: "Protected shell rules" });
    await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Protected shell message body" });
    const captured = createPerformanceQueryCapture(f.pool), shellRepository = createRoomMessageRepository(captured.pool, { secret });
    const shell = await captured.run("shell", () => shellRepository.openShell(s, { roomId: room.id }));
    assert.deepEqual(Object.keys(shell).sort(), ["context", "departure"]);
    assert(shell.departure?.leaveToken);
    const encoded = JSON.stringify(shell); for (const hidden of [room.name, room.description!, room.rules!, "Protected shell message body", student.identityId, "membershipGeneration", "lastReadSequence"]) assert(!encoded.includes(hidden));
    assert(!captured.privateQueries().some(query => /FROM\s+chat_room_message\b/i.test(query.text)));
    await assert.rejects(shellRepository.openShell(stranger, { roomId: room.id }), denied("UNAVAILABLE"));
  });

  await t.test("three authorised members share persisted chronological messages with a safe own-sender projection", async () => {
    const room = await create("Three-member persistent conversation", { maxMembers: 3, description: "Shared room description", rules: "Be kind." });
    const one = await messages.open(o, { roomId: room.id }), two = await messages.open(s, { roomId: room.id }), three = await messages.open(p, { roomId: room.id });
    assert(one.room.canSend && two.room.canSend); assert.equal(two.room.activeMembers, 3); assert.equal(two.room.rules, "Be kind.");
    assert.equal(one.departure, null); assert.equal(one.room.canManage, true); assert(two.departure?.leaveToken);
    const posts = [await send(o, room.id, one.context, "Tutor contribution"), await send(s, room.id, two.context, "Student contribution"), await send(p, room.id, three.context, "Peer contribution")];
    const reloaded = await messages.open(s, { roomId: room.id });
    assert.deepEqual(reloaded.page.items.map(message => message.id), posts.map(post => post.message.id));
    assert.deepEqual(reloaded.page.items.map(message => message.isOwnMessage), [false, true, false]); assert.equal(reloaded.page.items[0].displayName, "Tutor Host");
    for (const message of reloaded.page.items) {
      assert.deepEqual(Object.keys(message).sort(), ["id", "body", "createdAt", "displayName", "isOwnMessage", "removed", "moderationRevision"].sort());
      assert.equal(message.removed, false); assert.equal(message.moderationRevision, "0");
    }
    const serialized = JSON.stringify(reloaded); for (const hidden of [owner.identityId, student.identityId, peer.identityId, owner.userId, student.userId, "@example.test", "messageSequence", "nextMessageSequence", "membershipGeneration", "historyStartSequence", "lastReadSequence"]) assert(!serialized.includes(hidden));
    await assert.rejects(messages.open(stranger, { roomId: room.id }), denied("UNAVAILABLE")); await assert.rejects(messages.open(a, { roomId: room.id }), denied("UNAVAILABLE"));
  });
  await t.test("one reconciliation validates retained IDs and advances history or replaces changed visibility under canonical fences", async () => {
    const room = await create("Combined consistent reconciliation"), opened = await messages.open(s, { roomId: room.id });
    const first = await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "A permitted tutor explanation" });
    const second = await core.persistMessage(p, { roomId: room.id, expectedGeneration: "0", body: "A peer explanation" });
    const current = await messages.reconcile(s, { roomId: room.id, context: opened.context, ids: [], after: opened.page.newerCursor!, visibilityKey: opened.page.visibilityKey });
    assert.equal(current.reset, false); assert.deepEqual(current.page.items.map(item => item.id), [first.message.id, second.message.id]);
    const ids = current.page.items.map(item => item.id), privateMessages = createMessagingRepository(f.pool);
    await privateMessages.blockUser(s, peer.userId);
    const peerWindow = await messages.open(p, { roomId: room.id });
    await assert.rejects(messages.reconcile(s, { roomId: room.id, context: opened.context, ids, after: peerWindow.page.newerCursor!, visibilityKey: opened.page.visibilityKey }), denied("CONFLICT"));
    await assert.rejects(messages.reconcile(s, { roomId: room.id, context: opened.context, ids, before: current.page.newerCursor!, visibilityKey: opened.page.visibilityKey }), denied("CONFLICT"));
    const filtered = await messages.reconcile(s, { roomId: room.id, context: opened.context, ids, after: current.page.newerCursor!, visibilityKey: current.page.visibilityKey });
    assert.equal(filtered.reset, true); assert.equal(filtered.page.direction, "initial");
    assert.deepEqual(filtered.allowedIds, [first.message.id]); assert.deepEqual(filtered.page.items.map(item => item.id), [first.message.id]);
    await privateMessages.unblockUser(s, peer.userId);
    const unblocked = await messages.reconcile(s, { roomId: room.id, context: opened.context, ids: filtered.allowedIds, after: filtered.page.newerCursor!, visibilityKey: filtered.page.visibilityKey });
    assert.equal(unblocked.reset, true); assert.deepEqual(unblocked.page.items.map(item => item.id), ids);
    await assert.rejects(messages.reconcile(stranger, { roomId: room.id, context: opened.context, ids }), denied());
    await assert.rejects(async () => messages.reconcile(s, { roomId: room.id, context: opened.context, ids: Array(201).fill(first.message.id) }), denied("INVALID_INPUT"));
  });
  await t.test("lost-response retries and concurrent duplicate submissions persist one logical message", async () => {
    const room = await create("Idempotent group submission"), opened = await messages.open(s, { roomId: room.id }), key = randomUUID();
    const first = await send(s, room.id, opened.context, "A single persisted submission", key), retry = await send(s, room.id, opened.context, "A single persisted submission", key);
    assert.equal(first.idempotent, false); assert.equal(retry.idempotent, true); assert.deepEqual(retry.message, first.message);
    const secondKey = randomUUID(), concurrent = await Promise.all([send(s, room.id, opened.context, "Double click", secondKey), send(s, room.id, opened.context, "Double click", secondKey)]);
    assert.deepEqual(concurrent.map(result => result.idempotent).sort(), [false, true]); assert.equal(concurrent[0].message.id, concurrent[1].message.id);
    await assert.rejects(send(s, room.id, opened.context, "Changed payload", key), denied("IDEMPOTENCY_CONFLICT"));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_message WHERE "roomId"=$1', [room.id])).rows[0].count, 2);
    assert.deepEqual(Object.keys(first).sort(), ["idempotent", "message"], "A send response never supplies or advances a history frontier.");
  });
  await t.test("multiline, Unicode, emoji, literal HTML and maximum-length text retain exact plain-text content", async () => {
    const room = await create("Plain text validation"), opened = await messages.open(s, { roomId: room.id });
    for (const body of [" First line\nSecond line — café 😀 ", "<img src=x onerror=alert(1)>", "😀".repeat(10_000)]) assert.equal((await send(s, room.id, opened.context, body)).message.body, body);
    for (const body of ["", " \n\t ", "😀".repeat(10_001)]) await assert.rejects(async () => send(s, room.id, opened.context, body), denied("INVALID_INPUT"));
  });
  await t.test("default latest50, maximum100 and exclusive older pagination preserve all canonical sequence ordering", async () => {
    const room = await create("Bounded history pages");
    for (let index = 1; index <= 125; index++) await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: `History ${String(index).padStart(3, "0")}` });
    const initial = await messages.open(s, { roomId: room.id }); assert.equal(initial.page.items.length, 50); assert.equal(initial.page.items[0].body, "History 076"); assert(initial.page.olderCursor);
    const second = await messages.read(s, { roomId: room.id, context: initial.context, before: initial.page.olderCursor }); assert.equal(second.items.length, 50); assert.equal(second.items.at(-1)?.body, "History 075"); assert(second.olderCursor); assert.equal(second.newerCursor, null);
    const third = await messages.read(s, { roomId: room.id, context: initial.context, before: second.olderCursor }); assert.equal(third.items.length, 25); assert.equal(third.olderCursor, null);
    assert.deepEqual([...third.items, ...second.items, ...initial.page.items].map(message => message.body), Array.from({ length: 125 }, (_, index) => `History ${String(index + 1).padStart(3, "0")}`));
    assert.equal((await messages.read(s, { roomId: room.id, context: initial.context, limit: 100 })).items.length, 100);
    await assert.rejects(async () => messages.read(s, { roomId: room.id, context: initial.context, limit: 101 }), denied("INVALID_INPUT"));
    const reloadedTail = await messages.read(s, { roomId: room.id, context: initial.context, after: second.rangeAfterCursor! }); assert.equal(reloadedTail.items[0].body, "History 076");
    const reloadedHead = await messages.read(s, { roomId: room.id, context: initial.context, before: initial.page.rangeBeforeCursor! }); assert.equal(reloadedHead.items.at(-1)?.body, "History 075");
  });
  await t.test("a send at102 never skips the intervening101 after the last fetched100", async () => {
    const room = await create("Incremental continuity"); for (let index = 1; index <= 100; index++) await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: `Initial ${index}` });
    const opened = await messages.open(s, { roomId: room.id }); const otherMessage = await core.persistMessage(p, { roomId: room.id, expectedGeneration: "0", body: "Intervening 101" });
    const own = await send(s, room.id, opened.context, "Own 102");
    const refresh = await messages.read(s, { roomId: room.id, context: opened.context, after: opened.page.newerCursor! });
    assert.deepEqual(refresh.items.map(message => message.id), [otherMessage.message.id, own.message.id]);
    assert.equal(refresh.hasMoreNewer, false); assert(refresh.newerCursor);
  });
  await t.test("more than one page of newer messages remains reachable without gaps or duplicates", async () => {
    const room = await create("Many newer pages"), opened = await messages.open(s, { roomId: room.id });
    for (let index = 1; index <= 155; index++) await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: `Newer ${index}` });
    const result: string[] = []; let after = opened.page.newerCursor!, iterations = 0;
    for (;;) { const page = await messages.read(s, { roomId: room.id, context: opened.context, after }); assert(++iterations <= 4); result.push(...page.items.map(message => message.body)); after = page.newerCursor!; if (!page.hasMoreNewer) break; }
    assert.deepEqual(result, Array.from({ length: 155 }, (_, index) => `Newer ${index + 1}`));
  });
  await t.test("peer blocks filter before paging, prune retained bodies and change a private visibility key on block and unblock", async () => {
    const room = await create("Peer author visibility");
    for (let index = 1; index <= 121; index++) await core.persistMessage(index % 2 ? o : p, { roomId: room.id, expectedGeneration: "0", body: `${index % 2 ? "Visible" : "Hidden"} ${index}` });
    const opened = await messages.open(s, { roomId: room.id }), ids = opened.page.items.map(message => message.id), privateMessages = createMessagingRepository(f.pool);
    await privateMessages.blockUser(s, peer.userId);
    const visible = await messages.validateVisible(s, { roomId: room.id, context: opened.context, ids }); assert.notEqual(visible.visibilityKey, opened.page.visibilityKey);
    const beforeBlockIds = opened.page.items.filter(message => message.body.startsWith("Visible")).map(message => message.id); assert.deepEqual(new Set(visible.allowedIds), new Set(beforeBlockIds));
    const latest = await messages.read(s, { roomId: room.id, context: opened.context }); assert.equal(latest.items.length, 50); assert(latest.items.every(message => message.body.startsWith("Visible"))); assert(latest.olderCursor);
    const older = await messages.read(s, { roomId: room.id, context: opened.context, before: latest.olderCursor }); assert.equal(older.items.length, 11); assert.equal(older.olderCursor, null);
    const unaffected = await messages.open(o, { roomId: room.id }); assert(unaffected.page.items.some(message => message.body.startsWith("Hidden")));
    await privateMessages.unblockUser(s, peer.userId); const restored = await messages.validateVisible(s, { roomId: room.id, context: opened.context, ids }); assert.notEqual(restored.visibilityKey, visible.visibilityKey);
    const reloaded = await messages.read(s, { roomId: room.id, context: opened.context }); assert(reloaded.items.some(message => message.body.startsWith("Hidden")));
    await privateMessages.blockUser(p, student.userId); const reverse = await messages.validateVisible(s, { roomId: room.id, context: opened.context, ids }); assert.deepEqual(new Set(reverse.allowedIds), new Set(beforeBlockIds)); await privateMessages.unblockUser(p, student.userId);
  });
  await t.test("an initially all-blocked history becomes reachable after unblocking even with no older cursor", async () => {
    const room = await create("Empty filtered history"); await core.persistMessage(p, { roomId: room.id, expectedGeneration: "0", body: "Previously filtered history" });
    const privateMessages = createMessagingRepository(f.pool); await privateMessages.blockUser(s, peer.userId);
    const opened = await messages.open(s, { roomId: room.id }); assert.deepEqual(opened.page.items, []); assert.equal(opened.page.olderCursor, null);
    await privateMessages.unblockUser(s, peer.userId); const authority = await messages.validateVisible(s, { roomId: room.id, context: opened.context, ids: [] }); assert.notEqual(authority.visibilityKey, opened.page.visibilityKey);
    const reset = await messages.read(s, { roomId: room.id, context: opened.context }); assert.equal(reset.items[0].body, "Previously filtered history");
  });
  await t.test("locked and archived rooms preserve permitted reading but reject sending, without archived discovery", async () => {
    for (const status of ["locked", "archived"] as const) {
      const room = await create(`Read-only ${status}`), opened = await messages.open(s, { roomId: room.id }); await send(s, room.id, opened.context, "Preserved read-only history");
      await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status });
      const refreshed = await messages.read(s, { roomId: room.id, context: opened.context }); assert.equal(refreshed.items.length, 1); assert.equal(refreshed.room.status, status); assert.equal(refreshed.room.canSend, false); assert(refreshed.room.readOnlyMessage);
      await assert.rejects(send(s, room.id, opened.context, "Cannot send"), error => error instanceof ChatRoomError && error.code === "NOT_AUTHORIZED" && error.reason === "POSTING_RESTRICTED");
      if (status === "archived") assert(!(await createRoomDirectoryRepository(f.pool, { cursorSecret: secret }).listRooms(s, { tab: "my-rooms" })).items.some(item => item.id === room.id));
    }
  });
  await t.test("owner-only and moderator-only posting use live policy while ordinary members retain reading", async () => {
    for (const postingMode of ["owner_only", "moderators_only"] as const) {
      const room = await create(`Posting ${postingMode}`, { postingMode }), opened = await messages.open(s, { roomId: room.id }); assert.equal(opened.room.canSend, false);
      await assert.rejects(send(s, room.id, opened.context, "Restricted posting"), error => error instanceof ChatRoomError && error.reason === "POSTING_RESTRICTED");
      const ownerView = await messages.open(o, { roomId: room.id }); await send(o, room.id, ownerView.context, "Owner is permitted");
      const current = ownChatMembership(await core.getMembership(s, { roomId: room.id })); await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" });
      const continuous = await messages.read(s, { roomId: room.id, context: opened.context });
      assert.equal(continuous.room.canSend, postingMode === "moderators_only", "Role-only changes preserve readable history and use current posting policy.");
      await assert.rejects(core.listMessages(s, { roomId: room.id, expectedGeneration: current.membershipGeneration }), denied("CONFLICT"));
      const moderatorView = await messages.open(s, { roomId: room.id }); assert.equal(moderatorView.room.canSend, postingMode === "moderators_only");
      if (postingMode === "moderators_only") await send(s, room.id, moderatorView.context, "Current moderator is permitted");
    }
  });
  await t.test("former, removed, restricted and banned members cannot retrieve, send or validate retained messages", async () => {
    for (const state of ["left", "removed", "restricted", "banned"] as const) {
      const room = await create(`Membership ${state}`), opened = await messages.open(s, { roomId: room.id }); const saved = await send(s, room.id, opened.context, "Retained protected body"); const current = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
      if (state === "left") await core.leaveRoom(s, { roomId: room.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version }); else await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: state });
      await assert.rejects(messages.read(s, { roomId: room.id, context: opened.context }), denied("UNAVAILABLE")); await assert.rejects(send(s, room.id, opened.context, "Denied"), denied("UNAVAILABLE")); await assert.rejects(messages.validateVisible(s, { roomId: room.id, context: opened.context, ids: [saved.message.id] }), denied("UNAVAILABLE"));
      await assert.rejects(messages.reconcile(s, { roomId: room.id, context: opened.context, ids: [saved.message.id] }), denied("UNAVAILABLE"));
    }
  });
  await t.test("leaving and rejoining invalidates old context, pages and idempotency keys and starts a new history boundary", async () => {
    const room = await create("Rejoined history"), opened = await messages.open(s, { roomId: room.id }), key = randomUUID(); await send(s, room.id, opened.context, "Old generation", key);
    const current = ownChatMembership(await core.getMembership(s, { roomId: room.id })); await core.leaveRoom(s, { roomId: room.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version }); await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Sent while absent" });
    const prior = (await f.pool.query('SELECT "membershipGeneration"::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0]; await core.joinRoom(s, { roomId: room.id, expectedGeneration: prior.membershipGeneration });
    await assert.rejects(messages.read(s, { roomId: room.id, context: opened.context }), denied("CONFLICT")); await assert.rejects(send(s, room.id, opened.context, "Old generation", key), denied("CONFLICT"));
    await assert.rejects(messages.reconcile(s, { roomId: room.id, context: opened.context, ids: [] }), denied("CONFLICT"));
    const fresh = await messages.open(s, { roomId: room.id }); assert.deepEqual(fresh.page.items, []);
    await assert.rejects(send(s, room.id, fresh.context, "Old generation", key), denied("IDEMPOTENCY_CONFLICT"));
    const later = await send(s, room.id, fresh.context, "New generation"); assert.deepEqual((await messages.open(s, { roomId: room.id })).page.items.map(message => message.id), [later.message.id]);
  });
  await t.test("account switching, renewed sessions, revoked sessions and incompatible cursor directions fail closed", async () => {
    const room = await create("Session and cursor fence"), opened = await messages.open(s, { roomId: room.id }); await send(s, room.id, opened.context, "Owned draft outcome");
    await assert.rejects(messages.read(p, { roomId: room.id, context: opened.context }), denied("CONFLICT")); await assert.rejects(send(p, room.id, opened.context, "Wrong account"), denied("CONFLICT"));
    await assert.rejects(messages.reconcile(p, { roomId: room.id, context: opened.context, ids: [] }), denied("CONFLICT"));
    const initial = await messages.read(s, { roomId: room.id, context: opened.context }); await assert.rejects(messages.read(s, { roomId: room.id, context: opened.context, before: initial.newerCursor! }), denied("CONFLICT"));
    const sessionId = randomUUID(); await f.pool.query('INSERT INTO session (id,token,"expiresAt","updatedAt","userId") VALUES ($1,$2,clock_timestamp()+interval \'1 hour\',clock_timestamp(),$3)', [sessionId, randomUUID(), student.userId]);
    await assert.rejects(messages.read(await chatActorFor({ userId: student.userId, sessionId }), { roomId: room.id, context: opened.context }), denied("CONFLICT"));
    await assert.rejects(messages.reconcile(await chatActorFor({ userId: student.userId, sessionId }), { roomId: room.id, context: opened.context, ids: [] }), denied("CONFLICT"));
    const victim = await seedChatMember(f.pool), actor = await chatActorFor(victim); await core.joinRoom(actor, { roomId: room.id }); const view = await messages.open(actor, { roomId: room.id }); await f.pool.query('DELETE FROM session WHERE id=$1', [victim.sessionId]);
    await assert.rejects(messages.read(actor, { roomId: room.id, context: view.context }), denied("AUTHENTICATION_REQUIRED"));
    await assert.rejects(messages.reconcile(actor, { roomId: room.id, context: view.context, ids: [] }), denied("AUTHENTICATION_REQUIRED"));
  });
  await t.test("room suspension, expiry, owner verification loss and ineligible accounts revoke current reading", async () => {
    for (const loss of ["suspension", "expiry", "owner verification"] as const) {
      const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), actor = await chatActorFor(tutor), room = await core.createTutorRoom(actor, config(`Reading ${loss}`)); await core.joinRoom(s, { roomId: room.id }); const opened = await messages.open(s, { roomId: room.id });
      if (loss === "suspension") await core.changeRoomStatus(a, { roomId: room.id, expectedVersion: room.version, status: "suspended" }); else if (loss === "owner verification") await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [tutor.userId]); else { await f.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp()+interval \'1 millisecond\' WHERE id=$1', [room.id]); await waitForChatCondition(async () => (await f.pool.query('SELECT "expiresAt"<=clock_timestamp() AS expired FROM chat_room WHERE id=$1', [room.id])).rows[0].expired, "The isolated expiry must be current."); }
      await assert.rejects(messages.read(s, { roomId: room.id, context: opened.context }), denied("UNAVAILABLE")); await assert.rejects(send(s, room.id, opened.context, "Denied"), denied("UNAVAILABLE"));
    }
    for (const change of ["age", "unknown age", "messaging", "ban", "unverified tutor"] as const) {
      const person = await seedChatMember(f.pool, change === "unverified tutor" ? { role: "tutor", tutorVerificationStatus: "verified" } : {}), actor = await chatActorFor(person), room = await core.createTutorRoom(o, config(`Account ${change}`)); await core.joinRoom(actor, { roomId: room.id }); const opened = await messages.open(actor, { roomId: room.id });
      if (change === "age" || change === "unknown age") await f.pool.query('UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', [change === "age" ? "under_18" : "unknown", person.userId]); else if (change === "messaging") await f.pool.query('UPDATE messaging_profile SET "messagingStatus"=\'restricted\' WHERE "userId"=$1', [person.userId]); else if (change === "ban") await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [person.userId]); else await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [person.userId]);
      await assert.rejects(messages.read(actor, { roomId: room.id, context: opened.context }), denied(change === "ban" ? "NOT_AUTHORIZED" : "UNAVAILABLE"));
    }
  });
  await t.test("deleted senders use a safe Former member fallback without losing persistent authorship", async () => {
    const room = await create("Deleted sender projection"), former = await seedChatMember(f.pool), actor = await chatActorFor(former); await core.joinRoom(actor, { roomId: room.id }); const opened = await messages.open(actor, { roomId: room.id }); const saved = await send(actor, room.id, opened.context, "Retained original contribution");
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [former.userId]); const history = await messages.open(s, { roomId: room.id }); assert.equal(history.page.items.find(message => message.id === saved.message.id)?.displayName, "Former member");
  });
  await t.test("concurrent sends retain unique room ordering and bigint precision without exposing sequence counters", async () => {
    const room = await create("Concurrent sequence allocator"), one = await messages.open(s, { roomId: room.id }), two = await messages.open(p, { roomId: room.id });
    await Promise.all(Array.from({ length: 12 }, (_, index) => send(index % 2 ? s : p, room.id, index % 2 ? one.context : two.context, `Concurrent ${index}`)));
    const stored = (await f.pool.query('SELECT "messageSequence"::text FROM chat_room_message WHERE "roomId"=$1 ORDER BY chat_room_message."messageSequence"', [room.id])).rows.map(row => row.messageSequence); assert.deepEqual(stored, Array.from({ length: 12 }, (_, index) => String(index + 1)));
    await f.pool.query('UPDATE chat_room SET "nextMessageSequence"=9007199254740993 WHERE id=$1', [room.id]); const big = await send(s, room.id, one.context, "Big integer position"); const history = await messages.read(s, { roomId: room.id, context: one.context }); assert.equal(history.items.at(-1)?.id, big.message.id); assert(!JSON.stringify(big).includes("9007199254740993"));
  });
  await t.test("retrieval, validation and sending leave read positions, private counts and all existing notifications unchanged", async () => {
    const room = await create("Read-state isolation"), before = (await f.pool.query('SELECT to_jsonb(m) AS member FROM chat_room_member m WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows;
    const sideEffects = async () => (await f.pool.query('SELECT (SELECT count(*) FROM message) AS private_messages,(SELECT count(*) FROM conversation_receipt) AS receipts,(SELECT count(*) FROM push_notification_job) AS push,(SELECT count(*) FROM email_notification_intent) AS email,(SELECT count(*) FROM messaging_sync_change) AS sync')).rows;
    const prior = await sideEffects(), unread = await createMessagingRepository(f.pool).getUnreadCounts(s), opened = await messages.open(s, { roomId: room.id }); const saved = await send(s, room.id, opened.context, "Group-only content"); await messages.read(s, { roomId: room.id, context: opened.context }); await messages.validateVisible(s, { roomId: room.id, context: opened.context, ids: [saved.message.id] });
    assert.deepEqual((await f.pool.query('SELECT to_jsonb(m) AS member FROM chat_room_member m WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows, before); assert.deepEqual(await sideEffects(), prior); assert.deepEqual(await createMessagingRepository(f.pool).getUnreadCounts(s), unread);
    const departure = await createRoomMembershipRepository(f.pool, { secret }).leave(s, { roomId: room.id, token: opened.departure!.leaveToken }); assert.equal(departure.membership, "left"); await assert.rejects(messages.read(s, { roomId: room.id, context: opened.context }), denied("UNAVAILABLE"));
  });
});

test("group message HTTP budgets are durable, independently bounded and separate from all existing lanes", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), person = await seedChatMember(f.pool), actor = await chatActorFor(person), one = createRoomMessageRepository(f.pool, { secret, readLimit: 2, sendLimit: 1 }), two = createRoomMessageRepository(f.pool, { secret, readLimit: 2, sendLimit: 1 });
  assert.equal((await one.rateLimit(actor, { action: "message-send" })).allowed, true); const limited = await two.rateLimit(actor, { action: "message-send" }); assert.equal(limited.allowed, false); assert(limited.retryAfter >= 1 && limited.retryAfter <= 60);
  assert.equal((await one.rateLimit(actor, { action: "message-read" })).allowed, true); assert.equal((await two.rateLimit(actor, { action: "message-read" })).allowed, true); assert.equal((await one.rateLimit(actor, { action: "message-read" })).allowed, false);
  assert.deepEqual((await f.pool.query('SELECT (SELECT count(*)::int FROM chat_room_member_rate_limit) AS membership,(SELECT count(*)::int FROM chat_room_workflow_rate_limit) AS workflow,(SELECT count(*)::int FROM chat_room_admin_rate_limit) AS admin,(SELECT count(*)::int FROM messaging_api_rate_limit) AS private')).rows[0], { membership: 0, workflow: 0, admin: 0, private: 0 });
  await f.pool.query('UPDATE chat_room_message_rate_limit SET "windowExpiresAt"=clock_timestamp()-interval \'1 millisecond\' WHERE "userId"=$1', [person.userId]); assert.equal((await two.rateLimit(actor, { action: "message-send" })).allowed, true);
  await f.pool.query('DELETE FROM session WHERE id=$1', [person.sessionId]); await assert.rejects(one.rateLimit(actor, { action: "message-send" }), denied("AUTHENTICATION_REQUIRED"));
  assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a WHERE n.nspname=current_schema() AND c.relname='chat_room_message_rate_limit' AND a.grantee=0`)).rows[0].count, 0);
});
