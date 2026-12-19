import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { Page, Request as BrowserRequest } from "playwright-core";
import { createAccountPrivacyRepository } from "../../src/lib/account-privacy/repository.js";
import { createMessagingRepository } from "../../src/lib/messaging/repository.js";
import { getMessagingActorIdentity } from "../../src/lib/messaging/actor.js";
import { isRoomTypingChanged, type RoomTypingChanged } from "../../shared/realtime/room-typing-events.js";
import { accountPrivacyVersionHeader, isAccountPrivacyV4 } from "../../shared/account-privacy.js";
import { liveRoomBrowserFixture } from "./chat-live-browser-fixture.js";
import { honourTutorRetryAfter, untilTutor } from "./chat-tutor-browser-fixture.js";
import { verifyTypingWorkloads } from "./chat-typing-browser-performance.js";

const history = (page: Page) => page.getByRole("region", { name: "Room message history", exact: true });
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const indicator = (page: Page) => page.getByRole("status", { name: "Room typing activity", exact: true });
type Account = "tutor" | "student" | "guardian";
export type TypingBrowserReads = { history: number; participants: number; sockets: number; active: Set<BrowserRequest> };

test("TS-CHAT-011 real room typing: explicit consent, viewer privacy, source lifecycle and controlled cohorts", { timeout: 420_000 }, async t => {
  const f = await liveRoomBrowserFixture(t), room = f.messageRooms.shared;
  const privacy = createAccountPrivacyRepository(f.pool), messaging = createMessagingRepository(f.pool);
  const signed = { tutor: await f.signIn("tutor"), student: await f.signIn("student"), guardian: await f.signIn("guardian") };
  const pages = Object.values(signed).map(value => value.page), reads = new Map<Page, TypingBrowserReads>(), typingFrames = new Map<Page, RoomTypingChanged>();
  const observe = (page: Page) => {
    if (reads.has(page)) return;
    const state: TypingBrowserReads = { history: 0, participants: 0, sockets: 0, active: new Set() }; reads.set(page, state);
    page.on("websocket", socket => {
      const generation = ++state.sockets; typingFrames.delete(page);
      socket.on("framereceived", frame => {
        if (generation !== state.sockets || typeof frame.payload !== "string" || !frame.payload.startsWith("42[")) return;
        try {
          const value: unknown = JSON.parse(frame.payload.slice(2));
          if (Array.isArray(value) && value[0] === "chat:room:typing-changed" && isRoomTypingChanged(value[1])) typingFrames.set(page, value[1]);
        } catch { /* Non-typing protocol frames never become readiness proof. */ }
      });
    });
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/chat-rooms\/[^/]+\/messages(?:\/authority|\/reconcile)?$/.test(path) && (request.method() !== "POST" || /\/(?:authority|reconcile)$/.test(path))) {
        state.history++; state.active.add(request);
      }
      if (path.endsWith("/participants")) state.participants++;
    });
    page.on("requestfinished", request => state.active.delete(request));
    page.on("requestfailed", request => state.active.delete(request));
  };
  pages.forEach(observe);
  const settle = () => untilTutor(() => {
    const typing = f.service().rooms.getTypingDiagnostics(), occupancy = f.service().rooms.getOccupancyDiagnostics();
    return typing.pending === 0 && typing.active === 0 && occupancy.active === 0 && occupancy.pending === 0 && pages.every(page => reads.get(page)!.active.size === 0);
  }, "Owned typing/authority/history work did not settle.");
  const shown = async (page: Page, text: string) => untilTutor(async () => (await indicator(page).textContent() ?? "").includes(text), "The authorised browser typing label did not appear.");
  const empty = async (page: Page) => untilTutor(async () => (await indicator(page).textContent() ?? "").trim() === "", "Stale browser typing information was retained.");
  const open = async (page: Page, roomId = room.id) => {
    const oldSource = typingFrames.get(page)?.subscriptionId; typingFrames.delete(page);
    await page.bringToFront(); await page.goto(`${f.web.origin}/chat-rooms/${roomId}/chat`);
    await history(page).waitFor(); await page.getByText("Live updates connected", { exact: true }).waitFor();
    await indicator(page).waitFor({ state: "attached" });
    await untilTutor(() => { const value = typingFrames.get(page); return value?.roomId === roomId && value.subscriptionId !== oldSource; }, "The current browser view did not receive its fresh typing scope.");
  };
  const publishReady = (key: Account, roomId = room.id) => untilTutor(() => {
    const summary = typingFrames.get(signed[key].page);
    return summary?.roomId === roomId && summary.canPublish === true;
  }, "Room typing did not obtain confirmed current posting authority and both consents.");
  const save = async (key: Account, patch: { shareRoomTyping?: boolean; shareRoomPresence?: boolean }) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await privacy.getV4(f.members[key].actor);
      const response = await signed[key].context.request.patch(`${f.web.origin}/api/account/privacy`, {
        headers: { Origin: f.web.origin, "X-Account-Privacy-Version": "4" }, data: { ...patch, version: current.version },
      });
      if (response.status() === 429) { await honourTutorRetryAfter(response); continue; }
      assert.equal(response.status(), 200); return;
    }
    throw new Error("The authenticated privacy request exhausted its observed retry deadline budget.");
  };
  const assertWire = (value: unknown) => {
    assert(isRoomTypingChanged(value));
    const text = JSON.stringify(value);
    for (const member of Object.values(f.members)) for (const hidden of [member.userId, member.identityId, member.email]) assert(!text.includes(hidden));
    for (const field of ["userId", "identityId", "participantId", "sessionId", "socketId", "body", "draft", "hiddenCount", "lastSeen"]) assert(!Object.hasOwn(value, field));
    assert(value.displayNames.length <= 3);
  };
  const scenario = async (name: string, run: () => Promise<void>) => {
    let failed: unknown;
    await t.test(name, async () => { try { await run(); } catch (error) {
      failed = error;
      console.log("Sanitised typing failure state:", JSON.stringify({ typing: f.service().rooms.getTypingDiagnostics(), summaries: ["tutor", "student", "guardian"].map(key => {
        const summary = f.typingProjections.get(f.members[key as Account].userId);
        return { account: key, received: !!summary, canPublish: summary?.canPublish, labels: summary?.displayNames.length, additionalCount: summary?.additionalCount, expired: summary ? summary.validUntil <= Date.now() : null };
      }) }));
      await f.diagnose("typing").catch(() => undefined); throw error;
    } });
    if (failed) throw failed;
  };
  const labels = { tutor: "Rowan Chat Tutor", student: "Alex Chat Student", guardian: "Jamie Chat Guardian" };
  const privateBefore = await f.privateState();

  await scenario("historical visibility is retained without opting users into typing", async () => {
    for (const key of ["tutor", "student", "guardian"] as const) {
      const before = await privacy.getV4(f.members[key].actor); assert.equal(before.shareRoomTyping, false);
      await save(key, { shareRoomPresence: true });
      const after = await privacy.getV4(f.members[key].actor); assert.equal(after.shareRoomPresence, true); assert.equal(after.shareRoomTyping, false);
    }
    await signed.student.page.goto(`${f.web.origin}/account#privacy-settings`);
    const checkbox = signed.student.page.getByRole("checkbox", { name: /Show when I.m typing in chat rooms/ });
    await checkbox.waitFor(); await untilTutor(async () => !await checkbox.isDisabled(), "The explicit typing consent UI did not become available.");
    assert.equal(await checkbox.isChecked(), false);
    const saved = signed.student.page.waitForResponse(response => new URL(response.url()).pathname === "/api/account/privacy" && response.request().method() === "PATCH");
    await checkbox.click(); const response = await saved; assert.equal(response.status(), 200);
    assert.equal(await response.request().headerValue(accountPrivacyVersionHeader), "4");
    const confirmed: unknown = await response.json(); assert(isAccountPrivacyV4(confirmed)); assert.equal(confirmed.shareRoomTyping, true); assert.equal(confirmed.shareRoomPresence, true);
    assert.equal(confirmed.shareOnlinePresence, false); assert.equal(confirmed.sendReadReceipts, false);
    await untilTutor(async () => await checkbox.isChecked() && !await checkbox.isDisabled(), "Explicit typing consent did not reach the authoritative saved UI.");
    await save("student", { shareRoomTyping: false });
    for (const page of pages) await open(page);
    await composer(signed.tutor.page).fill("A fictional draft with no typing consent.");
    await settle(); for (const page of pages) await empty(page);
    for (const key of ["tutor", "student", "guardian"] as const) { await save(key, { shareRoomTyping: true }); await publishReady(key); }
    await settle(); for (const page of pages) await empty(page);
    await composer(signed.tutor.page).fill("");
  });
  await scenario("genuine keyboard/paste edits publish; focus/navigation/whitespace do not", async () => {
    const page = signed.tutor.page, before = f.service().rooms.getTypingDiagnostics().incoming;
    await composer(page).focus(); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Shift");
    await composer(page).fill("   "); await settle();
    assert.equal(f.service().rooms.getTypingDiagnostics().incoming, before);
    await composer(page).fill("Fictional pasted mathematical explanation.");
    await shown(signed.student.page, `${labels.tutor} is typing`); await shown(signed.guardian.page, `${labels.tutor} is typing`); await empty(page);
    assertWire(f.typingProjections.get(f.members.student.userId));
    await composer(page).fill(""); for (const receiver of pages) await empty(receiver);
    await composer(page).focus(); await page.keyboard.insertText("Keyboard composition");
    await shown(signed.student.page, `${labels.tutor} is typing`);
    await empty(signed.student.page); // Observe the production inactivity deadline, not a fixed readiness sleep.
    assert.equal(await composer(page).inputValue(), "Keyboard composition");
  });
  await scenario("simultaneous participants use correct wording and never see their own account", async () => {
    await composer(signed.tutor.page).fill("A fresh tutor edit."); await shown(signed.guardian.page, labels.tutor);
    await composer(signed.student.page).fill("A fresh student edit.");
    await shown(signed.guardian.page, "are typing");
    const text = await indicator(signed.guardian.page).textContent(); assert(text?.includes(labels.tutor) && text.includes(labels.student));
    await shown(signed.tutor.page, `${labels.student} is typing`); await shown(signed.student.page, `${labels.tutor} is typing`);
    assert(!(await indicator(signed.tutor.page).textContent())?.includes(labels.tutor));
    for (const page of pages) await composer(page).fill(""); for (const page of pages) await empty(page);
  });
  await scenario("mixed starts and stops preserve other typing, drafts and real message delivery", async () => {
    const body = "A real fictional message during mixed participant typing.";
    const draft = "An independent student draft stays intact during other participants' stops.";
    await composer(signed.tutor.page).fill(body);
    await composer(signed.student.page).fill(draft);
    await shown(signed.guardian.page, "are typing");
    for (let cycle = 0; cycle < 2; cycle++) {
      await composer(signed.guardian.page).fill(`A genuine alternating guardian edit ${cycle}.`);
      await shown(signed.student.page, labels.guardian);
      await composer(signed.guardian.page).fill("");
      await shown(signed.student.page, `${labels.tutor} is typing`);
      assert(!(await indicator(signed.student.page).textContent())?.includes(labels.guardian));
    }
    const response = signed.tutor.page.waitForResponse(value => new URL(value.url()).pathname === `/api/chat-rooms/${room.id}/messages` && value.request().method() === "POST");
    await signed.tutor.page.getByRole("button", { name: "Send message", exact: true }).click();
    assert.equal((await response).status(), 200);
    await shown(signed.guardian.page, `${labels.student} is typing`);
    assert(!(await indicator(signed.guardian.page).textContent())?.includes(labels.tutor));
    assert.equal(await composer(signed.student.page).inputValue(), draft);
    for (const page of pages) await untilTutor(async () => await history(page).getByText(body, { exact: true }).count() === 1, "Mixed typing interrupted or duplicated a committed message.");
    for (const page of pages) await composer(page).fill("");
    for (const page of pages) await empty(page);
  });
  await scenario("sending stops typing and delivers once; failed sending retains its draft", async () => {
    const page = signed.tutor.page, body = "A real fictional lesson message with supplementary typing.";
    await composer(page).fill(body); await shown(signed.student.page, labels.tutor);
    const response = page.waitForResponse(value => new URL(value.url()).pathname === `/api/chat-rooms/${room.id}/messages` && value.request().method() === "POST");
    await page.getByRole("button", { name: "Send message", exact: true }).click(); assert.equal((await response).status(), 200);
    for (const receiver of pages) { await empty(receiver); await untilTutor(async () => await history(receiver).getByText(body, { exact: true }).count() === 1, "The real message was missing or duplicated."); }
    const draft = "Keep this rejected fictional draft.";
    await page.route(`**/api/chat-rooms/${room.id}/messages`, route => route.request().method() === "POST" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Temporarily unavailable" }) }) : route.continue());
    try {
      await composer(page).fill(draft); await shown(signed.student.page, labels.tutor);
      await page.getByRole("button", { name: "Send message", exact: true }).click(); await empty(signed.student.page);
      await page.getByRole("group", { name: "Unconfirmed messages", exact: true }).waitFor();
      await page.getByRole("button", { name: "Retry message", exact: true }).waitFor();
      assert.equal(await composer(page).inputValue(), draft);
    } finally { await page.unroute(`**/api/chat-rooms/${room.id}/messages`); }
    await composer(page).fill("");
  });
  await scenario("consent withdrawal conceals typing while normal sending remains available", async () => {
    const page = signed.student.page; await composer(page).fill("A current student edit."); await shown(signed.guardian.page, labels.student);
    await save("student", { shareRoomTyping: false }); await empty(signed.guardian.page);
    await untilTutor(() => f.typingProjections.get(f.members.student.userId)?.canPublish === false, "Typing consent withdrawal did not revoke publication.");
    const baseline = f.typingOutgoing.get(f.members.guardian.userId) ?? 0;
    await composer(page).fill("Hidden composition still belongs to its author."); await settle(); await empty(signed.guardian.page);
    assert.equal(f.typingOutgoing.get(f.members.guardian.userId) ?? 0, baseline, "A non-sharing edit changed another viewer's typing metadata.");
    const body = "Sending remains available with typing disclosure disabled.";
    await composer(page).fill(body);
    const response = page.waitForResponse(value => new URL(value.url()).pathname === `/api/chat-rooms/${room.id}/messages` && value.request().method() === "POST");
    await page.getByRole("button", { name: "Send message", exact: true }).click(); assert.equal((await response).status(), 200);
    await history(signed.guardian.page).getByText(body, { exact: true }).waitFor();
    await save("student", { shareRoomTyping: true }); await publishReady("student"); await empty(signed.guardian.page);
    await save("student", { shareRoomPresence: false });
    await untilTutor(() => f.typingProjections.get(f.members.student.userId)?.canPublish === false, "Room presence withdrawal did not prevent typing.");
    await composer(page).fill("A fresh edit with presence sharing disabled."); await settle(); await empty(signed.guardian.page);
    await save("student", { shareRoomPresence: true }); await publishReady("student"); await empty(signed.guardian.page); await composer(page).fill("");
  });
  await scenario("bilateral blocks conceal activity and unblocking does not replay it", async () => {
    const beforeBlockFrames = new Map(["student", "guardian"].map(key => [key as Account, typingFrames.get(signed[key as Account].page)]));
    await messaging.blockUser(f.members.student.actor, f.members.guardian.userId);
    try {
      await untilTutor(async () => {
        for (const [key, previous] of beforeBlockFrames) {
          const value = typingFrames.get(signed[key].page);
          if (!value || !value.canPublish || previous && value.subscriptionId === previous.subscriptionId && BigInt(value.revision) <= BigInt(previous.revision)
            || !await signed[key].page.evaluate(() => {
              const field = document.querySelector<HTMLTextAreaElement>("#room-message");
              return !!field && field.getClientRects().length > 0 && !field.matches(":disabled") && !field.readOnly && !field.closest("[hidden],[inert],[aria-hidden='true']");
            })) return false;
        }
        return true;
      }, "Blocked members did not finish their fresh browser authority confirmation.");
      await settle();
      await composer(signed.student.page).fill("A new fictional edit after the block.");
      await shown(signed.tutor.page, labels.student); await empty(signed.guardian.page);
      const before = f.typingOutgoing.get(f.members.guardian.userId) ?? 0;
      await composer(signed.student.page).fill(""); await empty(signed.tutor.page); await settle();
      assert.equal(f.typingOutgoing.get(f.members.guardian.userId) ?? 0, before, "Blocked stop activity changed a viewer's metadata.");
      await composer(signed.guardian.page).fill("A fresh fictional guardian edit."); await shown(signed.tutor.page, labels.guardian); await empty(signed.student.page);
    } finally { await messaging.unblockUser(f.members.student.actor, f.members.guardian.userId); }
    await settle(); for (const page of pages) await empty(page);
    for (const page of pages) await composer(page).fill("");
  });
  await scenario("a second tab counts once; navigation removes sources and restored drafts stay silent", async () => {
    const tab = await signed.student.context.newPage(); f.observe(tab); observe(tab);
    try {
      await open(tab);
      await untilTutor(() => { const summary = typingFrames.get(tab); return summary?.roomId === room.id && summary.canPublish; }, "The new tab did not obtain its own confirmed typing authority.");
      await composer(tab).fill("A second-tab draft."); await shown(signed.guardian.page, `${labels.student} is typing`);
      await composer(signed.student.page).fill("A first-tab draft.");
      await untilTutor(() => {
        const summary = f.typingProjections.get(f.members.guardian.userId);
        return summary?.displayNames.filter(name => name === labels.student).length === 1 && summary.additionalCount === 0;
      }, "Multiple tabs duplicated an account's typing presentation.");
      await empty(tab); await empty(signed.student.page);
      await tab.close();
      await signed.student.page.goto(`${f.web.origin}/chat-rooms`); await empty(signed.guardian.page);
      await open(signed.student.page); await publishReady("student"); await empty(signed.guardian.page);
    } finally { if (!tab.isClosed()) await tab.close(); }
    await settle();
  });
  await scenario("lost stop expires and reconnection never restores typing from a draft", async () => {
    const peer = await f.connectPeer(getMessagingActorIdentity(f.members.tutor.actor));
    try {
      const source = await f.subscribe(peer, room.id);
      peer.emit("chat:room:occupancy-visibility", { ...source, visible: true });
      await untilTutor(() => f.service().rooms.getOccupancyDiagnostics().active === 0 && f.service().rooms.getOccupancyDiagnostics().pending === 0, "Peer authority did not settle.");
      await untilTutor(() => f.typingProjections.get(f.members.tutor.userId)?.subscriptionId === source.subscriptionId, "Peer did not obtain a current typing grant.");
      peer.emit("chat:room:typing-start", { version: 1, ...source });
      await shown(signed.guardian.page, labels.tutor); await empty(signed.guardian.page);
      assert.equal(peer.connected, true, "Server expiry must be demonstrated without disconnect cleanup.");
    } finally { peer.disconnect(); }
    await composer(signed.tutor.page).fill("A draft kept through realtime reconnection."); await shown(signed.guardian.page, labels.tutor);
    await f.stopRealtime(); await empty(signed.guardian.page); await f.startRealtime();
    for (const page of pages) await page.getByText("Live updates connected", { exact: true }).waitFor();
    await publishReady("tutor"); for (const page of pages) await empty(page);
    assert.equal(await composer(signed.tutor.page).inputValue(), "A draft kept through realtime reconnection.");
    await composer(signed.tutor.page).fill("");
  });
  await scenario("typing preserves desktop/mobile layout, focus, timeline and participant controls", async () => {
    const page = signed.guardian.page;
    await composer(page).fill("An unchanged mobile draft.");
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 }); await composer(page).focus();
      const top = await history(page).evaluate(node => node.scrollTop), draft = await composer(page).inputValue();
      await composer(signed.tutor.page).fill(`A new layout edit ${width}.`); await shown(page, labels.tutor);
      assert.equal(await composer(page).inputValue(), draft);
      assert.equal(await composer(page).evaluate(node => node === document.activeElement), true);
      assert(Math.abs(await history(page).evaluate(node => node.scrollTop) - top) <= 4);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      const trigger = page.getByRole("button", { name: /^\d+ online$/, exact: true }); await trigger.click();
      await page.getByRole("list", { name: "People currently sharing room presence", exact: true }).waitFor();
      await f.screenshot(page, `typing-width-${width}`, false);
      if (width < 1280) await page.keyboard.press("Escape"); else await page.getByRole("button", { name: "Close people online", exact: true }).click();
    }
    await composer(signed.tutor.page).fill(""); await empty(page); await composer(page).fill("");
  });
  const workloads = await verifyTypingWorkloads({ fixture: f, pages, open, reads, privacy, assertWire, typingFrames });
  await scenario("permission revocation removes all protected typing and releases owned resources", async () => {
    for (const page of pages) await open(page, f.messageRooms.revocation.id);
    await publishReady("tutor", f.messageRooms.revocation.id); await publishReady("student", f.messageRooms.revocation.id);
    await composer(signed.tutor.page).fill("A protected typing draft before revocation."); await shown(signed.student.page, labels.tutor);
    const member = await f.member(f.messageRooms.revocation.id); assert(member);
    await f.repository.changeMembership(f.members.tutor.actor, { roomId: f.messageRooms.revocation.id, userId: f.members.student.userId, expectedGeneration: member.membershipGeneration, expectedVersion: member.version, membershipStatus: "removed" });
    await signed.student.page.getByRole("heading", { name: "Room chat unavailable", exact: true }).waitFor();
    assert.equal(await signed.student.page.locator("#room-message").count(), 0, "Confirmed revocation retained the protected composer.");
    assert.equal(await signed.student.page.locator('[aria-label="Room message history"]').count(), 0, "Confirmed revocation retained protected history.");
    assert.equal(await signed.student.page.locator('[aria-label="Room typing activity"]').count(), 0, "Confirmed revocation retained the typing region.");
    assert.equal(await signed.student.page.getByText(labels.tutor + " is typing", { exact: false }).count(), 0);
    for (const page of pages) await page.goto(`${f.web.origin}/dashboard`);
    await untilTutor(() => f.service().rooms.getDiagnostics().subscriptions === 0 && f.service().rooms.getTypingDiagnostics().sources === 0, "Leaving rooms retained typing sources or subscriptions.");
    await f.stopRealtime();
    const typing = f.service().rooms.getTypingDiagnostics();
    for (const key of ["sources", "accountViews", "accounts", "rooms", "accountIndexes", "roomWorkIndexes", "expiryEntries", "timerCount", "immediateCount", "pending", "active"] as const) {
      assert.equal(typing[key], 0, `Shutdown retained typing ${key}.`);
    }
    const last = f.shutdownMeasurements.at(-1); assert(last?.completed); assert.equal(last.after.sockets, 0); assert.equal(last.after.transports, 0);
    // Account creation and deliberate block/unblock controls legitimately add
    // private recovery hints. Healthy typing-only windows compare the full
    // private snapshot in the workload helper; final stable records still must
    // match exactly, excluding only that setup/control recovery-journal count.
    const stablePrivate = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== "sync"));
    assert.deepEqual(stablePrivate(await f.privateState()), stablePrivate(privateBefore));
    assert.equal(f.wire.cookieFree, true); assert.equal(f.wire.minimalEvents, true);
    assert.equal(f.diagnostics.pageErrors, 0);
    await writeFile(resolve(f.screenshots, "typing-measurements.json"), JSON.stringify({ scope: "controlled-local-not-production-capacity", workloads, shutdown: f.shutdownMeasurements, finalTyping: typing }, null, 2) + "\n");
    console.log("Sanitised group typing measurements:", JSON.stringify({ workloads, shutdown: f.shutdownMeasurements, finalTyping: typing }));
  });
});
