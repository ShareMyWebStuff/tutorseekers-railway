import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { ChatRoom, ChatRoomMember, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { memberColumns } from "../../src/lib/chat-rooms/transactions.js";
import { directoryBrowserFixture } from "./chat-directory-browser-fixture.js";

export type MessageBrowserAccount = "student" | "guardian" | "tutor";
export type StoredBrowserMessage = { id: string; body: string; clientMessageId: string; messageSequence: string; senderIdentityId: string };

/** Reuse the owned schema, actual Better Auth accounts, browser and production
 * Next process. These aliases never read or rewrite a developer .env file. */
export async function messagesBrowserFixture(t: TestContext) {
  assert(process.env.CHAT_MESSAGES_BROWSER_WEB_URL, "Reserve CHAT_MESSAGES_BROWSER_WEB_URL before running message browser tests.");
  const previous = { web: process.env.CHAT_DIRECTORY_BROWSER_WEB_URL, screenshots: process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS };
  process.env.CHAT_DIRECTORY_BROWSER_WEB_URL = process.env.CHAT_MESSAGES_BROWSER_WEB_URL;
  process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS = process.env.CHAT_MESSAGES_BROWSER_SCREENSHOTS ?? "dist/chat-messages-browser/screenshots";
  let fixture: Awaited<ReturnType<typeof directoryBrowserFixture>>;
  try { fixture = await directoryBrowserFixture(t); }
  finally {
    for (const [key, value] of Object.entries({ CHAT_DIRECTORY_BROWSER_WEB_URL: previous.web, CHAT_DIRECTORY_BROWSER_SCREENSHOTS: previous.screenshots })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const rooms: Record<string, ChatRoom> = {};
  const create = async (key: string, name: string, extra: Partial<CreateRoomInput> = {}) => rooms[key] = await fixture.repository.createTutorRoom(fixture.members.tutor.actor, {
    name, status: "active", visibility: "public", audience: "adults", subject: "Mathematics", educationLevel: "GCSE",
    description: "A fictional room for persistent group conversations.", rules: "Respect privacy and stay on topic.", ...extra,
  });
  await create("shared", "Persistent shared mathematics conversation");
  await create("history", "Persistent paginated learning history");
  await create("readonly", "Persistent tutor announcements", { postingMode: "owner_only" });
  await create("revocation", "Persistent membership authority checks");
  await create("switch", "Persistent member-only private discussion", { visibility: "private" });
  for (const key of ["shared", "history", "readonly", "revocation"]) {
    await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms[key].id });
    await fixture.repository.joinRoom(fixture.members.guardian.actor, { roomId: rooms[key].id });
  }
  await fixture.repository.addMember(fixture.members.tutor.actor, { roomId: rooms.switch.id, userId: fixture.members.student.userId });
  const member = async (roomId: string, key: MessageBrowserAccount = "student") => {
    const result = await fixture.pool.query<ChatRoomMember>(`SELECT ${memberColumns} FROM chat_room_member m WHERE m."roomId"=$1 AND m."identityId"=$2`, [roomId, fixture.members[key].identityId]);
    assert(result.rowCount === 0 || result.rowCount === 1);
    return result.rows[0] ?? null;
  };
  const send = async (roomId: string, body: string, key: MessageBrowserAccount = "tutor") => {
    const membership = await member(roomId, key); assert(membership);
    return fixture.repository.persistMessage(fixture.members[key].actor, { roomId, expectedGeneration: membership.membershipGeneration, body, clientMessageId: randomUUID() });
  };
  const messages = async (roomId: string) => (await fixture.pool.query<StoredBrowserMessage>('SELECT m.id,m.body,m."clientMessageId",m."messageSequence"::text,m."senderIdentityId" FROM chat_room_message m WHERE m."roomId"=$1 ORDER BY m."messageSequence"', [roomId])).rows;
  const historyBodies: string[] = [];
  for (let index = 1; index <= 62; index++) {
    const body = `History lesson ${String(index).padStart(3, "0")}: a fictional mathematical explanation with enough detail to form a readable message bubble.`;
    historyBodies.push(body);
    await send(rooms.history.id, body, index % 2 ? "tutor" : "guardian");
  }
  const readOnlyBody = "A fictional tutor announcement visible to authorised readers.";
  const revokedBody = "A fictional protected message that must disappear after membership removal.";
  const switchedBody = "A fictional private message only the original student may read.";
  await send(rooms.readonly.id, readOnlyBody);
  await send(rooms.revocation.id, revokedBody);
  await send(rooms.switch.id, switchedBody);
  const privateState = async () => (await fixture.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p."conversationId",p."identityId") FROM conversation_participant p) AS participants,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r."conversationId",r."identityId") FROM conversation_receipt r) AS receipts,
    (SELECT count(*) FROM message) AS messages,
    (SELECT count(*) FROM messaging_sync_change) AS sync,
    (SELECT count(*) FROM email_notification_intent) AS email,
    (SELECT count(*) FROM push_notification_job) AS push`)).rows[0];
  const sharedReadState = async () => (await fixture.pool.query('SELECT "identityId","lastReadSequence"::text,"lastReadAt" FROM chat_room_member WHERE "roomId"=$1 ORDER BY "identityId"', [rooms.shared.id])).rows;
  return { ...fixture, messageRooms: rooms, member, send, messages, historyBodies, readOnlyBody, revokedBody, switchedBody, privateState, sharedReadState };
}
