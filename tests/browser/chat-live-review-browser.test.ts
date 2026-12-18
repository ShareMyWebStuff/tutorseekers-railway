import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request as BrowserRequest } from "playwright-core";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";

test("review correction preserves a sparse older anchor and drains 350 messages after returning to the bottom", { timeout: 120_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), student = await f.signIn("student"), page = student.page, room = f.messageRooms.history;
  const active = new Set<BrowserRequest>(); let reads = 0, maximum = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname !== `/api/chat-rooms/${room.id}/messages/reconcile`) return;
    reads++; active.add(request); maximum = Math.max(maximum, active.size);
  });
  page.on("requestfinished", request => active.delete(request)); page.on("requestfailed", request => active.delete(request));
  await page.goto(`${f.web.origin}/chat-rooms/${room.id}/chat`);
  const history = page.getByRole("region", { name: "Room message history", exact: true });
  const ids = () => history.locator("article[data-message-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-message-id")));
  await history.waitFor(); await page.getByText("Live updates connected", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Load older messages", exact: true }).click();
  await untilTutor(async () => (await ids()).length === 62, "The older canonical page did not load.");
  await history.evaluate(node => { node.scrollTop = node.scrollHeight * .3; });
  const anchor = await history.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const item = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(article => article.getBoundingClientRect().top >= top + 8);
    if (!item) throw new Error("The older page has no visible anchor.");
    return { id: item.dataset.messageId!, y: item.getBoundingClientRect().top };
  });
  const privateBefore = await f.privateState();
  await f.send(room.id, "An incoming explanation fits below the retained older anchor.");
  await untilTutor(async () => (await ids()).length === 63, "A fitting incoming message was incorrectly held back.");
  const after = await history.locator(`article[data-message-id="${anchor.id}"]`).boundingBox(); assert(after);
  assert(Math.abs(after.y - anchor.y) <= 4, "The fitting message moved the older reading anchor.");
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
  await untilTutor(async () => history.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 5), "Jump did not return the reader to the bottom.");
  for (let index = 1; index <= 350; index++) await f.send(room.id, `A review backlog explanation ${String(index).padStart(3, "0")}.`, index % 2 ? "tutor" : "guardian");
  const expected = (await f.messages(room.id)).map(message => message.id);
  await untilTutor(async () => (await ids()).at(-1) === expected.at(-1), "Returning to the bottom did not restore complete automatic catch-up.", 30_000);
  const visible = await ids(); assert(visible.length > 0 && visible.length <= 200);
  assert.deepEqual(visible, expected.slice(-visible.length), "The retained latest window contains a gap, duplicate or ordering error.");
  await untilTutor(() => active.size === 0, "An idle protected history operation remains active.");
  assert.equal(await page.getByRole("button", { name: "Load newer messages", exact: true }).count(), 0);
  // A reader can scroll upward without choosing Load older. Exercise the real
  // blur/focus handlers with controlled events and real session/history HTTP.
  // Deliver one full canonical page together. Whole-block eviction need not
  // leave exactly200 rows; the protected anchor must survive even if a newer
  // page fits alongside it before the next page would require eviction.
  const listener = f.service().notifications.listener;
  await listener.stop();
  try { for (let index = 1; index <= 100; index++) await f.send(room.id, `Fill the retained current window ${index}.`); }
  finally { listener.start(); }
  await untilTutor(() => listener.isListening(), "The owned listener did not resume after the full-page fixture.");
  const fullPageLatest = (await f.messages(room.id)).at(-1)!.id;
  await untilTutor(async () => (await ids()).at(-1) === fullPageLatest, "The full canonical page did not catch up.");
  await untilTutor(() => active.size === 0, "The full current window did not finish fetching.");
  await history.evaluate(node => { node.scrollTop = node.scrollHeight * .25; });
  const beforeFocus = await ids();
  assert(beforeFocus.length >= 100 && beforeFocus.length <= 200);
  const focusAnchor = await history.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const item = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(article => article.getBoundingClientRect().top >= top + 8);
    if (!item) throw new Error("The current window has no visible reading anchor.");
    return { id: item.dataset.messageId!, y: item.getBoundingClientRect().top };
  });
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await untilTutor(async () => !await history.isVisible(), "Blur did not conceal protected history.");
  for (let index = 1; index <= 120; index++) await f.send(room.id, `A committed explanation during focus verification ${index}.`);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await history.waitFor();
  await untilTutor(() => active.size === 0, "Focus verification did not finish its protected request.");
  assert.deepEqual((await ids()).slice(0, beforeFocus.length), beforeFocus, "Focus verification evicted the scroll-only reader's retained window.");
  const focusAfter = await history.locator(`article[data-message-id="${focusAnchor.id}"]`).boundingBox(); assert(focusAfter);
  assert(Math.abs(focusAfter.y - focusAnchor.y) <= 4, "Focus verification moved the scroll-only reading anchor.");
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
  const latest = (await f.messages(room.id)).slice(-50).map(message => message.id);
  await untilTutor(async () => (await ids()).at(-1) === latest.at(-1), "Explicit Jump did not reach the latest permitted page after focus verification.");
  assert.deepEqual(await ids(), latest);
  await untilTutor(() => active.size === 0, "The explicit latest page left an active history operation.");
  assert.equal(maximum, 1); assert.deepEqual(await f.privateState(), privateBefore);
  assert.equal(f.diagnostics.pageErrors, 0); assert.deepEqual(f.directoryPageErrors, []);
  assert(f.wire.cookieFree && f.wire.minimalEvents);
  console.log("Review older-reader recovery:", JSON.stringify({ initialMessages: 62, fittingIncomingMessages: 1, backlog: 350, retained: visible.length, latestReached: true, scrollOnlyRetained: beforeFocus.length, focusBacklog: 120, focusAnchorPreserved: true, explicitLatest: latest.length, reads, maximumActive: maximum, finalActive: active.size, gaps: 0, duplicates: 0, javascriptErrors: 0 }));
});
