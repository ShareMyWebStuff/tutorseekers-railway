import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createRoomNotificationStore, roomLookupLimit } from "../realtime/src/notifications/room-store";
import {canManagePlatformPins,canManageEvidencePin} from "../src/lib/chat-rooms/permissions";
import {canManagePins} from "../src/lib/chat-rooms/pins";
import { canApproveMembership, canArchiveRoom, canChangeMembership, canChangeRoomStatus, canCreatePlatformRoom, canCreateTutorRoom, canDiscoverRoom, canInviteMember,
  canJoinRoom, canLeaveRoom, canManageRoom, canModerateRoom, canParticipateInRoom, canReadRoomMessages, canRequestMembership, canSendRoomMessage, canSuspendRoom, canViewRoomDetails } from "../src/lib/chat-rooms/permissions.js";
import type { ChatRoom, ChatRoomAccount, ChatRoomMember, RoomPolicyContext, RoomStatus } from "../src/lib/chat-rooms/types.js";
import { canStartConversation } from "../src/lib/messaging/permissions.js";
import type { MessagingPolicyMember } from "../src/lib/messaging/types.js";

const now = Date.parse("2026-12-17T10:00:00.000Z");
function account(role: ChatRoomAccount["role"] = "student", id = "viewer", changes: Partial<ChatRoomAccount> = {}): ChatRoomAccount {
  return { userId: id, identityId: id, role, ageCategory: "adult", tutorVerificationStatus: role === "tutor" ? "verified" : "unverified", messagingStatus: "enabled", activeBan: false, ...changes };
}
function room(changes: Partial<ChatRoom> = {}): ChatRoom {
  return { id: "room-a", ownershipType: "tutor", ownerIdentityId: "owner", createdByIdentityId: "owner", name: "Mathematics", description: null, rules: null, subject: null, educationLevel: null,
    visibility: "public", audience: "adults", status: "active", postingMode: "all_members", maxMembers: 30, nextMessageSequence: "11", version: "0",
    createdAt: "2026-12-17T09:00:00.000000Z", updatedAt: "2026-12-17T09:00:00.000000Z", archivedAt: null, expiresAt: null, ...changes };
}
function member(changes: Partial<ChatRoomMember> = {}): ChatRoomMember {
  return { roomId: "room-a", identityId: "viewer", membershipRole: "member", membershipStatus: "active", membershipGeneration: "0", version: "0", restrictionRevision: "0", joinedAt: "2026-12-17T09:00:00.000000Z", leftAt: null,
    historyStartSequence: "1", lastReadSequence: "0", lastReadAt: null, createdAt: "2026-12-17T09:00:00.000000Z", updatedAt: "2026-12-17T09:00:00.000000Z", ...changes };
}
function context(changes: Partial<RoomPolicyContext> = {}): RoomPolicyContext {
  return { actor: account(), room: room(), owner: account("tutor", "owner"), membership: member(), now, blockConflict: false, expectedGeneration: "0", ...changes };
}
test("one repeatable-read projection serves a full batch without relying on result order", async () => {
  const roomId = randomUUID();
  const viewers = Array.from({ length: roomLookupLimit }, (_, slot) => ({ userId: "viewer-" + slot, sessionId: randomUUID() }));
  const statements: string[] = [];
  let releases = 0;
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("WITH ORDINALITY")) {
        return { rows: viewers.map(({ userId }, slot) => ({
          slot, expires: String(Date.now()/1000 + 3600), now: String(Date.now()/1000),
          room: room({ id: roomId }), actor: account("student", userId, { activeBan: slot === 4 }),
          owner: account("tutor", "owner"), member: member({ roomId, identityId: userId }),
          conflict: false, digest: "blocks-" + slot,
        })).reverse() };
      }
      if (sql.includes("chat_room_posting_mute")) {
        return { rows: viewers.map(({userId}, slot) => ({
          identityId: userId, muted: slot === 3, expiresAt: null, serverNow: new Date().toISOString(),
        })) };
      }
      if (sql.includes("chat_room_message")) {
        return { rows: viewers.map((_, slot) => ({ slot, sequence: String(slot + 1), messageVisible: true })) };
      }
      return { rows: [] };
    },
    release() { releases++; },
  };
  const store = createRoomNotificationStore({ connect: async () => client } as unknown as Pick<Pool, "connect">);
  const result = await store.lookupMany(roomId, viewers);
  assert.equal(statements.length, 5);
  assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(statements.at(-1), "COMMIT");
  assert.equal(releases, 1);
  for (const [slot, grant] of result.entries()) {
    if (slot === 4) { assert.equal(grant, null); continue; }
    assert.equal(grant?.relatedUserIds[0], viewers[slot].userId);
    assert.equal(grant?.canSend, slot !== 3);
    assert.equal(grant?.visibleSequence, String(slot + 1));
  }
});

const owner = () => context({ actor: account("tutor", "owner"), membership: member({ identityId: "owner" }) });
const admin = () => context({ actor: account("admin", "admin", { ageCategory: null, messagingStatus: null, tutorVerificationStatus: null }), membership: null });
const moderator = () => context({ membership: member({ membershipRole: "moderator" }) });

for (const role of ["student", "parent_guardian", "tutor"] as const) {
  test(`${role} moderator keeps only current room powers across a posting mute and admission change`, () => {
    const current = { ...moderator(), actor: account(role), room: room({ postingMode: "moderators_only" }) };
    assert(canSendRoomMessage(current).allowed);
    const muted = { ...current, postingMute: { muted: true, expiresAt: null, serverNow: new Date(now).toISOString() } };
    assert(canReadRoomMessages(muted).allowed);
    assert(canModerateRoom(muted).allowed);
    assert(canInviteMember(muted).allowed);
    assert(!canSendRoomMessage(muted).allowed);
    assert(!canManageRoom(muted).allowed);
    assert(!canManagePins(muted));
    assert(!canManageEvidencePin(muted));
    for (const denied of [{ ...current, expectedGeneration: "1" }, { ...current, blockConflict: true },
      { ...current, actor: account(role, "viewer", { activeBan: true }) }]) {
      for (const check of [canReadRoomMessages, canSendRoomMessage, canModerateRoom, canInviteMember])
        assert(!check(denied).allowed);
    }
  });
}

test("pin controls require current room management and posting or a separate audited admin inspection",()=>{
  assert(canManagePins(owner()));
  assert(canManageEvidencePin(admin()));
  const platform = { ...admin(), owner: null, room: room({ ownershipType: "platform", ownerIdentityId: null }) };
  assert(canManagePlatformPins(platform));
  assert(!canParticipateInRoom(platform).allowed);
  assert(!canReadRoomMessages(platform).allowed);
  assert(!canManagePlatformPins(admin()));
  for (const role of ["student", "parent_guardian", "tutor"] as const)
    assert(!canManagePlatformPins({ ...platform, actor: account(role) }));
  for (const changes of [{ audience: "supervised" }, { status: "suspended" }, { expiresAt: new Date(now).toISOString() }] as const)
    assert(!canManagePlatformPins({ ...platform, room: { ...platform.room, ...changes } }));
  for(const viewer of [context(),moderator(),admin(),context({actor:account("tutor")}),context({actor:account("parent_guardian")}),
    {...owner(),room:room({status:"locked"})},{...owner(),room:room({status:"archived"})},{...owner(),actor:null},
    {...owner(),blockConflict:true},{...owner(),postingMute:{muted:true,expiresAt:null,serverNow:new Date(now).toISOString()}}])
    assert.equal(canManagePins(viewer),false);
  assert(!canManageEvidencePin(owner()));
  assert(!canManageEvidencePin({...admin(),room:room({audience:"supervised"})}));
  assert(!canManageEvidencePin({...admin(),room:room({status:"suspended"})}));
  assert(!canManageEvidencePin({...admin(),blockConflict:true}));
});

test("platform creation requires a current active administrator independently of participation eligibility", () => {
  assert(canCreatePlatformRoom(admin().actor).allowed);
  for (const role of ["student", "parent_guardian", "tutor"] as const) assert.equal(canCreatePlatformRoom(account(role)).allowed, false);
  assert.equal(canCreatePlatformRoom(null).allowed, false);
  assert.equal(canCreatePlatformRoom(account("admin", "admin", { activeBan: true })).allowed, false);
  assert.equal(canCreatePlatformRoom(account("admin", "admin", { userId: null })).allowed, false);
});
test("only an enabled verified adult tutor can create tutor rooms", () => {
  assert(canCreateTutorRoom(account("tutor")).allowed);
  for (const role of ["student", "parent_guardian", "admin"] as const) assert.equal(canCreateTutorRoom(account(role)).allowed, false);
});
for (const [label, changes] of [
  ["missing profile", { ageCategory: null, tutorVerificationStatus: null, messagingStatus: null }],
  ["unknown age", { ageCategory: "unknown" }], ["under18", { ageCategory: "under_18" }],
  ["unverified", { tutorVerificationStatus: "unverified" }], ["pending verification", { tutorVerificationStatus: "pending" }],
  ["rejected verification", { tutorVerificationStatus: "rejected" }], ["suspended verification", { tutorVerificationStatus: "suspended" }],
  ["pending messaging", { messagingStatus: "pending" }], ["restricted messaging", { messagingStatus: "restricted" }],
  ["suspended messaging", { messagingStatus: "suspended" }], ["suspended account", { activeBan: true }],
  ["deleted account", { userId: null }], ["missing protected identity", { identityId: null }],
] as const) test(`tutor creation and ordinary participation reject ${label}`, () => {
  const actor = account("tutor", "viewer", changes);
  assert.equal(canCreateTutorRoom(actor).allowed, false);
  for (const permission of [canParticipateInRoom, canDiscoverRoom, canReadRoomMessages, canSendRoomMessage]) assert.equal(permission(context({ actor })).allowed, false);
});

test("anonymous, missing room, malformed room and unknown authority fail closed", () => {
  for (const permission of [canDiscoverRoom, canViewRoomDetails, canJoinRoom, canReadRoomMessages, canSendRoomMessage, canManageRoom, canModerateRoom, canInviteMember, canApproveMembership, canArchiveRoom, canSuspendRoom]) {
    assert.equal(permission(context({ actor: null })).allowed, false);
    assert.equal(permission(context({ room: null })).allowed, false);
  }
  for (const changed of [{ ownershipType: "invented" }, { visibility: "invented" }, { audience: "invented" }, { postingMode: "invented" }, { status: "invented" }, { version: "01" }, { nextMessageSequence: "0" }, { maxMembers: 0 }, { expiresAt: "invalid" }] as const) {
    const bad = room(changed as Partial<ChatRoom>);
    assert.equal(canReadRoomMessages(context({ room: bad })).allowed, false);
    assert.equal(canManageRoom({ ...admin(), room: bad }).allowed, false);
  }
  assert.equal(canReadRoomMessages(context({ now: Number.NaN })).allowed, false);
  assert.equal(canReadRoomMessages(context({ actor: account("invented" as ChatRoomAccount["role"]) })).allowed, false);
});

for (const role of ["student", "parent_guardian", "tutor"] as const) test(`eligible adult ${role} can discover public rooms, read/post only as a current member`, () => {
  const actor = account(role);
  assert(canDiscoverRoom(context({ actor, membership: null })).allowed);
  assert.equal(canReadRoomMessages(context({ actor, membership: null })).allowed, false);
  assert(canReadRoomMessages(context({ actor })).allowed);
  assert(canSendRoomMessage(context({ actor })).allowed);
  assert.equal(canManageRoom(context({ actor })).allowed, false);
});

test("public self-join and approval requests do not authorize private or approved admission", () => {
  const fresh = context({ membership: null });
  assert(canJoinRoom(fresh).allowed);
  assert.equal(canRequestMembership(fresh).allowed, false);
  const approval = { ...fresh, room: room({ visibility: "approval_required" }) };
  assert(canDiscoverRoom(approval).allowed); assert(canRequestMembership(approval).allowed); assert.equal(canJoinRoom(approval).allowed, false); assert.equal(canReadRoomMessages(approval).allowed, false);
  const privateRoom = { ...fresh, room: room({ visibility: "private" }) };
  for (const permission of [canDiscoverRoom, canViewRoomDetails, canRequestMembership, canJoinRoom, canReadRoomMessages]) assert.equal(permission(privateRoom).allowed, false);
});
test("private rooms expose details and bodies only to current permitted members; management does not imply content", () => {
  const privateRoom = room({ visibility: "private" });
  assert(canViewRoomDetails(context({ room: privateRoom })).allowed); assert(canReadRoomMessages(context({ room: privateRoom })).allowed);
  assert(canViewRoomDetails({ ...admin(), room: privateRoom }).allowed); assert.equal(canReadRoomMessages({ ...admin(), room: privateRoom }).allowed, false);
  assert(canViewRoomDetails({ ...owner(), room: privateRoom }).allowed);
});
for (const audience of ["verified_tutors", "adult_students", "adult_guardians"] as const) test(`audience ${audience} is independent from visibility`, () => {
  const wanted = audience === "verified_tutors" ? "tutor" : audience === "adult_students" ? "student" : "parent_guardian";
  for (const role of ["student", "parent_guardian", "tutor"] as const) {
    const current = context({ actor: account(role), room: room({ audience }) });
    assert.equal(canReadRoomMessages(current).allowed, role === wanted);
    assert.equal(canDiscoverRoom(current).allowed, role === wanted);
  }
});
test("verified owner occupies an ordinary membership and retains class oversight for adult student/guardian audiences", () => {
  for (const audience of ["adult_students", "adult_guardians"] as const) {
    const current = { ...owner(), room: room({ audience }) };
    assert(canReadRoomMessages(current).allowed); assert(canSendRoomMessage(current).allowed); assert(canManageRoom(current).allowed);
    assert.equal(canReadRoomMessages({ ...current, membership: null }).allowed, false);
  }
});
test("supervised group participation has no owner, guardian-link or administrator exception", () => {
  for (const current of [context(), owner(), moderator(), admin()]) {
    const supervised = { ...current, room: room({ audience: "supervised" }) };
    for (const permission of [canParticipateInRoom, canDiscoverRoom, canJoinRoom, canRequestMembership, canReadRoomMessages, canSendRoomMessage, canInviteMember]) assert.equal(permission(supervised).allowed, false);
  }
  assert(canManageRoom({ ...admin(), room: room({ audience: "supervised" }) }).allowed);
});

for (const [label, changed] of [["missing", null], ["deleted", account("tutor", "owner", { userId: null })], ["suspended", account("tutor", "owner", { activeBan: true })], ["revoked verification", account("tutor", "owner", { tutorVerificationStatus: "unverified" })], ["restricted profile", account("tutor", "owner", { messagingStatus: "restricted" })], ["changed role", account("student", "owner")], ["lost adulthood", account("tutor", "owner", { ageCategory: "under_18" })], ["wrong identity", account("tutor", "other-owner")]] as const) {
  test(`current owner ${label} immediately closes ordinary tutor-room access but preserves admin recovery`, () => {
    const current = context({ owner: changed });
    for (const permission of [canDiscoverRoom, canReadRoomMessages, canSendRoomMessage, canJoinRoom]) assert.equal(permission(current).allowed, false);
    assert(canManageRoom({ ...admin(), owner: changed }).allowed); assert(canArchiveRoom({ ...admin(), owner: changed }).allowed);
    assert.equal(canChangeRoomStatus({ ...admin(), owner: changed, room: room({ status: "suspended" }) }, "active").allowed, false);
  });
}
test("platform ownership survives creator deletion and has no tutor-owner dependency", () => {
  const current = context({ owner: null, room: room({ ownershipType: "platform", ownerIdentityId: null, createdByIdentityId: "deleted-protected-creator" }) });
  assert(canReadRoomMessages(current).allowed); assert(canManageRoom({ ...current, actor: admin().actor }).allowed);
  assert.equal(canReadRoomMessages({ ...current, room: { ...current.room!, ownerIdentityId: "forged" } }).allowed, false);
  assert.equal(canReadRoomMessages(context({ room: room({ ownerIdentityId: null }) })).allowed, false);
});
test("an actor-owner block restricts only that actor's participation without granting ownership or read authority", () => {
  for (const current of [context(), owner(), moderator()]) for (const permission of [canDiscoverRoom, canReadRoomMessages, canSendRoomMessage, canJoinRoom]) assert.equal(permission({ ...current, blockConflict: true }).allowed, false);
  assert(canManageRoom({ ...admin(), blockConflict: true }).allowed);
});

for (const status of ["left", "removed", "restricted", "banned"] as const) test(`membership ${status} removes reading/posting/moderation immediately`, () => {
  const changed = context({ membership: member({ membershipStatus: status, leftAt: "2026-12-17T09:30:00.000000Z" }) });
  for (const permission of [canReadRoomMessages, canSendRoomMessage, canModerateRoom]) assert.equal(permission(changed).allowed, false);
  assert.equal(canJoinRoom(changed).allowed, status === "left");
  assert.equal(canDiscoverRoom(changed).allowed, status === "left");
  assert.equal(canViewRoomDetails(changed).allowed, status === "left");
});
test("membership binding and generation checks prevent cached or cross-room authority", () => {
  for (const changed of [member({ roomId: "room-b" }), member({ identityId: "other" }), member({ membershipGeneration: "1" }), member({ membershipGeneration: "01" }), member({ leftAt: "2026-12-17T09:30:00.000000Z" }), member({ membershipRole: "owner" as ChatRoomMember["membershipRole"] })]) {
    assert.equal(canReadRoomMessages(context({ membership: changed })).allowed, false);
    assert.equal(canSendRoomMessage(context({ membership: changed })).allowed, false);
  }
  assert.equal(canReadRoomMessages(context({ expectedGeneration: "1" })).allowed, false);
  assert(canReadRoomMessages(context({ membership: member({ membershipGeneration: "9223372036854775807" }), expectedGeneration: "9223372036854775807" })).allowed);
});

for (const [status, read, discover] of [["draft", false, false], ["active", true, true], ["locked", true, true], ["archived", true, false], ["suspended", false, false]] as const) test(`room ${status} has independent read, discovery, join and posting rules`, () => {
  const current = context({ room: room({ status }) });
  assert.equal(canReadRoomMessages(current).allowed, read); assert.equal(canDiscoverRoom(current).allowed, discover);
  assert.equal(canSendRoomMessage(current).allowed, status === "active"); assert.equal(canJoinRoom({ ...current, membership: null }).allowed, status === "active");
});
test("room expiry prevents ordinary access even before cleanup and allows administrative repair", () => {
  for (const expiresAt of ["2026-12-17T09:59:59.999999Z", "2026-12-17T10:00:00.000000Z"]) {
    const current = context({ room: room({ expiresAt }) });
    for (const permission of [canDiscoverRoom, canReadRoomMessages, canSendRoomMessage, canJoinRoom]) assert.equal(permission(current).allowed, false);
    assert(canManageRoom({ ...admin(), room: current.room }).allowed);
  }
});
test("read permission never implies posting authority", () => {
  for (const postingMode of ["all_members", "moderators_only", "owner_only"] as const) {
    for (const [current, expected] of [[context(), postingMode === "all_members"], [moderator(), postingMode !== "owner_only"], [owner(), true]] as const) {
      const configured = { ...current, room: room({ postingMode }) };
      assert(canReadRoomMessages(configured).allowed); assert.equal(canSendRoomMessage(configured).allowed, expected);
    }
  }
  assert.equal(canSendRoomMessage(context({ room: room({ ownershipType: "platform", ownerIdentityId: null, postingMode: "owner_only" }), owner: null })).allowed, false);
});
test("administrator metadata authority never grants message-body access, even through an ordinary membership", () => {
  for (const membershipRole of ["member", "moderator"] as const) {
    const current = context({ actor: account("admin"), membership: member({ membershipRole }) });
    assert(canManageRoom(current).allowed); assert(canSuspendRoom(current).allowed);
    assert.equal(canReadRoomMessages(current).allowed, false); assert.equal(canSendRoomMessage(current).allowed, false); assert.equal(canJoinRoom(current).allowed, false);
  }
});
test("moderator authority is room-scoped and cannot manage, suspend, archive or promote", () => {
  const current = moderator();
  assert(canModerateRoom(current).allowed); assert(canInviteMember(current).allowed);
  assert.equal(canManageRoom(current).allowed, false); assert.equal(canArchiveRoom(current).allowed, false); assert.equal(canSuspendRoom(current).allowed, false);
  assert.equal(canChangeMembership(current, member({ identityId: "target" }), { membershipRole: "moderator" }, []).allowed, false);
  assert.equal(canChangeMembership(current, member({ identityId: "other-mod", membershipRole: "moderator" }), { membershipStatus: "removed" }, []).allowed, false);
  assert.equal(canChangeMembership(current, member({ identityId: "owner" }), { membershipStatus: "removed" }, []).allowed, false);
  assert.equal(canChangeMembership(current, member({ roomId: "other-room", identityId: "target" }), { membershipStatus: "removed" }, []).allowed, false);
  assert(canChangeMembership(current, member({ identityId: "target" }), { membershipStatus: "removed" }, []).allowed);
  assert(canChangeMembership(owner(), member({ identityId: "target" }), { membershipRole: "moderator" }, []).allowed);
});
test("approvals are specific to an active approval-required room; no permissive pending-member access", () => {
  assert(canApproveMembership({ ...owner(), room: room({ visibility: "approval_required" }) }).allowed);
  assert.equal(canApproveMembership(owner()).allowed, false);
  assert.equal(canApproveMembership({ ...owner(), room: room({ visibility: "private" }) }).allowed, false);
  assert.equal(canInviteMember({ ...owner(), room: room({ status: "locked" }) }).allowed, false);
});
test("ordinary members can leave after effective access loss; an owner cannot leave or rewrite ownership through membership", () => {
  for (const changed of [{ owner: null }, { blockConflict: true }, { room: room({ expiresAt: "2026-12-17T09:59:00.000000Z" }) }, { room: room({ status: "suspended" }) }]) assert(canLeaveRoom(context(changed)).allowed);
  assert.equal(canLeaveRoom(owner()).allowed, false);
  assert.equal(canChangeMembership(owner(), member({ identityId: "owner" }), { membershipRole: "moderator" }, []).allowed, false);
  assert.equal(canChangeMembership(context(), member(), { membershipRole: "moderator" }, []).allowed, false);
});

test("tutor lifecycle transitions cannot override platform suspension", () => {
  const transitions: Record<RoomStatus, readonly RoomStatus[]> = { draft: ["active", "archived"], active: ["locked", "archived"], locked: ["active", "archived"], archived: ["active"], suspended: [] };
  for (const from of ["draft", "active", "locked", "archived", "suspended"] as const) for (const to of ["draft", "active", "locked", "archived", "suspended"] as const) {
    assert.equal(canChangeRoomStatus({ ...owner(), room: room({ status: from }) }, to).allowed, from !== "suspended" && (from === to || transitions[from].includes(to)), `${from}->${to}`);
  }
  assert(canChangeRoomStatus({ ...admin(), room: room({ status: "suspended" }) }, "active").allowed);
  assert.equal(canChangeRoomStatus(owner(), "invented" as RoomStatus).allowed, false);
});
test("administrator transitions match the database lifecycle graph without bypassing effective eligibility", () => {
  // TS-CHAT-003A: suspension needs an explicit restoration before archival;
  // the former suspended-to-archived expectation bypassed that decision.
  const transitions: Record<RoomStatus, readonly RoomStatus[]> = { draft: ["active", "archived", "suspended"], active: ["locked", "archived", "suspended"], locked: ["active", "archived", "suspended"], archived: ["active", "suspended"], suspended: ["draft", "active", "locked"] };
  for (const from of ["draft", "active", "locked", "archived", "suspended"] as const) for (const to of ["draft", "active", "locked", "archived", "suspended"] as const) {
    assert.equal(canChangeRoomStatus({ ...admin(), room: room({ status: from }) }, to).allowed, from === to || transitions[from].includes(to), `${from}->${to}`);
  }
  assert.equal(canChangeRoomStatus({ ...admin(), room: room({ status: "suspended", expiresAt: "2026-12-17T09:00:00.000000Z" }) }, "active").allowed, false);
  assert.equal(canChangeRoomStatus({ ...admin(), owner: null, room: room({ status: "suspended" }) }, "active").allowed, false);
});
test("room membership never grants private conversation initiation or automatic guardian access", () => {
  const privateMember = (id: string, role: MessagingPolicyMember["role"]): MessagingPolicyMember => ({ identityId: id, userId: id, role, ageCategory: "adult", tutorVerificationStatus: "verified", messagingStatus: "enabled", activeBan: false,
    participantType: "member", status: "active", leftAt: null, joinedAt: "2026-12-17T09:00:00.000000Z", lastReadSequence: "0", lastReadAt: null, archivedAt: null });
  assert(canReadRoomMessages(owner()).allowed);
  assert.equal(canStartConversation({ actorUserId: "tutor", createdByIdentityId: "tutor", conversationType: "direct", participants: [privateMember("tutor", "tutor"), privateMember("student", "student")], blocks: [], relationships: [] }).allowed, false);
  assert.equal(canReadRoomMessages(context({ actor: account("parent_guardian"), membership: null })).allowed, false);
  assert.equal(canReadRoomMessages(context({ actor: account("student", "viewer", { ageCategory: "under_18" }) })).allowed, false);
});
