import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canChangeMembership,
  canClearMembershipRestriction,
  canLeaveRoom,
  canManageRoom,
  canReadRoomMessages,
  highestRestrictionAuthority,
  resolveRoomModerationAuthority,
} from "../src/lib/chat-rooms/permissions.js";
import type {
  ChatRoom,
  ChatRoomAccount,
  ChatRoomMember,
  ChatRoomRestriction,
  MembershipChange,
  RoomModerationAuthority,
  RoomPolicyContext,
  RoomRestrictionAuthority,
  RoomRestrictionStatus,
} from "../src/lib/chat-rooms/types.js";

const instant = "2026-12-17T10:00:00.000000Z";
const now = Date.parse(instant);

function account(identityId: string, role: ChatRoomAccount["role"]): ChatRoomAccount {
  return {
    identityId, userId: identityId, role, ageCategory: "adult",
    messagingStatus: "enabled", tutorVerificationStatus: "verified", activeBan: false,
  };
}

function member(identityId = "target", changes: Partial<ChatRoomMember> = {}): ChatRoomMember {
  return {
    roomId: "room", identityId, membershipRole: "member", membershipStatus: "active",
    joinedAt: instant, leftAt: null, membershipGeneration: "0", version: "0",
    restrictionRevision: "0", historyStartSequence: "1", lastReadSequence: "0",
    lastReadAt: null, createdAt: instant, updatedAt: instant, ...changes,
  };
}

function context(authority: RoomModerationAuthority): RoomPolicyContext {
  const actor = authority === "platform_admin" ? account("admin", "admin")
    : authority === "room_owner" ? account("owner", "tutor") : account("actor", "student");
  const room: ChatRoom = {
    id: "room", ownershipType: "tutor", ownerIdentityId: "owner", createdByIdentityId: "owner",
    name: "Algebra class", description: null, subject: null, educationLevel: null, rules: null,
    visibility: "public", audience: "adults", status: "active", postingMode: "all_members",
    maxMembers: 30, nextMessageSequence: "10", version: "0", createdAt: instant,
    updatedAt: instant, archivedAt: null, expiresAt: null,
  };
  return {
    actor, owner: account("owner", "tutor"), room, now, blockConflict: false,
    membership: authority === "platform_admin" ? null : member(actor.identityId!, {
      membershipRole: authority === "room_moderator" ? "moderator" : "member",
    }),
  };
}

function restriction(
  authority: RoomRestrictionAuthority,
  restrictionStatus: RoomRestrictionStatus = "banned",
  changes: Partial<ChatRoomRestriction> = {},
): ChatRoomRestriction {
  return {
    roomId: "room", identityId: "target", authority, restrictionStatus,
    imposedByIdentityId: "protected-deleted-actor", imposedAt: instant, source: "canonical",
    active: true, clearedByIdentityId: null, clearedAt: null, version: "0",
    createdAt: instant, updatedAt: instant, ...changes,
  };
}

function restricted(status: RoomRestrictionStatus = "banned"): ChatRoomMember {
  return member("target", { membershipStatus: status, leftAt: instant, restrictionRevision: "1" });
}

const actors = ["room_member", "room_moderator", "room_owner", "platform_admin"] as const;
const layerAuthorities = ["room_moderator", "room_owner", "platform_admin"] as const;

test("one canonical resolver distinguishes current room and platform authority", () => {
  for (const authority of actors) {
    assert.deepEqual(resolveRoomModerationAuthority(context(authority)), { allowed: true, authority });
  }
  const admin = context("platform_admin");
  const withoutProfile = {
    ...admin, actor: { ...admin.actor!, ageCategory: null, messagingStatus: null, tutorVerificationStatus: null },
  };
  assert.deepEqual(resolveRoomModerationAuthority(withoutProfile), { allowed: true, authority: "platform_admin" });
  assert.equal(canReadRoomMessages(withoutProfile).allowed, false);
  assert(canManageRoom(withoutProfile).allowed);
});

test("resolver uses current eligible bound membership and never cached authority", () => {
  const moderator = context("room_moderator");
  for (const changes of [
    { roomId: "other-room" }, { identityId: "other-actor" },
    { membershipStatus: "banned" as const, leftAt: instant },
    { membershipGeneration: "1" },
  ]) {
    assert.equal(resolveRoomModerationAuthority({
      ...moderator, expectedGeneration: "0", membership: { ...moderator.membership!, ...changes },
    }).allowed, false);
  }
  assert.deepEqual(resolveRoomModerationAuthority({
    ...moderator, membership: { ...moderator.membership!, membershipRole: "member" },
  }), { allowed: true, authority: "room_member" });
  const owner = context("room_owner");
  assert.equal(resolveRoomModerationAuthority({
    ...owner, owner: { ...owner.owner!, tutorVerificationStatus: "unverified" },
  }).allowed, false);
  assert.equal(resolveRoomModerationAuthority({
    ...moderator, actor: { ...moderator.actor!, activeBan: true },
  }).allowed, false);
});

for (const layerAuthority of layerAuthorities) {
  for (const status of ["removed", "restricted", "banned"] as const) {
    test("sole " + layerAuthority + " " + status + " restores only at adequate current authority", () => {
      const target = restricted(status);
      const layers = [restriction(layerAuthority, status)];
      for (const authority of actors) {
        const expected = actors.indexOf(authority) >= actors.indexOf(layerAuthority);
        assert.equal(canChangeMembership(context(authority), target, {
          membershipStatus: "active",
        }, layers).allowed, expected, authority);
        assert.equal(canClearMembershipRestriction(context(authority), target, layers, layerAuthority).allowed,
          expected, authority);
      }
    });
  }
}

test("lower authority cannot weaken or replace a stronger layer through intermediate statuses", () => {
  for (const [actorAuthority, layerAuthority] of [
    ["room_moderator", "room_owner"],
    ["room_moderator", "platform_admin"],
    ["room_owner", "platform_admin"],
  ] as const) {
    for (const membershipStatus of ["active", "removed", "restricted", "banned"] as const) {
      assert.equal(canChangeMembership(context(actorAuthority), restricted(), {
        membershipStatus,
      }, [restriction(layerAuthority)]).allowed, false, actorAuthority + "->" + membershipStatus);
    }
  }
});

test("role changes cannot bypass an effective restriction at any authority", () => {
  for (const actorAuthority of actors) {
    for (const membershipRole of ["member", "moderator"] as const) {
      assert.equal(canChangeMembership(context(actorAuthority), restricted(), {
        membershipRole,
      }, [restriction("room_moderator")]).allowed, false);
      assert.equal(canChangeMembership(context(actorAuthority), restricted(), {
        membershipRole, membershipStatus: "active",
      }, [restriction("room_moderator")]).allowed, false);
    }
  }
});

test("overlapping layers require explicit clear and preserve independent higher layers", () => {
  const layers = [
    restriction("room_moderator", "removed"),
    restriction("room_owner", "restricted"),
    restriction("platform_admin", "banned"),
  ];
  const target = restricted();
  assert.deepEqual(canChangeMembership(context("platform_admin"), target, {
    membershipStatus: "active",
  }, layers), { allowed: false, reason: "INVALID_TRANSITION" });
  for (const authority of layerAuthorities) {
    assert(canClearMembershipRestriction(context("platform_admin"), target, layers, authority).allowed);
  }
  // An owner may not clear even their own layer while a platform layer applies.
  assert.equal(canClearMembershipRestriction(context("room_owner"), target, layers, "room_owner").allowed, false);
  assert.equal(canClearMembershipRestriction(context("room_moderator"), target, layers, "room_moderator").allowed, false);
  assert.equal(highestRestrictionAuthority(layers), "platform_admin");

  const afterAdminClear = layers.filter(layer => layer.authority !== "platform_admin");
  const remaining = restricted("restricted");
  assert(canClearMembershipRestriction(context("room_owner"), remaining, afterAdminClear, "room_moderator").allowed);
  assert(canClearMembershipRestriction(context("room_owner"), remaining, afterAdminClear, "room_owner").allowed);
  assert.equal(canChangeMembership(context("room_owner"), remaining, {
    membershipStatus: "active",
  }, afterAdminClear).allowed, false);
});

test("severity and historical authority are independent and ignore deleted actor account state", () => {
  const layers = [restriction("platform_admin", "removed"), restriction("room_moderator", "banned")];
  assert.equal(highestRestrictionAuthority(layers), "platform_admin");
  assert.equal(canChangeMembership(context("room_owner"), restricted(), {
    membershipStatus: "active",
  }, layers).allowed, false);
  assert(canClearMembershipRestriction(context("platform_admin"), restricted(), layers, "room_moderator").allowed);
  const unknown = restriction("platform_admin", "banned", {
    source: "legacy_unknown", imposedByIdentityId: null,
  });
  assert.equal(canChangeMembership(context("room_owner"), restricted(), {
    membershipStatus: "active",
  }, [unknown]).allowed, false);
  assert(canChangeMembership(context("platform_admin"), restricted(), {
    membershipStatus: "active",
  }, [unknown]).allowed);
});

test("cleared layers retain provenance without retaining restriction authority", () => {
  const cleared = restriction("platform_admin", "banned", {
    active: false, clearedByIdentityId: "admin", clearedAt: instant, version: "1",
  });
  assert.equal(highestRestrictionAuthority([cleared]), null);
  assert(canChangeMembership(context("room_moderator"), member(), {
    membershipStatus: "removed",
  }, [cleared]).allowed);
  assert.equal(canClearMembershipRestriction(context("platform_admin"), member(), [cleared], "platform_admin").allowed, false);
});

test("missing, duplicate, inconsistent or forged restriction snapshots fail closed", () => {
  const target = restricted();
  const canonical = restriction("platform_admin");
  const malformed: readonly ChatRoomRestriction[][] = [
    [],
    [canonical, canonical],
    [restriction("platform_admin", "banned", { roomId: "other-room" })],
    [restriction("platform_admin", "banned", { identityId: "other-person" })],
    [restriction("platform_admin", "removed")],
    [restriction("platform_admin", "banned", { version: "01" })],
    [restriction("platform_admin", "banned", { imposedByIdentityId: null })],
    [restriction("platform_admin", "banned", { active: undefined as unknown as boolean })],
    [restriction("platform_admin", "banned", { clearedByIdentityId: "admin" })],
    [restriction("platform_admin", "banned", { source: "forged" as "canonical" })],
    Array(4).fill(canonical),
  ];
  for (const layers of malformed) {
    assert.equal(canChangeMembership(context("platform_admin"), target, {
      membershipStatus: "active",
    }, layers).allowed, false);
    assert.equal(canClearMembershipRestriction(context("platform_admin"), target, layers, "platform_admin").allowed, false);
  }
  assert.equal(canChangeMembership(context("platform_admin"), target, {
    membershipStatus: "active",
  }, undefined as unknown as readonly ChatRoomRestriction[]).allowed, false);
  assert.equal(canChangeMembership(context("platform_admin"), member(), {
    membershipStatus: "active",
  }, [canonical]).allowed, false);
  assert.equal(canChangeMembership(context("platform_admin"), null, {
    membershipRole: "member",
  }, [canonical]).allowed, false);
});

test("moderators cannot target moderators, owners or themselves; owners can assign room moderators", () => {
  const moderator = context("room_moderator");
  for (const target of [member("owner"), member("actor"), member("other-mod", { membershipRole: "moderator" })]) {
    assert.equal(canChangeMembership(moderator, target, { membershipStatus: "removed" }, []).allowed, false);
  }
  assert.equal(canChangeMembership(moderator, member(), { membershipRole: "moderator" }, []).allowed, false);
  assert(canChangeMembership(context("room_owner"), member(), { membershipRole: "moderator" }, []).allowed);
  assert(canChangeMembership(context("platform_admin"), member("moderator", {
    membershipRole: "moderator",
  }), { membershipRole: "member" }, []).allowed);
});

test("final clears require available active admission while nonfinal platform clears retain suspension", () => {
  const admin = context("platform_admin");
  for (const unavailable of [
    { ...admin, room: { ...admin.room!, status: "suspended" as const } },
    { ...admin, room: { ...admin.room!, expiresAt: instant } },
    { ...admin, owner: { ...admin.owner!, tutorVerificationStatus: "unverified" as const } },
  ]) {
    assert.equal(canClearMembershipRestriction(unavailable, restricted(), [
      restriction("platform_admin"),
    ], "platform_admin").allowed, false);
    assert(canClearMembershipRestriction(unavailable, restricted(), [
      restriction("platform_admin"), restriction("room_owner", "restricted"),
    ], "platform_admin").allowed);
  }
});

test("explicit clear targets a present single authority and cannot assert caller authority", () => {
  assert.equal(canClearMembershipRestriction(context("platform_admin"), restricted(), [
    restriction("room_owner"),
  ], "platform_admin").allowed, false);
  assert.equal(canClearMembershipRestriction(context("platform_admin"), restricted(), [
    restriction("room_owner"),
  ], "room_member" as RoomRestrictionAuthority).allowed, false);
  assert.equal(canChangeMembership(context("room_owner"), member(), {
    membershipStatus: "removed", authority: "platform_admin",
  } as MembershipChange, []).allowed, false);
});

test("a same-authority restriction can strengthen but requires explicit clear before weakening", () => {
  for (const authority of layerAuthorities) {
    const actor = context(authority);
    assert(canChangeMembership(actor, restricted("removed"), {
      membershipStatus: "banned",
    }, [restriction(authority, "removed")]).allowed);
    assert(canChangeMembership(actor, restricted(), {
      membershipStatus: "banned",
    }, [restriction(authority)]).allowed);
    for (const status of ["removed", "restricted"] as const) {
      assert.deepEqual(canChangeMembership(actor, restricted(), {
        membershipStatus: status,
      }, [restriction(authority)]), { allowed: false, reason: "INVALID_TRANSITION" });
    }
  }
  // Adding an independent higher-authority layer does not erase a lower ban.
  assert(canChangeMembership(context("platform_admin"), restricted(), {
    membershipStatus: "removed",
  }, [restriction("room_moderator")]).allowed);
});

test("a request cannot assign a role after imposing an involuntary restriction in the same mutation", () => {
  for (const authority of actors) {
    for (const membershipStatus of ["removed", "restricted", "banned"] as const) {
      for (const membershipRole of ["member", "moderator"] as const) {
        assert.deepEqual(canChangeMembership(context(authority), member(), {
          membershipStatus, membershipRole,
        }, []), { allowed: false, reason: "INVALID_TRANSITION" });
      }
    }
  }
  assert(canChangeMembership(context("room_owner"), member(), {
    membershipStatus: "active", membershipRole: "moderator",
  }, []).allowed);
});

test("generic LEFT is rejected for every actor, target and prior status", () => {
  const forcedLeft = { membershipStatus: "left" } as unknown as MembershipChange;
  for (const authority of actors) {
    for (const membershipStatus of ["active", "left", "removed", "restricted", "banned"] as const) {
      const target = member("target", { membershipStatus });
      assert.deepEqual(canChangeMembership(context(authority), target, forcedLeft, []), {
        allowed: false, reason: "INVALID_TRANSITION",
      });
    }
    const self = context(authority);
    assert.equal(canChangeMembership(self, self.membership, forcedLeft, []).allowed, false);
  }
});

test("dedicated voluntary leave is self-bound and available only for active nonowner memberships", () => {
  for (const authority of ["room_member", "room_moderator"] as const) {
    const actor = context(authority);
    assert(canLeaveRoom(actor).allowed);
    assert(canLeaveRoom({ ...actor, blockConflict: true, owner: null }).allowed);
    assert(canLeaveRoom({ ...actor, room: { ...actor.room!, status: "suspended" } }).allowed);
    for (const status of ["left", "removed", "restricted", "banned"] as const) {
      assert.equal(canLeaveRoom({
        ...actor, membership: { ...actor.membership!, membershipStatus: status, leftAt: instant },
      }).allowed, false);
    }
    assert.equal(canLeaveRoom({ ...actor, expectedGeneration: "1" }).allowed, false);
    assert.equal(canLeaveRoom({ ...actor, membership: member("another") }).allowed, false);
    assert.equal(canLeaveRoom({ ...actor, actor: { ...actor.actor!, activeBan: true } }).allowed, false);
    assert.equal(canLeaveRoom({ ...actor, membership: null }).allowed, false);
  }
  assert.equal(canLeaveRoom(context("room_owner")).allowed, false);
  assert.equal(canLeaveRoom({ ...context("room_member"), actor: null }).allowed, false);
});

test("manager restoration without restrictions still permits a former LEFT member", () => {
  for (const authority of layerAuthorities) {
    assert(canChangeMembership(context(authority), member("target", {
      membershipStatus: "left", leftAt: instant,
    }), { membershipStatus: "active" }, []).allowed);
  }
});

