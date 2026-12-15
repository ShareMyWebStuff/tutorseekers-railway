import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingRealtimeController, type MessagingRealtimeClock } from "../src/lib/messaging/client/messaging-realtime-controller.js";
import { createMessagingClient } from "../src/lib/messaging/client/api.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import type { MessagingConversation } from "../shared/messaging.js";

const noop = async () => undefined;
async function flush() { for (let index = 0; index < 30; index++) await Promise.resolve(); }
function deferred<Value>() { let resolve!: (value: Value) => void; const promise = new Promise<Value>((done) => { resolve = done; }); return { promise, resolve }; }
function clock() {
  let now = 1_000_000; let last = 0; const timers = new Map<number, { at: number; callback(): void }>();
  const value: MessagingRealtimeClock = { now: () => now, setTimeout(callback, delay) { const id = ++last; timers.set(id, { at: now + delay, callback }); return id; }, clearTimeout(id) { timers.delete(Number(id)); } };
  return { value, timers, async tick(milliseconds: number) { const target = now + milliseconds; for (;;) { const next = [...timers].filter(([, timer]) => timer.at <= target).sort((first, second) => first[1].at - second[1].at)[0]; if (!next) break; now = next[1].at; timers.delete(next[0]); next[1].callback(); await flush(); } now = target; await flush(); } };
}

test("recovery completion waits for its own history continuation without waiting for newer unrelated work", async () => {
  const time = clock(); const id = randomUUID(); const other = randomUUID(); const held = deferred<void>(); let calls = 0; let completed = false;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async (current) => { if (current === other) { await held.promise; return; } return ++calls === 1; }, workspace: noop }); controller.start();
  const completion = controller.reconcileAndWait({ conversationIds: [id] }, new AbortController().signal).then(() => { completed = true; }); await time.tick(150); assert.equal(completed, false); controller.invalidateConversation(other); await time.tick(1000); await completion; assert.equal(completed, true); assert.equal(calls, 2); held.resolve(); await flush(); controller.stop();
});

test("recovery completion includes independent drafts and does not resolve on a mere enqueue", async () => {
  const time = clock(); const held = deferred<void>(); let browse = 0; let completed = false;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { browse++; }, workspace: noop, draftAccess: async () => held.promise }); controller.start(); const completion = controller.reconcileAndWait({ conversationIds: [randomUUID()], drafts: true }, new AbortController().signal).then(() => { completed = true; }); await time.tick(150); assert.equal(browse, 1); assert.equal(completed, false); controller.invalidateConversation(randomUUID()); await time.tick(1000); assert.equal(browse, 2); held.resolve(); await completion; assert.equal(completed, true); controller.stop();
});

test("recovery completions survive bounded overflow and authoritative denied work resolves safely", async () => {
  const time = clock(); let workspaces = 0; const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { throw new MessagingClientError(404); }, workspace: async () => { workspaces++; } }); controller.start();
  const overflow = controller.reconcileAndWait({ conversationIds: Array.from({ length: 101 }, () => randomUUID()) }, new AbortController().signal); await time.tick(150); await overflow; assert.equal(workspaces, 1); const denied = controller.reconcileAndWait({ conversationIds: [randomUUID()] }, new AbortController().signal); await time.tick(1000); await denied; controller.stop();
});

test("recovery completion rejects exhausted work and disposed ownership instead of acknowledging it", async () => {
  const time = clock(); const held = deferred<void>(); let hold = false; const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { if (hold) await held.promise; else throw new MessagingClientError(503); }, workspace: noop }); controller.start(); const failed = controller.reconcileAndWait({ conversationIds: [randomUUID()] }, new AbortController().signal); const rejected = assert.rejects(failed, (error: unknown) => error instanceof MessagingClientError && error.status === 503); await time.tick(7150); await rejected; hold = true; const disposed = controller.reconcileAndWait({ conversationIds: [randomUUID()] }, new AbortController().signal); const aborted = assert.rejects(disposed, { name: "AbortError" }); await time.tick(1000); controller.stop(); held.resolve(); await aborted;
});

test("a1000-event burst coalesces per conversation and retains its highest bigint target", async () => {
  const time = clock(); const observed: string[] = []; const id = randomUUID();
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async (_id, work) => { observed.push(work.sequence!); }, workspace: noop }); controller.start();
  for (let index = 0; index < 1000; index++) controller.invalidateConversation(id, index % 2 ? "9223372036854775807" : "9223372036854775806");
  await time.tick(149); assert.equal(observed.length, 0); await time.tick(1); assert.deepEqual(observed, ["9223372036854775807"]); assert.equal(time.timers.size, 0); controller.stop();
});

test("one active request retains a dirty trailing refresh and no parallel history work", async () => {
  const time = clock(); const pending = deferred<void>(); const id = randomUUID(); let calls = 0; let active = 0; let maximum = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { calls++; active++; maximum = Math.max(maximum, active); if (calls === 1) await pending.promise; active--; }, workspace: noop }); controller.start(); controller.invalidateConversation(id, "1"); await time.tick(150);
  for (let index = 0; index < 1000; index++) controller.invalidateConversation(id, "3"); await time.tick(5000); assert.equal(calls, 1); pending.resolve(); await flush(); await time.tick(150); assert.equal(calls, 2); assert.equal(maximum, 1); await time.tick(60_000); assert.equal(calls, 2); controller.stop();
});

test("continuous events respect maximum wait and the one-second minimum cycle interval", async () => {
  const time = clock(); const starts: number[] = []; const id = randomUUID();
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { starts.push(time.value.now()); }, workspace: noop }); controller.start();
  for (let index = 0; index < 100; index++) { controller.invalidateConversation(id); await time.tick(100); }
  assert(starts.length >= 9 && starts.length <= 10); assert(starts[0] <= 1_000_750); for (let index = 1; index < starts.length; index++) assert(starts[index] - starts[index - 1] >= 1000); controller.stop();
});

test("selected conversation is prioritized and metadata-only read signals avoid message work", async () => {
  const time = clock(); const selected = randomUUID(); const other = randomUUID(); const observed: { id: string; history: boolean }[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, selectedId: () => selected, conversation: async (id, work) => { observed.push({ id, history: work.history }); }, workspace: noop }); controller.start(); controller.invalidateConversation(other, undefined, false); controller.invalidateConversation(selected, undefined, false); await time.tick(150);
  assert.deepEqual(observed, [{ id: selected, history: false }, { id: other, history: false }]); controller.stop();
});

test("bounded continuation requeues only the selected conversation and stops at the known target", async () => {
  const time = clock(); const starts: number[] = []; const id = randomUUID();
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { starts.push(time.value.now()); return starts.length < 3; }, workspace: noop }); controller.start(); controller.invalidateConversation(id, "301"); await time.tick(150); assert.equal(starts.length, 1); await time.tick(1000); assert.equal(starts.length, 2); await time.tick(1000); assert.equal(starts.length, 3); await time.tick(60_000); assert.equal(starts.length, 3); assert.equal(time.timers.size, 0); controller.stop();
});

test("more than100 affected conversations collapse into one controlled workspace reconciliation", async () => {
  const time = clock(); let workspace = 0; let individual = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { individual++; }, workspace: async () => { workspace++; } }); controller.start(); for (let index = 0; index < 101; index++) controller.invalidateConversation(randomUUID()); await time.tick(150); assert.equal(workspace, 1); assert.equal(individual, 0); assert.equal(time.timers.size, 0); controller.stop();
});

test("failed work retries finitely and new external work can recover after exhaustion", async () => {
  const time = clock(); const id = randomUUID(); let calls = 0; let failing = true;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { calls++; if (failing) throw new MessagingClientError(503); }, workspace: noop }); controller.start(); controller.invalidateConversation(id); await time.tick(60_000); assert.equal(calls, 4); assert.equal(time.timers.size, 0); await time.tick(60_000); assert.equal(calls, 4); failing = false; controller.invalidateConversation(id); await time.tick(150); assert.equal(calls, 5); controller.stop();
});

test("Retry-After remains authoritative after the final failed retry and a new invalidation", async () => {
  const time = clock(); const id = randomUUID(); let calls = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { if (++calls <= 4) throw new MessagingClientError(429, 10_000); }, workspace: noop }); controller.start(); controller.invalidateConversation(id); await time.tick(30_150); assert.equal(calls, 4); assert.equal(time.timers.size, 0); controller.invalidateConversation(id); await time.tick(9999); assert.equal(calls, 4); await time.tick(1); assert.equal(calls, 5); controller.stop();
});

test("disposal aborts active work and cancels retry timers and obsolete queues", async () => {
  const time = clock(); const pending = deferred<void>(); let signal!: AbortSignal; let calls = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async (_id, _work, owner) => { calls++; signal = owner; await pending.promise; }, workspace: noop }); controller.start(); controller.invalidateConversation(randomUUID()); await time.tick(150); controller.invalidateConversation(randomUUID()); controller.stop(); assert(signal.aborted); pending.resolve(); await flush(); await time.tick(60_000); assert.equal(calls, 1); assert.equal(time.timers.size, 0);
});

test("newer invalidations survive an older exhausted failure", async () => {
  const time = clock(); const id = randomUUID(); const held = deferred<void>(); const sequences: (string | undefined)[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async (_id, work) => { sequences.push(work.sequence); if (sequences.length <= 3) throw new MessagingClientError(503); if (sequences.length === 4) { await held.promise; throw new MessagingClientError(503); } }, workspace: noop });
  controller.start(); controller.invalidateConversation(id, "1"); await time.tick(7150); assert.equal(sequences.length, 4);
  controller.invalidateConversation(id, "9223372036854775807"); held.resolve(); await flush(); await time.tick(1000);
  assert.equal(sequences.at(-1), "9223372036854775807"); assert.equal(sequences.length, 5); assert.equal(time.timers.size, 0); controller.stop();
});

test("newer generic invalidation survives an older denied workspace attempt", async () => {
  const time = clock(); const held = deferred<void>(); let calls = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: noop, workspace: async () => { if (++calls === 1) { await held.promise; throw new MessagingClientError(404); } } });
  controller.start(); controller.reconcile(); await time.tick(150); controller.reconcile(); held.resolve(); await flush(); await time.tick(1000);
  assert.equal(calls, 2); assert.equal(time.timers.size, 0); controller.stop();
});

test("still-required aborted work is requeued finitely without introducing polling", async () => {
  const time = clock(); const id = randomUUID(); let calls = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { if (++calls === 1) throw new DOMException("Obsolete inbox owner", "AbortError"); }, workspace: noop });
  controller.start(); controller.invalidateConversation(id, "4"); await time.tick(60_000);
  assert.equal(calls, 2); assert.equal(time.timers.size, 0); controller.stop();
});

test("repeated local cancellations exhaust the finite retry budget until fresh external work arrives", async () => {
  const time = clock(); let calls = 0; const id = randomUUID();
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { calls++; throw new DOMException("Cancelled owner", "AbortError"); }, workspace: noop });
  controller.start(); controller.invalidateConversation(id); await time.tick(60_000); assert.equal(calls, 4); assert.equal(time.timers.size, 0);
  await time.tick(60_000); assert.equal(calls, 4); controller.invalidateConversation(id); await time.tick(150); assert.equal(calls, 5); controller.stop(); assert.equal(time.timers.size, 0);
});

test("summary fetches carry encoded private search and reject malformed ownership and sequence DTOs", async (t) => {
  const id = randomUUID(); const item: MessagingConversation = { id, subject: "Fictional enquiry", conversationType: "direct", status: "active", participants: [], preview: null, lastMessageAt: null, unreadCount: "0", archived: false, canReply: true, readAccessGeneration: "0", lastReadSequence: "0" };
  const search = "π × maths";
  t.mock.method(globalThis, "fetch", async (url: unknown, options: RequestInit) => { assert.equal(url, `/api/messaging/conversations/${id}/summary`); assert.equal(new Headers(options.headers).get("X-Messaging-Search"), encodeURIComponent(search)); assert.equal(options.cache, "no-store"); assert.equal(options.credentials, "same-origin"); return Response.json({ conversation: item, matchesSearch: false, latestSequence: "9223372036854775807" }); });
  const api = createMessagingClient({ userId: "member", sessionId: "session" }); assert.equal((await api.summary(id, { search })).matchesSearch, false);
  for (const malformed of [{ conversation: { ...item, id: randomUUID() }, matchesSearch: true, latestSequence: "1" }, { conversation: item, matchesSearch: "yes", latestSequence: "1" }, { conversation: item, matchesSearch: true, latestSequence: "9223372036854775808" }]) { t.mock.method(globalThis, "fetch", async () => Response.json(malformed)); await assert.rejects(api.summary(id, { search }), (error: unknown) => error instanceof MessagingClientError && error.status === 503); }
});

test("incremental responses cannot return another conversation or invalid64-bit message sequences", async (t) => {
  const id = randomUUID(); const valid = { id: randomUUID(), conversationId: id, sequence: "1", body: "Fictional message", createdAt: "2026-12-15T12:00:00Z", sender: { userId: "member", name: "Fictional member", role: "student", isCurrentUser: true } };
  for (const invalid of [{ ...valid, conversationId: randomUUID() }, { ...valid, sequence: "0" }, { ...valid, sequence: "9223372036854775808" }]) { t.mock.method(globalThis, "fetch", async () => Response.json({ items: [invalid], nextCursor: null })); await assert.rejects(createMessagingClient({ userId: "member", sessionId: "session" }).messages(id, { afterSequence: "0" }), (error: unknown) => error instanceof MessagingClientError && error.status === 503); }
});

test("draft permission bursts coalesce while eligible workspace reconciliation starts first", async () => {
  const time = clock(); const observed: string[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { observed.push("drafts"); }, conversation: async () => { observed.push("conversation"); }, workspace: async () => { observed.push("workspace"); } });
  controller.start();
  for (let index = 0; index < 1000; index++) controller.invalidateDraftAccess();
  controller.reconcile(); await time.tick(150);
  assert.deepEqual(observed, ["workspace", "drafts"]);
  controller.invalidateConversation(randomUUID()); await time.tick(1000);
  assert.deepEqual(observed, ["workspace", "drafts", "conversation"]);
  assert.equal(time.timers.size, 0); controller.stop();
});

test("draft checks retain newer work through retry exhaustion and honor Retry-After without polling", async () => {
  const time = clock(); const held = deferred<void>(); let calls = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { calls++; if (calls <= 3) throw new MessagingClientError(503); if (calls === 4) { await held.promise; throw new MessagingClientError(429, 10_000); } }, conversation: noop, workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(7150); assert.equal(calls, 4);
  controller.invalidateDraftAccess(); held.resolve(); await flush(); await time.tick(9999); assert.equal(calls, 4);
  await time.tick(1); assert.equal(calls, 5); await time.tick(60_000); assert.equal(calls, 5); assert.equal(time.timers.size, 0); controller.stop();
});

test("draft permission requests remain single-owner while independent conversation work continues", async () => {
  const time = clock(); const held = deferred<void>(); let signal!: AbortSignal; const observed: string[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async (owned) => { signal = owned; observed.push("drafts"); await held.promise; }, conversation: async () => { observed.push("conversation"); }, workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150);
  controller.invalidateConversation(randomUUID()); controller.invalidateDraftAccess(); await time.tick(5000); assert.deepEqual(observed, ["drafts", "conversation"]);
  controller.stop(); assert.equal(signal.aborted, true); held.resolve(); await flush(); await time.tick(60_000);
  assert.deepEqual(observed, ["drafts", "conversation"]); assert.equal(time.timers.size, 0);
});

test("draft429 backoff never delays selected conversation work or loses its own retry deadline", async () => {
  const time = clock(); const selected = randomUUID(); let drafts = 0; const conversation: number[] = []; const workspace: number[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, selectedId: () => selected, draftAccess: async () => { if (++drafts === 1) throw new MessagingClientError(429, 15_000); }, conversation: async () => { conversation.push(time.value.now()); }, workspace: async () => { workspace.push(time.value.now()); } });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150);
  controller.invalidateConversation(selected, "4", false); await time.tick(150);
  assert.equal(conversation.length, 1, "Selected access must proceed before the draft's15-second retry deadline."); assert.equal(drafts, 1);
  controller.reconcile(); await time.tick(1000); assert.equal(workspace.length, 1);
  for (let index = 0; index < 1000; index++) controller.invalidateDraftAccess();
  await time.tick(13_849); assert.equal(drafts, 1, "Browse success and reconnect-style invalidation must not reset the draft deadline.");
  await time.tick(1); assert.equal(drafts, 2); await time.tick(60_000); assert.equal(drafts, 2); assert.equal(time.timers.size, 0); controller.stop();
});

test("a held draft request allows one independent selected operation and disposal cancels both owners", async () => {
  const time = clock(); const heldDraft = deferred<void>(); const heldConversation = deferred<void>(); const selected = randomUUID(); const calls: string[] = []; const signals: AbortSignal[] = []; let active = 0; let maximum = 0;
  const run = async (kind: string, signal: AbortSignal, held: Promise<void>) => { calls.push(kind); signals.push(signal); active++; maximum = Math.max(maximum, active); await held; active--; };
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: (signal) => run("draft", signal, heldDraft.promise), conversation: (_id, _work, signal) => run("conversation", signal, heldConversation.promise), workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150); controller.invalidateConversation(selected, "7"); await time.tick(150);
  assert.deepEqual(calls, ["draft", "conversation"]); assert.equal(maximum, 2);
  for (let index = 0; index < 1000; index++) { controller.invalidateDraftAccess(); controller.invalidateConversation(selected, "9"); }
  await time.tick(5000); assert.equal(calls.length, 2, "Neither lane may start an equivalent second request while its owner is active.");
  controller.stop(); assert(signals.every((signal) => signal.aborted)); heldDraft.resolve(); heldConversation.resolve(); await flush(); await time.tick(60_000); assert.equal(calls.length, 2); assert.equal(time.timers.size, 0);
});

test("draft503 retries do not hold incoming message reconciliation behind exponential backoff", async () => {
  const time = clock(); const selected = randomUUID(); let drafts = 0; const messages: (string | undefined)[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { if (++drafts === 1) throw new MessagingClientError(503); }, conversation: async (_id, work) => { messages.push(work.sequence); }, workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150); controller.invalidateConversation(selected, "9223372036854775807"); await time.tick(150);
  assert.deepEqual(messages, ["9223372036854775807"]); assert.equal(drafts, 1); await time.tick(849); assert.equal(drafts, 1); await time.tick(1); assert.equal(drafts, 2); controller.stop();
});

test("browse429 deadlines remain shared by conversation work and independent from successful draft validation", async () => {
  const time = clock(); const id = randomUUID(); let drafts = 0; const messages: (string | undefined)[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { drafts++; }, conversation: async (_id, work) => { messages.push(work.sequence); if (messages.length === 1) throw new MessagingClientError(429, 15_000); }, workspace: noop });
  controller.start(); controller.invalidateConversation(id, "1"); await time.tick(150); controller.invalidateDraftAccess(); await time.tick(150);
  assert.equal(drafts, 1, "Draft work must remain eligible while only the shared browse bucket is blocked.");
  controller.invalidateConversation(id, "9223372036854775807"); await time.tick(14_849); assert.deepEqual(messages, ["1"]); await time.tick(1);
  assert.deepEqual(messages, ["1", "9223372036854775807"]); assert.equal(time.timers.size, 0); controller.stop();
});

test("draft timeout and its retry do not interrupt selected reconciliation before or after expiry", async () => {
  const time = clock(); const id = randomUUID(); let drafts = 0; const messages: (string | undefined)[] = [];
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { if (++drafts === 1) await new Promise<never>((_resolve, reject) => { time.value.setTimeout(() => reject(new MessagingClientError(503)), 12_000); }); }, conversation: async (_id, work) => { messages.push(work.sequence); }, workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150); controller.invalidateConversation(id, "4"); await time.tick(150); assert.deepEqual(messages, ["4"]);
  await time.tick(11_850); assert.equal(drafts, 1); controller.invalidateConversation(id, "5"); await time.tick(150); assert.deepEqual(messages, ["4", "5"]);
  await time.tick(849); assert.equal(drafts, 1); await time.tick(1); assert.equal(drafts, 2); assert.equal(time.timers.size, 0); controller.stop();
});

test("continuous browse invalidations cannot starve draft validation behind a held browse operation", async () => {
  const time = clock(); const held = deferred<void>(); const id = randomUUID(); let drafts = 0; let browse = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: async () => { browse++; await held.promise; }, draftAccess: async () => { drafts++; }, workspace: noop });
  controller.start(); controller.invalidateConversation(id); await time.tick(150);
  for (let index = 0; index < 1000; index++) controller.invalidateConversation(id, "7");
  controller.invalidateDraftAccess(); assert.equal(time.timers.size, 1); await time.tick(150); assert.equal(drafts, 1); assert.equal(browse, 1);
  held.resolve(); await flush(); await time.tick(1000); assert.equal(browse, 2); assert.equal(drafts, 1); await time.tick(60_000); assert.equal(browse, 2); controller.stop();
});

for (const kind of ["browse", "draft"] as const) test(`a disposed${kind} success cannot clear the next owner's active Retry-After`, async () => {
  const time = clock(); const held = deferred<void>(); const id = randomUUID(); let calls = 0;
  const operation = async () => { if (++calls === 1) await held.promise; else if (calls === 2) throw new MessagingClientError(429, 15_000); };
  const controller = createMessagingRealtimeController({ clock: time.value, conversation: kind === "browse" ? operation : noop, draftAccess: kind === "draft" ? operation : noop, workspace: noop });
  const invalidate = () => kind === "browse" ? controller.invalidateConversation(id) : controller.invalidateDraftAccess();
  controller.start(); invalidate(); await time.tick(150); controller.stop(); controller.start(); invalidate(); await time.tick(150); assert.equal(calls, 2);
  held.resolve(); await flush(); invalidate(); await time.tick(14_999); assert.equal(calls, 2, "A late success belongs to its disposed generation, never the replacement owner's deadline.");
  await time.tick(1); assert.equal(calls, 3); assert.equal(time.timers.size, 0); controller.stop();
});

test("a long draft Retry-After survives timer chunking and intervening browse work", async () => {
  const time = clock(); const id = randomUUID(); const delay = 2_147_484_000; let drafts = 0; let browse = 0;
  const controller = createMessagingRealtimeController({ clock: time.value, draftAccess: async () => { if (++drafts === 1) throw new MessagingClientError(429, delay); }, conversation: async () => { browse++; }, workspace: noop });
  controller.start(); controller.invalidateDraftAccess(); await time.tick(150); controller.invalidateConversation(id); await time.tick(150); assert.equal(browse, 1); assert.equal(time.timers.size, 1);
  await time.tick(delay - 151); assert.equal(drafts, 1); await time.tick(1); assert.equal(drafts, 2); assert.equal(time.timers.size, 0); controller.stop();
});
