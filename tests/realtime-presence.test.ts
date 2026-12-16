import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPresenceManager, type PresenceClock, type PresencePayloads, type PresenceSource } from "../realtime/src/presence/presence-manager.js";
import type { PresencePermissionState } from "../realtime/src/notifications/messaging-store.js";
import { isPresenceActivity, isPresenceChanged, isPresencePreference, isPresenceRemoved, isPresenceSnapshot, isPresenceSubscribe, isPresenceVisibility, presenceTiming, type PresenceStatus } from "../shared/realtime/index.js";

const flush = async () => { for (let index = 0; index < 50; index++) await Promise.resolve(); };
class Clock implements PresenceClock {
  value = 0; next = 0; maximumTimers = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.value;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.next; this.timers.set(id, { at: this.value + delay, callback }); this.maximumTimers = Math.max(this.maximumTimers, this.timers.size); return id; };
  clearTimeout = (timer: ReturnType<typeof setTimeout> | number) => { this.timers.delete(Number(timer)); };
  async advance(ms: number) {
    const until = this.value + ms; let iterations = 0;
    for (;;) {
      const first = [...this.timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) break;
      assert(++iterations < 100_000, "The presence scheduler stopped making deadline progress.");
      this.value = first[1].at; this.timers.delete(first[0]); first[1].callback(); await flush();
    }
    this.value = until; await flush();
  }
}
type Sent = { socketId: string; event: keyof PresencePayloads; payload: PresencePayloads[keyof PresencePayloads] };
const subscribe = (...conversationIds: string[]) => ({ version: 1 as const, subscriptionId: randomUUID(), conversationIds });
const visibility = (visible: boolean) => ({ version: 1 as const, visible });
function harness(overrides: Partial<Parameters<typeof createPresenceManager>[0]> = {}) {
  const clock = new Clock(), sent: Sent[] = [], requests: { userId: string; sessionId: string; ids: readonly string[] }[] = [];
  const profiles = new Map<string, { eligible: boolean; share: boolean; version: string }>(), conversations = new Map<string, string[]>(), revoked = new Set<string>();
  const own = (userId: string) => profiles.get(userId) ?? { eligible: true, share: false, version: "0" };
  const lookup = async (ids: readonly string[], userId: string, sessionId: string): Promise<PresencePermissionState | null> => {
    requests.push({ userId, sessionId, ids }); if (revoked.has(sessionId)) return null;
    const preference = own(userId);
    const participants = ids.flatMap((conversationId) => {
      const members = conversations.get(conversationId); if (!members?.includes(userId)) return [];
      return members.filter((member) => member !== userId && own(member).eligible && own(member).share).map((member) => ({ conversationId, userId: member, preferenceVersion: own(member).version }));
    });
    const relationshipUserIds = [...new Set(ids.flatMap((id) => { const members = conversations.get(id); return members?.includes(userId) ? members.filter((member) => member !== userId) : []; }))];
    return { role: "student", sessionExpiresAt: 10_000_000, eligible: preference.eligible, shareOnlinePresence: preference.eligible && preference.share, preferenceVersion: preference.version, participants, relationshipUserIds };
  };
  const manager = createPresenceManager({ clock, wallNow: () => 0, isHealthy: () => true, lookup, emit: (socketId, event, payload) => sent.push({ socketId, event, payload }), ...overrides });
  const register = (socketId: string, userId = "alice", sessionId = `${userId}-session`, extra: Partial<PresenceSource> = {}) => manager.register({ socketId, userId, sessionId, role: "student", isCurrent: () => !revoked.has(sessionId), ...extra });
  const grant = (userId: string, share = true, eligible = true, version = "1") => profiles.set(userId, { share, eligible, version });
  const pair = async () => {
    const id = randomUUID(); conversations.set(id, ["alice", "viewer"]); grant("alice");
    const removeAlice = register("alice-socket"), removeViewer = register("viewer-socket", "viewer"); await flush();
    manager.visibility("alice-socket", visibility(true)); manager.subscribe("viewer-socket", subscribe(id)); await flush();
    return { id, removeAlice, removeViewer };
  };
  const status = (socketId: string, userId = "alice") => {
    const values = new Map<string, PresenceStatus>();
    for (const message of sent.filter((message) => message.socketId === socketId)) {
      if (message.event === "presence:snapshot" && isPresenceSnapshot(message.payload)) { values.clear(); for (const row of message.payload.participants) values.set(row.participantId, row.status); }
      if (message.event === "presence:changed" && isPresenceChanged(message.payload)) values.set(message.payload.participantId, message.payload.status);
      if (message.event === "presence:removed" && isPresenceRemoved(message.payload)) for (const id of message.payload.participantIds) values.delete(id);
    }
    return values.get(userId);
  };
  return { manager, clock, sent, requests, profiles, conversations, revoked, lookup, grant, register, pair, status };
}

test("presence contracts are exact, bounded and carry neither interaction contents nor hidden reasons", () => {
  const id = randomUUID(), packet = subscribe(id); assert(isPresenceSubscribe(packet)); assert(isPresenceSubscribe(subscribe()));
  for (const invalid of [null, [], {}, { ...packet, version: 2 }, { ...packet, userId: "arbitrary" }, { ...packet, conversationIds: [id, id] }, { ...packet, conversationIds: Array.from({ length: 51 }, () => randomUUID()) }, { ...packet, conversationIds: Array(1) }, { ...packet, subscriptionId: "old" }]) assert(!isPresenceSubscribe(invalid));
  assert(isPresenceActivity({ version: 1 })); assert(isPresenceVisibility(visibility(true)));
  for (const key of ["userId", "sessionId", "url", "timestamp", "key", "coordinates", "body", "role"]) { assert(!isPresenceActivity({ version: 1, [key]: "private" })); assert(!isPresenceVisibility({ ...visibility(true), [key]: "private" })); }
  const envelope = { version: 1 as const, subscriptionId: randomUUID(), sequence: "1" };
  assert(isPresenceSnapshot({ ...envelope, conversations: [{ conversationId: id, participantIds: ["alice"] }], participants: [{ participantId: "alice", status: "online" }] }));
  assert(!isPresenceSnapshot({ ...envelope, conversations: [], participants: [{ participantId: "alice", status: "online" }] }));
  assert(!isPresenceSnapshot({ ...envelope, conversations: [{ conversationId: id, participantIds: ["unknown"] }], participants: [] }));
  for (const sequence of ["0", "01", "9223372036854775808", 1]) assert(!isPresenceChanged({ ...envelope, sequence, participantId: "alice", status: "online" }));
  assert(isPresenceRemoved({ ...envelope, participantIds: ["alice"] }));
  assert(isPresencePreference({ version: 1, eligible: false, shareOnlinePresence: false, preferenceVersion: "0" }));
  assert(!isPresencePreference({ version: 1, eligible: false, shareOnlinePresence: true, preferenceVersion: "1" }));
  assert.equal(presenceTiming.inactivityMs, 300_000); assert.equal(presenceTiming.backgroundGraceMs, 30_000); assert.equal(presenceTiming.disconnectGraceMs, 15_000); assert.equal(presenceTiming.activityMs, 60_000); assert.equal(presenceTiming.freshnessMs, 120_000);
});

test("sharing defaults to no indicator and an authorised offline adult is distinguished from unknown or hidden", async () => {
  const h = harness(); const id = randomUUID(); h.conversations.set(id, ["alice", "viewer"]); h.register("viewer-socket", "viewer"); await flush();
  h.manager.subscribe("viewer-socket", subscribe(id)); await flush(); assert.equal(h.status("viewer-socket"), undefined);
  h.grant("alice"); h.manager.invalidateUser("alice"); await flush(); assert.equal(h.status("viewer-socket"), "offline");
  h.grant("alice", true, false, "2"); h.manager.invalidateUser("alice"); await flush(); assert.equal(h.status("viewer-socket"), undefined); h.manager.stop();
});

test("visible shared presence becomes Away at five minutes and genuine activity restores Online without SQL per input", async () => {
  const h = harness(); await h.pair(); assert.equal(h.status("viewer-socket"), "online");
  await h.clock.advance(299_999); assert.equal(h.status("viewer-socket"), "online");
  await h.clock.advance(1); assert.equal(h.status("viewer-socket"), "away");
  const before = h.requests.length; assert(h.manager.activity("alice-socket", { version: 1 }));
  assert.equal(h.status("viewer-socket"), "online");
  for (let index = 0; index < 1_000; index++) h.manager.activity("alice-socket", { version: 1 });
  assert.equal(h.requests.length, before); assert.equal(h.clock.maximumTimers, 1); h.manager.stop();
});

test("a hidden tab has a thirty-second grace and another active tab keeps the participant Online", async () => {
  const h = harness(); await h.pair(); h.register("second", "alice", "independent"); await flush(); h.manager.visibility("second", visibility(true));
  h.manager.visibility("alice-socket", visibility(false)); await h.clock.advance(30_000); assert.equal(h.status("viewer-socket"), "online");
  h.manager.visibility("second", visibility(false)); await h.clock.advance(29_999); assert.equal(h.status("viewer-socket"), "online");
  await h.clock.advance(1); assert.equal(h.status("viewer-socket"), "away");
  h.manager.visibility("second", visibility(true)); assert.equal(h.status("viewer-socket"), "online"); h.manager.stop();
});

test("unexpected final disconnect has bounded grace, reconnecting within it avoids an Offline transition", async () => {
  const h = harness(); const p = await h.pair(); p.removeAlice();
  assert.equal(h.status("viewer-socket"), "online"); await h.clock.advance(14_999); assert.equal(h.status("viewer-socket"), "online");
  h.register("new-device", "alice", "new-session"); await flush(); h.manager.visibility("new-device", visibility(true)); assert.equal(h.status("viewer-socket"), "online");
  await h.clock.advance(1); assert.equal(h.status("viewer-socket"), "online");
  assert(!h.sent.some((message) => isPresenceChanged(message.payload) && message.payload.status === "offline")); h.manager.stop();
});

test("a confirmed final disconnect does not apply grace and one remaining session remains Online", async () => {
  const h = harness(); const p = await h.pair(); const removeSecond = h.register("second", "alice", "independent"); await flush(); h.manager.visibility("second", visibility(true));
  p.removeAlice(false); assert.equal(h.status("viewer-socket"), "online"); removeSecond(false); assert.equal(h.status("viewer-socket"), "offline"); h.manager.stop();
});

test("the last unexpected connection becomes Offline exactly after grace while disabled presence stays absent", async () => {
  const h = harness(); const p = await h.pair(); p.removeAlice(); await h.clock.advance(15_000); assert.equal(h.status("viewer-socket"), "offline");
  h.grant("alice", false, true, "2"); h.manager.invalidateUser("alice"); await flush(); assert.equal(h.status("viewer-socket"), undefined); h.manager.stop();
});

test("confirmed logout after its transport has already closed cancels disconnect grace immediately", async () => {
  const h = harness(); const pair = await h.pair(); pair.removeAlice(); assert.equal(h.status("viewer-socket"), "online");
  h.revoked.add("alice-session"); h.manager.invalidateSession("alice-session");
  assert.equal(h.status("viewer-socket"), "offline"); await flush(); h.manager.stop();
});

test("a delayed expiry callback cannot resurrect expired owner activity through disconnect grace", async () => {
  const h = harness(); const pair = await h.pair();
  h.clock.value = 50_000; h.manager.subscribe("viewer-socket", subscribe(pair.id)); await flush();
  h.clock.value = 91_000; h.manager.visibility("alice-socket", visibility(false));
  assert.equal(h.status("viewer-socket"), undefined);
  pair.removeAlice(); assert.notEqual(h.status("viewer-socket"), "online"); h.manager.stop();
});

test("an untracked connection under optional-manager overload is unknown rather than falsely Offline", async () => {
  const h = harness({ hasConnections: (id) => id === "alice" }); const id = randomUUID(); h.conversations.set(id, ["alice", "viewer"]); h.grant("alice"); h.register("viewer-socket", "viewer"); await flush();
  h.manager.subscribe("viewer-socket", subscribe(id)); await flush(); assert.equal(h.status("viewer-socket"), undefined); h.manager.stop();
});

test("same-session duplicate tabs coalesce current permissions and a repeated participant has reference-counted grants", async () => {
  const h = harness(); const { id } = await h.pair(); const other = randomUUID(); h.conversations.set(other, ["alice", "viewer"]);
  h.manager.subscribe("viewer-socket", subscribe(id, other)); await flush(); assert.equal(h.manager.getDiagnostics().participants, 1); assert.equal(h.manager.getDiagnostics().subscriptions, 2);
  const snapshot = h.sent.filter((row) => row.socketId === "viewer-socket" && row.event === "presence:snapshot").at(-1)!.payload;
  assert(isPresenceSnapshot(snapshot)); assert.equal(snapshot.participants.length, 1); assert.equal(snapshot.conversations.length, 2);
  h.manager.subscribe("viewer-socket", subscribe(other)); await flush(); assert.equal(h.status("viewer-socket"), "online"); assert.equal(h.manager.getDiagnostics().participants, 1);
  h.manager.subscribe("viewer-socket", subscribe()); await flush(); assert.equal(h.manager.getDiagnostics().participants, 0); assert.equal(h.status("viewer-socket"), undefined);
  const before = h.manager.getDiagnostics().queries; h.register("same-one", "shared", "same-session"); h.register("same-two", "shared", "same-session"); await flush(); assert.equal(h.manager.getDiagnostics().queries - before, 1); h.manager.stop();
});

test("fresh periodic snapshots renew unchanged statuses and missed privacy notifications recover without permanent allow caching", async () => {
  const h = harness(); await h.pair(); const before = h.sent.filter((row) => row.event === "presence:snapshot").length;
  await h.clock.advance(75_000); assert(h.sent.filter((row) => row.event === "presence:snapshot").length > before); assert.equal(h.status("viewer-socket"), "online");
  h.grant("alice", false, true, "2"); // Deliberately omit the committed signal.
  await h.clock.advance(75_000); assert.equal(h.status("viewer-socket"), undefined); h.manager.stop();
});

test("known privacy opt-out removes current visibility synchronously and confirmed changes reach every owner device", async () => {
  const h = harness(); await h.pair(); h.register("second", "alice", "independent"); await flush();
  h.grant("alice", false, true, "2"); h.manager.invalidateUser("alice"); assert.equal(h.status("viewer-socket"), undefined); await flush();
  for (const id of ["alice-socket", "second"]) {
    const payload = h.sent.filter((row) => row.socketId === id && row.event === "presence:preference").at(-1)?.payload;
    assert(isPresencePreference(payload)); assert.equal(payload.shareOnlinePresence, false); assert.equal(payload.preferenceVersion, "2");
  }
  h.manager.stop();
});

test("consecutive committed user invalidations promptly revalidate every fenced owner lookup", async () => {
  const h = harness(); await h.pair();
  h.manager.invalidateUser("alice"); h.manager.invalidateUser("viewer"); await flush();
  assert.equal(h.status("viewer-socket"), "online"); h.manager.stop();
});

test("reversed independent-session decisions keep same-policy contributions but cannot restore a newer eligibility denial", async () => {
  for (const laterAllowed of [false, true]) {
    const resolvers: ((value: PresencePermissionState) => void)[] = [];
    const h = harness({ lookup: () => new Promise((resolve) => resolvers.push(resolve)) });
    h.register("old", "alice", "old-session"); h.register("new", "alice", "new-session"); await flush();
    const allowed: PresencePermissionState = { role: "student", eligible: true, shareOnlinePresence: true, preferenceVersion: "1", sessionExpiresAt: 10_000_000, participants: [], relationshipUserIds: [] };
    resolvers[1](laterAllowed ? allowed : { ...allowed, eligible: false, shareOnlinePresence: false }); await flush();
    resolvers[0](allowed); await flush();
    const restored = h.sent.some((packet) => packet.socketId === "old" && isPresencePreference(packet.payload) && packet.payload.eligible && packet.payload.shareOnlinePresence);
    assert.equal(restored, laterAllowed);
    h.manager.visibility("old", visibility(true)); assert.equal(h.manager.activity("old", { version: 1 }), laterAllowed);
    h.manager.stop();
  }
});

for (const mode of ["unsubscribe", "replace", "disconnect", "user", "conversation", "session", "shutdown"] as const) test(`obsolete metadata cannot restore presence after ${mode}`, async () => {
  const releases: { result: PresencePermissionState | null; resolve(result: PresencePermissionState | null): void }[] = [];
  const h = harness(); h.manager.stop();
  const manager = createPresenceManager({ clock: h.clock, wallNow: () => 0, isHealthy: () => true, emit: (socketId, event, payload) => h.sent.push({ socketId, event, payload }), lookup: async (...args) => {
    const result = await h.lookup(...args); return new Promise((resolve) => releases.push({ result, resolve }));
  } });
  const id = randomUUID(); h.grant("alice"); h.conversations.set(id, ["alice", "viewer"]);
  const remove = manager.register({ socketId: "viewer-socket", userId: "viewer", sessionId: "viewer-session", role: "student", isCurrent: () => true });
  manager.subscribe("viewer-socket", subscribe(id)); await flush(); const old = releases.slice();
  if (mode === "unsubscribe") manager.subscribe("viewer-socket", subscribe());
  else if (mode === "replace") manager.subscribe("viewer-socket", subscribe(randomUUID()));
  else if (mode === "disconnect") remove(false);
  else if (mode === "user") manager.invalidateUser("alice");
  else if (mode === "conversation") manager.invalidateConversation(id);
  else if (mode === "session") manager.invalidateSession("viewer-session");
  else manager.stop();
  for (const work of old) work.resolve(work.result); await flush();
  assert.equal(h.status("viewer-socket"), undefined); manager.stop(); for (const work of releases) work.resolve(null); await flush();
});

test("a permission service failure clears displayed state and recovery requires a fresh authoritative query", async () => {
  let failed = false; const h = harness(); h.manager.stop();
  const actual = createPresenceManager({ clock: h.clock, wallNow: () => 0, isHealthy: () => true, lookup: async (...args) => { if (failed) throw new Error("Never log private policy details"); return h.lookup(...args); }, emit: (socketId, event, payload) => h.sent.push({ socketId, event, payload }) });
  const id = randomUUID(); h.conversations.set(id, ["alice", "viewer"]); h.grant("alice");
  actual.register({ socketId: "viewer-socket", userId: "viewer", sessionId: "viewer", role: "student", isCurrent: () => true }); await flush(); actual.subscribe("viewer-socket", subscribe(id)); await flush(); assert.equal(h.status("viewer-socket"), "offline");
  failed = true; actual.invalidateConversation(id); await flush(); assert.equal(h.status("viewer-socket"), undefined);
  failed = false; actual.subscribe("viewer-socket", subscribe(id)); await flush(); assert.equal(h.status("viewer-socket"), "offline"); actual.stop();
});

test("malformed subscriptions and activity do not query SQL and unsubscribe bypasses an exhausted start budget", async () => {
  const h = harness(); const { id } = await h.pair(); const before = h.manager.getDiagnostics().queries;
  for (let index = 0; index < 1_000; index++) { h.manager.activity("alice-socket", { version: 1, body: "private" }); h.manager.subscribe("viewer-socket", { ...subscribe(id), userId: "arbitrary" }); }
  await flush(); assert.equal(h.manager.getDiagnostics().queries, before);
  for (let index = 0; index < 30; index++) { h.manager.subscribe("viewer-socket", subscribe(id)); await flush(); }
  const exhaustedQueries = h.manager.getDiagnostics().queries;
  assert(h.manager.subscribe("viewer-socket", subscribe())); await flush(); assert.equal(h.manager.getDiagnostics().subscriptions, 0); assert.equal(h.manager.getDiagnostics().participants, 0);
  for (let index = 0; index < 30; index++) { h.manager.subscribe("viewer-socket", subscribe()); await flush(); }
  assert.equal(h.manager.getDiagnostics().queries, exhaustedQueries); h.manager.stop();
});

test("physical lookups remain bounded after logical deadlines and stop releases all retained feature state", async () => {
  const releases: ((result: PresencePermissionState | null) => void)[] = [];
  const h = harness({ concurrency: 2, queueMax: 3, lookup: () => new Promise((resolve) => releases.push(resolve)) });
  for (let index = 0; index < 10; index++) h.register(`socket-${index}`, `user-${index}`, `session-${index}`);
  await flush(); assert.equal(h.manager.getDiagnostics().activeLookups, 2); assert.equal(h.manager.getDiagnostics().pending, 3);
  await h.clock.advance(2_200); assert.equal(h.manager.getDiagnostics().activeLookups, 2);
  await h.clock.advance(10_000); assert.equal(h.manager.getDiagnostics().queries, 2);
  h.manager.stop(); for (const release of releases) release(null); await flush(); const counts = h.manager.getDiagnostics();
  for (const key of ["sources", "accounts", "subscriptions", "participants", "activeLookups", "pending", "expiryEntries"] as const) assert.equal(counts[key], 0);
  assert.equal(counts.timerActive, false); assert.equal(h.clock.maximumTimers, 1);
});

test("registered sources, account records, watched conversations and participant edges all have independent hard bounds", async () => {
  const h = harness({ maxSources: 2, maxAccounts: 3, maxSubscriptions: 1, maxParticipants: 1 });
  const id = randomUUID(), other = randomUUID(); h.conversations.set(id, ["alice", "viewer", "guardian"]); h.conversations.set(other, ["alice", "viewer"]); h.grant("alice"); h.grant("guardian");
  h.register("viewer-socket", "viewer"); h.register("other-socket", "other"); h.register("overflow", "overflow"); await flush();
  h.manager.subscribe("viewer-socket", subscribe(id, other)); await flush(); const counts = h.manager.getDiagnostics();
  assert.equal(counts.sources, 2); assert(counts.accounts <= 3); assert.equal(counts.subscriptions, 1); assert.equal(counts.participants, 1); h.manager.stop();
});

test("notification unavailability suppresses existing information without issuing new metadata queries", async () => {
  let healthy = true; const h = harness({ isHealthy: () => healthy }); await h.pair();
  const before = h.manager.getDiagnostics().queries; healthy = false; h.manager.invalidateAll(); await flush();
  assert.equal(h.status("viewer-socket"), undefined); assert.equal(h.manager.getDiagnostics().queries, before); h.manager.stop();
});

test("unchanged participant metadata avoids quadratic audience scans while a real transition reaches every watcher", async () => {
  const h = harness(); h.grant("alice"); h.register("alice-socket"); await flush(); h.manager.visibility("alice-socket", visibility(true));
  for (let index = 0; index < 100; index++) {
    const userId = `viewer-${index}`, socketId = `viewer-socket-${index}`, id = randomUUID(); h.conversations.set(id, ["alice", userId]);
    h.register(socketId, userId); await flush(); h.manager.subscribe(socketId, subscribe(id)); await flush(); assert.equal(h.status(socketId), "online");
  }
  assert(h.manager.getDiagnostics().watcherVisits <= 100, "Unchanged audience work grew quadratically while viewers subscribed.");
  const before = h.manager.getDiagnostics().watcherVisits; h.manager.visibility("alice-socket", visibility(false)); await h.clock.advance(30_000);
  assert.equal(h.manager.getDiagnostics().watcherVisits - before, 100);
  for (let index = 0; index < 100; index++) assert.equal(h.status(`viewer-socket-${index}`), "away"); h.manager.stop();
});
