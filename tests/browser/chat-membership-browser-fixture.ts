import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { ChatRoom, ChatRoomMember, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { memberColumns } from "../../src/lib/chat-rooms/transactions.js";
import { directoryBrowserFixture } from "./chat-directory-browser-fixture.js";

/** Same owned schema, actual sign-in, production web process and cleanup as the
 * directory suite. These aliases never read or rewrite a developer .env file. */
export async function membershipBrowserFixture(t: TestContext) {
  assert(process.env.CHAT_MEMBERSHIP_BROWSER_WEB_URL, "Reserve CHAT_MEMBERSHIP_BROWSER_WEB_URL before running membership browser tests.");
  const previous = { web: process.env.CHAT_DIRECTORY_BROWSER_WEB_URL, screenshots: process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS };
  process.env.CHAT_DIRECTORY_BROWSER_WEB_URL = process.env.CHAT_MEMBERSHIP_BROWSER_WEB_URL;
  process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS = process.env.CHAT_MEMBERSHIP_BROWSER_SCREENSHOTS ?? "dist/chat-membership-browser/screenshots";
  let fixture: Awaited<ReturnType<typeof directoryBrowserFixture>>;
  try { fixture = await directoryBrowserFixture(t); }
  finally {
    for (const [key, value] of Object.entries({ CHAT_DIRECTORY_BROWSER_WEB_URL: previous.web, CHAT_DIRECTORY_BROWSER_SCREENSHOTS: previous.screenshots })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const rooms: Record<string, ChatRoom> = {};
  const create = async (key: string, name: string, extra: Partial<CreateRoomInput> = {}) => rooms[key] = await fixture.repository.createTutorRoom(fixture.members.tutor.actor, {
    name, status: "active", visibility: "public", audience: "adults", subject: "Mathematics", educationLevel: "GCSE", description: "A fictional mathematics room for member-controlled joining and leaving.", rules: "Be kind and respect personal privacy.", ...extra,
  });
  rooms.primary = await fixture.repository.createPlatformRoom(fixture.members.admin.actor, { name: "Membership mathematics revision", status: "active", visibility: "public", audience: "adults", subject: "Mathematics", educationLevel: "GCSE", description: "A fictional community mathematics room for joining and leaving.", rules: "Be kind and respect personal privacy." });
  await fixture.repository.joinRoom(fixture.members.tutor.actor, { roomId: rooms.primary.id });
  await create("full", "Membership full room", { maxMembers: 1 });
  await create("locked", "Membership locked room");
  rooms.locked = await fixture.repository.changeRoomStatus(fixture.members.tutor.actor, { roomId: rooms.locked.id, expectedVersion: rooms.locked.version, status: "locked" });
  await create("approval", "Membership approval classroom", { visibility: "approval_required" });
  await create("private", "Membership concealed private classroom", { visibility: "private" });
  await create("owner", "Membership compulsory owner classroom");
  await create("stale", "Membership stale intention classroom");
  await create("search", "Membership filtered revision classroom");
  await create("mobile", "Membership mobile revision classroom");
  await create("privateJoined", "Membership private departure classroom", { visibility: "private" });
  await create("suspendedDeparture", "Membership concealed suspension classroom", { description: "Protected suspension description excluded from minimal departure." });
  await create("switch", "Membership account switching classroom");
  for (const key of ["stale", "privateJoined", "suspendedDeparture"] as const) {
    if (rooms[key].visibility === "private") await fixture.repository.addMember(fixture.members.tutor.actor, { roomId: rooms[key].id, userId: fixture.members.student.userId });
    else await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms[key].id });
  }
  const membership = async (roomId: string, account: "student" | "guardian" | "tutor" = "student") => {
    const result = await fixture.pool.query<ChatRoomMember>(`SELECT ${memberColumns} FROM chat_room_member m WHERE m."roomId"=$1 AND m."identityId"=$2`, [roomId, fixture.members[account].identityId]);
    assert(result.rowCount === 0 || result.rowCount === 1);
    return result.rows[0] ?? null;
  };
  const activeMembers = async (roomId: string) => (await fixture.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM chat_room_member WHERE "roomId"=$1 AND "membershipStatus"=\'active\'', [roomId])).rows[0].count;
  const messages = async (roomId: string) => (await fixture.pool.query('SELECT id,"senderIdentityId","senderMembershipGeneration"::text,"messageSequence"::text,body FROM chat_room_message WHERE "roomId"=$1 ORDER BY "messageSequence"', [roomId])).rows;
  const audit = async (roomId: string) => (await fixture.pool.query('SELECT id,"eventType","targetIdentityId",metadata FROM chat_room_audit_event WHERE "roomId"=$1 ORDER BY id', [roomId])).rows;
  const send = async (roomId: string, body: string, account: "student" | "tutor" = "tutor") => {
    const member = await membership(roomId, account); assert(member);
    return fixture.repository.persistMessage(fixture.members[account].actor, { roomId, expectedGeneration: member.membershipGeneration, body, clientMessageId: randomUUID() });
  };
  await send(rooms.primary.id, "Fictional history before the member's first admission.");
  await send(rooms.suspendedDeparture.id, "Protected suspended message excluded from minimal departure.");
  return { ...fixture, membershipRooms: rooms, membership, activeMembers, messages, audit, send };
}
