import type { Page, Request } from "playwright-core";
import type { moderationBrowserFixture } from "../../tests/browser/chat-moderation-browser-fixture";

export async function qualifyBrowser(
  f: Awaited<ReturnType<typeof moderationBrowserFixture>>,
  page: Page,
  record: (name: string, value: number) => void,
) {
  const room = f.moderationRooms.continuity;
  for (let i = 0; i < 125; i++)
    await f.sendModerationMessage(room.id, i === 0 ? "historicneedle" : "Synthetic geometry " + i, "reported");
  await page.addInitScript(() => {
    const tasks: number[] = [];
    Reflect.set(window, "groupTasks", tasks);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (tasks.length < 100) tasks.push(e.duration);
    }).observe({ type: "longtask", buffered: true });
  });
  let requests = 0,
    historyGets = 0;
  const count = (r: Request) => {
    requests++;
    if (r.method() === "GET" && new URL(r.url()).pathname.endsWith("/messages")) historyGets++;
  };
  page.on("request", count);
  try {
    let start = performance.now();
    await f.navigate(page, "/chat-rooms");
    await page.getByText(room.name, { exact: true }).first().waitFor();
    record("directory", performance.now() - start);
    start = performance.now();
    await Promise.all([
      f.openChat(page, room.id),
      page
        .getByText("Synthetic geometry 124", { exact: true })
        .first()
        .waitFor()
        .then(() => record("firstVisible", performance.now() - start)),
    ]);
    record("roomLive", performance.now() - start);
    const history=page.getByRole("region",{name:"Room message history",exact:true});
    const articles = history.locator("article[data-message-id]");
    record("initialRows", await articles.count());
    record("initialDom", await page.locator("*").count());
    start = performance.now();
    await page.getByRole("button", { name: "Load older messages" }).click();
    await history.getByText("Synthetic geometry 64", { exact: true }).first().waitFor();
    record("older", performance.now() - start);
    record("olderRows", await articles.count());
    start = performance.now();
    const incoming = (await f.sendModerationMessage(room.id, "Synthetic triangle", "reported")).message;
    const entry = page.locator('article[data-message-id="' + incoming.id + '"]');
    await entry.waitFor();
    record("recipient", performance.now() - start);
    await entry.getByRole("button", { name: "Message actions" }).press("Enter");
    await page.getByRole("menuitem", { name: "Reply", exact: true }).press("Enter");
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Fictional solution");
    start = performance.now();
    await page.getByRole("button", { name: "Send message", exact: true }).press("Enter");
    await page.getByText("Fictional solution", { exact: true }).first().waitFor();
    record("reply", performance.now() - start);
    await page.getByRole("button", { name: "Search messages", exact: true }).click();
    await page.getByLabel("Keywords", { exact: true }).fill("historicneedle");
    start = performance.now();
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page
      .getByRole("list", { name: "Message search results", exact: true })
      .getByRole("button", { name: "View message in context", exact: true })
      .waitFor();
    record("search", performance.now() - start);
    record("finalDom", await page.locator("*").count());
    record("longTasks", await page.evaluate(() => (Reflect.get(window, "groupTasks") as number[]).length));
    const sibling = await page.context().newPage();
    try {
      await sibling.bringToFront();
      await page.waitForFunction(() => document.hidden, undefined, { polling: 100, timeout: 5000 });
      await history.waitFor({ state: "hidden" });
      record("wasHidden", 1);
      start = performance.now();
      await page.bringToFront();
      await history.waitFor();
      await page.getByText("Live updates connected", { exact: true }).waitFor();
      record("return", performance.now() - start);
    } finally {
      await sibling.close();
    }
    start = performance.now();
    await f.openChat(page, f.moderationRooms.ordinary.id);
    record("switchRoom", performance.now() - start);
    record("rowsAfterSwitch", await articles.count());
    record("requests", requests);
    record("historyGets", historyGets);
  } finally {
    page.off("request", count);
  }
}
