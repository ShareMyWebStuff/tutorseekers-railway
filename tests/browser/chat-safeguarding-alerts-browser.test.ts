import assert from "node:assert/strict";
import { test } from "node:test";
import { moderationBrowserFixture } from "./chat-moderation-browser-fixture";
import { untilTutor } from "./chat-tutor-browser-fixture";

test("administrator alert badge outside dashboard, controlled case-age reminders and account concealment", { timeout: 240000 }, async t => {
  const settings = { CHAT_ROOM_MODERATION_ENABLED: "true", SAFEGUARDING_REMINDERS_ENABLED: "true", SAFEGUARDING_URGENT_UNASSIGNED_MINUTES: "1", SAFEGUARDING_HIGH_UNASSIGNED_MINUTES: "2", SAFEGUARDING_OUTSTANDING_MINUTES: "3" };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]])); Object.assign(process.env, settings);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.safeguarding;
  const admin = await f.signInPersona("admin"), student = await f.signInPersona("student");
  await f.openChat(student.page, room.id); await f.navigate(admin.page, "/chat-rooms");
  const badge = () => admin.page.locator("[data-safeguarding-count]:visible");
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "0", "Administrator did not establish an authoritative zero baseline");
  assert.equal(await admin.page.getByRole("complementary", { name: "Safeguarding notifications" }).count(), 0);
  // A disposable BEFORE INSERT clock fixture preserves all production guards;
  // no immutable existing case timestamp or production database is modified.
  await f.pool.query(`CREATE FUNCTION fixture_reminder_clock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."createdAt":=clock_timestamp()-interval '5 minutes'; RETURN NEW; END $$;
    CREATE TRIGGER zzz_fixture_reminder_clock BEFORE INSERT ON chat_room_moderation_case FOR EACH ROW EXECUTE FUNCTION fixture_reminder_clock()`);
  const sent = await f.sendModerationMessage(room.id, "Fictional private alert evidence");
  try { await f.reportMessage(student.page, room.id, sent.message.id, "grooming", "Fictional confidential reporter explanation"); }
  finally { await f.pool.query("DROP TRIGGER zzz_fixture_reminder_clock ON chat_room_moderation_case; DROP FUNCTION fixture_reminder_clock()"); }
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "1", "Live administrator badge did not reconcile the protected report");
  const alert = admin.page.getByRole("complementary", { name: "Safeguarding notifications" }); await alert.waitFor();
  assert.match(await alert.innerText(), /Safeguarding investigations have changed/);
  const response = await f.request(admin.context, "GET", "/api/chat-rooms/moderation/safeguarding"); assert.equal(response.status(), 200);
  const summary = (await response.json()).summary; assert.equal(summary.outstanding, "1"); assert.equal(summary.attention, "1"); assert.equal(summary.highUnassigned, "1"); assert.equal(summary.longRunning, "1");
  const queue = (await (await f.request(admin.context, "GET", "/api/chat-rooms/moderation/cases?view=safeguarding")).json()).queue;
  const id = queue.items[0].id as string;
  for (const sensitive of [id, room.name, "grooming", "Fictional private alert evidence", "Fictional confidential reporter explanation"]) { assert(!(await alert.innerText()).includes(sensitive)); assert(!JSON.stringify(summary).includes(sensitive)); }
  await f.screenshot(admin.page, "safeguarding-alert-desktop");
  await alert.getByRole("link", { name: "View safeguarding", exact: true }).click();
  await admin.page.locator(`[data-moderation-case="${id}"]`).waitFor();
  await admin.page.getByRole("region", { name: "Safeguarding attention" }).getByRole("button", { name: "High-priority unassigned 1", exact: true }).waitFor();
  assert.equal(await badge().getAttribute("data-safeguarding-count"), "1", "Viewing must not mark the workload read");
  await admin.page.getByRole("button", { name: "High-priority unassigned 1", exact: true }).click();
  await untilTutor(() => admin.page.url().includes("reminder=high_unassigned"), "Reminder card did not apply its native filter");
  await admin.page.locator(`[data-moderation-case="${id}"]`).waitFor();
  await f.screenshot(admin.page, "safeguarding-reminders-desktop");
  await admin.page.setViewportSize({ width: 390, height: 844 });
  assert(await admin.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await admin.page.getByRole("button", { name: "Open account menu", exact: true }).click();
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "1", "Mobile navigation lost the protected count");
  await f.screenshot(admin.page, "safeguarding-alert-mobile"); await admin.page.keyboard.press("Escape");
  await admin.page.setViewportSize({ width: 1440, height: 1000 }); await f.navigate(admin.page, "/chat-rooms");
  await f.action(admin.context, id, { action: "start_review" });
  await untilTutor(async () => (await f.detail(admin.context, id)).case.status === "under_review", "Review did not start");
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "1", "Under-review case did not remain outstanding");
  await f.action(admin.context, id, { action: "resolve_no_action", reason: "Fictional investigation completed" });
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "0", "Resolved case did not leave outstanding workload");
  await f.action(admin.context, id, { action: "reopen", reason: "Fictional new review information" });
  await untilTutor(async () => await badge().getAttribute("data-safeguarding-count") === "1", "Reopened case did not return to workload");
  const denied = await f.request(student.context, "GET", "/api/chat-rooms/moderation/safeguarding"); assert.equal(denied.status(), 403); assert(!(await denied.text()).includes("outstanding"));
  await admin.page.getByRole("button", { name: "Sign Out", exact: true }).click();
  await untilTutor(async () => await admin.page.locator("[data-safeguarding-count]").count() === 0 && await admin.page.getByRole("complementary", { name: "Safeguarding notifications" }).count() === 0, "Sign-out retained protected state");
  await f.authenticate(admin.page, "student"); await f.navigate(admin.page, "/chat-rooms");
  assert.equal(await admin.page.locator("[data-safeguarding-count]").count(), 0); assert.equal(await admin.page.getByRole("complementary", { name: "Safeguarding notifications" }).count(), 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_moderation_action WHERE kind IN ('evidence_inspected','reporter_details_accessed')")).rows[0].n, 0);
});
