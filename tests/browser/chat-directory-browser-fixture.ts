import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { ChatRoom, CreateRoomInput } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { tutorBrowserFixture } from "./chat-tutor-browser-fixture.js";

/** Reuse the existing owned schema, real authentication, scoped readiness
 * retries and process cleanup. These aliases affect this test process only. */
export async function directoryBrowserFixture(t: TestContext) {
  assert(process.env.CHAT_DIRECTORY_BROWSER_WEB_URL, "Reserve CHAT_DIRECTORY_BROWSER_WEB_URL before running the directory browser suite.");
  const previous = {
    web: process.env.CHAT_TUTOR_BROWSER_WEB_URL,
    screenshots: process.env.CHAT_TUTOR_BROWSER_SCREENSHOTS,
    executable: process.env.CHAT_TUTOR_BROWSER_EXECUTABLE,
  };
  process.env.CHAT_TUTOR_BROWSER_WEB_URL = process.env.CHAT_DIRECTORY_BROWSER_WEB_URL;
  process.env.CHAT_TUTOR_BROWSER_SCREENSHOTS = process.env.CHAT_DIRECTORY_BROWSER_SCREENSHOTS ?? "dist/chat-directory-browser/screenshots";
  if (process.env.CHAT_DIRECTORY_BROWSER_EXECUTABLE) process.env.CHAT_TUTOR_BROWSER_EXECUTABLE = process.env.CHAT_DIRECTORY_BROWSER_EXECUTABLE;
  let fixture: Awaited<ReturnType<typeof tutorBrowserFixture>>;
  try { fixture = await tutorBrowserFixture(t); }
  finally {
    for (const [key, value] of Object.entries({ CHAT_TUTOR_BROWSER_WEB_URL: previous.web, CHAT_TUTOR_BROWSER_SCREENSHOTS: previous.screenshots, CHAT_TUTOR_BROWSER_EXECUTABLE: previous.executable })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const directoryPageErrors: { name: string; message: string; frames: string[] }[] = [];
  const sanitize = (value: string) => {
    let result = value.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
      .replace(/([?&](?:token|secret|password)=)[^&\s]+/gi, "$1[redacted]");
    for (const member of Object.values(fixture.members)) for (const field of [member.email, member.identityId, member.userId]) result = result.replaceAll(field, "[fixture-account]");
    return result.slice(0, 1_500);
  };
  const newContext = fixture.browser.newContext.bind(fixture.browser);
  fixture.browser.newContext = async options => {
    const context = await newContext(options);
    context.on("page", page => page.on("pageerror", error => directoryPageErrors.push({ name: error.name, message: sanitize(error.message), frames: (error.stack ?? "").split("\n").slice(1, 5).map(sanitize) })));
    return context;
  };
  t.after(() => { if (directoryPageErrors.length) console.log("Sanitised directory JavaScript errors:", JSON.stringify(directoryPageErrors)); });
  const rooms: Record<string, ChatRoom> = {};
  const platform = async (key: string, name: string, extra: Partial<CreateRoomInput> = {}) => rooms[key] = await fixture.repository.createPlatformRoom(fixture.members.admin.actor, {
    name, status: "active", visibility: "public", audience: "adults", description: `A fictional ${name.toLowerCase()} community for learning together.`, rules: "Be kind, respect privacy and stay on topic.", ...extra,
  });
  await platform("general", "General Chat");
  await platform("mathematics", "Mathematics", { subject: "Mathematics", educationLevel: "GCSE" });
  await platform("science", "Science", { subject: "Science" });
  await platform("english", "English", { subject: "English" });
  await platform("exam", "Exam Preparation", { subject: "Exam preparation" });
  await platform("lounge", "Tutors' Lounge", { audience: "verified_tutors" });
  await platform("approval", "Study group requiring approval", { visibility: "approval_required" });
  await platform("suspension", "Room for current authority checks");
  await platform("restricted", "Restricted membership must stay concealed");
  await platform("draft", "Concealed directory draft", { status: "draft" });
  await platform("private", "Concealed community private room", { visibility: "private" });
  await platform("archived", "Concealed archived community room");
  rooms.archived = await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: rooms.archived.id, expectedVersion: rooms.archived.version, status: "archived" });
  for (let index = 0; index < 17; index++) await platform(`page${index}`, `Z stable community ${String(index + 1).padStart(2, "0")}`);
  const teaching = async (key: string, name: string, extra: Partial<CreateRoomInput> = {}, owner: "tutor" | "revokedTutor" = "tutor") => rooms[key] = await fixture.repository.createTutorRoom(fixture.members[owner].actor, {
    name, status: "active", visibility: "public", audience: "adults", ...extra,
  });
  await teaching("teaching", "GCSE mathematics revision and weekly preparation for confident examination success", {
    subject: "Mathematics", educationLevel: "GCSE", description: "Explore algebra, geometry and examination preparation together. ".repeat(12), rules: "Respect others. Do not share personal contact details.", maxMembers: 30,
  });
  await teaching("locked", "Joined locked revision room", { description: "A locked room remains available to its authorised members." });
  await teaching("full", "Joined full study room", { maxMembers: 2 });
  await teaching("revoked", "Verification dependent teaching room", {}, "revokedTutor");
  await fixture.repository.addMember(fixture.members.tutor.actor, { roomId: fixture.rooms.private.id, userId: fixture.members.student.userId });
  await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms.general.id });
  await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms.locked.id });
  await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms.full.id });
  rooms.locked = await fixture.repository.changeRoomStatus(fixture.members.tutor.actor, { roomId: rooms.locked.id, expectedVersion: rooms.locked.version, status: "locked" });
  await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms.restricted.id });
  const restricted = await fixture.repository.getMembership(fixture.members.student.actor, { roomId: rooms.restricted.id }); assert(restricted);
  await fixture.repository.changeMembership(fixture.members.admin.actor, { roomId: rooms.restricted.id, userId: fixture.members.student.userId, expectedGeneration: restricted.membershipGeneration, expectedVersion: restricted.version, membershipStatus: "restricted" });
  await fixture.repository.addMember(fixture.members.tutorB.actor, { roomId: fixture.rooms.otherPrivate.id, userId: fixture.members.guardian.userId });
  const former = await fixture.repository.getMembership(fixture.members.guardian.actor, { roomId: fixture.rooms.otherPrivate.id }); assert(former);
  await fixture.repository.leaveRoom(fixture.members.guardian.actor, { roomId: fixture.rooms.otherPrivate.id, expectedGeneration: former.membershipGeneration, expectedVersion: former.version });
  const messages = createMessagingRepository(fixture.pool, { pushNotifications: { enabled: false }, emailNotifications: { enabled: false } });
  const conversation = await messages.createConversation(fixture.members.student.actor, { tutorUserId: fixture.members.tutor.userId, subject: "Fictional navigation unread check", initialMessage: "A fictional private question.", clientMessageId: randomUUID() });
  await messages.sendMessage(fixture.members.tutor.actor, { conversationId: conversation.conversation.id, body: "A fictional unread reply.", clientMessageId: randomUUID() });
  const snapshotRoomState = async () => {
    const [memberships, messages, restrictions] = await Promise.all([
      fixture.pool.query('SELECT * FROM chat_room_member ORDER BY "roomId","identityId"'),
      fixture.pool.query('SELECT * FROM chat_room_message ORDER BY "roomId",id'),
      fixture.pool.query('SELECT * FROM chat_room_restriction ORDER BY "roomId","identityId",authority'),
    ]);
    return { memberships: memberships.rows, messages: messages.rows, restrictions: restrictions.rows };
  };
  // Add discovery-specific records only when the original directory regression
  // scenarios have finished. Their original first-page fixtures stay intact.
  const seedSearchRooms = async () => {
    const matches: ChatRoom[] = [];
    for (let index = 1; index <= 17; index++) {
      const key = `discovery${index}`;
      await platform(key, `Discovery beacon ${String(index).padStart(2, "0")}`, {
        description: "A fictional learning group for careful discovery testing.",
        subject: index === 6 ? "Physics" : "Mathematics",
        educationLevel: index === 5 ? "A level" : "GCSE",
        visibility: index === 4 ? "approval_required" : "public",
        ...(index === 2 ? { maxMembers: 1 } : {}),
      });
      if (index === 2) await fixture.repository.joinRoom(fixture.members.guardian.actor, { roomId: rooms[key].id });
      if (index === 3) rooms[key] = await fixture.repository.changeRoomStatus(fixture.members.admin.actor, { roomId: rooms[key].id, expectedVersion: rooms[key].version, status: "locked" });
      if (index === 7) await fixture.repository.joinRoom(fixture.members.student.actor, { roomId: rooms[key].id });
      matches.push(rooms[key]);
    }
    const unicode = await platform("discoveryUnicode", "Zoë's 100% study_group", { subject: "Français", educationLevel: "A level" });
    const hiddenSubject = "Concealed quantum stewardship";
    const hiddenLevel = "Private fellowship 2099";
    const privateRoom = await fixture.room(fixture.rooms.otherPrivate.id);
    await fixture.repository.updateRoom(fixture.members.admin.actor, { roomId: privateRoom.id, expectedVersion: privateRoom.version, subject: hiddenSubject, educationLevel: hiddenLevel });
    const joinedPrivate = await fixture.room(fixture.rooms.private.id);
    const privateSubject = "Joined private geometry";
    const privateLevel = "Private revision";
    await fixture.repository.updateRoom(fixture.members.admin.actor, { roomId: joinedPrivate.id, expectedVersion: joinedPrivate.version, subject: privateSubject, educationLevel: privateLevel });
    return { matches, unicode, hiddenSubject, hiddenLevel, privateSubject, privateLevel };
  };
  return { ...fixture, directoryRooms: rooms, directoryPageErrors, platform, snapshotRoomState, seedSearchRooms };
}
