import assert from "node:assert/strict";
import { test } from "node:test";
import { presentAdminAuditEvent } from "../src/lib/chat-rooms/admin-presentation.js";
import { canChangeRoomStatus, canReadRoomMessages } from "../src/lib/chat-rooms/permissions.js";
import type { ChatRoom, ChatRoomAccount, RoomPolicyContext } from "../src/lib/chat-rooms/types.js";

const now = Date.parse("2026-12-17T12:00:00Z");
const owner: ChatRoomAccount = {
  identityId: "owner", userId: "owner", role: "tutor", activeBan: false,
  ageCategory: "adult", messagingStatus: "enabled", tutorVerificationStatus: "verified",
};
const suspended: ChatRoom = {
  id: "room", ownershipType: "tutor", ownerIdentityId: "owner", createdByIdentityId: "owner",
  name: "Suspended teaching room", description: null, subject: null, educationLevel: null,
  visibility: "public", audience: "adults", status: "suspended", postingMode: "all_members",
  maxMembers: 30, rules: null, nextMessageSequence: "2", version: "1",
  createdAt: "2026-12-17T11:00:00Z", updatedAt: "2026-12-17T11:30:00Z", archivedAt: null, expiresAt: null,
};
const administrator: RoomPolicyContext = {
  actor: { ...owner, identityId: "admin", userId: "admin", role: "admin" },
  owner, room: suspended, now, membership: null, blockConflict: false,
};

test("suspension requires an explicit restoration decision before ordinary archival", () => {
  assert.deepEqual(canChangeRoomStatus(administrator, "archived"), { allowed: false, reason: "INVALID_TRANSITION" });
  for (const status of ["draft", "active", "locked"] as const) {
    assert.equal(canChangeRoomStatus(administrator, status).allowed, true);
  }
  assert.equal(canChangeRoomStatus({ ...administrator, actor: owner }, "active").allowed, false);
  assert.equal(canChangeRoomStatus({ ...administrator, actor: owner }, "archived").allowed, false);
  assert.equal(canReadRoomMessages(administrator).allowed, false);
  assert.equal(canChangeRoomStatus({ ...administrator, room: { ...suspended, status: "active" } }, "archived").allowed, true);
});

for (const [label, changes] of [
  ["ineligible owner", { owner: { ...owner, tutorVerificationStatus: "suspended" } }],
  ["expired room", { room: { ...suspended, expiresAt: "2026-12-17T11:59:59Z" } }],
  ["unsupported audience", { room: { ...suspended, audience: "supervised" } }],
] as const) {
  test(`explicit restoration still checks ${label} while preserving safe draft recovery`, () => {
    const context = { ...administrator, ...changes };
    assert.equal(canChangeRoomStatus(context, "active").allowed, false);
    assert.equal(canChangeRoomStatus(context, "locked").allowed, false);
    assert.equal(canChangeRoomStatus(context, "draft").allowed, true);
    assert.equal(canChangeRoomStatus(context, "archived").allowed, false);
  });
}

test("creation audit presentation distinguishes authoritative initial draft status", () => {
  assert.equal(presentAdminAuditEvent("room_created", null, "draft"), "Room created as draft");
});

test("creation audit presentation distinguishes immediate publication", () => {
  assert.equal(presentAdminAuditEvent("room_created", null, "active"), "Room created and published");
});

test("legacy creation audits are not inferred from current room state", () => {
  assert.equal(presentAdminAuditEvent("room_created", null, null), "Room created");
  assert.equal(presentAdminAuditEvent("room_created", null, "archived"), "Room created");
  assert.equal(presentAdminAuditEvent("room_status_changed", "draft", "active"), "Room published");
  assert.equal(presentAdminAuditEvent("room_status_changed", "locked", "active"), "Room unlocked");
  assert.equal(presentAdminAuditEvent("room_status_changed", "suspended", "active"), "Room restored");
});
