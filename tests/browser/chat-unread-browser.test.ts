import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { errors } from "playwright-core";
import type { APIResponse, BrowserContext, Page, Request as BrowserRequest, Response as BrowserResponse, WebSocket as BrowserSocket } from "playwright-core";
import type { RoomUnreadState, RoomUnreadSummary } from "../../shared/chat-room-unread.js";
import { messagingExpectedSessionHeader, messagingExpectedUserHeader } from "../../shared/messaging.js";
import type { ServerToClientEvents } from "../../shared/realtime/index.js";
import type { ConnectionManager } from "../../realtime/src/connections/connection-manager.js";
import { isRoomUnreadChangedEvent } from "../../shared/realtime/room-unread-events.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { roomMessageLimits } from "../../src/lib/chat-rooms/message-config.js";
import type { ChatRoom } from "../../src/lib/chat-rooms/types.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";
import { launchNativeVisibilityBrowser } from "./native-visibility-browser.js";
import { unreadReconciliationCorrections } from "./chat-unread-reconciliation-corrections.js";
import { unreadGeometryCorrections } from "./chat-unread-geometry-corrections.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const nav = (page: Page) => page.locator("a[data-chat-unread-count]:visible").first();
type Observation = { requests: number; reads: number; active: Set<BrowserRequest>; maximum: number; sockets: number; activeSockets: Set<BrowserSocket>; socketEngines: Map<BrowserSocket, string | null>; authenticatedSockets: Set<BrowserSocket>; identifiedSockets: Set<BrowserSocket>; maximumSockets: number; maximumEngineConnections: number; samplePhysical(): number; contexts: Map<string, string>; hints: number; safeHints: boolean; readBodies: unknown[]; socketLifecycle: { kind: string; at: number; active: number; closedObjects: number }[] };

/** The application, real sessions, PostgreSQL triggers, restricted realtime
 * process, HTTP routes, IntersectionObserver and independent device contexts
 * are exercised together. No product read detector or auth API is replaced. */
test("TS-CHAT-012 persisted group unread counts, viewport reads and offline/device recovery", { timeout: 900_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  const messaging = createMessagingRepository(f.pool), observations = new Map<Page, Observation>();
  const serverEngineIds = new WeakMap<object, string>(), observedServices = new WeakSet<object>();
  const observeService = (service: ReturnType<typeof f.service>) => {
    if (observedServices.has(service)) return; observedServices.add(service);
    // Engine.IO assigns transport.sid during the initial OPEN, but an upgraded
    // WebSocket transport need not retain that property. Capture the public
    // initial transport value against the stable connection object once.
    service.io.engine.on("connection", connection => {
      const sid: unknown = connection.transport.sid;
      if (typeof sid === "string" && sid.length > 0 && sid.length <= 128) serverEngineIds.set(connection, sid);
    });
  };
  observeService(f.service());
  const startRealtime = f.startRealtime;
  f.startRealtime = async () => { const starting = startRealtime(); observeService(f.service()); await starting; };
  const extraContexts = new Set<BrowserContext>();
  t.after(async () => { for (const context of extraContexts) await context.close(); });
  const measurements: Record<string, unknown> = { version: 1, normalDeliveryMs: [], reconnectMs: [], browserContexts: 0, authRateLimitRecoveries: 0, scenarios: [] };
  const observe = (page: Page) => {
    if (observations.has(page)) return;
    const value: Observation = { requests: 0, reads: 0, active: new Set(), maximum: 0, sockets: 0, activeSockets: new Set(), socketEngines: new Map(), authenticatedSockets: new Set(), identifiedSockets: new Set(), maximumSockets: 0, maximumEngineConnections: 0, samplePhysical: () => 0, contexts: new Map(), hints: 0, safeHints: true, readBodies: [], socketLifecycle: [] };
    observations.set(page, value);
    value.samplePhysical = () => {
      const service = f.service(), engines = new Map([...service.io.sockets.sockets.values()].map(source => [serverEngineIds.get(source.conn) ?? source.conn.transport.sid, source.conn.readyState])), current = new Set<string>();
      for (const [socket, sid] of value.socketEngines) {
        if (sid && engines.get(sid) === "open") { current.add(sid); value.authenticatedSockets.add(socket); }
        else if (value.authenticatedSockets.has(socket) && sid && !engines.has(sid) || socket.isClosed()
          || service.isShuttingDown && service.io.engine.clientsCount === 0 && service.io.sockets.sockets.size === 0) {
          value.socketEngines.delete(socket); value.authenticatedSockets.delete(socket); value.activeSockets.delete(socket);
        }
      }
      value.maximumEngineConnections = Math.max(value.maximumEngineConnections, current.size); return current.size;
    };
    const socketLifecycle = (kind: string) => { if (value.socketLifecycle.length < 256) value.socketLifecycle.push({ kind, at: performance.now(), active: value.activeSockets.size, closedObjects: [...value.activeSockets].filter(socket => socket.isClosed()).length }); };
    page.on("framenavigated", frame => { if (frame === page.mainFrame()) socketLifecycle("navigation"); });
    page.on("close", () => socketLifecycle("page-closed"));
    page.on("request", request => {
      const path = new URL(request.url()).pathname, matched = /^\/api\/chat-rooms\/([^/]+)\/(?:unread|messages(?:\/reconcile|\/authority)?)$/.exec(path);
      if (matched) { const context = request.headers()["x-chat-context"]; if (context) value.contexts.set(matched[1], context); }
      if (path === "/api/chat-rooms/unread" && request.method() === "GET") {
        value.requests++; value.active.add(request); value.maximum = Math.max(value.maximum, value.active.size);
      }
      if (/^\/api\/chat-rooms\/[^/]+\/unread$/.test(path) && request.method() === "POST") { value.reads++; value.readBodies.push(request.postDataJSON()); }
    });
    page.on("requestfinished", request => value.active.delete(request)); page.on("requestfailed", request => value.active.delete(request));
    page.on("websocket", socket => {
      value.samplePhysical();
      value.sockets++; value.activeSockets.add(socket); value.maximumSockets = Math.max(value.maximumSockets, value.activeSockets.size);
      const upgradeSource = new URL(socket.url()).searchParams.get("sid");
      value.socketEngines.set(socket, upgradeSource);
      if (upgradeSource) value.identifiedSockets.add(socket);
      value.samplePhysical();
      socketLifecycle("socket-opened"); socket.on("close", () => { value.activeSockets.delete(socket); value.socketEngines.delete(socket); value.authenticatedSockets.delete(socket); socketLifecycle("socket-closed"); });
      socket.on("framereceived", frame => {
        // Polling upgrades carry their Engine.IO sid in the URL. A direct
        // WebSocket OPEN packet carries it in 0{...}; CONNECT provides a
        // public Socket.IO-to-transport fallback. IDs are never reported.
        if (typeof frame.payload === "string" && (frame.payload.startsWith("0{") || frame.payload.startsWith("40{"))) {
          try {
            const namespace = frame.payload.startsWith("40{"), opening: unknown = JSON.parse(frame.payload.slice(namespace ? 2 : 1));
            if (opening && typeof opening === "object" && "sid" in opening && typeof opening.sid === "string" && opening.sid.length <= 128) {
              const registered = namespace ? f.service().io.sockets.sockets.get(opening.sid) : undefined;
              const source = namespace ? registered ? serverEngineIds.get(registered.conn) ?? registered.conn.transport.sid : undefined : opening.sid;
              if (source) { value.socketEngines.set(socket, source); value.identifiedSockets.add(socket); }
            }
          } catch { /* Invalid opening packets cannot establish a server source. */ }
        }
        value.samplePhysical();
        if (typeof frame.payload !== "string" || !frame.payload.startsWith("42[")) return;
        try {
          const packet: unknown = JSON.parse(frame.payload.slice(2));
          if (Array.isArray(packet) && packet[0] === "chat:unread-changed") { value.hints++; value.safeHints &&= isRoomUnreadChangedEvent(packet[1]); }
        } catch { /* Socket.IO control packets do not become unread evidence. */ }
      });
    });
  };
  // Bind before any Better Auth login so a second optional unread connection
  // could not escape measurement by opening on the initial dashboard.
  const newContext = f.browser.newContext.bind(f.browser);
  f.browser.newContext = async options => { const context = await newContext(options); context.on("page", observe); return context; };
  const request = async (context: BrowserContext, path: string, data?: unknown, chatContext?: string): Promise<APIResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const options = { headers: { Origin: f.web.origin, ...(chatContext ? { "X-Chat-Context": chatContext } : {}) }, ...(data === undefined ? {} : { data }) };
      const response = data === undefined ? await context.request.get(f.web.origin + path, options) : await context.request.post(f.web.origin + path, options);
      if (response.status() !== 429) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("The unread fixture exhausted its bounded actual Retry-After budget.");
  };
  const summary = async (context: BrowserContext, roomIds: readonly string[] = Object.values(f.messageRooms).map(value => value.id)): Promise<RoomUnreadSummary> => {
    const response = await request(context, `/api/chat-rooms/unread?rooms=${encodeURIComponent(roomIds.join(","))}`); assert.equal(response.status(), 200);
    const payload = await response.json(); assert.equal(payload.ok, true); return payload.summary;
  };
  const contextFor = async (page: Page, roomId: string) => {
    await untilTutor(() => observations.get(page)!.contexts.has(roomId), "The real conversation never established its current protected request context.");
    return observations.get(page)!.contexts.get(roomId)!;
  };
  const unread = async (page: Page, roomId: string): Promise<RoomUnreadState> => {
    const response = await request(page.context(), `/api/chat-rooms/${roomId}/unread`, undefined, await contextFor(page, roomId)); assert.equal(response.status(), 200);
    return (await response.json()).unread;
  };
  const divider = async (page: Page, messageId: string | null) => {
    const separators = page.getByRole("separator", { name: "New messages", exact: true });
    await untilTutor(async () => messageId === null ? await separators.count() === 0
      : await separators.count() === 1 && await separators.getAttribute("data-unread-divider") === messageId,
    "The rendered New messages divider did not follow its current authoritative message.");
    if (messageId !== null) {
      assert.equal(await separators.getAttribute("aria-label"), "New messages");
      assert.equal(await separators.evaluate(node => node.nextElementSibling?.getAttribute("data-message-id")), messageId);
      assert.equal(await history(page).locator(`article[data-message-id="${messageId}"]`).getAttribute("data-own"), "false");
    }
  };
  const currentDivider = async (page: Page, roomId: string) => {
    await untilTutor(async () => {
      const current = await unread(page, roomId), id = current.firstUnreadMessageId;
      const loaded = id !== null && await history(page).locator(`article[data-message-id="${id}"][data-own="false"]`).count() === 1;
      const separators = page.getByRole("separator", { name: "New messages", exact: true });
      return current.count === "0" || !loaded ? await separators.count() === 0
        : await separators.count() === 1 && await separators.getAttribute("data-unread-divider") === id;
    }, "The DOM divider disagreed with the current eligible unread boundary or its loaded window.");
    const separator = page.getByRole("separator", { name: "New messages", exact: true });
    if (await separator.count()) {
      assert.equal(await separator.getAttribute("aria-label"), "New messages");
      assert.equal(await separator.evaluate(node => node.nextElementSibling?.getAttribute("data-message-id")), await separator.getAttribute("data-unread-divider"));
    }
  };
  const count = async (context: BrowserContext, roomId: string) => (await summary(context, [roomId])).rooms.find(value => value.roomId === roomId)?.count;
  const badge = async (page: Page, expected: string) => {
    await untilTutor(async () => await nav(page).getAttribute("data-chat-unread-count") === expected, "The visible navigation did not reconcile the exact authoritative total.");
    assert.equal(await nav(page).getAttribute("aria-label"), `Chat Rooms, ${expected} unread group messages`);
  };
  const navigateAuthenticated = async (page: Page, url: string) => {
    let rateLimit: BrowserResponse | undefined, unexpectedStatus: number | undefined;
    const received = (response: BrowserResponse) => {
      if (new URL(response.url()).pathname !== "/api/auth/get-session") return;
      if (response.status() === 429) rateLimit = response;
      else if (response.status() !== 200) unexpectedStatus = response.status();
    };
    page.on("response", received);
    try {
      await page.goto(url);
      for (let attempt = 0; attempt < 4; attempt++) {
        await untilTutor(async () => unexpectedStatus !== undefined || Boolean(rateLimit)
          || await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible()
          || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible(), "The full navigation did not establish its current authenticated header.");
        assert.equal(unexpectedStatus, undefined, `A navigation session check returned unexpected HTTP ${unexpectedStatus}.`);
        if (!rateLimit) return;
        // Many intentional full-document transitions share BetterAuth's real
        // IP budget. Retry only its observed deadline, before scenario work;
        // no authentication, limiter or unread response is replaced.
        await honourTutorRetryAfter(rateLimit);
        assert(attempt < 3, "The bounded navigation session retry budget was exhausted.");
        measurements.authRateLimitRecoveries = Number(measurements.authRateLimitRecoveries) + 1;
        rateLimit = undefined; unexpectedStatus = undefined;
        await page.reload();
      }
    } finally { page.off("response", received); }
  };
  const open = async (page: Page, roomId = room.id) => {
    await page.bringToFront();
    // Repeated full documents can exhaust the real ticket budget. Allow
    // exactly one server-directed cooldown in addition to the normal wait.
    let ticketLimit: BrowserResponse | undefined;
    const observeTicket = (response: BrowserResponse) => {
      if (response.status() === 429 && new URL(response.url()).pathname === "/api/realtime/ticket") ticketLimit ??= response;
    };
    page.on("response", observeTicket);
    try {
      await navigateAuthenticated(page, `${f.web.origin}/chat-rooms/${roomId}/chat`);
      await history(page).waitFor();
      const live = page.getByText("Live updates connected", { exact: true });
      try { await live.waitFor(); }
      catch (error) {
        if (!(error instanceof errors.TimeoutError) || !ticketLimit) throw error;
        const seconds = Number(ticketLimit.headers()["retry-after"]);
        assert(Number.isInteger(seconds) && seconds > 0 && seconds <= 61, "Expected a bounded ticket retry deadline.");
        t.diagnostic(`Waiting for live status after HTTP 429 with a ${seconds}s ticket cooldown.`);
        await live.waitFor({ timeout: seconds * 1000 });
      }
    } finally { page.off("response", observeTicket); }
    await contextFor(page, roomId);
  };
  const dashboard = async (page: Page) => { await page.bringToFront(); await navigateAuthenticated(page, `${f.web.origin}/dashboard`); await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor(); };
  const scenario = async (name: string, run: () => Promise<void>) => {
    let failed: unknown; const started = performance.now();
    await t.test(name, async () => { try { await run(); } catch (error) { failed = error; await f.diagnose(`unread-${name.split(" ", 1)[0]}`).catch(() => undefined); throw error; } });
    (measurements.scenarios as unknown[]).push({ name, status: failed ? "FAIL" : "PASS", elapsedMs: performance.now() - started });
    if (failed) throw failed;
  };
  // Deliberate setup reads clear the older fixture lessons before navigation.
  // No deployment or application-load path performs this operation.
  for (const key of ["student", "tutor", "guardian"] as const) {
    const targets = (await f.pool.query<{ roomId: string; membershipGeneration: string; sequence: string }>(`SELECT member."roomId",member."membershipGeneration"::text,max(message."messageSequence")::text AS sequence
      FROM chat_room_member member JOIN chat_room_message message ON message."roomId"=member."roomId" AND message."messageSequence">=member."historyStartSequence"
      WHERE member."identityId"=$1 AND member."membershipStatus"='active' GROUP BY member."roomId",member."membershipGeneration"`, [f.members[key].identityId])).rows;
    for (const target of targets) await f.repository.advanceRead(f.members[key].actor, { roomId: target.roomId, expectedGeneration: target.membershipGeneration, sequence: target.sequence });
  }
  const signed = { student: await f.signIn("student"), tutor: await f.signIn("tutor"), guardian: await f.signIn("guardian") };
  Object.values(signed).forEach(value => observe(value.page));
  const student = signed.student.page, privateBefore = await f.privateState();
  let privateExpected = privateBefore;

  await scenario("A unauthenticated access is denied and independent unread state starts at zero", async () => {
    const anonymous = await f.browser.newContext(); extraContexts.add(anonymous);
    const response = await request(anonymous, "/api/chat-rooms/unread"); assert.equal(response.status(), 401); assert.equal((await response.json()).ok, false);
    const stale = await signed.student.context.request.get(`${f.web.origin}/api/chat-rooms/unread`, {
      headers: { Origin: f.web.origin, [messagingExpectedUserHeader]: "stale-account", [messagingExpectedSessionHeader]: "stale-session" },
    });
    assert.equal(stale.status(), 401); const stalePayload = await stale.json(); assert.equal(stalePayload.ok, false); assert.equal(Object.hasOwn(stalePayload, "summary"), false);
    await badge(student, "0"); assert.equal(await nav(student).locator("span").textContent(), "0");
    assert.equal(await nav(student).locator("span").isVisible(), false);
    assert.equal((await summary(signed.student.context)).total, "0");
    await open(student); assert.equal((await unread(student, room.id)).count, "0"); await dashboard(student);
  });
  await scenario("B eligible incoming messages update off-room navigation, while own and private messages remain independent", async () => {
    const started = performance.now(); await f.send(room.id, "A first fictional unread group reply.", "tutor"); await badge(student, "1");
    (measurements.normalDeliveryMs as number[]).push(performance.now() - started);
    await f.send(room.id, "An own message does not consume earlier unseen replies.", "student");
    assert.equal(await count(signed.student.context, room.id), "1");
    await f.send(room.id, "A second fictional unread group reply.", "guardian"); await badge(student, "2");
    await untilTutor(async () => (await student.getByRole("link", { name: /Messages, 1 unread message/ }).count()) > 0, "Private messaging unread navigation changed with group unread state.");
    assert.deepEqual(await f.privateState(), privateBefore);
  });
  await scenario("C capped badges retain exact global totals outside directory pages and search results", async () => {
    for (let index = 0; index < 98; index++) await f.send(room.id, `A fictional unread cap exercise ${index + 1}.`);
    await badge(student, "100"); assert.match((await nav(student).textContent()) ?? "", /Chat Rooms\s*99\+/);
    await navigateAuthenticated(student, `${f.web.origin}/chat-rooms?tab=my-rooms&q=NoMatchingFictionalRoom`);
    await student.getByRole("heading", { name: "No rooms match your search", exact: true }).waitFor(); await badge(student, "100");
    assert.equal(await student.locator(`[data-room-unread="${room.id}"]`).count(), 0);
    await navigateAuthenticated(student, `${f.web.origin}/chat-rooms?tab=my-rooms&q=Persistent%20shared`);
    const badgeElement = student.locator(`[data-room-unread="${room.id}"]`);
    await untilTutor(async () => await badgeElement.getAttribute("data-count") === "100", "The joined directory room did not receive its batched count.");
    assert.equal(await badgeElement.getByLabel("100 unread messages", { exact: true }).count(), 1); await badge(student, "100");
    await dashboard(student);
  });
  await scenario("D opening alone preserves backlog; snapshot mark-all leaves concurrently newer messages unread", async () => {
    await open(student); await student.getByRole("separator", { name: "New messages", exact: true }).waitFor();
    assert.equal((await unread(student, room.id)).count, "100", "Opening/mounting a room marked unseen history as read.");
    const state = await unread(student, room.id); assert(state.readToken && state.firstUnreadMessageId); await divider(student, state.firstUnreadMessageId);
    await f.send(room.id, "A message arriving after the agreed read snapshot.");
    const response = await request(signed.student.context, `/api/chat-rooms/${room.id}/unread`, { markAll: state.readToken }, await contextFor(student, room.id));
    assert.equal(response.status(), 200); assert.equal((await response.json()).unread.count, "1");
    await currentDivider(student, room.id);
    assert.equal(await count(signed.student.context, f.messageRooms.history.id), "0");
    await dashboard(student); await badge(student, "1");
  });
  await scenario("E temporary failures preserve valid counts and an event during an in-flight load triggers final reconciliation", async () => {
    let sawFailure = false;
    await student.route("**/api/chat-rooms/unread*", async route => {
      if (!sawFailure && route.request().method() === "GET") { sawFailure = true; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "Temporarily unavailable." } }) }); }
      else await route.continue();
    });
    try {
      await f.send(room.id, "A reply committed during a temporary unread request failure.");
      await untilTutor(() => sawFailure, "The controlled unread failure was never exercised.");
      assert.equal(await nav(student).getAttribute("data-chat-unread-count"), "1", "A temporary failure was presented as authoritative zero.");
    } finally { await student.unrouteAll({ behavior: "wait" }); }
    await badge(student, "2");
    let release: (() => void) | undefined, held = false;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    await student.route("**/api/chat-rooms/unread*", async route => {
      if (!held && route.request().method() === "GET") { const response = await route.fetch(); held = true; await gate; await route.fulfill({ response }); }
      else await route.continue();
    });
    try {
      await f.send(room.id, "A reply whose summary response is held in transit."); await untilTutor(() => held, "The real summary response did not reach the controlled transport gate.");
      await f.send(room.id, "A final reply while the old summary is still in flight."); release!(); await badge(student, "4");
      const emit = f.service().connections.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
      for (let index = 0; index < 20; index++) emit(f.members.student.userId, "chat:unread-changed", { version: 1 as const, reset: false });
      await untilTutor(() => observations.get(student)!.active.size === 0, "Duplicated invalidation work did not settle.");
      await badge(student, "4"); assert.equal(await count(signed.student.context, room.id), "4");
    } finally { release?.(); await student.unrouteAll({ behavior: "wait" }); }
  });
  await scenario("F offline and realtime restart recovery use PostgreSQL rather than event replay", async () => {
    await signed.student.context.setOffline(true);
    try { for (let index = 0; index < 5; index++) await f.send(room.id, `A fictional offline reply ${index + 1}.`); }
    finally { await signed.student.context.setOffline(false); }
    const restored = performance.now(); await badge(student, "9"); (measurements.reconnectMs as number[]).push(performance.now() - restored);
    await f.stopRealtime();
    try { await f.send(room.id, "A reply committed while the realtime process is stopped."); }
    finally { await f.startRealtime(); }
    await untilTutor(() => f.service().connections.getConnectedUserIds().includes(f.members.student.userId), "The student's authenticated transport did not reconnect.");
    const transportRestored = performance.now(); await badge(student, "10"); (measurements.reconnectMs as number[]).push(performance.now() - transportRestored);
    await student.reload(); await badge(student, "10");
    assert.equal(await count(signed.student.context, room.id), "10");
    const listener = f.service().notifications.listener;
    await listener.stop();
    try { await f.send(room.id, "A reply missed while the PostgreSQL notification listener was stopped."); }
    finally { listener.start(); }
    await untilTutor(() => listener.isListening(), "The real PostgreSQL listener did not recover.");
    const subscribed = performance.now(); await badge(student, "11"); (measurements.reconnectMs as number[]).push(performance.now() - subscribed);
  });
  await scenario("G independent mobile device reads synchronise to desktop without rewinding persisted cursors", async () => {
    const context = await f.browser.newContext({ viewport: { width: 1440, height: 1000 }, isMobile: true, hasTouch: true }); extraContexts.add(context);
    const page = await context.newPage(); observe(page); f.observe(page); await f.authenticate(page, "student"); await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Open account menu", exact: true }).click(); await badge(page, "11");
    assert.equal(await nav(page).getAttribute("aria-label"), "Chat Rooms, 11 unread group messages");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "The mobile unread badge overflows the viewport.");
    await page.keyboard.press("Escape"); await open(page);
    await currentDivider(page, room.id);
    const before = await f.member(room.id); assert(before);
    const submitted = page.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${room.id}/unread` && response.request().method() === "POST");
    await page.getByRole("button", { name: "Mark all as read", exact: true }).click(); assert.equal((await submitted).status(), 200);
    await untilTutor(async () => (await unread(page, room.id)).count === "0", "The device's explicit read did not persist.");
    await divider(page, null);
    await student.bringToFront(); await badge(student, "0");
    const read = await f.member(room.id); assert(read && BigInt(read.lastReadSequence) > BigInt(before.lastReadSequence));
    const oldId = (await f.messages(room.id))[0].id;
    const stale = await request(signed.student.context, `/api/chat-rooms/${room.id}/unread`, { ids: [oldId] }, await contextFor(student, room.id));
    assert.equal(stale.status(), 200); assert.equal((await f.member(room.id))!.lastReadSequence, read.lastReadSequence);
    await dashboard(page); await dashboard(student);
  });
  await scenario("G2 same-browser tabs share room reads while a different room retains its unread state", async () => {
    const other = f.messageRooms.history, tab = await signed.student.context.newPage(), retiredSources = new Set<string>(); observe(tab); f.observe(tab);
    try {
      await f.send(room.id, "A shared-room unread lesson for two tabs."); await f.send(other.id, "A separate-room unread lesson for two tabs.");
      await open(student); await open(tab, other.id);
      assert.equal((await unread(student, room.id)).count, "1"); assert.equal((await unread(tab, other.id)).count, "1");
      const otherRead = tab.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${other.id}/unread` && response.request().method() === "POST");
      await tab.getByRole("button", { name: "Mark all as read", exact: true }).click(); assert.equal((await otherRead).status(), 200);
      await divider(tab, null);
      assert.equal(await count(signed.student.context, other.id), "0"); assert.equal(await count(signed.student.context, room.id), "1", "Reading a different room affected this room's cursor.");
      await student.bringToFront(); await badge(student, "1");
      await open(tab);
      const sameRead = tab.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${room.id}/unread` && response.request().method() === "POST");
      await tab.getByRole("button", { name: "Mark all as read", exact: true }).click(); assert.equal((await sameRead).status(), 200);
      await student.bringToFront(); await badge(student, "0"); assert.equal(await count(signed.student.context, room.id), "0");
      await divider(tab, null); await divider(student, null);
      measurements.sameBrowserTabs = { sharedCookieSession: true, independentRoomCursors: true, sameRoomReadSynchronised: true };
    } finally {
      const observation = observations.get(tab)!; observation.samplePhysical();
      const engineIds = new Set(observation.socketEngines.values());
      for (const source of f.service().io.sockets.sockets.values()) if (engineIds.has(serverEngineIds.get(source.conn) ?? source.conn.transport.sid)) retiredSources.add(source.id);
      await tab.close();
    }
    assert(retiredSources.size > 0, "The same-browser test never established a concrete authenticated source to clean up.");
    await untilTutor(() => [...retiredSources].every(source => !f.service().io.sockets.sockets.has(source)), "Closing the same-browser tab retained its exact temporary realtime source.");
    await dashboard(student);
  });
  await scenario("H large backlogs anchor at first unread, read only visible contiguous messages and preserve older scroll positions", async () => {
    const target = f.messageRooms.history;
    for (let index = 0; index < 65; index++) await f.send(target.id, `Unread backlog lesson ${String(index + 1).padStart(3, "0")}. ${"A fictional explanation of a mathematical idea with steps to read carefully. ".repeat(4)}`);
    await open(student, target.id); await student.getByRole("separator", { name: "New messages", exact: true }).waitFor();
    assert.equal((await unread(student, target.id)).count, "65");
    assert(await history(student).locator("article[data-message-id]").count() <= roomMessageLimits.initialPage * 2, "Opening unread history eagerly downloaded the entire conversation.");
    const first = (await unread(student, target.id)).firstUnreadMessageId; assert(first);
    await history(student).locator(`article[data-message-id="${first}"]`).scrollIntoViewIfNeeded(); await history(student).click({ position: { x: 10, y: 15 } });
    await untilTutor(async () => { const remaining = await count(signed.student.context, target.id); return remaining !== undefined && BigInt(remaining) < 65n; }, "Focused visible messages were never committed as read.");
    const remaining = BigInt((await count(signed.student.context, target.id))!); assert(remaining > 0n, "Automatic reading skipped the unseen backlog.");
    await currentDivider(student, target.id);
    const at = await history(student).evaluate(node => node.scrollTop), cursor = (await f.member(target.id))!.lastReadSequence;
    await f.send(target.id, "A new reply while the student is reading an older backlog page.");
    await untilTutor(async () => await student.getByRole("button", { name: /Go to (?:unread|new) messages/ }).count() > 0, "An older reader did not receive a new-message navigation control.");
    assert(Math.abs((await history(student).evaluate(node => node.scrollTop)) - at) < 2, "New messages forced the older reader's scroll position.");
    assert.equal((await f.member(target.id))!.lastReadSequence, cursor);
    await composer(student).fill("An outgoing reply cannot mark unseen incoming lessons as read.");
    const sent = student.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${target.id}/messages` && response.request().method() === "POST");
    await student.getByRole("button", { name: "Send message", exact: true }).click(); assert.equal((await sent).status(), 200);
    assert.equal((await f.member(target.id))!.lastReadSequence, cursor, "An outgoing send advanced through unseen incoming messages.");
    await currentDivider(student, target.id);
    const boundary = (await unread(student, target.id)).firstUnreadMessageId; assert(boundary);
    const blur = () => student.evaluate(() => { const active = document.activeElement; if (active instanceof HTMLElement) active.blur(); });
    await student.getByRole("button", { name: "Go to unread messages", exact: true }).click(); await blur();
    await untilTutor(async () => await history(student).locator(`article[data-message-id="${boundary}"]`).count() === 1
      && await student.getByRole("button", { name: "Load newer messages", exact: true }).count() === 1, "Explicit unread navigation did not restore its bounded unread page.");
    await student.getByRole("button", { name: "Jump to latest", exact: true }).click(); await blur();
    await untilTutor(async () => await history(student).locator(`article[data-message-id="${boundary}"]`).count() === 0, "The deliberate latest page did not place the earlier unread boundary outside its window.");
    await divider(student, null);
    await student.getByRole("button", { name: "Go to unread messages", exact: true }).click(); await blur();
    await history(student).locator(`article[data-message-id="${boundary}"]`).waitFor(); await divider(student, boundary);
    await dashboard(student);
  });
  await scenario("I hidden and unfocused conversations do not advance; membership withdrawal clears private state", async () => {
    // Playwright's ordinary target focus emulation keeps headless tabs visible.
    // Reuse the established native-visibility transport; no browser document
    // getter, focus method, visibility event or read detector is mocked.
    const native = await launchNativeVisibilityBrowser(process.env.CHAT_TUTOR_BROWSER_EXECUTABLE ?? process.env.CHAT_ADMIN_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe");
    try {
      const context = await native.browser.newContext({ storageState: await signed.student.context.storageState(), viewport: { width: 1440, height: 1000 } });
      const page = await context.newPage(); observe(page); f.observe(page); await open(page, f.messageRooms.revocation.id);
      const target = f.messageRooms.revocation, before = (await f.member(target.id))!.lastReadSequence;
      const blank = await context.newPage(); await blank.goto("about:blank"); await blank.bringToFront();
      await untilTutor(async () => page.evaluate(() => document.visibilityState === "hidden"), "The owned native browser did not enter actual hidden visibility.");
      const body = "A hidden-tab message remains unread until deliberately viewed."; await f.send(target.id, body);
      await untilTutor(async () => await count(signed.student.context, target.id) === "1", "The hidden-tab message was not persisted as unread.");
      assert.equal((await f.member(target.id))!.lastReadSequence, before);
      await blank.close(); await page.bringToFront();
      await untilTutor(async () => page.evaluate(() => document.visibilityState === "visible"), "The native conversation did not return to actual visible state.");
      await page.evaluate(() => { const active = document.activeElement; if (active instanceof HTMLElement) active.blur(); });
      await history(page).waitFor();
      assert.equal((await f.member(target.id))!.lastReadSequence, before, "Merely restoring a nonfocused conversation advanced its cursor.");
      const generation = await contextFor(page, target.id), member = await f.member(target.id); assert(member);
      await f.repository.changeMembership(f.members.admin.actor, { roomId: target.id, userId: f.members.student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" });
      await page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
      const response = await request(context, `/api/chat-rooms/${target.id}/unread`, { ids: [(await f.messages(target.id)).at(-1)!.id] }, generation);
      assert([404, 409].includes(response.status()));
      const state = await summary(signed.student.context, [target.id]); assert.equal(state.rooms.length, 0);
      assert(!(await page.content()).includes(body));
      measurements.nativeVisibility = native.getDiagnostics(); assert(native.getDiagnostics().focusCommandsRewritten > 0);
    } finally { await native.close(); }
  });
  await scenario("J bilateral blocks remove hidden authors from counts and hidden targets cannot be read", async () => {
    await dashboard(student); const existing = BigInt((await summary(signed.student.context)).total);
    await f.send(room.id, "A guardian reply subject to bilateral visibility.", "guardian"); await f.send(room.id, "A tutor reply remains visible after a peer block.", "tutor");
    await badge(student, String(existing + 2n));
    assert.deepEqual(await f.privateState(), privateBefore, "Group sends/reads mutated independent private-message records before any deliberate block control.");
    await messaging.blockUser(f.members.guardian.actor, f.members.student.userId); await badge(student, String(existing + 1n));
    await open(student); const hidden = (await f.messages(room.id)).at(-2)!;
    const response = await request(signed.student.context, `/api/chat-rooms/${room.id}/unread`, { ids: [hidden.id] }, await contextFor(student, room.id)); assert.equal(response.status(), 400);
    assert(!(await history(student).textContent())?.includes(hidden.body));
    assert.equal(await student.locator(`[data-unread-divider="${hidden.id}"]`).count(), 0);
    await currentDivider(student, room.id);
    await messaging.unblockUser(f.members.guardian.actor, f.members.student.userId); await dashboard(student); await badge(student, String(existing + 2n));
    // The existing block/unblock workflow legitimately writes private recovery
    // journal hints. Verify every stable private record exactly, then retain
    // that complete post-control snapshot for the remaining unread scenarios.
    const afterControls = await f.privateState();
    const stable = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== "sync"));
    assert.deepEqual(stable(afterControls), stable(privateBefore)); privateExpected = afterControls;
  });
  await scenario("K a transient own-position failure retries automatically and initial rendering makes progress during sustained input", async () => {
    const target = f.messageRooms.readonly, endpoint = `**/api/chat-rooms/${target.id}/unread`;
    const baseline = (await summary(signed.student.context)).total;
    await f.send(target.id, "An initial lesson for automatic own-position recovery.");
    let failures = 0;
    await student.route(endpoint, async route => {
      if (route.request().method() === "GET" && failures === 0) {
        failures++; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "Temporarily unavailable." } }) });
      } else await route.continue();
    });
    try {
      await open(student, target.id);
      await history(student).getByText("An initial lesson for automatic own-position recovery.", { exact: true }).waitFor();
      assert.equal(failures, 1); assert.equal((await unread(student, target.id)).count, "1");
      assert.equal((await f.member(target.id))!.lastReadSequence, "1", "An initial unread load failure advanced the existing cursor.");
    } finally { await student.unrouteAll({ behavior: "wait" }); }
    await dashboard(student);
    let releaseFirst!: () => void, releaseFollowups!: () => void, firstHeld = false, rendered = false, completed = false, heldReads = 0, acceptedMessages = 0, inputFailure: unknown;
    const firstGate = new Promise<void>(resume => { releaseFirst = resume; }), followupGate = new Promise<void>(resume => { releaseFollowups = resume; });
    await student.route(endpoint, async route => {
      if (route.request().method() !== "GET") { await route.continue(); return; }
      const response = await route.fetch(); heldReads++;
      if (heldReads === 1) { firstHeld = true; await firstGate; }
      else if (!rendered) await followupGate;
      await route.fulfill({ response });
    });
    let input: Promise<void> | undefined;
    const started = performance.now();
    try {
      await student.bringToFront(); await student.goto(`${f.web.origin}/chat-rooms/${target.id}/chat`);
      await untilTutor(() => firstHeld, "The first actual own-position response did not reach the controlled latency gate.");
      const inputStarted = performance.now();
      input = (async () => {
        try {
          for (let index = 1; index <= 50; index++) {
            const delay = inputStarted + index * 50 - performance.now();
            if (delay > 0) await new Promise<void>(resume => setTimeout(resume, delay));
            await f.send(target.id, `A sustained unread-position input ${index}.`);
            acceptedMessages++;
            if (index === 8) releaseFirst();
          }
        } catch (error) { inputFailure = error; }
        finally { completed = true; releaseFirst(); }
      })();
      await history(student).waitFor();
      await history(student).getByText("An initial lesson for automatic own-position recovery.", { exact: true }).waitFor();
      rendered = true;
      assert.equal(completed, false, "Initial conversation rendering depended on incoming activity becoming quiet.");
      measurements.initialRenderDuringActivity = { firstRenderMs: performance.now() - started, inputIntervalMs: 50, acceptedMessagesAtFirstRender: acceptedMessages, inputMessageTarget: 50, firstResponseReleasedAfterMessages: 8, requiredQuiet: false };
      releaseFollowups(); await input; if (inputFailure) throw inputFailure;
      await untilTutor(async () => (await unread(student, target.id)).count === "51", "Continuous input did not reach the authoritative final unread count.");
      const snapshot = await unread(student, target.id); assert(snapshot.readToken);
      const response = await request(signed.student.context, `/api/chat-rooms/${target.id}/unread`, { markAll: snapshot.readToken }, await contextFor(student, target.id));
      assert.equal(response.status(), 200); assert.equal((await response.json()).unread.count, "0");
    } finally { rendered = true; releaseFirst(); releaseFollowups(); await input; await student.unrouteAll({ behavior: "wait" }); }
    await dashboard(student); await badge(student, baseline);
  });
  await scenario("K2 local read writes preserve a running global summary and leave one authoritative follow-up", async () => {
    const target = f.messageRooms.readonly, baseline = (await summary(signed.student.context)).total;
    await open(student, target.id); await badge(student, baseline);
    await untilTutor(() => observations.get(student)!.active.size === 0, "The initial global summary did not settle before read-progress measurement.");
    const requestsBefore = observations.get(student)!.requests;
    let firstRequest: BrowserRequest | undefined, held = false, cancelled = false, release!: () => void;
    const gate = new Promise<void>(resume => { release = resume; });
    const failed = (request: BrowserRequest) => { if (request === firstRequest) cancelled = true; };
    student.on("requestfailed", failed);
    await student.route("**/api/chat-rooms/unread*", async route => {
      if (!held && route.request().method() === "GET") {
        firstRequest = route.request(); const response = await route.fetch(); held = true; await gate; await route.fulfill({ response });
      } else await route.continue();
    });
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        await f.send(target.id, `A lesson explicitly read during a slow global refresh ${cycle + 1}.`);
        if (cycle === 0) await untilTutor(() => held, "The actual global summary did not reach the controlled latency gate.");
        const button = student.getByRole("button", { name: "Mark all as read", exact: true });
        await untilTutor(() => button.isEnabled(), "The current room did not receive the new legitimate read snapshot.");
        const submitted = student.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${target.id}/unread` && response.request().method() === "POST");
        await button.click(); const response = await submitted; assert.equal(response.status(), 200); assert.equal((await response.json()).unread.count, "0");
        await student.evaluate(() => { const active = document.activeElement; if (active instanceof HTMLElement) active.blur(); });
      }
      assert.equal(cancelled, false, "Ordinary local reads repeatedly aborted safe running global reconciliation.");
      const delivered = student.waitForResponse(response => response.request() === firstRequest); release(); assert.equal((await delivered).status(), 200);
      await untilTutor(async () => observations.get(student)!.requests >= requestsBefore + 2 && observations.get(student)!.active.size === 0 && await nav(student).getAttribute("data-chat-unread-count") === baseline, "The final authoritative follow-up was lost after local reads.");
      await badge(student, baseline); assert.equal(await count(signed.student.context, target.id), "0");
      measurements.localReadReconciliation = { committedReadWritesDuringHeldGlobalRequest: 3, runningGlobalRequestAbandoned: false, globalRequests: observations.get(student)!.requests - requestsBefore, finalAuthoritativeCount: "0" };
    } finally { release(); await student.unrouteAll({ behavior: "wait" }); student.off("requestfailed", failed); }
    await dashboard(student);
  });
  await scenario("K3 current unread dividers survive failures, snapshot races and remote reads without moving the reader", async () => {
    const emit = f.service().connections.emitToUser as ConnectionManager<ServerToClientEvents>["emitToUser"];
    const baseline = BigInt((await summary(signed.student.context)).total);
    const target = await f.repository.createPlatformRoom(f.members.admin.actor, { name: "Unread divider correction lessons", status: "active", visibility: "public", audience: "adults" });
    f.observeRoom(target.id);
    await f.repository.joinRoom(f.members.student.actor, { roomId: target.id });
    await f.repository.joinRoom(f.members.tutor.actor, { roomId: target.id });
    for (let index = 1; index <= 5; index++) await f.send(target.id, `Divider snapshot lesson ${index}. ${"A fictional explanation with several steps to read carefully. ".repeat(15)}`);
    await badge(student, String(baseline + 5n)); await open(student, target.id);
    const first = (await unread(student, target.id)).firstUnreadMessageId; assert(first); await divider(student, first);
    const blur = (page: Page) => page.evaluate(() => { const active = document.activeElement; if (active instanceof HTMLElement) active.blur(); });
    const endpoint = `**/api/chat-rooms/${target.id}/unread`;
    let failedWrites = 0;
    await student.route(endpoint, async route => {
      if (route.request().method() === "POST" && failedWrites === 0) {
        failedWrites++; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "Controlled temporary write failure." } }) });
      } else await route.continue();
    });
    try {
      const failed = student.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${target.id}/unread` && response.request().method() === "POST");
      await student.getByRole("button", { name: "Mark all as read", exact: true }).click(); await blur(student); assert.equal((await failed).status(), 503);
      await student.getByText("We couldn't confirm your read position. Your unread messages will be checked again.", { exact: true }).waitFor();
      assert.equal((await unread(student, target.id)).count, "5"); await divider(student, first);
    } finally { await student.unrouteAll({ behavior: "wait" }); }
    let failedRefreshes = 0;
    await student.route(endpoint, async route => {
      if (route.request().method() === "GET" && failedRefreshes === 0) {
        failedRefreshes++; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "Controlled temporary refresh failure." } }) });
      } else await route.continue();
    });
    try {
      emit(f.members.student.userId, "chat:unread-changed", { version: 1 as const, reset: false });
      await untilTutor(() => failedRefreshes === 1, "The controlled current-room refresh failure was not exercised.");
      await divider(student, first);
    } finally { await student.unrouteAll({ behavior: "wait" }); }
    await history(student).evaluate(node => new Promise<void>(resolveFrame => { node.scrollTop = 250; requestAnimationFrame(() => resolveFrame()); }));
    const anchored = await history(student).evaluate(node => {
      const top = node.getBoundingClientRect().top;
      const article = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(item => item.getBoundingClientRect().bottom > top + 3)!;
      return { id: article.dataset.messageId!, top: article.getBoundingClientRect().top - top };
    });
    let documentRequests = 0;
    const documentRequest = (request: BrowserRequest) => { if (request.isNavigationRequest() && request.frame() === student.mainFrame()) documentRequests++; };
    student.on("request", documentRequest);
    try {
      const written = student.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${target.id}/unread` && response.request().method() === "POST");
      await student.getByRole("button", { name: "Mark all as read", exact: true }).click(); await blur(student);
      const response = await written; assert.equal(response.status(), 200); assert.equal((await response.json()).unread.count, "0");
      await divider(student, null); await badge(student, baseline.toString());
      assert.equal(await student.getByRole("button", { name: "Mark all as read", exact: true }).isDisabled(), true);
      const after = await history(student).locator(`article[data-message-id="${anchored.id}"]`).evaluate(node => node.getBoundingClientRect().top - node.closest('[aria-label="Room message history"]')!.getBoundingClientRect().top);
      assert(Math.abs(after - anchored.top) < 2, "Removing the unread divider moved the reader's current article.");
      assert.equal(documentRequests, 0, "A divider update reloaded the conversation document.");
    } finally { student.off("request", documentRequest); }
    for (let index = 1; index <= 5; index++) await f.send(target.id, `A concurrent divider snapshot lesson ${index}.`);
    await untilTutor(async () => (await unread(student, target.id)).count === "5", "The five-message race snapshot did not become authoritative.");
    await history(student).getByText("A concurrent divider snapshot lesson 5.", { exact: true }).waitFor();
    await currentDivider(student, target.id);
    let release!: () => void, held = false, released = false, overlappingReads = 0;
    const gate = new Promise<void>(resume => { release = resume; });
    await student.route(endpoint, async route => {
      if (route.request().method() === "POST" && !held) {
        assert.equal(typeof route.request().postDataJSON().markAll, "string"); held = true; await gate;
        const response = await route.fetch(); await route.fulfill({ response });
      } else {
        if (route.request().method() === "GET" && held && !released) overlappingReads++;
        await route.continue();
      }
    });
    try {
      const written = student.waitForResponse(response => new URL(response.url()).pathname === `/api/chat-rooms/${target.id}/unread` && response.request().method() === "POST");
      await student.getByRole("button", { name: "Mark all as read", exact: true }).click(); await blur(student);
      await untilTutor(() => held, "The real snapshot POST did not reach its controlled delivery gate.");
      await f.send(target.id, "The sixth concurrent lesson remains independently unread.");
      const sixth = (await f.messages(target.id)).at(-1)!;
      emit(f.members.student.userId, "chat:unread-changed", { version: 1 as const, reset: false });
      assert.equal(overlappingReads, 0, "A stale room refresh raced the active snapshot write.");
      released = true; release();
      const response = await written; assert.equal(response.status(), 200); assert.equal((await response.json()).unread.count, "1");
      await history(student).getByText(sixth.body, { exact: true }).waitFor(); await divider(student, sixth.id);
      await badge(student, String(baseline + 1n));
      assert.equal((await unread(student, target.id)).count, "1");
      assert.equal(await student.getByLabel("Room unread messages", { exact: true }).getByText("1 unread message", { exact: true }).count(), 1);
      await navigateAuthenticated(student, `${f.web.origin}/chat-rooms?tab=my-rooms&q=Unread%20divider%20correction`);
      await untilTutor(async () => student.locator(`[data-room-unread="${target.id}"]`).evaluateAll(nodes => nodes.length > 0 && nodes.every(node => node.getAttribute("data-count") === "1")), "Every visible room card must retain the concurrently unread sixth lesson.");
      await open(student, target.id); await divider(student, sixth.id);
      const context = await f.browser.newContext({ storageState: await signed.student.context.storageState(), viewport: { width: 1440, height: 1000 } }); extraContexts.add(context);
      try {
        const peer = await context.newPage(); observe(peer); f.observe(peer); await open(peer, target.id); await divider(peer, sixth.id);
        const remoteWrite = peer.waitForResponse(value => new URL(value.url()).pathname === `/api/chat-rooms/${target.id}/unread` && value.request().method() === "POST");
        await peer.getByRole("button", { name: "Mark all as read", exact: true }).click(); await blur(peer); assert.equal((await remoteWrite).status(), 200);
        await divider(peer, null); await student.bringToFront(); await divider(student, null); await badge(student, baseline.toString());
      } finally { await context.close(); extraContexts.delete(context); }
      await f.send(target.id, "An own reply never gains an unread divider.", "student");
      await history(student).getByText("An own reply never gains an unread divider.", { exact: true }).waitFor();
      await divider(student, null); assert.equal((await unread(student, target.id)).count, "0");
      measurements.dividerCorrection = { initialUnread: 5, afterMarkAll: 0, concurrentSnapshotUnread: 5, concurrentNewMessages: 1, afterConcurrentMarkAll: 1, remoteReadUnread: 0, failedWrites, failedRefreshes, overlappingReads, documentReloadsForDivider: documentRequests, articlePositionPreserved: true, exactMessageIdentifiersAndAccessibleLabels: true };
    } finally { released = true; release(); await student.unrouteAll({ behavior: "wait" }); }
    await dashboard(student); await badge(student, baseline.toString());
  });
  await scenario("K4 real browser geometry requires sufficiently visible peer messages", async () => {
    measurements.geometryCorrections = await unreadGeometryCorrections({ f, page: student, open, dashboard, unread, readRequests: () => observations.get(student)!.reads });
  });
  await scenario("K5 real membership churn preserves unread progress during delayed HTTP reconciliation", async () => {
    measurements.continuousMembershipReconciliation = await unreadReconciliationCorrections({ f, page: student, dashboard, summary: () => summary(signed.student.context) });
  });
  await scenario("L unread navigation includes readable archived rooms and preserves totals across twelve-room pages", async () => {
    await dashboard(student); const baseline = BigInt((await summary(signed.student.context)).total), created: ChatRoom[] = [];
    for (let index = 1; index <= 13; index++) {
      const next = await f.repository.createPlatformRoom(f.members.admin.actor, { name: `AAA unread navigation ${String(index).padStart(2, "0")}`, status: "active", visibility: "public", audience: "adults" });
      created.push(next); f.observeRoom(next.id);
      await f.repository.joinRoom(f.members.student.actor, { roomId: next.id }); await f.repository.joinRoom(f.members.tutor.actor, { roomId: next.id });
      await f.send(next.id, `An unread navigation lesson in room ${index}.`);
    }
    const first = await f.room(created[0].id);
    await f.repository.changeRoomStatus(f.members.admin.actor, { roomId: first.id, expectedVersion: first.version, status: "archived" });
    const expected = String(baseline + 13n);
    await navigateAuthenticated(student, `${f.web.origin}/chat-rooms?tab=my-rooms&q=AAA%20unread%20navigation`);
    await student.getByRole("heading", { name: created[1].name, exact: true }).waitFor();
    assert.equal(await student.getByRole("heading", { name: first.name, exact: true }).count(), 0, "The ordinary discovery policy unexpectedly exposed an archived room.");
    await badge(student, expected);
    await student.getByRole("link", { name: "Rooms with unread messages", exact: true }).click();
    await student.getByRole("heading", { name: "Rooms with unread messages", exact: true }).waitFor();
    const response = await request(signed.student.context, "/api/chat-rooms/unread/rooms"); assert.equal(response.status(), 200);
    const firstPage = (await response.json()).page;
    assert.equal(firstPage.items.length, 12); assert(firstPage.nextCursor); assert(firstPage.items.some((item: { roomId: string; status: string; count: string }) => item.roomId === first.id && item.status === "archived" && item.count === "1"));
    const firstLink = student.getByRole("link", { name: `Open ${first.name} chat`, exact: true }); await firstLink.waitFor();
    await student.getByText("Archived · read only", { exact: true }).waitFor(); await badge(student, expected);
    await student.getByRole("navigation", { name: "Unread room pages", exact: true }).getByRole("link", { name: "Next page", exact: true }).click();
    await student.getByRole("link", { name: `Open ${created[12].name} chat`, exact: true }).waitFor(); await badge(student, expected);
    await student.getByRole("navigation", { name: "Unread room pages", exact: true }).getByRole("link", { name: "First page", exact: true }).click();
    await student.getByRole("link", { name: `Open ${first.name} chat`, exact: true }).click();
    await history(student).getByText("An unread navigation lesson in room 1.", { exact: true }).waitFor();
    assert.equal(new URL(student.url()).pathname, `/chat-rooms/${first.id}/chat`); assert.equal((await unread(student, first.id)).count, "1");
    assert.equal(await composer(student).count(), 0); assert.equal(await student.getByRole("button", { name: "Send message", exact: true }).count(), 0);
    await student.getByText("This room is archived. You can still read permitted history.", { exact: true }).waitFor();
    // Retire these synthetic lessons through the canonical server cursor so
    // later account-switch assertions have the original independent baseline.
    for (const target of created) {
      const member = await f.member(target.id); assert(member);
      await f.repository.advanceRead(f.members.student.actor, { roomId: target.id, expectedGeneration: member.membershipGeneration, sequence: "1" });
    }
    await dashboard(student); await badge(student, baseline.toString());
    measurements.unreadRoomPagination = { createdRooms: 13, firstPageRooms: 12, archivedReadableRooms: 1, globalTotalAllPages: expected, hiddenFromOrdinaryDiscovery: true };
  });
  await scenario("M signing out and switching accounts removes cached unread state; closed browser recovery uses durable state", async () => {
    const expected = (await summary(signed.student.context)).total;
    const storage = await signed.student.context.storageState();
    const returningContext = await f.browser.newContext({ storageState: storage }); extraContexts.add(returningContext);
    const returning = await returningContext.newPage(); observe(returning); await dashboard(returning); await badge(returning, expected);
    await returningContext.close(); extraContexts.delete(returningContext);
    await student.getByRole("button", { name: "Sign Out", exact: true }).click(); await student.waitForURL(url => url.pathname === "/account");
    assert.equal(await student.locator("a[data-chat-unread-count]").count(), 0);
    await f.authenticate(student, "guardian");
    const guardianState = await summary(signed.student.context); await badge(student, guardianState.total);
    assert.equal((await request(signed.student.context, "/api/chat-rooms/unread?userId=another-account")).status(), 400);
    assert.equal(await student.locator("a[data-chat-unread-count]").count(), 1);
  });
  await scenario("N no extra connections, private receipts or retained unread fixture resources", async () => {
    assert.deepEqual(await f.privateState(), privateExpected);
    console.log("Sanitised unread socket lifecycle:", JSON.stringify({ pages: [...observations].map(([page, value]) => ({ closed: page.isClosed(), totalOpened: value.sockets, maximumObservedObjects: value.maximumSockets, activeObjects: value.activeSockets.size, actualEngineConnections: value.samplePhysical(), maximumActualEngineConnections: value.maximumEngineConnections, trace: value.socketLifecycle })), liveServiceSockets: f.service().io.sockets.sockets.size }));
    for (const observation of observations.values()) { assert(observation.safeHints); assert.equal(observation.identifiedSockets.size, observation.sockets, "An opened browser connection could not be correlated to its real server transport."); assert(observation.maximum <= 1, "A browser overlapped global unread reconciliations."); assert(observation.maximumEngineConnections <= 1, "Unread tracking opened an additional concurrent Engine.IO connection."); }
    for (const person of Object.values(signed)) assert.equal(observations.get(person.page)!.maximumEngineConnections, 1, "The connection observer never established a positive authenticated transport measurement.");
    const state = f.service(); assert(state.io.sockets.sockets.size <= observations.size);
    measurements.browserContexts = observations.size;
    measurements.observations = [...observations.values()].map(value => ({ summaryRequests: value.requests, readRequests: value.reads, maximumSummaryOverlap: value.maximum, sockets: value.sockets, maximumConcurrentEngineConnections: value.maximumEngineConnections, historicalBrowserSocketObjects: value.maximumSockets, hints: value.hints, safeHints: value.safeHints }));
    await f.stopRealtime();
    const shutdown = f.shutdownMeasurements.at(-1); assert(shutdown?.completed); assert.equal(shutdown.after.sockets, 0); assert.equal(shutdown.after.transports, 0); assert.equal(shutdown.after.listening, false);
    assert(shutdown.after.pool); assert.equal(shutdown.after.pool.total, 0); assert.equal(shutdown.after.pool.idle, 0); assert.equal(shutdown.after.pool.waiting, 0);
    const unreadResources = f.service().notifications.unread.diagnostics();
    assert.equal(unreadResources.pending, 0); assert.equal(unreadResources.timer, false); assert.equal(unreadResources.active, false); assert.equal(unreadResources.recovery, false); assert.equal(unreadResources.stopped, true);
    await untilTutor(() => [...observations.values()].every(value => value.samplePhysical() === 0 && value.activeSockets.size === 0), "Realtime shutdown retained a browser unread socket.");
    measurements.shutdown = shutdown; measurements.unreadCleanup = unreadResources; measurements.status = "PASS";
    measurements.targets = { normalUpdateBelow1000ms: (measurements.normalDeliveryMs as number[]).every(value => value < 1_000), reconnectBelow2000ms: (measurements.reconnectMs as number[]).every(value => value < 2_000) };
  });
  const output = resolve(process.env.CHAT_LIVE_BROWSER_SCREENSHOTS ?? "dist/chat-unread-browser/screenshots", "unread-acceptance.json");
  await mkdir(resolve(output, ".."), { recursive: true }); await writeFile(output, JSON.stringify(measurements, null, 2) + "\n");
  assert.equal(f.directoryPageErrors.length, 0); assert.equal(f.diagnostics.pageErrors, 0);
});
