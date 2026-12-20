import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { managedMemberReasonCodes } from "../shared/chat-room-member-management";
import { validateManagedMemberActionInput } from "../src/lib/chat-rooms/member-management-validation";
import { ChatRoomError } from "../src/lib/chat-rooms/types";

const request = { token: `v1.${"a".repeat(100)}`, clientActionId: randomUUID(), reasonCode: "harassment" as const, confirmed: true as const };
const invalid = (error: unknown) => error instanceof ChatRoomError && error.code === "INVALID_INPUT";

test("membership actions require an issued opaque token, operation reference and deliberate confirmation", () => {
  assert.deepEqual(validateManagedMemberActionInput(request), request);
  for (const change of [{ token: "identity-id" }, { token: "v1." + "a".repeat(3001) }, { clientActionId: "invalid" }, { confirmed: false }, { confirmed: "true" }, { confirmed: undefined }])
    assert.throws(() => validateManagedMemberActionInput({ ...request, ...change }), invalid);
});
test("membership actions reject caller-supplied identities, roles, ownership and concurrency claims", () => {
  for (const key of ["actorIdentityId", "userId", "targetIdentityId", "roomId", "action", "authority", "membershipRole", "membershipStatus", "expectedGeneration", "expectedVersion", "restrictionRevision", "isOwner"])
    assert.throws(() => validateManagedMemberActionInput({ ...request, [key]: "forged" }), invalid);
});
test("approved membership reasons are explicit and Other requires protected explanatory information", () => {
  assert.equal(managedMemberReasonCodes.length, 9);
  for (const reasonCode of managedMemberReasonCodes) {
    const result = validateManagedMemberActionInput({ ...request, reasonCode, notes: " A specific fictional reason. " });
    assert.equal(result.reasonCode, reasonCode); assert.equal(result.notes, "A specific fictional reason.");
  }
  for (const notes of [undefined, "", " \n\t "]) assert.throws(() => validateManagedMemberActionInput({ ...request, reasonCode: "other", notes }), invalid);
  assert.throws(() => validateManagedMemberActionInput({ ...request, reasonCode: "invented" }), invalid);
});
test("protected notes are bounded by Unicode characters and reject invalid database text", () => {
  assert.equal(validateManagedMemberActionInput({ ...request, notes: "😀".repeat(2000) }).notes, "😀".repeat(2000));
  for (const notes of ["x".repeat(2001), "😀".repeat(2001), "bad\0text", "bad\ud800text", 7, { reason: "nested" }])
    assert.throws(() => validateManagedMemberActionInput({ ...request, notes }), invalid);
});
test("plain-text moderation notes never become caller-selected audit metadata", () => {
  const notes = "<strong>Literal fictional text</strong>\nwith a separate line.";
  assert.equal(validateManagedMemberActionInput({ ...request, notes }).notes, notes);
  assert.throws(() => validateManagedMemberActionInput({ ...request, notes, metadata: { reason: notes } }), invalid);
});
test("action inputs normalize omitted or empty optional notes without changing the operation identity", () => {
  for (const notes of [undefined, "", " \t "]) assert.deepEqual(validateManagedMemberActionInput({ ...request, notes }), request);
  assert.equal(validateManagedMemberActionInput({ ...request, notes: "Meaningful note" }).clientActionId, request.clientActionId);
});
