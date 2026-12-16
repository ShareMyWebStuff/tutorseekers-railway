import assert from "node:assert/strict";
import { test } from "node:test";
import { createReceiptProofCodec } from "../src/lib/messaging/receipt-proof.js";
import { decodeReceiptRanges, encodeReceiptRanges, intersectReceiptRanges, mergeReceiptRanges } from "../src/lib/messaging/receipt-ranges.js";
import { isMessagingConversationReceipts, isMessagingReceiptsResponse } from "../shared/messaging-receipts.js";

const context = { userId: "fictional-user", sessionId: "fictional-session", conversationId: "871e18ce-7f32-43b4-aec7-ce09bd6d3c96", readAccessGeneration: "0", policyGeneration: "2", readReceiptGeneration: "4", readSharingEnabled: true };
const range = (fromSequence: string, toSequence = fromSequence) => ({ fromSequence, toSequence });
test("body proofs authenticate immutable owner, policy, consent and exact coverage without expiring valid loaded content", () => {
  const codec = createReceiptProofCodec("fictional-secret-for-receipts-32-characters");
  const proof = codec.issue(context, [range("950", "1000")])!;
  assert.deepEqual(codec.verify({ ...proof, fromSequence: "999" }, context)?.coverage, [range("999", "1000")]);
  assert.equal(codec.verify({ ...proof, fromSequence: "1" }, context), null);
  assert.equal(codec.verify(proof, { ...context, sessionId: "other-session" }), null);
  assert.equal(codec.verify(proof, { ...context, userId: "other-user" }), null);
  assert.equal(codec.verify(proof, { ...context, conversationId: "8cff9ffc-f2f9-41f5-b4bc-555382904627" }), null);
  const pieces = proof.proof.split(".");
  const payload = JSON.parse(Buffer.from(pieces[1], "base64url").toString()) as Record<string, unknown>;
  assert.equal(Object.hasOwn(payload, "userId"), false); assert.equal(Object.hasOwn(payload, "sessionId"), false);
  assert.equal(Object.hasOwn(payload, "expiresAt"), false);
  payload.readSharingEnabled = false;
  assert.equal(codec.verify({ ...proof, proof: `r1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${pieces[2]}` }, context), null);
  const originalNow = Date.now;
  try { Date.now = () => originalNow() + 86_400_000; assert(codec.verify(proof, context)); }
  finally { Date.now = originalNow; }
});
test("a signed page containing separated messages never authenticates the intervening gap", () => {
  const codec = createReceiptProofCodec("fictional-secret-for-receipts-32-characters");
  const proof = codec.issue(context, [range("1"), range("3")])!;
  assert.equal(codec.verify(proof, context), null);
  assert.deepEqual(codec.verify({ ...proof, fromSequence: "1", toSequence: "1" }, context)?.coverage, [range("1")]);
  assert.deepEqual(codec.verify({ ...proof, fromSequence: "3", toSequence: "3" }, context)?.coverage, [range("3")]);
});
test("receipt range union preserves gaps, clips exact evidence, and round-trips the entire int64 domain", () => {
  const input = [range("950", "1000"), range("1", "20"), range("21", "22"), range("9223372036854775807")];
  const merged = [range("1", "22"), range("950", "1000"), range("9223372036854775807")];
  assert.deepEqual(mergeReceiptRanges(input), merged);
  assert.deepEqual(decodeReceiptRanges(encodeReceiptRanges(input)), merged);
  assert.deepEqual(intersectReceiptRanges(merged, "20", "950"), [range("20", "22"), range("950")]);
  assert.throws(() => mergeReceiptRanges([range("01")]));
  assert.throws(() => mergeReceiptRanges([range("9223372036854775808")]));
});
test("receipt projection guards reject public private cursors, unproved Read, malformed generations and unavailable disclosures", () => {
  const item = { conversationId: context.conversationId, available: true, revision: "0", policyGeneration: "2", disclosureGeneration: "4", delivered: [range("2")], read: [range("2")], latestOutgoing: null };
  assert.equal(isMessagingConversationReceipts(item), true);
  assert.equal(isMessagingReceiptsResponse({ items: [item] }), true);
  assert.equal(isMessagingConversationReceipts({ ...item, lastReadSequence: "2" }), false);
  assert.equal(isMessagingConversationReceipts({ ...item, read: [range("1", "2")] }), false);
  assert.equal(isMessagingConversationReceipts({ ...item, revision: "00" }), false);
  assert.equal(isMessagingConversationReceipts({ ...item, available: false }), false);
  assert.equal(isMessagingConversationReceipts({ ...item, delivered: [range("1"), range("2")] }), false);
});
