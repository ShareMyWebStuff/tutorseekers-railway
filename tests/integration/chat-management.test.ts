import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  createChatRoomRepository,
  type ChatMemberManagement,
} from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import type { TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import {
  chatActorFor,
  chatFixture,
  ownChatMembership,
  seedChatMember,
} from "../chat-test-helpers.js";

const managementFields = [
  "roomId", "identityId", "membershipRole", "membershipStatus",
  "membershipGeneration", "version",
].sort();

function minimalManagement(state: ChatMemberManagement): void {
  assert.deepEqual(Object.keys(state).sort(), managementFields);
}

function failure(code: ChatRoomError["code"]) {
  return (error: unknown) => error instanceof ChatRoomError
    && error.code === code
    && error.message === "The chat room operation could not be completed.";
}

test("explicit membership management metadata remains available across individual blocks",
  { timeout: 90_000 }, async t => {
    const fixture = await chatFixture(t);
    const repository = createChatRoomRepository(fixture.pool);
    const privateMessages = createMessagingRepository(fixture.pool);

    async function setup(maxMembers = 3) {
      const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const target = await seedChatMember(fixture.pool);
      const unrelated = await seedChatMember(fixture.pool);
      const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
      const ownerActor = await chatActorFor(owner);
      const targetActor = await chatActorFor(target);
      const unrelatedActor = await chatActorFor(unrelated);
      const adminActor = await chatActorFor(admin);
      const room = await repository.createTutorRoom(ownerActor, {
        name: "Explicit management projection", visibility: "public", status: "active", maxMembers,
      });
      const targetMembership = await repository.joinRoom(targetActor, { roomId: room.id });
      const unrelatedMembership = await repository.joinRoom(unrelatedActor, { roomId: room.id });
      const ownerMembership = ownChatMembership(await repository.getMembership(ownerActor, { roomId: room.id }));
      const retained = await repository.persistMessage(targetActor, {
        roomId: room.id,
        expectedGeneration: targetMembership.membershipGeneration,
        body: "Synthetic retained author evidence.",
      });
      await repository.persistMessage(ownerActor, {
        roomId: room.id,
        expectedGeneration: ownerMembership.membershipGeneration,
        body: "Synthetic visible owner contribution.",
      });
      return {
        owner, target, unrelated, admin, ownerActor, targetActor, unrelatedActor, adminActor,
        room, targetMembership, unrelatedMembership, ownerMembership, retained,
      };
    }

    for (const direction of ["member blocks owner", "owner blocks member"] as const) {
      await t.test(direction + ": refresh exact CAS, remove and reclaim capacity without exposing blocked content", async () => {
        const state = await setup();
        const departed = await repository.leaveRoom(state.targetActor, {
          roomId: state.room.id,
          expectedGeneration: state.targetMembership.membershipGeneration,
          expectedVersion: state.targetMembership.version,
        });
        const rejoined = await repository.joinRoom(state.targetActor, {
          roomId: state.room.id, expectedGeneration: departed.membershipGeneration,
        });
        assert.notEqual(rejoined.membershipGeneration, state.targetMembership.membershipGeneration);
        if (direction === "member blocks owner") {
          await privateMessages.blockUser(state.targetActor, state.owner.userId);
        } else {
          await privateMessages.blockUser(state.ownerActor, state.target.userId);
        }

        await assert.rejects(repository.getMembership(state.ownerActor, {
          roomId: state.room.id, userId: state.target.userId,
        }), failure("UNAVAILABLE"));
        assert(!(await repository.listMembers(state.ownerActor, {
          roomId: state.room.id, limit: 100,
        })).items.some(member => member.identityId === state.target.identityId));
        assert.deepEqual(await repository.getMembershipRestrictions(state.ownerActor, {
          roomId: state.room.id, userId: state.target.userId,
        }), []);
        assert(!(await repository.listMessages(state.ownerActor, {
          roomId: state.room.id,
          expectedGeneration: state.ownerMembership.membershipGeneration,
          limit: 100,
        })).items.some(message => message.senderIdentityId === state.target.identityId));

        await assert.rejects(repository.changeMembership(state.ownerActor, {
          roomId: state.room.id,
          userId: state.target.userId,
          expectedGeneration: state.targetMembership.membershipGeneration,
          expectedVersion: state.targetMembership.version,
          membershipStatus: "removed",
        }), failure("CONFLICT"));

        const current = await repository.getMembershipForManagement(state.ownerActor, {
          roomId: state.room.id, userId: state.target.userId,
        });
        minimalManagement(current);
        assert.deepEqual(current, {
          roomId: state.room.id,
          identityId: state.target.identityId,
          membershipRole: "member",
          membershipStatus: "active",
          membershipGeneration: rejoined.membershipGeneration,
          version: rejoined.version,
        });
        assert.deepEqual(await repository.getMembershipForManagement(state.ownerActor, {
          roomId: state.room.id, identityId: state.target.identityId,
        }), current);

        const newcomer = await seedChatMember(fixture.pool);
        const newcomerActor = await chatActorFor(newcomer);
        await assert.rejects(repository.joinRoom(newcomerActor, {
          roomId: state.room.id,
        }), failure("CAPACITY_EXCEEDED"));
        const removed = await repository.changeMembership(state.ownerActor, {
          roomId: state.room.id,
          userId: state.target.userId,
          expectedGeneration: current.membershipGeneration,
          expectedVersion: current.version,
          membershipStatus: "removed",
        });
        assert.equal(removed.membershipStatus, "removed");
        await repository.joinRoom(newcomerActor, { roomId: state.room.id });
        const progress = await repository.persistMessage(state.unrelatedActor, {
          roomId: state.room.id,
          expectedGeneration: state.unrelatedMembership.membershipGeneration,
          body: "An unrelated member continues to participate.",
        });
        assert((await repository.listMessages(state.unrelatedActor, {
          roomId: state.room.id,
          expectedGeneration: state.unrelatedMembership.membershipGeneration,
          limit: 100,
        })).items.some(message => message.id === progress.message.id));
        const preserved = (await fixture.pool.query<{ sender: string; body: string }>(`SELECT
          "senderIdentityId" AS sender,body FROM chat_room_message WHERE id=$1`,
        [state.retained.message.id])).rows[0];
        assert.deepEqual(preserved, {
          sender: state.target.identityId, body: state.retained.message.body,
        });
        assert(!(await repository.listMembers(state.ownerActor, {
          roomId: state.room.id, limit: 100,
        })).items.some(member => member.identityId === state.target.identityId));
      });
    }

    await t.test("moderator and administrator metadata grants neither promotion authority nor body access", async () => {
      const state = await setup(4);
      const moderator = await seedChatMember(fixture.pool);
      const moderatorActor = await chatActorFor(moderator);
      await repository.addMember(state.ownerActor, {
        roomId: state.room.id, userId: moderator.userId, membershipRole: "moderator",
      });
      await privateMessages.blockUser(moderatorActor, state.target.userId);
      const current = await repository.getMembershipForManagement(moderatorActor, {
        roomId: state.room.id, userId: state.target.userId,
      });
      minimalManagement(current);
      await assert.rejects(repository.getMembership(moderatorActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("UNAVAILABLE"));
      assert(!(await repository.listMessages(moderatorActor, {
        roomId: state.room.id, expectedGeneration: "0", limit: 100,
      })).items.some(message => message.senderIdentityId === state.target.identityId));
      await assert.rejects(repository.changeMembership(moderatorActor, {
        roomId: state.room.id,
        userId: state.target.userId,
        expectedGeneration: current.membershipGeneration,
        expectedVersion: current.version,
        membershipRole: "moderator",
      }), failure("UNAVAILABLE"));
      await assert.rejects(repository.changeMembership(moderatorActor, {
        roomId: state.room.id,
        userId: state.owner.userId,
        expectedGeneration: state.ownerMembership.membershipGeneration,
        expectedVersion: state.ownerMembership.version,
        membershipStatus: "removed",
      }), failure("UNAVAILABLE"));

      await privateMessages.blockUser(state.adminActor, state.target.userId);
      const administratorState = await repository.getMembershipForManagement(state.adminActor, {
        roomId: state.room.id, userId: state.target.userId,
      });
      minimalManagement(administratorState);
      assert.deepEqual(administratorState, current);
      await assert.rejects(repository.listMessages(state.adminActor, {
        roomId: state.room.id, expectedGeneration: "0", limit: 100,
      }), failure("UNAVAILABLE"));
      const removed = await repository.changeMembership(moderatorActor, {
        roomId: state.room.id,
        userId: state.target.userId,
        expectedGeneration: current.membershipGeneration,
        expectedVersion: current.version,
        membershipStatus: "removed",
      });
      assert.equal(removed.membershipStatus, "removed");
      assert.deepEqual((await repository.getMembershipRestrictions(state.ownerActor, {
        roomId: state.room.id, userId: state.target.userId,
      })).filter(layer => layer.active).map(layer => layer.authority), ["room_moderator"]);
    });

    await t.test("ordinary, unrelated, wrong-room and forged requests remain concealed", async () => {
      const state = await setup();
      const outsider = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const outsiderActor = await chatActorFor(outsider);
      const privateRoom = await repository.createTutorRoom(outsiderActor, {
        name: "Another private management scope", visibility: "private", status: "active",
      });
      for (const actor of [state.targetActor, state.unrelatedActor, outsiderActor]) {
        await assert.rejects(repository.getMembershipForManagement(actor, {
          roomId: state.room.id, userId: state.target.userId,
        }), failure("UNAVAILABLE"));
        await assert.rejects(repository.getMembershipForManagement(actor, {
          roomId: state.room.id, identityId: state.target.identityId,
        }), failure("UNAVAILABLE"));
      }
      await assert.rejects(repository.getMembershipForManagement(state.ownerActor, {
        roomId: privateRoom.id, identityId: state.target.identityId,
      }), failure("UNAVAILABLE"));
      for (const roomId of [privateRoom.id, randomUUID()]) {
        await assert.rejects(repository.getMembershipForManagement(state.ownerActor, {
          roomId, userId: state.target.userId,
        }), failure("UNAVAILABLE"));
      }
      await assert.rejects(repository.getMembershipForManagement(state.adminActor, {
        roomId: privateRoom.id, identityId: state.target.identityId,
      }), failure("UNAVAILABLE"));
      await assert.rejects(repository.getMembershipForManagement({} as TrustedMessagingActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("AUTHENTICATION_REQUIRED"));

      type ManagementInput = Parameters<typeof repository.getMembershipForManagement>[1];
      const malformed: readonly unknown[] = [
        null, [], { roomId: state.room.id },
        { roomId: state.room.id, userId: state.target.userId, identityId: state.target.identityId },
        { roomId: state.room.id, userId: state.target.userId, identityId: undefined },
        { roomId: state.room.id, identityId: state.target.identityId, userId: undefined },
        { roomId: state.room.id, userId: "" },
        { roomId: state.room.id, identityId: "invalid-identity" },
        { roomId: state.room.id, userId: state.target.userId, authority: "platform_admin" },
        { roomId: state.room.id, userId: state.target.userId, role: "admin" },
        { roomId: state.room.id, userId: state.target.userId, lastReadSequence: "99" },
        { roomId: state.room.id, userId: state.target.userId, [Symbol("hidden")]: true },
        Object.create({ roomId: state.room.id, userId: state.target.userId }),
      ];
      for (const input of malformed) {
        await assert.rejects(async () => repository.getMembershipForManagement(state.ownerActor,
          input as ManagementInput), failure("INVALID_INPUT"));
      }
    });

    await t.test("management authority, eligibility and session are reloaded for a retained actor handle", async () => {
      const state = await setup(4);
      const moderator = await seedChatMember(fixture.pool);
      const moderatorActor = await chatActorFor(moderator);
      const modState = await repository.addMember(state.ownerActor, {
        roomId: state.room.id, userId: moderator.userId, membershipRole: "moderator",
      });
      minimalManagement(await repository.getMembershipForManagement(moderatorActor, {
        roomId: state.room.id, userId: state.target.userId,
      }));
      await repository.changeMembership(state.ownerActor, {
        roomId: state.room.id,
        userId: moderator.userId,
        expectedGeneration: modState.membershipGeneration,
        expectedVersion: modState.version,
        membershipRole: "member",
      });
      await assert.rejects(repository.getMembershipForManagement(moderatorActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("UNAVAILABLE"));

      await fixture.pool.query(`UPDATE messaging_profile SET "tutorVerificationStatus"='unverified'
        WHERE "userId"=$1`, [state.owner.userId]);
      await assert.rejects(repository.getMembershipForManagement(state.ownerActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("UNAVAILABLE"));
      await fixture.pool.query(`UPDATE messaging_profile SET "tutorVerificationStatus"='verified'
        WHERE "userId"=$1`, [state.owner.userId]);
      minimalManagement(await repository.getMembershipForManagement(state.ownerActor, {
        roomId: state.room.id, userId: state.target.userId,
      }));
      await fixture.pool.query('DELETE FROM session WHERE id=$1', [state.owner.sessionId]);
      await assert.rejects(repository.getMembershipForManagement(state.ownerActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("AUTHENTICATION_REQUIRED"));
    });

    await t.test("a blocked deleted member remains manageable by protected identity without losing authorship", async () => {
      const state = await setup();
      await privateMessages.blockUser(state.ownerActor, state.target.userId);
      await fixture.pool.query('DELETE FROM "user" WHERE id=$1', [state.target.userId]);
      assert.equal((await fixture.pool.query<{ userId: string | null }>(`SELECT "userId"
        FROM messaging_identity WHERE id=$1`, [state.target.identityId])).rows[0].userId, null);
      await assert.rejects(repository.getMembershipForManagement(state.ownerActor, {
        roomId: state.room.id, userId: state.target.userId,
      }), failure("UNAVAILABLE"));
      assert(!(await repository.listMembers(state.ownerActor, {
        roomId: state.room.id, limit: 100,
      })).items.some(member => member.identityId === state.target.identityId));
      const current = await repository.getMembershipForManagement(state.ownerActor, {
        roomId: state.room.id, identityId: state.target.identityId,
      });
      minimalManagement(current);
      assert.equal(current.membershipStatus, "active");
      const removed = await repository.removeDeletedMember(state.ownerActor, {
        roomId: state.room.id,
        identityId: state.target.identityId,
        expectedGeneration: current.membershipGeneration,
        expectedVersion: current.version,
      });
      assert.equal(removed.membershipStatus, "removed");
      const newcomer = await seedChatMember(fixture.pool);
      await repository.joinRoom(await chatActorFor(newcomer), { roomId: state.room.id });
      const preserved = (await fixture.pool.query<{ sender: string; body: string }>(`SELECT
        "senderIdentityId" AS sender,body FROM chat_room_message WHERE id=$1`,
      [state.retained.message.id])).rows[0];
      assert.deepEqual(preserved, {
        sender: state.target.identityId, body: state.retained.message.body,
      });
      assert(!(await repository.listMessages(state.ownerActor, {
        roomId: state.room.id,
        expectedGeneration: state.ownerMembership.membershipGeneration,
        limit: 100,
      })).items.some(message => message.senderIdentityId === state.target.identityId));
    });
  });

test("self-only departure metadata refreshes CAS after ordinary room access is lost",
  { timeout: 90_000 }, async t => {
    const fixture = await chatFixture(t);
    const repository = createChatRoomRepository(fixture.pool);
    const privateMessages = createMessagingRepository(fixture.pool);

    async function setup() {
      const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const member = await seedChatMember(fixture.pool);
      const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
      const ownerActor = await chatActorFor(owner);
      const memberActor = await chatActorFor(member);
      const adminActor = await chatActorFor(admin);
      const room = await repository.createTutorRoom(ownerActor, {
        name: "Self-only departure metadata", visibility: "public", status: "active",
      });
      const membership = await repository.joinRoom(memberActor, { roomId: room.id });
      const ownerMembership = ownChatMembership(await repository.getMembership(ownerActor, { roomId: room.id }));
      const message = await repository.persistMessage(ownerActor, {
        roomId: room.id,
        expectedGeneration: ownerMembership.membershipGeneration,
        body: "Synthetic private cursor boundary.",
      });
      return { owner, member, ownerActor, memberActor, adminActor, room, membership, message };
    }

    await t.test("fresh actors obtain changed own CAS after blocking, owner loss, expiry and suspension", async () => {
      for (const loss of ["owner block", "owner verification", "expiry", "suspension"] as const) {
        const state = await setup();
        const changed = await repository.changeMembership(state.ownerActor, {
          roomId: state.room.id,
          userId: state.member.userId,
          expectedGeneration: state.membership.membershipGeneration,
          expectedVersion: state.membership.version,
          membershipRole: "moderator",
        });
        assert.notEqual(changed.membershipGeneration, state.membership.membershipGeneration);
        await repository.advanceRead(state.memberActor, {
          roomId: state.room.id,
          expectedGeneration: changed.membershipGeneration,
          sequence: state.message.message.messageSequence,
        });
        if (loss === "owner block") {
          await privateMessages.blockUser(state.ownerActor, state.member.userId);
        } else if (loss === "owner verification") {
          await fixture.pool.query(`UPDATE messaging_profile SET "tutorVerificationStatus"='unverified'
            WHERE "userId"=$1`, [state.owner.userId]);
        } else if (loss === "expiry") {
          await fixture.pool.query('UPDATE chat_room SET "expiresAt"=clock_timestamp() WHERE id=$1', [state.room.id]);
        } else {
          await repository.changeRoomStatus(state.adminActor, {
            roomId: state.room.id, expectedVersion: state.room.version, status: "suspended",
          });
        }
        const freshActor = await chatActorFor(state.member);
        const auditCount = (await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count
          FROM chat_room_audit_event WHERE "roomId"=$1`, [state.room.id])).rows[0].count;
        await assert.rejects(repository.leaveRoom(freshActor, {
          roomId: state.room.id,
          expectedGeneration: state.membership.membershipGeneration,
          expectedVersion: state.membership.version,
        }), error => failure("UNAVAILABLE")(error)
          && error instanceof ChatRoomError && error.reason === "STALE_MEMBERSHIP");

        for (let phase = 0; phase < 2; phase++) {
          await assert.rejects(repository.getMembership(freshActor, {
            roomId: state.room.id,
          }), failure("UNAVAILABLE"));
          await assert.rejects(repository.listMessages(freshActor, {
            roomId: state.room.id, expectedGeneration: changed.membershipGeneration, limit: 10,
          }), failure("UNAVAILABLE"));
          await assert.rejects(repository.listMembers(freshActor, {
            roomId: state.room.id, limit: 10,
          }), failure("UNAVAILABLE"));
          if (phase === 0) {
            const current = await repository.getMembershipForDeparture(freshActor, { roomId: state.room.id });
            minimalManagement(current);
            assert.deepEqual(current, {
              roomId: state.room.id,
              identityId: state.member.identityId,
              membershipRole: "moderator",
              membershipStatus: "active",
              membershipGeneration: changed.membershipGeneration,
              version: changed.version,
            });
          }
        }
        const current = await repository.getMembershipForDeparture(freshActor, { roomId: state.room.id });
        const left = await repository.leaveRoom(freshActor, {
          roomId: state.room.id,
          expectedGeneration: current.membershipGeneration,
          expectedVersion: current.version,
        });
        assert.equal(left.membershipStatus, "left");
        assert.equal(left.lastReadSequence, state.message.message.messageSequence);
        await assert.rejects(repository.getMembershipForDeparture(freshActor, {
          roomId: state.room.id,
        }), failure("UNAVAILABLE"));
        const events = (await fixture.pool.query<{
          actor: string; target: string; metadata: Record<string, string>;
        }>(`SELECT "actorIdentityId" AS actor,"targetIdentityId" AS target,metadata
          FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"='voluntary_departure'`,
        [state.room.id])).rows;
        assert.deepEqual(events, [{
          actor: state.member.identityId,
          target: state.member.identityId,
          metadata: { previousStatus: "active", status: "left" },
        }]);
        assert.equal((await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count
          FROM chat_room_audit_event WHERE "roomId"=$1`, [state.room.id])).rows[0].count, auditCount + 1);
      }
    });

    await t.test("owners, restricted members, nonmembers and forged peer selectors receive no departure state", async () => {
      const state = await setup();
      await assert.rejects(repository.getMembershipForDeparture(state.ownerActor, {
        roomId: state.room.id,
      }), failure("UNAVAILABLE"));
      const outsider = await seedChatMember(fixture.pool);
      const outsiderActor = await chatActorFor(outsider);
      await assert.rejects(repository.getMembershipForDeparture(outsiderActor, {
        roomId: state.room.id,
      }), failure("UNAVAILABLE"));
      const restricted = await repository.changeMembership(state.ownerActor, {
        roomId: state.room.id,
        userId: state.member.userId,
        expectedGeneration: state.membership.membershipGeneration,
        expectedVersion: state.membership.version,
        membershipStatus: "restricted",
      });
      await assert.rejects(repository.getMembershipForDeparture(state.memberActor, {
        roomId: state.room.id,
      }), failure("UNAVAILABLE"));
      await assert.rejects(repository.leaveRoom(state.memberActor, {
        roomId: state.room.id,
        expectedGeneration: restricted.membershipGeneration,
        expectedVersion: restricted.version,
      }), failure("UNAVAILABLE"));
      type DepartureInput = Parameters<typeof repository.getMembershipForDeparture>[1];
      for (const input of [
        { roomId: state.room.id, userId: state.owner.userId },
        { roomId: state.room.id, identityId: state.owner.identityId },
        { roomId: state.room.id, expectedGeneration: "0" },
        { roomId: state.room.id, authority: "platform_admin" },
      ]) {
        await assert.rejects(repository.getMembershipForDeparture(state.memberActor,
          input as DepartureInput), failure("INVALID_INPUT"));
      }
      assert.equal((await fixture.pool.query<{ count: number }>(`SELECT count(*)::int AS count
        FROM chat_room_audit_event WHERE "roomId"=$1 AND "eventType"='voluntary_departure'`,
      [state.room.id])).rows[0].count, 0);
    });

    await t.test("a retained actor with a revoked session cannot refresh departure CAS", async () => {
      const state = await setup();
      const actor = await chatActorFor(state.member);
      minimalManagement(await repository.getMembershipForDeparture(actor, { roomId: state.room.id }));
      await fixture.pool.query("DELETE FROM session WHERE id=$1", [state.member.sessionId]);
      await assert.rejects(repository.getMembershipForDeparture(actor, {
        roomId: state.room.id,
      }), failure("AUTHENTICATION_REQUIRED"));
    });
  });
