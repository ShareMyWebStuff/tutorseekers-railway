import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError, type ChatRoomMember } from "../../src/lib/chat-rooms/types.js";
import type { TrustedMessagingActor } from "../../src/lib/messaging/actor.js";
import {
  chatActorFor,
  chatFixture,
  ownChatMembership,
  seedChatMember,
  waitForChatCondition,
} from "../chat-test-helpers.js";

type Outcome<Value> = Readonly<{ value: Value }> | Readonly<{ error: unknown }>;
type WaitingSession = Readonly<{ pid: number; query: string }>;

function outcome<Value>(operation: Promise<Value>): Promise<Outcome<Value>> {
  return operation.then(value => ({ value }), (error: unknown) => ({ error }));
}

function success<Value>(result: Outcome<Value>): Value {
  assert("value" in result, "The real PostgreSQL operation must succeed.");
  return result.value;
}

function denied(result: Outcome<unknown>): void {
  assert("error" in result, "A later cursor operation must observe the committed revocation.");
  assert(result.error instanceof ChatRoomError);
  assert.equal(result.error.code, "UNAVAILABLE");
}

async function backendPid(client: PoolClient): Promise<number> {
  return (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
}

async function waitingBehind(pool: Pool, blockerPid: number, message: string, query?: RegExp): Promise<WaitingSession> {
  let waiting: WaitingSession | undefined;
  await waitForChatCondition(async () => {
    const rows = (await pool.query<WaitingSession>(`SELECT pid,query
      FROM pg_stat_activity
      WHERE datname=current_database()
        AND wait_event_type='Lock'
        AND $1=ANY(pg_blocking_pids(pid))`, [blockerPid])).rows;
    waiting = rows.find(row => query === undefined || query.test(row.query));
    return waiting !== undefined;
  }, message, 1_500);
  assert(waiting);
  return waiting;
}

/** Add one real advisory wait immediately before the actual cursor UPDATE.
 * Authentication, room/member locks, SQL, triggers and commits remain real.
 * The wrapper does not change the statement or create a replacement result. */
function gatedCursorPool(pool: Pool, key: string): Pick<Pool, "connect"> {
  return {
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, property) {
          const method: unknown = Reflect.get(target, property, target);
          if (property === "query" && typeof method === "function") {
            return (statement: unknown, ...parameters: unknown[]) => {
              if (typeof statement === "string"
                && /^\s*UPDATE chat_room_member SET "lastReadSequence"=/.test(statement)) {
                return (async () => {
                  await target.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
                  return Reflect.apply(method, target, [statement, ...parameters]);
                })();
              }
              return Reflect.apply(method, target, [statement, ...parameters]);
            };
          }
          return typeof method === "function" ? method.bind(target) : method;
        },
      });
    },
  };
}

async function holdCursor(
  pool: Pool,
  actor: TrustedMessagingActor,
  roomId: string,
  generation: string,
  sequence: string,
) {
  const gate = await pool.connect();
  let gateOpen = false;
  let closed = false;
  let pending: Promise<Outcome<ChatRoomMember>> | undefined;
  try {
    const key = String(randomInt(1, 2_147_483_647));
    const gatePid = await backendPid(gate);
    await gate.query("BEGIN");
    gateOpen = true;
    await gate.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
    const controlled = createChatRoomRepository(gatedCursorPool(pool, key));
    pending = outcome(controlled.advanceRead(actor, {
      roomId, expectedGeneration: generation, sequence,
    }));
    const reader = await waitingBehind(pool, gatePid,
      "The actual cursor operation did not reach its advisory gate.", /pg_advisory_xact_lock/);
    const operation = pending;

    return {
      readerPid: reader.pid,
      gatePid,
      operation,
      async release() {
        if (gateOpen) {
          await gate.query("COMMIT");
          gateOpen = false;
        }
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        try {
          if (gateOpen) {
            await gate.query("ROLLBACK");
            gateOpen = false;
          }
          await operation;
        } finally {
          gate.release();
        }
      },
    };
  } catch (error) {
    try {
      if (gateOpen) {
        await gate.query("ROLLBACK");
      }
      await pending;
    } finally {
      gate.release();
    }
    throw error;
  }
}

test("narrow cursor locks preserve independent progress, monotonicity and revocation ordering",
  { timeout: 90_000 }, async t => {
    const fixture = await chatFixture(t, { maxConnections: 8 });
    const repository = createChatRoomRepository(fixture.pool);

    async function setup() {
      const owner = await seedChatMember(fixture.pool, { role: "tutor", tutorVerificationStatus: "verified" });
      const first = await seedChatMember(fixture.pool);
      const second = await seedChatMember(fixture.pool);
      const admin = await seedChatMember(fixture.pool, { role: "admin", noProfile: true });
      const ownerActor = await chatActorFor(owner);
      const firstActor = await chatActorFor(first);
      const secondActor = await chatActorFor(second);
      const adminActor = await chatActorFor(admin);
      const room = await repository.createTutorRoom(ownerActor, {
        name: "Cursor locking regression", visibility: "public", status: "active",
      });
      const firstMembership = await repository.joinRoom(firstActor, { roomId: room.id });
      const secondMembership = await repository.joinRoom(secondActor, { roomId: room.id });
      const ownerMembership = ownChatMembership(await repository.getMembership(ownerActor, { roomId: room.id }));
      for (let index = 0; index < 10; index++) {
        await repository.persistMessage(ownerActor, {
          roomId: room.id,
          expectedGeneration: ownerMembership.membershipGeneration,
          body: "Synthetic cursor boundary " + String(index + 1),
        });
      }
      return {
        owner, first, second, ownerActor, firstActor, secondActor, adminActor,
        room, firstMembership, secondMembership,
      };
    }

    await t.test("another member commits while the first member retains its room SHARE and own row lock", async () => {
      const state = await setup();
      const held = await holdCursor(fixture.pool, state.firstActor, state.room.id,
        state.firstMembership.membershipGeneration, "5");
      let firstSettled = false;
      void held.operation.then(() => { firstSettled = true; });
      let independent: Promise<Outcome<ChatRoomMember>> | undefined;
      let independentResult: Outcome<ChatRoomMember> | undefined;
      try {
        independent = outcome(repository.advanceRead(state.secondActor, {
          roomId: state.room.id,
          expectedGeneration: state.secondMembership.membershipGeneration,
          sequence: "10",
        }));
        void independent.then(result => { independentResult = result; });
        await waitForChatCondition(() => independentResult !== undefined,
          "An independent member cursor was serialized behind the held room reader.", 1_500);
        assert(independentResult);
        assert.equal(success(independentResult).lastReadSequence, "10");
        assert.equal(firstSettled, false);
        assert.equal((await waitingBehind(fixture.pool, held.gatePid,
          "The first member must still hold its original cursor gate.")).pid, held.readerPid);
        const stored = (await fixture.pool.query<{ read: string }>(`SELECT "lastReadSequence"::text AS read
          FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`,
        [state.room.id, state.second.identityId])).rows[0];
        assert.equal(stored.read, "10");
        await held.release();
        assert.equal(success(await held.operation).lastReadSequence, "5");
      } finally {
        await held.close();
        await independent;
      }
    });

    await t.test("a same-member lower request waits on the member row and reloads the committed higher cursor", async () => {
      const state = await setup();
      const held = await holdCursor(fixture.pool, state.firstActor, state.room.id,
        state.firstMembership.membershipGeneration, "10");
      let lower: Promise<Outcome<ChatRoomMember>> | undefined;
      try {
        lower = outcome(repository.advanceRead(state.firstActor, {
          roomId: state.room.id,
          expectedGeneration: state.firstMembership.membershipGeneration,
          sequence: "5",
        }));
        const waiter = await waitingBehind(fixture.pool, held.readerPid,
          "The same-member cursor must wait on its actual membership row.",
          /FROM chat_room_member m[\s\S]*FOR UPDATE/);
        assert.notEqual(waiter.pid, held.readerPid);
        await held.release();
        assert.equal(success(await held.operation).lastReadSequence, "10");
        assert.equal(success(await lower).lastReadSequence, "10");
        const current = ownChatMembership(await repository.getMembership(state.firstActor, { roomId: state.room.id }));
        assert.equal(current.lastReadSequence, "10");
        assert.equal(current.membershipGeneration, state.firstMembership.membershipGeneration);
      } finally {
        await held.close();
        await lower;
      }
    });

    for (const revocation of ["room suspension", "membership restriction", "owner verification loss"] as const) {
      await t.test(revocation + " waits for an earlier cursor and denies subsequent cursor activity", async () => {
        const state = await setup();
        const held = await holdCursor(fixture.pool, state.firstActor, state.room.id,
          state.firstMembership.membershipGeneration, "5");
        let mutation: Promise<Outcome<unknown>> | undefined;
        try {
          if (revocation === "room suspension") {
            mutation = outcome(repository.changeRoomStatus(state.adminActor, {
              roomId: state.room.id, expectedVersion: state.room.version, status: "suspended",
            }));
          } else if (revocation === "membership restriction") {
            mutation = outcome(repository.changeMembership(state.adminActor, {
              roomId: state.room.id,
              userId: state.first.userId,
              expectedGeneration: state.firstMembership.membershipGeneration,
              expectedVersion: state.firstMembership.version,
              membershipStatus: "restricted",
            }));
          } else {
            // Eligibility is changed on an independent real PostgreSQL session.
            // Its UPDATE must wait for the canonical reader's profile SHARE.
            mutation = outcome(fixture.pool.query(`UPDATE messaging_profile
              SET "tutorVerificationStatus"='unverified' WHERE "userId"=$1`, [state.owner.userId]));
          }
          const waiter = await waitingBehind(fixture.pool, held.readerPid,
            "The revocation must wait behind the authorized cursor's protective locks.");
          assert.notEqual(waiter.pid, held.readerPid);
          await held.release();
          assert.equal(success(await held.operation).lastReadSequence, "5");
          success(await mutation);
          denied(await outcome(repository.advanceRead(state.firstActor, {
            roomId: state.room.id,
            expectedGeneration: state.firstMembership.membershipGeneration,
            sequence: "10",
          })));
          const stored = (await fixture.pool.query<{ read: string; status: string }>(`SELECT
            "lastReadSequence"::text AS read,"membershipStatus" AS status
            FROM chat_room_member WHERE "roomId"=$1 AND "identityId"=$2`,
          [state.room.id, state.first.identityId])).rows[0];
          assert.equal(stored.read, "5");
          assert.equal(stored.status, revocation === "membership restriction" ? "restricted" : "active");
        } finally {
          await held.close();
          await mutation;
        }
      });
    }
  });

