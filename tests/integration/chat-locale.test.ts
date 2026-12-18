import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "pg";
import { createRoomDirectoryRepository } from "../../src/lib/chat-rooms/directory-repository.js";
import { createRoomInvitationRepository } from "../../src/lib/chat-rooms/invitation-repository.js";
import { readChatLocaleCompatibility } from "../../src/lib/chat-rooms/locale-compatibility.js";
import { createChatRoomRepository } from "../../src/lib/chat-rooms/repository.js";
import { ChatRoomError } from "../../src/lib/chat-rooms/types.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { chatActorFor, chatFixture, chatTestDatabaseURL, seedChatMember } from "../chat-test-helpers.js";

const secret = "disposable-unicode-chat-test-secret-32-characters";
const failed = (code: ChatRoomError["code"]) => (error: unknown) => error instanceof ChatRoomError && error.code === code;

async function localeReport() {
  const client = new Client({ connectionString: chatTestDatabaseURL(), connectionTimeoutMillis: 2_000, statement_timeout: 5_000 });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    assert.equal((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only, "on");
    return await readChatLocaleCompatibility(client);
  } finally { try { await client.query("ROLLBACK"); } finally { await client.end(); } }
}

test("read-only PostgreSQL locale verification detects unsupported Unicode comparison behavior", async t => {
  const report = await localeReport();
  t.diagnostic(JSON.stringify(report));
  assert.equal(report.serverEncoding, "UTF8");
  assert(report.probes);
  const failedProbes = Object.entries(report.probes).filter(([, passed]) => !passed).map(([name]) => name);
  assert.equal(report.supported, failedProbes.length === 0 && report.recordedVersion === report.actualVersion);
  for (const name of failedProbes) assert(report.issues.some(issue => issue.includes(name)));
  if (report.provider === "libc" && ["C", "POSIX"].includes(report.ctype)) {
    assert.equal(report.supported, false, "libc C must be clearly rejected, not silently treated as Unicode-compatible.");
    assert.equal(report.probes.accentedCase, false);
    assert.equal(report.probes.optionDeduplication, false);
  }
});

test("supported Unicode locales preserve directory and relationship-limited recipient search", { timeout: 120_000 }, async t => {
  const report = await localeReport();
  if (!report.supported) { t.skip(`Unsupported locale ${report.ctype}: ${report.issues.join(" ")}`); return; }
  const f = await chatFixture(t), core = createChatRoomRepository(f.pool);
  const directory = createRoomDirectoryRepository(f.pool, { cursorSecret: secret }), invitations = createRoomInvitationRepository(f.pool, { secret });
  const admin = await seedChatMember(f.pool, { role: "admin", noProfile: true });
  const owner = await seedChatMember(f.pool, { role: "tutor", tutorVerificationStatus: "verified" });
  const member = await seedChatMember(f.pool), peer = await seedChatMember(f.pool), stranger = await seedChatMember(f.pool);
  const a = await chatActorFor(admin), o = await chatActorFor(owner), s = await chatActorFor(member), p = await chatActorFor(peer), outsider = await chatActorFor(stranger);
  const literal = await core.createPlatformRoom(a, { name: "Caf\u00e9 O'Brien 100%_", status: "active", visibility: "public", subject: "Cafe\u0301\u00a0 \u00e9tude", educationLevel: "\u00c9TUDE\u00a0  GCSE" });
  const duplicate = await core.createPlatformRoom(a, { name: "Canonical duplicate", status: "active", visibility: "public", subject: "CAF\u00c9 \u00c9TUDE", educationLevel: "\u00e9tude gcse" });
  const privateRoom = await core.createPlatformRoom(a, { name: "Private Caf\u00e9 sentinel", status: "active", visibility: "private", subject: "Hidden CAF\u00c9", educationLevel: "Hidden \u00c9TUDE" });

  await t.test("accented filters deduplicate canonical equivalents and literal punctuation stays private", async () => {
    const filtered = await directory.listRooms(s, { tab: "community", subject: " caf\u00e9\u2003 \u00e9tude ", level: "E\u0301tude\tGCSE" });
    assert.deepEqual(filtered.items.map(room => room.id).sort(), [literal.id, duplicate.id].sort());
    for (const q of ["CAF\u00c9", "Cafe\u0301 O'Brien", "100%_", "%_", "O'Brien"]) {
      const matches = await directory.listRooms(s, { tab: "community", q });
      assert(matches.items.some(room => room.id === literal.id));
      assert(!matches.items.some(room => room.id === privateRoom.id));
    }
    assert.deepEqual((await directory.listRooms(s, { tab: "community", q: "101%_" })).items, []);
    const options = await directory.getFilterOptions(s, { tab: "community" });
    assert.equal(options.subjects.filter(label => label.toLowerCase() === "caf\u00e9 \u00e9tude").length, 1);
    assert.equal(options.levels.filter(label => label.toLowerCase() === "\u00e9tude gcse").length, 1);
    assert(!JSON.stringify(options).includes("Hidden"));
    assert.deepEqual((await directory.listRooms(outsider, { tab: "community", q: privateRoom.name })).items, []);
  });

  await t.test("identical Unicode names retain UUID pagination and exact criteria isolation", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 14; index++) ids.push((await core.createPlatformRoom(a, { name: "Caf\u00e9 pagination", status: "active", visibility: "public", subject: "CAF\u00c9 r\u00e9p\u00e9tition" })).id);
    const query = { tab: "community", subject: "caf\u00e9 r\u00e9p\u00e9tition", sort: "name_asc" } as const;
    const first = await directory.listRooms(s, query); assert(first.nextCursor);
    const second = await directory.listRooms(s, { ...query, subject: "cafe\u0301  r\u00e9p\u00e9tition", cursor: first.nextCursor });
    assert.deepEqual([...first.items, ...second.items].map(room => room.id), ids.sort());
    assert.equal(second.nextCursor, null);
    await assert.rejects(directory.listRooms(s, { ...query, subject: "CAF\u00c9 R\u00c9P\u00c9TITION", cursor: first.nextCursor }), failed("INVALID_INPUT"));
    await assert.rejects(directory.listRooms(outsider, { ...query, cursor: first.nextCursor }), failed("INVALID_INPUT"));
  });

  await t.test("recipient search normalizes retained names and preserves relationship, cursor and block fences", async () => {
    await f.pool.query('UPDATE "user" SET name=$1 WHERE id=ANY($2::text[])', ["E\u0301lodie\u00a0  O'Brien 100%_", [member.userId, peer.userId, stranger.userId]]);
    const direct = createMessagingRepository(f.pool);
    await direct.createConversation(s, { tutorUserId: owner.userId, subject: "Unicode relationship one", initialMessage: "Synthetic local relationship" });
    await direct.createConversation(p, { tutorUserId: owner.userId, subject: "Unicode relationship two", initialMessage: "Synthetic local relationship" });
    const room = await core.createTutorRoom(o, { name: "Unicode invitations", status: "active", visibility: "private" });
    const query = { roomId: room.id, search: "\u00e9LODIE", limit: 1 } as const;
    const first = await invitations.searchRecipients(o, query); assert(first.nextCursor);
    const second = await invitations.searchRecipients(o, { ...query, search: "  e\u0301LODIE  ", cursor: first.nextCursor });
    assert.equal(first.items.length + second.items.length, 2); assert.equal(second.nextCursor, null);
    for (const item of [...first.items, ...second.items]) assert.deepEqual(Object.keys(item).sort(), ["accountType", "displayName", "inviteToken"]);
    await assert.rejects(async () => invitations.searchRecipients(o, { ...query, search: "\u00c9lodie", cursor: first.nextCursor! }), failed("CONFLICT"));
    assert.equal((await invitations.searchRecipients(o, { roomId: room.id, search: " \u00c9lodie\tO'Brien " })).items.length, 2);
    assert.equal((await invitations.searchRecipients(o, { roomId: room.id, search: "100%_" })).items.length, 2);
    assert.deepEqual((await invitations.searchRecipients(o, { roomId: room.id, search: "101%_" })).items, []);
    await direct.blockUser(s, owner.userId);
    assert.equal((await invitations.searchRecipients(o, { roomId: room.id, search: "\u00e9lodie" })).items.length, 1);
  });
});
