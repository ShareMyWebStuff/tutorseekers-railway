import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { createRoomMemberActionCodec } from "../src/lib/chat-rooms/member-action-token.js";
import { createRoomMembershipRepository } from "../src/lib/chat-rooms/membership-repository.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";

const secret = "disposable-room-membership-unit-test-secret-32";
const actor = (userId: string, sessionId: string) => createMessagingActorResolver(async () => ({ user: { id: userId }, session: { id: sessionId } }))(new Headers());
const conflict = (error: unknown) => error instanceof ChatRoomError && error.code === "CONFLICT";

test("opaque membership action tokens bind the original user, session, room and action", async () => {
  const first = await actor("member-a", "session-a"), switched = await actor("member-b", "session-b"), renewed = await actor("member-a", "session-new");
  const codec = createRoomMemberActionCodec(secret), roomId = randomUUID();
  const fence = { status: "active", generation: "9007199254740993", version: "9007199254740995" } as const;
  const token = codec.encode(first, roomId, "leave", fence);
  assert.deepEqual(codec.decode(first, roomId, "leave", token), fence);
  for (const [who, room, action] of [[switched, roomId, "leave"], [renewed, roomId, "leave"], [first, randomUUID(), "leave"], [first, roomId, "join"]] as const) assert.throws(() => codec.decode(who, room, action, token), conflict);
  const decodedBytes = Buffer.from(token.slice(3), "base64url").toString("utf8");
  for (const hidden of [roomId, "member-a", "session-a", fence.generation, fence.version]) assert(!decodedBytes.includes(hidden));
});

test("tokens retain absence and prior LEFT state without exposing membership counters", async () => {
  const member = await actor("member", "session"), codec = createRoomMemberActionCodec(secret), roomId = randomUUID();
  assert.equal(codec.decode(member, roomId, "join", codec.encode(member, roomId, "join", null)), null);
  const left = { status: "left", generation: "12", version: "15" } as const;
  assert.deepEqual(codec.decode(member, roomId, "join", codec.encode(member, roomId, "join", left)), left);
});

test("malformed, altered and structurally invalid membership tokens fail closed", async () => {
  const member = await actor("member", "session"), codec = createRoomMemberActionCodec(secret), roomId = randomUUID();
  const token = codec.encode(member, roomId, "join", null);
  for (const value of [null, "", "v1." + "A".repeat(800), token.slice(0, -8) + "AAAAAAAA", token + "=", "v1.not-ciphertext"]) assert.throws(() => codec.decode(member, roomId, "join", value), conflict);
  for (const value of [{ status: "banned", generation: "1", version: "1" }, { status: "active", generation: "01", version: "0" }, { status: "active", generation: "0", version: "9223372036854775808" }]) {
    const token = codec.encode(member, roomId, "leave", value as never);
    assert.throws(() => codec.decode(member, roomId, "leave", token), conflict);
  }
  assert.throws(() => createRoomMemberActionCodec("short"));
});

test("membership repository rejects target identities, stale client counters and unsupported budget options before connecting", async () => {
  const member = await actor("member", "session");
  const pool = { connect: async (): Promise<never> => { throw new Error("Unexpected database connection."); } };
  const repository = createRoomMembershipRepository(pool, { secret });
  for (const claim of [{ userId: "other" }, { identityId: randomUUID() }, { membershipRole: "moderator" }, { membershipStatus: "active" }, { expectedGeneration: "0" }, { expectedVersion: "0" }]) {
    assert.throws(() => repository.join(member, { roomId: randomUUID(), token: "fake", ...claim }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
    assert.throws(() => repository.leave(member, { roomId: randomUUID(), token: "fake", ...claim }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
  }
  assert.throws(() => repository.getRoomActions(member, { roomIds: Array.from({ length: 13 }, randomUUID) }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
  for (const writeLimit of [0, 61, 1.2, Number.NaN]) assert.throws(() => createRoomMembershipRepository(pool, { secret, writeLimit }), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
});
