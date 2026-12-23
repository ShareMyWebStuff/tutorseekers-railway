import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { replyEnvironment } from "../../tests/chat-reply-test-helpers";
import { untilTutor } from "../../tests/browser/chat-tutor-browser-fixture";
import { moderationBrowserFixture } from "../../tests/browser/chat-moderation-browser-fixture";
import { outputPath, writePrivateJson } from "./safety";
import { journeys, navigationSummary, navigationSafety } from "./group-navigation";
import { navigationProbe, browserProbe, deliveryStages, quantiles } from "./group-probe";
import { capturePerformanceRuntime } from "./runtime-manifest";

const profile = process.env.CHAT_PERF_VIEWPORT ?? "desktop";
const pilot = process.env.CHAT_PERF_PILOT === "1";
const mobile = profile !== "desktop";
const rate = profile === "constrained" ? 2 : 1;
const samples = pilot ? 5 : 100;
const diagnostic = pilot && process.env.CHAT_PERF_TRACE === "1";
const nav = pilot ? (diagnostic ? 30 : 1) : rate === 1 ? 50 : 30;
const userCount = diagnostic ? 2 : pilot && process.env.CHAT_PERF_DIRECTORY_TRACE === "1" ? 12 : nav;

test("production foreground room delivery and navigation", { timeout: 1200000 }, async (t) => {
  assert(["mobile", "desktop", "constrained"].includes(profile));
  replyEnvironment(t);
  const manifest = await capturePerformanceRuntime();
  const f = await moderationBrowserFixture(t);
  const id = f.moderationRooms.continuity.id;
  const other = f.moderationRooms.ordinary.id;
  const peers: string[] = [];
  for (let i = 0; i < 125; i++)
    peers.push(
      (await f.sendModerationMessage(id, i === 0 ? "historicneedle" : "Synthetic triangle " + i, "reported")).message
        .id,
    );
  const control = (await f.sendModerationMessage(other, "Separate room", "reported")).message.id;
  // The authentication fixture ends when the dashboard controls appear.
  // At that instant the dashboard's polling handshake can still be pending.
  // Record that handoff separately from all navigation and delivery timers.
  const io = f.service().io;
  const connections = () => ({
    transports: io.engine.clientsCount,
    authenticated: io.sockets.sockets.size,
    upgraded: [...io.sockets.sockets.values()].filter((s) => s.conn.transport.name === "websocket").length,
    rooms: f.service().rooms.getDiagnostics().subscriptions,
  });
  const auth = performance.now();
  const { page, context } = await f.signInPersona("student");
  const authMs = performance.now() - auth;
  const size = mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 };
  await page.setViewportSize(size);
  // Socket.IO can subscribe before upgrading its initial polling transport.
  const subscriptions = () => f.service().rooms.getDiagnostics().received;
  const session = await context.newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate });
  await page.addInitScript({
    content: "(()=>{const __name=x=>x;(" + browserProbe.toString() + ")();(" + navigationProbe.toString() + ")()})()",
  });
  const history = page.getByRole("region", { name: "Room message history", exact: true });
  const article = (key: string) => history.locator('article[data-message-id="' + key + '"]');
  const report = () => page.evaluate(() => Reflect.get(window, "roomProbe").report());
  const rows: Record<string, number[]> = {};
  function record(k: string, v: number) {
    assert(Number.isFinite(v) && v >= 0);
    (rows[k] ??= []).push(v);
  }
  async function measure(k: string, call: () => Promise<unknown>) {
    const start = performance.now();
    await call();
    record(k, performance.now() - start);
  }
  let phase = "navigation",
    attempts = 0,
    failures = 0,
    timeouts = 0,
    duplicates = 0;
  const usage: unknown[] = [];
  // Phase totals include focus recovery and intervals between timed clicks.
  // Do not retain URLs, cookies, identifiers, query strings or payloads.
  const traffic: Record<string, number> = {};
  page.on("response", (response) => {
    const url = new URL(response.url());
    const kind =
      url.pathname === "/api/auth/get-session"
        ? url.searchParams.has("disableCookieCache")
          ? "fresh"
          : "session"
        : url.pathname === "/api/realtime/ticket"
          ? "ticket"
          : "other";
    if (kind === "other" && response.status() < 400) return;
    const key = [phase, kind, response.status()].join(".");
    traffic[key] = (traffic[key] ?? 0) + 1;
  });
  const { open, users, traces, directories } = journeys(f, page, record);
  let startCounters, finishCounters;
  try {
    const initial = connections();
    record("setup.dashboardTransports", initial.transports);
    record("setup.dashboardSockets", initial.authenticated);
    record("setup.dashboardUpgrades", initial.upgraded);
    const setupReady = () =>
      untilTutor(
        () => {
          const state = connections();
          return state.authenticated === 1 && state.transports === 1 && state.upgraded === 1 && state.rooms === 0;
        },
        "The isolated Chromium fixture did not establish exactly one authenticated transport.",
        10000,
      );
    await measure("setup.dashboardHandshake", setupReady);
    await measure("directory", async () => {
      await f.navigate(page, "/chat-rooms");
      await page.getByText(f.moderationRooms.continuity.name, { exact: true }).first().waitFor();
    });
    record("setup.directoryUpgrades", connections().upgraded);
    await measure("setup.directoryHandshake", setupReady);
    await open(id, peers.at(-1)!, "cold");
    const mark = page.getByRole("button", { name: "Mark all as read", exact: true });
    const markRead = async () => {
      if (await mark.isEnabled()) {
        const [response] = await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === "/api/chat-rooms/" + id + "/unread" &&
              r.request().method() === "POST" &&
              !!r.request().postDataJSON()?.markAll,
          ),
          mark.click(),
        ]);
        assert.equal(response.status(), 200);
        const { unread } = await response.json();
        // The final delivered row can precede its unread refresh. The first
        // token then deliberately leaves the new suffix unread. Only confirm
        // a second snapshot after observing its actual new boundary.
        if (unread.count !== "0") {
          assert.equal(unread.firstUnreadMessageId, peers.at(-1));
          await page.locator('[data-unread-divider="' + unread.firstUnreadMessageId + '"]').waitFor();
          await mark.click();
          record("additionalReadSnapshot", 1);
        }
        await page.getByRole("separator", { name: "New messages", exact: true }).waitFor({ state: "hidden" });
      }
    };
    await markRead();
    // Opening an unread room pins its historical window even after marking
    // it read. Explicitly enter the live window before producing traffic.
    await history.evaluate((el) => {
      el.scrollTop = 0;
    });
    await measure("latest", async () => {
      await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
      await article(peers[0]).waitFor({ state: "detached" });
      await article(peers.at(-1)!).waitFor();
      await page.getByRole("button", { name: "Load older messages", exact: true }).waitFor();
    });
    await history.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.scrollIntoView({ block: "center" });
    });
    startCounters = await report();
    const initialSubscriptions = subscriptions();
    assert.equal(initialSubscriptions, 1);
    phase = "live";
    const start = performance.now();
    for (let i = 0; i < samples; i++) {
      // Fixed 24/minute traffic, inside the supported four-tab read budget.
      const due = start + i * 2500;
      await pause(Math.max(0, due - performance.now()));
      record("lag", Math.max(0, performance.now() - due));
      attempts++;
      await page.evaluate(() => Reflect.get(window, "roomProbe").start());
      const body = "Learning " + randomUUID();
      const before = performance.now();
      const { message } = await f.sendModerationMessage(id, body, "reported");
      record("persistence", performance.now() - before);
      peers.push(message.id);
      await page.evaluate((key) => Reflect.get(window, "roomProbe").watch(key), message.id);
      await page.waitForFunction(() => Reflect.get(window, "roomProbe").report().events.present, undefined, {
        timeout: 10000,
      });
      const view = await report();
      const item = article(message.id);
      if ((await item.count()) !== 1) {
        duplicates++;
        throw Error("Nonunique message");
      }
      assert.equal(await item.getAttribute("data-own"), "false");
      assert((await item.innerText()).includes(body));
      for (const [key, value] of Object.entries(deliveryStages(view.events))) record(key, value);
      record("driver", performance.now() - before);
      if (i % 20 === 0) usage.push(view);
    }
    finishCounters = await report();
    assert.equal(subscriptions(), initialSubscriptions);
    console.log("live observations", attempts);
    phase = "navigate";
    // Establish the latest window for repeated older-page checks. Otherwise
    // navigation intentionally restores the first unread message instead.
    if (nav) {
      await page.waitForFunction(
        () =>
          !document.querySelector('[aria-label="Room unread messages"] span') ||
          !document.querySelector<HTMLButtonElement>('[aria-label="Room unread messages"] button:last-of-type')
            ?.disabled,
      );
      await markRead();
    }
    // Two document connections per cycle plus foreground recovery. Offer
    // twelve cycles per minute within the 30-ticket session budget.
    let nextCycle = performance.now();
    for (let i = 0; i < nav; i++) {
      await pause(Math.max(0, nextCycle - performance.now()));
      nextCycle = performance.now() + 5000;
      await open(other, control, "switch");
      await open(id, peers.at(-1)!, "return");
      const older = page.getByRole("button", { name: "Load older messages", exact: true });
      const prior = await history.locator("article[data-message-id]").first().getAttribute("data-message-id");
      const index = peers.indexOf(prior!);
      assert(
        index > 0,
        "History offset " +
          index +
          " of " +
          peers.length +
          " with " +
          (await history.locator("article[data-message-id]").count()) +
          " rows",
      );
      await page.evaluate(
        ([room, key]) => Reflect.get(window, "navigationProbe").older(room, key),
        [id, peers[index - 1]],
      );
      await measure("older", async () => {
        await older.click();
        await article(peers[index - 1]).waitFor();
      });
      const timing: Record<string, number> = await page.evaluate(() => {
        const probe = Reflect.get(window, "navigationProbe");
        const data = probe.snapshot();
        probe.stop();
        return { ...data.times, historyBytes: data.counts.historyBytes };
      });
      for (const key of [
        "click",
        "historyStart",
        "historyHeaders",
        "historyEnd",
        "historyBytes",
        "reconcileStart",
        "reconcileEnd",
        "commit",
        "dom",
      ])
        if (Number.isFinite(timing[key])) record("older." + key, timing[key]);
      assert.equal(await article(prior!).count(), 1);
      assert.equal(await article(peers[index - 1]).count(), 1);
      const ids = await history
        .locator("article[data-message-id]")
        .evaluateAll((items) => items.map((el) => el.getAttribute("data-message-id")));
      assert.deepEqual(ids, peers.slice(-ids.length));
      if (i % 5 === 0) {
        usage.push({ ...(await report()), cycle: i, subscriptions: subscriptions() });
        const tab = await context.newPage();
        try {
          await tab.bringToFront();
          await page.waitForFunction(() => document.hidden, undefined, { polling: 100, timeout: 5000 });
          await history.waitFor({ state: "hidden" });
          await measure("resume", async () => {
            await page.bringToFront();
            await history.waitFor();
            await page.getByText("Live updates connected", { exact: true }).waitFor();
          });
        } finally {
          await tab.close();
        }
      }
    }
    phase = "user";
    await users(id, peers.at(-1)!, other, control, userCount);
    phase = "interaction";
    if (nav) {
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      const send = page.getByRole("button", { name: "Send message", exact: true });
      const submit = async (text: string, key: string) => {
        await editor.fill(text);
        await measure(key, async () => {
          await send.press("Enter");
          await history.getByText(text, { exact: true }).first().waitFor();
        });
      };
      await submit("Ordinary response", "send");
      await article(peers.at(-1)!).getByRole("button", { name: "Message actions" }).press("Enter");
      await page.getByRole("menuitem", { name: "Reply", exact: true }).press("Enter");
      await submit("Reply about geometry", "reply");
      await page.getByRole("button", { name: "Search messages", exact: true }).click();
      await page.getByLabel("Keywords", { exact: true }).fill("historicneedle");
      const hit = page
        .getByRole("list", { name: "Message search results", exact: true })
        .getByRole("button", { name: "View message in context", exact: true })
        .first();
      await measure("search", async () => {
        await page.getByRole("button", { name: "Search", exact: true }).click();
        await hit.waitFor();
      });
      await measure("context", async () => {
        await hit.click();
        await page.getByRole("button", { name: "Return to latest messages", exact: true }).waitFor();
      });
    }
    assert.equal(subscriptions(), 1 + 2 * (nav + userCount));
    assert.equal(f.service().rooms.getDiagnostics().subscriptions, 1);
    phase = "safety";
    await navigationSafety(f, page, record);
    phase = "complete";
  } catch (error) {
    failures++;
    if (error instanceof Error && error.name === "TimeoutError") timeouts++;
    throw error;
  } finally {
    const summary = Object.fromEntries(Object.entries(rows).map(([key, values]) => [key, quantiles(values)]));
    await writePrivateJson(join(outputPath("qualification/031c-" + profile + "-" + Date.now()), "browser.json"), {
      digest: manifest.sha256,
      commit: manifest.git.commit,
      build: manifest.buildId,
      profile,
      rate,
      size,
      pilot,
      phase,
      attempts,
      failures,
      timeouts,
      duplicates,
      subscriptions: subscriptions(),
      authMs,
      planned: samples,
      navigation: nav,
      rows,
      directories,
      traffic,
      traces,
      accounting: navigationSummary(traces),
      summary,
      usage,
      startCounters,
      finishCounters,
      final: await report().catch(() => null),
    });
  }
});
