import type { Page, Response } from "playwright-core";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { honourTutorRetryAfter } from "../../tests/browser/chat-tutor-browser-fixture";
import type { moderationBrowserFixture } from "../../tests/browser/chat-moderation-browser-fixture";
type Fixture = Awaited<ReturnType<typeof moderationBrowserFixture>>;
type Snapshot = {
  matched: boolean;
  times: Record<string, number>;
  counts: Record<string, number>;
  calls: unknown[];
  heap?: number;
  dom: number;
};
export type Trace = Snapshot & {
  responses: { kind: string; at: number; status: number; retry: number }[];
  label: string;
  driver: number;
  failed: boolean;
  active: number;
  sockets: number;
};
export function navigationStages(trace: Trace): Record<string, number> {
  if (trace.failed || !trace.matched) return {};
  const t = trace.times;
  const required = [t.viewport, t.composer, t.ready, t.ack];
  const complete = required.every((value) => Number.isFinite(value) && value >= 0) ? Math.max(...required) : NaN;
  return { ...t, driver: trace.driver, ...(Number.isFinite(complete) ? { complete } : {}) };
}
export function navigationSummary(traces: Trace[]) {
  const sum = (field: string) => traces.reduce((n, r) => n + (r.counts[field] ?? 0), 0);
  // The fixture can reload after a rejected session check. Page listeners
  // span documents, whereas a performance observer only sees the final one.
  const status = (code: number, field: string) =>
    traces.reduce((n, r) => n + Math.max(r.responses.filter((x) => x.status === code).length, r.counts[field] ?? 0), 0);
  return {
    attempts: traces.length,
    failures: traces.filter((t) => t.failed).length,
    limits: status(429, "limited"),
    unavailable: status(503, "unavailable"),
    rateLimitedOperations: traces.filter((t) => t.responses.some((r) => r.status === 429) || t.counts.limited).length,
    documentRetries: traces.reduce(
      (n, t) => n + Math.max(0, t.responses.filter((r) => r.kind === "document").length - 1),
      0,
    ),
    failedRequests: sum("failed"),
    cancelled: sum("cancelled"),
    retries: traces.reduce((n, t) => n + Math.max(0, (t.counts.subscribe ?? 0) - 1), 0),
  };
}
export function journeys(f: Fixture, page: Page, record: (k: string, n: number) => void) {
  const traces: Trace[] = [];
  const snapshot = (): Promise<Snapshot> => page.evaluate(() => Reflect.get(window, "navigationProbe").snapshot());
  const link = (room: string) =>
    page
      .locator('a[href^="/chat-rooms/' + room + '/chat"]:visible')
      .filter({ hasText: "Open chat" })
      .first();
  let previousKey: string | undefined;
  const directories: { driver: number; responses: Trace["responses"]; retries: number; failed: boolean }[] = [];
  const directory = async (room: string, direction: string) => {
    const before = performance.now();
    const responses: Trace["responses"] = [];
    let failed = true,
      retries = 0;
    let limited: Response | undefined;
    const observe = (r: Response) => {
      const path = new URL(r.url()).pathname;
      const kind = path.endsWith("/get-session")
        ? "session"
        : path.endsWith("/ticket")
          ? "ticket"
          : path === "/chat-rooms"
            ? r.request().isNavigationRequest()
              ? "document"
              : "directory"
            : "other";
      if (kind === "session" && r.status() === 429) limited = r;
      if ((kind !== "other" || r.status() >= 400) && responses.length < 96)
        responses.push({
          kind,
          at: performance.now() - before,
          status: r.status(),
          retry: Number(r.headers()["retry-after"] ?? r.headers()["x-retry-after"]) || 0,
        });
    };
    page.on("response", observe);
    try {
      for (;;) {
        // Client transitions can keep the existing provider. Only an actual
        // failed session check permits the bounded document retry below.
        const unavailable = page.getByText("We couldn't check your session just now.", { exact: false });
        if (!retries) await page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).first().click();
        else await page.getByRole("button", { name: "Check access again", exact: true }).click();
        // Observe the directory each animation frame. Locator retries alone
        // can miss an interactive link for a full backoff interval. Keep
        // the same visible-link assertion and real second click below.
        await page.waitForFunction(
          (id) =>
            location.pathname === "/chat-rooms" &&
            ([...document.querySelectorAll('a[href^="/chat-rooms/' + id + '/chat"]')].some(
              (el) => el.textContent?.includes("Open chat") && el.getClientRects().length,
            ) ||
              [...document.querySelectorAll('[role="status"]')].some(
                (el) =>
                  el.textContent?.includes("We couldn't check your session just now.") && el.getClientRects().length,
              )),
          room,
        );
        await link(room).or(unavailable).first().waitFor();
        if (await link(room).isVisible()) break;
        assert(limited && ++retries < 4);
        await honourTutorRetryAfter(limited);
        limited = undefined;
      }
      await link(room).waitFor();
      const elapsed = performance.now() - before;
      record("backDirectory", elapsed);
      record(direction + ".directory", elapsed);
      const route = responses.find((r) => r.kind === "directory" || r.kind === "document");
      if (route) record(direction + ".directoryHeaders", route.at);
      failed = false;
      return before;
    } finally {
      page.off("response", observe);
      directories.push({ driver: performance.now() - before, responses, retries, failed });
    }
  };
  async function open(room: string, key: string, label: string, user = false) {
    const fromRoom = user ? await directory(room, label) : undefined;
    await page.evaluate(([id, key, click]) => Reflect.get(window, "navigationProbe").arm(id, key, click), [
      room,
      key,
      user,
    ] as const);
    const start = performance.now();
    const responses: Trace["responses"] = [];
    function observe(r: Response) {
      const path = new URL(r.url()).pathname;
      const kind = path.endsWith("/get-session")
        ? "session"
        : path.endsWith("/ticket")
          ? "ticket"
          : path.startsWith("/socket.io/")
            ? "transport"
            : r.request().isNavigationRequest()
              ? "document"
              : "api";
      if ((kind !== "api" || r.status() >= 400) && responses.length < 96)
        responses.push({
          kind,
          at: performance.now() - start,
          status: r.status(),
          retry: Number(r.headers()["retry-after"] ?? r.headers()["x-retry-after"]) || 0,
        });
    }
    page.on("response", observe);
    let failed = true;
    try {
      const item = page.locator('[aria-label="Room message history"] article[data-message-id="' + key + '"]:visible');
      const original = async () => {
        await Promise.all([
          f.openChat(page, room),
          item.waitFor().then(() => record(label + "Dom", performance.now() - start)),
        ]);
        record(label, performance.now() - start);
        await page.waitForFunction(() => {
          const h = document.querySelector('[aria-label="Room message history"]');
          return (
            !!h &&
            [...h.querySelectorAll("article[data-message-id]")].some((el) => {
              const box = el.getBoundingClientRect();
              return (
                box.height > 0 &&
                el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
              );
            })
          );
        });
        record(label + "Viewport", performance.now() - start);
        // Keep 031A's document-relative breakdown alongside the new
        // activation-relative traces (which can span a fixture reload).
        const timing = await page.evaluate(() => {
          const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
          return [nav.requestStart, nav.responseEnd - nav.requestStart, performance.now() - nav.responseEnd];
        });
        record(label + "Request", timing[0]);
        record(label + "Response", timing[1]);
        record(label + "AfterResponse", timing[2]);
      };
      if (user) {
        await link(room).click();
        await page.waitForFunction(
          ([id, message]) =>
            location.pathname === "/chat-rooms/" + id + "/chat" &&
            !!document
              .querySelector('[aria-label="Room message history"] article[data-message-id="' + message + '"]')
              ?.getClientRects().length,
          [room, key],
        );
        await item.waitFor();
      } else await original();
      await page.waitForFunction((cold) => {
        const probe = Reflect.get(window, "navigationProbe");
        if (!probe) return false;
        const { matched, times: t } = probe.snapshot();
        return (
          matched &&
          (cold || t.viewport !== undefined) &&
          t.composer !== undefined &&
          t.ready !== undefined &&
          t.ack !== undefined
        );
      }, label === "cold");
      if (fromRoom !== undefined) record(label + "ViaDirectory", performance.now() - fromRoom);
      assert.equal(new URL(page.url()).pathname, "/chat-rooms/" + room + "/chat");
      assert.equal(await item.count(), 1);
      if (previousKey && previousKey !== key)
        assert.equal(await page.locator('article[data-message-id="' + previousKey + '"]:visible').count(), 0);
      previousKey = key;
      assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).inputValue(), "");
      const state = f.service().rooms.getDiagnostics();
      assert.equal(state.subscriptions, 1);
      assert.equal(f.service().io.engine.clientsCount, 1);
      failed = false;
    } finally {
      page.off("response", observe);
      const data = await snapshot().catch(() => ({ matched: false, times: {}, counts: {}, calls: [], dom: 0 }));
      const trace = {
        ...data,
        responses,
        label,
        driver: performance.now() - start,
        failed,
        active: f.service().rooms.getDiagnostics().subscriptions,
        sockets: f.service().io.engine.clientsCount,
      };
      traces.push(trace);
      if (failed) console.log("incomplete", JSON.stringify(trace));
      if (!failed && label !== "cold") assert(Number.isFinite(navigationStages(trace).complete));
      if (!failed)
        for (const [k, value] of Object.entries(navigationStages(trace)))
          if (Number.isFinite(value) && value >= 0) record(label + "." + k, value);
      await page.evaluate(() => Reflect.get(window, "navigationProbe").stop()).catch(() => undefined);
    }
  }
  async function users(a: string, last: string, b: string, control: string, n: number) {
    let due = performance.now();
    for (let i = 0; i < n; i++) {
      await pause(Math.max(0, due - performance.now()));
      due = performance.now() + 5000;
      await open(b, control, "userSwitch", true);
      await open(a, last, "userReturn", true);
    }
  }
  return { directories, traces, users, open };
}

/** Separate from timed cohorts. Keep one real session across history
 * traversal, authority withdrawal and delayed network responses. */
export async function navigationSafety(f: Fixture, page: Page, record: (key: string, value: number) => void) {
  const a = f.moderationRooms.authority.id,
    b = f.moderationRooms.owner.id,
    c = f.moderationRooms.notifications.id;
  const keys: string[] = [];
  for (const id of [a, b, c])
    keys.push((await f.sendModerationMessage(id, "Fictional navigation " + keys.length)).message.id);
  const visible = (index: number) => page.locator('article[data-message-id="' + keys[index] + '"]:visible');
  const live = page.getByText("Live updates connected", { exact: true });
  const edit = page.getByRole("textbox", { name: "Message", exact: true });
  const back = page.getByRole("link", { name: "Back to Chat Rooms", exact: true }).first();
  const link = (id: string) =>
    page
      .locator('a[href^="/chat-rooms/' + id + '/chat"]:visible')
      .filter({ hasText: "Open chat" })
      .first();
  const current = async (i: number) => {
    await visible(i).waitFor();
    await live.waitFor();
    assert.equal(await edit.inputValue(), "");
    for (const j of [0, 1, 2]) assert.equal(await visible(j).count(), Number(i === j));
    assert.equal(f.service().rooms.getDiagnostics().subscriptions, 1);
  };
  await f.navigate(page, "/chat-rooms");
  await link(a).click();
  await current(0);
  // Check the first (unmounted menu) activation and the subsequent Radix
  // trigger. A close must return focus to the same row in both cases.
  const actions = visible(0).getByRole("button", { name: "Message actions", exact: true });
  for (const input of ["ArrowDown", "click"]) {
    if (input === "click") await actions.click();
    else await actions.press(input);
    await page.getByRole("menuitem", { name: "Report message", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message actions");
    assert(await actions.evaluate((el) => el === document.activeElement));
  }
  await edit.fill("Private draft in A");
  await page.goBack();
  await link(a).waitFor();
  await page.goForward();
  await current(0);
  await edit.fill("Only in A");
  await back.click();
  await link(b).waitFor();
  const path = "**/api/chat-rooms/" + b + "/messages/reconcile";
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route(path, async (route) => {
    const data = await route.fetch().catch(() => null);
    await gate;
    if (data) await route.fulfill({ response: data }).catch(() => undefined);
    else await route.abort().catch(() => undefined);
  });
  try {
    const request = page.waitForRequest((r) => r.url().endsWith("/" + b + "/messages/reconcile"));
    await Promise.all([request, link(b).click()]);
    await back.click();
    await link(c).click();
    await current(2);
  } finally {
    release();
    await page.unroute(path);
  }
  await current(2);
  // A failed ticket must not block independently authorised HTTP history.
  const ticket = "**/api/realtime/ticket";
  let refusals = 0;
  await page.route(ticket, (route) => {
    refusals++;
    return route.fulfill({ status: 503, headers: { "Retry-After": "1" }, json: {} });
  });
  const refusal = page.waitForResponse((r) => r.url().endsWith("/api/realtime/ticket") && r.status() === 503);
  const began = performance.now();
  try {
    await f.navigate(page, "/chat-rooms/" + b + "/chat");
    await visible(1).waitFor();
    const bounds = await visible(1).boundingBox();
    assert(bounds && bounds.height > 0);
    record("offlineContent", performance.now() - began);
    await refusal;
    assert(refusals > 0);
    assert.equal(await live.count(), 0);
  } finally {
    await page.unroute(ticket);
  }
  await current(1);
  record("offlineRecovery", performance.now() - began);
  await back.click();
  await link(a).waitFor();
  // Detect even a transient visible copy during restoration, including a
  // restored document that later reloads itself.
  const monitor = (key: string) => {
    function inspect() {
      if (document.querySelector('article[data-message-id="' + key + '"]')?.getClientRects().length)
        sessionStorage.setItem("stale-room", "1");
    }
    new MutationObserver(inspect).observe(document, { subtree: true, childList: true, attributes: true });
    window.addEventListener("pageshow", inspect);
  };
  const script = "(()=>{const __name=x=>x;(" + monitor.toString() + ")(" + JSON.stringify(keys[1]) + ")})()";
  await page.addInitScript({ content: script });
  await page.evaluate(script);
  const member = await f.moderationMember(b, "student");
  assert(member);
  await f.repository.changeMembership(f.members.admin.actor, {
    roomId: b,
    userId: f.members.student.userId,
    expectedGeneration: member.membershipGeneration,
    expectedVersion: member.version,
    membershipStatus: "removed",
  });
  await page.goBack();
  const denied = page.getByRole("heading", { name: "Room chat unavailable", exact: true });
  await denied.waitFor();
  assert.equal(await visible(1).count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("stale-room")), null);
  const room = await f.repository.getRoom(f.members.admin.actor, { roomId: c });
  assert(room);
  await f.repository.changeRoomStatus(f.members.admin.actor, {
    roomId: c,
    expectedVersion: room.version,
    status: "suspended",
  });
  await f.navigate(page, "/chat-rooms/" + c + "/chat");
  await denied.waitFor();
  assert.equal(await visible(2).count(), 0);
  assert.equal(f.service().rooms.getDiagnostics().subscriptions, 0);
}
