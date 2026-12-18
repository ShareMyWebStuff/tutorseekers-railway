import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessagingSyncResponse } from "../shared/messaging-sync.js";
import { createMessagingRecoveryController, type RecoveryClock, type RecoveryWork } from "../src/lib/messaging/client/messaging-recovery-controller.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";

async function flush() { for (let index = 0; index < 50; index++) await Promise.resolve(); }

test("receipt-only recovery waits for metadata application without refreshing unread counts", async () => {
  const time = clock(); const held = deferred<void>(); const cursors: (string | undefined)[] = [];
  let receiptPending = false; let counts = 0; let receiptApplications = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5,
    load: async (cursor) => {
      cursors.push(cursor);
      if (cursor === undefined) return head();
      if (receiptPending) { receiptPending = false; return { version: 2, nextCursor: "receipt-applied", hasMore: false, requiresFullSync: false, changes: [{ type: "receipts.changed", conversationId: "31000000-0000-4000-8000-000000000001" }] }; }
      return empty(cursor);
    }, counts: async () => { counts++; } });
  controller.registerWorkspace({ checkAccess() {}, async apply(work) {
    if (!work.full) { assert.deepEqual(work.changes.map((change) => change.type), ["receipts.changed"]); receiptApplications++; await held.promise; }
  } });
  controller.start(); await time.tick(150);
  assert.equal(counts, 1); receiptPending = true; controller.invalidate(); await time.tick(1000);
  assert.equal(receiptApplications, 1); assert.equal(counts, 1); assert(!cursors.includes("receipt-applied"));
  held.resolve(); await flush(); assert.equal(cursors.at(-1), "receipt-applied"); assert.equal(counts, 1);
  controller.stop(); assert.equal(time.timers.size, 0);
});
function deferred<Value>() { let resolve!: (value: Value) => void; let reject!: (error: unknown) => void; const promise = new Promise<Value>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
function clock() {
  let now = 1_000_000; let last = 0; const timers = new Map<number, { at: number; callback(): void }>();
  const value: RecoveryClock = { now: () => now, setTimeout(callback, delay) { const id = ++last; timers.set(id, { at: now + delay, callback }); return id; }, clearTimeout(id) { timers.delete(Number(id)); } };
  return { value, timers, async tick(milliseconds: number) { const target = now + milliseconds; for (;;) { const next = [...timers].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].callback(); await flush(); } now = target; await flush(); } };
}
const empty = (nextCursor: string): MessagingSyncResponse => ({ version: 1, nextCursor, hasMore: false, requiresFullSync: false, changes: [] });
const head = (cursor = "boundary"): MessagingSyncResponse => ({ ...empty(cursor), requiresFullSync: true });
const changed = (cursor: string, hasMore = false): MessagingSyncResponse => ({ ...empty(cursor), hasMore, changes: [{ type: "conversation.changed", conversationId: "00000000-0000-4000-8000-000000000001" }] });
const noop = async () => undefined;

test("initial boundary precedes snapshots and a second since-boundary read closes the initial race", async () => {
  const time = clock(); const order: string[] = []; const cursors: (string | undefined)[] = [];
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { cursors.push(cursor); order.push(cursor === undefined ? "boundary" : "since"); return cursor === undefined ? head() : cursors.length === 2 ? changed("after-intervening-write") : empty("caught-up"); }, counts: async () => { order.push("counts"); } });
  controller.registerWorkspace({ apply: async () => { order.push("workspace"); }, checkAccess() {} }); controller.start(); await time.tick(150);
  assert.deepEqual(cursors, [undefined, "boundary", "after-intervening-write"]);
  assert.deepEqual(order, ["boundary", "counts", "workspace", "since", "counts", "workspace", "since"]); assert.equal(controller.getSnapshot().boundaryReady, true); assert.equal(controller.getSnapshot().status, "idle"); controller.stop();
});

test("a held application never acknowledges or requests past that page", async () => {
  const time = clock(); const held = deferred<void>(); const cursors: (string | undefined)[] = []; let applications = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { cursors.push(cursor); return cursor === undefined ? head() : cursors.length === 2 ? changed("page-one", true) : empty("done"); }, counts: noop });
  controller.registerWorkspace({ apply: async () => { if (++applications === 2) await held.promise; }, checkAccess() {} }); controller.start(); await time.tick(150); assert.deepEqual(cursors, [undefined, "boundary"]); await time.tick(5000); assert.equal(cursors.length, 2);
  held.resolve(); await flush(); assert.deepEqual(cursors, [undefined, "boundary", "page-one"]); controller.stop();
});

test("a failed application retries its retained page and does not skip it", async () => {
  const time = clock(); const cursors: (string | undefined)[] = []; let applications = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { cursors.push(cursor); return cursor === undefined ? head() : cursors.length === 2 ? changed("page-one", true) : empty("done"); }, counts: noop });
  controller.registerWorkspace({ apply: async () => { if (++applications === 2) throw new MessagingClientError(503); }, checkAccess() {} }); controller.start(); await time.tick(150); assert.deepEqual(cursors, [undefined, "boundary"]); await time.tick(999); assert.equal(cursors.length, 2); await time.tick(1); assert.equal(applications, 3); assert.deepEqual(cursors, [undefined, "boundary", "page-one"]); controller.stop();
});

test("Dashboard checkpoints do not consume a late workspace's failed initial snapshot", async () => {
  const time = clock(); const cursors: (string | undefined)[] = []; let snapshots = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { cursors.push(cursor); return cursor === undefined ? head() : empty("dashboard-current"); }, counts: noop }); controller.start(); await time.tick(150);
  assert.deepEqual(cursors, [undefined, "boundary"]);
  controller.registerWorkspace({ apply: async (work) => { assert.equal(work.full, true); if (++snapshots === 1) throw new MessagingClientError(503); }, checkAccess() {} }); await time.tick(1000); assert.equal(snapshots, 1); await time.tick(1000); assert.equal(snapshots, 2); assert.equal(controller.getSnapshot().status, "idle"); assert.equal(cursors.at(-1), "dashboard-current"); controller.stop();
});

test("a client-forced workspace snapshot always reads since its captured empty-page boundary", async () => {
  const time = clock(); const cursors: (string | undefined)[] = []; let committed = false; let recovered = false;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { cursors.push(cursor); if (cursor === undefined) return head("dashboard-boundary"); if (committed && cursor === "dashboard-boundary") return changed("during-snapshot"); return empty(cursor); }, counts: noop }); controller.start(); await time.tick(150);
  controller.registerWorkspace({ apply: async (work) => { if (work.full) committed = true; else if (work.changes.length) recovered = true; }, checkAccess() {} }); await time.tick(1000);
  assert.equal(recovered, true, "A commit during the client-forced snapshot was left for a later external trigger"); assert.deepEqual(cursors.slice(-3), ["dashboard-boundary", "dashboard-boundary", "during-snapshot"]); controller.stop();
});

test("a consumer joining during an old held snapshot is included before page acknowledgement", async () => {
  const time = clock(); const held = deferred<void>(); const applied: string[] = []; const cursors: (string | undefined)[] = [];
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { cursors.push(cursor); return cursor === undefined ? head() : empty("done"); }, counts: noop });
  controller.registerWorkspace({ apply: async () => { applied.push("old"); await held.promise; }, checkAccess() {} }); controller.start(); await time.tick(150);
  controller.registerWorkspace({ apply: async () => { applied.push("new"); }, checkAccess() {} }); held.resolve(); await flush(); assert.equal(cursors.length, 1); await time.tick(1000); assert.deepEqual(applied, ["old", "new"]); assert.deepEqual(cursors, [undefined, "boundary"]); controller.stop();
});

test("normal empty integrity pages do no downstream work and retain the healthy 60–90 second schedule", async () => {
  const time = clock(); let loads = 0; let counts = 0; let snapshots = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { loads++; return cursor === undefined ? head() : empty("current"); }, counts: async () => { counts++; } }); controller.registerWorkspace({ apply: async () => { snapshots++; }, checkAccess() {} }); controller.start(); await time.tick(150); assert.equal(loads, 2); assert.equal(counts, 1); assert.equal(snapshots, 1);
  await time.tick(74_849); assert.equal(loads, 2); await time.tick(151); assert.equal(loads, 3); assert.equal(counts, 1); assert.equal(snapshots, 1); controller.stop();
});

test("hidden and offline tabs schedule no checks; restoring visibility performs recovery", async () => {
  const time = clock(); let visible = true; let online = true; let loads = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, isVisible: () => visible, isOnline: () => online, load: async (cursor) => { loads++; return cursor === undefined ? head() : empty("current"); }, counts: noop }); controller.start(); await time.tick(150); visible = false; controller.environmentChanged(); await time.tick(180_000); assert.equal(loads, 2); assert.equal(time.timers.size, 0);
  visible = true; online = false; controller.environmentChanged(); await time.tick(180_000); assert.equal(loads, 2); online = true; controller.environmentChanged(); await time.tick(150); assert.equal(loads, 3); controller.stop();
});

test("one thousand simultaneous recovery triggers coalesce and preserve one active request", async () => {
  const time = clock(); const held = deferred<MessagingSyncResponse>(); let loads = 0; let active = 0; let maximum = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { loads++; active++; maximum = Math.max(maximum, active); const value = cursor === undefined ? await held.promise : empty("current"); active--; return value; }, counts: noop }); controller.start(); for (let index = 0; index < 1000; index++) controller.invalidate(); await time.tick(150); for (let index = 0; index < 1000; index++) controller.invalidate(); await time.tick(5000); assert.equal(loads, 1); held.resolve(head()); await flush(); assert.equal(maximum, 1); assert(loads <= 3); controller.stop();
});

test("recovery yields after three bounded pages without losing the fixed-upper continuation", async () => {
  const time = clock(); const cursors: (string | undefined)[] = [];
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { cursors.push(cursor); return cursor === undefined ? head() : cursors.length < 7 ? changed(`page${cursors.length}`, true) : empty("done"); }, counts: noop }); controller.start(); await time.tick(150); assert.equal(cursors.length, 3); await time.tick(999); assert.equal(cursors.length, 3); await time.tick(1); assert.equal(cursors.length, 6); await time.tick(1000); assert.equal(cursors.length, 7); assert.equal(controller.getSnapshot().status, "idle"); controller.stop();
});

test("expired cursor fallback snapshots after its new boundary and explicitly reads since it", async () => {
  const time = clock(); let expired = false; const cursors: (string | undefined)[] = []; const works: RecoveryWork[] = [];
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => { cursors.push(cursor); if (cursor === undefined) return head(); if (expired) { expired = false; return head("fresh-boundary"); } return empty("current"); }, counts: noop }); controller.registerWorkspace({ apply: async (work) => { works.push(work); }, checkAccess() {} }); controller.start(); await time.tick(150); expired = true; controller.invalidate(); await time.tick(1000); assert.deepEqual(cursors.slice(-2), ["current", "fresh-boundary"]); assert.equal(works.at(-1)?.full, true); controller.stop();
});

test("429 deadlines survive ordinary work and retry exhaustion, with no automatic early request", async () => {
  const time = clock(); let loads = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async () => { loads++; throw new MessagingClientError(429, 15_000); }, counts: noop }); controller.start(); await time.tick(150); for (let index = 0; index < 1000; index++) controller.invalidate(); await time.tick(14_999); assert.equal(loads, 1); await time.tick(1); assert.equal(loads, 2); await time.tick(30_000); assert.equal(loads, 4); controller.invalidate(); await time.tick(14_999); assert.equal(loads, 4); await time.tick(1); assert.equal(loads, 5); controller.stop();
});

test("temporary failures stop after four attempts, then a later integrity check recovers without a business event", async () => {
  const time = clock(); let failing = true; let loads = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { loads++; if (failing) throw new MessagingClientError(503); return cursor === undefined ? head() : empty("current"); }, counts: noop }); controller.start(); await time.tick(60_000); assert.equal(loads, 4); failing = false; await time.tick(15_150); assert.equal(loads, 6); assert.equal(controller.getSnapshot().status, "idle"); controller.stop();
});

test("new invalidations survive an older final failure without resetting an active retry cycle", async () => {
  const time = clock(); const held = deferred<MessagingSyncResponse>(); let loads = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { loads++; if (loads < 4) throw new MessagingClientError(503); if (loads === 4) return held.promise; return cursor === undefined ? head() : empty("current"); }, counts: noop }); controller.start(); await time.tick(7150); assert.equal(loads, 4); controller.invalidate(); held.reject(new MessagingClientError(503)); await flush(); await time.tick(1000); assert.equal(loads, 6); assert.equal(controller.getSnapshot().status, "idle"); controller.stop();
});

test("a new forced snapshot during an older held page cannot be cleared by its completion", async () => {
  const time = clock(); const held = deferred<void>(); let snapshots = 0; let hold = false;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (cursor) => cursor === undefined ? head() : hold ? changed("later") : empty("current"), counts: noop }); controller.registerWorkspace({ apply: async () => { snapshots++; if (hold && snapshots === 2) { await held.promise; hold = false; } }, checkAccess() {} }); controller.start(); await time.tick(150); hold = true; controller.invalidate(); await time.tick(1000); controller.invalidate({ full: true }); held.resolve(); await flush(); assert.equal(snapshots, 3); controller.stop();
});

test("held recovery does not block independent selected-access requests", async () => {
  const time = clock(); const held = deferred<MessagingSyncResponse>(); let access = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async () => held.promise, counts: noop }); controller.registerWorkspace({ apply: noop, checkAccess() { access++; } }); controller.start(); await time.tick(150); controller.invalidate({ access: true }); assert.equal(access, 1); held.resolve(head()); await flush(); controller.stop();
});

test("401 clears ownership and confirms once; forbidden recovery preserves independent access validation", async () => {
  const time = clock(); let status = 401; let confirmations = 0; let access = 0; let resume!: () => void;
  // Keep the independent integrity deadline outside this authentication-only
  // assertion, as in the other tests with exact fake-clock timing.
  const controller = createMessagingRecoveryController({ clock: time.value, random: () => 0.5, load: async (cursor) => { if (status !== 200) throw new MessagingClientError(status); return cursor === undefined ? head() : empty("current"); }, counts: noop, onAuthenticationRequired(next) { confirmations++; resume = next; } }); controller.registerWorkspace({ apply: noop, checkAccess() { access++; } }); controller.start(); await time.tick(60_000); assert.equal(confirmations, 1); assert.equal(controller.getSnapshot().boundaryReady, false); status = 200; resume(); await time.tick(150); assert.equal(controller.getSnapshot().status, "idle"); status = 404; controller.invalidate(); await time.tick(1000); assert(access >= 2); assert.equal(confirmations, 1); controller.stop();
});

test("account disposal cancels boundary waiters and rejects late ignored-abort responses", async () => {
  const time = clock(); const held = deferred<MessagingSyncResponse>(); let signal!: AbortSignal; let applications = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, load: async (_cursor, owned) => { signal = owned; return held.promise; }, counts: async () => { applications++; } }); controller.start(); const boundary = controller.waitForBoundary(new AbortController().signal); const rejection = assert.rejects(boundary, { name: "AbortError" }); await time.tick(150); controller.stop(); assert(signal.aborted); held.resolve(head()); await flush(); await rejection; assert.equal(applications, 0); assert.equal(controller.getSnapshot().boundaryReady, false); assert.equal(time.timers.size, 0);
});

test("diagnostic records contain aggregate state and never cursors or conversation identifiers", async () => {
  const time = clock(); const diagnostics: unknown[] = [];
  const controller = createMessagingRecoveryController({ clock: time.value, diagnostic: (event) => diagnostics.push(event), load: async (cursor) => cursor === undefined ? head("private-cursor") : empty("current"), counts: noop }); controller.start(); await time.tick(150); assert(diagnostics.length >= 3); assert(!JSON.stringify(diagnostics).includes("private-cursor")); assert.deepEqual(Object.keys(diagnostics[0] as object).sort(), ["changes", "duplicates", "durationMs", "full", "hasMore", "pages", "phase", "retry"]); controller.stop();
});

test("detected sequence gaps emit an identifier-free diagnostic and coalesce with other recovery work", async () => {
  const time = clock(); const diagnostics: { phase: string }[] = []; let requests = 0;
  const controller = createMessagingRecoveryController({ clock: time.value, diagnostic: (event) => diagnostics.push(event), load: async (cursor) => { requests++; return cursor === undefined ? head() : empty("current"); }, counts: noop }); controller.start(); controller.invalidate({ reason: "sequence-gap" }); controller.invalidate(); await time.tick(150); assert.equal(diagnostics.filter((event) => event.phase === "sequence-gap").length, 1); assert.equal(requests, 2); controller.stop();
});
