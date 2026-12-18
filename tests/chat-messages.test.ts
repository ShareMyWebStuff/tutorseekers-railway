import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { createRoomMessageTokenCodec } from "../src/lib/chat-rooms/message-token.js";
import { createRoomMessageRepository } from "../src/lib/chat-rooms/message-repository.js";
import { roomMessageLimits } from "../src/lib/chat-rooms/message-config.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";

const secret = "disposable-room-message-unit-test-secret-32";
const actor = (userId: string, sessionId: string) => createMessagingActorResolver(async () => ({ user: { id: userId }, session: { id: sessionId } }))(new Headers());
const conflict = (error: unknown) => error instanceof ChatRoomError && error.code === "CONFLICT";
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";

test("message page and memory limits are bounded independently of posting budgets", () => {
  assert.equal(roomMessageLimits.initialPage, 50); assert.equal(roomMessageLimits.maximumPage, 100); assert.equal(roomMessageLimits.visibleIds, 200);
  assert.equal(roomMessageLimits.sendDefault, 30); assert.equal(roomMessageLimits.readDefault, 120);
});
test("message context and cursor tokens bind account/session/room/direction and preserve bigint precision", async () => {
  const current = await actor("member", "session"), switched = await actor("other", "session-other"), renewed = await actor("member", "new-session");
  const codec = createRoomMessageTokenCodec(secret), roomId = randomUUID(), fence = { generation: "9007199254740993", history: "9007199254740995", revision: "2" };
  const token = codec.encode(current, roomId, "context", fence);
  assert.deepEqual(codec.decode(current, roomId, "context", token), fence);
  for (const [who, room, kind] of [[switched, roomId, "context"], [renewed, roomId, "context"], [current, randomUUID(), "context"], [current, roomId, "after"]] as const) assert.throws(() => codec.decode(who, room, kind, token), conflict);
  const after = codec.encode(current, roomId, "after", { ...fence, position: "9007199254740998" });
  assert.equal(codec.decode(current, roomId, "after", after).position, "9007199254740998");
  assert.throws(() => codec.decode(current, roomId, "before", after), conflict);
  for (const hidden of ["member", "session", fence.history, roomId]) assert(!Buffer.from(token.slice(3), "base64url").toString("utf8").includes(hidden));
});
test("malformed message tokens, invalid fences and impossible before-zero anchors fail closed", async () => {
  const current = await actor("member", "session"), codec = createRoomMessageTokenCodec(secret), roomId = randomUUID(), fence = { generation: "0", history: "1", revision: "0" };
  const token = codec.encode(current, roomId, "context", fence);
  for (const value of [null, "", "v1." + "A".repeat(1600), token + "=", token.slice(0, -8) + "AAAAAAAA"]) assert.throws(() => codec.decode(current, roomId, "context", value), conflict);
  assert.throws(() => codec.decode(current, roomId, "context", codec.encode(current, roomId, "context", { ...fence, generation: "01" })), conflict);
  assert.throws(() => codec.decode(current, roomId, "before", codec.encode(current, roomId, "before", { ...fence, position: "0" })), conflict);
  assert.equal(codec.decode(current, roomId, "after", codec.encode(current, roomId, "after", { ...fence, position: "0" })).position, "0");
  assert.throws(() => createRoomMessageTokenCodec("short"));
});
test("message repository rejects client identity/counters, invalid pagination and oversized visible-ID validation before connecting", async () => {
  const current = await actor("member", "session"), pool = { connect: async (): Promise<never> => { throw new Error("Unexpected connection"); } }, repository = createRoomMessageRepository(pool, { secret });
  const roomId = randomUUID();
  for (const claims of [{ senderIdentityId: randomUUID() }, { userId: "other" }, { expectedGeneration: "0" }, { messageSequence: "4" }, { membershipRole: "moderator" }]) assert.throws(() => repository.send(current, { roomId, context: "x", body: "Hello", clientMessageId: randomUUID(), ...claims }), invalid);
  for (const value of [0, 101, 1.5, Number.NaN]) assert.throws(() => repository.read(current, { roomId, context: "x", limit: value }), invalid);
  assert.throws(() => repository.read(current, { roomId, context: "x", before: "x", after: "y" }), invalid);
  assert.throws(() => repository.validateVisible(current, { roomId, context: "x", ids: Array.from({ length: 201 }, randomUUID) }), invalid);
  for (const body of ["", " \n\t ", "😀".repeat(10_001), "\ud800", "\u0000"]) assert.throws(() => repository.send(current, { roomId, context: "x", body, clientMessageId: randomUUID() }), invalid);
  for (const options of [{ sendLimit: 61 }, { readLimit: 301 }, { sendLimit: 0 }, { readLimit: 1.2 }]) assert.throws(() => createRoomMessageRepository(pool, { secret, ...options }), invalid);
});
