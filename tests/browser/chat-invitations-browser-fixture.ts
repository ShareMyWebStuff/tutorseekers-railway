import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { localChatAccounts } from "../../scripts/lib/local-chat-room-fixture.js";
import type { ChatRoom, ChatRoomMember, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { memberColumns } from "../../src/lib/chat-rooms/transactions.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { directoryBrowserFixture } from "./chat-directory-browser-fixture.js";

type WorkflowRow = { id: string; status: string; version: string };

export async function invitationsBrowserFixture(t: TestContext) {
  assert(process.env.CHAT_INVITATIONS_BROWSER_WEB_URL, "Reserve CHAT_INVITATIONS_BROWSER_WEB_URL before running invitation browser tests.");
  const previous = { web: process.env.CHAT_DIRECTORY_BROWSER_WEB_URL, screenshots: process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS };
  process.env.CHAT_DIRECTORY_BROWSER_WEB_URL = process.env.CHAT_INVITATIONS_BROWSER_WEB_URL;
  process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS = process.env.CHAT_INVITATIONS_BROWSER_SCREENSHOTS ?? "dist/chat-invitations-browser/screenshots";
  let fixture: Awaited<ReturnType<typeof directoryBrowserFixture>>;
  try { fixture = await directoryBrowserFixture(t); }
  finally {
    for (const [key, value] of Object.entries({ CHAT_DIRECTORY_BROWSER_WEB_URL: previous.web, CHAT_DIRECTORY_BROWSER_SCREENSHOTS: previous.screenshots })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  // Invitation discovery uses an already authorised private relationship. The
  // directory fixture provides tutor/student; establish the guardian's through
  // the same real messaging policy, without any external notification worker.
  const messaging = createMessagingRepository(fixture.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
  await messaging.createConversation(fixture.members.guardian.actor, { tutorUserId: fixture.members.tutor.userId, subject: "Fictional authorised invitation relationship", initialMessage: "A fictional adult guardian enquiry.", clientMessageId: randomUUID() });
  const rooms: Record<string, ChatRoom> = {};
  const create = async (key: string, name: string, visibility: "private" | "approval_required", extra: Partial<CreateRoomInput> = {}) => rooms[key] = await fixture.repository.createTutorRoom(fixture.members.tutor.actor, {
    name, status: "active", visibility, audience: "adults", subject: "Mathematics", educationLevel: "GCSE", description: `A fictional ${name.toLowerCase()} learning room.`, rules: "Respect privacy and stay on topic.", ...extra,
  });
  await create("approve", "Workflow approved mathematics", "approval_required");
  await create("declineRequest", "Workflow declined application", "approval_required");
  await create("cancelRequest", "Workflow cancelled application", "approval_required");
  await create("accept", "Workflow accepted private invitation", "private");
  await create("declineInvitation", "Workflow declined private invitation", "private");
  await create("revoke", "Workflow revoked private invitation", "private");
  await create("isolation", "Workflow recipient-only private invitation", "private");
  await create("suspend", "Workflow suspended private invitation", "private");
  await create("mobileRequest", "Workflow mobile membership approval", "approval_required");
  await create("mobileInvitation", "Workflow mobile private invitation", "private");
  const member = async (roomId: string, key: "student" | "guardian" | "tutor" = "student") => {
    const result = await fixture.pool.query<ChatRoomMember>(`SELECT ${memberColumns} FROM chat_room_member m WHERE m."roomId"=$1 AND m."identityId"=$2`, [roomId, fixture.members[key].identityId]);
    assert(result.rowCount === 0 || result.rowCount === 1);
    return result.rows[0] ?? null;
  };
  const send = async (roomId: string, body: string) => {
    const owner = await member(roomId, "tutor"); assert(owner);
    return fixture.repository.persistMessage(fixture.members.tutor.actor, { roomId, expectedGeneration: owner.membershipGeneration, body, clientMessageId: randomUUID() });
  };
  for (const room of Object.values(rooms)) await send(room.id, "Protected fictional history published before admission.");
  const request = async (roomId: string, key: "student" | "guardian" = "student") => (await fixture.pool.query<WorkflowRow>('SELECT id,status,version::text FROM chat_room_membership_request WHERE "roomId"=$1 AND "applicantIdentityId"=$2 ORDER BY "requestedAt" DESC,id DESC', [roomId, fixture.members[key].identityId])).rows[0] ?? null;
  const invitation = async (roomId: string, key: "student" | "guardian" = "student") => (await fixture.pool.query<WorkflowRow>('SELECT id,status,version::text FROM chat_room_invitation WHERE "roomId"=$1 AND "recipientIdentityId"=$2 ORDER BY "createdAt" DESC,id DESC', [roomId, fixture.members[key].identityId])).rows[0] ?? null;
  const name = (key: "student" | "guardian" | "tutor") => localChatAccounts.find(account => account.key === key)!.name;
  return { ...fixture, workflowRooms: rooms, member, send, request, invitation, name };
}
