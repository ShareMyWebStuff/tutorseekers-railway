import assert from "node:assert/strict";
import { test } from "node:test";
import { moderationBrowserFixture } from "./chat-moderation-browser-fixture";
import { untilTutor } from "./chat-tutor-browser-fixture";
import { randomUUID } from "node:crypto";
import { createRoomModerationRepository } from "../../src/lib/chat-rooms/moderation-repository";
import { createRoomMessageRepository } from "../../src/lib/chat-rooms/message-repository";

test("administrator safeguarding lifecycle, protected denial and desktop/mobile layouts", { timeout: 240000 }, async t => {
  const previous = process.env.CHAT_ROOM_MODERATION_ENABLED; process.env.CHAT_ROOM_MODERATION_ENABLED = "true";
  t.after(() => { if (previous === undefined) delete process.env.CHAT_ROOM_MODERATION_ENABLED; else process.env.CHAT_ROOM_MODERATION_ENABLED = previous; });
  const f = await moderationBrowserFixture(t), room = f.moderationRooms.safeguarding;
  const admin = await f.signInPersona("admin"), student = await f.signInPersona("student");
  await f.openChat(student.page, room.id);
  const sent = await f.sendModerationMessage(room.id, "Fictional safeguarding browser evidence");
  await f.reportMessage(student.page, room.id, sent.message.id, "grooming", "Fictional protected browser report");
  const path = `/admin/chat-rooms/reports?view=safeguarding&roomId=${room.id}`;
  const queueResponse = await f.request(admin.context, "GET", `/api/chat-rooms/moderation/cases?view=safeguarding&roomId=${room.id}`);
  assert.equal(queueResponse.status(), 200); const queue = (await queueResponse.json()).queue; assert.equal(queue.safeguarding.outstanding, "1");
  const id = queue.items[0].id as string, row = () => admin.page.locator(`[data-moderation-case="${id}"]`);
  await f.navigate(admin.page, path); await row().waitFor();
  await admin.page.getByRole("region", { name: "Safeguarding summary" }).waitFor();
  const cardResponse = admin.page.waitForResponse(response => {
    const url = new URL(response.url()); return url.pathname === "/api/chat-rooms/moderation/cases" && url.searchParams.get("status") === "outstanding" && response.status() === 200;
  });
  await admin.page.getByRole("button", { name: "Outstanding protected cases 1", exact: true }).click(); await cardResponse; await row().waitFor();
  assert.equal(new URL(admin.page.url()).searchParams.get("status"), "outstanding");
  await f.screenshot(admin.page, "safeguarding-desktop");
  await admin.page.setViewportSize({ width: 390, height: 844 });
  assert(await admin.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "Mobile safeguarding layout must not overflow horizontally");
  await f.screenshot(admin.page, "safeguarding-mobile");
  await admin.page.setViewportSize({ width: 1440, height: 1000 });
  await admin.page.getByLabel("Assignment", { exact: true }).focus();
  assert(await admin.page.getByLabel("Assignment", { exact: true }).evaluate(element => element === document.activeElement));
  await admin.page.keyboard.press("Tab");
  assert(await admin.page.getByLabel("Report category", { exact: true }).evaluate(element => element === document.activeElement), "Filters must support native keyboard navigation");
  await row().getByRole("link", { name: "Review case" }).click();
  await admin.page.locator(`[data-case-id="${id}"]`).waitFor();
  await admin.page.getByRole("button", { name: "Start review", exact: true }).click();
  await admin.page.getByRole("button", { name: "Confirm start review", exact: true }).click();
  await untilTutor(async () => (await f.detail(admin.context, id)).case.status === "under_review", "Protected investigation did not start");
  await admin.page.getByRole("link", { name: "Back to message reports", exact: true }).click(); await row().waitFor();
  assert.match(await row().innerText(), /Under review/); assert(admin.page.url().includes("view=safeguarding"));
  await row().getByRole("link", { name: "Review case" }).click(); await admin.page.locator(`[data-case-id="${id}"]`).waitFor();
  await admin.page.getByRole("button", { name: "Resolve without removal", exact: true }).click();
  await admin.page.getByLabel("Moderation reason", { exact: true }).fill("Fictional completed safeguarding investigation");
  await admin.page.getByRole("button", { name: "Confirm resolve without removal", exact: true }).click();
  await untilTutor(async () => (await f.detail(admin.context, id)).case.status === "resolved_no_action", "Protected investigation did not resolve");
  const casePath = new URL(admin.page.url()).pathname + new URL(admin.page.url()).search;
  await admin.page.getByRole("link", { name: "Back to message reports", exact: true }).click();
  await admin.page.getByText("There are no outstanding safeguarding cases.", { exact: true }).waitFor();
  await f.navigate(admin.page, casePath); await admin.page.locator(`[data-case-id="${id}"]`).waitFor();
  await admin.page.getByRole("button", { name: "Reopen case", exact: true }).click();
  await admin.page.getByLabel("Moderation reason", { exact: true }).fill("Fictional new information requires review");
  await admin.page.getByRole("button", { name: "Confirm reopening", exact: true }).click();
  await untilTutor(async () => (await f.detail(admin.context, id)).case.status === "escalated", "Protected investigation did not reopen");
  await admin.page.getByRole("link", { name: "Back to message reports", exact: true }).click(); await row().waitFor();
  // Seed normal guarded reports in the disposable fixture; no production limits
  // or database guards are changed to create this bounded two-page workload.
  const secret = "safeguarding-pagination-browser-fixture-secret";
  const reports = createRoomModerationRepository(f.pool, { enabled: true, secret, safeguardingTenMinuteLimit: 1000, safeguardingHourlyLimit: 1000 });
  const history = createRoomMessageRepository(f.pool, { secret }), reporter = f.members.student.actor;
  const shell = await history.openShell(reporter, { roomId: room.id });
  for (let index = 0; index < 26; index++) {
    const message = await f.sendModerationMessage(room.id, `Fictional pagination evidence ${index}`);
    await reports.report(reporter, { roomId: room.id, messageId: message.message.id, context: shell.context, report: { category: "grooming", information: "Fictional pagination report", clientReportId: randomUUID() } });
  }
  const filters = new URLSearchParams({ view: "safeguarding", roomId: room.id, status: "escalated", assignment: "unassigned", priority: "high", category: "grooming", sort: "oldest" });
  const seeded = await f.request(admin.context, "GET", `/api/chat-rooms/moderation/cases?${filters}`);
  assert.equal(seeded.status(), 200); const seedQueue = (await seeded.json()).queue;
  assert(Number(seedQueue.total) > 25 && seedQueue.nextCursor, "The guarded fixture must supply more than one matching page");
  const filteredPath = `/admin/chat-rooms/reports?${filters}`;
  await f.navigate(admin.page, filteredPath);
  const nextLink = admin.page.getByRole("link", { name: "Next report page", exact: true }); await nextLink.waitFor();
  const staleHref = await nextLink.getAttribute("href"); assert(staleHref);
  const cases = await admin.page.locator("[data-moderation-case]").evaluateAll(elements => elements.map(element => element.getAttribute("data-moderation-case")));
  assert.equal(cases.length, 25); const anchor = cases.at(-1); assert(anchor);
  await f.action(admin.context, anchor, { action: "note", text: "Fictional authorised anchor revision change" });
  const navigation = admin.page.waitForResponse(response => response.request().isNavigationRequest() && response.url().includes("cursor="));
  await f.navigate(admin.page, staleHref); assert.equal((await navigation).status(), 200);
  const recoveryNotice = admin.page.getByRole("status").filter({ hasText: "The investigation list has changed. You have been returned to the first matching page." });
  await recoveryNotice.waitFor(); await admin.page.locator("[data-moderation-case]").first().waitFor();
  const corrected = new URL(admin.page.url()); assert.equal(corrected.searchParams.has("cursor"), false);
  for (const [key, value] of filters) assert.equal(corrected.searchParams.get(key), value);
  const current = await f.request(admin.context, "GET", `/api/chat-rooms/moderation/cases?${filters}`);
  assert.equal(current.status(), 200); const expected = (await current.json()).queue.items.map((item: { id: string }) => item.id);
  assert.deepEqual(await admin.page.locator("[data-moderation-case]").evaluateAll(elements => elements.map(element => element.getAttribute("data-moderation-case"))), expected);
  await f.screenshot(admin.page, "safeguarding-pagination-recovered");
  await f.navigate(admin.page, corrected.pathname + corrected.search); await admin.page.locator("[data-moderation-case]").first().waitFor();
  assert.equal(await recoveryNotice.count(), 0); assert.equal(new URL(admin.page.url()).searchParams.has("cursor"), false);
  const denial = await f.request(student.context, "GET", `/api/chat-rooms/moderation/cases?view=safeguarding&roomId=${room.id}`);
  assert.equal(denial.status(), 403); const denied = await denial.json(); assert(!("queue" in denied)); assert(!JSON.stringify(denied).includes(id));
  await f.navigate(student.page, path); assert.equal(await student.page.getByRole("region", { name: "Safeguarding summary" }).count(), 0);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM chat_room_moderation_action WHERE kind IN ('evidence_inspected','reporter_details_accessed')")).rows[0].n, 0);
  // The participant can still read the reported text but must lose it on
  // suspension. A fresh admission check after restoration must not recover
  // the previous draft or any protected investigation details.
  const page = student.page;
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  const unavailable = page.getByRole("heading", { name: "Room chat unavailable", exact: true });
  const draft = "Fictional draft before suspension";
  const visible = page.getByText(sent.message.body, { exact: true });
  await f.openChat(page, room.id);
  await visible.waitFor();
  await editor.fill(draft);
  const suspended = await f.repository.changeRoomStatus(f.members.admin.actor, {
    roomId: room.id, expectedVersion: (await f.room(room.id)).version, status: "suspended",
  });
  await unavailable.waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(await visible.count(), 0);
  await f.repository.changeRoomStatus(f.members.admin.actor, {
    roomId: room.id, expectedVersion: suspended.version, status: "active",
  });
  await f.openChat(page, room.id);
  await visible.waitFor();
  assert.equal(await editor.inputValue(), "");
  assert(!(await page.content()).includes("Fictional protected browser report"));

  // End this identity's sessions at the next authoritative HTTP boundary.
  const check = f.web.origin + "/api/chat-rooms/" + room.id + "/messages/reconcile";
  await editor.fill("Fictional draft before expiry");
  await page.route(check, async route => {
    const expired = await f.pool.query('UPDATE session SET "expiresAt"=clock_timestamp() WHERE "userId"=$1', [f.members.student.userId]);
    assert(expired.rowCount);
    await route.continue();
  }, { times: 1 });
  const deniedRead = page.waitForResponse(response => response.url() === check);
  await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
  assert.equal((await deniedRead).status(), 401);
  await unavailable.waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(await visible.count(), 0);
  console.log("Safeguarding browser evidence: desktop/mobile, review/resolution/reopen, API/page denial, no automatic evidence inspection.");
});
