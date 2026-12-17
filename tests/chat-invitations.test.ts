import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingActorResolver } from "../src/lib/messaging/actor.js";
import { roomInvitationDefaults, validateRoomInvitationOptions } from "../src/lib/chat-rooms/invitation-config.js";
import { createRoomWorkflowTokenCodec } from "../src/lib/chat-rooms/invitation-token.js";
import { createRoomInvitationRepository } from "../src/lib/chat-rooms/invitation-repository.js";
import { ChatRoomError } from "../src/lib/chat-rooms/types.js";

const secret = "room-invitation-unit-test-secret-at-least-32";
const actor = (userId: string, sessionId: string) => createMessagingActorResolver(async () => ({ user: { id: userId }, session: { id: sessionId } }))(new Headers());
const conflict = (error: unknown) => error instanceof ChatRoomError && error.code === "CONFLICT";

test("workflow durations and independent budgets have centrally bounded defaults", () => {
  assert.equal(roomInvitationDefaults.invitationDurationSeconds, 7 * 86_400);
  assert.equal(roomInvitationDefaults.declineCooldownSeconds, 86_400);
  assert.equal(roomInvitationDefaults.reinvitationCooldownSeconds, 86_400);
  assert.equal(validateRoomInvitationOptions({ invitationDurationSeconds: 1, inviteLimit: 1 }).invitationDurationSeconds, 1);
  for (const options of [{ invitationDurationSeconds: 0 }, { declineCooldownSeconds: -1 }, { reinvitationCooldownSeconds: 3_000_000 }, { inviteLimit: 31 }, { readLimit: 301 }, { writeLimit: 61 }]) assert.throws(() => validateRoomInvitationOptions(options), error => error instanceof ChatRoomError && error.code === "INVALID_INPUT");
});

test("workflow action/cursor tokens conceal recipient identity and bind original account/session/room/action", async () => {
  const first = await actor("owner", "original-session"), other = await actor("other", "other-session"), newSession = await actor("owner", "new-session");
  const codec = createRoomWorkflowTokenCodec(secret), roomId = randomUUID();
  const data = { id: randomUUID(), version: "9007199254740993", targetUserId: "protected-account", targetIdentityId: randomUUID() };
  const token = codec.encode(first, roomId, "approve-request", data);
  assert.deepEqual(codec.decode(first, roomId, "approve-request", token), data);
  for (const [who, room, action] of [[other, roomId, "approve-request"], [newSession, roomId, "approve-request"], [first, randomUUID(), "approve-request"], [first, roomId, "decline-request"]] as const) assert.throws(() => codec.decode(who, room, action, token), conflict);
  assert(!Buffer.from(token.slice(3), "base64url").toString("utf8").includes(data.targetUserId));
});

test("malformed or tampered workflow tokens and oversized claims fail closed", async () => {
  const current = await actor("member", "session"), codec = createRoomWorkflowTokenCodec(secret), roomId = randomUUID();
  const token = codec.encode(current, roomId, "request", { id: randomUUID(), generation: null });
  for (const candidate of [null, "", token + "=", token.slice(0, -8) + "AAAAAAAA", "v1." + "A".repeat(3100)]) assert.throws(() => codec.decode(current, roomId, "request", candidate), conflict);
  assert.throws(() => codec.decode(current, roomId, "request", codec.encode(current, roomId, "request", { id: "x".repeat(501) })), conflict);
  assert.throws(() => createRoomWorkflowTokenCodec("short"));
});

test("workflow inputs reject client authority and unbounded request-action batches before connecting", async () => {
  const current = await actor("member", "session"), pool = { connect: async (): Promise<never> => { throw new Error("Unexpected connection"); } };
  const repository = createRoomInvitationRepository(pool, { secret });
  const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";
  assert.throws(() => repository.mutate(current, { roomId: randomUUID(), action: "request", token: "invalid", userId: "other" } as never), invalid);
  assert.throws(() => repository.getRoomRequestActions(current, { roomIds: Array.from({ length: 13 }, randomUUID) }), invalid);
  assert.throws(() => repository.searchRecipients(current, { roomId: randomUUID(), search: "a" }), invalid);
  assert.throws(() => repository.searchRecipients(current, { roomId: randomUUID(), search: "Test", limit: 11 }), invalid);
});
