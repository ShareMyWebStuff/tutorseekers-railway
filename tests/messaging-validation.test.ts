import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMessagingActorResolver, getMessagingActorIdentity, type TrustedMessagingActor } from "../src/lib/messaging/actor.js";
import { MessagingError } from "../src/lib/messaging/types.js";
import { validateConversationCursor, validateMessageBody, validatePageLimit, validateSequence, validateSubject, validateUuid } from "../src/lib/messaging/validation.js";

test("subjects are trimmed plain text and preserve internal whitespace and Unicode code points", () => {
  assert.equal(validateSubject(" \n  Maths  <b>enquiry</b> \t"), "Maths  <b>enquiry</b>");
  assert.equal(validateSubject("😀".repeat(150)), "😀".repeat(150));
  for (const value of ["", " \t\n\u00a0\u3000", "a".repeat(151), "😀".repeat(151), "a\u0000b", "\ud800", null]) assert.throws(() => validateSubject(value), MessagingError);
});
test("bodies preserve multiline plain text and reject empty, oversized or invalid Unicode inputs", () => {
  const body = "  Héllo 👨‍👩‍👧‍👦\nAnother line\n<script>literal text</script>  ";
  assert.equal(validateMessageBody(body), body);
  assert.equal(validateMessageBody("😀".repeat(10_000)), "😀".repeat(10_000));
  for (const value of ["", " \t\n\u00a0\u3000", "a".repeat(10_001), "😀".repeat(10_001), "a\u0000b", "\ud800", {}]) assert.throws(() => validateMessageBody(value), MessagingError);
});
test("message sequences remain canonical decimal strings through the full PostgreSQL bigint range", () => {
  for (const value of ["0", "1", "9007199254740993", "9223372036854775807"]) assert.equal(validateSequence(value), value);
  for (const value of [-1, 1, BigInt(1), "", "-1", "+1", "01", "1.0", "1e3", "9223372036854775808", "0 OR 1=1"]) assert.throws(() => validateSequence(value), MessagingError);
  assert.throws(() => validateSequence("0", false), MessagingError);
});
test("pagination uses bounded limits, UUIDs and full precision UTC cursors", () => {
  const id = randomUUID();
  const cursor = { lastMessageAt: "2026-12-14T12:01:01.123456Z", id };
  assert.deepEqual(validateConversationCursor(cursor), cursor);
  assert.equal(validateUuid(id.toUpperCase()), id);
  assert.equal(validatePageLimit(), 30);
  assert.equal(validatePageLimit(100), 100);
  for (const value of [0, -1, 101, 1.5, "30", null]) assert.throws(() => validatePageLimit(value), MessagingError);
  for (const value of ["not-a-uuid", "", "anything' OR true--"]) assert.throws(() => validateUuid(value), MessagingError);
  assert.throws(() => validateConversationCursor({ id, lastMessageAt: "2026-12-14" }), MessagingError);
  assert.throws(() => validateConversationCursor({ id, lastMessageAt: "2026-02-30T12:01:01.123456Z" }), MessagingError);
});
test("actor authority comes from the server session resolver and cannot be fabricated or serialized", async () => {
  const resolver = createMessagingActorResolver(async () => ({ user: { id: "member" }, session: { id: "session" } }));
  const actor = await resolver(new Headers());
  assert.deepEqual(getMessagingActorIdentity(actor), { userId: "member", sessionId: "session" });
  assert.equal(JSON.stringify(actor), "{}");
  assert.throws(() => getMessagingActorIdentity({} as TrustedMessagingActor), MessagingError);
  assert.throws(() => getMessagingActorIdentity(JSON.parse(JSON.stringify(actor)) as TrustedMessagingActor), MessagingError);
  await assert.rejects(createMessagingActorResolver(async () => null)(new Headers()), MessagingError);
  await assert.rejects(createMessagingActorResolver(async () => { throw new Error("private connection details"); })(new Headers()), (error: unknown) => error instanceof MessagingError && !error.message.includes("private"));
});
