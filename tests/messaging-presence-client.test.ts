import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPresenceActivity } from "../src/lib/presence/client/activity.js";
import { createPresenceState } from "../src/lib/presence/client/presence-state.js";
import { createPresenceSubscriptions } from "../src/lib/presence/client/subscriptions.js";
import { createPresenceClientController } from "../src/lib/presence/client/controller.js";
import { createPrivacyClient } from "../src/lib/presence/client/privacy-api.js";
import type { PresencePublication } from "../src/lib/realtime/client.js";
import type { PresenceSnapshot, PresenceSubscribe } from "../shared/realtime/presence-events.js";
import { clientFixture, ManualClock } from "./realtime-client-helpers.js";

const conversationId = randomUUID(), secondId = randomUUID(), subscriptionId = randomUUID();
const snapshot = (options: Partial<PresenceSnapshot> = {}): PresenceSnapshot => ({ version: 1, subscriptionId, sequence: "1", conversations: [{ conversationId, participantIds: ["fictional-tutor"] }], participants: [{ participantId: "fictional-tutor", status: "online" }], ...options });

test("activity is opt-in, minimal and bounded to one ordinary signal per60 seconds of genuine input", async () => {
  const clock = new ManualClock(); const sent: unknown[] = [];
  const activity = createPresenceActivity({ activity: () => { sent.push({ version: 1 }); return true; }, visibility: (visible) => { sent.push({ version: 1, visible }); return true; } }, clock.now);
  activity.input(); assert.deepEqual(sent, []);
  activity.configure({ enabled: true, visible: true }); activity.input();
  for (let count = 0; count < 10_000; count++) activity.input();
  assert.deepEqual(sent, [{ version: 1, visible: true }, { version: 1 }]);
  await clock.advance(59_999); activity.input(); assert.equal(sent.length, 2);
  await clock.advance(1); activity.input(); assert.equal(sent.length, 3);
  await clock.advance(300_000); assert.equal(sent.length, 3); assert.equal(clock.timerCount, 0);
});

test("visibility has its own signal, hidden/offline input is discarded and returning never queues prior activity", () => {
  const clock = new ManualClock(); const sent: string[] = [];
  const activity = createPresenceActivity({ activity: () => { sent.push("activity"); return true; }, visibility: (visible) => { sent.push(String(visible)); return true; } }, clock.now);
  activity.configure({ enabled: true, visible: true }); activity.input();
  activity.configure({ enabled: true, visible: false }); activity.input();
  activity.configure({ enabled: true, visible: true }); assert.deepEqual(sent, ["true", "activity", "false", "true"]);
  activity.configure({ enabled: false, visible: true }); activity.input();
  assert.equal(sent.length, 4); activity.dispose(); assert.equal(clock.timerCount, 0);
});

test("presence requires a current conversation-specific grant and never treats unknown as Offline", () => {
  const state = createPresenceState(new ManualClock()); state.replace(subscriptionId, [conversationId, secondId]);
  assert.equal(state.status(conversationId, "fictional-tutor"), null);
  state.receive(snapshot());
  assert.equal(state.status(conversationId, "fictional-tutor"), "online");
  assert.equal(state.status(secondId, "fictional-tutor"), null);
  assert.equal(state.status(conversationId, "unknown-person"), null);
});

test("current matching snapshots renew unchanged statuses before120 seconds without a display transition", async () => {
  const clock = new ManualClock(); const state = createPresenceState(clock); state.replace(subscriptionId, [conversationId]); state.receive(snapshot());
  const before = state.getSnapshot(); await clock.advance(75_000); state.receive(snapshot({ sequence: "2" }));
  assert.equal(state.getSnapshot(), before); await clock.advance(119_999); assert.equal(state.status(conversationId, "fictional-tutor"), "online");
  await clock.advance(1); assert.equal(state.status(conversationId, "fictional-tutor"), null); assert.equal(clock.timerCount, 0);
});

test("removal and local policy invalidation cannot be undone by changes without a fresh grant", () => {
  const state = createPresenceState(new ManualClock()); state.replace(subscriptionId, [conversationId]); state.receive(snapshot());
  state.receive({ version: 1, subscriptionId, sequence: "2", participantIds: ["fictional-tutor"] });
  state.receive({ version: 1, subscriptionId, sequence: "3", participantId: "fictional-tutor", status: "online" });
  assert.equal(state.status(conversationId, "fictional-tutor"), null);
  state.receive(snapshot({ sequence: "4" })); assert.equal(state.status(conversationId, "fictional-tutor"), "online");
  state.revoke(conversationId); state.receive({ version: 1, subscriptionId, sequence: "5", participantId: "fictional-tutor", status: "away" });
  assert.equal(state.status(conversationId, "fictional-tutor"), null);
});

test("subscription replacement fences old snapshots while preserving only still-watched grants", () => {
  const state = createPresenceState(new ManualClock()); state.replace(subscriptionId, [conversationId]); state.receive(snapshot());
  const next = randomUUID(); state.replace(next, [secondId]);
  state.receive(snapshot({ sequence: "9007199254740993" })); assert.equal(state.status(conversationId, "fictional-tutor"), null);
  state.receive(snapshot({ subscriptionId: next, conversations: [{ conversationId: secondId, participantIds: ["fictional-tutor"] }] }));
  assert.equal(state.status(secondId, "fictional-tutor"), "online");
});

test("malformed and out-of-order payloads do not replace confirmed presence, using bigint ordering", () => {
  const state = createPresenceState(new ManualClock()); state.replace(subscriptionId, [conversationId]); state.receive(snapshot({ sequence: "9007199254740993" }));
  for (const value of [snapshot({ sequence: "2" }), { ...snapshot(), hiddenReason: "private" }, { ...snapshot(), sequence: "01" }, snapshot({ conversations: [{ conversationId: secondId, participantIds: ["fictional-tutor"] }] })]) state.receive(value);
  assert.equal(state.status(conversationId, "fictional-tutor"), "online");
  state.receive({ version: 1, subscriptionId, sequence: "9007199254740994", participantId: "fictional-tutor", status: "away" });
  assert.equal(state.status(conversationId, "fictional-tutor"), "away");
});

test("subscription bursts coalesce and the selected first ID survives the50-conversation cap", async () => {
  const clock = new ManualClock(); const sent: PresenceSubscribe[] = [];
  const subscriptions = createPresenceSubscriptions((value) => { sent.push(value); return true; }, { clock });
  subscriptions.setConnected(true);
  const ids = [conversationId, ...Array.from({ length: 300 }, () => randomUUID())];
  for (let count = 0; count < 100; count++) subscriptions.watch([conversationId, ...ids.slice(count + 1)]);
  await clock.advance(200); assert.equal(sent.length, 1); assert.equal(sent[0].conversationIds[0], conversationId); assert.equal(sent[0].conversationIds.length, 50);
  subscriptions.receive({ ...snapshot(), subscriptionId: sent[0].subscriptionId });
  assert.equal(clock.timerCount, 1, "Only the status freshness timer remains after the snapshot.");
  subscriptions.dispose(); assert.equal(clock.timerCount, 0);
});

test("initial snapshot recovery is finite, has one timer and does not poll healthy subscriptions", async () => {
  const clock = new ManualClock(); const sent: PresenceSubscribe[] = [];
  const subscriptions = createPresenceSubscriptions((value) => { sent.push(value); return true; }, { clock });
  subscriptions.watch([conversationId]); subscriptions.setConnected(true);
  await clock.advance(120_000); assert.equal(sent.length, 4); assert.equal(clock.timerCount, 0);
  assert.equal(new Set(sent.map((value) => value.subscriptionId)).size, 4);
  await clock.advance(300_000); assert.equal(sent.length, 4);
  subscriptions.refresh(); await clock.advance(200); assert.equal(sent.length, 5);
  subscriptions.receive(snapshot({ subscriptionId: sent.at(-1)!.subscriptionId }));
  await clock.advance(75_000); assert.equal(sent.length, 5); subscriptions.dispose();
});

test("disconnection erases current presence and reconnect reestablishes current intent with a fresh ID", async () => {
  const clock = new ManualClock(); const sent: PresenceSubscribe[] = [];
  const subscriptions = createPresenceSubscriptions((value) => { sent.push(value); return true; }, { clock });
  subscriptions.watch([conversationId]); subscriptions.setConnected(true); subscriptions.receive(snapshot({ subscriptionId: sent[0].subscriptionId }));
  subscriptions.setConnected(false); assert.equal(subscriptions.state.status(conversationId, "fictional-tutor"), null);
  subscriptions.watch([secondId]); await clock.advance(60_000); assert.equal(sent.length, 1);
  subscriptions.setConnected(true); assert.equal(sent.length, 2); assert.notEqual(sent[1].subscriptionId, sent[0].subscriptionId);
  assert.deepEqual(sent[1].conversationIds, [secondId]); subscriptions.dispose();
});

test("own authority expires independently without falsely changing the saved preference", async () => {
  const clock = new ManualClock(); const sent: PresencePublication[] = [];
  const controller = createPresenceClientController({ userId: "me", sessionId: "session" }, (value) => { sent.push(value); return true; }, { clock });
  controller.start(); controller.connect(true); controller.visibility(true);
  assert.equal(controller.isSharing(), false); controller.input(); assert.equal(sent.length, 0);
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" });
  assert.equal(controller.isSharing(), true); controller.input(); assert.equal(sent.length, 2);
  await clock.advance(120_000); assert.equal(controller.isSharing(), false); assert.equal(controller.getPreferenceSnapshot().verified, false);
  assert.equal(controller.getPreference()?.shareOnlinePresence, true); controller.input(); assert.equal(sent.length, 2);
  controller.dispose(); assert.equal(clock.timerCount, 0);
});

test("authoritative own renewals do not advertise activity and stale HTTP/preferences cannot restore opt-out", async () => {
  const clock = new ManualClock(); const sent: PresencePublication[] = [];
  const controller = createPresenceClientController({ userId: "me", sessionId: "session" }, (value) => { sent.push(value); return true; }, { clock });
  controller.start(); controller.connect(true); controller.visibility(true);
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" });
  const revision = controller.getPreferenceRevision(); await clock.advance(75_000);
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" }); assert.equal(sent.length, 1);
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: false, preferenceVersion: "2" });
  assert.equal(controller.confirmHttpPreference({ eligible: true, shareOnlinePresence: true, version: "1" }, revision), false);
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" }); assert.equal(controller.isSharing(), false);
  controller.dispose(); assert.equal(clock.timerCount, 0);
});

test("suspension clears owned state and stale callbacks cannot republish or recreate watches", () => {
  const clock = new ManualClock(); const sent: PresencePublication[] = [];
  const controller = createPresenceClientController({ userId: "me", sessionId: "session" }, (value) => { sent.push(value); return true; }, { clock });
  controller.start(); controller.connect(true); controller.visibility(true); controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "1" });
  controller.suspend(); const count = sent.length;
  controller.ownPreference({ version: 1, eligible: true, shareOnlinePresence: true, preferenceVersion: "2" }); controller.input(); controller.watch({}, [conversationId]);
  assert.equal(controller.getPreference(), null); assert.equal(controller.matchesUser("me"), false); assert.equal(sent.length, count); assert.equal(clock.timerCount, 0);
  controller.dispose();
});

test("private HTTP uses current session hints, strict DTO and versioned PATCH without automatic writes", async (t) => {
  const seen: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, options: RequestInit) => { assert.equal(path, "/api/account/privacy"); seen.push(options); return Response.json({ eligible: true, shareOnlinePresence: false, version: "0" }); });
  const api = createPrivacyClient({ userId: "me", sessionId: "session" }); await api.get(); await api.save(false, "0");
  assert.equal(seen[0].credentials, "same-origin"); assert.equal(seen[0].cache, "no-store"); assert.equal(new Headers(seen[0].headers).get("X-Messaging-Expected-User"), "me");
  assert.deepEqual(JSON.parse(seen[1].body as string), { shareOnlinePresence: false, version: "0" }); assert.equal(seen.length, 2);
});

test("private HTTP cancellation and malformed replies fail safely, respecting429 peraction deadlines", async (t) => {
  const controller = new AbortController(); controller.abort(); let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(null, { status: 429, headers: { "retry-after": "600" } }); });
  const api = createPrivacyClient({ userId: "me", sessionId: "session" }); await assert.rejects(api.get(controller.signal), { name: "AbortError" }); assert.equal(calls, 0);
  await assert.rejects(api.get(), (error: unknown) => !!error && typeof error === "object" && "status" in error && error.status === 429);
  await assert.rejects(api.get()); assert.equal(calls, 1);
  await assert.rejects(api.save(true, "0")); assert.equal(calls, 2);
  const malformed = createPrivacyClient({ userId: "me", sessionId: "session" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ eligible: false, shareOnlinePresence: true, version: "0" })); await assert.rejects(malformed.get());
});

test("narrow presence publication rejects disconnected or retired authentication scopes", async (t) => {
  const fixture = clientFixture(t); const port = await fixture.connect(); const events: PresencePublication[] = [];
  Object.assign(port, { publishPresence: (value: PresencePublication) => { events.push(value); return true; } });
  assert.equal(fixture.controller.publishPresence?.({ event: "presence:activity", payload: { version: 1 } }), true);
  fixture.controller.suspendForSignOut(); assert.equal(fixture.controller.publishPresence?.({ event: "presence:activity", payload: { version: 1 } }), false);
  assert.equal(events.length, 1);
});
