import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { APIResponse, BrowserContext, Page, WebSocket as BrowserSocket } from "playwright-core";
import { isRoomNotificationEvent, type RoomNotificationEvent } from "../../shared/realtime/room-notification-events";
import type { GroupNotificationPreferences, RoomNotificationPreference } from "../../shared/chat-room-notification-preferences";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture";
import { launchNativeVisibilityBrowser } from "./native-visibility-browser";

const globalPath = "/api/chat-rooms/notifications/preferences";
const cards = (page: Page, roomId?: string) => page.locator(roomId ? `article[data-group-notification="${roomId}"]` : "article[data-group-notification]");

/** Actual authenticated web, PostgreSQL triggers, restricted realtime service
 * and native browser visibility. No notification/permission response is mocked
 * except an explicit failed PATCH used to prove unsaved-choice recovery. */
test("TS-CHAT-013 persistent secure group notifications and cross-tab ownership", { timeout: 900_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  const report: Record<string, unknown> = { version: 1, scenarios: [], deliveryMs: [], realAuthenticatedParticipants: 3, sameAccountTabs: 2, independentAccountContexts: 2, unauthorisedEvents: 0, duplicatePresentations: 0 };
  const frames = new Map<Page, RoomNotificationEvent[]>(), pages = new Set<Page>(), contexts = new Set<BrowserContext>();
  let invalidFrames = 0, maximumPhysicalConnectionsPerPage = 0, browserErrors = 0;
  const browserErrorKinds: string[] = [];
  const activeSockets = new Map<Page, Set<BrowserSocket>>(), engineIds = new Map<BrowserSocket, string | null>(), serverIds = new WeakMap<object, string>();
  const observeService = () => f.service().io.engine.on("connection", connection => { const sid: unknown = connection.transport.sid; if (typeof sid === "string") serverIds.set(connection, sid); });
  observeService(); const startRealtime = f.startRealtime; f.startRealtime = async () => { const running = startRealtime(); observeService(); await running; };
  const samplePhysical = (page: Page) => {
    const current = new Set([...f.service().io.sockets.sockets.values()].filter(socket => socket.conn.readyState === "open").map(socket => serverIds.get(socket.conn) ?? socket.conn.transport.sid));
    const physical = new Set([...activeSockets.get(page)!].map(socket => engineIds.get(socket)).filter((id): id is string => !!id && current.has(id)));
    maximumPhysicalConnectionsPerPage = Math.max(maximumPhysicalConnectionsPerPage, physical.size);
    return physical.size;
  };
  const observe = (page: Page) => {
    if (pages.has(page)) return; pages.add(page); frames.set(page, []); activeSockets.set(page, new Set());
    page.on("pageerror", error => { browserErrors++; if (browserErrorKinds.length < 16) browserErrorKinds.push(error.message.includes("__name") ? "fixture-serialization-name-helper" : error.message.includes("import_node_perf_hooks") ? "fixture-serialization-node-performance" : error.name); });
    page.on("websocket", socket => {
      const sockets = activeSockets.get(page)!; sockets.add(socket); engineIds.set(socket, new URL(socket.url()).searchParams.get("sid")); samplePhysical(page);
      socket.on("close", () => { sockets.delete(socket); engineIds.delete(socket); });
      socket.on("framereceived", frame => {
        if (typeof frame.payload === "string" && (frame.payload.startsWith("0{") || frame.payload.startsWith("40{"))) {
          try {
            const namespace = frame.payload.startsWith("40{"), open: unknown = JSON.parse(frame.payload.slice(namespace ? 2 : 1));
            if (open && typeof open === "object" && "sid" in open && typeof open.sid === "string") {
              const registered = namespace ? f.service().io.sockets.sockets.get(open.sid) : undefined;
              const sid = namespace ? registered ? serverIds.get(registered.conn) ?? registered.conn.transport.sid : undefined : open.sid;
              if (sid) engineIds.set(socket, sid);
            }
          } catch { /* A malformed opening packet cannot establish a source. */ }
          samplePhysical(page);
        }
        if (typeof frame.payload !== "string" || !frame.payload.startsWith("42[")) return;
        try {
          const parsed: unknown = JSON.parse(frame.payload.slice(2));
          if (Array.isArray(parsed) && parsed[0] === "chat:notification") {
            if (!isRoomNotificationEvent(parsed[1])) invalidFrames++;
            else frames.get(page)!.push(parsed[1]);
          }
        } catch { /* Non-event control packets carry no notification evidence. */ }
      });
    });
  };
  const newContext = f.browser.newContext.bind(f.browser);
  f.browser.newContext = async options => { const context = await newContext(options); context.on("page", observe); return context; };
  const request = async (context: BrowserContext, path: string, data?: unknown, chatContext?: string): Promise<APIResponse> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const options = { headers: { Origin: f.web.origin, ...(chatContext ? { "X-Chat-Context": chatContext } : {}) }, ...(data === undefined ? {} : { data }) };
      const response = data === undefined ? await context.request.get(f.web.origin + path, options) : await context.request.patch(f.web.origin + path, options);
      if (response.status() !== 429) return response;
      await honourTutorRetryAfter(response);
    }
    throw new Error("The notification fixture exhausted its bounded actual Retry-After budget.");
  };
  const global = async (context: BrowserContext): Promise<GroupNotificationPreferences> => { const r = await request(context, globalPath); assert.equal(r.status(), 200); return (await r.json()).preferences; };
  const updateGlobal = async (context: BrowserContext, values: Partial<Pick<GroupNotificationPreferences, "enabled" | "sound" | "content">>) => {
    const current = await global(context), response = await request(context, globalPath, { enabled: current.enabled, sound: current.sound, content: current.content, revision: current.revision, ...values });
    assert.equal(response.status(), 200); return (await response.json()).preferences as GroupNotificationPreferences;
  };
  const preference = async (context: BrowserContext, roomId = room.id): Promise<RoomNotificationPreference> => { const r = await request(context, `/api/chat-rooms/${roomId}/notifications`); assert.equal(r.status(), 200); return (await r.json()).preferences; };
  const updateRoom = async (context: BrowserContext, roomId: string, values: { mode: "inherit" | "enabled" | "muted"; muteFor?: number }) => {
    const current = await preference(context, roomId), r = await request(context, `/api/chat-rooms/${roomId}/notifications`, { revision: current.revision, ...values }, current.context);
    assert.equal(r.status(), 200); return (await r.json()).preferences as RoomNotificationPreference;
  };
  const navigation = async (page: Page, path: string) => {
    await page.bringToFront();
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === globalPath && r.request().method() === "GET" && r.status() === 200);
    await page.goto(f.web.origin + path); await loaded;
    await untilTutor(async () => await page.getByRole("button", { name: "Sign Out", exact: true }).isVisible() || await page.getByRole("button", { name: "Open account menu", exact: true }).isVisible(), "Authenticated notification navigation did not become ready.");
  };
  const foreground = async (page: Page) => {
    const began = performance.now();
    await page.bringToFront();
    await untilTutor(() => page.evaluate(() => document.visibilityState === "visible" && document.hasFocus()), "The native notification tab did not receive actual focus and visibility.");
    await untilTutor(() => page.evaluate(() => (window as unknown as { __tsChat013OwnershipEvidence: { held: number } }).__tsChat013OwnershipEvidence.held > 0), "This specific eligible foreground tab never received its real Web Locks ownership grant.");
    (report.ownershipTransferMs as number[] | undefined) ??= []; (report.ownershipTransferMs as number[]).push(performance.now() - began);
  };
  const received = async (page: Page, id: string) => untilTutor(() => frames.get(page)!.some(e => e.messageId === id), "A newly committed eligible message never reached its authenticated notification peer.");
  const unread = async (context: BrowserContext, roomId = room.id) => {
    const r = await request(context, `/api/chat-rooms/unread?rooms=${roomId}`); assert.equal(r.status(), 200);
    return (await r.json()).summary as { total: string; rooms: { roomId: string; count: string }[] };
  };
  const scenario = async (name: string, operation: () => Promise<void>) => {
    const begun = performance.now(); let failure: unknown;
    await t.test(name, async () => { try { await operation(); } catch (error) {
      failure = error;
      const nativePages = [];
      for (const page of pages) if (!page.isClosed()) nativePages.push({ events: frames.get(page)!.length, cards: await cards(page).count().catch(() => -1), visibility: await page.evaluate(() => ({ visible: document.visibilityState, focused: document.hasFocus() })).catch(() => null) });
      console.log("Sanitised notification failure:", JSON.stringify({ nativePages, publisher: f.service().notifications.group.diagnostics(), browserErrors, browserErrorKinds, invalidFrames, offlineDiagnostic: report.offlineDiagnostic }));
      await f.diagnose(`notifications-${name.split(" ", 1)[0]}`).catch(() => undefined); throw error;
    } });
    (report.scenarios as unknown[]).push({ name, state: failure ? "FAIL" : "PASS", elapsedMs: performance.now() - begun });
    if (failure) throw failure;
  };
  const signed = { student: await f.signIn("student"), tutor: await f.signIn("tutor"), guardian: await f.signIn("guardian") };
  const native = await launchNativeVisibilityBrowser(process.env.CHAT_TUTOR_BROWSER_EXECUTABLE ?? process.env.CHAT_ADMIN_BROWSER_EXECUTABLE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe");
  t.after(async () => { for (const context of contexts) await context.close(); await native.close(); });
  const profile = await native.browser.newContext({ storageState: await signed.student.context.storageState(), viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" }); contexts.add(profile); profile.on("page", observe);
  const browserPrimitivesProbe = () => {
    const ownership = { held: 0, grants: 0, releases: 0 };
    Object.defineProperty(window, "__tsChat013OwnershipEvidence", { value: ownership });
    if (navigator.locks) {
      const request = navigator.locks.request;
      Reflect.set(navigator.locks, "request", function (this: LockManager, ...args: unknown[]) {
        const index = args.length - 1, callback = args[index];
        if (typeof callback !== "function") return Reflect.apply(request, this, args);
        args[index] = function (lock: Lock | null) {
          const tracked = lock && typeof args[0] === "string" && args[0].startsWith("tutorseekers:group-notification-owner:");
          if (tracked) { ownership.held++; ownership.grants++; }
          let result;
          try { result = Reflect.apply(callback, undefined, [lock]); }
          catch (error) { if (tracked) { ownership.held--; ownership.releases++; } throw error; }
          return Promise.resolve(result).finally(() => { if (tracked) { ownership.held--; ownership.releases++; } });
        };
        return Reflect.apply(request, this, args);
      });
    }
    const evidence = { scheduledAt: [] as number[], runningAtSchedule: [] as boolean[], resumeCalls: 0, resumeResolvedStates: [] as string[], resumeRejected: 0, createOscillatorCalls: 0, createGainCalls: 0, connectCalls: 0, graphErrors: [] as string[] };
    Object.defineProperty(window, "__tsChat013AudioEvidence", { value: evidence });
    if (typeof OscillatorNode === "undefined" || typeof AudioContext === "undefined") return;
    const start = OscillatorNode.prototype.start, resume = AudioContext.prototype.resume, createOscillator = AudioContext.prototype.createOscillator, createGain = AudioContext.prototype.createGain, connect = AudioNode.prototype.connect;
    AudioContext.prototype.createOscillator = function (...args) { evidence.createOscillatorCalls++; try { return Reflect.apply(createOscillator, this, args); } catch (error) { evidence.graphErrors.push(`createOscillator:${error instanceof Error ? error.name : "UnknownError"}`); throw error; } };
    AudioContext.prototype.createGain = function (...args) { evidence.createGainCalls++; try { return Reflect.apply(createGain, this, args); } catch (error) { evidence.graphErrors.push(`createGain:${error instanceof Error ? error.name : "UnknownError"}`); throw error; } };
    Reflect.set(AudioNode.prototype, "connect", function (this: AudioNode, ...args: unknown[]) { evidence.connectCalls++; try { return Reflect.apply(connect, this, args); } catch (error) { evidence.graphErrors.push(`connect:${error instanceof Error ? error.name : "UnknownError"}`); throw error; } });
    OscillatorNode.prototype.start = function (...args) {
      let result; try { result = Reflect.apply(start, this, args); } catch (error) { evidence.graphErrors.push(`start:${error instanceof Error ? error.name : "UnknownError"}`); throw error; }
      if (this instanceof OscillatorNode) { evidence.scheduledAt.push(globalThis.performance.timeOrigin + globalThis.performance.now()); evidence.runningAtSchedule.push(this.context.state === "running"); }
      return result;
    };
    AudioContext.prototype.resume = function (...args) { evidence.resumeCalls++; const result = Reflect.apply(resume, this, args); void result.then(() => evidence.resumeResolvedStates.push(this.state), () => { evidence.resumeRejected++; }); return result; };
  };
  assert(!browserPrimitivesProbe.toString().includes("__name(") && !browserPrimitivesProbe.toString().includes("import_node_"), "The serialized browser probe captured a Node/transpiler helper.");
  await profile.addInitScript(browserPrimitivesProbe);
  const first = await profile.newPage(), second = await profile.newPage();
  const device = await native.browser.newContext({ viewport: { width: 1440, height: 1000 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" }); contexts.add(device); device.on("page", observe);
  await device.addInitScript(browserPrimitivesProbe);
  const mobile = await device.newPage(); await f.authenticate(mobile, "student"); await mobile.setViewportSize({ width: 390, height: 844 });
  const privateBefore = await f.privateState(); let privateExpected = privateBefore;
  let proofRoom = room.id;
  await scenario("A default preferences are private, persistent and independent", async () => {
    const defaults = await global(profile); assert.equal(defaults.enabled, true); assert.equal(defaults.sound, false); assert.equal(defaults.content, "generic");
    assert.equal((await preference(profile)).mode, "inherit");
    const anonymous = await native.browser.newContext(); contexts.add(anonymous);
    assert.equal((await request(anonymous, globalPath)).status(), 401);
    const inaccessible = await request(signed.guardian.context, `/api/chat-rooms/${f.messageRooms.switch.id}/notifications`); assert.equal(inaccessible.status(), 404);
    await navigation(first, "/dashboard"); await navigation(second, "/dashboard"); await navigation(mobile, "/dashboard");
    assert.equal(await cards(first).count(), 0); assert.equal(await cards(second).count(), 0); assert.equal(await cards(mobile).count(), 0);
  });
  await scenario("B settings preserve unsaved choices after a temporary save failure", async () => {
    await navigation(first, "/account"); await first.getByRole("heading", { name: "Group chat notifications", exact: true }).waitFor();
    const sound = first.getByRole("checkbox", { name: "Group chat notification sounds", exact: true }); await sound.check();
    await first.getByRole("combobox", { name: "Group chat notification content", exact: true }).selectOption("room_name");
    let failures = 0;
    await first.route(`**${globalPath}`, async route => { if (route.request().method() === "PATCH") { failures++; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false }) }); } else await route.continue(); });
    await first.getByRole("button", { name: "Save group notification preferences", exact: true }).click(); await first.getByRole("alert").filter({ hasText: /unsaved choices/ }).waitFor();
    assert.equal(await sound.isChecked(), true); assert.equal(await first.getByRole("combobox", { name: "Group chat notification content", exact: true }).inputValue(), "room_name"); assert.equal(failures, 1);
    await first.unroute(`**${globalPath}`); await first.getByRole("button", { name: "Save group notification preferences", exact: true }).click(); await first.getByText("Group notification preferences saved.", { exact: true }).waitFor();
    await first.reload(); await first.getByRole("checkbox", { name: "Group chat notification sounds", exact: true }).waitFor();
    await untilTutor(async () => await first.getByRole("checkbox", { name: "Group chat notification sounds", exact: true }).isChecked(), "Saved notification preferences did not survive refresh.");
    const persistent = await global(device); assert.equal(persistent.sound, true); assert.equal(persistent.content, "room_name");
    await updateGlobal(profile, { sound: false, content: "generic" });
  });
  await scenario("C first alert is prompt, content-free and aggregated without duplicate tabs", async () => {
    await navigation(first, "/dashboard"); await foreground(first);
    const at = performance.now(), sent = await f.send(room.id, "Fictional private explanation excluded from notification content.", "tutor");
    await cards(first, room.id).waitFor(); (report.deliveryMs as number[]).push(performance.now() - at);
    await received(first, sent.message.id); await received(second, sent.message.id);
    assert.equal(await cards(second).count(), 0);
    // Independent contexts represent separate browser profiles/devices. Each
    // may legitimately present an alert; only same-profile tabs share ownership.
    const before = (await unread(profile)).rooms.find(r => r.roomId === room.id)!.count;
    const original = await cards(first, room.id).getAttribute("data-group-notification");
    for (let n = 0; n < 5; n++) await f.send(room.id, `Fictional aggregate explanation ${n}.`, "guardian");
    await untilTutor(() => frames.get(first)!.filter(e => e.roomId === room.id).length >= 6, "The burst did not reach eligible notification delivery.");
    assert.equal(await cards(first, room.id).count(), 1); assert.equal(await cards(first, room.id).getAttribute("data-group-notification"), original);
    const text = await cards(first, room.id).innerText(); assert(text.includes("You have new messages in a chat room.")); assert(!text.includes("Fictional")); assert(!text.includes(room.name)); assert(!text.includes("Rowan"));
    assert.equal(await cards(first, room.id).locator('[role="status"][aria-live="polite"]').count(), 1);
    const beforeDismiss = (await unread(profile)).rooms.find(r => r.roomId === room.id)!.count, cursorBeforeDismiss = (await f.member(room.id))!.lastReadSequence;
    assert.equal(BigInt(beforeDismiss), BigInt(before) + 5n);
    await cards(first, room.id).getByRole("button", { name: "Dismiss notification", exact: true }).click();
    assert.equal(await cards(first, room.id).count(), 0); assert.equal((await unread(profile)).rooms.find(r => r.roomId === room.id)!.count, beforeDismiss); assert.equal((await f.member(room.id))!.lastReadSequence, cursorBeforeDismiss);
    report.dismissal = { unreadBefore: beforeDismiss, unreadAfter: beforeDismiss, lastReadSequenceUnchanged: true };
  });
  await scenario("C2 real optional audio observes browser policy and the cross-tab ten-second bound", async () => {
    await updateGlobal(profile, { sound: true }); await foreground(first);
    await first.getByRole("heading", { name: "Dashboard", exact: true }).click();
    await untilTutor(() => first.evaluate(() => (window as unknown as { __tsChat013AudioEvidence: { resumeResolvedStates: string[] } }).__tsChat013AudioEvidence.resumeResolvedStates.includes("running")), "The real browser AudioContext did not become running after its user gesture.");
    const one = await f.send(f.messageRooms.history.id, "A fictional sound opt-in notification.", "tutor"); await received(first, one.message.id); await cards(first, f.messageRooms.history.id).waitFor();
    assert.equal(frames.get(first)!.find(event => event.messageId === one.message.id)!.sound, true);
    await foreground(second); await second.getByRole("heading", { name: "Dashboard", exact: true }).click();
    await untilTutor(() => second.evaluate(() => (window as unknown as { __tsChat013AudioEvidence: { resumeResolvedStates: string[] } }).__tsChat013AudioEvidence.resumeResolvedStates.includes("running")), "The second tab's real AudioContext did not become running after its user gesture.");
    const two = await f.send(f.messageRooms.readonly.id, "A fictional cross-tab sound consolidation notification.", "tutor"); await received(second, two.message.id); await cards(second, f.messageRooms.readonly.id).waitFor();
    assert.equal(frames.get(second)!.find(event => event.messageId === two.message.id)!.sound, true);
    const snapshots = await Promise.all([first, second].map(page => page.evaluate(() => (window as unknown as { __tsChat013AudioEvidence: { scheduledAt: number[]; runningAtSchedule: boolean[]; resumeCalls: number; resumeResolvedStates: string[]; resumeRejected: number; createOscillatorCalls: number; createGainCalls: number; connectCalls: number; graphErrors: string[] } }).__tsChat013AudioEvidence)));
    const starts = snapshots.flatMap(value => value.scheduledAt).sort((a, b) => a - b);
    for (let index = 1; index < starts.length; index++) assert(starts[index] - starts[index - 1] >= 10_000, "Independent tabs scheduled duplicate notification sounds inside ten seconds.");
    assert(snapshots.every(value => value.runningAtSchedule.every(Boolean)));
    report.audio = { wireSoundOptedIn: true, actualNativeOscillatorStarts: starts.length, actualResumeCalls: snapshots.reduce((n, value) => n + value.resumeCalls, 0), actualResumeResolvedStates: snapshots.flatMap(value => value.resumeResolvedStates), actualResumeRejections: snapshots.reduce((n, value) => n + value.resumeRejected, 0), createOscillatorCalls: snapshots.reduce((n, value) => n + value.createOscillatorCalls, 0), createGainCalls: snapshots.reduce((n, value) => n + value.createGainCalls, 0), connectCalls: snapshots.reduce((n, value) => n + value.connectCalls, 0), graphErrors: snapshots.flatMap(value => value.graphErrors), allScheduledContextsRunning: true, tenSecondMinimumIntervalHeld: true, noAudioObserved: starts.length === 0, physicalSpeakerOutputMeasured: false };
    console.log("Sanitised native notification audio:", JSON.stringify(report.audio));
    assert(starts.length >= 1, "Sound was opted in and the native browser contexts were running, but the application scheduled no real oscillator.");
    await updateGlobal(profile, { sound: false });
  });
  await scenario("D committed mute suppresses alerts and retains real message/unread delivery", async () => {
    await navigation(first, `/chat-rooms/${room.id}/chat`); await first.getByRole("region", { name: "Room message history", exact: true }).waitFor();
    await first.getByRole("button", { name: "Room notifications", exact: true }).click();
    await first.getByRole("combobox", { name: "Notification setting for this room", exact: true }).selectOption("3600");
    await first.getByRole("button", { name: "Save room notification preference", exact: true }).click();
    await untilTutor(async () => (await preference(profile)).muted, "A saved one-hour mute was not persistent.");
    const saved = await preference(device); assert.equal(saved.mode, "muted"); assert(saved.muteUntil);
    assert(Math.abs(new Date(saved.muteUntil).getTime() - new Date(saved.serverNow).getTime() - 3_600_000) < 10_000);
    await first.getByText(/Notifications muted/).first().waitFor();
    await navigation(first, "/dashboard"); await foreground(first); const beforeFrames = frames.get(first)!.length, before = BigInt((await unread(profile)).rooms.find(r => r.roomId === room.id)!.count);
    await f.send(room.id, "Fictional muted-room content retained in conversation history.", "tutor");
    await untilTutor(async () => BigInt((await unread(profile)).rooms.find(r => r.roomId === room.id)!.count) === before + 1n, "Muting incorrectly prevented unread correctness.");
    assert.equal(frames.get(first)!.length, beforeFrames); assert.equal(await cards(first).count(), 0);
    await navigation(first, `/chat-rooms/${room.id}/chat`); await first.getByText("Fictional muted-room content retained in conversation history.", { exact: true }).waitFor();
    await updateRoom(profile, room.id, { mode: "inherit" }); assert.equal((await preference(device)).muted, false);
  });
  await scenario("E global disable wins over room enable and updates other devices", async () => {
    await updateRoom(profile, room.id, { mode: "enabled" }); await updateGlobal(device, { enabled: false });
    await navigation(first, "/dashboard"); await foreground(first); const before = frames.get(first)!.length;
    const saved = await f.send(room.id, "Fictional globally muted notification test.", "tutor");
    await untilTutor(async () => (await f.messages(room.id)).some(m => m.id === saved.message.id), "A global preference interrupted ordinary message persistence.");
    assert.equal(frames.get(first)!.length, before); assert.equal(await cards(first).count(), 0);
    assert.equal((await global(profile)).enabled, false); await updateGlobal(profile, { enabled: true, content: "room_name" });
  });
  await scenario("F active conversation suppresses alerts without disabling live messages", async () => {
    await navigation(first, `/chat-rooms/${f.messageRooms.readonly.id}/chat`); await first.getByRole("region", { name: "Room message history", exact: true }).waitFor(); await foreground(first);
    const saved = await f.send(f.messageRooms.readonly.id, "A live fictional announcement while reading its room.", "tutor");
    await first.getByText(saved.message.body, { exact: true }).waitFor(); await received(first, saved.message.id); assert.equal(await cards(first).count(), 0);
  });
  await scenario("G ownership transfers to the eligible focused tab and authorised name stays minimal", async () => {
    await foreground(second); await untilTutor(() => first.evaluate(() => document.visibilityState === "hidden"), "The original tab did not become natively hidden.");
    const target = f.messageRooms.revocation.id, saved = await f.send(target, "Fictional focused second-tab message.", "guardian");
    await cards(second, target).waitFor(); await received(second, saved.message.id);
    assert.equal(await cards(first).count(), 0);
    const text = await cards(second, target).innerText(); assert(text.includes(f.messageRooms.revocation.name)); assert(!text.includes(saved.message.body)); assert(!text.includes("Jamie"));
    await cards(second, target).getByRole("link", { name: "Open chat", exact: true }).focus();
    assert.equal(await cards(second, target).getByRole("link", { name: "Open chat", exact: true }).evaluate(node => document.activeElement === node), true);
    await cards(second, target).getByRole("link", { name: "Open chat", exact: true }).press("Enter");
    await second.waitForURL(url => url.pathname === `/chat-rooms/${target}/chat`); await second.getByRole("region", { name: "Room message history", exact: true }).waitFor(); assert.equal(await cards(second).count(), 0);
  });
  await scenario("G2 a freshly focused tab receives activity arriving during native ownership transfer", async () => {
    await foreground(second);
    const began = performance.now();
    // Deliberately do not wait for a Web Locks ownership grant after focus.
    // This message can arrive while the former tab releases its real lock.
    await first.bringToFront();
    const saved = await f.send(f.messageRooms.revocation.id, "A fictional message arriving during actual tab handoff.", "guardian");
    await received(first, saved.message.id); await cards(first, f.messageRooms.revocation.id).waitFor();
    const elapsedMs = performance.now() - began;
    assert(elapsedMs < 1000, "The newly focused eligible tab lost or delayed its handoff notification beyond one second.");
    assert.equal(await cards(second).count(), 0);
    assert.equal(await first.evaluate(() => (window as unknown as { __tsChat013OwnershipEvidence: { held: number } }).__tsChat013OwnershipEvidence.held), 1);
    report.nativeHandoff = { immediateFocusThenCommittedMessage: true, presentationMs: elapsedMs, actualNewOwnerGranted: true, duplicateSameProfileCards: 0 };
  });
  await scenario("H permission withdrawal removes queued presentation and prevents stale opening", async () => {
    await navigation(first, "/dashboard"); await foreground(first);
    const target = await f.repository.createTutorRoom(f.members.tutor.actor, { name: "Fictional notification withdrawal lessons", status: "active", visibility: "public" });
    await f.repository.joinRoom(f.members.student.actor, { roomId: target.id }); f.observeRoom(target.id); proofRoom = target.id;
    const saved = await f.send(target.id, "A fictional explanation withdrawn with room admission.", "tutor"); await received(first, saved.message.id); await cards(first, target.id).waitFor();
    const member = await f.member(target.id); assert(member);
    await f.repository.changeMembership(f.members.tutor.actor, { roomId: target.id, userId: f.members.student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" });
    await untilTutor(async () => await cards(first, target.id).count() === 0, "Confirmed membership withdrawal left private notification content visible.");
    assert.equal((await request(profile, `/api/chat-rooms/${target.id}/notifications`)).status(), 404);
  });
  await scenario("I own and bilateral blocked messages produce no notification activity", async () => {
    const target = f.messageRooms.history.id; const before = frames.get(first)!.length;
    await f.send(target, "A fictional account's own message.", "student");
    assert.deepEqual(await f.privateState(), privateExpected);
    await f.pool.query('INSERT INTO user_block("blockerIdentityId","blockedIdentityId") VALUES ($1,$2)', [f.members.guardian.identityId, f.members.student.identityId]);
    const blockedPrivate = await f.privateState(); assert.deepEqual(blockedPrivate, { ...privateExpected, sync: String(BigInt(privateExpected.sync) + 2n) }); privateExpected = blockedPrivate;
    await f.send(target, "A blocked fictional author's hidden message.", "guardian");
    const allowed = await f.send(target, "An unrelated tutor's permitted message.", "tutor"); await received(first, allowed.message.id);
    assert.equal(frames.get(first)!.length, before + 1);
    assert.deepEqual(await f.privateState(), privateExpected);
    await f.pool.query('DELETE FROM user_block WHERE "blockerIdentityId"=$1 AND "blockedIdentityId"=$2', [f.members.guardian.identityId, f.members.student.identityId]);
    const unblockedPrivate = await f.privateState(); assert.deepEqual(unblockedPrivate, { ...privateExpected, sync: String(BigInt(privateExpected.sync) + 2n) }); privateExpected = unblockedPrivate;
    report.privateIndependence = { deliberateBlockJournalEntries: 4, notificationChangesToPrivateMessagesCursorsReceiptsPushEmail: 0 };
  });
  await scenario("J independent device, mobile positioning and reduced motion remain accessible", async () => {
    const cover = await profile.newPage(); await cover.goto("about:blank"); await cover.bringToFront();
    await untilTutor(() => first.evaluate(() => document.visibilityState === "hidden"), "The desktop tab remained visible behind its own profile's foreground page.");
    const targets = [];
    for (let index = 0; index < 3; index++) {
      const target = await f.repository.createTutorRoom(f.members.tutor.actor, { name: `Fictional mobile notification lessons ${index + 1}`, status: "active", visibility: "public" });
      await f.repository.joinRoom(f.members.student.actor, { roomId: target.id }); f.observeRoom(target.id); targets.push(target);
    }
    await navigation(mobile, `/chat-rooms/${room.id}/chat`); await mobile.getByRole("region", { name: "Room message history", exact: true }).waitFor(); await foreground(mobile);
    const composer = mobile.getByRole("textbox", { name: "Message", exact: true }); await composer.scrollIntoViewIfNeeded(); await composer.focus();
    for (const target of targets) { await f.send(target.id, "A fictional mobile test message.", "tutor"); await cards(mobile, target.id).waitFor(); }
    assert.equal(await cards(mobile).count(), 3);
    const painted = await cards(mobile).evaluateAll(nodes => nodes.map(node => {
      const rect = node.getBoundingClientRect(); let left = Math.max(0, rect.left), top = Math.max(0, rect.top), right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
        if (/hidden|auto|scroll|clip/.test(style.overflowX)) { left = Math.max(left, box.left + parent.clientLeft); right = Math.min(right, box.left + parent.clientLeft + parent.clientWidth); }
        if (/hidden|auto|scroll|clip/.test(style.overflowY)) { top = Math.max(top, box.top + parent.clientTop); bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight); }
      }
      return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    }));
    assert(painted.some(box => box.width > 0 && box.height > 0), "The mobile notification viewport was outside the visible browser area.");
    const header = await mobile.locator("header").first().boundingBox(), compose = await composer.boundingBox(), back = await mobile.getByRole("link", { name: "Back to Chat Rooms", exact: true }).boundingBox(), title = await mobile.getByRole("heading", { name: room.name, exact: true }).boundingBox(); assert(header); assert(compose); assert(back); assert(title);
    const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) => a.width > 0 && a.height > 0 && a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
    for (const box of painted) { assert.equal(overlap(box, header), false, "A mobile toast covered essential site navigation."); assert.equal(overlap(box, compose), false, "A mobile toast covered the message composer."); assert.equal(overlap(box, back), false, "A mobile toast covered Back to Chat Rooms."); assert.equal(overlap(box, title), false, "A mobile toast covered the current room heading."); }
    assert.equal(await composer.evaluate(node => node === document.activeElement), true, "A notification stole the message composer's keyboard focus.");
    assert.equal(await cards(mobile).first().evaluate(node => getComputedStyle(node).transitionProperty), "none");
    report.mobileGeometry = { visibleCardCount: 3, paintedNotifications: painted, header, composer: compose, backNavigation: back, currentRoomHeading: title, overlapsNavigation: false, overlapsComposer: false, overlapsRoomHeading: false, keyboardFocusPreserved: true, reducedMotionTransition: "none" };
    assert.equal(await cards(first).count(), 0); assert.equal(await cards(second).count(), 0);
    await f.screenshot(mobile, "notifications-mobile"); for (const target of targets) await cards(mobile, target.id).getByRole("button", { name: "Dismiss notification", exact: true }).click();
  });
  await scenario("J2 notification choices survive independent device sign-out and sign-in", async () => {
    await navigation(mobile, "/account");
    const setting = await global(device); assert.equal(setting.enabled, true); assert.equal(setting.content, "room_name");
    const response = await device.request.post(`${f.web.origin}/api/auth/sign-out`, { headers: { Origin: f.web.origin }, data: {} }); assert.equal(response.status(), 200);
    // An API logout does not navigate the already-rendered account document.
    // Refresh that read once before the existing fixture awaits its blank form.
    await mobile.reload({ waitUntil: "domcontentloaded" });
    await mobile.setViewportSize({ width: 1440, height: 1000 }); await f.authenticate(mobile, "student"); await mobile.setViewportSize({ width: 390, height: 844 });
    const restored = await global(device); assert.equal(restored.enabled, setting.enabled); assert.equal(restored.sound, setting.sound); assert.equal(restored.content, setting.content); assert.equal(restored.revision, setting.revision);
    assert.equal(await cards(mobile).count(), 0);
  });
  await scenario("K disconnect/restart clears transient cards and reconnect has no historical flood", async () => {
    await foreground(first); await navigation(first, "/dashboard");
    const engineForId = (id: string) => [...f.service().io.sockets.sockets.values()].find(socket => (serverIds.get(socket.conn) ?? socket.conn.transport.sid) === id)?.conn;
    const upgraded = (page: Page) => [...activeSockets.get(page)!].some(socket => {
      const id = engineIds.get(socket), engine = id ? engineForId(id) : undefined;
      return engine?.readyState === "open" && engine.transport.name === "websocket";
    });
    await untilTutor(() => samplePhysical(first) === 1 && samplePhysical(second) === 1 && upgraded(first) && upgraded(second), "Both profile tabs did not complete their actual WebSocket upgrades before the offline scenario.");
    assert.equal(samplePhysical(first), 1); assert.equal(samplePhysical(second), 1);
    // Freeze the actual two server identities before changing network state.
    // Browser close bookkeeping must not hide a still-open server transport.
    const offlineStarted = performance.now(), observations: unknown[] = [];
    const cohort = [first, second].map((page, index) => {
      const ids = [...activeSockets.get(page)!].map(socket => engineIds.get(socket)).filter((id): id is string => !!id && engineForId(id)?.readyState === "open");
      assert.equal(new Set(ids).size, 1, "The offline tab did not identify exactly one current server transport.");
      const id = ids[0], engine = engineForId(id); assert(engine);
      assert.equal(engine.transport.name, "websocket");
      const marker = { tab: index + 1, pingsCreated: 0, pongsReceived: 0, closeReason: null as string | null };
      const ping = (packet: { type: string }) => { if (packet.type === "ping") marker.pingsCreated++; };
      const pong = (packet: { type: string }) => { if (packet.type === "pong") marker.pongsReceived++; };
      const close = (reason: string) => { marker.closeReason = ["ping timeout", "transport close", "transport error", "server close", "client error", "parse error", "forced close"].includes(reason) ? reason : "other"; };
      engine.on("packetCreate", ping); engine.on("packet", pong); engine.on("close", close);
      return { page, id, engine, marker, remove: () => { engine.off("packetCreate", ping); engine.off("packet", pong); engine.off("close", close); } };
    });
    assert.notEqual(cohort[0].id, cohort[1].id, "Both tabs must have distinct physical transports.");
    await Promise.all(cohort.map(({ page }) => page.evaluate(() => {
      Object.defineProperty(window, "__tsChat013NetworkEvidence", { configurable: true, value: { offline: 0, online: 0, trustedOffline: 0, trustedOnline: 0 } });
      window.addEventListener("offline", event => {
        const evidence = (window as unknown as { __tsChat013NetworkEvidence: { offline: number; trustedOffline: number } }).__tsChat013NetworkEvidence;
        evidence.offline++; if (event.isTrusted) evidence.trustedOffline++;
      });
      window.addEventListener("online", event => {
        const evidence = (window as unknown as { __tsChat013NetworkEvidence: { online: number; trustedOnline: number } }).__tsChat013NetworkEvidence;
        evidence.online++; if (event.isTrusted) evidence.trustedOnline++;
      });
    })));
    const snapshot = async (stage: string) => {
      observations.push({ stage, elapsedMs: Math.round(performance.now() - offlineStarted), serverSockets: f.service().io.sockets.sockets.size, serverTransports: f.service().io.engine.clientsCount,
        tabs: await Promise.all(cohort.map(async ({ page, id, engine, marker }) => ({ ...marker, currentNamespaceConnection: engineForId(id) === engine, serverState: engine.readyState, transport: engine.transport.name, transportState: engine.transport.readyState,
          browserBookkeeping: samplePhysical(page), browser: await page.evaluate(() => ({ onLine: navigator.onLine, ...((window as unknown as { __tsChat013NetworkEvidence: { offline: number; online: number; trustedOffline: number; trustedOnline: number } }).__tsChat013NetworkEvidence) })).catch(() => ({ unavailable: true })) }))) });
      report.offlineDiagnostic = observations;
    };
    try {
      await snapshot("before-offline");
      await profile.setOffline(true); await snapshot("after-set-offline");
      // Keep the original bounded retirement assertion. The fixed server
      // cohort separately verifies that client-side bookkeeping agrees.
      await untilTutor(() => samplePhysical(first) === 0 && samplePhysical(second) === 0, "The offline profile's two physical transports were not retired.", 35_000);
      assert(cohort.every(({ engine }) => engine.readyState === "closed"), "Offline browser bookkeeping hid a retained physical server transport.");
    } finally {
      try { await snapshot("retirement-result"); }
      finally { for (const target of cohort) target.remove(); }
    }
    assert.equal(await first.evaluate(() => navigator.onLine), false);
    report.offline = { sameProfilePhysicalTransportsBefore: 2, sameProfilePhysicalTransportsAfter: 0, actualBrowserNetworkOffline: true };
    await f.send(room.id, "A fictional offline message recovered through unread state.", "tutor"); await f.stopRealtime(); await f.startRealtime(); await profile.setOffline(false);
    await navigation(first, "/dashboard"); await foreground(first);
    assert.equal(await cards(first).count(), 0);
    const target = await f.repository.createTutorRoom(f.members.tutor.actor, { name: "Fictional post-reconnect notification lessons", status: "active", visibility: "public" });
    await f.repository.joinRoom(f.members.student.actor, { roomId: target.id }); f.observeRoom(target.id);
    const saved = await f.send(target.id, "A fictional new message after clean reconnection.", "tutor"); await received(first, saved.message.id); await cards(first, target.id).waitFor();
    const after = await unread(profile); assert(BigInt(after.total) > 0n);
  });
  await scenario("L independent private state and complete service resource cleanup", async () => {
    assert.deepEqual(await f.privateState(), privateExpected); assert.equal(invalidFrames, 0); assert.equal(browserErrors, 0);
    assert((report.deliveryMs as number[]).every(ms => ms < 1000), "Normal first presentation exceeded the controlled one-second target.");
    assert(maximumPhysicalConnectionsPerPage <= 1, "Group notifications opened an additional physical socket.");
    await f.stopRealtime(); const state = f.service(); assert.equal(state.io.sockets.sockets.size, 0); assert.equal(state.io.engine.clientsCount, 0);
    const group = state.notifications.group.diagnostics();
    for (const key of ["pending", "retained", "authorities", "ownerIndex", "viewerIndex", "roomIndex", "securityAccounts", "securitySessions", "securityRooms", "securityMemberships"] as const) assert.equal(group[key], 0, `Notification cleanup retained ${key}.`);
    for (const key of ["timer", "dedupeTimer", "authorityTimer", "active"] as const) assert.equal(group[key], false, `Notification cleanup retained ${key}.`);
    assert.equal(group.stopped, true); report.groupNotificationCleanup = group;
    report.shutdown = f.shutdownMeasurements; report.nativeVisibility = native.getDiagnostics(); report.maximumPhysicalConnectionsPerPage = maximumPhysicalConnectionsPerPage; report.browserErrors = browserErrors;
    assert.equal((await request(profile, `/api/chat-rooms/${proofRoom}/notifications`)).status(), 404);
  });
  const output = resolve(process.env.CHAT_NOTIFICATIONS_BROWSER_OUTPUT ?? "dist/chat-notifications-browser/result.json");
  assert(output.startsWith(resolve("dist") + (process.platform === "win32" ? "\\" : "/")), "Notification browser evidence must remain below ignored dist.");
  await mkdir(dirname(output), { recursive: true }); report.state = "PASS";
  await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" }); console.log("Sanitised group notification browser evidence:", JSON.stringify(report));
});
