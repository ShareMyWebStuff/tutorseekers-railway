import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRoomInvitationRepository } from "../../src/lib/chat-rooms/invitation-repository.js";
import { createRoomWorkflowTokenCodec } from "../../src/lib/chat-rooms/invitation-token.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { createRoomDirectoryRepository } from "../../src/lib/chat-rooms/directory-repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { ChatRoomError, type CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { chatActorFor, chatFixture, ownChatMembership, seedChatMember, rejectedChatTransaction } from "../chat-test-helpers.js";

const secret = "room-admission-integration-disposable-secret-32";
const failed = (code?: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && (!code || error.code === code);
const config = (name: string, extra: Partial<CreateRoomInput> = {}): CreateRoomInput => ({ name, status: "active", visibility: "approval_required", ...extra });

test("applications and invitations require consent, current authority, original membership fences and atomic audits", { timeout: 180_000 }, async t => {
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool), repository = createRoomInvitationRepository(f.pool, { secret });
  const directory = createRoomDirectoryRepository(f.pool, { cursorSecret: secret }), codec = createRoomWorkflowTokenCodec(secret);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), peer = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const student = await seedChatMember(f.pool), stranger = await seedChatMember(f.pool), admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const o = await chatActorFor(owner), p = await chatActorFor(peer), s = await chatActorFor(student), other = await chatActorFor(stranger), a = await chatActorFor(admin);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Approved Applicant", student.userId]);
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Unrelated Stranger", stranger.userId]);
  await createMessagingRepository(f.pool).createConversation(s, { tutorUserId: owner.userId, subject: "Existing authorised relationship", initialMessage: "Disposable direct conversation" });
  const create = (name: string, extra: Partial<CreateRoomInput> = {}) => core.createTutorRoom(o, config(name, extra));
  const request = async (actor: typeof s, roomId: string) => { const token = (await repository.getRoomRequestActions(actor, { roomIds: [roomId] }))[roomId]?.requestToken; assert(token); return { token, result: await repository.mutate(actor, { roomId, action: "request", token }) }; };
  const requestRow = async (roomId: string) => { const row = (await repository.listRoomRequests(o, { roomId })).items.find(item => item.status === "pending"); assert(row); return row; };
  const invite = async (roomId: string) => { const item = (await repository.searchRecipients(o, { roomId, search: "Approved" })).items[0]; assert(item); return { token: item.inviteToken, result: await repository.mutate(o, { roomId, action: "invite", token: item.inviteToken }) }; };
  const received = async (roomId: string) => { const row = (await repository.listMyInvitations(s)).items.find(item => item.roomId === roomId && item.status === "pending"); assert(row); return row; };
  const member = async (roomId: string, identityId = student.identityId) => (await f.pool.query('SELECT "membershipStatus","membershipRole","membershipGeneration"::text,version::text,"historyStartSequence"::text,"lastReadSequence"::text FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [roomId, identityId])).rows[0];
  const auditCount = async (roomId: string) => (await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [roomId])).rows[0].count;

  await t.test("request creates only pending consent and duplicate submission adds neither membership nor audit", async () => {
    const room = await create("Request consent"); const issued = await request(s, room.id); assert.equal(issued.result.status, "pending");
    const before = await auditCount(room.id); assert.equal((await repository.mutate(s, { roomId: room.id, action: "request", token: issued.token })).idempotent, true); assert.equal(await auditCount(room.id), before);
    assert.equal(await member(room.id), undefined); await assert.rejects(core.listMessages(s, { roomId: room.id, expectedGeneration: "0" }), failed("UNAVAILABLE"));
    const own = (await repository.listMyRequests(s)).items.find(item => item.roomId === room.id); assert(own?.cancelToken); assert.equal(own.status, "pending"); assert.equal((await repository.listRoomRequests(o, { roomId: room.id })).pendingCount, 1);
  });
  await t.test("ineligible accounts and non-approval rooms cannot create membership applications", async () => {
    const room = await create("Application eligibility");
    for (const profile of [{ ageCategory: "under_18" }, { ageCategory: "unknown" }, { role: "tutor", tutorVerificationStatus: "unverified" }, { messagingStatus: "restricted" }, { role: "admin" }] as const) {
      const person = await seedChatMember(f.pool, profile), actor = await chatActorFor(person);
      assert.deepEqual(await repository.getRoomRequestActions(actor, { roomIds: [room.id] }), {});
      const token = codec.encode(actor, room.id, "request", { id: randomUUID(), priorId: null, priorVersion: null, generation: null, memberVersion: null, restrictionRevision: null });
      await assert.rejects(repository.mutate(actor, { roomId: room.id, action: "request", token }), failed("UNAVAILABLE"));
    }
    for (const visibility of ["private", "public"] as const) {
      const room = await create(`Non-approval ${visibility}`, { visibility });
      assert(!(await repository.getRoomRequestActions(s, { roomIds: [room.id] }))[room.id]?.requestToken);
    }
  });
  await t.test("cancellation is self-only and old creation/approval tokens cannot reopen cancelled consent", async () => {
    const room = await create("Request cancellation"), issued = await request(s, room.id), managerial = await requestRow(room.id);
    const own = (await repository.listMyRequests(s)).items.find(item => item.roomId === room.id)!; assert(own.cancelToken);
    await assert.rejects(async () => repository.mutate(other, { roomId: room.id, action: "cancel-request", token: own.cancelToken! }), failed("CONFLICT"));
    assert.equal((await repository.mutate(s, { roomId: room.id, action: "cancel-request", token: own.cancelToken })).status, "cancelled");
    assert.equal((await repository.mutate(s, { roomId: room.id, action: "cancel-request", token: own.cancelToken })).idempotent, true);
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: managerial.approveToken! }), failed("CONFLICT"));
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "request", token: issued.token }), failed("CONFLICT"));
    assert.equal(await member(room.id), undefined); await request(s, room.id);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_membership_request WHERE "roomId"=$1', [room.id])).rows[0].count, 2);
  });
  await t.test("approval is manager-only, creates one ordinary membership and is safely idempotent", async () => {
    const room = await create("Request approval"); await request(s, room.id); const row = await requestRow(room.id);
    await assert.rejects(repository.listRoomRequests(p, { roomId: room.id }), failed("UNAVAILABLE"));
    await assert.rejects(async () => repository.mutate(p, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed("CONFLICT"));
    assert.equal((await repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! })).membership, "joined");
    const before = await auditCount(room.id); assert.equal((await repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! })).idempotent, true); assert.equal(await auditCount(room.id), before);
    assert.equal((await member(room.id)).membershipRole, "member"); assert((await directory.listRooms(s, { tab: "my-rooms" })).items.some(item => item.id === room.id));
  });
  await t.test("decline creates no membership and enforces configurable authoritative cooldown", async () => {
    const room = await create("Declined request"); const issued = await request(s, room.id), row = await requestRow(room.id);
    await repository.mutate(o, { roomId: room.id, action: "decline-request", token: row.declineToken! });
    assert.equal(await member(room.id), undefined); const action = (await repository.getRoomRequestActions(s, { roomIds: [room.id] }))[room.id]; assert.equal(action.requestToken, null); assert(action.cooldownUntil);
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "request", token: issued.token }), failed("CONFLICT"));
    // Only the new fixture's named workflow guard is paused for clock seeding;
    // application reads run after it has been restored in the same transaction.
    const client = await f.pool.connect(); try {
      await client.query("BEGIN"); assert.equal((await client.query('SELECT current_schema() AS schema')).rows[0].schema, f.schema);
      await client.query(`ALTER TABLE "${f.schema}".chat_room_membership_request DISABLE TRIGGER chat_room_request_guard`);
      await client.query('UPDATE chat_room_membership_request SET "decidedAt"=clock_timestamp()-interval \'25 hours\' WHERE id=$1', [row.id]);
      await client.query(`ALTER TABLE "${f.schema}".chat_room_membership_request ENABLE TRIGGER chat_room_request_guard`); await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    await request(s, room.id);
  });
  await t.test("full room approval remains pending and cannot exceed capacity", async () => {
    const room = await create("Capacity approval", { maxMembers: 1 }); await request(s, room.id); const row = await requestRow(room.id);
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed("CAPACITY_EXCEEDED"));
    assert.equal((await requestRow(room.id)).status, "pending"); assert.equal(await member(room.id), undefined);
  });
  await t.test("room restrictions imposed after request cannot be restored by approval", async () => {
    const room = await create("Restriction request"); await request(s, room.id); const row = await requestRow(room.id);
    await core.addMember(o, { roomId: room.id, userId: student.userId }); const current = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "banned" });
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed()); assert.equal((await member(room.id)).membershipStatus, "banned");
  });
  await t.test("safe recipient search is restricted to existing currently authorised private relationships", async () => {
    const room = await create("Safe invite discovery", { visibility: "private" });
    const recipients = await repository.searchRecipients(o, { roomId: room.id, search: "Applicant" }); assert.equal(recipients.items.length, 1);
    assert.deepEqual(Object.keys(recipients.items[0]).sort(), ["accountType", "displayName", "inviteToken"]);
    assert.equal((await repository.searchRecipients(o, { roomId: room.id, search: "Stranger" })).items.length, 0);
    await assert.rejects(repository.searchRecipients(p, { roomId: room.id, search: "Applicant" }), failed("UNAVAILABLE"));
    const self = codec.encode(o, room.id, "invite", { id: randomUUID(), targetUserId: owner.userId, targetIdentityId: owner.identityId, generation: "0", memberVersion: "0", restrictionRevision: "0", priorId: null, priorVersion: null });
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "invite", token: self }), failed("UNAVAILABLE"));
  });
  await t.test("private invitation creates no membership and discloses metadata only to its eligible recipient", async () => {
    const room = await create("Private invitation consent", { visibility: "private", description: "Protected private invitation description" });
    const issued = await invite(room.id); const before = await auditCount(room.id); assert.equal((await repository.mutate(o, { roomId: room.id, action: "invite", token: issued.token })).idempotent, true); assert.equal(await auditCount(room.id), before);
    assert.equal(await member(room.id), undefined); await assert.rejects(directory.getRoomDetails(s, { roomId: room.id }), failed("UNAVAILABLE"));
    const row = await received(room.id); assert.equal(row.room?.description, room.description); assert(row.acceptToken && row.declineToken);
    assert(!(await repository.listMyInvitations(other)).items.some(item => item.id === row.id));
    await assert.rejects(async () => repository.mutate(other, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }), failed("CONFLICT"));
    await assert.rejects(core.listMessages(s, { roomId: room.id, expectedGeneration: "0" }), failed("UNAVAILABLE"));
    await repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }); assert.equal((await member(room.id)).membershipRole, "member");
    assert.equal((await repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! })).idempotent, true);
  });
  await t.test("an approval-room invitation is current manager approval plus explicit recipient consent", async () => {
    const room = await create("Approved invitation without application"); await invite(room.id);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_membership_request WHERE "roomId"=$1', [room.id])).rows[0].count, 0);
    assert.equal(await member(room.id), undefined);
    const row = await received(room.id); assert(row.acceptToken);
    assert.equal((await repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken })).membership, "joined");
    assert.equal((await member(room.id)).membershipRole, "member");
  });
  await t.test("loss of the issuing moderator's approval authority removes actionable metadata and blocks old acceptance", async () => {
    await createMessagingRepository(f.pool).createConversation(s, { tutorUserId: peer.userId, subject: "Existing moderator contact", initialMessage: "Synthetic relationship" });
    const room = await create("Moderator issuer authority", { visibility: "private" });
    await core.addMember(o, { roomId: room.id, userId: peer.userId, membershipRole: "moderator" });
    const picked = (await repository.searchRecipients(p, { roomId: room.id, search: "Applicant" })).items[0]; assert(picked);
    await repository.mutate(p, { roomId: room.id, action: "invite", token: picked.inviteToken }); const row = await received(room.id); assert(row.acceptToken);
    const beforeCount = (await repository.listMyInvitations(s)).pendingCount;
    const current = ownChatMembership(await core.getMembership(p, { roomId: room.id }));
    await core.changeMembership(o, { roomId: room.id, userId: peer.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "member" });
    const after = await repository.listMyInvitations(s); assert.equal(after.pendingCount, beforeCount - 1);
    const hidden = after.items.find(item => item.id === row.id); assert(hidden); assert.equal(hidden.room, null); assert.equal(hidden.acceptToken, null);
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken }), failed("UNAVAILABLE")); assert.equal(await member(room.id), undefined);
  });
  await t.test("revocation and decline are terminal and old invitation-creation tokens cannot reopen them", async () => {
    const room = await create("Revoked invitation", { visibility: "private" }), issued = await invite(room.id), row = await received(room.id);
    const manage = (await repository.listRoomInvitations(o, { roomId: room.id })).items[0]; assert(manage.revokeToken);
    await repository.mutate(o, { roomId: room.id, action: "revoke-invitation", token: manage.revokeToken });
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }), failed("CONFLICT"));
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "invite", token: issued.token }), failed("CONFLICT"));
    await invite(room.id); const fresh = await received(room.id); await repository.mutate(s, { roomId: room.id, action: "decline-invitation", token: fresh.declineToken! });
    assert.equal(await member(room.id), undefined); const search = (await repository.searchRecipients(o, { roomId: room.id, search: "Applicant" })).items[0];
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "invite", token: search.inviteToken }), failed("CONFLICT"));
  });
  await t.test("expired pending invitations stop acceptance and cannot permanently block a fresh invitation", async () => {
    const room = await create("Expired invitation", { visibility: "private" }); await invite(room.id); const row = await received(room.id);
    const client = await f.pool.connect(); try {
      await client.query("BEGIN"); assert.equal((await client.query('SELECT current_schema() AS schema')).rows[0].schema, f.schema);
      await client.query(`ALTER TABLE "${f.schema}".chat_room_invitation DISABLE TRIGGER chat_room_invitation_guard`);
      await client.query('UPDATE chat_room_invitation SET "createdAt"=clock_timestamp()-interval \'8 days\',"expiresAt"=clock_timestamp()-interval \'1 day\' WHERE id=$1', [row.id]);
      await client.query(`ALTER TABLE "${f.schema}".chat_room_invitation ENABLE TRIGGER chat_room_invitation_guard`); await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }), failed("CONFLICT"));
    assert.equal((await repository.listMyInvitations(s)).items.find(item => item.id === row.id)?.status, "expired");
    await invite(room.id); assert.equal((await repository.listRoomInvitations(o, { roomId: room.id })).pendingCount, 1);
    await rejectedChatTransaction(f.pool, client => client.query('UPDATE chat_room_invitation SET "expiresAt"=clock_timestamp()+interval \'10 days\' WHERE id=$1', [row.id]));
  });
  await t.test("expiry during admission rolls back the member, invitation decision and audits", async () => {
    const room = await create("Expiry while admitting", { visibility: "private" }); await invite(room.id); const row = await received(room.id);
    await f.pool.query(`CREATE FUNCTION delay_invitation_admission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."eventType"='member_added' AND NEW."roomId"='${room.id}'::uuid THEN PERFORM pg_sleep(0.8); END IF; RETURN NEW; END $$;
      CREATE TRIGGER delay_invitation_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION delay_invitation_admission()`);
    try {
      const client = await f.pool.connect(); try {
        await client.query("BEGIN"); assert.equal((await client.query('SELECT current_schema() AS schema')).rows[0].schema, f.schema);
        await client.query(`ALTER TABLE "${f.schema}".chat_room_invitation DISABLE TRIGGER chat_room_invitation_guard`);
        await client.query('UPDATE chat_room_invitation SET "expiresAt"=clock_timestamp()+interval \'500 milliseconds\' WHERE id=$1', [row.id]);
        await client.query(`ALTER TABLE "${f.schema}".chat_room_invitation ENABLE TRIGGER chat_room_invitation_guard`); await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
      const before = await auditCount(room.id), began = Date.now();
      await assert.rejects(repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }), failed("CONFLICT"));
      assert(Date.now() - began >= 700, "Admission reached the controlled audit delay before expiring.");
      assert.equal(await member(room.id), undefined); assert.equal(await auditCount(room.id), before);
      assert.equal((await f.pool.query('SELECT status FROM chat_room_invitation WHERE id=$1', [row.id])).rows[0].status, "pending");
    } finally { await f.pool.query('DROP TRIGGER delay_invitation_audit ON chat_room_audit_event; DROP FUNCTION delay_invitation_admission()'); }
  });
  await t.test("platform-ban restoration permanently invalidates old pending consent even without a membership", async () => {
    const person = await seedChatMember(f.pool), actor = await chatActorFor(person); await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["Ban restore recipient", person.userId]);
    await createMessagingRepository(f.pool).createConversation(actor, { tutorUserId: owner.userId, subject: "Existing contact", initialMessage: "Synthetic" });
    const room = await create("Ban restoration pending", { visibility: "private" }); const picked = (await repository.searchRecipients(o, { roomId: room.id, search: "Ban restore" })).items[0];
    await repository.mutate(o, { roomId: room.id, action: "invite", token: picked.inviteToken }); const row = (await repository.listMyInvitations(actor)).items[0]; assert(row.acceptToken);
    await f.pool.query('UPDATE "user" SET banned=true WHERE id=$1', [person.userId]); await f.pool.query('UPDATE "user" SET banned=false WHERE id=$1', [person.userId]);
    await assert.rejects(repository.mutate(actor, { roomId: room.id, action: "accept-invitation", token: row.acceptToken }), failed("CONFLICT"));
    assert.equal(await member(room.id, person.identityId), undefined);
    assert.equal((await f.pool.query('SELECT status FROM chat_room_invitation WHERE id=$1', [row.id])).rows[0].status, "resolved");
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'membership_workflow_invalidated\' AND "actorIdentityId" IS NULL', [room.id])).rows[0].count, 1);
  });
  await t.test("verification restoration and administrator suspension cannot revive a pending invitation", async () => {
    const tutor = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), tutorActor = await chatActorFor(tutor);
    await createMessagingRepository(f.pool).createConversation(s, { tutorUserId: tutor.userId, subject: "Verified contact", initialMessage: "Synthetic" });
    const room = await core.createTutorRoom(tutorActor, config("Verification restoration", { visibility: "private" }));
    const picked = (await repository.searchRecipients(tutorActor, { roomId: room.id, search: "Applicant" })).items[0]; await repository.mutate(tutorActor, { roomId: room.id, action: "invite", token: picked.inviteToken }); const row = await received(room.id);
    await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'unverified\' WHERE "userId"=$1', [tutor.userId]); await f.pool.query('UPDATE messaging_profile SET "tutorVerificationStatus"=\'verified\' WHERE "userId"=$1', [tutor.userId]);
    await assert.rejects(repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: row.acceptToken! }), failed("CONFLICT"));
    const suspended = await create("Suspended invitation", { visibility: "private" }); await invite(suspended.id); const invitation = await received(suspended.id);
    await core.changeRoomStatus(a, { roomId: suspended.id, expectedVersion: suspended.version, status: "suspended" });
    await assert.rejects(repository.mutate(s, { roomId: suspended.id, action: "accept-invitation", token: invitation.acceptToken! }), failed("UNAVAILABLE"));
    const safe = (await repository.listMyInvitations(s)).items.find(item => item.id === invitation.id); assert(safe); assert.equal(safe.room, null); assert.equal(safe.acceptToken, null);
  });
  await t.test("returning former moderators get a new boundary and old workflows cannot target another generation", async () => {
    const room = await create("Returning approved member", { visibility: "public" }); await core.joinRoom(s, { roomId: room.id });
    let current = ownChatMembership(await core.getMembership(s, { roomId: room.id }));
    await core.changeMembership(o, { roomId: room.id, userId: student.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" });
    current = ownChatMembership(await core.getMembership(s, { roomId: room.id })); await core.leaveRoom(s, { roomId: room.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version });
    await core.persistMessage(o, { roomId: room.id, expectedGeneration: "0", body: "Sent before new consent" });
    const changed = await core.getRoomForManagement(o, { roomId: room.id }); await core.updateRoom(o, { roomId: room.id, expectedVersion: changed.version, visibility: "approval_required" });
    await request(s, room.id); const row = await requestRow(room.id); await repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! });
    current = ownChatMembership(await core.getMembership(s, { roomId: room.id })); assert.equal(current.membershipRole, "member"); assert.equal(current.historyStartSequence, "2"); assert.equal(current.lastReadSequence, "1");
    await core.leaveRoom(s, { roomId: room.id, expectedGeneration: current.membershipGeneration, expectedVersion: current.version });
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed("CONFLICT"));
  });
  await t.test("a successful public join atomically resolves older pending applications after visibility changes", async () => {
    const room = await create("Competing public admission"); await request(s, room.id); const row = await requestRow(room.id);
    await core.updateRoom(o, { roomId: room.id, expectedVersion: room.version, visibility: "public" }); await core.joinRoom(s, { roomId: room.id });
    assert.equal((await f.pool.query('SELECT status FROM chat_room_membership_request WHERE id=$1', [row.id])).rows[0].status, "resolved");
    await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed());
  });
  await t.test("multiple applicants competing for the final slot and duplicate approvals remain atomic", async () => {
    const room = await create("Final approval slot", { maxMembers: 2 }); await request(s, room.id); await request(other, room.id);
    const rows = (await repository.listRoomRequests(o, { roomId: room.id })).items.filter(item => item.status === "pending"); assert.equal(rows.length, 2);
    const outcomes = await Promise.allSettled(rows.map(row => repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! })));
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count, 2);
    const approved = (await repository.listRoomRequests(o, { roomId: room.id })).items.find(item => item.status === "approved")!;
    const original = rows.find(item => item.id === approved.id)!; assert.equal((await repository.mutate(o, { roomId: room.id, action: "approve-request", token: original.approveToken! })).idempotent, true);
  });
  await t.test("two currently authorised managers approving the same request create one member and one decision audit", async () => {
    const room = await create("Two manager approval"); await request(s, room.id);
    const ownerRow = await requestRow(room.id), administratorRow = (await repository.listRoomRequests(a, { roomId: room.id })).items.find(item => item.id === ownerRow.id)!;
    const results = await Promise.all([repository.mutate(o, { roomId: room.id, action: "approve-request", token: ownerRow.approveToken! }), repository.mutate(a, { roomId: room.id, action: "approve-request", token: administratorRow.approveToken! })]);
    assert.deepEqual(results.map(item => item.idempotent).sort(), [false, true]);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [room.id, student.identityId])).rows[0].count, 1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"=\'membership_request_approved\'', [room.id])).rows[0].count, 1);
  });
  await t.test("invitations reserve no slots and competing acceptances cannot exceed capacity", async () => {
    await createMessagingRepository(f.pool).createConversation(other, { tutorUserId: owner.userId, subject: "Existing second recipient relationship", initialMessage: "Synthetic consent relationship" });
    const room = await create("Concurrent invited final slot", { visibility: "private", maxMembers: 2 }); await invite(room.id);
    const picked = (await repository.searchRecipients(o, { roomId: room.id, search: "Stranger" })).items[0]; assert(picked);
    await repository.mutate(o, { roomId: room.id, action: "invite", token: picked.inviteToken });
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1', [room.id])).rows[0].count, 1);
    const one = await received(room.id), two = (await repository.listMyInvitations(other)).items.find(item => item.roomId === room.id)!;
    const results = await Promise.allSettled([repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: one.acceptToken! }), repository.mutate(other, { roomId: room.id, action: "accept-invitation", token: two.acceptToken! })]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const rejected = results.find(result => result.status === "rejected"); assert(rejected?.status === "rejected" && failed("CAPACITY_EXCEEDED")(rejected.reason));
    assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [room.id])).rows[0].count, 2);
    assert.equal((await repository.listRoomInvitations(o, { roomId: room.id })).pendingCount, 1);
  });
  await t.test("acceptance racing revocation and approval racing cancellation have one terminal outcome", async () => {
    const room = await create("Revoke acceptance race", { visibility: "private" }); await invite(room.id); const invited = await received(room.id), managerial = (await repository.listRoomInvitations(o, { roomId: room.id })).items[0];
    const outcomes = await Promise.allSettled([repository.mutate(s, { roomId: room.id, action: "accept-invitation", token: invited.acceptToken! }), repository.mutate(o, { roomId: room.id, action: "revoke-invitation", token: managerial.revokeToken! })]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    const state = (await f.pool.query('SELECT status FROM chat_room_invitation WHERE id=$1', [invited.id])).rows[0].status;
    assert.equal(!!(await member(room.id)), state === "accepted");
    const approval = await create("Cancellation approval race"); await request(s, approval.id); const row = await requestRow(approval.id), own = (await repository.listMyRequests(s)).items.find(item => item.id === row.id)!;
    const race = await Promise.allSettled([repository.mutate(o, { roomId: approval.id, action: "approve-request", token: row.approveToken! }), repository.mutate(s, { roomId: approval.id, action: "cancel-request", token: own.cancelToken! })]);
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
  });
  await t.test("failed workflow audit rolls back the ordinary membership and application decision", async () => {
    const room = await create("Approval audit rollback"); await request(s, room.id); const row = await requestRow(room.id);
    await f.pool.query(`CREATE FUNCTION fail_workflow_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."eventType"='membership_request_approved' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Disposable workflow audit fault'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fault_workflow_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION fail_workflow_audit()`);
    const before = await auditCount(room.id); await assert.rejects(repository.mutate(o, { roomId: room.id, action: "approve-request", token: row.approveToken! }), failed("CONFLICT"));
    assert.equal(await member(room.id), undefined); assert.equal((await requestRow(room.id)).status, "pending"); assert.equal(await auditCount(room.id), before);
    await f.pool.query('DROP TRIGGER fault_workflow_audit ON chat_room_audit_event; DROP FUNCTION fail_workflow_audit()');
  });
  await t.test("workflow lists paginate safely, preserve account isolation and do not grant private messaging rights", async () => {
    const first = await repository.listMyRequests(s, { limit: 2 }); assert.equal(first.items.length, 2); assert(first.nextCursor);
    const second = await repository.listMyRequests(s, { limit: 2, cursor: first.nextCursor }); assert(second.items.every(item => !first.items.some(prior => prior.id === item.id)));
    await assert.rejects(async () => repository.listMyRequests(other, { cursor: first.nextCursor! }), failed("CONFLICT"));
    for (const item of first.items) for (const forbidden of ["identityId", "userId", "membershipGeneration", "lastReadSequence", "email"]) assert(!Object.hasOwn(item, forbidden));
    await assert.rejects(createMessagingRepository(f.pool).createConversation(o, { tutorUserId: stranger.userId, subject: "No unsolicited rights", initialMessage: "Room approval is not private messaging authority" }));
  });
});

test("adverse eligibility triggers, workflow constraints and durable independent budgets preserve existing data", { timeout: 90_000 }, async t => {
  const f = await chatFixture(t), person = await seedChatMember(f.pool), actor = await chatActorFor(person), repository = createRoomInvitationRepository(f.pool, { secret, readLimit: 2, writeLimit: 2, inviteLimit: 1 });
  assert.equal((await repository.rateLimit(actor, { action: "workflow-invite" })).allowed, true);
  const blocked = await repository.rateLimit(actor, { action: "workflow-invite" }); assert.equal(blocked.allowed, false); assert(blocked.retryAfter >= 1 && blocked.retryAfter <= 60);
  assert.equal((await repository.rateLimit(actor, { action: "workflow-write" })).allowed, true); assert.equal((await repository.rateLimit(actor, { action: "workflow-read" })).allowed, true);
  assert.equal((await f.pool.query('SELECT count(*)::int AS count FROM chat_room_member_rate_limit')).rows[0].count, 0);
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" }), core = createChatRoomRepository(f.pool), room = await core.createTutorRoom(await chatActorFor(owner), config("Workflow raw constraints"));
  await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_membership_request ("roomId","applicantIdentityId","originalGeneration") VALUES ($1,$2,0)', [room.id, person.identityId]));
  await rejectedChatTransaction(f.pool, client => client.query('INSERT INTO chat_room_invitation ("roomId","inviterIdentityId","recipientIdentityId","expiresAt") VALUES ($1,$2,$2,clock_timestamp()+interval \'7 days\')', [room.id, owner.identityId]));
  assert.equal((await f.pool.query(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace,
    LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a WHERE n.nspname=current_schema() AND c.relname IN ('chat_room_membership_request','chat_room_invitation','chat_room_workflow_rate_limit') AND a.grantee=0`)).rows[0].count, 0);
});
