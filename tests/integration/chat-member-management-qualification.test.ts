import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { ManagedMemberAction, ManagedMemberActionInput } from "../../shared/chat-room-member-management";
import type { ManagedPostingMuteInput, PostingMuteAction, PostingMuteDuration } from "../../shared/chat-room-posting-mutes";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomInvitationRepository } from "../../src/lib/chat-rooms/invitation-repository";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository";
import { changeMembershipInTransaction, changeRoomStatusInTransaction, createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { loadPostingMuteLayers, loadPostingMuteStates } from "../../src/lib/chat-rooms/posting-mutes";
import { loadMember, withChatRoomTransaction } from "../../src/lib/chat-rooms/transactions";
import { ChatRoomError, type RoomRestrictionAuthority } from "../../src/lib/chat-rooms/types";
import { createMessagingRepository } from "../../src/lib/messaging/repository";
import { createRoomGroupNotificationStore } from "../../realtime/src/notifications/room-group-store";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers";

const secret = "isolated-combined-member-qualification-secret";
const denied = (error: unknown) => error instanceof ChatRoomError && error.message === "The chat room operation could not be completed."
  && (["NOT_AUTHORIZED", "AUTHENTICATION_REQUIRED", "INVALID_INPUT", "CONFLICT", "CAPACITY_EXCEEDED"].includes(error.code)
    || error.code === "UNAVAILABLE" && error.reason !== undefined);
const conflict = (error: unknown) => error instanceof ChatRoomError && error.code === "CONFLICT";
type Manager = "admin" | "owner" | "moderator";
type Settled<T> = Readonly<{ status: "fulfilled"; value: T }> | Readonly<{ status: "rejected"; reason: unknown }>;
const settled = <T>(promise: Promise<T>): Promise<Settled<T>> => promise.then<Settled<T>, Settled<T>>(value => ({ status: "fulfilled", value }), reason => ({ status: "rejected", reason }));

test("TS-CHAT-015D combined member lifecycle, independent layers and linearised management operations", { timeout: 240_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool);
  const management = createMemberManagementRepository(f.pool, { cursorSecret: secret, postingMutesEnabled: true });
  const history = createRoomMessageRepository(f.pool, { secret }), unread = createRoomUnreadRepository(f.pool, { secret });
  const invitations = createRoomInvitationRepository(f.pool, { secret }), privateMessages = createMessagingRepository(f.pool);
  const notifications = createRoomGroupNotificationStore(f.pool);
  async function setup() {
    const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const moderator = await seedChatMember(f.pool), target = await seedChatMember(f.pool), peer = await seedChatMember(f.pool, { role: "parent_guardian" });
    const people = { admin, owner, moderator, target, peer };
    const actors = { admin: await chatActorFor(admin), owner: await chatActorFor(owner), moderator: await chatActorFor(moderator), target: await chatActorFor(target), peer: await chatActorFor(peer) };
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [target.userId, "Combined Fictional Target"]);
    const room = await core.createTutorRoom(actors.owner, { name: "Combined member qualification", status: "active", visibility: "public", maxMembers: 8 });
    await core.addMember(actors.owner, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
    await core.joinRoom(actors.target, { roomId: room.id }); await core.joinRoom(actors.peer, { roomId: room.id });
    const ref = async (manager: Manager) => {
      const page = await management.listManagedMembers(actors[manager], { roomId: room.id, search: "Combined Fictional Target" });
      assert.equal(page.items.length, 1); return page.items[0].memberRef;
    };
    const row = async () => (await f.pool.query<{
      membershipStatus: string; membershipGeneration: string; version: string; joinedAt: string; historyStartSequence: string; lastReadSequence: string;
    }>(`SELECT "membershipStatus","membershipGeneration"::text,version::text,"joinedAt"::text,"historyStartSequence"::text,"lastReadSequence"::text
      FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`, [room.id, target.identityId])).rows[0];
    return { room, people, actors, ref, row };
  }
  type State = Awaited<ReturnType<typeof setup>>;
  async function membershipRequest(r: State, manager: Manager, action: ManagedMemberAction, authority?: RoomRestrictionAuthority) {
    const review = await management.reviewManagedMember(r.actors[manager], { roomId: r.room.id, memberRef: await r.ref(manager) });
    const capability = review.actions.find(value => value.action === action && (!authority || value.restrictionAuthority === authority));
    assert(capability, `Expected ${manager} ${action} membership capability.`);
    return { roomId: r.room.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId: randomUUID(), reasonCode: "administrative_correction", notes: "Fictional combined lifecycle evidence.", confirmed: true } as ManagedMemberActionInput };
  }
  const membership = async (r: State, manager: Manager, action: ManagedMemberAction, authority?: RoomRestrictionAuthority) =>
    management.actManagedMember(r.actors[manager], await membershipRequest(r, manager, action, authority));
  async function postingRequest(r: State, manager: Manager, action: PostingMuteAction, duration?: PostingMuteDuration, authority?: RoomRestrictionAuthority) {
    const review = await management.reviewManagedPostingMute(r.actors[manager], { roomId: r.room.id, memberRef: await r.ref(manager) });
    const capability = review.actions.find(value => value.action === action && (!authority || value.authority === authority));
    assert(capability, `Expected ${manager} ${action} posting capability.`);
    return { roomId: r.room.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId: randomUUID(), reasonCode: "administrative_correction", notes: "Fictional combined posting evidence.", confirmed: true, ...(duration ? { duration } : {}) } as ManagedPostingMuteInput };
  }
  const posting = async (r: State, manager: Manager, action: PostingMuteAction, duration?: PostingMuteDuration, authority?: RoomRestrictionAuthority) =>
    management.actManagedPostingMute(r.actors[manager], await postingRequest(r, manager, action, duration, authority));
  async function postingState(r: State, pool = f.pool) {
    const client = await pool.connect();
    try { return (await loadPostingMuteStates(client, r.room.id, [r.people.target.identityId])).get(r.people.target.identityId)!; }
    finally { client.release(); }
  }
  async function muteLayers(r: State, pool = f.pool) {
    const client = await pool.connect();
    try { return await loadPostingMuteLayers(client, r.room.id, r.people.target.identityId); }
    finally { client.release(); }
  }
  const receiptRows = async (r: State) => (await f.pool.query<{ action: string; authority: string; actorIdentityId: string; auditIds: string[] }>(
    'SELECT action,authority,"actorIdentityId","auditIds" FROM chat_room_member_moderation_operation WHERE "roomId"=$1 ORDER BY "createdAt",id', [r.room.id])).rows;
  async function waitForBlocked(gate: PoolClient, count: number) {
    const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await waitForChatCondition(async () => (await f.pool.query<{ count: number }>(`WITH RECURSIVE waiters AS (
      SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
      UNION SELECT activity.pid FROM pg_stat_activity activity JOIN waiters blocker ON blocker.pid=ANY(pg_blocking_pids(activity.pid))
      WHERE activity.datname=current_database() AND activity.pid<>$1
    ) SELECT count(DISTINCT pid)::int AS count FROM waiters`, [pid])).rows[0].count >= count,
    "The intended transactions did not reach the controlled database lock barrier.");
  }
  async function race<T, U>(r: State, first: () => Promise<T>, second: () => Promise<U>): Promise<readonly [Settled<T>, Settled<U>]> {
    const gate = await f.pool.connect(); let one: Promise<Settled<T>> | undefined, two: Promise<Settled<U>> | undefined;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM chat_room WHERE id=$1 FOR UPDATE', [r.room.id]);
      one = settled(first()); two = settled(second()); await waitForBlocked(gate, 2); await gate.query('COMMIT');
      return [await one, await two];
    } finally { await gate.query('ROLLBACK'); await one; await two; gate.release(); }
  }
  function oneCurrentWinner(values: readonly Settled<unknown>[]) {
    assert.equal(values.filter(value => value.status === "fulfilled").length, 1);
    const rejected = values.filter(value => value.status === "rejected"); assert.equal(rejected.length, 1);
    assert(rejected.every(value => value.status === "rejected" && conflict(value.reason)));
  }
  // A controlled future fixture deadline expires on the actual database clock;
  // production ownership/version guards and message checks remain enabled.
  async function expireMuteWithoutDisablingGuards(r: State) {
    assert.match(f.schema, /^chat_test_[a-f0-9]{32}$/);
    const deadlines = (await f.pool.query<{ expiresAt: string }>('UPDATE chat_room_posting_mute SET "expiresAt"=clock_timestamp()+interval \'1 second\' WHERE "roomId"=$1 AND "identityId"=$2 RETURNING "expiresAt"::text', [r.room.id, r.people.target.identityId])).rows.map(row => row.expiresAt);
    assert(deadlines.length > 0);
    await waitForChatCondition(async () => (await f.pool.query<{ expired: boolean }>('SELECT clock_timestamp()>=max(expiry::timestamptz) AS expired FROM unnest($1::text[]) AS deadlines(expiry)', [deadlines])).rows[0].expired,
      "The actual database clock did not reach the controlled future posting deadline.");
    assert.equal((await f.pool.query<{ enabled: string }>("SELECT tgenabled AS enabled FROM pg_trigger WHERE tgrelid='chat_room_posting_mute'::regclass AND tgname='chat_room_posting_mute_guard'")).rows[0].enabled, "O");
  }

  await t.test("platform and tutor creation compose dashboard, mute, removal, fresh admission and administrator intervention", async () => {
    const r = await setup(), platform = await core.createPlatformRoom(r.actors.admin, { name: "Independent platform qualification", status: "active", visibility: "public" });
    await core.joinRoom(r.actors.target, { roomId: platform.id }); await core.joinRoom(r.actors.peer, { roomId: platform.id });
    const privateConversation = await privateMessages.createConversation(r.actors.target, { tutorUserId: r.people.owner.userId, subject: "Independent fictional tuition", initialMessage: "A private conversation remains independent." });
    const otherShell = await history.openShell(r.actors.target, { roomId: platform.id }); let ordinal = 0;
    const independent = async () => {
      await history.send(r.actors.target, { roomId: platform.id, context: otherShell.context, body: `Unrelated contribution ${++ordinal}.`, clientMessageId: randomUUID() });
      await privateMessages.sendMessage(r.actors.target, { conversationId: privateConversation.conversation.id, body: `Independent private contribution ${ordinal}.`, clientMessageId: randomUUID() });
      assert((await privateMessages.listMessages(r.actors.target, { conversationId: privateConversation.conversation.id })).items.some(value => value.body === `Independent private contribution ${ordinal}.`));
    };
    const page = await management.listManagedMembers(r.actors.owner, { roomId: r.room.id, search: "combined", status: "active", role: "member" });
    assert.equal(page.items.length, 1); assert.equal(page.summary.total, 1);
    const detail = await management.getManagedMember(r.actors.owner, { roomId: r.room.id, memberRef: page.items[0].memberRef });
    assert.equal(detail.displayName, "Combined Fictional Target"); assert(!/"(?:protectedNotes|lastReadSequence|historyStartSequence|actorIdentityId|sessionId)":/.test(JSON.stringify(detail)));
    let shell = await history.openShell(r.actors.target, { roomId: r.room.id });
    const original = await history.send(r.actors.target, { roomId: r.room.id, context: shell.context, body: "Original admission contribution.", clientMessageId: randomUUID() });
    await independent(); await posting(r, "moderator", "mute", "15_minutes");
    const beforeMute = await r.row(), muted = await history.read(r.actors.target, { roomId: r.room.id, context: shell.context });
    assert.equal(muted.room.canSend, false); assert(muted.items.some(value => value.id === original.message.id));
    await assert.rejects(() => history.send(r.actors.target, { roomId: r.room.id, context: shell.context, body: "Cannot cross posting mute.", clientMessageId: randomUUID() }), denied);
    const owner = ownChatMembership(await core.getMembership(r.actors.owner, { roomId: r.room.id }));
    const incoming = await core.persistMessage(r.actors.owner, { roomId: r.room.id, expectedGeneration: owner.membershipGeneration, body: "Incoming during posting mute." });
    assert.equal((await unread.summary(r.actors.target, { roomIds: [r.room.id] })).rooms[0].count, "1");
    assert((await notifications.recipients([incoming.message.id], [r.people.target.userId])).length === 1);
    assert.equal((await r.row()).joinedAt, beforeMute.joinedAt); await independent();
    await posting(r, "owner", "revoke", undefined, "room_moderator");
    assert.equal((await history.read(r.actors.target, { roomId: r.room.id, context: shell.context })).room.canSend, true);
    await membership(r, "owner", "remove");
    await assert.rejects(() => history.read(r.actors.target, { roomId: r.room.id, context: shell.context }), denied);
    await assert.rejects(() => core.joinRoom(r.actors.target, { roomId: r.room.id }), denied); await independent();
    const removed = await r.row(); await membership(r, "owner", "reinstate", "room_owner");
    const restored = await r.row(); assert(BigInt(restored.membershipGeneration) > BigInt(removed.membershipGeneration)); assert.notEqual(restored.joinedAt, removed.joinedAt);
    shell = await history.openShell(r.actors.target, { roomId: r.room.id });
    const fresh = await history.read(r.actors.target, { roomId: r.room.id, context: shell.context }); assert(!fresh.items.some(value => value.id === original.message.id));
    await membership(r, "owner", "ban"); await independent();
    assert.equal((await invitations.getRoomRequestActions(r.actors.target, { roomIds: [r.room.id] }))[r.room.id]?.requestToken, undefined);
    assert.equal((await invitations.searchRecipients(r.actors.owner, { roomId: r.room.id, search: "Combined" })).items.length, 0);
    await assert.rejects(() => core.joinRoom(r.actors.target, { roomId: r.room.id }), denied);
    await membership(r, "admin", "reinstate", "room_owner"); assert.equal((await r.row()).membershipStatus, "active");
    await independent(); assert.equal((await f.pool.query<{ body: string }>('SELECT body FROM chat_room_message WHERE id=$1', [original.message.id])).rows[0].body, "Original admission contribution.");
    assert((await receiptRows(r)).some(value => value.authority === "platform_admin" && value.action === "reinstate"));
  });

  await t.test("posting expiry cannot lift an independent ban and reinstatement respects current remaining state", async () => {
    const r = await setup(); await posting(r, "moderator", "mute", "5_minutes"); await membership(r, "owner", "ban");
    const banned = await r.row(); await expireMuteWithoutDisablingGuards(r); assert.equal((await postingState(r)).muted, false);
    assert.deepEqual(await r.row(), banned); await assert.rejects(() => history.open(r.actors.target, { roomId: r.room.id }), denied);
    await assert.rejects(() => core.joinRoom(r.actors.target, { roomId: r.room.id }), denied);
    const layers = await core.getMembershipRestrictions(r.actors.admin, { roomId: r.room.id, userId: r.people.target.userId });
    assert.deepEqual(layers.filter(value => value.active).map(value => [value.authority, value.restrictionStatus]), [["room_owner", "banned"]]);
    await membership(r, "admin", "reinstate", "room_owner"); assert.equal((await history.open(r.actors.target, { roomId: r.room.id })).room.canSend, true);
    assert.equal((await receiptRows(r)).filter(value => value.action === "posting_mute_applied").length, 1, "Natural expiry must not fabricate another operation receipt.");
  });

  await t.test("retiring an imposing moderator preserves identity authority, mute enforcement and protected evidence", async () => {
    const r = await setup(); await posting(r, "moderator", "mute", "indefinite"); await membership(r, "moderator", "remove");
    const receipts = await receiptRows(r); await f.pool.query('DELETE FROM "user" WHERE id=$1', [r.people.moderator.userId]);
    assert.equal((await muteLayers(r))[0].imposedByIdentityId, r.people.moderator.identityId); assert.equal((await postingState(r)).muted, true);
    assert((await core.getMembershipRestrictions(r.actors.owner, { roomId: r.room.id, userId: r.people.target.userId })).some(value => value.authority === "room_moderator" && value.active));
    assert.deepEqual(await receiptRows(r), receipts); await assert.rejects(() => management.listManagedMembers(r.actors.moderator, { roomId: r.room.id }), denied);
    await membership(r, "owner", "reinstate", "room_moderator");
    const read = await history.open(r.actors.target, { roomId: r.room.id }); assert.equal(read.room.canSend, false); assert.equal(read.room.postingMute?.muted, true);
    await posting(r, "owner", "revoke", undefined, "room_moderator"); assert.equal((await history.open(r.actors.target, { roomId: r.room.id })).room.canSend, true);
  });

  await t.test("repeated application connection cycles retain active mutes, bans and historical evidence", async () => {
    const r = await setup(); await posting(r, "owner", "mute", "indefinite"); await membership(r, "owner", "ban");
    const evidence = await receiptRows(r), banned = await r.row();
    for (let cycle = 0; cycle < 3; cycle++) {
      const pool = new Pool({ connectionString: f.connectionString, max: 2, application_name: `qualification_restart_${randomUUID()}` });
      try {
        const repository = createRoomMessageRepository(pool, { secret }); assert.equal((await postingState(r, pool)).muted, true);
        await assert.rejects(() => repository.open(r.actors.target, { roomId: r.room.id }), denied);
        assert.equal((await createMemberManagementRepository(pool, { cursorSecret: secret, postingMutesEnabled: true }).reviewManagedPostingMute(r.actors.owner, { roomId: r.room.id, memberRef: await r.ref("owner") })).postingMute.muted, true);
      } finally { await pool.end(); }
      assert.equal(pool.totalCount, 0); assert.equal(pool.idleCount, 0); assert.equal(pool.waitingCount, 0);
    }
    assert.deepEqual(await r.row(), banned); assert.deepEqual(await receiptRows(r), evidence);
  });

  await t.test("two current managers banning one admission linearise to one committed action", async () => {
    const r = await setup(), owner = await membershipRequest(r, "owner", "ban"), moderator = await membershipRequest(r, "moderator", "ban");
    const values = await race(r, () => management.actManagedMember(r.actors.owner, owner), () => management.actManagedMember(r.actors.moderator, moderator));
    oneCurrentWinner(values); assert.equal((await r.row()).membershipStatus, "banned"); assert.equal((await receiptRows(r)).length, 1);
    assert.equal((await core.getMembershipRestrictions(r.actors.admin, { roomId: r.room.id, userId: r.people.target.userId })).filter(value => value.active).length, 1);
  });

  await t.test("two managers clearing the same last layer produce one fresh admission and one conflict", async () => {
    const r = await setup(); await membership(r, "moderator", "remove"); const before = await r.row();
    const owner = await membershipRequest(r, "owner", "reinstate", "room_moderator"), admin = await membershipRequest(r, "admin", "reinstate", "room_moderator");
    oneCurrentWinner(await race(r, () => management.actManagedMember(r.actors.owner, owner), () => management.actManagedMember(r.actors.admin, admin)));
    const after = await r.row(); assert.equal(after.membershipStatus, "active"); assert.equal(BigInt(after.membershipGeneration), BigInt(before.membershipGeneration) + BigInt(1));
    assert.notEqual(after.joinedAt, before.joinedAt); assert.equal((await receiptRows(r)).length, 2);
  });

  await t.test("two simultaneous explicit mute extensions retain one current version and one receipt", async () => {
    const r = await setup(); await posting(r, "owner", "mute", "5_minutes");
    const first = await postingRequest(r, "owner", "extend", "15_minutes"), second = await postingRequest(r, "owner", "extend", "1_hour");
    oneCurrentWinner(await race(r, () => management.actManagedPostingMute(r.actors.owner, first), () => management.actManagedPostingMute(r.actors.owner, second)));
    assert.equal((await muteLayers(r))[0].version, "1"); assert.equal((await postingState(r)).muted, true);
    assert.deepEqual((await receiptRows(r)).map(value => value.action), ["posting_mute_applied", "posting_mute_extended"]);
  });

  await t.test("a ban competing with reinstatement has one linearised current result and no mass-clear", async () => {
    const r = await setup(); await membership(r, "moderator", "remove");
    const ban = await membershipRequest(r, "owner", "ban"), restore = await membershipRequest(r, "admin", "reinstate", "room_moderator");
    const values = await race(r, () => management.actManagedMember(r.actors.owner, ban), () => management.actManagedMember(r.actors.admin, restore)); oneCurrentWinner(values);
    const current = await r.row(), layers = await core.getMembershipRestrictions(r.actors.admin, { roomId: r.room.id, userId: r.people.target.userId });
    if (values[0].status === "fulfilled") { assert.equal(current.membershipStatus, "banned"); assert(layers.some(value => value.authority === "room_owner" && value.active)); }
    else { assert.equal(current.membershipStatus, "active"); assert(layers.every(value => !value.active)); }
    assert.equal((await receiptRows(r)).length, 2);
  });

  await t.test("removal concurrent with message insertion never acknowledges a send after withdrawal", async () => {
    const r = await setup(), shell = await history.openShell(r.actors.target, { roomId: r.room.id }), removal = await membershipRequest(r, "owner", "remove");
    const values = await race(r, () => management.actManagedMember(r.actors.owner, removal), () => history.send(r.actors.target, { roomId: r.room.id, context: shell.context, body: "Concurrent removal qualification message.", clientMessageId: randomUUID() }));
    assert.equal(values[0].status, "fulfilled"); assert.equal((await r.row()).membershipStatus, "removed");
    if (values[1].status === "fulfilled") assert.equal((await f.pool.query<{ ordered: boolean }>(`SELECT message."createdAt"<=restriction."imposedAt" AS ordered
      FROM chat_room_message message JOIN chat_room_restriction restriction ON restriction."roomId"=message."roomId" AND restriction."identityId"=message."senderIdentityId"
      WHERE message.id=$1 AND restriction.authority='room_owner'`, [values[1].value.message.id])).rows[0].ordered, true);
    else assert(denied(values[1].reason));
    await assert.rejects(() => history.send(r.actors.target, { roomId: r.room.id, context: shell.context, body: "A later withdrawn send.", clientMessageId: randomUUID() }), denied);
  });

  await t.test("moderator role withdrawal committed ahead of a pending action rejects the captured capability", async () => {
    const r = await setup(), prepared = await membershipRequest(r, "moderator", "ban"); let pending: Promise<Settled<unknown>> | undefined;
    await withChatRoomTransaction(f.pool, r.actors.owner, { roomId: r.room.id, write: true, targetUserIds: [r.people.moderator.userId] }, async tx => {
      pending = settled(management.actManagedMember(r.actors.moderator, prepared)); await waitForBlocked(tx.client, 1);
      const member = await loadMember(tx.client, r.room.id, r.people.moderator.identityId); assert(member);
      await changeMembershipInTransaction(tx, { roomId: r.room.id, userId: r.people.moderator.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipRole: "member" });
    });
    const result = await pending!; assert(result.status === "rejected" && denied(result.reason)); assert.equal((await r.row()).membershipStatus, "active"); assert.equal((await receiptRows(r)).length, 0);
  });

  await t.test("target retirement ahead of a pending posting action preserves old evidence and rejects new mutation", async () => {
    const r = await setup(); await posting(r, "moderator", "mute", "indefinite");
    const before = await receiptRows(r), prepared = await postingRequest(r, "owner", "mute", "1_hour"), gate = await f.pool.connect();
    let pending: Promise<Settled<unknown>> | undefined;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [r.people.target.userId]);
      pending = settled(management.actManagedPostingMute(r.actors.owner, prepared)); await waitForBlocked(gate, 1);
      await gate.query('DELETE FROM "user" WHERE id=$1', [r.people.target.userId]); await gate.query('COMMIT');
      const result = await pending; assert(result.status === "rejected" && denied(result.reason));
    } finally { await gate.query('ROLLBACK'); await pending; gate.release(); }
    assert.deepEqual(await receiptRows(r), before); assert.deepEqual((await muteLayers(r)).map(value => value.authority), ["room_moderator"]);
    assert.equal((await f.pool.query<{ userId: string | null }>('SELECT "userId" FROM messaging_identity WHERE id=$1', [r.people.target.identityId])).rows[0].userId, null);
  });

  await t.test("room suspension committed while reinstatement waits retains all restriction and receipt state", async () => {
    const r = await setup(); await membership(r, "owner", "remove"); const prepared = await membershipRequest(r, "owner", "reinstate", "room_owner"), before = await r.row(), receipts = await receiptRows(r);
    let pending: Promise<Settled<unknown>> | undefined;
    await withChatRoomTransaction(f.pool, r.actors.admin, { roomId: r.room.id, write: true }, async tx => {
      pending = settled(management.actManagedMember(r.actors.owner, prepared)); await waitForBlocked(tx.client, 1);
      await changeRoomStatusInTransaction(tx, { roomId: r.room.id, expectedVersion: tx.context.room!.version, status: "suspended" });
    });
    const result = await pending!; assert(result.status === "rejected" && denied(result.reason)); assert.deepEqual(await r.row(), before); assert.deepEqual(await receiptRows(r), receipts);
  });

  await t.test("a rolled-back protected receipt publishes neither its targeted posting event nor partial audit", async () => {
    const r = await setup(), prepared = await postingRequest(r, "owner", "mute", "5_minutes"), listener = await f.pool.connect(), received: string[] = [];
    const markerChannel = `qualification_${randomUUID().replaceAll("-", "")}`, receive = (event: { payload?: string }) => { if (event.payload) received.push(event.payload); };
    const beforeAudit = (await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    await f.pool.query(`CREATE FUNCTION qualification_reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Controlled qualification receipt rollback.'; END $$;
      CREATE TRIGGER zz_qualification_reject_receipt BEFORE INSERT ON chat_room_member_moderation_operation FOR EACH ROW EXECUTE FUNCTION qualification_reject_receipt()`);
    try {
      listener.on("notification", receive); await listener.query(`LISTEN tutorseekers_realtime; LISTEN ${markerChannel}`);
      await assert.rejects(() => management.actManagedPostingMute(r.actors.owner, prepared), conflict);
      const marker = randomUUID(); await f.pool.query('SELECT pg_notify($1,$2)', [markerChannel, marker]); await waitForChatCondition(() => received.includes(marker), "The rollback notification fence marker did not arrive.");
      assert(received.filter(value => value !== marker).every(value => { const event = JSON.parse(value); return event.roomId !== r.room.id; }));
      assert.equal((await postingState(r)).muted, false); assert.equal((await receiptRows(r)).length, 0);
      assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count, beforeAudit);
    } finally {
      await listener.query('UNLISTEN *'); listener.off("notification", receive); listener.release();
      await f.pool.query('DROP TRIGGER zz_qualification_reject_receipt ON chat_room_member_moderation_operation; DROP FUNCTION qualification_reject_receipt()');
    }
  });
});
