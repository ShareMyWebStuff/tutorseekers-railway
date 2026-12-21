import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { replyFixture, replyEnvironment, replySecret } from "../chat-reply-test-helpers";
import { seedChatMember, chatActorFor } from "../chat-test-helpers";
import { createChatRoomAdminRepository } from "../../src/lib/chat-rooms/admin-repository";
import { createRoomMessageTokenCodec } from "../../src/lib/chat-rooms/message-token";
import { createChatRoomAdminApi } from "../../src/lib/chat-rooms/admin-api";
import { chatAdministratorScope } from "../../src/lib/chat-rooms/admin-scope";
import { PinCapacityError } from "../../src/lib/chat-rooms/pins";

async function fixture(t: TestContext) {
  const f = await replyFixture(t);
  replyEnvironment(t, { CHAT_ROOM_PINS_ENABLED: "true", CHAT_ROOM_MAX_PINNED_MESSAGES: "1", CHAT_ROOM_MODERATION_ENABLED: "false" });
  const repo = createChatRoomAdminRepository(f.pool, replySecret);
  const makePlatform = () => f.core.createPlatformRoom(f.a, { name: "Platform " + randomUUID(), status: "active", visibility: "public" });
  const room = await makePlatform(), id = room.id;
  for (const actor of [f.p, f.v]) await f.core.joinRoom(actor, { roomId: id });
  const send = async (text: string) => (await f.send(f.p, id, text)).message.id;
  const review = (actor = f.a, roomId = id) => repo.reviewPins(actor, roomId, "platform_pin_review");
  const apply = (selection: string, actor = f.a, roomId = id) => repo.applyPinSelection(actor, roomId, selection);
  return { ...f, repo, room, id, send, review, apply, makePlatform };
}

test("a purpose-limited review and single-action selections work without moderation or participation", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 11; i++) await f.send("Ordinary message " + i);
  const message = await f.send("Confidential " + "a".repeat(180));
  await assert.rejects(f.repo.reviewPins(f.a, f.id, "browse"));
  await assert.rejects(f.web.openShell(f.a, { roomId: f.id }));
  const result = await f.review();
  assert.equal(result.items.length, 10);
  const first = result.items[0];
  assert.equal(first.preview.length, 160);
  assert.deepEqual(Object.keys(first).sort(), ["createdAt", "pinned", "preview", "selection"]);
  assert(!JSON.stringify(result).includes(message));
  assert.equal(result.items.at(-1)?.preview, "Ordinary message 2");
  assert.equal(await f.apply(first.selection), true);
  assert.equal(await f.apply(first.selection), false);
  for (let i = 0; i < 10; i++) await f.send("New " + i);
  const current = await f.review();
  assert.equal(current.items.length, 11);
  assert(current.items[0].pinned);
  assert(await f.apply(current.items[0].selection));
  await assert.rejects(f.apply(first.selection), { code: "CONFLICT" });
  const audit = (await f.pool.query(`SELECT "eventType",metadata,"pinMessageId" FROM chat_room_audit_event
    WHERE "roomId"=$1 AND "actorIdentityId"=$2 AND "eventType"<>'room_created' ORDER BY "createdAt"`, [f.id, f.admin.identityId])).rows;
  assert.deepEqual(audit.map(row => row.eventType), ["platform_pin_review", "message_pinned", "platform_pin_review", "message_unpinned"]);
  assert(audit.every(row => Object.keys(row.metadata).length === 0));
  assert.deepEqual(audit.map(row => row.pinMessageId), [null, message, null, message]);
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_moderation_case")).rowCount, 0);
  assert.equal((await f.pool.query('SELECT 1 FROM chat_room_member WHERE "identityId"=$1', [f.admin.identityId])).rowCount, 0);
});

test("platform pin grants fence account, room, expiry, configuration, role and session", async t => {
  const f = await fixture(t);
  await f.send("Workshop");
  const { selection } = (await f.review()).items[0];
  const tutor = await f.make();
  await assert.rejects(f.review(f.a, tutor.id));
  for (const actor of [f.o, f.v, await chatActorFor(await seedChatMember(f.pool, { role: "parent_guardian" }))]) {
    await assert.rejects(f.review(actor));
    await assert.rejects(f.apply(selection, actor));
  }
  await assert.rejects(f.apply(selection, f.a, tutor.id));
  await assert.rejects(f.apply(selection, f.a, (await f.makePlatform()).id), { code: "CONFLICT" });
  const other = await chatActorFor(await seedChatMember(f.pool, { role: "admin", noProfile: true }));
  await assert.rejects(f.apply(selection, other), { code: "CONFLICT" });
  const codec = createRoomMessageTokenCodec(replySecret);
  const expired = codec.platformSelection(f.a, f.id, { ...codec.readPlatformSelection(f.a, f.id, selection), expires: 1 });
  await assert.rejects(f.apply(expired), { code: "CONFLICT" });
  process.env.CHAT_ROOM_PINS_ENABLED = "false";
  await assert.rejects(f.review()); await assert.rejects(f.apply(selection));
  process.env.CHAT_ROOM_PINS_ENABLED = "true";
  await f.pool.query('UPDATE "user" SET role=$1 WHERE id=$2', ["student", f.admin.userId]);
  await assert.rejects(f.apply(selection));
  await f.pool.query('UPDATE "user" SET role=$1 WHERE id=$2', ["admin", f.admin.userId]);
  await f.pool.query('DELETE FROM "session" WHERE id=$1', [f.admin.sessionId]);
  await assert.rejects(f.apply(selection));
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_message_pin")).rowCount, 0);
});

test("selected content cannot bypass new protected cases or removal even when moderation UI is off", async t => {
  const f = await fixture(t), removed = await f.send("Removed"), protectedId = await f.send("Protected");
  const before = await f.review();
  await f.remove(f.id, removed);
  await f.moderation.report(f.v, { roomId: f.id, context: (await f.web.openShell(f.v, { roomId: f.id })).context,
    messageId: protectedId, report: { category: "child_safeguarding", information: "Fictional escalation", clientReportId: randomUUID() } });
  assert.deepEqual((await f.review()).items, []);
  for (const item of before.items) await assert.rejects(f.apply(item.selection));
});

test("inspection and mutation audit failures fail closed and concurrent selections share capacity", async t => {
  const f = await fixture(t);
  await f.send("One"); await f.send("Two");
  const { items } = await f.review();
  await f.pool.query(`CREATE FUNCTION reject_pin_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
    CREATE TRIGGER reject_pin_audit BEFORE INSERT ON chat_room_audit_event FOR EACH ROW EXECUTE FUNCTION reject_pin_audit()`);
  await assert.rejects(f.review());
  await assert.rejects(f.apply(items[0].selection));
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_message_pin")).rowCount, 0);
  await f.pool.query("DROP TRIGGER reject_pin_audit ON chat_room_audit_event");
  const results = await Promise.allSettled(items.map(item => f.apply(item.selection)));
  assert.equal(results.filter(result => result.status === "fulfilled" && result.value).length, 1);
  assert.equal(results.filter(result => result.status === "rejected" && result.reason instanceof PinCapacityError).length, 1);
  assert.equal((await f.review()).items.filter(item => item.pinned).length, 1);
});

test("platform HTTP rejects browse parameters, missing purpose, spoofed roles and unauthenticated scopes before review", async t => {
  const f = await fixture(t), origin = "http://localhost:3456";
  const scope = chatAdministratorScope(f.a, replySecret);
  const api = createChatRoomAdminApi({
    trustedOrigins: () => [origin],
    async getService() { return { actor: f.a, repository: f.repo, scope }; }
  });
  const review = (body: object, suffix = "", session = scope, site = origin) => api.reviewPins(
    new Request(origin + "/api/admin/chat-rooms/" + f.id + "/pins" + suffix, {
      method: "POST", body: JSON.stringify(body),
      headers: { Origin: site, "Content-Type": "application/json", "X-Chat-Administration-Scope": session }
    }), f.id);
  const valid = { purpose: "platform_pin_review" };
  assert.equal((await review(valid, "?cursor=1")).status, 400);
  assert.equal((await review({})).status, 400);
  assert.equal((await review({ ...valid, role: "admin" })).status, 400);
  assert.equal((await review(valid, "", "old-session")).status, 401);
  assert.equal((await review(valid, "", scope, "https://other.invalid")).status, 403);
  assert.equal((await f.pool.query("SELECT 1 FROM chat_room_audit_event WHERE \"eventType\"='platform_pin_review'")).rowCount, 0);
});

test("CHAT-R52 protected platform case retires the pin without removing the message and frees capacity", async t => {
  const f = await fixture(t);
  const messageId = await f.send("Workshop announcement");
  const original = async () => (await f.pool.query("SELECT * FROM chat_room_message WHERE id=$1", [messageId])).rows;
  const before = await original();
  const { selection } = (await f.review()).items[0];
  await f.apply(selection);
  const scope = { roomId: f.id, context: (await f.web.openShell(f.v, { roomId: f.id })).context };
  const pins = async () => (await f.web.pins(f.v, scope)).items.map(item => item.id);
  assert.deepEqual(await pins(), [messageId]);
  await f.moderation.report(f.v, { ...scope, messageId, report: {
    category: "child_safeguarding", information: "Fictional safeguarding report", clientReportId: randomUUID()
  } });
  const row = (await f.pool.query('SELECT protected,active FROM chat_room_moderation_case JOIN chat_room_message_pin USING ("messageId","roomId") WHERE "messageId"=$1', [messageId])).rows[0];
  assert.equal(row.protected, true);
  assert.deepEqual((await f.review()).items, []);
  assert.equal(row.active, false, "a protected case cannot keep an active pin");
  assert.deepEqual(await pins(), []);
  assert.deepEqual(await original(), before);
  await assert.rejects(f.apply(selection));
  const other = await f.send("Next announcement");
  assert(await f.apply((await f.review()).items[0].selection));
  assert.deepEqual(await pins(), [other]);
});
