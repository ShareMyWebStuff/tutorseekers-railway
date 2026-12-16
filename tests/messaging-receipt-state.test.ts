import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { MessagingMessage } from "../shared/messaging.js";
import type { MessagingConversationReceipts } from "../shared/messaging-receipts.js";
import { emptyReceiptEvidence, retainReceiptEvidence, observeReadWitness, boundedObservedRead } from "../src/lib/messaging/client/receipt-evidence.js";
import { currentReceiptProjection, latestOutgoingReceiptStatus, outgoingReceiptStatus } from "../src/lib/messaging/client/receipt-status.js";
import { createReceiptProjections } from "../src/lib/messaging/client/receipt-projections.js";
import { submissionFailure } from "../src/lib/messaging/client/submission-status.js";
import { MessagingClientError } from "../src/lib/messaging/client/errors.js";
import { deferred, flushWork, ManualClock } from "./realtime-client-helpers.js";

const id = randomUUID();
const message = (sequence: string, own = false): MessagingMessage => ({ id: randomUUID(), conversationId: id, sequence, body: "Fictional authorized body", createdAt: "2026-12-16T10:00:00Z", sender: { userId: own ? "me" : "peer", name: "Fictional member", role: "student", isCurrentUser: own } });
const proof = (name: string, fromSequence = "1", toSequence = fromSequence) => ({ proof: name, fromSequence, toSequence });
const projection = (changes: Partial<MessagingConversationReceipts> = {}): MessagingConversationReceipts => ({ conversationId: id, available: true, revision: "1", policyGeneration: "1", disclosureGeneration: "1", delivered: [], read: [], latestOutgoing: null, ...changes });

test("applied recent-window evidence acknowledges950–1000 without inventing earlier coverage", () => {
  const items = Array.from({ length: 51 }, (_, index) => message(String(950 + index)));
  const state = retainReceiptEvidence(emptyReceiptEvidence(), items, { items, receiptProof: proof("recent", "950", "1000") });
  assert.deepEqual(state.applied, [proof("recent", "950", "1000")]); assert.equal(state.byMessage.size, 51);
});

test("unapplied or own-only content cannot manufacture delivery and gaps split the same signed proof", () => {
  const items = [message("950"), message("952"), message("953")];
  const state = retainReceiptEvidence(emptyReceiptEvidence(), [items[0], items[1]], { items, receiptProof: proof("gaps", "950", "953") });
  assert.deepEqual(state.applied, [proof("gaps", "950"), proof("gaps", "952")]); assert.equal(state.byMessage.has(items[2].id), false);
  const own = [message("954", true)]; assert.deepEqual(retainReceiptEvidence(emptyReceiptEvidence(), own, { items: own, receiptProof: proof("own", "954") }).applied, []);
  assert.deepEqual(retainReceiptEvidence(emptyReceiptEvidence(), [], { items, receiptProof: proof("stale", "950", "953") }).applied, []);
});

test("read observations retain the original OFF witness when later content carries a new generation", () => {
  const observed = new Map(); const items = [message("1"), message("2"), message("3")];
  observeReadWitness(observed, "1", proof("off")); observeReadWitness(observed, "2", proof("off", "2"));
  observeReadWitness(observed, "1", proof("new-on")); observeReadWitness(observed, "3", proof("new-on", "3"));
  assert.deepEqual(boundedObservedRead(items, observed, "0", "3"), { sequence: "3", proofs: [proof("off", "1", "2"), proof("new-on", "3")] });
});

test("an initially absent read witness is not retroactively filled and private progress still advances", () => {
  const observed = new Map(); observeReadWitness(observed, "1", undefined); observeReadWitness(observed, "1", proof("late-on"));
  assert.deepEqual(boundedObservedRead([message("1")], observed, "0", "1"), { sequence: "1", proofs: [] });
});

test("a read batch stops at its eighth distinct witness rather than losing evidence past the private cursor", () => {
  const observed = new Map(); const items = Array.from({ length: 10 }, (_, index) => message(String(index + 1)));
  for (const item of items) observeReadWitness(observed, item.sequence, proof(`page-${item.sequence}`, item.sequence));
  const first = boundedObservedRead(items, observed, "0", "10"); assert.equal(first.sequence, "8"); assert.equal(first.proofs.length, 8);
  const second = boundedObservedRead(items, observed, first.sequence, "10"); assert.equal(second.sequence, "10"); assert.equal(second.proofs.length, 2);
});

test("Sent/Delivered/Read use exact bigint ranges and never decorate incoming messages", () => {
  const own = message("9007199254740993", true); const incoming = { ...own, sender: { ...own.sender, isCurrentUser: false } };
  assert.equal(outgoingReceiptStatus(own), "sent");
  assert.equal(outgoingReceiptStatus(own, projection({ delivered: [proof("unused", own.sequence)] })), "delivered");
  assert.equal(outgoingReceiptStatus(own, projection({ delivered: [proof("unused", own.sequence)], read: [proof("unused", own.sequence)] })), "read");
  assert.equal(outgoingReceiptStatus(incoming, projection({ delivered: [proof("unused", own.sequence)] })), null);
  assert.equal(outgoingReceiptStatus(own, projection({ delivered: [proof("unused", "9007199254740992")] })), "sent");
});

test("late ordinary revisions cannot reverse progress but a new disclosure generation can withdraw Read", () => {
  const latest = projection({ revision: "10", read: [proof("x", "1")] });
  assert.equal(currentReceiptProjection(latest, projection({ revision: "9" })), latest);
  assert.equal(currentReceiptProjection(latest, projection({ revision: "11", disclosureGeneration: "2" })).read.length, 0);
  assert.equal(latestOutgoingReceiptStatus(projection({ latestOutgoing: { messageId: "old", sequence: "1", status: "read" } }), "new", "2"), "sent");
  assert.equal(latestOutgoingReceiptStatus(projection(), undefined, undefined), "sent");
});

test("network uncertainty differs from definitive rejection and never reports Sent by itself", () => {
  assert.equal(submissionFailure(new MessagingClientError(503)).status, "unconfirmed");
  assert.equal(submissionFailure(new TypeError("Network failed")).status, "unconfirmed");
  assert.equal(submissionFailure(new MessagingClientError(403)).status, "failed");
  assert.match(submissionFailure(new MessagingClientError(503)).label, /Check the conversation/);
});

test("receipt projection requests batch50 conversations and never load message bodies", async () => {
  const clock = new ManualClock(); const ids = Array.from({ length: 120 }, () => randomUUID()); const requests: string[][] = [];
  const controller = createReceiptProjections({ clock, current: () => ({ ids }), load: async (input) => { requests.push([...input.conversationIds]); return { items: input.conversationIds.map((conversationId) => projection({ conversationId })) }; } });
  controller.start(); const done = controller.reconcile(); await clock.advance(3_000); await done;
  assert.deepEqual(requests.map((items) => items.length), [50, 50, 20]); assert.equal(clock.timerCount, 0); controller.stop();
});

test("reset synchronously removes Read and fences a held old successful response", async () => {
  const clock = new ManualClock(); const held = deferred<{ items: MessagingConversationReceipts[] }>(); let calls = 0;
  const controller = createReceiptProjections({ clock, current: () => ({ ids: [id] }), load: async () => ++calls === 2 ? held.promise : { items: [projection({ read: calls === 1 ? [proof("x", "1")] : [], revision: String(calls) })] } });
  controller.start(); controller.invalidate(); await clock.advance(200); assert.equal(controller.get(id)?.read.length, 1);
  controller.invalidate(); await clock.advance(1_000); controller.invalidate([id], true); assert.equal(controller.get(id), undefined);
  await clock.advance(1_000); assert.equal(controller.get(id)?.read.length, 0);
  held.resolve({ items: [projection({ revision: "999", read: [proof("x", "1")] })] }); await flushWork(); assert.equal(controller.get(id)?.read.length, 0); controller.stop();
});

test("ordinary invalidations during an in-flight result retain trailing projection work", async () => {
  const clock = new ManualClock(); const held = deferred<{ items: MessagingConversationReceipts[] }>(); let calls = 0;
  const controller = createReceiptProjections({ clock, current: () => ({ ids: [id] }), load: async () => ++calls === 1 ? held.promise : { items: [projection({ revision: "2" })] } });
  controller.start(); controller.invalidate(); await clock.advance(200); controller.invalidate([id]); held.resolve({ items: [projection()] }); await flushWork();
  await clock.advance(1_000); assert.equal(calls, 2); assert.equal(controller.get(id)?.revision, "2"); controller.stop();
});

test("projection retry exhaustion is finite, honors Retry-After and rejects awaited recovery without swallowing failure", async () => {
  const clock = new ManualClock(); let calls = 0; let failure: unknown;
  const controller = createReceiptProjections({ clock, current: () => ({ ids: [id] }), load: async () => { calls++; throw new MessagingClientError(429, 2_000); } });
  controller.start(); const waiting = controller.reconcile().catch((error: unknown) => { failure = error; });
  await clock.advance(199); assert.equal(calls, 0); await clock.advance(1); await clock.advance(1_999); assert.equal(calls, 1);
  await clock.advance(20_000); await waiting; assert.equal(calls, 4); assert(failure instanceof MessagingClientError); assert.equal(clock.timerCount, 0);
  await clock.advance(600_000); assert.equal(calls, 4); controller.stop();
});
