import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createRoomModerationPublisher } from "../realtime/src/notifications/room-moderation";
import { createRoomNotificationPublisher } from "../realtime/src/notifications/room-notifications";
import { isRoomMessageModerated, isRoomModerationChanged, isRoomNotificationWithdrawn } from "../shared/realtime/room-moderation-events";
import { validateDatabaseRealtimeEvent } from "../shared/realtime/database-events";
import type { DatabaseRealtimeEvent } from "../shared/realtime/database-event-types";
import type { RoomModerationInvestigatorTarget, RoomModerationTarget } from "../realtime/src/notifications/room-moderation-store";
import type { RoomNotificationTarget } from "../realtime/src/notifications/room-group-store";
const room = randomUUID(), message = randomUUID();
const envelope = () => ({ version: 1 as const, eventId: randomUUID(), occurredAt: new Date().toISOString() });
const moderated = (): Extract<DatabaseRealtimeEvent, { type: "chat.room.message_moderated" }> => ({ ...envelope(), type: "chat.room.message_moderated", roomId: room, messageId: message, revision: "1", removed: true });
const changed = (): DatabaseRealtimeEvent => ({ ...envelope(), type: "chat.moderation.case_changed", roomId: room, caseId: message, protected: false, wasProtected: false });
const target = (userId: string): RoomModerationTarget => ({ userId, role: "student", sessionIds: ["session-" + userId], roomId: room, messageId: message, revision: "1", removed: true, own: false, fence: "admission", expiresAt: Date.now() + 30000, ownerUserId: "owner" });
const investigatorTarget = (userId: string): RoomModerationInvestigatorTarget => ({ userId, reset: false, sessionIds: ["session-" + userId], expiresAt: Date.now() + 30000, roomIds: [room], caseIds: [message], ownerUserIds: ["owner"], authorUserIds: ["author"], authorMemberships: [JSON.stringify(["author", room])] });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
type DeliveryContext = { publish(view: object, epoch: number, send: () => boolean): boolean };

test("fresh SQL revisions progress through every current viewer and deduplicate the coalesced follow-up", { timeout: 2000 }, async () => {
  const users = Array.from({ length: 1001 }, (_, index) => `fresh-${index}`), scopes = new Map(users.map(user => [user, {}]));
  const started = deferred(), release = deferred(), followup = deferred(), releaseFollowup = deferred();
  const frames: string[] = []; let calls = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, now: () => 1000, connectedUsers: () => users, sessionIds: () => users.map(user => "session-" + user),
    targets: async (batch, viewers) => {
      assert.equal(batch.messages.length, 1);
      if (++calls === 1) { started.resolve(); await release.promise; }
      if (calls === 3) { followup.resolve(); await releaseFollowup.promise; }
      return { messages: viewers.map(user => ({ ...target(user), revision: "2" })), investigators: [] };
    }, emit(value, delivery?: DeliveryContext) {
      const send = () => { frames.push(value.userId + ":" + value.revision); return true; };
      if (delivery) delivery.publish(scopes.get(value.userId)!, 0, send); else send();
    }, investigator() {}, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); await started.promise;
    publisher.receive({ ...moderated(), revision: "2", removed: false }); release.resolve();
    await followup.promise;
    assert.equal(frames.length, 1001, "A newer signal discarded fresh SQL routing, including the final account's later chunk.");
    assert(frames.includes("fresh-0:2") && frames.includes("fresh-500:2") && frames.includes("fresh-1000:2"));
    releaseFollowup.resolve();
    for (let turn = 0; publisher.diagnostics().completed < 2 && turn < 1000; turn++) await setImmediate();
    assert.equal(publisher.diagnostics().completed, 2);
    assert.equal(frames.length, 1001, "The coalesced same-revision follow-up emitted duplicate frames to unchanged scopes.");
  } finally { release.resolve(); releaseFollowup.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().active, false); assert.equal(publisher.diagnostics().timer, false); assert.equal(publisher.diagnostics().fenceEntries, 0);
});

test("adjacent bigint moderation revisions reject obsolete SQL without rounding", { timeout: 2000 }, async () => {
  const started = deferred(), release = deferred(), next = deferred(), releaseNext = deferred(), frames: string[] = [], scope = {};
  let calls = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, now: () => 1000, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => { if (++calls === 1) { started.resolve(); await release.promise; } else { next.resolve(); await releaseNext.promise; } return { messages: [{ ...target("viewer"), revision: calls === 1 ? "9007199254740992" : "9007199254740993" }], investigators: [] }; },
    emit(value, delivery?: DeliveryContext) { const send = () => { frames.push(value.revision); return true; }; if (delivery) delivery.publish(scope, 0, send); else send(); },
    investigator() {}, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive({ ...moderated(), revision: "9007199254740992" }); await started.promise;
    publisher.receive({ ...moderated(), revision: "9007199254740993" }); release.resolve(); await next.promise;
    assert.deepEqual(frames, []); releaseNext.resolve();
    for (let turn = 0; publisher.diagnostics().completed < 2 && turn < 1000; turn++) await setImmediate();
    assert.deepEqual(frames, ["9007199254740993"]);
  } finally { release.resolve(); releaseNext.resolve(); await publisher.stop(); }
});

test("SQL-ahead jobs retain exact scope coverage until late notification confirmation", { timeout: 2000 }, async () => {
  const scopes: object[] = [{}], frames: object[] = []; let calls = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, now: () => 1000, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => ({ messages: [{ ...target("viewer"), revision: ++calls === 2 ? "2" : "3" }], investigators: [] }),
    emit(_value, delivery?: DeliveryContext) { for (const scope of scopes) { const send = () => { frames.push(scope); return true; }; if (delivery) delivery.publish(scope, 0, send); else send(); } },
    investigator() {}, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated());
    for (let turn = 0; publisher.diagnostics().completed < 1 && turn < 1000; turn++) await setImmediate();
    assert.equal(frames.length, 1); assert.equal(publisher.diagnostics().deliveryJobs, 1); assert.equal(publisher.diagnostics().deliveryCells, 1);
    publisher.receive({ ...moderated(), revision: "2" });
    for (let turn = 0; publisher.diagnostics().completed < 2 && turn < 1000; turn++) await setImmediate();
    assert.equal(frames.length, 1, "An older SQL response undid a newer already-authoritative SQL floor.");
    const replacement = {}; scopes.push(replacement);
    publisher.receive({ ...moderated(), revision: "3" });
    for (let turn = 0; publisher.diagnostics().completed < 3 && turn < 1000; turn++) await setImmediate();
    assert.deepEqual(frames, [scopes[0], replacement], "Late PG confirmation duplicated an old view or omitted a new view.");
    assert.equal(publisher.diagnostics().deliveryJobs, 0); assert.equal(publisher.diagnostics().deliveryCells, 0);
  } finally { await publisher.stop(); }
});

test("coalesced current revisions reach replacement views and new sessions without repeating unchanged scopes", { timeout: 2000 }, async () => {
  const started = deferred(), release = deferred(), frames: string[] = [];
  const users = ["viewer"], sessions = ["session-viewer"];
  let scopes = [{ key: {}, label: "old-a", user: "viewer", session: "session-viewer" }, { key: {}, label: "unchanged", user: "viewer", session: "session-viewer" }], replaced = false, calls = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, now: () => 1000, connectedUsers: () => [...users], sessionIds: () => [...sessions],
    targets: async (_batch, viewers) => { if (++calls === 1) { started.resolve(); await release.promise; } return { messages: viewers.map(user => ({ ...target(user), revision: "2", sessionIds: user === "viewer" ? [...sessions].filter(id => id !== "session-late") : ["session-late"] })), investigators: [] }; },
    emit(value, delivery?: DeliveryContext) {
      for (const scope of [...scopes]) if (scope.user === value.userId && value.sessionIds.includes(scope.session)) { const send = () => { frames.push(scope.label); return true; }; if (delivery) delivery.publish(scope.key, 0, send); else send(); }
      if (!replaced) {
        replaced = true; scopes = [scopes[1], { key: {}, label: "replacement", user: "viewer", session: "session-viewer" }, { key: {}, label: "new-session", user: "viewer", session: "session-second" }, { key: {}, label: "new-user", user: "late", session: "session-late" }];
        users.push("late"); sessions.push("session-second", "session-late"); publisher.receive({ ...moderated(), revision: "2" });
      }
    }, investigator() {}, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); await started.promise; publisher.receive({ ...moderated(), revision: "2" }); release.resolve();
    for (let turn = 0; (publisher.diagnostics().completed < 2 || publisher.diagnostics().active || publisher.diagnostics().pending) && turn < 1000; turn++) await setImmediate();
    assert.deepEqual([...frames].sort(), ["old-a", "unchanged", "replacement", "new-session", "new-user"].sort());
    assert.equal(publisher.diagnostics().deliveryJobs, 0); assert.equal(publisher.diagnostics().deliveryCells, 0);
  } finally { release.resolve(); await publisher.stop(); }
});

test("newer revisions during yielded publication preserve current progress and independent authority fences", { timeout: 2000 }, async () => {
  const users = Array.from({ length: 120 }, (_, index) => `yield-${index}`), scopes = new Map(users.map(user => [user, {}])), frames: { user: string; revision: string }[] = [];
  let calls = 0, updated = false;
  const publisher = createRoomModerationPublisher({ delayMs: 0, now: () => 1000, connectedUsers: () => users, sessionIds: () => users.map(user => "session-" + user),
    targets: async batch => { if (!batch.messages.length) return { messages: [], investigators: [] }; const revision = ++calls === 1 ? "1" : "2"; return { messages: users.filter(user => calls === 1 || user !== "yield-70").map(user => ({ ...target(user), revision, expiresAt: user === "yield-90" ? 900 : 30000 })), investigators: [] }; },
    emit(value, delivery?: DeliveryContext) {
      const send = () => { frames.push({ user: value.userId, revision: value.revision }); return true; };
      if (delivery) delivery.publish(scopes.get(value.userId)!, 0, send); else send();
      if (!updated && frames.length === 50) { updated = true; publisher.receive({ ...moderated(), revision: "2" }); publisher.receive({ ...envelope(), type: "chat.room.membership_changed", roomId: room, userId: "yield-70" }); }
    }, investigator() {}, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated());
    for (let turn = 0; (publisher.diagnostics().completed < 2 || publisher.diagnostics().active || publisher.diagnostics().pending) && turn < 1000; turn++) await setImmediate();
    assert.equal(frames.filter(frame => frame.revision === "1").length, 50);
    assert.equal(frames.filter(frame => frame.revision === "2").length, 118);
    assert(!frames.some(frame => frame.user === "yield-70" || frame.user === "yield-90"));
    assert.equal(new Set(frames.map(frame => frame.user + ":" + frame.revision)).size, frames.length);
    assert.equal(publisher.diagnostics().deliveryJobs, 0); assert.equal(publisher.diagnostics().deliveryCells, 0);
  } finally { await publisher.stop(); }
});

test("moderation contracts reject evidence fields, hidden identifiers, extra fields and noncanonical revisions", () => {
  const valid = { version: 1, roomId: room, subscriptionId: randomUUID(), messageId: message, revision: "1", removed: true };
  assert(isRoomMessageModerated(valid)); assert(!isRoomMessageModerated({ ...valid, body: "Sensitive" })); assert(!isRoomMessageModerated({ ...valid, reporterIdentityId: randomUUID() }));
  for (const revision of ["0", "01", "+1", "9223372036854775808", 1]) assert(!isRoomMessageModerated({ ...valid, revision }));
  assert(isRoomNotificationWithdrawn({ version: 1, roomId: room, messageId: message })); assert(!isRoomNotificationWithdrawn({ version: 1, roomId: room, messageId: message, removed: true }));
  assert(isRoomModerationChanged({ version: 1, reset: false })); assert(!isRoomModerationChanged({ version: 1, reportCount: 1 }));
  assert(validateDatabaseRealtimeEvent(moderated())); assert(!validateDatabaseRealtimeEvent({ ...moderated(), reason: "protected" }));
  const withdrawn = { ...envelope(), type: "chat.moderation.investigator_withdrawn", userId: "opaque-viewer" };
  assert(validateDatabaseRealtimeEvent(withdrawn));
  for (const extra of [{ caseId: message }, { body: "Protected" }, { reporterIdentityId: randomUUID() }, { roomId: room }]) assert(!validateDatabaseRealtimeEvent({ ...withdrawn, ...extra }));
  assert(!validateDatabaseRealtimeEvent({ ...withdrawn, userId: "" }));
});

test("continuous ordinary case churn preserves a yielded 1000-viewer content publication", { timeout: 5000 }, async () => {
  const users = Array.from({ length: 1000 }, (_, i) => `viewer-${i}`), delivered = new Set<string>(), done = deferred();
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => users, sessionIds: () => users.map(user => "session-" + user),
    targets: async batch => { await setImmediate(); return { messages: batch.messages.length ? users.map(target) : [], investigators: [] }; },
    emit(value) { delivered.add(value.userId); if (delivered.size % 10 === 0) for (let n = 0; n < 30; n++) publisher.receive(changed()); if (delivered.size === 1000) done.resolve(); },
    investigator() {}, recover() { assert.fail("Legitimate bounded churn overflowed."); }, onError() { assert.fail(); } });
  try { publisher.receive(moderated()); await done.promise; assert(delivered.has("viewer-0") && delivered.has("viewer-500") && delivered.has("viewer-999")); assert.equal(delivered.size, 1000); assert(publisher.diagnostics().maximumPending <= 2); }
  finally { await publisher.stop(); }
  assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().timer, false); assert.equal(publisher.diagnostics().active, false); assert.equal(publisher.diagnostics().fenceEntries, 0);
});

test("all content recipients progress before a slow protected queue lookup can finish", { timeout: 5000 }, async () => {
  const users = Array.from({ length: 1001 }, (_, i) => `viewer-${i}`), delivered = new Set<string>(), hints = new Set<string>();
  const metadataStarted = deferred(), release = deferred(), done = deferred(), lookups: { content: number; metadata: number }[] = [];
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => users, sessionIds: () => users.map(user => "session-" + user),
    targets: async (batch, viewers) => {
      lookups.push({ content: batch.messages.length, metadata: batch.cases.length });
      const messages = batch.messages.length ? viewers.map(target) : [], investigators = batch.cases.length ? viewers.map(investigatorTarget) : [];
      if (batch.cases.length) { metadataStarted.resolve(); await release.promise; }
      return { messages, investigators };
    }, emit(value) { delivered.add(value.userId); }, investigator(user) { hints.add(user); if (hints.size === users.length) done.resolve(); },
    recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); publisher.receive(changed()); await metadataStarted.promise;
    assert.equal(delivered.size, users.length, "Investigator metadata blocked otherwise authorised content invalidations.");
    assert(delivered.has(users[0]) && delivered.has(users[500]) && delivered.has(users[1000])); assert.equal(hints.size, 0);
    release.resolve(); await done.promise;
    for (let turn = 0; !publisher.diagnostics().completed && turn < 1000; turn++) await setImmediate();
    assert.equal(publisher.diagnostics().completed, 1);
    assert.deepEqual(lookups, [{ content: 1, metadata: 0 }, { content: 1, metadata: 0 }, { content: 0, metadata: 1 }, { content: 0, metadata: 1 }]);
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().active, false); assert.equal(publisher.diagnostics().timer, false); assert.equal(publisher.diagnostics().fenceEntries, 0);
});

test("ordinary case churn preserves all 1000 investigator hints and coalesces each viewer once", { timeout: 5000 }, async () => {
  const users = Array.from({ length: 1000 }, (_, i) => `investigator-${i}`), delivered = new Set<string>(), done = deferred();
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => users, sessionIds: () => users.map(user => "session-" + user),
    targets: async () => { await setImmediate(); return { messages: [], investigators: users.map(investigatorTarget) }; },
    emit() {}, investigator(user, reset, sessions) { assert.equal(reset, false); assert.deepEqual(sessions, ["session-" + user]); delivered.add(user); for (let n = 0; n < 10; n++) publisher.receive(changed()); if (delivered.size === users.length) done.resolve(); },
    recover() { assert.fail("Bounded ordinary case churn overflowed."); }, onError() { assert.fail(); } });
  try { publisher.receive(changed()); await done.promise; assert.equal(delivered.size, 1000); assert(delivered.has(users[0]) && delivered.has(users[500]) && delivered.has(users[999])); assert(publisher.diagnostics().maximumPending <= 1); }
  finally { await publisher.stop(); }
  assert.equal(publisher.diagnostics().fenceEntries, 0); assert.equal(publisher.diagnostics().pending, 0);
});

for (const kind of ["user", "owner", "author", "author-membership", "session", "membership", "room", "protected", "reporter", "unrelated"] as const) test(`yielded investigator lookup fences ${kind} changes with exact dependencies`, { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred(), emitted: unknown[] = [];
  let pass = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => { if (++pass === 1) { started.resolve(); await release.promise; return { messages: [], investigators: [investigatorTarget("viewer")] }; } return { messages: [], investigators: [] }; },
    emit() {}, investigator(userId, reset, sessions) { emitted.push({ userId, reset, sessions }); }, recover() {}, onError() { assert.fail(); } });
  try {
    publisher.receive(changed()); await started.promise;
    const event: DatabaseRealtimeEvent = kind === "user" || kind === "owner" || kind === "author" || kind === "unrelated" ? { ...envelope(), type: "user.access_changed", userId: kind === "owner" ? "owner" : kind === "author" ? "author" : kind === "unrelated" ? "unrelated" : "viewer" }
      : kind === "session" ? { ...envelope(), type: "session.revoked", sessionId: "session-viewer" }
      : kind === "membership" ? { ...envelope(), type: "chat.room.membership_changed", roomId: room, userId: "viewer" }
      : kind === "author-membership" ? { ...envelope(), type: "chat.room.membership_changed", roomId: room, userId: "author" }
      : kind === "room" ? { ...envelope(), type: "chat.room.access_changed", roomId: room }
      : kind === "reporter" ? { ...envelope(), type: "chat.moderation.investigator_withdrawn", userId: "viewer" }
      : { ...envelope(), type: "chat.moderation.case_changed", roomId: room, caseId: message, protected: true, wasProtected: false };
    publisher.receive(event); release.resolve();
    for (let turn = 0; !publisher.diagnostics().completed && turn < 1000; turn++) await setImmediate();
    assert(publisher.diagnostics().completed > 0, "The lookup did not finish before shutdown.");
    assert.deepEqual(emitted, kind === "unrelated" ? [{ userId: "viewer", reset: false, sessions: ["session-viewer"] }] : []);
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().fenceEntries, 0);
});

test("a reporting conflict withdraws only that investigator cache while safe content and unrelated viewers progress", { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred(), done = deferred(), delivered: string[] = [], hints: unknown[] = [];
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer", "unrelated"], sessionIds: () => ["session-viewer", "session-unrelated"],
    targets: async batch => {
      if (batch.messages.length) { started.resolve(); await release.promise; return { messages: [target("viewer"), target("unrelated")], investigators: [] }; }
      if (batch.cases.length) return { messages: [], investigators: [investigatorTarget("viewer"), investigatorTarget("unrelated")] };
      assert.deepEqual(batch.withdrawnUsers, ["viewer"]);
      return { messages: [], investigators: [{ ...investigatorTarget("viewer"), reset: true, roomIds: [], caseIds: [], ownerUserIds: [], authorUserIds: [], authorMemberships: [] }] };
    }, emit(value) { delivered.push(value.userId); }, investigator(userId, reset, sessions) { hints.push({ userId, reset, sessions }); if (reset) done.resolve(); }, recover() { assert.fail(); }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); publisher.receive(changed()); await started.promise;
    for (let n = 0; n < 10; n++) publisher.receive({ ...envelope(), type: "chat.moderation.investigator_withdrawn", userId: "viewer" });
    assert.equal(publisher.diagnostics().pending, 1, "Repeated own withdrawals must coalesce into one follow-up.");
    release.resolve(); await done.promise;
    assert.deepEqual(delivered, ["viewer", "unrelated"]);
    assert.deepEqual(hints, [{ userId: "unrelated", reset: false, sessions: ["session-unrelated"] }, { userId: "viewer", reset: true, sessions: ["session-viewer"] }]);
    assert(publisher.diagnostics().maximumPending <= 2);
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().fenceEntries, 0);
});

test("session revocation preserves another exact investigator session and never adds a newly connected one", { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred(), done = deferred(), delivered: string[][] = [];
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer", "other-session"],
    targets: async () => { started.resolve(); await release.promise; return { messages: [], investigators: [{ ...investigatorTarget("viewer"), sessionIds: ["session-viewer", "other-session"] }] }; },
    emit() {}, investigator(_userId, _reset, sessions) { delivered.push([...sessions]); done.resolve(); }, recover() {}, onError() { assert.fail(); } });
  try { publisher.receive(changed()); await started.promise; publisher.receive({ ...envelope(), type: "session.revoked", sessionId: "session-viewer" }); release.resolve(); await done.promise; assert.deepEqual(delivered, [["other-session"]]); }
  finally { release.resolve(); await publisher.stop(); }
});

test("security-fence capacity overload recovers once and never emits held stale content", { timeout: 2000 }, async () => {
  const started = deferred(), release = deferred(), emitted: string[] = [];
  let recoveries = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => { started.resolve(); await release.promise; return { messages: [target("viewer")], investigators: [] }; },
    emit(value) { emitted.push(value.userId); }, investigator() {}, recover() { recoveries++; }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); await started.promise;
    for (let index = 0; index < 513; index++) publisher.receive({ ...envelope(), type: "session.revoked", sessionId: `unrelated-session-${index}` });
    assert.equal(publisher.diagnostics().pending, 0, "Session-only invalidation must not manufacture queued activity.");
    assert.equal(recoveries, 1, "The first distinct fence overflow must immediately request authoritative recovery.");
    assert.equal(publisher.diagnostics().overflows, 1);
    assert(publisher.diagnostics().fenceEntries <= 512);
    for (let index = 513; index < 1026; index++) publisher.receive({ ...envelope(), type: "session.revoked", sessionId: `unrelated-session-${index}` });
    assert.equal(recoveries, 1, "An already invalidated pass must coalesce further recovery requests.");
    assert.equal(publisher.diagnostics().overflows, 1); assert.equal(publisher.diagnostics().pending, 0);
    release.resolve();
    for (let turn = 0; publisher.diagnostics().active && turn < 1000; turn++) await setImmediate();
    assert.equal(publisher.diagnostics().active, false);
    assert.deepEqual(emitted, [], "An overflowed authority snapshot emitted stale content routing.");
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().fenceEntries, 0); assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().timer, false); assert.equal(publisher.diagnostics().active, false);
});

test("duplicate marks at the 512-entry fence bound preserve safe publication", { timeout: 2000 }, async () => {
  const started = deferred(), release = deferred(), emitted: string[] = [];
  let recoveries = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => { started.resolve(); await release.promise; return { messages: [target("viewer")], investigators: [] }; },
    emit(value) { emitted.push(value.userId); }, investigator() {}, recover() { recoveries++; }, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); await started.promise;
    for (let index = 0; index < 512; index++) publisher.receive({ ...envelope(), type: "session.revoked", sessionId: `unrelated-session-${index}` });
    assert.equal(publisher.diagnostics().fenceEntries, 512);
    for (let index = 0; index < 100; index++) publisher.receive({ ...envelope(), type: "session.revoked", sessionId: `unrelated-session-${index}` });
    assert.equal(publisher.diagnostics().fenceEntries, 512); assert.equal(publisher.diagnostics().pending, 0);
    assert.equal(recoveries, 0); assert.equal(publisher.diagnostics().overflows, 0);
    release.resolve();
    for (let turn = 0; publisher.diagnostics().active && turn < 1000; turn++) await setImmediate();
    assert.equal(publisher.diagnostics().active, false);
    assert.deepEqual(emitted, ["viewer"], "Duplicate unrelated security signals starved an eligible content recipient.");
    assert.equal(publisher.diagnostics().completed, 1);
  } finally { release.resolve(); await publisher.stop(); }
  assert.equal(publisher.diagnostics().fenceEntries, 0); assert.equal(publisher.diagnostics().pending, 0); assert.equal(publisher.diagnostics().timer, false); assert.equal(publisher.diagnostics().active, false);
});

for (const kind of ["user", "owner", "session", "membership", "room", "newer"] as const) test(`yielded moderation lookup fences ${kind} changes before emitting stale routing`, { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred(), emitted: RoomModerationTarget[] = [];
  let pass = 0;
  const publisher = createRoomModerationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], sessionIds: () => ["session-viewer"],
    targets: async () => { if (++pass === 1) { started.resolve(); await release.promise; return { messages: [target("viewer")], investigators: [] }; } return { messages: [], investigators: [] }; },
    emit(value) { emitted.push(value); }, investigator() {}, recover() {}, onError() { assert.fail(); } });
  try {
    publisher.receive(moderated()); await started.promise;
    const event: DatabaseRealtimeEvent = kind === "user" || kind === "owner" ? { ...envelope(), type: "user.access_changed", userId: kind === "owner" ? "owner" : "viewer" }
      : kind === "session" ? { ...envelope(), type: "session.revoked", sessionId: "session-viewer" }
      : kind === "membership" ? { ...envelope(), type: "chat.room.membership_changed", roomId: room, userId: "viewer" }
      : kind === "room" ? { ...envelope(), type: "chat.room.access_changed", roomId: room } : { ...envelope(), type: "chat.room.message_moderated", roomId: room, messageId: message, revision: "2", removed: false };
    publisher.receive(event); release.resolve();
    // Observe the released publication finishing while the service is running.
    // Shutdown must not be the reason a stale target was suppressed.
    for (let turn = 0; !publisher.diagnostics().completed && turn < 1000; turn++) await setImmediate();
    assert(publisher.diagnostics().completed > 0, "The lookup did not finish before shutdown.");
    assert.deepEqual(emitted, []);
  } finally { release.resolve(); await publisher.stop(); }
});

test("a removal captured during an alert lookup suppresses only that message and retains actual published session evidence", { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred(), done = deferred(), other = randomUUID(), emitted: string[] = [];
  const notification = (id: string): RoomNotificationTarget => ({ userId: "viewer", sessionIds: ["session-viewer", "new-session"], committedAt: Date.now(), payload: { version: 1, roomId: room, messageId: id, sequence: id === message ? "1" : "2", roomName: null, sound: false, issuedAt: Date.now(), expiresAt: Date.now() + 6000, authorityExpiresAt: Date.now() + 30000 } });
  const publisher = createRoomNotificationPublisher({ delayMs: 0, connectedUsers: () => ["viewer"], recipients: async () => { started.resolve(); await release.promise; return [notification(message), notification(other)]; },
    emit(_user, payload) { emitted.push(payload.messageId); done.resolve(); return ["session-viewer"]; }, reset() {}, onError() { assert.fail(); } });
  try {
    publisher.receive({ ...envelope(), type: "chat.room.message_created", roomId: room, messageId: message });
    publisher.receive({ ...envelope(), type: "chat.room.message_created", roomId: room, messageId: other }); await started.promise;
    publisher.receive(moderated()); release.resolve(); await done.promise; assert.deepEqual(emitted, [other]);
    assert.deepEqual(publisher.withdrawSessions("viewer", room, message), []); assert.deepEqual(publisher.withdrawSessions("viewer", room, other), ["session-viewer"]); assert.deepEqual(publisher.withdrawSessions("viewer", room, other), []);
  } finally { release.resolve(); await publisher.stop(); }
});
