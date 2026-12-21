import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { moderationBrowserFixture } from "./chat-moderation-browser-fixture";
import { untilTutor } from "./chat-tutor-browser-fixture";

test("content controls reject before delivery, retain editable drafts, and persist across reloads and tabs", { timeout: 240000 }, async t => {
  const settings = { CHAT_ROOM_MODERATION_ENABLED: "true", CHAT_CONTENT_CONTROLS_ENABLED: "true", CHAT_CONTENT_CONTACT_POLICY: "everyone", CHAT_SPAM_CONTROLS_ENABLED: "true", CHAT_SPAM_FINGERPRINT_KEY: "d".repeat(64), CHAT_SPAM_BURST_LIMIT: "100", CHAT_CONTENT_PROHIBITED_PHRASES_JSON: '["violet badger"]' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]])); Object.assign(process.env, settings);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.ordinary;
  const student = await f.signInPersona("student"), tutor = await f.signInPersona("owner");
  await f.openChat(tutor.page, room.id); await f.openChat(student.page, room.id);
  const editor = student.page.getByRole("textbox", { name: "Message", exact: true });
  const state = async () => (await f.pool.query(`SELECT
    (SELECT "nextMessageSequence"::text FROM chat_room WHERE id=$1) AS sequence,
    (SELECT count(*)::int FROM chat_room_content_acceptance) AS acceptances,
    (SELECT jsonb_agg(jsonb_build_array("identityId","lastReadSequence") ORDER BY "identityId") FROM chat_room_member WHERE "roomId"=$1) AS reads`, [room.id])).rows;
  const beforeContact = await state(), privateBeforeContact = await f.privateFingerprint(), contact = "Please email student@school.invalid?!";
  const contactResponse = student.page.waitForResponse(r => r.url().endsWith(`/api/chat-rooms/${room.id}/messages`) && r.request().method() === "POST");
  await editor.fill(contact); await editor.press("Enter");
  const response = await contactResponse; assert.equal(response.status(),400); assert.equal((await response.json()).error.code,"CONTENT_CONTACT");
  assert.equal(await editor.inputValue(),contact); assert.deepEqual(await state(),beforeContact);
  assert.equal(await f.privateFingerprint(),privateBeforeContact);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_message WHERE body=$1",[contact])).rows[0].n,0);
  assert.equal(await tutor.page.getByText(contact,{ exact:true }).count(),0);
  const forged = await f.request(student.context,"POST",`/api/chat-rooms/${room.id}/messages`,{ body:contact,clientMessageId:randomUUID(),role:"tutor" },await f.chatContext(student.page,room.id));
  assert.equal(forged.status(),400); assert.equal((await forged.json()).error.code,"INVALID_INPUT"); assert.deepEqual(await state(),beforeContact);
  const phraseResponse = student.page.waitForResponse(r => r.url().endsWith(`/api/chat-rooms/${room.id}/messages`) && r.request().method() === "POST");
  await editor.fill("A violet badger fictional example"); await editor.press("Enter");
  assert.equal((await phraseResponse).status(),400);
  await student.page.getByText("Your message could not be sent. Please review the wording and try again.", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "A violet badger fictional example");
  assert.equal(await tutor.page.getByText("A violet badger fictional example", { exact: true }).count(), 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_message WHERE body=$1", ["A violet badger fictional example"])).rows[0].n, 0);
  await editor.fill("A valid edited educational example"); await editor.press("Enter");
  await untilTutor(async () => (await f.pool.query("SELECT count(*)::int AS n FROM chat_room_message WHERE body=$1", ["A valid edited educational example"])).rows[0].n === 1, "Edited message was not persisted");
  await tutor.page.bringToFront(); await tutor.page.getByText("A valid edited educational example", { exact: true }).waitFor();
  const path = `/api/chat-rooms/${room.id}/messages`, token = await f.chatContext(student.page, room.id);
  for (let i = 0; i < 3; i++) assert.equal((await f.request(student.context, "POST", path, { body: "A repeated fictional classroom example", clientMessageId: randomUUID() }, token)).status(), 200);
  await f.openChat(student.page, room.id);
  const tab = await student.context.newPage(); await f.openChat(tab, room.id);
  const duplicate = await tab.evaluate(async ({ path, token }) => {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Chat-Context": token }, body: JSON.stringify({ body: "A REPEATED fictional classroom example", clientMessageId: crypto.randomUUID() }) });
    return { status: response.status, code: (await response.json()).error?.code, retryAfter: response.headers.get("Retry-After") };
  }, { path, token: await f.chatContext(tab, room.id) });
  assert.equal(duplicate.status, 429); assert.equal(duplicate.code, "SPAM_DUPLICATE"); assert(Number(duplicate.retryAfter) > 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_message WHERE body=$1", ["A REPEATED fictional classroom example"])).rows[0].n, 0);
  await tab.close(); await student.page.bringToFront(); await student.page.setViewportSize({ width: 390, height: 844 });
  await editor.fill("Keyboard mobile follow-up"); await editor.press("Shift+Enter"); await editor.fill("Keyboard mobile follow-up\nSecond line"); await editor.press("Enter");
  await untilTutor(async () => (await f.pool.query("SELECT count(*)::int AS n FROM chat_room_message WHERE body=$1", ["Keyboard mobile follow-up\nSecond line"])).rows[0].n === 1, "Mobile keyboard send did not persist");
  await f.screenshot(student.page, "content-controls-mobile");
  const reported = await f.sendModerationMessage(room.id, "A fictional reportable mathematical example");
  await f.reportMessage(student.page, room.id, reported.message.id, "harassment", "violet badger fictional reporting explanation: student@school.invalid!");
});
