import assert from "node:assert/strict";
import { test } from "node:test";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError, type RoomMembershipStatus } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, seedChatMember, waitForChatCondition } from "../chat-test-helpers.js";

type Authority = "platform_admin" | "room_owner" | "room_moderator";
type Layer = { authority: Authority; restrictionStatus: string; imposedByIdentityId: string | null; source: string; active: boolean; version: string };
const denied = (error: unknown) => error instanceof ChatRoomError;

async function authorityFixture(fixture: Awaited<ReturnType<typeof chatFixture>>, targetOptions: Parameters<typeof seedChatMember>[1] = {}) {
  const repository = createChatRoomRepository(fixture.pool);
  const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const moderator = await seedChatMember(fixture.pool);
  const otherModerator = await seedChatMember(fixture.pool);
  const target = await seedChatMember(fixture.pool, targetOptions);
  const actors = { admin: await chatActorFor(admin), owner: await chatActorFor(owner), moderator: await chatActorFor(moderator), otherModerator: await chatActorFor(otherModerator), target: await chatActorFor(target) };
  const room = await repository.createTutorRoom(actors.owner, { name: "Durable moderation authority", visibility: "public", status: "active" });
  await repository.addMember(actors.owner, { roomId: room.id, userId: moderator.userId, membershipRole: "moderator" });
  await repository.addMember(actors.owner, { roomId: room.id, userId: otherModerator.userId, membershipRole: "moderator" });
  await repository.joinRoom(actors.target, { roomId: room.id });
  const current = async () => {
    const membership = await repository.getMembership(actors.owner, { roomId: room.id, userId: target.userId });
    assert(membership);
    return membership;
  };
  const change = async (actor: keyof typeof actors, status: RoomMembershipStatus) => {
    const membership = await current();
    return repository.changeMembership(actors[actor], { roomId: room.id, userId: target.userId, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version, membershipStatus: status } as unknown as Parameters<typeof repository.changeMembership>[1]);
  };
  const layers = async () => (await fixture.pool.query<Layer>('SELECT authority,"restrictionStatus","imposedByIdentityId",source,active,version::text FROM chat_room_restriction WHERE "roomId"=$1 AND "identityId"=$2 AND active ORDER BY authority', [room.id, target.identityId])).rows;
  const clear = async (actor: keyof typeof actors, authority: Authority) => {
    const membership = await current();
    const layer = (await layers()).find(row => row.authority === authority);
    assert(layer);
    return repository.clearMembershipRestriction(actors[actor], { roomId: room.id, userId: target.userId, authority, expectedRestrictionVersion: layer.version, expectedGeneration: membership.membershipGeneration, expectedVersion: membership.version });
  };
  return { fixture, repository, admin, owner, moderator, otherModerator, target, actors, room, current, change, layers, clear };
}

test("durable restriction authority prevents status, role and restoration privilege escalation", { timeout: 120_000 }, async t => {
  const fixture = await chatFixture(t);

  await t.test("moderator and owner cannot reverse, weaken or relabel an administrator restriction", async () => {
    const r = await authorityFixture(fixture);
    const banned = await r.change("admin", "banned");
    assert.equal((await r.layers())[0].authority, "platform_admin");
    const imposed = (await fixture.pool.query<{ actorIdentityId: string; metadata: Record<string, string> }>('SELECT "actorIdentityId",metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND "eventType"=\'restriction_imposed\'', [r.room.id, r.target.identityId])).rows;
    assert.equal(imposed.length, 1);
    assert.equal(imposed[0].actorIdentityId, r.admin.identityId);
    assert.deepEqual(imposed[0].metadata, { previousStatus: "active", status: "banned", authority: "platform_admin", restrictionStatus: "banned", source: "canonical", newAuthority: "platform_admin" });
    for (const actor of ["moderator", "owner"] as const) {
      for (const status of ["active", "removed", "restricted", "left"] as const) await assert.rejects(r.change(actor, status), denied);
      const current = await r.current();
      await assert.rejects(r.repository.changeMembership(r.actors[actor], { roomId: r.room.id, userId: r.target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipRole: "moderator" }), denied);
      await assert.rejects(r.clear(actor, "platform_admin"), denied);
    }
    await assert.rejects(r.change("target", "active"), denied);
    await assert.rejects(r.repository.leaveRoom(r.actors.target, { roomId: r.room.id, expectedGeneration: banned.membershipGeneration, expectedVersion: banned.version }), denied);
    await assert.rejects(r.repository.joinRoom(r.actors.target, { roomId: r.room.id, expectedGeneration: banned.membershipGeneration }), denied);
    await assert.rejects(r.repository.addMember(r.actors.admin, { roomId: r.room.id, userId: r.target.userId }), denied);
    assert.equal((await r.current()).membershipStatus, "banned");
    assert.equal((await r.current()).membershipGeneration, banned.membershipGeneration);
    assert.equal((await r.current()).version, banned.version);
    assert.equal((await r.layers()).length, 1);
    assert.equal((await r.change("admin", "active")).membershipStatus, "active");
    assert.equal((await r.layers()).length, 0);
    await assert.rejects(r.repository.listMessages(r.actors.admin, { roomId: r.room.id, expectedGeneration: "0", limit: 10 }), denied);
  });

  await t.test("owner restrictions outrank moderators, while owners can restore moderator restrictions", async () => {
    const r = await authorityFixture(fixture);
    await r.change("owner", "banned");
    await assert.rejects(r.change("moderator", "active"), denied);
    await assert.rejects(r.change("moderator", "removed"), denied);
    assert.equal((await r.change("owner", "active")).membershipStatus, "active");
    await r.change("moderator", "restricted");
    assert.equal((await r.layers())[0].authority, "room_moderator");
    assert.equal((await r.change("owner", "active")).membershipStatus, "active");
    await r.change("moderator", "removed");
    assert.equal((await r.change("moderator", "active")).membershipStatus, "active");
  });

  await t.test("moderators cannot moderate another moderator or the owner", async () => {
    const r = await authorityFixture(fixture);
    for (const target of [r.owner, r.otherModerator]) {
      const member = await r.repository.getMembership(r.actors.owner, { roomId: r.room.id, userId: target.userId });
      assert(member);
      await assert.rejects(r.repository.changeMembership(r.actors.moderator, { roomId: r.room.id, userId: target.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" }), denied);
    }
  });

  await t.test("overlapping independent layers survive higher-authority actions and explicit individual clears", async () => {
    const r = await authorityFixture(fixture);
    await r.change("moderator", "restricted");
    const firstVersion = (await r.current()).version;
    await r.change("owner", "banned");
    await r.change("admin", "removed");
    assert.equal((await r.current()).membershipStatus, "banned");
    assert.equal((await r.layers()).length, 3);
    assert(BigInt((await r.current()).version) > BigInt(firstVersion));
    await assert.rejects(r.change("admin", "active"), denied);
    await r.clear("admin", "platform_admin");
    assert.equal((await r.current()).membershipStatus, "banned");
    assert.deepEqual((await r.layers()).map(layer => layer.authority), ["room_moderator", "room_owner"]);
    await r.clear("admin", "room_owner");
    assert.equal((await r.current()).membershipStatus, "restricted");
    await r.clear("owner", "room_moderator");
    assert.equal((await r.current()).membershipStatus, "active");
    assert.equal((await r.layers()).length, 0);
    const retained = (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_restriction WHERE "roomId"=$1 AND "identityId"=$2 AND NOT active AND "clearedAt" IS NOT NULL', [r.room.id, r.target.identityId])).rows[0].count;
    assert.equal(retained, 3);
    const clears = (await fixture.pool.query<{ metadata: Record<string, string> }>('SELECT metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND "eventType"=\'restriction_cleared\' ORDER BY "createdAt",id', [r.room.id, r.target.identityId])).rows;
    assert.deepEqual(clears.map(event => event.metadata.authority), ["platform_admin", "room_owner", "room_moderator"]);
    assert.equal(clears[0].metadata.previousAuthority, "platform_admin");
    assert.equal(clears[0].metadata.newAuthority, "room_owner");
    assert.equal(clears[2].metadata.previousAuthority, "room_moderator");
    assert.equal(clears[2].metadata.newAuthority, undefined);
    assert.equal((await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND "eventType"=\'membership_restored\'', [r.room.id, r.target.identityId])).rows[0].count, 1);
  });

  for (const changeImposer of ["demotion", "deletion"] as const) await t.test(`historical administrator authority and identity survive imposing account ${changeImposer}`, async () => {
    const r = await authorityFixture(fixture);
    await r.change("admin", "banned");
    if (changeImposer === "demotion") await fixture.pool.query('UPDATE "user" SET role=$1 WHERE id=$2', ["student", r.admin.userId]);
    else await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [r.admin.userId]);
    const layer = (await r.layers())[0];
    assert.equal(layer.authority, "platform_admin");
    assert.equal(layer.imposedByIdentityId, r.admin.identityId);
    await assert.rejects(r.change("owner", "active"), denied);
    await assert.rejects(r.change("moderator", "removed"), denied);
    assert.equal((await r.current()).membershipStatus, "banned");
    const replacement = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
    const current = await r.current();
    const restored = await r.repository.changeMembership(await chatActorFor(replacement), { roomId: r.room.id, userId: r.target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "active" });
    assert.equal(restored.membershipStatus, "active");
  });

  await t.test("stale membership and restriction versions cannot clear a newer restriction", async () => {
    const r = await authorityFixture(fixture);
    const original = await r.current();
    await r.change("admin", "restricted");
    const oldLayer = (await r.layers())[0];
    await r.change("admin", "banned");
    const current = await r.current();
    await assert.rejects(r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.target.userId, expectedGeneration: original.membershipGeneration, expectedVersion: original.version, membershipStatus: "active" }), error => error instanceof ChatRoomError && error.code === "CONFLICT");
    await assert.rejects(r.repository.clearMembershipRestriction(r.actors.admin, { roomId: r.room.id, userId: r.target.userId, authority: "platform_admin", expectedRestrictionVersion: oldLayer.version, expectedGeneration: current.membershipGeneration, expectedVersion: current.version }), error => error instanceof ChatRoomError && error.code === "CONFLICT");
    assert.equal((await r.current()).membershipStatus, "banned");
  });
});

test("restoration checks current safeguarding, relationship, capacity and private authority", { timeout: 120_000 }, async t => {
  const fixture = await chatFixture(t);
  const cases: readonly { label: string; profile: Parameters<typeof seedChatMember>[1]; sql: string; value: string }[] = [
    { label: "unknown age", profile: {}, sql: 'UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', value: "unknown" },
    { label: "under-18 age", profile: {}, sql: 'UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', value: "under_18" },
    { label: "revoked tutor verification", profile: { role: "tutor", tutorVerificationStatus: "verified" }, sql: 'UPDATE messaging_profile SET "tutorVerificationStatus"=$1 WHERE "userId"=$2', value: "unverified" },
    { label: "ineligible guardian", profile: { role: "parent_guardian" }, sql: 'UPDATE messaging_profile SET "ageCategory"=$1 WHERE "userId"=$2', value: "unknown" },
    { label: "restricted messaging", profile: {}, sql: 'UPDATE messaging_profile SET "messagingStatus"=$1 WHERE "userId"=$2', value: "restricted" },
  ];
  for (const vector of cases) await t.test(`administrator cannot restore ${vector.label}`, async () => {
    const r = await authorityFixture(fixture, vector.profile);
    const banned = await r.change("admin", "banned");
    await fixture.pool.query(vector.sql, [vector.value, r.target.userId]);
    await assert.rejects(r.change("admin", "active"), denied);
    await assert.rejects(r.clear("admin", "platform_admin"), denied);
    assert.equal((await r.current()).membershipStatus, "banned");
    assert.equal((await r.current()).version, banned.version);
    assert.equal((await r.layers()).length, 1);
  });

  await t.test("restoration respects current owner blocks and does not clear the layer", async () => {
    const r = await authorityFixture(fixture);
    const banned = await r.change("admin", "banned");
    await createMessagingRepository(fixture.pool).blockUser(r.actors.owner, r.target.userId);
    await assert.rejects(r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.target.userId, expectedGeneration: banned.membershipGeneration, expectedVersion: banned.version, membershipStatus: "active" }), denied);
    assert.equal((await r.layers()).length, 1);
  });

  await t.test("restoration at capacity fails atomically and retains restriction authority", async () => {
    const r = await authorityFixture(fixture);
    const banned = await r.change("admin", "banned");
    await r.repository.updateRoom(r.actors.owner, { roomId: r.room.id, expectedVersion: r.room.version, maxMembers: 3 });
    await assert.rejects(r.change("admin", "active"), error => error instanceof ChatRoomError && error.code === "CAPACITY_EXCEEDED");
    await assert.rejects(r.clear("admin", "platform_admin"), error => error instanceof ChatRoomError && error.code === "CAPACITY_EXCEEDED");
    assert.equal((await r.current()).version, banned.version);
    assert.equal((await r.layers()).length, 1);
  });

  await t.test("private clear probes do not disclose a target or restriction through CAS errors", async () => {
    const r = await authorityFixture(fixture);
    await r.change("admin", "banned");
    await r.repository.updateRoom(r.actors.owner, { roomId: r.room.id, expectedVersion: r.room.version, visibility: "private" });
    const outsider = await seedChatMember(fixture.pool);
    const actor = await chatActorFor(outsider);
    for (const expectedVersion of ["0", (await r.current()).version]) await assert.rejects(r.repository.clearMembershipRestriction(actor, { roomId: r.room.id, userId: r.target.userId, authority: "platform_admin", expectedRestrictionVersion: "0", expectedGeneration: "0", expectedVersion }), error => error instanceof ChatRoomError && error.code === "UNAVAILABLE");
  });

  await t.test("forged restriction metadata is rejected before it can grant authority", async () => {
    const r = await authorityFixture(fixture);
    const current = await r.current();
    const forged = { roomId: r.room.id, userId: r.target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version, membershipStatus: "banned", authority: "platform_admin", imposedByIdentityId: r.admin.identityId } as unknown as Parameters<typeof r.repository.changeMembership>[1];
    await assert.rejects(r.repository.changeMembership(r.actors.moderator, forged), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
    assert.equal((await r.layers()).length, 0);
  });
});

test("voluntary departures use only the affected member's dedicated operation", { timeout: 60_000 }, async t => {
  const fixture = await chatFixture(t);
  const r = await authorityFixture(fixture);
  for (const actor of ["admin", "owner", "moderator", "target"] as const) await t.test(`${actor} cannot assign LEFT through generic membership changes`, async () => {
    await assert.rejects(r.change(actor, "left"), denied);
    assert.equal((await r.current()).membershipStatus, "active");
  });
  await t.test("the compulsory owner cannot voluntarily leave", async () => {
    const owner = await r.repository.getMembership(r.actors.owner, { roomId: r.room.id });
    assert(owner);
    await assert.rejects(r.repository.leaveRoom(r.actors.owner, { roomId: r.room.id, expectedGeneration: owner.membershipGeneration, expectedVersion: owner.version }), denied);
  });
  for (const [label, person, actor] of [["member", r.target, r.actors.target], ["moderator", r.moderator, r.actors.moderator]] as const) await t.test(`${label} can leave itself with truthful actor/target audit attribution`, async () => {
    const member = await r.repository.getMembership(actor, { roomId: r.room.id });
    assert(member);
    const left = await r.repository.leaveRoom(actor, { roomId: r.room.id, expectedGeneration: member.membershipGeneration, expectedVersion: member.version });
    assert.equal(left.membershipStatus, "left");
    const audit = (await fixture.pool.query<{ actorIdentityId: string; targetIdentityId: string; metadata: Record<string, string> }>('SELECT "actorIdentityId","targetIdentityId",metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND metadata->>\'status\'=\'left\'', [r.room.id, person.identityId])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorIdentityId, person.identityId);
    assert.equal(audit[0].targetIdentityId, person.identityId);
    assert.equal(audit[0].metadata.previousStatus, "active");
  });
});

test("restriction, membership and audit changes are atomic under failures and concurrent attempts", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  await t.test("failed audit insertion rolls back the layer and membership generation", async () => {
    const r = await authorityFixture(fixture);
    const before = await r.current();
    const audits = (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    await fixture.pool.query(`CREATE FUNCTION chat_correction_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Controlled audit failure.'; END $$;
      CREATE TRIGGER zz_chat_correction_reject_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION chat_correction_reject_audit()`);
    try { await assert.rejects(r.change("admin", "banned"), denied); }
    finally {
      await fixture.pool.query("DROP TRIGGER zz_chat_correction_reject_audit ON chat_room_audit_event");
      await fixture.pool.query("DROP FUNCTION chat_correction_reject_audit()");
    }
    assert.deepEqual(await r.current(), before);
    assert.equal((await r.layers()).length, 0);
    assert.equal((await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count, audits);
  });

  await t.test("simultaneous administrator ban and moderator restoration leave the administrator restriction effective", async () => {
    const r = await authorityFixture(fixture);
    const current = await r.current();
    const gate = await fixture.pool.connect();
    const result = <T>(promise: Promise<T>) => promise.then(value => ({ value }), (error: unknown) => ({ error }));
    let ban: ReturnType<typeof result> | undefined;
    let restore: ReturnType<typeof result> | undefined;
    try {
      await gate.query("BEGIN");
      const pid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await gate.query('SELECT id FROM chat_room WHERE id=$1 FOR UPDATE', [r.room.id]);
      const input = { roomId: r.room.id, userId: r.target.userId, expectedGeneration: current.membershipGeneration, expectedVersion: current.version };
      ban = result(r.repository.changeMembership(r.actors.admin, { ...input, membershipStatus: "banned" }));
      restore = result(r.repository.changeMembership(r.actors.moderator, { ...input, membershipStatus: "active" }));
      await waitForChatCondition(async () => (await fixture.pool.query<{ count: number }>(`WITH RECURSIVE waiters AS (
        SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
        UNION
        SELECT activity.pid FROM pg_stat_activity activity
        JOIN waiters blocker ON blocker.pid=ANY(pg_blocking_pids(activity.pid))
        WHERE activity.datname=current_database() AND activity.pid<>$1
      ) SELECT count(DISTINCT pid)::int AS count FROM waiters`, [pid])).rows[0].count >= 2, "Both independent moderation transactions must wait directly or transitively behind the controlled room lock.");
      await gate.query("COMMIT");
      assert("value" in await ban);
      await restore;
      assert.equal((await r.current()).membershipStatus, "banned");
      assert.deepEqual((await r.layers()).map(layer => layer.authority), ["platform_admin"]);
    } finally {
      await gate.query("ROLLBACK");
      await ban;
      await restore;
      gate.release();
    }
  });
});

test("moderator admission and implicit role resets have truthful atomic audit events", { timeout: 90_000 }, async t => {
  const fixture = await chatFixture(t);
  const events = async (roomId: string, identityId: string, eventType: string) => (await fixture.pool.query<{
    actorIdentityId: string;
    metadata: Record<string, string>;
  }>('SELECT "actorIdentityId",metadata FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2 AND "eventType"=$3 ORDER BY "createdAt",id', [roomId, identityId, eventType])).rows;

  await t.test("initial moderator admission records the assigned role without inventing a previous role", async () => {
    const r = await authorityFixture(fixture);
    const admitted = await events(r.room.id, r.moderator.identityId, "member_added");
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0].actorIdentityId, r.owner.identityId);
    assert.equal(admitted[0].metadata.role, "moderator");
    assert(!Object.hasOwn(admitted[0].metadata, "previousRole"));
    const assigned = await events(r.room.id, r.moderator.identityId, "moderator_assigned");
    assert.deepEqual(assigned, [{ actorIdentityId: r.owner.identityId, metadata: { role: "moderator" } }]);
    assert.equal((await events(r.room.id, r.moderator.identityId, "member_role_changed")).length, 0);
  });

  await t.test("a moderator's voluntary departure and public rejoin audit the actual reset to member", async () => {
    const r = await authorityFixture(fixture);
    const before = await r.repository.getMembership(r.actors.moderator, { roomId: r.room.id });
    assert(before);
    const left = await r.repository.leaveRoom(r.actors.moderator, { roomId: r.room.id, expectedGeneration: before.membershipGeneration, expectedVersion: before.version });
    const rejoined = await r.repository.joinRoom(r.actors.moderator, { roomId: r.room.id, expectedGeneration: left.membershipGeneration });
    assert.equal(rejoined.membershipRole, "member");
    assert.equal((await events(r.room.id, r.moderator.identityId, "voluntary_departure")).length, 1);
    const expected = [{ actorIdentityId: r.moderator.identityId, metadata: { previousRole: "moderator", role: "member" } }];
    assert.deepEqual(await events(r.room.id, r.moderator.identityId, "member_role_changed"), expected);
    assert.deepEqual(await events(r.room.id, r.moderator.identityId, "moderator_removed"), expected);
  });

  await t.test("administrator last-layer restoration audits a restricted moderator's actual role reset", async () => {
    const r = await authorityFixture(fixture);
    const before = await r.repository.getMembership(r.actors.owner, { roomId: r.room.id, userId: r.moderator.userId });
    assert(before);
    const banned = await r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId, expectedGeneration: before.membershipGeneration, expectedVersion: before.version, membershipStatus: "banned" });
    const restored = await r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId, expectedGeneration: banned.membershipGeneration, expectedVersion: banned.version, membershipStatus: "active" });
    assert.equal(restored.membershipStatus, "active");
    assert.equal(restored.membershipRole, "member");
    const expected = [{ actorIdentityId: r.admin.identityId, metadata: { previousRole: "moderator", role: "member" } }];
    assert.deepEqual(await events(r.room.id, r.moderator.identityId, "member_role_changed"), expected);
    assert.deepEqual(await events(r.room.id, r.moderator.identityId, "moderator_removed"), expected);
  });

  await t.test("failed role-audit insertion rolls back both initial admission and last-layer restoration", async () => {
    const r = await authorityFixture(fixture);
    const incoming = await seedChatMember(fixture.pool);
    const before = await r.repository.getMembership(r.actors.owner, { roomId: r.room.id, userId: r.moderator.userId });
    assert(before);
    const banned = await r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId, expectedGeneration: before.membershipGeneration, expectedVersion: before.version, membershipStatus: "banned" });
    const memberBefore = await r.repository.getMembership(r.actors.owner, { roomId: r.room.id, userId: r.moderator.userId });
    const restrictionsBefore = await r.repository.getMembershipRestrictions(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId });
    const auditCount = async () => (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_audit_event WHERE "roomId"=$1', [r.room.id])).rows[0].count;
    const auditsBefore = await auditCount();
    await fixture.pool.query(`CREATE FUNCTION chat_correction_reject_role_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."eventType" IN ('moderator_assigned','moderator_removed') THEN
          RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Controlled role audit failure.';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER zz_chat_correction_reject_role_audit BEFORE INSERT ON chat_room_audit_event
        FOR EACH ROW EXECUTE FUNCTION chat_correction_reject_role_audit()`);
    try {
      await assert.rejects(r.repository.addMember(r.actors.owner, { roomId: r.room.id, userId: incoming.userId, membershipRole: "moderator" }), denied);
      await assert.rejects(r.repository.changeMembership(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId, expectedGeneration: banned.membershipGeneration, expectedVersion: banned.version, membershipStatus: "active" }), denied);
    } finally {
      await fixture.pool.query("DROP TRIGGER zz_chat_correction_reject_role_audit ON chat_room_audit_event");
      await fixture.pool.query("DROP FUNCTION chat_correction_reject_role_audit()");
    }
    assert.equal((await fixture.pool.query('SELECT 1 FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2', [r.room.id, incoming.identityId])).rowCount, 0);
    assert.equal((await fixture.pool.query('SELECT 1 FROM chat_room_audit_event WHERE "roomId"=$1 AND "targetIdentityId"=$2', [r.room.id, incoming.identityId])).rowCount, 0);
    assert.deepEqual(await r.repository.getMembership(r.actors.owner, { roomId: r.room.id, userId: r.moderator.userId }), memberBefore);
    assert.deepEqual(await r.repository.getMembershipRestrictions(r.actors.admin, { roomId: r.room.id, userId: r.moderator.userId }), restrictionsBefore);
    assert.equal(await auditCount(), auditsBefore);
  });
});
