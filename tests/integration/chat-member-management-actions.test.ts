import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ManagedMemberAction, ManagedMemberActionInput } from "../../shared/chat-room-member-management";
import { roomPresenceDisplayName } from "../../shared/room-occupancy";
import { createMemberManagementRepository } from "../../src/lib/chat-rooms/member-management-repository";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";
import { createRoomUnreadRepository } from "../../src/lib/chat-rooms/unread-repository";
import { createRoomGroupNotificationStore } from "../../realtime/src/notifications/room-group-store";
import { ChatRoomError, type RoomRestrictionAuthority } from "../../src/lib/chat-rooms/types";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, waitForChatCondition } from "../chat-test-helpers";

const secret = "isolated-member-action-fixture-authentication-secret";
const denied = (error: unknown) => error instanceof ChatRoomError
  && error.message === "The chat room operation could not be completed."
  && (["NOT_AUTHORIZED", "AUTHENTICATION_REQUIRED", "INVALID_INPUT", "CONFLICT", "CAPACITY_EXCEEDED"].includes(error.code)
    || error.code === "UNAVAILABLE" && ["MEMBERSHIP_RESTRICTED", "ROOM_UNAVAILABLE", "AGE_NOT_CONFIRMED"].includes(error.reason ?? ""));
const conflict = (error: unknown) => error instanceof ChatRoomError && error.code === "CONFLICT";
type Manager = "admin" | "owner" | "moderator";

test("TS-CHAT-015B protected membership actions preserve canonical authority, admissions, reasons and atomicity", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool);
  const management = createMemberManagementRepository(f.pool, { cursorSecret: secret });
  const history = createRoomMessageRepository(f.pool, { secret }), unread = createRoomUnreadRepository(f.pool, { secret });
  const notifications = createRoomGroupNotificationStore(f.pool);
  async function setup(maxMembers = 8, targetModerator = false) {
    const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
    const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
    const moderator = await seedChatMember(f.pool), target = await seedChatMember(f.pool), peer = await seedChatMember(f.pool);
    const people = { admin, owner, moderator, target, peer };
    const actors = { admin: await chatActorFor(admin), owner: await chatActorFor(owner), moderator: await chatActorFor(moderator), target: await chatActorFor(target), peer: await chatActorFor(peer) };
    const targetName = "Fictional Action Target";
    assert.equal(roomPresenceDisplayName(targetName), targetName, "The fixture search must use the approved display projection.");
    await f.pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [target.userId, targetName]);
    const room = await core.createTutorRoom(actors.owner, { name: "Isolated membership action room", status: "active", visibility: "public", maxMembers });
    await core.addMember(actors.owner, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
    await core.addMember(actors.owner, { roomId: room.id, userId: target.userId, membershipRole: targetModerator ? "moderator" : "member" });
    await core.joinRoom(actors.peer, { roomId: room.id });
    const current = () => core.getMembershipForManagement(actors.admin, { roomId: room.id, userId: target.userId });
    const layers = async () => (await f.pool.query<{ authority: RoomRestrictionAuthority; restrictionStatus: string; active: boolean; version: string }>('SELECT authority,"restrictionStatus",active,version::text FROM chat_room_restriction WHERE "roomId"=$1 AND "identityId"=$2 ORDER BY authority', [room.id, target.identityId])).rows;
    const ref = async (actor: Manager = "owner") => {
      const page = await management.listManagedMembers(actors[actor], { roomId: room.id, search: targetName });
      assert.equal(page.items.length, 1); return page.items[0].memberRef;
    };
    const review = async (actor: Manager = "owner") => management.reviewManagedMember(actors[actor], { roomId: room.id, memberRef: await ref(actor) });
    return { room, people, actors, targetName, current, layers, ref, review };
  }
  type State = Awaited<ReturnType<typeof setup>>;
  async function prepare(r: State, actor: Manager, action: ManagedMemberAction, authority?: RoomRestrictionAuthority) {
    const review = await r.review(actor), capability = review.actions.find(value => value.action === action && (!authority || value.restrictionAuthority === authority));
    assert(capability, `Expected authorized ${actor} ${action} capability.`);
    return { roomId: r.room.id, memberRef: review.detail.memberRef, input: { token: capability.token, clientActionId: randomUUID(), reasonCode: "administrative_correction", notes: "Fictional protected reason detail.", confirmed: true } as ManagedMemberActionInput };
  }
  const act = async (r: State, actor: Manager, action: ManagedMemberAction, authority?: RoomRestrictionAuthority) => management.actManagedMember(r.actors[actor], await prepare(r, actor, action, authority));
  for (const actor of ["admin", "owner", "moderator"] as const) await t.test(`${actor} applies applicable remove, restrict and ban without private transport disclosure`, async () => {
    for (const [action, status] of [["remove", "removed"], ["restrict", "restricted"], ["ban", "banned"]] as const) {
      const r = await setup(), before = await r.current(), result = await act(r, actor, action);
      assert.equal(result.outcome, status); assert.equal(result.idempotent, false); assert.equal((await r.current()).membershipStatus, status);
      assert(BigInt((await r.current()).membershipGeneration) > BigInt(before.membershipGeneration));
      const active = (await r.layers()).filter(layer => layer.active);
      assert.equal(active.length, 1); assert.equal(active[0].restrictionStatus, status);
      assert.equal(active[0].authority, actor === "admin" ? "platform_admin" : actor === "owner" ? "room_owner" : "room_moderator");
      assert(!/Fictional protected reason|imposedByIdentityId|lastReadSequence|historyStartSequence|sessionId/.test(JSON.stringify(result)));
      await assert.rejects(async () => core.joinRoom(r.actors.target, { roomId: r.room.id }), denied);
    }
  });
  await t.test("self, peer moderators, protected owners, ordinary members and unrelated rooms cannot be moderated", async () => {
    const r = await setup(8, true);
    assert.deepEqual((await r.review("moderator")).actions, []);
    const modSelf = (await management.listManagedMembers(r.actors.moderator, { roomId: r.room.id, role: "moderator" })).items;
    assert(modSelf.length > 0);
    for (const row of modSelf) assert.deepEqual((await management.reviewManagedMember(r.actors.moderator, { roomId: r.room.id, memberRef: row.memberRef })).actions, []);
    const own = (await management.listManagedMembers(r.actors.owner, { roomId: r.room.id, role: "owner" })).items[0];
    assert(own); assert.deepEqual((await management.reviewManagedMember(r.actors.owner, { roomId: r.room.id, memberRef: own.memberRef })).actions, []);
    await assert.rejects(async () => management.reviewManagedMember(r.actors.target, { roomId: r.room.id, memberRef: await r.ref() }), denied);
    const otherOwner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), otherActor = await chatActorFor(otherOwner);
    const otherRoom = await core.createTutorRoom(otherActor, { name: "Unrelated private action room", status: "active", visibility: "private" });
    const prepared = await prepare(r, "owner", "remove");
    await assert.rejects(async () => management.actManagedMember(otherActor, prepared), denied);
    await assert.rejects(async () => management.actManagedMember(r.actors.owner, { ...prepared, roomId: otherRoom.id }), denied);
    assert.equal((await r.current()).membershipStatus, "active");
  });
  await t.test("concurrent identical requests commit exactly one receipt, action and canonical audit cohort", async () => {
    const r = await setup(), prepared = await prepare(r, "owner", "ban");
    const before = (await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    const results = await Promise.all([management.actManagedMember(r.actors.owner, prepared), management.actManagedMember(r.actors.owner, prepared)]);
    assert.deepEqual(results.map(value => value.idempotent).sort(), [false, true]); assert.equal((await r.current()).membershipStatus, "banned");
    const after = (await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    const replay = await management.actManagedMember(r.actors.owner, prepared); assert.equal(replay.idempotent, true);
    assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count, after);
    assert(after > before); assert.equal((await r.layers()).filter(layer => layer.active).length, 1);
  });
  await t.test("individual clears preserve independent authority layers and effective severity", async () => {
    const r = await setup();
    await act(r, "moderator", "ban"); await act(r, "owner", "restrict"); await act(r, "admin", "remove");
    assert.equal((await r.current()).membershipStatus, "banned"); assert.equal((await r.layers()).filter(value => value.active).length, 3);
    const lower = await r.review("moderator"); assert.deepEqual(lower.actions, []); assert(lower.detail.higherAuthorityRestriction);
    assert.deepEqual(lower.detail.restrictions.map(value => value.authority), ["room_moderator"]);
    const first = await act(r, "admin", "clear", "platform_admin");
    assert.equal(first.outcome, "cleared"); assert.equal(first.remainingRestrictions, true); assert.equal((await r.current()).membershipStatus, "banned");
    await act(r, "owner", "clear", "room_owner"); assert.equal((await r.current()).membershipStatus, "banned");
    const restored = await act(r, "owner", "reinstate", "room_moderator");
    assert.equal(restored.outcome, "reinstated"); assert.equal(restored.remainingRestrictions, false); assert.equal((await r.current()).membershipStatus, "active");
    assert.equal((await r.layers()).filter(value => value.active).length, 0); assert.equal((await r.layers()).length, 3);
  });
  await t.test("conflicting requests and stale restriction or admission tokens cannot modify newer membership", async () => {
    const r = await setup(), owner = await prepare(r, "owner", "remove"), moderator = await prepare(r, "moderator", "ban");
    const concurrent = await Promise.allSettled([management.actManagedMember(r.actors.owner, owner), management.actManagedMember(r.actors.moderator, moderator)]);
    assert.equal(concurrent.filter(value => value.status === "fulfilled").length, 1);
    assert.equal(concurrent.filter(value => value.status === "rejected").length, 1);
    const stale = await prepare(r, "admin", "reinstate");
    const current = await r.current();
    await core.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.people.target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "banned" });
    await assert.rejects(async () => management.actManagedMember(r.actors.admin, stale), conflict);
    const another = await setup(), old = await prepare(another, "owner", "remove");
    const original = await another.current(); await core.leaveRoom(another.actors.target, { roomId: another.room.id, expectedGeneration: original.membershipGeneration, expectedVersion: original.version });
    const departed = await another.current(); await core.joinRoom(another.actors.target, { roomId: another.room.id, expectedGeneration: departed.membershipGeneration });
    await assert.rejects(async () => management.actManagedMember(another.actors.owner, old), conflict);
    assert.equal((await another.current()).membershipStatus, "active");
  });
  await t.test("reinstatement rechecks capacity, target eligibility and current room suspension", async () => {
    const r = await setup(4); await act(r, "owner", "remove"); const prepared = await prepare(r, "admin", "reinstate");
    const filler = await seedChatMember(f.pool); await core.addMember(r.actors.owner, { roomId: r.room.id, userId: filler.userId });
    await assert.rejects(async () => management.actManagedMember(r.actors.admin, prepared), denied);
    assert.equal((await r.current()).membershipStatus, "removed");
    const eligible = await setup(); await act(eligible, "owner", "ban"); const restore = await prepare(eligible, "admin", "reinstate");
    await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'under_18\' WHERE "userId"=$1', [eligible.people.target.userId]);
    await assert.rejects(async () => management.actManagedMember(eligible.actors.admin, restore), denied);
    await f.pool.query('UPDATE messaging_profile SET "ageCategory"=\'adult\' WHERE "userId"=$1', [eligible.people.target.userId]);
    const room = await core.getRoom(eligible.actors.admin, { roomId: eligible.room.id });
    assert(room); await core.changeRoomStatus(eligible.actors.admin, { roomId: eligible.room.id, expectedVersion: room.version, status: "suspended" });
    await assert.rejects(async () => management.actManagedMember(eligible.actors.admin, restore), denied);
    assert.equal((await eligible.current()).membershipStatus, "banned");
  });
  await t.test("final reinstatement creates a fresh ordinary admission without previous history or moderator powers", async () => {
    const r = await setup(8, true), old = ownChatMembership(await core.getMembership(r.actors.target, { roomId: r.room.id }));
    const message = await core.persistMessage(r.actors.target, { roomId: r.room.id, expectedGeneration: old.membershipGeneration, body: "Immutable original from an earlier admission." });
    await act(r, "owner", "remove");
    const owner = ownChatMembership(await core.getMembership(r.actors.owner, { roomId: r.room.id }));
    await core.persistMessage(r.actors.owner, { roomId: r.room.id, expectedGeneration: owner.membershipGeneration, body: "Created while the target could not participate." });
    const restored = await act(r, "owner", "reinstate"); assert.equal(restored.outcome, "reinstated");
    const fresh = ownChatMembership(await core.getMembership(r.actors.target, { roomId: r.room.id }));
    assert.equal(fresh.membershipRole, "member"); assert(BigInt(fresh.membershipGeneration) > BigInt(old.membershipGeneration));
    assert.notEqual(fresh.joinedAt, old.joinedAt); assert(BigInt(fresh.historyStartSequence) > BigInt(message.message.messageSequence));
    const shell = await history.openShell(r.actors.target, { roomId: r.room.id });
    assert.deepEqual((await history.read(r.actors.target, { roomId: r.room.id, context: shell.context })).items, []);
    const original = (await f.pool.query<{ body: string }>('SELECT body FROM chat_room_message WHERE id=$1', [message.message.id])).rows[0];
    assert.equal(original.body, "Immutable original from an earlier admission.");
  });
  await t.test("current sessions and manager membership remain authoritative after a confirmation token is issued", async () => {
    const r = await setup(), prepared = await prepare(r, "moderator", "remove");
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()-interval \'1 second\' WHERE id=$1', [r.people.moderator.sessionId]);
    await assert.rejects(async () => management.actManagedMember(r.actors.moderator, prepared), denied);
    await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [r.people.moderator.sessionId]);
    const current = await core.getMembershipForManagement(r.actors.admin, { roomId: r.room.id, userId: r.people.moderator.userId });
    await core.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.people.moderator.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "member" });
    await assert.rejects(async () => management.actManagedMember(r.actors.moderator, prepared), denied);
    const ownerPrepared = await prepare(r, "owner", "remove");
    await f.pool.query('DELETE FROM session WHERE id=$1', [r.people.owner.sessionId]);
    await assert.rejects(async () => management.actManagedMember(r.actors.owner, ownerPrepared), denied);
    assert.equal((await r.current()).membershipStatus, "active");
  });
  await t.test("safeguarding reason discovery is administrator-only and required Other notes cannot be bypassed", async () => {
    const r = await setup(), owner = await r.review("owner"), moderator = await r.review("moderator"), admin = await r.review("admin");
    assert(!owner.reasonCodes.includes("safeguarding_concern")); assert(!moderator.reasonCodes.includes("safeguarding_concern")); assert(admin.reasonCodes.includes("safeguarding_concern"));
    const prepared = await prepare(r, "owner", "remove");
    for (const input of [{ ...prepared.input, reasonCode: "other" as const, notes: " " }, { ...prepared.input, notes: "x".repeat(2001) }, { ...prepared.input, reasonCode: "safeguarding_concern" as const }]) {
      await assert.rejects(async () => management.actManagedMember(r.actors.owner, { ...prepared, input }), denied);
    }
    assert.equal((await r.current()).membershipStatus, "active");
    const accepted = await management.actManagedMember(r.actors.owner, { ...prepared, input: { ...prepared.input, reasonCode: "other", notes: "A protected fictional Other explanation." } });
    assert.equal(accepted.outcome, "removed"); assert(!JSON.stringify(accepted).includes("protected fictional"));
  });
  await t.test("protected reason receipt links the existing append-only canonical audit without copying notes into metadata", async () => {
    const r = await setup(), prepared = await prepare(r, "owner", "ban"); await management.actManagedMember(r.actors.owner, prepared);
    const rows = (await f.pool.query<{ id: string; actorIdentityId: string; targetIdentityId: string; authority: string; reasonCode: string; protectedNotes: string; auditIds: string[]; createdAt: Date }>('SELECT id,"actorIdentityId","targetIdentityId",authority,"reasonCode","protectedNotes","auditIds","createdAt" FROM chat_room_member_moderation_operation WHERE "roomId"=$1', [r.room.id])).rows;
    assert.equal(rows.length, 1); const operation = rows[0];
    assert.equal(operation.actorIdentityId, r.people.owner.identityId); assert.equal(operation.targetIdentityId, r.people.target.identityId);
    assert.equal(operation.authority, "room_owner"); assert.equal(operation.reasonCode, "administrative_correction"); assert.equal(operation.protectedNotes, prepared.input.notes);
    assert(operation.auditIds.length > 0); assert(Number.isFinite(new Date(operation.createdAt).getTime()));
    const audit = (await f.pool.query<{ actorIdentityId: string; targetIdentityId: string; metadata: unknown }>('SELECT "actorIdentityId","targetIdentityId",metadata FROM chat_room_audit_event WHERE id=ANY($1::uuid[])', [operation.auditIds])).rows;
    assert.equal(audit.length, operation.auditIds.length); assert(audit.every(value => value.actorIdentityId === operation.actorIdentityId && value.targetIdentityId === operation.targetIdentityId));
    assert(!JSON.stringify(audit).includes(prepared.input.notes!));
    await assert.rejects(async () => f.pool.query('UPDATE chat_room_member_moderation_operation SET "protectedNotes"=\'changed\' WHERE id=$1', [operation.id]));
    await assert.rejects(async () => f.pool.query('DELETE FROM chat_room_member_moderation_operation WHERE id=$1', [operation.id]));
  });
  await t.test("retired targets expose only canonical deleted-member removal and cannot use a captured ban", async () => {
    const r = await setup(), oldBan = await prepare(r, "owner", "ban");
    await f.pool.query('DELETE FROM "user" WHERE id=$1', [r.people.target.userId]);
    await assert.rejects(async () => management.actManagedMember(r.actors.owner, oldBan), denied);
    const page = await management.listManagedMembers(r.actors.owner, { roomId: r.room.id, search: "Former member" }); assert.equal(page.items.length, 1);
    const review = await management.reviewManagedMember(r.actors.owner, { roomId: r.room.id, memberRef: page.items[0].memberRef });
    assert.deepEqual(review.actions.map(value => value.action), ["remove"]);
    const removed = await management.actManagedMember(r.actors.owner, { roomId: r.room.id, memberRef: review.detail.memberRef,
      input: { token: review.actions[0].token, clientActionId: randomUUID(), reasonCode: "administrative_correction", confirmed: true } });
    assert.equal(removed.outcome, "removed");
    assert.equal((await f.pool.query<{ status: string }>('SELECT "membershipStatus" AS status FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [r.room.id, r.people.target.identityId])).rows[0].status, "removed");
  });
  for (const table of ["chat_room_audit_event", "chat_room_member_moderation_operation"] as const) await t.test(`failed mandatory ${table} write rolls back membership, layers, receipt and audit`, async () => {
    const r = await setup(), prepared = await prepare(r, "owner", "remove"), before = await r.current();
    const count = async () => (await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    const beforeAudit = await count();
    await f.pool.query(`CREATE FUNCTION qa_member_action_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Controlled mandatory audit failure.'; END $$;
      CREATE TRIGGER zz_qa_member_action_reject BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION qa_member_action_reject()`);
    try { await assert.rejects(async () => management.actManagedMember(r.actors.owner, prepared), denied); }
    finally { await f.pool.query(`DROP TRIGGER zz_qa_member_action_reject ON ${table}; DROP FUNCTION qa_member_action_reject()`); }
    assert.deepEqual(await r.current(), before); assert.equal((await r.layers()).length, 0); assert.equal(await count(), beforeAudit);
    assert.equal((await f.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member_moderation_operation WHERE "roomId"=$1', [r.room.id])).rows[0].count, 0);
  });
  await t.test("committed removal uses exact subject invalidation and revokes history, sending, unread and group alerts without affecting peers", async () => {
    const r = await setup(), before = ownChatMembership(await core.getMembership(r.actors.target, { roomId: r.room.id }));
    const shell = await history.openShell(r.actors.target, { roomId: r.room.id });
    const peerShell = await history.openShell(r.actors.peer, { roomId: r.room.id });
    const other = await core.createTutorRoom(r.actors.owner, { name: "Independent unaffected membership room", status: "active", visibility: "public" });
    await core.joinRoom(r.actors.target, { roomId: other.id });
    const otherShell = await history.openShell(r.actors.target, { roomId: other.id });
    const owner = ownChatMembership(await core.getMembership(r.actors.owner, { roomId: r.room.id }));
    const original = await core.persistMessage(r.actors.owner, { roomId: r.room.id, expectedGeneration: owner.membershipGeneration, body: "Retained message before removal." });
    assert.equal((await notifications.recipients([original.message.id], [r.people.target.userId, r.people.peer.userId])).length, 2);
    const listener = await f.pool.connect(), signals: string[] = [];
    const receive = (event: { payload?: string }) => { if (event.payload) signals.push(event.payload); };
    try {
      listener.on("notification", receive); await listener.query("LISTEN tutorseekers_realtime");
      await act(r, "owner", "remove");
      await waitForChatCondition(() => signals.some(value => { const event = JSON.parse(value); return event.type === "chat.room.membership_changed" && event.roomId === r.room.id && event.userId === r.people.target.userId; }), "Committed removal did not publish its exact affected membership subject.");
      const membership = signals.map(value => JSON.parse(value)).filter(value => value.roomId === r.room.id);
      assert(membership.length > 0); assert(membership.every(value => value.type === "chat.room.membership_changed" && value.userId === r.people.target.userId));
      assert(!signals.join().includes("Fictional protected reason"));
    } finally { await listener.query("UNLISTEN *"); listener.off("notification", receive); listener.release(); }
    await assert.rejects(async () => history.read(r.actors.target, { roomId: r.room.id, context: shell.context }), denied);
    await assert.rejects(async () => core.persistMessage(r.actors.target, { roomId: r.room.id, expectedGeneration: before.membershipGeneration, body: "Must not be accepted." }), denied);
    const message = await core.persistMessage(r.actors.owner, { roomId: r.room.id, expectedGeneration: owner.membershipGeneration, body: "Fresh contribution after removal." });
    const recipients = await notifications.recipients([message.message.id], [r.people.target.userId, r.people.peer.userId]);
    assert.deepEqual(recipients.map(value => value.userId), [r.people.peer.userId]);
    const summary = await unread.summary(r.actors.target, { roomIds: [r.room.id, other.id] });
    assert(!summary.rooms.some(value => value.roomId === r.room.id));
    assert((await history.read(r.actors.peer, { roomId: r.room.id, context: peerShell.context })).items.some(value => value.id === message.message.id));
    assert.equal((await history.read(r.actors.target, { roomId: other.id, context: otherShell.context })).room.id, other.id);
    assert.equal((await f.pool.query<{ body: string }>('SELECT body FROM chat_room_message WHERE id=$1', [original.message.id])).rows[0].body, "Retained message before removal.");
  });
});
