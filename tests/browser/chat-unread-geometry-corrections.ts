import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { RoomUnreadState } from "../../shared/chat-room-unread.js";
import type { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { untilTutor } from "./chat-tutor-browser-fixture.js";

type Harness = {
  f: Awaited<ReturnType<typeof liveRoomBrowserFixture>>; page: Page;
  open(page: Page, roomId: string): Promise<void>;
  dashboard(page: Page): Promise<void>;
  unread(page: Page, roomId: string): Promise<RoomUnreadState>;
  readRequests(): number;
};
const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });

/** Native layout, observers, protected HTTP and real persisted cursors. CSS
 * creates adverse layouts without replacing browser geometry or focus APIs. */
export async function unreadGeometryCorrections(h: Harness) {
  const { page, f } = h;
  const target = await f.repository.createTutorRoom(f.members.tutor.actor, { name: "Fictional unread geometry corrections", status: "active", visibility: "private", audience: "adults" });
  await f.repository.addMember(f.members.tutor.actor, { roomId: target.id, userId: f.members.student.userId });
  for (let index = 0; index < 3; index++) await f.send(target.id, index === 2
    ? `A long fictional explanation. ${"Read each step carefully before continuing.\n".repeat(35)}`
    : `A fictional unread geometry lesson ${index + 1}.`);
  await h.open(page, target.id);
  const articles = history(page).locator("article[data-message-id]");
  await untilTutor(async () => await articles.count() === 3, "The geometry fixture did not load its three canonical peer messages.");
  const start = (await f.member(target.id))!.lastReadSequence, reads = h.readRequests();
  assert.equal(start, "0", "Opening the fresh room must not consume its three unseen peer messages.");
  const cases: Record<string, unknown>[] = [], originalViewport = page.viewportSize();
  await history(page).evaluate(node => {
    node.setAttribute("data-unread-geometry", "true");
    const style = document.createElement("style");
    // Unread metadata can insert a new divider after the first render. Keep
    // that decoration out of this controlled article exposure at every commit.
    style.textContent = '[data-unread-geometry] > div > p, [data-unread-geometry] [data-unread-divider], [data-unread-geometry] > div:not(:has(> article[data-message-id])) { display:none !important; }';
    document.head.appendChild(style);
    // This controlled fixed layout escapes the ordinary conversation frame.
    // Remove its existing clipping before creating explicit clipping cases.
    for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) ancestor.style.overflow = "visible";
    for (const article of node.querySelectorAll<HTMLElement>("article[data-message-id]")) {
      const wrapper = article.parentElement!;
      for (const sibling of wrapper.children) if (sibling !== article) (sibling as HTMLElement).style.display = "none";
      wrapper.style.cssText = "margin:0;padding:0;min-height:100px";
      article.style.cssText = "height:100px;min-height:100px;width:280px;margin:0;overflow:hidden";
    }
  });
  const arrange = async (top: number | "one-pixel" | "below", left = 20, scrollTop = 0, conceal: "transparent" | "inert" | null = null) => {
    await history(page).evaluate((node, value) => {
      const element = node as HTMLElement;
      const top = value.top === "one-pixel" ? innerHeight - 1 : value.top === "below" ? innerHeight + 200 : value.top;
      element.style.cssText = `position:fixed;top:${top}px;left:${value.left}px;width:300px;height:200px;min-height:200px;max-height:200px;padding:0;border:0;margin:0;overflow:auto;z-index:100`;
      if (value.conceal === "transparent") element.parentElement!.style.opacity = "0";
      if (value.conceal === "inert") element.parentElement!.inert = true;
      element.scrollTop = value.scrollTop; element.focus({ preventScroll: true });
    }, { top, left, scrollTop, conceal });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };
  const negative = async (name: string, configure: () => Promise<void>) => {
    await configure();
    const geometry = await articles.first().evaluate(node => {
      const rect = node.getBoundingClientRect();
      const parent = node.closest('[aria-label="Room message history"]')!.parentElement!.getBoundingClientRect();
      return { top: rect.top, left: rect.left, width: rect.width, height: rect.height, viewportWidth: innerWidth, viewportHeight: innerHeight,
        browserVisibleHeight: Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(0, rect.top)),
        browserVisibleWidth: Math.max(0, Math.min(rect.right, innerWidth) - Math.max(0, rect.left)),
        parentOverlapHeight: Math.max(0, Math.min(rect.bottom, parent.bottom) - Math.max(rect.top, parent.top)) };
    });
    const expected = { "one vertical pixel": ["browserVisibleHeight", 1], "one horizontal pixel": ["browserVisibleWidth", 1], "ten percent vertical": ["browserVisibleHeight", 10], "fifty nine percent vertical": ["browserVisibleHeight", 59], "fifty nine percent horizontal": ["browserVisibleWidth", 165], "nested overflow clipping": ["parentOverlapHeight", 1] } as const;
    if (name in expected) {
      const [dimension, pixels] = expected[name as keyof typeof expected];
      assert(Math.abs(geometry[dimension] - pixels) < .5, `${name} did not establish its intended real browser exposure: ${JSON.stringify(geometry)}`);
    }
    // The negative evidence window exceeds the production 500ms coalescer.
    await page.waitForTimeout(650);
    assert.equal(h.readRequests(), reads, `${name} issued an automatic read request.`);
    const after = (await f.member(target.id))!.lastReadSequence;
    assert.equal(after, start, `${name} changed the persisted cursor.`);
    assert.equal((await h.unread(page, target.id)).count, "3");
    cases.push({ name, ...geometry, automaticRequests: 0, persistedCursorBefore: start, persistedCursorAfter: after, unreadCountBefore: "3", unreadCountAfter: "3" });
    console.log("Sanitised native unread geometry:", JSON.stringify(cases.at(-1)));
  };
  await negative("one vertical pixel", () => arrange("one-pixel"));
  await negative("one horizontal pixel", () => arrange(100, 1 - 280));
  await negative("ten percent vertical", async () => arrange((await page.evaluate(() => innerHeight)) - 10));
  await negative("fifty nine percent vertical", async () => arrange((await page.evaluate(() => innerHeight)) - 59));
  await negative("fifty nine percent horizontal", () => arrange(100, -115));
  await negative("transparent ancestor", () => arrange(100, 20, 0, "transparent"));
  await history(page).evaluate(node => { (node as HTMLElement).style.top = `${innerHeight + 200}px`; node.parentElement!.style.opacity = ""; });
  await negative("inert ancestor", () => arrange(100, 20, 0, "inert"));
  await history(page).evaluate(node => { (node as HTMLElement).style.top = `${innerHeight + 200}px`; node.parentElement!.inert = false; });
  await negative("nested overflow clipping", async () => {
    await history(page).evaluate(node => {
      const parent = node.parentElement!;
      parent.setAttribute("data-unread-original-style", parent.getAttribute("style") ?? "");
      parent.style.cssText = "position:fixed;top:100px;left:20px;width:300px;height:200px;border:0;padding:0;overflow:hidden;transform:translateZ(0)";
      (node as HTMLElement).style.cssText = "position:absolute;top:199px;left:0;width:300px;height:200px;min-height:200px;padding:0;border:0;margin:0;overflow:auto";
      node.scrollTop = 0; (node as HTMLElement).focus({ preventScroll: true });
    });
  });
  await history(page).evaluate(node => { (node as HTMLElement).style.top = `${innerHeight + 200}px`; const parent = node.parentElement!; parent.setAttribute("style", parent.getAttribute("data-unread-original-style")!); parent.removeAttribute("data-unread-original-style"); });
  await arrange((await page.evaluate(() => innerHeight)) - 60);
  await untilTutor(async () => (await h.unread(page, target.id)).count === "2", "Exactly sixty percent of a normal message did not advance its persisted peer prefix.");
  cases.push({ name: "exact sixty percent", expectedCount: "2", persistedCursor: (await f.member(target.id))!.lastReadSequence });
  await arrange("below", 20, 100);
  await history(page).evaluate(node => {
    const element = node as HTMLElement;
    element.style.position = "absolute"; element.style.top = "0px";
    // Absolute coordinates belong to the existing positioned chat frame.
    // Establish the intended browser position from its actual layout offset.
    element.style.top = `${innerHeight + 200 - element.getBoundingClientRect().top}px`;
    document.body.style.minHeight = "300vh";
  });
  const beforeOuter = h.readRequests(); await page.waitForTimeout(650); assert.equal(h.readRequests(), beforeOuter);
  await page.evaluate(() => window.scrollBy(0, 300));
  await untilTutor(async () => (await h.unread(page, target.id)).count === "1", "Outer document scrolling did not reassess the newly visible second message.");
  cases.push({ name: "outer document scroll", expectedCount: "1", persistedCursor: (await f.member(target.id))!.lastReadSequence });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.setViewportSize({ width: 390, height: 844 });
  await history(page).evaluate(node => { const article = node.querySelectorAll<HTMLElement>("article[data-message-id]")[2]; article.style.height = "1000px"; article.style.minHeight = "1000px"; });
  await arrange(100, 20, 200);
  const longStart = h.readRequests(); await page.waitForTimeout(650);
  assert.equal(h.readRequests(), longStart, "Only the first strip of an oversized mobile message was marked read.");
  assert.equal((await h.unread(page, target.id)).count, "1");
  for (let offset = 350; offset <= 1000; offset += 150) {
    await history(page).evaluate((node, scrollTop) => { node.scrollTop = scrollTop; }, offset);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  await history(page).evaluate(node => { node.scrollTop = node.scrollHeight - node.clientHeight; });
  await untilTutor(async () => (await h.unread(page, target.id)).count === "0", "Reading through the complete oversized mobile message did not advance its cursor.");
  cases.push({ name: "mobile oversized message", width: 390, height: 844, initialStripRequests: 0, finalCount: "0", persistedCursor: (await f.member(target.id))!.lastReadSequence });
  if (originalViewport) await page.setViewportSize(originalViewport);
  await h.dashboard(page);
  return { cases, nativeGeometry: true, realPersistedCursor: true };
}
